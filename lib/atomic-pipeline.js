'use strict'

let Container = require('./container')
let fromJSON = require('./fromJSON')
let LazyResult = require('./lazy-result')
let parse = require('./parse')
let Processor = require('./processor')
let Result = require('./result')
let { isClean, my } = require('./symbols')

function deepCloneTree(root) {
  // `Node#clone()` walks every node and plain value with an explicit worklist
  // (see `cloneNode()`), so it stays safe on the deeply nested trees this
  // pipeline has to isolate.
  let clone = root.clone()
  // Cloning keeps visitor dirtiness; every transaction starts from a clean
  // slate so a reused snapshot runs the full visitor pass.
  let stack = [clone]
  while (stack.length > 0) {
    let node = stack.pop()
    node[isClean] = false
    if (node.nodes) {
      for (let child of node.nodes) stack.push(child)
    }
  }
  return clone
}

function isTree(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value.type === 'root' || value.type === 'document')
  )
}

function toBatch(edits) {
  // Processor#normalize handles creator functions (`postcss: true`),
  // nested `{ plugins }`, syntax misuse and the "is not a PostCSS plugin"
  // error, so error semantics stay identical to serial processing.
  return Array.isArray(edits) ? edits : [edits]
}

/**
 * A transactional plugin pipeline.
 *
 * The regular `Processor` runs plugins directly on the parsed style tree:
 * the processing entry and the stringify/SourceMap entry share that tree, so a
 * plugin throw, overlapping edits or an aborted run leave partial mutations in
 * place and source maps computed from a half-edited AST.
 *
 * `AtomicPipeline` instead keeps one committed snapshot. Every batch of
 * plugins/edits runs on a private clone through an ordinary `LazyResult`; the
 * clone is committed only when the whole batch finishes. A failed, rejected or
 * aborted transaction is discarded, leaving the previously committed result
 * (and its CSS, messages and source map) byte-for-byte intact.
 */
class AtomicPipeline {
  get [Symbol.toStringTag]() {
    return 'AtomicPipeline'
  }

  constructor(css, opts = {}) {
    this.opts = opts
    this._lastResult = null
    this._lastError = null
    this._version = 0
    this._messages = []
    // Transaction chain: async `apply()` calls are serialized so commits
    // happen in call order even when several batches overlap in flight. Each
    // transaction always clones the snapshot the previous one left behind.
    this._chain = Promise.resolve()

    let root
    if (isTree(css)) {
      // Copy on entry: callers keep mutating their own tree, the pipeline
      // owns its snapshot.
      root = deepCloneTree(css)
    } else if (css instanceof LazyResult || css instanceof Result) {
      root = deepCloneTree(css.root)
      if (css.map) {
        if (typeof opts.map === 'undefined') opts.map = {}
        if (!opts.map.inline) opts.map.inline = false
        opts.map = { ...opts.map, prev: css.map }
      }
    } else {
      let parser = parse
      if (opts.syntax) parser = opts.syntax.parse
      if (opts.parser) parser = opts.parser
      if (parser.parse) parser = parser.parse
      root = parser(css, opts)
    }

    /* c8 ignore next 3 */
    if (root && !root[my]) {
      Container.rebuild(root)
    }

    // The parsed input is the first committed snapshot.
    this._commit(root, new Result(new Processor(), root, opts))
  }

  /**
   * The tree as of the last successful transaction. Never mutated by a
   * running or failed transaction.
   */
  get root() {
    return this._root
  }

  get version() {
    return this._version
  }

  get messages() {
    return this._messages
  }

  get lastError() {
    return this._lastError
  }

  /**
   * The `Result` produced by the most recent successful transaction (the
   * initial parse before any `apply()`). Failed and aborted transactions
   * never replace it.
   */
  get lastResult() {
    return this._lastResult
  }

  _commit(root, result) {
    this._root = root
    this._lastResult = result
    this._lastError = null
    if (result && result.messages && result.messages.length) {
      for (let message of result.messages) this._messages.push(message)
    }
    this._version += 1
  }

  /**
   * Apply one batch of plugins or edits atomically.
   *
   * Returns the committed `Result` on success. If any plugin throws/rejects
   * or the run is aborted, the previously committed result is preserved
   * unchanged and the error is surfaced (rethrow for sync, rejection for
   * async).
   *
   * Overlapping edits inside the same batch run serially in plugin order,
   * exactly like `postcss(plugins).process()`, and commit together.
   */
  apply(edits, runOpts = {}) {
    let signal = runOpts.signal
    if (signal && signal.aborted) {
      return Promise.reject(this._abortError())
    }

    // Queue behind any in-flight transaction so the working clone is always
    // taken from the snapshot the previous transaction committed. The chain
    // must never break, so a rejection is swallowed inside and re-surfaced on
    // the returned promise only.
    let run = this._chain.then(() => this._runTransaction(edits, runOpts))
    this._chain = run.then(
      () => {},
      () => {}
    )
    return run
  }

  _runTransaction(edits, runOpts) {
    let signal = runOpts.signal
    // Normalize first, via the Processor, so malformed input rejects before
    // the working clone is even allocated.
    let processor
    try {
      processor = new Processor(toBatch(edits))
    } catch (error) {
      this._lastError = error
      return Promise.reject(error)
    }

    let workingRoot = deepCloneTree(this._root)
    let lazy = new LazyResult(processor, workingRoot, this._runOptions(runOpts))

    // Abort state is local to this transaction: aborting one run never
    // locks the pipeline, it only discards this run's working clone.
    let aborted = false
    let onAbort
    if (signal) {
      onAbort = () => {
        aborted = true
        // The LazyResult cannot be cancelled externally; its in-flight
        // work keeps running against the throwaway clone, which we simply
        // abandon. Swallow its settlement so it never becomes an unhandled
        // rejection.
        lazy.async().catch(() => {})
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    return (async () => {
      try {
        let result = await lazy.async()
        if (aborted || (signal && signal.aborted)) {
          throw this._abortError()
        }
        // Commit point: the whole batch succeeded, swap the snapshot.
        this._commit(workingRoot, result)
        return result
      } catch (error) {
        if (!error || error.name !== 'AbortError') this._lastError = error
        throw error
      } finally {
        // Keep the listener for the whole in-flight transaction; only drop
        // it (and its working-tree closure) once everything has settled.
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      }
    })()
  }

  /**
   * Synchronous counterpart of `apply()` for fully synchronous plugin
   * batches. Async plugins raise the same `Use process(css).then(...)` error
   * as `LazyResult#sync()`, again without touching the committed snapshot.
   */
  applySync(edits, runOpts = {}) {
    let signal = runOpts.signal
    if (signal && signal.aborted) {
      throw this._abortError()
    }

    let processor
    try {
      processor = new Processor(toBatch(edits))
    } catch (error) {
      this._lastError = error
      throw error
    }

    let workingRoot = deepCloneTree(this._root)
    let lazy = new LazyResult(
      processor,
      workingRoot,
      this._runOptions(runOpts)
    )

    let result
    try {
      result = lazy.sync()
    } catch (error) {
      this._lastError = error
      throw error
    }
    this._commit(workingRoot, result)
    return result
  }

  _runOptions(runOpts) {
    if (runOpts.map === undefined) return this.opts
    return { ...this.opts, map: runOpts.map }
  }

  _abortError() {
    let error = new Error('AtomicPipeline run was aborted')
    error.name = 'AbortError'
    return error
  }

  /**
   * Stringify the committed snapshot. Runs against the committed tree only,
   * so it can never observe a half-finished transaction. A zero-plugin
   * `LazyResult` over an existing root is the same path `Root#toResult()`
   * uses.
   */
  stringify(mapOverride) {
    let opts = this.opts
    if (mapOverride !== undefined) {
      opts = { ...this.opts, map: mapOverride }
    }
    return new LazyResult(new Processor(), this._root, opts).stringify()
  }

  get css() {
    return this.stringify().css
  }

  get map() {
    return this.stringify().map
  }

  /**
   * A structured snapshot of the committed tree, restorable with
   * `postcss.fromJSON()` or `AtomicPipeline.fromJSON()`.
   */
  toJSON() {
    return this._root.toJSON()
  }

  warnings() {
    return this._messages.filter(i => i.type === 'warning')
  }

  toString() {
    return this.css
  }
}

AtomicPipeline.fromJSON = function (json, opts = {}) {
  return new AtomicPipeline(fromJSON(json), opts)
}

AtomicPipeline.restore = AtomicPipeline.fromJSON

module.exports = AtomicPipeline
AtomicPipeline.default = AtomicPipeline

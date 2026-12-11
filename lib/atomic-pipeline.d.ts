import Document from './document.js'
import { SourceMap } from './postcss.js'
import { AcceptedPlugin } from './postcss.js'
import Result, { Message, ResultOptions } from './result.js'
import Root from './root.js'
import Warning from './warning.js'

declare namespace AtomicPipeline {
  export interface AtomicRunOptions {
    /**
     * Override the source-map options for this transaction only.
     */
    map?: ResultOptions['map']
    /**
     * An `AbortSignal`. When aborted, the transaction is discarded and the
     * previously committed snapshot is preserved.
     */
    signal?: AbortSignal
  }

  export { AtomicPipeline_ as default }
}

/**
 * A transactional plugin pipeline with snapshot isolation.
 *
 * Every `apply()`/`applySync()` batch runs on a private clone of the last
 * committed tree. The clone replaces the committed snapshot only when the
 * whole batch succeeds; plugin errors and aborts leave the previous result
 * intact.
 *
 * ```js
 * const pipeline = new postcss.AtomicPipeline(css, { from: 'a.css' })
 * await pipeline.apply([autoprefixer, cssnano])
 * pipeline.css // output of the committed snapshot
 * ```
 */
declare class AtomicPipeline_<RootNode = Document | Root> {
  /**
   * Output CSS of the last committed snapshot, stringified on demand.
   */
  get css(): string

  /**
   * Source map of the last committed snapshot, when map generation is on.
   */
  get map(): SourceMap

  /**
   * Messages accumulated from every successfully committed transaction.
   */
  get messages(): Message[]

  /**
   * Options passed to the constructor.
   */
  get opts(): ResultOptions

  /**
   * The committed style tree. It is never mutated by a running, failed or
   * aborted transaction.
   */
  get root(): RootNode

  /**
   * Monotonically increasing counter; bumped on construction and on every
   * successful commit.
   */
  get version(): number

  /**
   * The error thrown by the most recent failed transaction, or `null` after a
   * successful one.
   */
  get lastError(): Error | null

  /**
   * The `Result` of the most recent successful transaction (the initial
   * parse before any `apply()`). Failed and aborted transactions never
   * replace it.
   */
  get lastResult(): Result<RootNode>

  get [Symbol.toStringTag](): string

  /**
   * @param css  CSS string, parsed `Root`/`Document`, `LazyResult` or
   *             `Result`. Trees are cloned on entry.
   * @param opts Options forwarded to parsing and stringification.
   */
  constructor(
    css: string | RootNode | Result<RootNode>,
    opts?: ResultOptions
  )

  /**
   * Apply one batch of plugins or edits atomically. The batch commits only
   * when every plugin settles successfully; otherwise the previous snapshot
   * is preserved and the returned promise rejects with the plugin error.
   */
  apply(
    edits: AcceptedPlugin | AcceptedPlugin[],
    runOpts?: AtomicPipeline.AtomicRunOptions
  ): Promise<Result<RootNode>>

  /**
   * Synchronous counterpart of `apply()`. Throws the same errors as
   * `LazyResult#sync()` (including the async-plugin error) without touching
   * the committed snapshot on failure.
   */
  applySync(
    edits: AcceptedPlugin | AcceptedPlugin[],
    runOpts?: AtomicPipeline.AtomicRunOptions
  ): Result<RootNode>

  /**
   * Stringify the committed snapshot. Never observes a half-finished
   * transaction.
   */
  stringify(mapOverride?: ResultOptions['map']): Result<RootNode>

  /**
   * Structured snapshot of the committed tree, restorable with
   * `AtomicPipeline.fromJSON()` or `postcss.fromJSON()`.
   */
  toJSON(): object

  /**
   * Warnings accumulated from committed transactions.
   */
  warnings(): Warning[]

  toString(): string

  /**
   * Restore a pipeline from a `toJSON()` snapshot.
   */
  static fromJSON<RootNode = Document | Root>(
    json: object,
    opts?: ResultOptions
  ): AtomicPipeline_<RootNode>
}

declare class AtomicPipeline<
  RootNode = Document | Root
> extends AtomicPipeline_<RootNode> {}

export = AtomicPipeline

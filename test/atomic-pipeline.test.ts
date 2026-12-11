import { delay } from 'nanodelay'
import { test } from 'uvu'
import { equal, instance, is, match, ok, throws, type } from 'uvu/assert'

import AtomicPipeline from '../lib/atomic-pipeline.js'
import postcss, { parse, Plugin, Result, Root, Rule } from '../lib/postcss.js'
import Processor from '../lib/processor.js'

let CSS = [
  'a {',
  '  color: red;',
  '  /* header comment */',
  '  font-size: 12px;',
  '}',
  '@media screen {',
  '  b { color: green; }',
  '}',
  '/* trailing */'
].join('\n')

let replaceColor = (withValue: string): Plugin => ({
  postcssPlugin: 'replace-color',
  Declaration: {
    color(decl) {
      decl.value = withValue
    }
  }
})
;(replaceColor as any).postcss = true

let removeFontSize: Plugin = {
  postcssPlugin: 'remove-font-size',
  Declaration: {
    'font-size'(decl) {
      decl.remove()
    }
  }
}

function throwingPlugin(message: string): Plugin {
  return {
    postcssPlugin: 'throwing',
    Once() {
      throw new Error(message)
    }
  }
}

let asyncRejecting: Plugin = {
  postcssPlugin: 'async-rejecting',
  async Once() {
    await delay(1)
    throw new Error('async boom')
  }
}

test('parses CSS and exposes the committed snapshot', () => {
  let pipeline = new AtomicPipeline<Root>(CSS, { from: 'a.css' })
  is(pipeline.version, 1)
  is(pipeline.root.type, 'root')
  is(pipeline.css, CSS)
  is(`${pipeline}`, CSS)
  equal(pipeline.messages, [])
  is(pipeline.lastError, null)
  is(Object.prototype.toString.call(pipeline), '[object AtomicPipeline]')
})

test('accepts a Root, Result and LazyResult input', () => {
  let root = parse(CSS)
  let fromTree = new AtomicPipeline(root)
  is(fromTree.css, CSS)
  is(fromTree.root === root, false)

  let result = postcss([removeFontSize]).process(CSS).sync()
  let fromResult = new AtomicPipeline(result)
  is(fromResult.css, result.root.toString())
  is(fromResult.root === result.root, false)

  let lazy = postcss([removeFontSize]).process(CSS)
  let fromLazy = new AtomicPipeline(lazy)
  is(fromLazy.css, lazy.root.toString())
})

test('isolates the caller tree: mutations never leak back', () => {
  let root = parse(CSS)
  let pipeline = new AtomicPipeline(root)
  pipeline.applySync(() => {})
  root.walkDecls('color', decl => {
    decl.value = 'black'
  })
  is(pipeline.css, CSS)
})

test('applies function plugins and visitor plugins serially', async () => {
  let pipeline = new AtomicPipeline(CSS)
  let result = await pipeline.apply([
    (root2: Root) => {
      root2.walkRules(rule => {
        rule.selector = rule.selector + '-x'
      })
    },
    replaceColor('blue')
  ])
  instance(result, Result)
  is(pipeline.version, 2)
  match(pipeline.css, /a-x \{/)
  match(pipeline.css, /color: blue/)
  match(pipeline.css, /b-x \{ color: blue/)
  // untouched declarations and all comments survive
  match(pipeline.css, /font-size: 12px/)
  match(pipeline.css, /\/\* header comment \*\//)
  match(pipeline.css, /\/\* trailing \*\//)
})

test('overlapping edits in one batch match the serial reference', async () => {
  let input = 'a { x: 1; y: 2; }'
  let first: Plugin = {
    postcssPlugin: 'rename-x',
    Declaration: {
      x(decl) {
        decl.prop = 'z'
      }
    }
  }
  let second: Plugin = {
    postcssPlugin: 'bump-z',
    Declaration: {
      z(decl) {
        decl.value = '9'
      }
    }
  }

  let referenceLazy = postcss([first, second]).process(input)
  let reference = referenceLazy.sync().root.toString()
  let pipeline = new AtomicPipeline(input)
  await pipeline.apply([first, second])
  is(pipeline.css, reference)

  // Same plugins split across transactions must give the same final tree.
  let split = new AtomicPipeline(input)
  await split.apply(first)
  await split.apply(second)
  is(split.css, reference)
})

test('matches the independent serial reference: CSS, order, comments', async () => {
  let plugins: Plugin[] = [
    replaceColor('navy'),
    removeFontSize,
    {
      postcssPlugin: 'prepend-rule',
      Once(root2: Root) {
        root2.prepend(new Rule({ selector: 'first', nodes: [] }))
      }
    },
    {
      postcssPlugin: 'comment-at-exit',
      OnceExit(root2: Root) {
        root2.append({ text: 'exit comment' })
      }
    }
  ]

  let referenceLazy = new Processor(plugins).process(CSS, { from: 'a.css' })
  let referenceResult = referenceLazy.sync()
  let reference = referenceResult.root.toString()
  let pipeline = new AtomicPipeline<Root>(CSS, { from: 'a.css' })
  await pipeline.apply(plugins)

  is(pipeline.css, reference)
  let pipelineOrder: string[] = []
  pipeline.root.walk(node => {
    pipelineOrder.push(node.type + ':' + (node.type === 'rule' ? node.selector : ''))
  })
  let refOrder: string[] = []
  referenceResult.root.walk(node => {
    refOrder.push(node.type + ':' + (node.type === 'rule' ? node.selector : ''))
  })
  equal(pipelineOrder, refOrder)
})

test('matches the serial reference with source maps', async () => {
  let opts = { from: 'in.css', to: 'out.css', map: { inline: false } }
  let plugins = [replaceColor('teal'), removeFontSize]

  let referenceLazy = new Processor(plugins).process(CSS, opts)
  referenceLazy.sync()
  let reference = referenceLazy.css
  let pipeline = new AtomicPipeline(CSS, opts)
  await pipeline.apply(plugins)
  let atomic = pipeline.stringify()

  is(atomic.css, reference)
  is(
    JSON.stringify(atomic.map.toJSON()),
    JSON.stringify(referenceLazy.map.toJSON())
  )

  // Inline maps also match end to end.
  let inlineOpts = { from: 'in.css', to: 'out.css', map: { inline: true } }
  let refInlineLazy = new Processor(plugins).process(CSS, inlineOpts)
  refInlineLazy.sync()
  let refInline = refInlineLazy.css
  let pipelineInline = new AtomicPipeline(CSS, inlineOpts)
  await pipelineInline.apply(plugins)
  is(pipelineInline.css, refInline)
})

test('preserves the previous full result after a sync plugin throw', async () => {
  let pipeline = new AtomicPipeline(CSS)
  await pipeline.apply(replaceColor('blue'))
  let committed = pipeline.css
  let committedRoot = pipeline.root

  throws(() => {
    pipeline.applySync(throwingPlugin('sync boom'))
  }, /sync boom/)

  is(pipeline.css, committed)
  is(pipeline.root, committedRoot)
  is(pipeline.version, 2)
  is(pipeline.lastError!.message, 'sync boom')

  // Pipeline keeps working after the failed transaction.
  await pipeline.apply(removeFontSize)
  match(pipeline.css, /color: blue/)
  is(pipeline.css.includes('font-size'), false)
  is(pipeline.lastError, null)
})

test('preserves the previous full result after an async rejection', async () => {
  let pipeline = new AtomicPipeline(CSS)
  await pipeline.apply(replaceColor('blue'))
  let committed = pipeline.css
  let committedResult = pipeline.lastResult

  await pipeline.apply(asyncRejecting).then(
    () => {
      throw new Error('should have rejected')
    },
    (error: Error) => is(error.message, 'async boom')
  )

  is(pipeline.css, committed)
  is(pipeline.version, 2)
  is(pipeline.lastError!.message, 'async boom')
  is(pipeline.lastResult, committedResult)
  // The retained result still stringifies to the committed snapshot.
  is(committedResult.root.toString(), committed)

  // Partial edits made before the rejection never become visible.
  let partial: Plugin = {
    postcssPlugin: 'partial',
    async Once(root2: Root) {
      root2.walkDecls('font-size', decl => {
        decl.remove()
      })
      await delay(1)
      throw new Error('late failure')
    }
  }
  await pipeline.apply(partial).catch(() => {})
  match(pipeline.css, /font-size: 12px/)
})

test('abort discards the transaction and keeps the snapshot', async () => {
  let pipeline = new AtomicPipeline(CSS)
  await pipeline.apply(replaceColor('blue'))
  let committed = pipeline.css

  let controller = new AbortController()
  let job = pipeline.apply(
    [
      () => delay(20),
      (root2: Root) => {
        root2.walkDecls('font-size', d => {
          d.remove()
        })
      }
    ],
    { signal: controller.signal }
  )
  controller.abort()

  await job.then(
    () => {
      throw new Error('should have rejected')
    },
    (error: Error) => is(error.name, 'AbortError')
  )

  is(pipeline.css, committed)
  is(pipeline.version, 2)

  // An already-aborted signal rejects before any work starts.
  let preAborted = new AbortController()
  preAborted.abort()
  await pipeline
    .apply(removeFontSize, { signal: preAborted.signal })
    .catch(error => is(error.name, 'AbortError'))
  is(pipeline.css, committed)

  // Abort is transaction-scoped: a later run without an aborted signal
  // commits normally and the previous snapshot is still the fallback.
  await pipeline.apply(removeFontSize)
  is(pipeline.css.includes('font-size'), false)
  is(pipeline.version, 3)
})

test('abort before any plugin settles leaves no unhandled rejection', async () => {
  let pipeline = new AtomicPipeline(CSS)
  let controller = new AbortController()
  let unhandled: unknown[] = []
  let onUnhandled = (reason: unknown): void => {
    unhandled.push(reason)
  }
  process.on('unhandledRejection', onUnhandled)

  let job = pipeline.apply(
    [() => delay(20), removeFontSize],
    { signal: controller.signal }
  )
  controller.abort()
  await job.catch(() => {})
  await delay(40)
  process.off('unhandledRejection', onUnhandled)
  equal(unhandled, [])
})

test('abort delivered while the transaction is running discards it', async () => {
  let pipeline = new AtomicPipeline(CSS)
  await pipeline.apply(replaceColor('blue'))
  let committed = pipeline.css

  let controller = new AbortController()
  // Defer the abort past the transaction-chain microtask so the signal
  // listener is already attached when the event fires.
  let job = pipeline.apply(
    [
      () => delay(30),
      (root2: Root) => {
        root2.walkDecls('font-size', d => {
          d.remove()
        })
      }
    ],
    { signal: controller.signal }
  )
  await delay(5)
  controller.abort()

  await job.then(
    () => {
      throw new Error('should have rejected')
    },
    (error: Error) => is(error.name, 'AbortError')
  )
  is(pipeline.css, committed)
  is(pipeline.version, 2)
})

test('abort while a plugin promise is pending discards the run', async () => {
  let pipeline = new AtomicPipeline('a { color: red; }')
  let controller = new AbortController()
  let unblock: () => void = () => {}
  let blocked = new Promise<void>(resolve => {
    unblock = resolve
  })

  let job = pipeline.apply([() => blocked], {
    signal: controller.signal
  })
  await delay(10)
  // Abort while the plugin is still in flight, then let it resolve. The
  // abandoned run's settlement must be swallowed, not become unhandled.
  controller.abort()
  unblock()

  await job.then(
    () => {
      throw new Error('should have rejected')
    },
    (error: Error) => is(error.name, 'AbortError')
  )
  is(pipeline.css, 'a { color: red; }')
  is(pipeline.version, 1)
})

test('removes its abort listener once the transaction settles', async () => {
  let pipeline = new AtomicPipeline(CSS)
  // A signal stand-in that records listener attachment/removal, since the
  // platform AbortSignal does not expose a listener count.
  let attached = 0
  let removed = 0
  let signal = {
    aborted: false,
    addEventListener() {
      attached++
    },
    removeEventListener() {
      removed++
    }
  } as unknown as AbortSignal

  await pipeline.apply(replaceColor('blue'), { signal })
  is(attached, 1)
  is(removed, 1)
})

test('map getter returns the committed source map', async () => {
  let pipeline = new AtomicPipeline(CSS, {
    from: 'in.css',
    to: 'out.css',
    map: { inline: false }
  })
  await pipeline.apply(replaceColor('blue'))
  ok(pipeline.map)
  let raw = pipeline.map.toJSON()
  is(Array.isArray(raw.mappings), false)
  ok(typeof raw.mappings === 'string')
})

test('sync apply with abort signal throws and preserves state', () => {
  let pipeline = new AtomicPipeline(CSS)
  let controller = new AbortController()
  controller.abort()
  throws(
    () => pipeline.applySync(removeFontSize, { signal: controller.signal }),
    (error: Error) => error.name === 'AbortError'
  )
  is(pipeline.css, CSS)
})

test('async plugin in applySync raises the LazyResult async error', () => {
  let pipeline = new AtomicPipeline(CSS)
  throws(
    () => pipeline.applySync([() => delay(1)]),
    /Use process\(css\)\.then\(cb\)/
  )
  is(pipeline.css, CSS)
})

test('rejects invalid edits without touching state', async () => {
  let pipeline = new AtomicPipeline(CSS)
  // @ts-expect-error testing runtime validation
  await pipeline.apply(42).then(
    () => {
      throw new Error('should reject')
    },
    (error: Error) => match(error.message, /is not a PostCSS plugin/)
  )
  is(pipeline.version, 1)
  is(pipeline.css, CSS)
})

test('applySync throws on invalid edits without touching state', () => {
  let pipeline = new AtomicPipeline(CSS)
  throws(
    // @ts-expect-error testing runtime validation
    () => pipeline.applySync(42),
    /is not a PostCSS plugin/
  )
  is(pipeline.version, 1)
  is(pipeline.css, CSS)
  ok(pipeline.lastError)
})

test('accumulates warnings across committed transactions only', async () => {
  let warner = (text: string): Plugin => ({
    postcssPlugin: 'warner-' + text,
    Once(_root, { result }) {
      result.warn(text, { plugin: 'warner-' + text })
    }
  })
  let pipeline = new AtomicPipeline(CSS)
  await pipeline.apply(warner('one'))
  await pipeline.apply(warner('two')).catch(() => {})
  await pipeline
    .apply([warner('three'), throwingPlugin('boom')])
    .catch(() => {})

  let texts = pipeline.warnings().map(w => w.text)
  equal(texts, ['one', 'two'])
})

test('supports prepare()-based plugins like the serial processor', async () => {
  let prepared: Plugin = {
    postcssPlugin: 'prepared',
    prepare() {
      let seen: string[] = []
      return {
        postcssPlugin: 'prepared',
        Declaration: {
          color(decl) {
            seen.push(decl.value)
            decl.value = 'prepared'
          }
        },
        OnceExit() {
          if (seen.length === 0) throw new Error('visitor never ran')
        }
      }
    }
  }

  let referenceLazy = postcss([prepared]).process(CSS)
  let reference = referenceLazy.sync().root.toString()
  let pipeline = new AtomicPipeline(CSS)
  await pipeline.apply(prepared)
  is(pipeline.css, reference)
  match(pipeline.css, /color: prepared/)
})

test('preserves plugin error semantics: plugin name on CssSyntaxError', async () => {
  let badCss: Plugin = {
    postcssPlugin: 'bad-css-maker',
    Once(root2: Root) {
      throw new postcss.CssSyntaxError(
        'unclosed',
        1,
        1,
        'a {',
        'a.css',
        'bad-css-maker'
      )
    }
  }

  // The same error must surface identically through the serial processor...
  let serialError: Error | undefined
  try {
    postcss([badCss]).process(CSS).sync()
  } catch (e) {
    serialError = e as Error
  }
  ok(serialError)
  is(serialError!.name, 'CssSyntaxError')
  is((serialError as any).plugin, 'bad-css-maker')

  // ...and through the atomic pipeline, without committing anything.
  let pipeline = new AtomicPipeline(CSS)
  await pipeline.apply(badCss).catch(error => {
    is(error.name, 'CssSyntaxError')
    is(error.plugin, 'bad-css-maker')
  })
  is(pipeline.css, CSS)
})

test('toJSON/fromJSON round-trips the committed snapshot', () => {
  let pipeline = new AtomicPipeline(CSS)
  pipeline.applySync(replaceColor('blue'))
  let json = pipeline.toJSON()
  type(json, 'object')

  let restored = AtomicPipeline.fromJSON(json)
  is(restored.css, pipeline.css)
  is(restored.version, 1)
  is(postcss.fromJSON(json).toString(), pipeline.css)
})

test('stringify is independent of in-flight transactions', async () => {
  let pipeline = new AtomicPipeline(CSS)
  let blocker: Plugin = {
    postcssPlugin: 'blocker',
    Once() {
      return delay(25)
    }
  }
  let job = pipeline.apply(blocker)
  // The committed snapshot remains stringifiable while the clone is in flight.
  is(pipeline.css, CSS)
  await job
  is(pipeline.css, CSS)
})

test('map override per transaction does not mutate base opts', async () => {
  let pipeline = new AtomicPipeline(CSS, { from: 'in.css' })
  await pipeline.apply(replaceColor('blue'), {
    map: { inline: false }
  })
  is(pipeline.opts.map, undefined)
  let mapped = pipeline.stringify({ inline: false })
  ok(mapped.map)
  is(pipeline.opts.map, undefined)
})

test('document inputs stay isolated across transactions', async () => {
  let document = postcss.document()
  document.append(parse('a { color: red; }'))
  let pipeline = new AtomicPipeline(document)
  is(pipeline.root.type, 'document')
  await pipeline.apply(replaceColor('blue'))
  match(pipeline.css, /color: blue/)
  is(document.toString(), 'a { color: red; }')
})

test('normalizes plugin creators and nested plugin sets like Processor', async () => {
  let creator = (): Plugin => ({
    postcssPlugin: 'creator',
    Declaration: {
      color(decl) {
        decl.value = 'creator'
      }
    }
  })
  ;(creator as any).postcss = true

  // The nested set edits a different property, so the two plugins do not
  // fight over the same declaration's clean mark.
  let bundle = {
    plugins: [
      (root2: Root) => {
        root2.walkDecls('font-size', decl => {
          decl.prop = 'font-weight'
        })
      }
    ]
  } as unknown as Plugin

  let referenceLazy = postcss([creator(), bundle]).process(CSS)
  let reference = referenceLazy.sync().root.toString()

  let pipeline = new AtomicPipeline(CSS)
  await pipeline.apply([creator as unknown as Plugin, bundle])
  is(pipeline.css, reference)
})

test('carries a previous source map from a Result input', async () => {
  let first = postcss([replaceColor('olive')]).process(CSS, {
    from: 'in.css',
    to: 'mid.css',
    map: { inline: false }
  })
  first.sync()

  // Reference: feed the Result straight into another serial processor.
  let refLazy = postcss([removeFontSize]).process(first, {
    from: 'mid.css',
    to: 'out.css',
    map: { inline: false }
  })
  refLazy.sync()
  let referenceCss = refLazy.css
  let referenceMap = refLazy.map

  let pipeline = new AtomicPipeline(first, {
    from: 'mid.css',
    to: 'out.css',
    map: { inline: false }
  })
  await pipeline.apply(removeFontSize)
  let atomic = pipeline.stringify()

  is(atomic.css, referenceCss)
  is(
    JSON.stringify(atomic.map.toJSON()),
    JSON.stringify(referenceMap.toJSON())
  )
})

test('surfaces CssSyntaxError from invalid input like LazyResult', () => {
  throws(
    () => new AtomicPipeline('a {'),
    (error: Error) => error.name === 'CssSyntaxError'
  )
})

test('adopts a previous map from a LazyResult with map options', () => {
  let lazy = postcss([replaceColor('blue')]).process(CSS, {
    from: 'in.css',
    to: 'mid.css',
    map: { inline: false }
  })
  lazy.sync()
  ok(lazy.map)
  let pipeline = new AtomicPipeline(lazy, { from: 'mid.css' })
  let mapOpts = pipeline.opts.map as { prev: unknown; inline: boolean }
  is(mapOpts.prev, lazy.map)
  is(mapOpts.inline, false)
})

test('honors a custom parser and syntax', () => {
  let customParser = (input: { toString(): string } | string): Root =>
    parse(input.toString().replace('red', 'parsed'))
  let viaParser = new AtomicPipeline('a { color: red; }', {
    parser: customParser as postcss.Parser
  })
  match(viaParser.css, /color: parsed/)

  let syntax = {
    parse: customParser,
    stringify: postcss.stringify
  }
  let viaSyntax = new AtomicPipeline('a { color: red; }', {
    syntax: syntax as any
  })
  match(viaSyntax.css, /color: parsed/)

  // A parser module exposing `.parse` (rather than being callable itself).
  let parserModule = { parse: customParser }
  let viaModule = new AtomicPipeline('a { color: red; }', {
    parser: parserModule as any
  })
  match(viaModule.css, /color: parsed/)
})

test('empty batch commits a semantically identical clone', async () => {
  let pipeline = new AtomicPipeline(CSS)
  let before = pipeline.root
  await pipeline.apply([])
  is(pipeline.version, 2)
  is(pipeline.css, CSS)
  is(pipeline.root === before, false)
})

test('overlapping async transactions commit in call order', async () => {
  let pipeline = new AtomicPipeline('a { color: red; width: 1px; }')

  let first = pipeline.apply([
    {
      postcssPlugin: 'slow-first',
      Once(root2: Root) {
        return delay(20).then(() => {
          root2.walkDecls('color', decl => {
            decl.value = 'first'
          })
        })
      }
    }
  ])
  let second = pipeline.apply([
    {
      postcssPlugin: 'fast-second',
      Once(root2: Root) {
        root2.walkDecls('width', decl => {
          decl.value = '2px'
        })
      }
    }
  ])

  let [firstResult, secondResult] = await Promise.all([first, second])
  instance(firstResult, Result)
  instance(secondResult, Result)
  // Both edits are present, and the faster second transaction still waited
  // for the slower first one before cloning its snapshot.
  match(pipeline.css, /color: first/)
  match(pipeline.css, /width: 2px/)
  is(pipeline.version, 3)
})

test.run()

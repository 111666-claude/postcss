import postcss, { Document, PluginCreator } from '../lib/postcss.js'
import type AtomicPipeline from '../lib/atomic-pipeline.js'
import { RootRaws } from '../lib/root.js'

const plugin: PluginCreator<string> = prop => {
  return {
    Declaration: (decl, { Comment, result }) => {
      if (decl.prop === prop) {
        decl.warn(result, `${decl.prop} found in ${decl.parent?.nodes.length}`)
        decl.replaceWith(new Comment({ text: `${decl.prop} removed` }))
      }
    },
    postcssPlugin: 'remover'
  }
}

plugin.postcss = true

postcss([plugin])
  .process('h1{color: black;}', {
    from: undefined
  })
  .then(result => {
    console.log(result.root.parent)
    console.log(result.css)
  })

function parseMarkdown(): Document {
  return new Document()
}

let doc = postcss().process('a{}', { parser: parseMarkdown }).root
console.log(doc.toString())

function importantCanBeUndefined(): void {
  let root = postcss.parse('a{color:black}')
  let rule = root.nodes[0]
  if (rule.type !== 'rule') return
  let decl = rule.first
  if (decl?.type !== 'decl') return
  let important: boolean | undefined = decl.important
  console.log(important)
}
importantCanBeUndefined()

function parentCanNarrowType(): never | void {
  let atRule = postcss.parse('@a{b{}}').first
  if (atRule?.type !== 'atrule') return
  let rule = atRule.first
  if (rule?.type !== 'rule') return
  let parent = rule.parent
  switch (parent?.type) {
    case undefined:
      console.log('ok')
      break
    case 'atrule':
      console.log(parent.params)
      break
    case 'root':
      {
        let raws: RootRaws = parent.raws
        console.log(raws)
      }
      break
    case 'rule':
      console.log(rule.selector)
      break
    default: {
      let exhaustiveCheck: never = parent
      return exhaustiveCheck
    }
  }
}
parentCanNarrowType()

function atomicPipelineTypes(): void {
  let pipeline = new postcss.AtomicPipeline<import('../lib/root.js').default>(
    'a {}',
    { from: 'a.css' }
  )
  let root: import('../lib/root.js').default = pipeline.root
  console.log(root.type)

  let version: number = pipeline.version
  console.log(version)

  let messages: import('../lib/result.js').Message[] = pipeline.messages
  console.log(messages.length)

  let error: Error | null = pipeline.lastError
  console.log(error)

  let applied = pipeline.apply([
    (tree: import('../lib/root.js').default) => {
      tree.append('b {}')
    }
  ])
  void applied.then(result => {
    console.log(result.css)
  })

  let synced = pipeline.applySync([])
  console.log(synced.css)

  let stringified = pipeline.stringify()
  console.log(stringified.css)

  let json: object = pipeline.toJSON()
  let restored: AtomicPipeline<import('../lib/root.js').default> =
    postcss.AtomicPipeline.fromJSON<import('../lib/root.js').default>(json)
  console.log(restored.css)

  let controller = new AbortController()
  void pipeline.apply([], {
    signal: controller.signal,
    map: { inline: false }
  })
}
atomicPipelineTypes()

export default plugin

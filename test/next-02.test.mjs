import assert from 'node:assert/strict'
import fsp, { mkdtemp, readFile, rm } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { apply } from '../lib/index.mjs'
import { buttonsOf, createReact, flatten, labelOf, textOfTree } from './fake-react.mjs'
import { createFakeHost } from './fake-tavern.mjs'

const dir = await mkdtemp(path.resolve('.next-02-'))
const host = createFakeHost({ dir })
const A = '/cards/a.json', B = '/cards/b.json'
const titles = ['白塔', '钟楼', '港口', '驿站']
for (const [card, name] of [[A, '甲卡'], [B, '乙卡']]) {
  host.addCard(card, { spec: 'chara_card_v2', spec_version: '2.0', data: {
    name, description: '原文', character_book: { entries: titles.map((comment, id) => ({ id, comment, content: '旧正文' })) },
  } })
}
const cleanups = []
const fake = createReact()
const { setInterval, clearInterval } = globalThis
const timers = new Set()
try {
  await apply({ tavern: host.tavern, logger: { warn() {} }, effect(fn) { cleanups.push(fn()) } }, { dataDir: dir, notifyWindowMs: 30_000 })
  let client
  globalThis.window = { __ModuleLoader__: { load: entry => { client = entry.factory(() => fake.React).__test } } }
  await import('../lib/client.js')
  globalThis.setInterval = fn => { timers.add(fn); return fn }
  globalThis.clearInterval = fn => timers.delete(fn)
  const calls = []
  const ui = { callHost(name, args) { calls.push([name, args]); return host.call(name, args) } }
  const render = (visible = true) => fake.render(fake.React.createElement(client.Panel, { ui, visible }))
  const click = (tree, test) => buttonsOf(tree).find(test).props.onClick()
  const poll = async () => { for (const fn of [...timers]) await fn(); return await render() }
  const cardRow = (tree, card) => flatten(tree).find(node => node.props?.['data-library-card'] === card)
  const summary = () => host.call('card-diff:overview', { summaryOnly: true })
  const row = (data, card) => data.cards.find(item => item.card === card)
  await host.call('card-diff:baseline', { card: A })
  await host.call('card-diff:baseline', { card: B })
  const indexBefore = await readFile(host.indexPath())
  await host.setField(A, '/data/character_book/entries/0/content', '新正文')
  await host.setField(B, '/data/description', '乙的改动')
  await wait(25)
  let tree = await render()
  tree = await poll()
  assert.ok(cardRow(tree, A), '有尚未落盘变化的卡不折叠')
  assert.match(labelOf(cardRow(tree, A)), /1 条未落盘/)
  assert.match(labelOf(cardRow(tree, B)), /1 条未落盘/)
  assert.equal(row(await summary(), B).recent.length, 0)
  assert.equal(calls.some(([name]) => name === 'card-diff:timeline'), false)
  assert.deepEqual(await readFile(host.indexPath()), indexBefore)

  click(tree, node => node.props['data-library-card'] === A)
  tree = await render()
  assert.match(textOfTree(tree), /世界书：白塔/)
  const first = row(await summary(), A).recent[0]
  assert.ok(first)
  assert.equal(row(await summary(), B).recent.length, 0)

  await host.mutate(A, raw => raw.data.character_book.entries.forEach(entry => { entry.content += '再次改动' }))
  await wait(25)
  await render(false)
  assert.equal(timers.size, 0)
  assert.equal(row(await summary(), A).recent.length, 1)
  tree = await render()
  const history = row(await summary(), A).recent
  assert.deepEqual(history[0], first)
  assert.equal(history.length, 2)
  assert.match(textOfTree(tree), /世界书 4 条/)
  assert.equal(row(await summary(), B).recent.length, 0)

  click(tree, node => labelOf(node) === '全库流')
  tree = await render()
  tree = await poll()
  const article = flatten(tree).find(node => node.type === 'article' && textOfTree(node).includes(history[1].summary))
  assert.ok(article)
  assert.ok(textOfTree(article).startsWith(history[1].summary))
  assert.equal(flatten(tree).find(node => node.type === 'strong' && labelOf(node) === history[1].summary).props.style.overflowWrap, 'anywhere')
  const append = fsp.appendFile
  fsp.appendFile = async () => { throw new Error('模拟历史追加失败') }
  syncBuiltinESMExports()
  try {
    click(tree, node => node.props['data-library-card'] === B)
    tree = await render()
    tree = await poll()
    assert.match(textOfTree(tree), /这张卡还有 1 条未落盘/)
    assert.equal(row(await summary(), B).recent.length, 0)
    assert.ok(!buttonsOf(tree).some(node => /恢复/.test(labelOf(node))))
  } finally {
    fsp.appendFile = append
    syncBuiltinESMExports()
  }
  console.log('next-02: 全库不结算、选卡限定、隐藏停刷、续改追加、摘要顺序、失败无伪版本通过')
} finally {
  fake.unmount()
  Object.assign(globalThis, { setInterval, clearInterval })
  delete globalThis.window
  for (const cleanup of cleanups) await cleanup?.()
  await rm(dir, { recursive: true, force: true })
}

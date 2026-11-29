// 票 12 回归：规格收尾显示（故事 2/13 结构行旧新值、19 大规模变更标签、7 本条含 N 次写入）。
// 两部分接缝：
//   A) 真 client（lib/client.js 经 __ModuleLoader__）+ fakeReact：直接断言面板文本与按需读取。
//   B) 真 client + 真实 apply + 假 ctx.tavern 的 handle：历史从真实处理器来，界面只是它的投影。
// 旧断言一条不放宽：通知次数仍由 ticket-01 直接断言数值，这里只补界面上的新标签。
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createFakeHost } from './fake-tavern.mjs'
import { createReact, textOfTree, buttonsOf, labelOf, flatten } from './fake-react.mjs'
import { apply as pluginApply } from '../lib/index.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CARD = '/cards/a.json'
const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })
const results = []
let failures = 0

async function check(label, fn) {
  try {
    await fn()
    results.push('  ok   ' + label)
  } catch (error) {
    failures += 1
    results.push('  FAIL ' + label + '\n       ' + String((error && error.stack) || error).split('\n').slice(0, 6).join('\n       '))
  }
}

function createCtx(host) {
  const disposers = []
  return {
    tavern: host.tavern,
    get: name => (name === 'tavern' ? host.tavern : undefined),
    logger: { info() {}, warn() {}, error() {} },
    effect(fn) {
      const wrapped = fn()
      disposers.push(typeof wrapped === 'function' ? wrapped : () => {})
      return () => {}
    },
    disposeAll() { for (const fn of disposers.splice(0)) fn() },
  }
}

async function startPlugin(host, config = {}) {
  const ctx = createCtx(host)
  await pluginApply(ctx, { dataDir: host.dir, notifyWindowMs: 30, checkpointEvery: 999, ...config })
  return ctx
}

async function loadClient(tag) {
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?ticket12=' + tag) } finally { delete globalThis.window }
  return loaded[0].factory(() => fakeReactOf(tag).React).__test
}

// 每个用例一套独立的 hooks 槽位：同一条 import 被多处复用时不能共用 state。
const reactByTag = new Map()
function fakeReactOf(tag) {
  if (!reactByTag.has(tag)) reactByTag.set(tag, createReact())
  return reactByTag.get(tag)
}

const overviewOf = cards => ({
  schemaVersion: 2, readOnly: false, format: null, migration: null, lastError: '', health: null,
  settings: { recording: true, persisted: true, error: '', source: 'index', confirmed: true },
  cards,
})

const cardRow = () => ({
  card: CARD, name: '卡A', hasImage: false, entries: 1, lastSeq: 1, damaged: false, needsAnchor: false, keep: 200,
  baseline: { revision: 0, origin: 'first-capture', at: '2026-11-16T09:00:00.000Z', seq: 0 },
  recent: [], orphan: null, inheritedFrom: null,
})

const withLocalStorage = fn => async () => {
  globalThis.localStorage = { getItem: () => CARD, setItem() {}, removeItem() {} }
  try { await fn() } finally { delete globalThis.localStorage }
}

// --------------------------- 1（故事 2/13）结构行也显示路径与上下堆叠的旧新值

await check('侧栏：集合开场白改动按条目变更卡片展示（取消整段数组裸 JSON），单条超长开场白按需分块读取', withLocalStorage(async () => {
  const client = await loadClient('structural-values')
  const fake = fakeReactOf('structural-values')
  const calls = []
  const longText = '新开场首行摘要\n' + '长开场白正文段落内容。'.repeat(6500)
  const entry = {
    seq: 4, at: '2026-11-16T10:00:00.000Z', notifications: 1, unstable: false, origin: 'observe',
    changesTotal: 1, groups: [{ id: 'greetings', label: '开场白', count: 1, open: true }],
    changes: [{
      path: '/alternate_greetings', kind: 'changed', group: 'greetings', structural: true,
      itemsTotal: 1,
      items: [{ op: 'added', kind: 'value', identity: { kind: 'value', value: longText }, indexTo: 1, preview: longText.slice(0, 120) }],
      from: { present: true, value: ['旧开场'] },
      to: { present: true, omitted: longText.length + 20, json: true },
    }],
    entryCards: [{
      cardId: '/alternate_greetings#@+1',
      aggregated: true,
      group: 'greetings',
      kind: 'added',
      path: '/alternate_greetings/1',
      containerPath: '/alternate_greetings',
      from: { present: false },
      to: { present: true, omitted: longText.length, json: false },
      entry: { titleFrom: '', titleTo: '新开场首行摘要', hintFrom: '', hintTo: '', idFrom: '', idTo: '2', indexFrom: null, indexTo: 1, moved: false },
      identityPreview: longText.slice(0, 400) + ' …',
      identityLength: longText.length,
      restoreTarget: { path: '/alternate_greetings', item: { op: 'added', kind: 'value', indexTo: 1 } },
      fields: [],
    }],
  }
  const ui = {
    apiVersion: 8,
    async callHost(name, args) {
      calls.push([name, args])
      if (name === 'card-diff:overview') return overviewOf([cardRow()])
      if (name === 'card-diff:timeline') {
        return {
          card: CARD, baseline: cardRow().baseline, baselineSeq: 0, baselineReadable: true,
          entries: [entry], gaps: [], badLines: 0, cursor: null, total: 1, readableFrom: 0, retainedFrom: 0, replayable: true,
        }
      }
      if (name === 'card-diff:value') {
        const offset = args.offset || 0
        const chunk = longText.slice(offset, offset + 4096)
        return { present: true, text: chunk, next: offset + chunk.length < longText.length ? offset + chunk.length : null, total: longText.length, json: false }
      }
      throw new Error('未预期的处理器：' + name)
    },
    watchReply() { return () => {} },
    openOverlay() { return { close() {} } },
  }
  let tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 's12' }), 'panel-structural')
  let text = textOfTree(tree)
  assert.match(text, /开场白 #2 · 新开场首行摘要/, '开场白按条目变更卡片显示序号与首行摘要：' + text.slice(0, 300))
  assert.doesNotMatch(text, /\["旧开场"\]/, '不再把整段数组 JSON 字符串挂在侧栏')
  assert.ok(buttonsOf(tree).some(node => /恢复这条旧值/.test(labelOf(node))), '单条恢复入口照旧在')

  // 默认收起详情：点开卡片后按单条目分块读取超长正文
  const summaryNode = flatten(tree).find(n => n?.type === 'summary' && /开场白 #2/.test(textOfTree(n)))
  assert.ok(summaryNode, '开场白条目变更卡片可点击展开')
  await summaryNode.props.onClick({ preventDefault() {} })
  tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 's12' }), 'panel-structural')

  const readButton = buttonsOf(tree).find(node => /读取完整值（/.test(labelOf(node)))
  assert.ok(readButton, '折叠的单条长开场白必须有按需读取入口：' + JSON.stringify(buttonsOf(tree).map(labelOf)))
  assert.match(labelOf(readButton), new RegExp(String(longText.length)), '按钮写明要读多少字符')
  await readButton.props.onClick({})
  await new Promise(resolve => setTimeout(resolve, 10))
  tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 's12' }), 'panel-structural')
  text = textOfTree(tree)
  assert.match(text, new RegExp('已读取 ' + longText.length + ' 字符'), '按需读取后显示真实长度：' + text.slice(0, 400))
  const reads = calls.filter(([name]) => name === 'card-diff:value')
  assert.ok(reads.length >= 2, '长值必须分块读，不许一次全搬：' + reads.length)
  assert.ok(reads.every(([, args]) => args.card === CARD && args.seq === 4 && args.cardId === '/alternate_greetings#@+1' && args.side === 'to'),
    '分块读参数精确落在单条开场白卡片上：' + JSON.stringify(reads.map(([, args]) => args)))
  fake.unmount()
}))

// --------------------------- 2（故事 7）本条含 N 次写入

await check('侧栏：合并了多次写入的记录直接写「本条含 N 次写入」，只写一次时不编这句话', withLocalStorage(async () => {
  const client = await loadClient('writes-label')
  const fake = fakeReactOf('writes-label')
  const makeEntry = (seq, notifications) => ({
    seq, at: '2026-11-16T10:0' + seq + ':00.000Z', notifications, unstable: false, origin: 'observe',
    changesTotal: 1, groups: [{ id: 'core', label: '核心字段', count: 1, open: true }],
    changes: [{ path: '/description', kind: 'changed', group: 'core', from: { present: true, value: '旧' }, to: { present: true, value: '新' } }],
  })
  const ui = {
    apiVersion: 8,
    async callHost(name) {
      if (name === 'card-diff:overview') return overviewOf([cardRow()])
      if (name === 'card-diff:timeline') {
        return {
          card: CARD, baseline: cardRow().baseline, baselineSeq: 0, baselineReadable: true,
          entries: [makeEntry(1, 1), makeEntry(2, 3)], gaps: [], badLines: 0, cursor: null, total: 2, readableFrom: 0, retainedFrom: 0, replayable: true,
        }
      }
      throw new Error('未预期的处理器：' + name)
    },
    watchReply() { return () => {} },
    openOverlay() { return { close() {} } },
  }
  const tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 's12' }), 'panel-writes')
  const text = textOfTree(tree)
  assert.match(text, /本条含 3 次写入/, '合并了 3 次写入就必须这么说：' + text.slice(0, 400))
  assert.doesNotMatch(text, /本条含 1 次写入/, '只有一次写入时不编「本条含 N 次写入」')
  fake.unmount()
}))

// --------------------------- 3（真 handle + 真 client）结构大值分块读不破 RPC，写入次数来自真实合并

const realCase = body => async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-12-'))
  try {
    const host = createFakeHost({ dir })
    host.addCard(CARD, wrap({ name: '卡', description: '旧说明', first_mes: '旧开场', alternate_greetings: [] }))
    const ctx = await startPlugin(host)
    globalThis.localStorage = { getItem: () => CARD, setItem() {}, removeItem() {} }
    try { await body({ host, ctx }) } finally { delete globalThis.localStorage; ctx.disposeAll() }
  } finally { await rm(dir, { recursive: true, force: true }) }
}

await check('真 handle + 真 client：窗口内两次写入合并成一条，界面写「本条含 2 次写入」，单条超 64 KB 开场白分块读不破 RPC', realCase(async ({ host }) => {
  const hugeGreeting = '第一章：星海启航\n' + '漫长的航行日志段落，记录着深空星门坐标与船员值守纪要。\n'.repeat(2800)
  const client = await loadClient('real-handle')
  const fake = fakeReactOf('real-handle')
  // 同一个合并窗口内两次写入：一次集合（含超 64 KB 单条开场白），一次单字段。
  host.setField(CARD, '/data/alternate_greetings', ['短开场白', hugeGreeting])
  host.setField(CARD, '/data/description', '新说明')
  await new Promise(resolve => setTimeout(resolve, 80))

  const calls = []
  const ui = {
    apiVersion: 8,
    async callHost(name, args) {
      calls.push([name, args])
      return await host.call(name, args || {})
    },
    watchReply() { return () => {} },
    openOverlay() { return { close() {} } },
  }
  let tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 's12' }), 'panel-real')
  let text = textOfTree(tree)
  assert.match(text, /本条含 2 次写入/, '真实合并出来的次数要如实显示：' + text.slice(0, 400))

  // 开场白组默认折叠（只有核心组展开）：先点开它，看到可读开场白卡片而非整段数组裸 JSON。
  const greetings = buttonsOf(tree).find(node => /开场白/.test(labelOf(node)) && node.props['aria-expanded'] === false)
  assert.ok(greetings, '开场白组默认折叠，先展开它')
  await greetings.props.onClick({ preventDefault() {} })
  tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 's12' }), 'panel-real')
  text = textOfTree(tree)
  assert.match(text, /开场白 #2 · 第一章：星海启航/, '开场白按条目变更卡片显示序号与首行摘要')
  assert.doesNotMatch(text, /\["短开场白"/, '侧栏不渲染整段数组裸 JSON')

  const cardSummary = flatten(tree).find(n => n?.type === 'summary' && /开场白 #2/.test(textOfTree(n)))
  assert.ok(cardSummary, '可点击展开超长开场白卡片详情')
  await cardSummary.props.onClick({ preventDefault() {} })
  tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 's12' }), 'panel-real')

  const readButton = buttonsOf(tree).find(node => /读取完整值（/.test(labelOf(node)))
  assert.ok(readButton, '真实宿主下超 64 KB 单条开场白必须给按需读取：' + JSON.stringify(buttonsOf(tree).map(labelOf).slice(0, 20)))
  await readButton.props.onClick({})
  await new Promise(resolve => setTimeout(resolve, 20))
  tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 's12' }), 'panel-real')
  text = textOfTree(tree)
  assert.match(text, /已读取 \d+ 字符/, '按需读取后要显示读到的长度：' + text.slice(0, 400))

  // 全屏并排层同样按开场白条目卡片读取单条差异。
  const overlays = []
  const overlayUi = { ...ui, openOverlay: options => { overlays.push(options); return { close() {} } } }
  tree = await fake.render(fake.React.createElement(client.Panel, { ui: overlayUi, visible: true, gameId: 's12' }), 'panel-real')
  const enlarge = buttonsOf(tree).find(node => /放大查看（全屏并排）/.test(labelOf(node)))
  assert.ok(enlarge, '基线与记录两版要能打开全屏并排')
  await enlarge.props.onClick({ preventDefault() {} })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(overlays.length, 1, '必须真的走宿主 openOverlay')
  tree = await fake.render(overlays[0].render({ close: () => {} }), 'overlay-structural')
  const overlayGreetings = buttonsOf(tree).find(node => /开场白/.test(labelOf(node)) && node.props['aria-expanded'] === false)
  assert.ok(overlayGreetings, '全屏层的开场白组默认折叠，先展开它')
  await overlayGreetings.props.onClick({ preventDefault() {} })
  tree = await fake.render(overlays[0].render({ close: () => {} }), 'overlay-structural')
  const expandAll = buttonsOf(tree).find(node => labelOf(node).trim() === '全部展开')
  await expandAll.props.onClick({ preventDefault() {} })
  await new Promise(resolve => setTimeout(resolve, 20))
  tree = await fake.render(overlays[0].render({ close: () => {} }), 'overlay-structural')
  assert.ok(calls.some(([name, args]) => name === 'card-diff:compare-text' && args.cardId === '/alternate_greetings#@+1'),
    '全屏层按单条开场白卡片读取可读差异')

  const reads = calls.filter(([name]) => name === 'card-diff:value')
  assert.ok(reads.length >= 2, '超 64 KB 的单条开场白必须分块读，不许一次全搬：' + reads.length)
  assert.ok(reads.every(([, args]) => args.cardId === '/alternate_greetings#@+1' && args.side === 'to'), '只读这一张开场白卡片的同一侧')
  assert.ok(host.maxResult <= 4 * 1024 * 1024, '返回最大值必须在 4 MB 内：' + host.maxResult)
  fake.unmount()
}))

// --------------------------- 4（故事 19）大规模变更标签，不冒充原版恢复

await check('真 handle + 真 client：large 记录在时间线与全屏层都标「大规模变更」，不写「从原版恢复」', realCase(async ({ host }) => {
  const client = await loadClient('large-label')
  const fake = fakeReactOf('large-label')
  // 基线只有两个叶值：两处都改 → 比例 100%，必然 large。
  host.setField(CARD, '/data/description', '全新说明')
  host.setField(CARD, '/data/first_mes', '全新开场')
  host.setField(CARD, '/data/alternate_greetings', ['新开场A', '新开场B'])
  await new Promise(resolve => setTimeout(resolve, 80))

  const calls = []
  const overlays = []
  const ui = {
    apiVersion: 8,
    async callHost(name, args) {
      calls.push([name, args])
      return await host.call(name, args || {})
    },
    watchReply() { return () => {} },
    openOverlay(options) { overlays.push(options); return { close() {} } },
  }
  let tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 's12' }), 'panel-large')
  let text = textOfTree(tree)
  assert.match(text, /大规模变更/, '时间线必须标「大规模变更」：' + text.slice(0, 500))
  assert.doesNotMatch(text, /· 大改/, '旧的「大改」标签不再是界面用词：' + text.slice(0, 500))

  const overlayButton = buttonsOf(tree).find(node => /放大查看（全屏并排）/.test(labelOf(node)))
  assert.ok(overlayButton, '两个留存版本必须能打开全屏并排')
  assert.equal(overlayButton.props.disabled, false, '基线与记录两版可对比')
  await overlayButton.props.onClick({ preventDefault() {} })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(overlays.length, 1, '必须真的走宿主 openOverlay')
  tree = await fake.render(overlays[0].render({ close: () => {} }), 'overlay-large')
  text = textOfTree(tree)
  assert.match(text, /大规模变更 \d+%/, '全屏层要标出大规模变更与比例：' + text.slice(0, 300))
  assert.match(text, /不据此标「从原版恢复」/, '没有来源证据就不许暗示原版恢复：' + text.slice(0, 400))
  assert.doesNotMatch(text, /· 大改/, '全屏层不再用「大改」这个词：' + text.slice(0, 300))
  fake.unmount()
}))

console.log('\n票 12 规格收尾显示与回归证据')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)

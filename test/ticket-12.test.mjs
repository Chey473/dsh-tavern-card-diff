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

await check('侧栏：结构改动行同样显示路径与上下堆叠的旧值新值，长值按需分块读取', withLocalStorage(async () => {
  const client = await loadClient('structural-values')
  const fake = fakeReactOf('structural-values')
  const calls = []
  // 超过行级 CLIP(400) 才看得见「已读取 N 字符」；真实宿主 64 KB 以上才折成长度标记，这里只验证按需读取。
  const longText = JSON.stringify(Array.from({ length: 600 }, (_, index) => '开场白' + index))
  const entry = {
    seq: 4, at: '2026-11-16T10:00:00.000Z', notifications: 1, unstable: false, origin: 'observe',
    changesTotal: 1, groups: [{ id: 'greetings', label: '开场白', count: 1, open: true }],
    changes: [{
      path: '/alternate_greetings', kind: 'changed', group: 'greetings', structural: true,
      itemsTotal: 1,
      items: [{ op: 'added', kind: 'value', identity: { kind: 'value', value: '新开场' }, indexTo: 0, preview: '新开场' }],
      from: { present: true, value: ['旧开场'] },
      // 单侧超 64 KB 时宿主只回长度标记：界面不许把它当正文内联。
      to: { present: true, omitted: longText.length, json: true },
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
        return { present: true, text: chunk, next: offset + chunk.length < longText.length ? offset + chunk.length : null, total: longText.length, json: true }
      }
      throw new Error('未预期的处理器：' + name)
    },
    watchReply() { return () => {} },
    openOverlay() { return { close() {} } },
  }
  let tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 's12' }), 'panel-structural')
  let text = textOfTree(tree)
  assert.match(text, /\/alternate_greetings/, '结构行必须显示字段路径：' + text.slice(0, 300))

  const sides = flatten(tree).filter(node => node && typeof node === 'object' && node.props && node.props['data-side'])
  assert.deepEqual(sides.map(node => node.props['data-side']), ['from', 'to'], '旧值新值上下堆叠，顺序先是旧值：' + JSON.stringify(sides.map(node => node.props['data-side'])))
  assert.match(textOfTree(sides[0]), /旧开场/, '旧值必须显示：' + textOfTree(sides[0]))
  assert.match(textOfTree(sides[1]), new RegExp(String(longText.length) + ' 字符'), '折叠的右侧如实报长度：' + textOfTree(sides[1]))
  // 语义条目列表与单条恢复都要留着：结构行不是只显示原值。
  assert.match(text, /条目结构/, '条目总数照旧显示')
  assert.match(text, /新开场/, '语义条目列表照旧显示')
  assert.ok(buttonsOf(tree).some(node => /恢复这条旧值/.test(labelOf(node))), '单条恢复入口照旧在')

  const readButton = buttonsOf(tree).find(node => /读取完整值（/.test(labelOf(node)))
  assert.ok(readButton, '折叠的结构值必须有按需读取入口：' + JSON.stringify(buttonsOf(tree).map(labelOf)))
  assert.match(labelOf(readButton), new RegExp(String(longText.length)), '按钮写明要读多少字符')
  await readButton.props.onClick({})
  tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 's12' }), 'panel-structural')
  text = textOfTree(tree)
  assert.match(text, new RegExp('已读取 ' + longText.length + ' 字符'), '按需读取后显示真实长度：' + text.slice(0, 400))
  const reads = calls.filter(([name]) => name === 'card-diff:value')
  assert.ok(reads.length >= 2, '长值必须分块读，不许一次全搬：' + reads.length)
  assert.ok(reads.every(([, args]) => args.card === CARD && args.seq === 4 && args.path === '/alternate_greetings' && args.side === 'to'),
    '分块读参数要落在同一条结构改动上：' + JSON.stringify(reads.map(([, args]) => args)))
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

await check('真 handle + 真 client：窗口内两次写入合并成一条，界面写「本条含 2 次写入」，结构旧新值分块读', realCase(async ({ host }) => {
  const bigArray = Array.from({ length: 7000 }, (_, index) => '开场白条目' + String(index).padStart(4, '0'))
  const client = await loadClient('real-handle')
  const fake = fakeReactOf('real-handle')
  // 同一个合并窗口内两次写入：一次结构（整段数组），一次单字段。
  host.setField(CARD, '/data/alternate_greetings', bigArray)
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

  // 开场白组默认折叠（只有核心组展开）：先点开它，否则看不到结构行。
  const greetings = buttonsOf(tree).find(node => /开场白/.test(labelOf(node)) && node.props['aria-expanded'] === false)
  assert.ok(greetings, '开场白组默认折叠，先展开它')
  await greetings.props.onClick({ preventDefault() {} })
  tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 's12' }), 'panel-real')
  text = textOfTree(tree)
  // 两条改动（单字段 + 结构）各有旧新两侧：结构行不再是「只有条目清单」。
  const sides = flatten(tree).filter(node => node && typeof node === 'object' && node.props && node.props['data-side'])
  assert.equal(sides.length, 4, '两条改动各有上下堆叠的旧值与新值：' + JSON.stringify(sides.map(node => node.props['data-side'])))
  assert.ok(sides.some(node => /（空数组）/.test(textOfTree(node))), '结构行旧侧如实说「空数组」，不是省略：' + textOfTree(sides[0]).slice(0, 120))
  assert.ok(sides.some(node => /字符/.test(textOfTree(node))), '结构行新侧折叠时如实报长度：' + sides.map(textOfTree).join(' | ').slice(0, 200))

  const readButton = buttonsOf(tree).find(node => /读取完整值（/.test(labelOf(node)))
  assert.ok(readButton, '真实宿主下结构大值也必须给按需读取：' + JSON.stringify(buttonsOf(tree).map(labelOf).slice(0, 20)))
  await readButton.props.onClick({})
  tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 's12' }), 'panel-real')
  text = textOfTree(tree)
  assert.match(text, /已读取 \d+ 字符/, '按需读取后要显示读到的长度：' + text.slice(0, 400))

  // 全屏并排层复用同一套：结构行也能按需读整段旧新值（原先这里连按钮都没有）。
  const overlays = []
  const overlayUi = { ...ui, openOverlay: options => { overlays.push(options); return { close() {} } } }
  tree = await fake.render(fake.React.createElement(client.Panel, { ui: overlayUi, visible: true, gameId: 's12' }), 'panel-real')
  const enlarge = buttonsOf(tree).find(node => /放大查看（全屏并排）/.test(labelOf(node)))
  assert.ok(enlarge, '基线与记录两版要能打开全屏并排：' + JSON.stringify(buttonsOf(tree).map(labelOf).slice(0, 20)))
  await enlarge.props.onClick({ preventDefault() {} })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(overlays.length, 1, '必须真的走宿主 openOverlay')
  tree = await fake.render(overlays[0].render({ close: () => {} }), 'overlay-structural')
  // 全屏层同样只有核心组展开：开场白组要先点开。
  const overlayGreetings = buttonsOf(tree).find(node => /开场白/.test(labelOf(node)) && node.props['aria-expanded'] === false)
  assert.ok(overlayGreetings, '全屏层的开场白组默认折叠，先展开它')
  await overlayGreetings.props.onClick({ preventDefault() {} })
  tree = await fake.render(overlays[0].render({ close: () => {} }), 'overlay-structural')
  // 只点「结构行那一条」的读取入口：同层里还有单字段行的同名按钮。
  const structuralSection = flatten(tree).find(node => node && typeof node === 'object' && node.props?.['data-compare-path'] === '/alternate_greetings')
  assert.ok(structuralSection, '全屏层的结构改动行必须在：' + JSON.stringify(flatten(tree).filter(node => node?.props?.['data-compare-path']).map(node => node.props['data-compare-path'])))
  const overlayRead = buttonsOf(structuralSection).find(node => /并排读取差异/.test(labelOf(node)))
  assert.ok(overlayRead, '全屏层的结构行也要有按需读取入口：' + JSON.stringify(buttonsOf(structuralSection).map(labelOf)))
  await overlayRead.props.onClick({})
  tree = await fake.render(overlays[0].render({ close: () => {} }), 'overlay-structural')
  assert.ok(calls.some(([name, args]) => name === 'card-diff:compare-text' && args.path === '/alternate_greetings'),
    '全屏层读的是同一条结构改动的可读差异：' + JSON.stringify(calls.filter(([name]) => name === 'card-diff:compare-text').map(([, args]) => args.path)))

  const reads = calls.filter(([name]) => name === 'card-diff:value')
  assert.ok(reads.length >= 2, '96 KB 级的数组必须分块读，不许一次全搬：' + reads.length)
  assert.ok(reads.every(([, args]) => args.path === '/alternate_greetings' && args.side === 'to'), '只读这一条改动的同一侧')
  // 宿主替身按真实限额抛错（参数 256 KB / 返回 4 MB）；能跑完就等于没破限额，这里再把观测到的上限固定下来。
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

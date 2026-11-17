// 票 02 预算与完整性回归：12 万处改动、4500 数组、24000 反转、降级单行提交、撕裂尾行。
// 唯一宿主接缝：真实 apply + 假 ctx.tavern + 注册的 handle 处理器；浏览器侧真 lib/client.js + 假 React。
// 失败以非零退出码结束；不为内部算法另加测试导出。
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createFakeHost } from './fake-tavern.mjs'
import { apply as pluginApply } from '../lib/index.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MAX_RESULT = 4 * 1024 * 1024
const MAX_ARGS = 256 * 1024
const results = []
let failures = 0

async function check(label, fn) {
  try {
    await fn()
    results.push('  ok   ' + label)
  } catch (error) {
    failures += 1
    results.push('  FAIL ' + label + '\n       ' + String((error && error.message) || error).split('\n').join('\n       '))
  }
}

function createCtx(host) {
  const disposers = []
  return {
    tavern: host.tavern,
    get: name => (name === 'tavern' ? host.tavern : undefined),
    logger: { info() {}, warn() {}, error() {} },
    effect(fn) {
      const result = fn()
      disposers.push(typeof result === 'function' ? result : () => {})
      return () => {}
    },
    disposeAll() { for (const fn of disposers.splice(0)) fn() },
  }
}

async function startPlugin(host, config = {}) {
  const ctx = createCtx(host)
  await pluginApply(ctx, { dataDir: host.dir, notifyWindowMs: 20, checkpointEvery: 999, ...config })
  return ctx
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

function scenario(body) {
  return async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-02-budget-'))
    try { await body(dir) } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

const CARD = '/cards/a.json'
const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })
const entryOf = (uid, content) => ({ uid, keys: ['k' + uid], content })
const book = entries => wrap({ name: '卡', character_book: { name: '书', entries } })
const lastEntry = timeline => timeline.entries[timeline.entries.length - 1]

async function shardLog(dir) {
  const shard = (await readdir(path.join(dir, 'history'), { withFileTypes: true })).filter(item => item.isDirectory())[0]
  assert.ok(shard, '需要先有历史分片')
  return path.join(dir, 'history', shard.name, 'log.jsonl')
}

async function loadClient(tag) {
  const loaded = []
  const fakeRequire = () => ({
    createElement: (type, props, ...children) => ({ type, props, children }),
    useCallback: fn => fn,
    useEffect: () => {},
    useState: value => {
      const state = typeof value === 'function' ? value() : value
      return [state, update => { if (typeof update === 'function') update(state) }]
    },
  })
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?budget=' + tag) } finally { delete globalThis.window }
  return loaded[0].factory(fakeRequire).__test
}

const flatten = tree => {
  if (tree === null || tree === undefined || tree === false || tree === true) return []
  if (Array.isArray(tree)) return tree.flatMap(flatten)
  if (typeof tree !== 'object') return [tree]
  if (typeof tree.type === 'function') return flatten(tree.type(tree.props || {}))
  return [tree, ...flatten(tree.children || [])]
}
const renderedText = tree => flatten(tree).filter(item => typeof item === 'string').join('')

/** 逐页读完一条记录的改动；每页都必须过假宿主的 4 MB 判定。 */
async function readChangePages(host, card, seq, pointer, { page = 500 } = {}) {
  const rows = []
  let offset = 0
  let total = null
  for (let guard = 0; guard < 500; guard += 1) {
    const reply = await host.call('card-diff:changes', { card, seq, path: pointer, offset, maxChanges: page })
    total = reply.total
    rows.push(...reply.changes)
    if (reply.next === null) return { rows, total }
    assert.ok(reply.next > offset, 'next 必须前进')
    offset = reply.next
  }
  throw new Error('分页没有收敛')
}

// ---------------------------------- 1（12 万处改动：不虚报、不吞晚出现的结构补丁）

await check('12 万处改动：内联 4000 + 未展开等于真实总数，晚出现的结构补丁不被吞，逐条改动可分页读回', scenario(async dir => {
  const many = {}
  for (let index = 0; index < 120_001; index += 1) many['f' + index] = 'v' + index
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', many, character_book: { entries: [entryOf(1, 'c1'), entryOf(2, 'c2')] } }))
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => {
    for (const key of Object.keys(json.data.many)) json.data.many[key] = 'w' + key
    json.data.character_book.entries.splice(1, 0, entryOf(9, 'c9'))
  })
  await wait(3000)

  const entry = lastEntry(await host.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 }))
  assert.equal(entry.changes.length, 4000, '单条记录内联条数仍然有界：' + entry.changes.length)
  assert.equal(entry.changes.length + entry.truncated, 120_002,
    '自述条数必须等于真实总数 120002：' + entry.changes.length + '+' + entry.truncated)
  const structural = entry.changes.filter(item => item.structural === true)
  assert.ok(structural.some(item => item.path === '/character_book/entries'),
    '晚出现的结构补丁不能被前面的字段吃掉：' + structural.map(item => item.path).join(','))

  const head = await host.call('card-diff:changes', { card: CARD, seq: entry.seq, path: '/many', offset: 0, maxChanges: 500 })
  assert.equal(head.total, 120_001, '子树真实条数必须精确：' + head.total)
  assert.equal(head.changes.length, 500)
  assert.equal(head.next, 500)

  const tail = await host.call('card-diff:changes', { card: CARD, seq: entry.seq, path: '/many', offset: 120_000, maxChanges: 500 })
  assert.equal(tail.changes.length, 1, '最后一页只剩一条：' + tail.changes.length)
  assert.equal(tail.changes[0].path, '/many/f120000')
  assert.equal(tail.next, null)

  const value = await host.call('card-diff:value', { card: CARD, seq: entry.seq, path: '/many/f120000', side: 'to' })
  assert.equal(value.text, 'wf120000', '未内联的改动新值也必须读得到')
  const old = await host.call('card-diff:value', { card: CARD, seq: entry.seq, path: '/many/f120000', side: 'from' })
  assert.equal(old.text, 'v120000', '未内联的改动旧值也必须读得到')
  assert.ok(host.maxResult <= MAX_RESULT)
  ctx.disposeAll()
}))

// --------------------------------------- 2（4500 数组：逐条读取入口，不只总数）

await check('4500 处数组改动：超出预算的 500 条有逐条读取入口，旧新值完整', scenario(async dir => {
  const entries = Array.from({ length: 4500 }, (_, index) => entryOf(index + 1, 'c' + (index + 1)))
  const host = createFakeHost({ dir })
  host.addCard(CARD, book(entries))
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { for (const item of json.data.character_book.entries) item.content = 'x' + item.uid })
  await wait(3000)

  const entry = lastEntry(await host.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 }))
  assert.equal(entry.changes.length, 4000, '记录仍然有界：' + entry.changes.length)
  assert.equal(entry.truncated, 500, '未展开条数必须精确：' + entry.truncated)
  assert.equal(entry.changes.length + entry.truncated, 4500)

  const { rows, total } = await readChangePages(host, CARD, entry.seq, '/character_book/entries')
  assert.equal(total, 4500)
  assert.equal(rows.length, 4500, '逐条读取入口必须能读完：' + rows.length)
  const last = rows.at(-1)
  assert.equal(last.path, '/character_book/entries/4499/content')
  assert.equal(last.from.value, 'c4500')
  assert.equal(last.to.value, 'x4500')

  const value = await host.call('card-diff:value', { card: CARD, seq: entry.seq, path: last.path, side: 'from' })
  assert.equal(value.text, 'c4500', '最后一条的旧值也必须读得到')
  assert.ok(host.maxResult <= MAX_RESULT)
  ctx.disposeAll()
}))

// --------------------------- 3（24000 字符串反转：结构 items 不得原样塞进 RPC）

await check('24000 条字符串反转：结构 items 折叠后可分页读完，任何一次返回都小于 4 MB', scenario(async dir => {
  const greetings = Array.from({ length: 24_000 }, (_, index) => 's' + index)
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', alternate_greetings: greetings }))
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { json.data.alternate_greetings = [...greetings].reverse() })
  await wait(3000)

  const entry = lastEntry(await host.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 }))
  const change = entry.changes.find(item => item.path === '/alternate_greetings')
  assert.ok(change && change.structural, '反转必须是一条结构改动')
  assert.equal(change.itemsTotal, 48_000, '条目总数必须精确：' + change.itemsTotal)
  assert.ok(change.itemsOmitted > 0, '超预算的条目必须折叠计数：' + change.itemsOmitted)
  assert.ok((change.items || []).length <= 200, '内联条目必须有限：' + (change.items || []).length)

  const first = await host.call('card-diff:items', { card: CARD, seq: entry.seq, path: '/alternate_greetings', offset: 0 })
  assert.equal(first.total, 48_000)
  assert.equal(first.items.length, 200)
  assert.equal(first.next, 200)
  const deep = await host.call('card-diff:items', { card: CARD, seq: entry.seq, path: '/alternate_greetings', offset: 47_990 })
  assert.equal(deep.items.length, 10, '尾部条目也要读得到：' + deep.items.length)
  assert.equal(deep.next, null)
  assert.ok(host.maxResult <= MAX_RESULT)
  assert.ok(host.maxResult > 0)
  ctx.disposeAll()
}))

// ------------------- 4（降级与必要完整状态同一条提交，撕裂后缺口可见）

await check('降级记录单行原子提交：无独立检查点行，重启不产生伪记录、旧值不陈旧', scenario(async dir => {
  const entries = Array.from({ length: 4500 }, (_, index) => entryOf(index + 1, 'c' + (index + 1)))
  let host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', character_book: { name: '书', entries }, description: 'D1' }))
  let ctx = await startPlugin(host)

  await host.mutate(CARD, json => {
    for (const item of json.data.character_book.entries) item.content = 'x' + item.uid
    json.data.description = 'D2'
  })
  await wait(3000)
  const snapshot = host.snapshot(CARD)
  ctx.disposeAll()

  const text = await readFile(await shardLog(dir), 'utf8')
  const parsed = text.split('\n').filter(line => line.trim()).map(line => JSON.parse(line))
  assert.equal(parsed.filter(item => item.type === 'entry').length, 1, '一条记录')
  assert.equal(parsed.filter(item => item.type === 'checkpoint').length, 0,
    '降级记录不得依赖独立的检查点行（撕裂时两行不可能同时可见）')
  const only = parsed.find(item => item.type === 'entry')
  assert.ok(only.degraded, '降级标记必须落盘')
  assert.ok(only.degraded.from && only.degraded.to, '同一条记录必须自带完整前态与终态')

  host = createFakeHost({ dir })
  host.addCard(CARD, snapshot)
  ctx = await startPlugin(host)
  await wait(300)
  const timeline = await host.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 })
  assert.equal(timeline.entries.length, 1, '重放不得产生伪记录：' + timeline.entries.length)
  assert.equal(timeline.badLines, 0)
  assert.equal(timeline.damaged, false)

  await host.setField(CARD, '/data/description', 'D3')
  await wait(400)
  const after = lastEntry(await host.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 }))
  assert.deepEqual(after.changes.map(item => item.path), ['/description'], '旧值必须来自重放后的真实前态：' + after.changes.map(item => item.path).join(','))
  assert.equal(after.changes[0].from.value, 'D2')
  ctx.disposeAll()
}))

await check('撕裂的降级尾行：缺口可见、不按旧基线生成伪记录，后续改动重新锚定为正确前态', scenario(async dir => {
  let host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: 'D1' }))
  let ctx = await startPlugin(host)
  await host.setField(CARD, '/data/description', 'D2')
  await wait(300)
  const snapshot = host.snapshot(CARD)
  ctx.disposeAll()

  // 模拟写降级记录写到一半断电：追加一行被截断的 entry（完整前态/终态都读不到）。
  const file = await shardLog(dir)
  const before = await readFile(file, 'utf8')
  await writeFile(file, before + '{"type":"entry","card":"' + CARD + '","seq":9,"at":"2026-11-15T10:00:00.000Z","rev', 'utf8')

  host = createFakeHost({ dir })
  host.addCard(CARD, snapshot)
  ctx = await startPlugin(host)
  await wait(400)

  const timeline = await host.call('card-diff:timeline', { card: CARD })
  assert.ok(timeline.badLines >= 1, '撕裂行必须计坏行：' + timeline.badLines)
  assert.equal(timeline.damaged, true, '撕裂必须显式标出')
  assert.ok(timeline.gaps.some(gap => gap.reason === 'damaged'), '撕裂缺口必须可见：' + JSON.stringify(timeline.gaps))
  const overview = await host.call('card-diff:overview')
  assert.equal(overview.cards.find(item => item.card === CARD)?.damaged, true, '面板首屏也要看到损坏标记')

  // 后续一次真实改动：前态必须是重新锚定的真实状态，不能按撕裂前的旧基线算。
  await host.setField(CARD, '/data/description', 'D3')
  await wait(400)
  const after = lastEntry(await host.call('card-diff:timeline', { card: CARD }))
  assert.deepEqual(after.changes.map(item => item.path), ['/description'], '撕裂后不得按旧基线伪造改动：' + after.changes.map(item => item.path).join(','))
  assert.equal(after.changes[0].from.value, 'D2', '旧值必须是真实前态：' + JSON.stringify(after.changes[0].from))
  assert.equal(after.changes[0].to.value, 'D3')
  ctx.disposeAll()
}))

// --------------------------------------- 浏览器侧：降级条目有可见的逐条读取入口

await check('浏览器侧：降级条目显示真实总数并提供逐条读取入口，结构 items 显示总数与折叠量', async () => {
  const client = await loadClient('degraded')
  const entry = {
    seq: 7, at: '2026-11-15T10:00:00.000Z', notifications: 1, unstable: false,
    changesTotal: 120_002, truncated: 116_002,
    groups: [{ id: 'other', label: '其他字段', count: 1, open: true }],
    changes: [{ path: '/many/f0', kind: 'changed', group: 'other', from: { present: true, value: 'v0' }, to: { present: true, value: 'w0' } }],
  }
  const text = renderedText(client.Entry({ entry, card: CARD, call: async () => ({ rows: [], changes: [], total: 0, next: null }) }))
  assert.match(text, /120002 项/, '必须显示真实总数：' + text)
  assert.match(text, /另有 120001 项未展开/, '必须说明未展开的条数：' + text)
  assert.match(text, /读取更多改动/, '必须有逐条读取入口：' + text)

  const calls = []
  const call = async (name, args) => {
    calls.push([name, args])
    if (name === 'card-diff:changes') return { changes: [{ path: '/many/f4000', kind: 'changed', from: { present: true, value: 'v4000' }, to: { present: true, value: 'w4000' } }], total: 120_002, next: 4001 }
    return { rows: [] }
  }
  const node = client.Entry({ entry, card: CARD, call })
  const buttons = flatten(node).filter(item => item?.type === 'button' && typeof item.props?.onClick === 'function')
  assert.ok(buttons.length >= 1, '必须有可点击的读取入口')
  const more = buttons.find(item => /读取更多改动/.test(flatten(item.children ?? item.props.children).join('')))
  assert.ok(more, '找不到逐条读取按钮：' + JSON.stringify(buttons.map(item => flatten(item.children ?? item.props.children).join(''))))
  await more.props.onClick({ preventDefault() {} })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.ok(calls.some(([name]) => name === 'card-diff:changes'), '按钮必须真的去读逐条改动：' + JSON.stringify(calls.map(([name]) => name)))
  assert.ok(calls.every(([, args]) => JSON.stringify(args ?? {}).length < MAX_ARGS))
})

await check('浏览器侧：结构条目的 items 折叠量可见，并能分页取回其余条目', async () => {
  const client = await loadClient('items')
  const calls = []
  const call = async (name, args) => {
    calls.push([name, args])
    if (name === 'card-diff:items') return { items: [{ op: 'moved', identity: { kind: 'value', value: 's0' }, preview: 's0' }], total: 48_000, next: 201 }
    if (name === 'card-diff:text') return { rows: [] }
    return { rows: [] }
  }
  const change = {
    path: '/alternate_greetings', kind: 'changed', group: 'greetings', structural: true,
    from: { present: true, value: '' }, to: { present: true, value: '' },
    items: [{ op: 'moved', identity: { kind: 'value', value: 's0' }, preview: 's0' }],
    itemsTotal: 48_000, itemsOmitted: 47_800, seq: 3,
  }
  const node = client.Change({ change, card: CARD, call })
  const text = renderedText(node)
  assert.match(text, /48000 处/, '结构条目必须显示真实条目总数：' + text)
  assert.match(text, /47999 条未内联/, '必须显示被折叠的条目数：' + text)
  const buttons = flatten(node).filter(item => item?.type === 'button' && typeof item.props?.onClick === 'function')
  const more = buttons.find(item => /读取更多条目/.test(flatten(item.children ?? item.props.children).join('')))
  assert.ok(more, '必须有「读取更多条目」入口：' + JSON.stringify(buttons.map(item => flatten(item.children ?? item.props.children).join(''))))
  await more.props.onClick({ preventDefault() {} })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.ok(calls.some(([name]) => name === 'card-diff:items'), '按钮必须真的去读条目：' + JSON.stringify(calls.map(([name]) => name)))
})

console.log('\n票 02 预算与完整性回归（12 万 / 4500 / 24000 / 撕裂）')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)
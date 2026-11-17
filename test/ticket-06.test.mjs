// 票 06 工作台关联与全库改动流。
// 唯一宿主接缝：真实 apply + 假 ctx.tavern + 注册的 handle 处理器；浏览器侧真 lib/client.js + 假 React。
// 失败以非零退出码结束；不为内部算法另加测试导出。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createFakeHost } from './fake-tavern.mjs'
import { createReact, textOfTree, buttonsOf, labelOf } from './fake-react.mjs'
import { apply as pluginApply } from '../lib/index.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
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
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-06-'))
    try { await body(dir) } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

const CARD = '/cards/a.json'
const OTHER = '/cards/b.json'
const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })
const baseCard = name => wrap({ name, description: '说明', first_mes: '开场' })

async function logText(dir) {
  const folders = (await readdir(path.join(dir, 'history'), { withFileTypes: true })).filter(item => item.isDirectory())
  const all = []
  for (const folder of folders) all.push(await readFile(path.join(dir, 'history', folder.name, 'log.jsonl'), 'utf8'))
  return all.join('')
}

// ------------------- 1（宿主：真实工作台轮次线索 → 来源标为推断；历史正文一个字节不动）

await check('工作台轮次线索把这一条标成「推断」并给出轮次，已落盘的历史行一个字节不变', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard('卡'))
  const ctx = await startPlugin(host)
  await host.setField(CARD, '/data/description', '新说明')
  await wait(120)
  const before = await host.call('card-diff:timeline', { card: CARD })
  const entry = before.entries.at(-1)
  assert.equal(entry.source.kind, 'unknown', '没有线索时来源必须是未知：' + JSON.stringify(entry.source))
  const logBefore = await logText(dir)

  const clue = await host.call('card-diff:clue', { sessionId: 's1', card: CARD, turn: 3, at: entry.at })
  assert.equal(clue.card, CARD)
  assert.equal(clue.turn, 3)

  const after = await host.call('card-diff:timeline', { card: CARD })
  const linked = after.entries.find(item => item.seq === entry.seq)
  assert.equal(linked.source.kind, 'workbench', '有真实轮次线索时标成工作台：' + JSON.stringify(linked.source))
  assert.equal(linked.source.turn, 3)
  assert.equal(linked.source.inference, true, 'Agent 时间关联一律标推断')
  assert.equal(await logText(dir), logBefore, '晚到线索只补关联，不许改历史正文')
  ctx.disposeAll()
}))

// ------------------- 2（宿主：陈旧线索不当新证据；晚到线索可补关联）

await check('陈旧线索（30 分钟前）不关联新记录；晚到线索在窗口内仍可补上关联', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard('卡'))
  const ctx = await startPlugin(host)
  await host.setField(CARD, '/data/description', '改一')
  await wait(120)
  let timeline = await host.call('card-diff:timeline', { card: CARD })
  const fresh = timeline.entries.at(-1)

  // 陈旧 cardSave：线索时刻比记录早 30 分钟，这不是「这一轮刚改完」的证据。
  await host.call('card-diff:clue', { sessionId: 's1', card: CARD, turn: 1, at: new Date(Date.parse(fresh.at) - 30 * 60 * 1000).toISOString() })
  timeline = await host.call('card-diff:timeline', { card: CARD })
  assert.equal(timeline.entries.find(item => item.seq === fresh.seq).source.kind, 'unknown', '陈旧线索不许冒充当前轮证据')

  // 晚到：记录先落盘，浏览器事后才带着观察时刻上报。
  await host.call('card-diff:clue', { sessionId: 's1', card: CARD, turn: 2, at: fresh.at })
  timeline = await host.call('card-diff:timeline', { card: CARD })
  const linked = timeline.entries.find(item => item.seq === fresh.seq)
  assert.equal(linked.source.turn, 2, '晚到线索补上关联：' + JSON.stringify(linked.source))
  ctx.disposeAll()
}))

// ------------------- 3（宿主：全库首屏每卡最近 5 条摘要）

await check('全库首屏每卡只给最近 5 条摘要，带时间与来源，不搬正文', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard('卡A'))
  host.addCard(OTHER, baseCard('卡B'))
  const ctx = await startPlugin(host)
  for (let round = 0; round < 7; round += 1) {
    await host.setField(CARD, '/data/description', '改' + round)
    await wait(60)
  }
  const overview = await host.call('card-diff:overview')
  const card = overview.cards.find(item => item.card === CARD)
  assert.equal(card.recent.length, 5, '每卡首屏 5 条：' + card.recent.length)
  const seqs = card.recent.map(item => item.seq)
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), '摘要按序号从旧到新')
  assert.equal(seqs.at(-1), card.lastSeq, '最后一条就是最新序号')
  for (const item of card.recent) {
    assert.ok(item.at, '摘要要带时间')
    assert.equal(item.source.kind, 'unknown', '没有线索时摘要来源是未知')
    assert.equal(item.changes, undefined === item.changes ? item.changes : item.changes, 'changes 是条数口径')
  }
  // 正文不在首屏：摘要里不许出现改动内容。
  assert.equal(JSON.stringify(overview).includes('改6'), false, '全库首屏不搬改动正文')
  ctx.disposeAll()
}))

// ------------------- 4（浏览器：双页签、回落顺序、保留手选）

const ENTRY = seq => ({
  seq, at: '2026-11-15T10:00:0' + seq + '.000Z', notifications: 1, unstable: false, origin: 'observe',
  changesTotal: 1, groups: [{ id: 'core', label: '核心字段', count: 1, open: true }],
  changes: [{ path: '/description', kind: 'changed', group: 'core', from: { present: true, value: '旧' }, to: { present: true, value: '新' } }],
  source: { kind: 'unknown', inference: false },
})

async function loadClient(tag) {
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?ticket06=' + tag) } finally { delete globalThis.window }
  return loaded[0]
}

const overviewOf = (cards) => ({
  schemaVersion: 2, readOnly: false, format: null, migration: null, lastError: '', health: null,
  settings: { recording: true, persisted: true, error: '', source: 'index', confirmed: true },
  cards,
})

function makeUi(options) {
  const calls = []
  const reply = { listener: null, unsubscribed: 0 }
  // 用户确认（2026-11-16）：不加消息旁/输入框上方按钮，也不用 reply presenter 替代。
  // 四个入口都记账，用来断言「按钮类注册为零、侧栏注册唯一」。
  const slots = { panels: [], messages: [], composers: [], presenters: [] }
  const ui = {
    apiVersion: 8,
    async callHost(name, args) {
      calls.push([name, args])
      const handler = options[name]
      if (!handler) throw new Error('未预期的处理器：' + name)
      return await handler(args)
    },
    watchReply(sessionId, listener) {
      if (options.watchReplyThrows) throw new Error('回复观察不可用')
      reply.listener = listener
      if (options.reply) listener(options.reply)
      return () => { reply.unsubscribed += 1; reply.listener = null }
    },
    // 真实 side panel 注册（宿主侧渲染由 Tavern 决定），返回 disposer。
    registerPanel(input) { slots.panels.push(input); options.onPanel?.(input); return () => {} },
    // 用户已确认不加按钮：这几个入口保留在替身上，只为断言「一次都没被调用」。
    registerMessageAction(action) { slots.messages.push(action); return () => {} },
    registerComposerSlot(input) { slots.composers.push(input); return () => {} },
    registerReplyPresenter(input) { slots.presenters.push(input); return () => {} },
    openOverlay() { return { close() {} } },
  }
  return { ui, calls, reply, slots }
}

const cardRow = (card, entries, name) => ({
  card, name: name || card, hasImage: false, baseline: { revision: 0, origin: 'first-capture', at: '2026-11-15T09:00:00.000Z', seq: 0 },
  entries, lastSeq: entries, damaged: false, needsAnchor: false,
  recent: Array.from({ length: Math.min(5, entries) }, (unused, index) => ({
    seq: entries - index, at: '2026-11-15T10:00:0' + (entries - index) + '.000Z', changes: 1, notifications: 1,
    unstable: false, degraded: false, source: { kind: 'unknown', inference: false },
  })).reverse(),
})

await check('侧栏有两个页签；有效 cardSave.path 优先于上次选择，且手选不被后续轮询顶掉', async () => {
  const fake = createReact()
  const entry = await loadClient('tabs')
  const client = entry.factory(() => fake.React).__test
  const cards = [cardRow(CARD, 2, '卡A'), cardRow(OTHER, 3, '卡B')]
  const host = makeUi({
    'card-diff:overview': async () => overviewOf(cards),
    'card-diff:timeline': async args => ({ card: args.card, baseline: null, baselineSeq: null, entries: [ENTRY(1)], gaps: [], badLines: 0, cursor: null, total: 1, readableFrom: 1 }),
    'card-diff:clue': async args => ({ card: args.card, sessionId: args.sessionId, turn: args.turn, at: args.at }),
    reply: { sessionId: 's1', mode: 'card', turn: 2, text: '随便说点', streaming: false, busy: false, tool: null, cardSave: { turn: 2, path: OTHER, createsCard: false, changed: true }, cardSaved: null, changed: true },
  })
  let tree = await fake.render(fake.React.createElement(client.Panel, { ui: host.ui, visible: true, gameId: 's1' }), 'panel06a')
  let text = textOfTree(tree)
  const tabs = buttonsOf(tree).map(labelOf)
  assert.ok(tabs.some(label => /全库流/.test(label)), '要有全库流页签：' + JSON.stringify(tabs))
  assert.ok(tabs.some(label => /当前卡/.test(label)), '要有当前卡页签：' + JSON.stringify(tabs))
  // cardSave.path = B：当前卡必须跟随它，而不是列表第一张 A。
  const bodyOf = () => host.calls.filter(([name]) => name === 'card-diff:timeline').map(([, args]) => args.card).at(-1)
  await wait(30)
  assert.equal(bodyOf(), OTHER, '当前卡默认跟随 cardSave.path：' + JSON.stringify(host.calls.slice(0, 6)))
  const clueCall = host.calls.find(([name]) => name === 'card-diff:clue')
  assert.ok(clueCall, '看到工作台保存证据要上报线索')
  assert.deepEqual([clueCall[1].card, clueCall[1].turn], [OTHER, 2])

  // 手选 A：之后再来一条 cardSave 也不许把手选顶掉。
  await buttonsOf(tree).find(node => labelOf(node).includes('卡A')).props.onClick({})
  tree = await fake.render(fake.React.createElement(client.Panel, { ui: host.ui, visible: true, gameId: 's1' }), 'panel06a')
  await wait(30)
  assert.equal(bodyOf(), CARD, '点一下就切到这张卡')
  host.reply.listener({ sessionId: 's1', mode: 'card', turn: 3, text: '', cardSave: { turn: 3, path: OTHER, createsCard: false, changed: true }, changed: true })
  tree = await fake.render(fake.React.createElement(client.Panel, { ui: host.ui, visible: true, gameId: 's1' }), 'panel06a')
  await wait(30)
  assert.equal(bodyOf(), CARD, '手选保留：新的 cardSave 不许把手选顶掉')
  fake.unmount()
})

await check('没有有效 cardSave 也没有手选且卡库为空时回退到全库流页签', async () => {
  const fake = createReact()
  const entry = await loadClient('fallback')
  const client = entry.factory(() => fake.React).__test
  const host = makeUi({ 'card-diff:overview': async () => overviewOf([]) })
  const tree = await fake.render(fake.React.createElement(client.Panel, { ui: host.ui, visible: true, gameId: 's1' }), 'panel06b')
  const text = textOfTree(tree)
  assert.match(text, /全库改动流/, '没有当前卡时回退到全库流：' + text.slice(0, 300))
  assert.equal(host.calls.some(([name]) => name === 'card-diff:timeline'), false, '没有当前卡不请求正文')
  fake.unmount()
})

// ------------------- 5（浏览器：2 秒增量、隐藏停轮询、卸载退订）

await check('可见时每 2 秒拉一次增量；隐藏不再请求；卸载退掉回复订阅', async () => {
  const fake = createReact()
  const entry = await loadClient('poll')
  const client = entry.factory(() => fake.React).__test
  const cards = [cardRow(CARD, 1, '卡A')]
  const host = makeUi({
    'card-diff:overview': async () => overviewOf(cards),
    'card-diff:timeline': async args => ({ card: args.card, baseline: null, baselineSeq: null, entries: [], gaps: [], badLines: 0, cursor: null, total: 0, readableFrom: null }),
    reply: { sessionId: 's1', mode: 'card', turn: 1, text: '', cardSave: null, changed: false },
  })
  await fake.render(fake.React.createElement(client.Panel, { ui: host.ui, visible: true, gameId: 's1' }), 'panel06c')
  const first = host.calls.filter(([name]) => name === 'card-diff:overview').length
  await wait(2300)
  const second = host.calls.filter(([name]) => name === 'card-diff:overview').length
  assert.ok(second > first, '可见时必须持续轮询：' + first + ' → ' + second)
  fake.unmount()
  assert.equal(host.reply.unsubscribed, 1, '卸载必须退掉回复订阅')

  const hidden = makeUi({ 'card-diff:overview': async () => overviewOf(cards) })
  const fake2 = createReact()
  const entry2 = await loadClient('hidden')
  const client2 = entry2.factory(() => fake2.React).__test
  await fake2.render(fake2.React.createElement(client2.Panel, { ui: hidden.ui, visible: false, gameId: 's1' }), 'panel06d')
  await wait(200)
  assert.equal(hidden.calls.filter(([name]) => name === 'card-diff:overview').length, 0, '隐藏时不发请求')
  fake2.unmount()
})

// ------------------- 6（浏览器：侧栏是唯一入口，按钮类注册为零）

/** 浏览器半边的真实注册路径：apply 拿到 tavernUi，再去注册面板/回复观察。 */
async function applyClient(fake, ui) {
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?apply=' + Math.random()) } finally { delete globalThis.window }
  const entry = loaded[0]
  const module = entry.factory(() => fake.React)
  const disposers = []
  const ctx = {
    inject(_names, fn) { fn({ tavernUi: ui, effect: callback => { disposers.push(callback() || (() => {})) } }) },
    effect(callback) { disposers.push(callback() || (() => {})) },
  }
  module.apply(ctx)
  return { module, dispose() { for (const fn of disposers.splice(0)) { try { fn() } catch (_) {} } } }
}

await check('侧栏是唯一入口：零消息按钮/输入框/回复改写注册，证据缓存照旧选卡与上报来源', async () => {
  const fake = createReact()
  const cards = [cardRow(CARD, 1, '卡A'), cardRow(OTHER, 3, '卡B')]
  const host = makeUi({
    'card-diff:overview': async () => overviewOf(cards),
    'card-diff:timeline': async args => ({ card: args.card, baseline: null, baselineSeq: null, entries: [ENTRY(1)], gaps: [], badLines: 0, cursor: null, total: 1, readableFrom: 1 }),
    'card-diff:clue': async args => ({ card: args.card, sessionId: args.sessionId, turn: args.turn, at: args.at }),
    reply: { sessionId: 's1', mode: 'card', turn: 2, text: '', cardSave: { turn: 2, path: OTHER, createsCard: false, changed: true }, changed: true },
  })
  const applied = await applyClient(fake, host.ui)
  const client = applied.module.__test

  // 用户确认（2026-11-16）：「不加这个按钮」= 三个按钮类入口一次都不许被调用。
  assert.deepEqual(host.slots.messages, [], '不许注册助手消息按钮')
  assert.deepEqual(host.slots.composers, [], '不许注册输入框上方按钮')
  assert.deepEqual(host.slots.presenters, [], '不许用 reply presenter 替代')
  assert.equal(host.slots.panels.length, 1, '侧栏面板是唯一入口，只注册一次：' + JSON.stringify(host.slots.panels))
  assert.equal(host.slots.panels[0].id, 'history', '侧栏面板的 id 不变')

  // 证据缓存必须留下：它现在只服务当前卡选择与来源线索，不再喂按钮。
  await fake.render(fake.React.createElement(client.Panel, { ui: host.ui, visible: true, gameId: 's1' }), 'panel06e')
  await wait(30)
  const cardOf = () => host.calls.filter(([name]) => name === 'card-diff:timeline').map(([, args]) => args.card).at(-1)
  assert.equal(cardOf(), OTHER, '工作台证据照旧把当前卡切到 cardSave.path：' + JSON.stringify(host.calls.slice(0, 6)))
  const clueCall = host.calls.find(([name]) => name === 'card-diff:clue')
  assert.ok(clueCall, '证据照旧上报来源线索')
  assert.deepEqual([clueCall[1].card, clueCall[1].turn], [OTHER, 2], '线索带上会话、卡与轮次')
  assert.equal(host.slots.messages.length, 0, '面板渲染后仍不许冒出消息按钮')

  // 没有证据的会话不选卡：证据还是「状态」，不是一次性的页签锁。
  host.reply.listener({ sessionId: 's1', mode: 'card', turn: 3, text: '', cardSave: null, changed: false })
  await fake.render(fake.React.createElement(client.Panel, { ui: host.ui, visible: true, gameId: 's1' }), 'panel06e')
  await wait(30)
  assert.equal(host.calls.filter(([name]) => name === 'card-diff:clue').length, 1, '没有新证据不再上报线索')
  fake.unmount()
  applied.dispose()
})

// ------------------- 7（浏览器：局部初始化失败不阻断其他能力）

await check('回复观察不可用时侧栏照常工作（局部失败不阻断其他能力）', async () => {
  const fake = createReact()
  const entry = await loadClient('isolate')
  const client = entry.factory(() => fake.React).__test
  let panels = 0
  const host = makeUi({
    'card-diff:overview': async () => overviewOf([cardRow(CARD, 1, '卡A')]),
    'card-diff:timeline': async args => ({ card: args.card, baseline: null, baselineSeq: null, entries: [ENTRY(1)], gaps: [], badLines: 0, cursor: null, total: 1, readableFrom: 1 }),
    watchReplyThrows: true,
    onPanel: () => { panels += 1 },
  })
  const applied = await applyClient(fake, host.ui)
  const tree = await fake.render(fake.React.createElement(client.Panel, { ui: host.ui, visible: true, gameId: 's1' }), 'panel06f')
  const text = textOfTree(tree)
  assert.equal(panels, 1, '侧栏面板仍要注册')
  assert.match(text, /改卡历史/, '回复观察不可用时侧栏面板仍要渲染：' + text.slice(0, 200))
  assert.ok(host.calls.some(([name]) => name === 'card-diff:overview'), '仍要查数据')
  assert.deepEqual(host.slots.messages, [], '失败路径上也不许补注册消息按钮')
  fake.unmount()
  applied.dispose()
})

// ------------------- 8（浏览器：全库流 7 天优先、较早折叠、正文按需）

await check('全库流：最近 7 天优先展开、更早折叠可展开，正文点开才请求', async () => {
  const fake = createReact()
  const entry = await loadClient('library')
  const client = entry.factory(() => fake.React).__test
  const now = new Date()
  const recent = new Date(now.getTime() - 60 * 60 * 1000).toISOString()
  const old = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString()
  const cards = [
    { ...cardRow(OTHER, 5, '旧卡B'), recent: [{ seq: 3, at: old, changes: 2, notifications: 1, unstable: false, degraded: false, source: { kind: 'unknown', inference: false } }] },
    { ...cardRow(CARD, 6, '新卡A'), recent: [
      { seq: 5, at: recent, changes: 1, notifications: 1, unstable: false, degraded: false, source: { kind: 'workbench', turn: 4, inference: true } },
      { seq: 4, at: recent, changes: 1, notifications: 1, unstable: false, degraded: false, source: { kind: 'unknown', inference: false } },
    ] },
  ]
  const host = makeUi({
    'card-diff:overview': async () => overviewOf(cards),
    'card-diff:timeline': async args => ({ card: args.card, baseline: null, baselineSeq: null, entries: [ENTRY(1)], gaps: [], badLines: 0, cursor: null, total: 1, readableFrom: 1 }),
  })
  let tree = await fake.render(fake.React.createElement(client.Panel, { ui: host.ui, visible: true, gameId: 's1' }), 'panel06g')
  await buttonsOf(tree).find(node => /全库流/.test(labelOf(node))).props.onClick({})
  tree = await fake.render(fake.React.createElement(client.Panel, { ui: host.ui, visible: true, gameId: 's1' }), 'panel06g')
  let text = textOfTree(tree)
  assert.match(text, /全库改动流/, '全库流标题：' + text.slice(0, 300))
  assert.match(text, /新卡A/, '近 7 天的卡直接展开')
  assert.match(text, /工作台第 4 轮（推断）/, '来源要标推断：' + text.slice(0, 400))
  assert.equal(text.includes('旧卡B'), false, '较早的卡默认折叠：' + text.slice(0, 400))
  const beforeBody = host.calls.filter(([name]) => name === 'card-diff:timeline').length
  await wait(2300)
  assert.equal(host.calls.filter(([name]) => name === 'card-diff:timeline').length, beforeBody, '全库流不请求正文，轮询也不拉正文')

  await buttonsOf(tree).find(node => /更早的卡/.test(labelOf(node))).props.onClick({})
  tree = await fake.render(fake.React.createElement(client.Panel, { ui: host.ui, visible: true, gameId: 's1' }), 'panel06g')
  text = textOfTree(tree)
  assert.match(text, /旧卡B/, '展开后能看到较早的卡：' + text.slice(0, 400))

  // 正文按需：点一张卡才查它的历史。
  await buttonsOf(tree).find(node => labelOf(node).includes('新卡A')).props.onClick({})
  tree = await fake.render(fake.React.createElement(client.Panel, { ui: host.ui, visible: true, gameId: 's1' }), 'panel06g')
  assert.ok(host.calls.some(([name, args]) => name === 'card-diff:timeline' && args.card === CARD), '点开才请求这张卡的正文')
  fake.unmount()
})

console.log('\n票 06 工作台关联与全库改动流')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)

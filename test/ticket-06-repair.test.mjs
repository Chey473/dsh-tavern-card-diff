// 票 06 修复：自动回落与用户意图分开；上次有效选择跨卸载/重挂保留。
// 真 lib/client.js + 假 React（与 ticket-06 同一形态）；失败以非零退出码结束。
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createReact, textOfTree, buttonsOf, labelOf, flatten } from './fake-react.mjs'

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

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

const CARD = '/cards/a.json'
const OTHER = '/cards/b.json'
const GONE = '/cards/gone.json'
const ENTRY = seq => ({
  seq, at: '2026-11-15T10:00:0' + seq + '.000Z', notifications: 1, unstable: false, origin: 'observe',
  changesTotal: 1, groups: [{ id: 'core', label: '核心字段', count: 1, open: true }],
  changes: [{ path: '/description', kind: 'changed', group: 'core', from: { present: true, value: '旧' }, to: { present: true, value: '新' } }],
  source: { kind: 'unknown', inference: false },
})
const timelineOf = card => ({ card, baseline: null, baselineSeq: null, entries: [ENTRY(1)], gaps: [], badLines: 0, cursor: null, total: 1, readableFrom: 1 })

async function loadClient(tag) {
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?repair06=' + tag) } finally { delete globalThis.window }
  return loaded[0]
}

const overviewOf = cards => ({
  schemaVersion: 2, readOnly: false, format: null, migration: null, lastError: '', health: null,
  settings: { recording: true, persisted: true, error: '', source: 'index', confirmed: true },
  cards,
})

const cardRow = (card, entries, name) => ({
  card, name: name || card, hasImage: false, baseline: { revision: 0, origin: 'first-capture', at: '2026-11-15T09:00:00.000Z', seq: 0 },
  entries, lastSeq: entries, damaged: false, needsAnchor: false,
  recent: Array.from({ length: Math.min(5, entries) }, (unused, index) => ({
    seq: entries - index, at: '2026-11-15T10:00:0' + (entries - index) + '.000Z', changes: 1, notifications: 1,
    unstable: false, degraded: false, source: { kind: 'unknown', inference: false },
  })).reverse(),
})

function makeUi(options) {
  const calls = []
  const reply = { listener: null, unsubscribed: 0 }
  const ui = {
    apiVersion: 8,
    async callHost(name, args) {
      calls.push([name, args])
      const handler = options[name]
      if (!handler) throw new Error('未预期的处理器：' + name)
      return await handler(args)
    },
    watchReply(sessionId, listener) {
      reply.listener = listener
      if (options.reply) listener(options.reply)
      return () => { reply.unsubscribed += 1; reply.listener = null }
    },
    registerPanel(input) { options.onPanel?.(input); return () => {} },
    // 用户确认（2026-11-16）不加消息旁/输入框按钮、也不用 reply presenter；
    // 替身不再提供这些入口。「一次都没注册」由 ticket-06.test.mjs 驱动真实 apply 断言。
    openOverlay() { return { close() {} } },
  }
  return { ui, calls, reply }
}

const timelineCalls = (host, fake) =>
  fake.listingCalls
const viewOf = tree => {
  const node = flatten(tree).find(item => item && typeof item === 'object' && item.props
    && (item.props['data-view'] === 'card' || item.props['data-view'] === 'library'))
  return node ? node.props['data-view'] : ''
}
const timelineCards = host => host.calls.filter(([name]) => name === 'card-diff:timeline').map(([, args]) => args.card)

// 内存里的 localStorage 替身：只记录 key/value，不冒充浏览器行为。
const makeStore = () => {
  const map = new Map()
  return {
    map,
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: key => { map.delete(key) },
  }
}
const brokenStore = () => ({
  getItem() { throw new Error('localStorage 被禁用') },
  setItem() { throw new Error('localStorage 被禁用') },
  removeItem() { throw new Error('localStorage 被禁用') },
})

/** 挂载一次面板并等异步数据落定；返回最新树。 */
async function mount(fake, client, ui, id) {
  const node = fake.React.createElement(client.Panel, { ui, visible: true, gameId: 's1' })
  const tree = await fake.render(node, id)
  await wait(30)
  return await fake.render(node, id)
}

// ------------------- 1：空证据先回落全库；晚到有效证据自动切当前卡

await check('首次没有 cardSave 时先回落全库流；晚到有效证据自动切到当前卡并只存卡路径', async () => {
  const store = makeStore()
  globalThis.localStorage = store
  try {
    const fake = createReact()
    const client = (await loadClient('late')).factory(() => fake.React).__test
    // 刚打开面板时卡库还没有任何记录：这时候只能看全库流，页签不能被锁死在这里。
    let hasHistory = false
    const host = makeUi({
      'card-diff:overview': async () => overviewOf(hasHistory ? [cardRow(CARD, 2, '卡A'), cardRow(OTHER, 3, '卡B')] : []),
      'card-diff:timeline': async args => timelineOf(args.card),
      'card-diff:clue': async args => args,
      reply: { sessionId: 's1', mode: 'card', turn: 1, text: '', cardSave: null, cardSaved: null, changed: false },
    })
    let tree = await mount(fake, client, host.ui, 'late')
    assert.equal(viewOf(tree), 'library', '没有证据也没有上次选择时先回落全库流：' + textOfTree(tree).slice(0, 200))
    assert.equal(timelineCards(host).length, 0, '回落全库流不请求正文')

    // 晚到：卡库出现历史（下一次可见轮询才看到），同时收到有效 cardSave 证据。
    hasHistory = true
    host.reply.listener({ sessionId: 's1', mode: 'card', turn: 2, text: '', cardSave: { turn: 2, path: OTHER, createsCard: false, changed: true }, changed: true })
    await wait(2200)
    tree = await mount(fake, client, host.ui, 'late')
    assert.equal(viewOf(tree), 'card', '晚到证据要自动切到当前卡：' + textOfTree(tree).slice(0, 240))
    assert.equal(timelineCards(host).at(-1), OTHER, '当前卡跟随晚到的 cardSave.path：' + JSON.stringify(timelineCards(host)))
    const keys = [...store.map.keys()]
    assert.equal(keys.length, 1, '只写一条记忆 key：' + JSON.stringify(keys))
    assert.equal(store.map.get(keys[0]), OTHER, '记忆里只有卡路径')
    fake.unmount()
  } finally { delete globalThis.localStorage }
})

// ------------------- 2：同挂载内手选不被晚到证据夺走

await check('手选过的卡不被晚到的 cardSave 证据夺走', async () => {
  const store = makeStore()
  globalThis.localStorage = store
  try {
    const fake = createReact()
    const client = (await loadClient('manual')).factory(() => fake.React).__test
    const host = makeUi({
      'card-diff:overview': async () => overviewOf([cardRow(CARD, 2, '卡A'), cardRow(OTHER, 3, '卡B')]),
      'card-diff:timeline': async args => timelineOf(args.card),
      'card-diff:clue': async args => args,
      reply: { sessionId: 's1', mode: 'card', turn: 1, text: '', cardSave: null, cardSaved: null, changed: false },
    })
    let tree = await mount(fake, client, host.ui, 'manual')
    const cardButton = buttonsOf(tree).find(node => labelOf(node).includes('卡A'))
    assert.ok(cardButton, '全库流里能点到卡 A：' + textOfTree(tree).slice(0, 200))
    cardButton.props.onClick({})
    tree = await mount(fake, client, host.ui, 'manual')
    assert.equal(timelineCards(host).at(-1), CARD, '点一下就切到这张卡')

    host.reply.listener({ sessionId: 's1', mode: 'card', turn: 3, text: '', cardSave: { turn: 3, path: OTHER, createsCard: false, changed: true }, changed: true })
    tree = await mount(fake, client, host.ui, 'manual')
    assert.equal(timelineCards(host).at(-1), CARD, '手选保留：晚到证据不许顶掉手选')
    assert.equal(store.map.get([...store.map.keys()][0]), CARD, '记忆跟着手选走')
    fake.unmount()
  } finally { delete globalThis.localStorage }
})

// ------------------- 3：显式选页签不被晚到证据改掉

await check('用户显式点过全库流页签后，晚到证据只更新当前卡、不抢页签', async () => {
  const store = makeStore()
  globalThis.localStorage = store
  try {
    const fake = createReact()
    const client = (await loadClient('tab')).factory(() => fake.React).__test
    const host = makeUi({
      'card-diff:overview': async () => overviewOf([cardRow(CARD, 2, '卡A')]),
      'card-diff:timeline': async args => timelineOf(args.card),
      'card-diff:clue': async args => args,
      reply: { sessionId: 's1', mode: 'card', turn: 1, text: '', cardSave: { turn: 1, path: CARD, createsCard: false, changed: true }, changed: true },
    })
    let tree = await mount(fake, client, host.ui, 'tab')
    assert.equal(viewOf(tree), 'card', '有证据时先显示当前卡')
    const libraryButton = buttonsOf(tree).find(node => /全库流/.test(labelOf(node)))
    assert.ok(libraryButton, '要能点全库流页签')
    libraryButton.props.onClick({})
    tree = await mount(fake, client, host.ui, 'tab')
    assert.equal(viewOf(tree), 'library', '用户选了全库流就留在全库流')
    fake.unmount()
  } finally { delete globalThis.localStorage }
})

// ------------------- 4：上次有效选择跨卸载/重挂保留

await check('上次有效选择在卸载后重新挂载仍保留（不用卡片列表第一张顶替）', async () => {
  const store = makeStore()
  globalThis.localStorage = store
  try {
    const cards = [cardRow(CARD, 2, '卡A'), cardRow(OTHER, 3, '卡B')]
    const first = createReact()
    const client = (await loadClient('remount')).factory(() => first.React).__test
    const host1 = makeUi({
      'card-diff:overview': async () => overviewOf(cards),
      'card-diff:timeline': async args => timelineOf(args.card),
      'card-diff:clue': async args => args,
      reply: { sessionId: 's1', mode: 'card', turn: 1, text: '', cardSave: null, cardSaved: null, changed: false },
    })
    let tree = await mount(first, client, host1.ui, 'remount')
    buttonsOf(tree).find(node => labelOf(node).includes('卡B')).props.onClick({})
    tree = await mount(first, client, host1.ui, 'remount')
    assert.equal(timelineCards(host1).at(-1), OTHER, '先手选卡 B')
    first.unmount()

    // 重挂：全新的渲染器 + 全新模块实例，只有浏览器存储还在。
    const second = createReact()
    const client2 = (await loadClient('remount2')).factory(() => second.React).__test
    const host2 = makeUi({
      'card-diff:overview': async () => overviewOf(cards),
      'card-diff:timeline': async args => timelineOf(args.card),
      'card-diff:clue': async args => args,
      reply: { sessionId: 's1', mode: 'card', turn: 1, text: '', cardSave: null, cardSaved: null, changed: false },
    })
    tree = await mount(second, client2, host2.ui, 'remount')
    assert.equal(viewOf(tree), 'card', '重挂后仍停在当前卡：' + textOfTree(tree).slice(0, 240))
    assert.equal(timelineCards(host2).at(-1), OTHER, '重挂后恢复上次选择，而不是列表第一张：' + JSON.stringify(timelineCards(host2)))
    second.unmount()
  } finally { delete globalThis.localStorage }
})

// ------------------- 5：上次选择已不存在则继续回落全库

await check('上次选择的卡已经不在库里时不作数：不为它请求正文，也不用它冒充当前卡', async () => {
  const store = makeStore()
  globalThis.localStorage = store
  try {
    const first = createReact()
    const client = (await loadClient('gone')).factory(() => first.React).__test
    const host1 = makeUi({
      'card-diff:overview': async () => overviewOf([cardRow(GONE, 2, '删掉的卡'), cardRow(CARD, 2, '卡A')]),
      'card-diff:timeline': async args => timelineOf(args.card),
      'card-diff:clue': async args => args,
      reply: { sessionId: 's1', mode: 'card', turn: 1, text: '', cardSave: null, cardSaved: null, changed: false },
    })
    let tree = await mount(first, client, host1.ui, 'gone')
    buttonsOf(tree).find(node => labelOf(node).includes('删掉的卡')).props.onClick({})
    tree = await mount(first, client, host1.ui, 'gone')
    assert.equal(timelineCards(host1).at(-1), GONE, '先选中那张卡')
    first.unmount()

    const second = createReact()
    const client2 = (await loadClient('gone2')).factory(() => second.React).__test
    const host2 = makeUi({
      'card-diff:overview': async () => overviewOf([cardRow(CARD, 2, '卡A')]),
      'card-diff:timeline': async args => timelineOf(args.card),
      'card-diff:clue': async args => args,
      reply: { sessionId: 's1', mode: 'card', turn: 1, text: '', cardSave: null, cardSaved: null, changed: false },
    })
    tree = await mount(second, client2, host2.ui, 'gone')
    assert.equal(timelineCards(host2).includes(GONE), false, '不为不存在的卡请求正文：' + JSON.stringify(timelineCards(host2)))
    assert.match(textOfTree(tree), /改卡历史/, '面板照常渲染')
    // 票面口径：失效候选被跳过后就只剩「没有当前卡」，回落全库流，不拿卡库第一张顶替。
    assert.equal(viewOf(tree), 'library', '失效候选被跳过要回落全库流：' + textOfTree(tree).slice(0, 240))
    assert.deepEqual(timelineCards(host2), [], '没有当前卡就一条卡正文都不请求：' + JSON.stringify(timelineCards(host2)))
    // 首卡兜底已在票 06 修复里删除：没有有效候选就是没有当前卡，这里也不存在任何「显示兜底」可写进存储。
    assert.equal(store.map.get('dsh-tavern-card-diff:last-card'), GONE, '失效候选不被任何兜底覆盖')
    second.unmount()
  } finally { delete globalThis.localStorage }
})

// ------------------- 6：库里有卡 ≠ 有当前卡；没有真实选择就全库流、零正文、不写基线

await check('库里有 2 张卡但无会话证据、无上次选择时：停在全库流、不请求任何卡正文、不写基线', async () => {
  const store = makeStore()
  globalThis.localStorage = store
  try {
    const fake = createReact()
    const client = (await loadClient('nocurrent')).factory(() => fake.React).__test
    const host = makeUi({
      'card-diff:overview': async () => overviewOf([cardRow(CARD, 2, '卡A'), cardRow(OTHER, 3, '卡B')]),
      'card-diff:timeline': async args => timelineOf(args.card),
      'card-diff:clue': async args => args,
      // 会话在，但这一轮没有 cardSave：没有「哪张卡是当前卡」的证据。
      reply: { sessionId: 's1', mode: 'card', turn: 1, text: '', cardSave: null, cardSaved: null, changed: false },
    })
    const tree = await mount(fake, client, host.ui, 'nocurrent')
    assert.equal(viewOf(tree), 'library', '库里有卡也要停在全库流：' + textOfTree(tree).slice(0, 240))
    assert.deepEqual(timelineCards(host), [], '没有真实选择就一条卡正文都不请求：' + JSON.stringify(timelineCards(host)))
    const baselineButton = buttonsOf(tree).find(node => labelOf(node).includes('对比基线'))
    assert.ok(baselineButton, '基线按钮仍在界面上')
    assert.equal(baselineButton.props.disabled, true, '没有当前卡时基线按钮必须是 disabled')
    assert.equal(host.calls.some(([name]) => name === 'card-diff:baseline'), false, '不许对隐式首卡写基线')
    // 没有当前卡就没有任何卡可写进存储：首卡兜底已删除，这个键必须保持为空。
    assert.deepEqual([...store.map.keys()], [], '没有真实选择就不写记忆 key：' + JSON.stringify([...store.map.keys()]))
    fake.unmount()
  } finally { delete globalThis.localStorage }
})

// ------------------- 7：存储不可用不阻断面板

await check('浏览器存储抛错时面板照常工作：证据仍能选卡，也不抛错', async () => {
  globalThis.localStorage = brokenStore()
  try {
    const fake = createReact()
    const client = (await loadClient('broken')).factory(() => fake.React).__test
    const host = makeUi({
      'card-diff:overview': async () => overviewOf([cardRow(CARD, 2, '卡A'), cardRow(OTHER, 3, '卡B')]),
      'card-diff:timeline': async args => timelineOf(args.card),
      'card-diff:clue': async args => args,
      reply: { sessionId: 's1', mode: 'card', turn: 2, text: '', cardSave: { turn: 2, path: OTHER, createsCard: false, changed: true }, changed: true },
    })
    const tree = await mount(fake, client, host.ui, 'broken')
    assert.match(textOfTree(tree), /改卡历史/, '存储不可用也要渲染面板')
    assert.equal(timelineCards(host).at(-1), OTHER, '存储不可用仍按证据选卡')
    fake.unmount()
  } finally { delete globalThis.localStorage }
})

console.log('\n票 06 修复：自动回落 / 上次选择')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)

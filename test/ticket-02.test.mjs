// 票 02 自动化检查：语义条目对齐与可读差异。
// 唯一宿主接缝：真实 apply + 假 ctx.tavern + 注册的 handle 处理器。
// 失败以非零退出码结束；不引入测试框架，不给内部算法另加测试导出。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createFakeHost } from './fake-tavern.mjs'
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
  await pluginApply(ctx, { dataDir: host.dir, notifyWindowMs: 20, checkpointEvery: 2, ...config })
  return ctx
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

function scenario(body) {
  return async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-02-'))
    try { await body(dir) } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

const CARD = '/cards/a.json'
const BARE = '/cards/bare.json'
const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })
const entryOf = (uid, content) => ({ uid, keys: ['k' + uid], content })
const book = (entries, extra = {}) => wrap({ name: '卡', character_book: { name: '书', entries }, ...extra })

const lastEntry = timeline => timeline.entries[timeline.entries.length - 1]
const lines = (count, fill) => Array.from({ length: count }, (_, index) => '行' + index + '：' + fill)

// ------------------------------------------------------------ 包裹层与分组

await check('包裹层：v2 卡与裸正文卡都按正文字段寻址；核心组默认展开，其余折叠', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '甲', description: '旧说明', first_mes: '旧开场', character_book: { entries: [entryOf(1, 'c1')] } }))
  host.addCard(BARE, { name: '裸卡', description: '裸旧' })
  const ctx = await startPlugin(host)

  await host.setField(CARD, '/data/description', '新说明')
  await host.mutate(CARD, json => { json.data.character_book.entries[0].content = 'c1改' })
  await host.setField(BARE, '/description', '裸新')
  await wait(140)

  const v2 = lastEntry(await host.call('card-diff:timeline', { card: CARD }))
  const byPath = new Map(v2.changes.map(change => [change.path, change]))
  assert.equal(byPath.get('/description').from.value, '旧说明', '包裹层必须剥到正文：' + [...byPath.keys()].join(','))
  assert.equal(byPath.get('/description').group, 'core')
  assert.equal(byPath.get('/character_book/entries/0/content').group, 'worldbook')

  const core = v2.groups.find(group => group.id === 'core')
  const worldbook = v2.groups.find(group => group.id === 'worldbook')
  assert.equal(core.open, true, '核心组默认展开')
  assert.equal(worldbook.open, false, '其余组默认折叠')
  assert.equal(core.count, 1)

  const bare = lastEntry(await host.call('card-diff:timeline', { card: BARE }))
  assert.deepEqual(bare.changes.map(change => change.path), ['/description'], '裸卡不得出现 /data 前缀')
  ctx.disposeAll()
}))

// --------------------------------------------------- 语义身份对齐（uid/id/name）

await check('世界书按 uid 对齐：中间插入只报 1 条结构改动，不给后续条目编造改动', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, book([entryOf(1, 'c1'), entryOf(2, 'c2'), entryOf(3, 'c3')]))
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { json.data.character_book.entries.unshift(entryOf(9, 'c9')) })
  await wait(140)

  const entry = lastEntry(await host.call('card-diff:timeline', { card: CARD }))
  assert.equal(entry.changes.length, 1, '插入一条不应把后续条目全部报成改动：' + entry.changes.map(c => c.path).join(','))
  const change = entry.changes[0]
  assert.equal(change.path, '/character_book/entries')
  assert.equal(change.group, 'worldbook')
  assert.equal(change.structural, true)
  assert.deepEqual(change.from.value.map(item => item.uid), [1, 2, 3])
  assert.deepEqual(change.to.value.map(item => item.uid), [9, 1, 2, 3])
  const added = change.items.filter(item => item.op === 'added')
  assert.equal(added.length, 1)
  assert.equal(added[0].identity.kind, 'uid')
  assert.equal(added[0].identity.value, 9)
  assert.equal(added[0].indexTo, 0)
  assert.match(added[0].preview, /c9/)
  assert.equal(change.items.filter(item => item.op === 'changed').length, 0, '未改动的条目不得报 changed')
  ctx.disposeAll()
}))

await check('删除与重排也是 1 条结构改动，条目操作可分辨', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, book([entryOf(1, 'c1'), entryOf(2, 'c2'), entryOf(3, 'c3')]))
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { json.data.character_book.entries.splice(1, 1) })
  await wait(140)
  let change = lastEntry(await host.call('card-diff:timeline', { card: CARD })).changes[0]
  assert.equal(change.structural, true)
  const removed = change.items.filter(item => item.op === 'removed')
  assert.equal(removed.length, 1)
  assert.equal(removed[0].identity.value, 2)
  assert.equal(removed[0].indexFrom, 1)

  await host.mutate(CARD, json => { json.data.character_book.entries.reverse() })
  await wait(140)
  change = lastEntry(await host.call('card-diff:timeline', { card: CARD })).changes[0]
  assert.equal(change.structural, true)
  assert.ok(change.items.some(item => item.op === 'moved'), '重排必须能看出是移动：' + JSON.stringify(change.items))
  assert.equal(change.items.filter(item => item.op === 'added' || item.op === 'removed').length, 0)
  ctx.disposeAll()
}))

await check('正则按 id、脚本按 name 对齐；尾部追加仍是逐条新增', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({
    name: '卡',
    extensions: {
      regex_scripts: [{ id: 'r1', find: 'a' }, { id: 'r2', find: 'b' }],
      tavern_helper: { scripts: [{ name: 's1', code: 'x' }] },
    },
  }))
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => {
    json.data.extensions.regex_scripts[0].find = 'A'
    json.data.extensions.regex_scripts.push({ id: 'r3', find: 'c' })
    json.data.extensions.tavern_helper.scripts[0].code = 'y'
  })
  await wait(140)

  const entry = lastEntry(await host.call('card-diff:timeline', { card: CARD }))
  const byPath = new Map(entry.changes.map(change => [change.path, change]))
  assert.equal(byPath.get('/extensions/regex_scripts/0/find').from.value, 'a')
  assert.equal(byPath.get('/extensions/regex_scripts/0/find').group, 'regex')
  const appended = byPath.get('/extensions/regex_scripts')
  assert.equal(appended.structural, true, '尾部追加也是一条结构改动：' + [...byPath.keys()].join(','))
  const added = appended.items.filter(item => item.op === 'added')
  assert.equal(added.length, 1)
  assert.equal(added[0].identity.kind, 'id')
  assert.equal(added[0].identity.value, 'r3')
  assert.equal(added[0].indexTo, 2)
  assert.equal(byPath.get('/extensions/tavern_helper/scripts/0/code').from.value, 'x')
  assert.equal(byPath.get('/extensions/tavern_helper/scripts/0/code').group, 'scripts')
  ctx.disposeAll()
}))

await check('缺失或重复标识不强配：退回按位置比较，旧新值不串条目', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, book([entryOf(1, 'A'), entryOf(1, 'B'), { content: 'C' }]))
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { json.data.character_book.entries[1].content = 'B2' })
  await wait(140)

  const entry = lastEntry(await host.call('card-diff:timeline', { card: CARD }))
  assert.equal(entry.changes.length, 1)
  const change = entry.changes[0]
  assert.equal(change.path, '/character_book/entries/1/content', '重复/缺失标识不得强行配对：' + change.path)
  assert.equal(change.from.value, 'B')
  assert.equal(change.to.value, 'B2')
  assert.equal(entry.changes.some(item => item.structural), false)
  ctx.disposeAll()
}))

await check('纯字符串数组用 LCS：插入与重排都不显示成内容全改', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', alternate_greetings: ['a', 'b', 'c'] }))
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { json.data.alternate_greetings = ['a', 'x', 'b', 'c'] })
  await wait(140)
  let entry = lastEntry(await host.call('card-diff:timeline', { card: CARD }))
  assert.equal(entry.changes.length, 1, '插入一条应只有 1 条改动：' + JSON.stringify(entry.changes.map(c => c.path)))
  assert.equal(entry.changes[0].group, 'greetings')
  assert.equal(entry.changes[0].structural, true)
  assert.deepEqual(entry.changes[0].items.filter(item => item.op === 'added').map(item => item.preview), ['x'])

  await host.mutate(CARD, json => { json.data.alternate_greetings = ['c', 'a', 'x', 'b'] })
  await wait(140)
  entry = lastEntry(await host.call('card-diff:timeline', { card: CARD }))
  assert.equal(entry.changes.length, 1)
  assert.ok(entry.changes[0].items.some(item => item.op === 'moved'), '重排必须显示为移动：' + JSON.stringify(entry.changes[0].items))
  assert.equal(entry.changes[0].items.filter(item => item.op === 'added' || item.op === 'removed').length, 0)
  ctx.disposeAll()
}))

// --------------------------------------------------------- 补丁重放正确性

await check('结构改动可正确重放：重启后无伪差异，后续 diff 以重放后的正文为前态', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: 'D1', alternate_greetings: ['a', 'b', 'c'] }))
  let ctx = await startPlugin(host)

  await host.mutate(CARD, json => { json.data.alternate_greetings = ['x', 'a', 'b', 'c'] })
  await wait(140)
  let timeline = await host.call('card-diff:timeline', { card: CARD })
  assert.equal(timeline.entries.length, 1)
  assert.equal(timeline.entries[0].changes[0].structural, true)
  ctx.disposeAll()

  const restarted = createFakeHost({ dir })
  restarted.addCard(CARD, host.snapshot(CARD))
  ctx = await startPlugin(restarted)
  timeline = await restarted.call('card-diff:timeline', { card: CARD })
  assert.equal(timeline.entries.length, 1, '重放后不得产生伪差异记录')

  await restarted.setField(CARD, '/data/description', 'D2')
  await wait(140)
  timeline = await restarted.call('card-diff:timeline', { card: CARD })
  assert.equal(timeline.entries.length, 2)
  assert.deepEqual(lastEntry(timeline).changes.map(change => change.path), ['/description'], '重放正确时不应多出数组差异')

  await restarted.mutate(CARD, json => { json.data.alternate_greetings = ['y', 'x', 'a', 'b', 'c'] })
  await wait(140)
  timeline = await restarted.call('card-diff:timeline', { card: CARD })
  const change = lastEntry(timeline).changes[0]
  assert.deepEqual(change.from.value, ['x', 'a', 'b', 'c'], '结构补丁必须真的被重放过')
  assert.deepEqual(change.to.value, ['y', 'x', 'a', 'b', 'c'])
  ctx.disposeAll()
}))

// -------------------------------------------------------- 行块与字符高亮

await check('行级切块 + 块内字符高亮：改动字符被精确标出', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: '旧说明文本' }))
  const ctx = await startPlugin(host)
  await host.setField(CARD, '/data/description', '新说明文本')
  await wait(140)

  const entry = lastEntry(await host.call('card-diff:timeline', { card: CARD }))
  const view = await host.call('card-diff:text', { card: CARD, seq: entry.seq, path: '/description' })
  assert.equal(view.windowed, false)
  const del = view.rows.find(row => row.kind === 'del')
  const add = view.rows.find(row => row.kind === 'add')
  assert.equal(del.text, '旧说明文本')
  assert.equal(add.text, '新说明文本')
  const marked = parts => parts.filter(part => part.mark).map(part => part.text).join('')
  assert.equal(marked(del.parts), '旧')
  assert.equal(marked(add.parts), '新')
  assert.equal(del.parts.map(part => part.text).join(''), '旧说明文本')
  assert.equal(add.parts.map(part => part.text).join(''), '新说明文本')
  assert.equal(view.totalFrom, 5)
  assert.equal(view.totalTo, 5)
  ctx.disposeAll()
}))

await check('超过 8000 字：只给变化块与前后各 200 字上下文，展开可读到全文', scenario(async dir => {
  const from = lines(200, 'x'.repeat(50))
  const to = from.map((line, index) => (index === 100 ? '行100：改了这一行' : line))
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: from.join('\n') }))
  const ctx = await startPlugin(host)
  await host.setField(CARD, '/data/description', to.join('\n'))
  await wait(140)

  const entry = lastEntry(await host.call('card-diff:timeline', { card: CARD }))
  const view = await host.call('card-diff:text', { card: CARD, seq: entry.seq, path: '/description' })
  assert.equal(view.windowed, true)
  assert.equal(view.rows.filter(row => row.kind === 'same').length, 0, '窗口模式下不内联整段上下文')
  const gap = view.rows.find(row => row.kind === 'gap')
  assert.ok(gap, '窗口模式必须有省略块：' + JSON.stringify(view.rows.map(row => row.kind)))
  assert.ok(gap.head.length <= 200 && gap.tail.length <= 200, '上下文各 200 字以内：' + gap.head.length + '/' + gap.tail.length)
  assert.ok(gap.omitted > 0)
  assert.ok(view.rows.some(row => row.kind === 'add' && row.text.includes('行100：改了这一行')))
  assert.equal(view.totalFrom, from.join('\n').length)

  const expanded = await host.call('card-diff:text', { card: CARD, seq: entry.seq, path: '/description', expand: true })
  assert.equal(expanded.rows.filter(row => row.kind === 'same').length, 199, '展开后应能读到未变化的行')
  assert.equal(expanded.rows[0].text, from[0])
  assert.equal(expanded.next, null)
  ctx.disposeAll()
}))

await check('单行超长：变化块两侧各留 200 字，展开可拿回整行', scenario(async dir => {
  const from = 'A'.repeat(5000) + '旧' + 'B'.repeat(5000)
  const to = 'A'.repeat(5000) + '新' + 'B'.repeat(5000)
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: from }))
  const ctx = await startPlugin(host)
  await host.setField(CARD, '/data/description', to)
  await wait(140)

  const entry = lastEntry(await host.call('card-diff:timeline', { card: CARD }))
  const view = await host.call('card-diff:text', { card: CARD, seq: entry.seq, path: '/description' })
  assert.equal(view.windowed, true)
  const add = view.rows.find(row => row.kind === 'add')
  assert.ok(add.text.length <= 200 * 2 + 1, '未展开时单行也必须有界：' + add.text.length)
  assert.equal(add.parts.filter(part => part.mark).map(part => part.text).join(''), '新')
  const omitted = add.parts.reduce((total, part) => total + (part.omitted || 0), 0)
  assert.ok(omitted > 9000, '省略量必须如实标注：' + omitted)

  const expanded = await host.call('card-diff:text', { card: CARD, seq: entry.seq, path: '/description', expand: true })
  const full = expanded.rows.find(row => row.kind === 'add')
  assert.equal(full.parts.map(part => part.text).join(''), to)
  ctx.disposeAll()
}))

await check('超长单行：展开也按首尾各半给，省略量如实标注且不超 RPC 限额', scenario(async dir => {
  const head = 'A'.repeat(300_000)
  const tail = 'B'.repeat(300_000)
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: head + '旧' + tail }))
  const ctx = await startPlugin(host)
  await host.setField(CARD, '/data/description', head + '新' + tail)
  await wait(160)

  const entry = lastEntry(await host.call('card-diff:timeline', { card: CARD }))
  // 超过返回预算就分页：next 是下一次的行偏移，翻完即可拿到两侧。
  let offset = 0
  const rows = []
  for (let guard = 0; guard < 20; guard += 1) {
    const page = await host.call('card-diff:text', { card: CARD, seq: entry.seq, path: '/description', expand: true, offset })
    rows.push(...page.rows)
    if (page.next === null) break
    assert.ok(page.next > offset, 'next 必须前进')
    offset = page.next
  }
  assert.deepEqual(rows.map(row => row.kind), ['del', 'add'], '两侧都要给到：' + JSON.stringify(rows.map(row => row.kind)))
  const add = rows.find(row => row.kind === 'add')
  assert.ok(add.text.length <= 64 * 1024, '展开也不得让单行突破 64 KB：' + add.text.length)
  const omitted = add.parts.reduce((total, part) => total + (part.omitted || 0), 0)
  assert.ok(omitted > 500_000, '省略量必须如实标注：' + omitted)
  assert.equal(add.parts.filter(part => part.mark).map(part => part.markPreview).join(''), '新', '变化字符仍要标出')
  // 全文仍能经 card-diff:value 分块读回，没有被这条限制锁死。
  let cursor = 0
  let full = ''
  for (let guard = 0; guard < 40; guard += 1) {
    const chunk = await host.call('card-diff:value', { card: CARD, seq: entry.seq, path: '/description', side: 'to', offset: cursor })
    full += chunk.text
    if (chunk.next === null) break
    cursor = chunk.next
  }
  assert.equal(full, head + '新' + tail)
  ctx.disposeAll()
}))

// ------------------------------------------------- 预算退化仍保留正确值

await check('大数组退化：超结构预算后仍保留正确旧新值，且重放无伪差异', scenario(async dir => {
  const many = Array.from({ length: 1200 }, (_, index) => ({ uid: index + 1, keys: ['k' + index], content: 'c' + index + 'x'.repeat(280) }))
  const host = createFakeHost({ dir })
  host.addCard(CARD, book(many, { description: 'D1' }))
  let ctx = await startPlugin(host)

  await host.mutate(CARD, json => { json.data.character_book.entries.splice(600, 1) })
  await wait(220)
  const entry = lastEntry(await host.call('card-diff:timeline', { card: CARD, maxBytes: 3 * 1024 * 1024 }))
  assert.ok(entry.changes.length > 1, '超预算后退回按位置对比，不编造一个巨大结构条目')
  const atRemoved = entry.changes.find(change => change.path === '/character_book/entries/600/content')
  assert.equal(atRemoved.from.value, 'c600' + 'x'.repeat(280), '退化后旧值必须仍然正确')
  assert.equal(atRemoved.to.value, 'c601' + 'x'.repeat(280))
  ctx.disposeAll()

  const restarted = createFakeHost({ dir })
  restarted.addCard(CARD, host.snapshot(CARD))
  ctx = await startPlugin(restarted)
  assert.equal((await restarted.call('card-diff:timeline', { card: CARD })).entries.length, 1, '退化补丁同样必须重放正确')
  await restarted.setField(CARD, '/data/description', 'D2')
  await wait(220)
  const after = lastEntry(await restarted.call('card-diff:timeline', { card: CARD }))
  assert.deepEqual(after.changes.map(change => change.path), ['/description'])
  ctx.disposeAll()
}))

// ------------------------------------------------- HTML 与脚本按文本呈现

await check('HTML 与脚本按文本返回，不解析不执行', scenario(async dir => {
  const host = createFakeHost({ dir })
  const html = '<b>粗体</b><script>window.__pwned = 1</script>'
  host.addCard(CARD, wrap({ name: '卡', description: html, extensions: { tavern_helper: { scripts: [{ name: 's1', code: 'alert(1)' }] } } }))
  const ctx = await startPlugin(host)
  await host.setField(CARD, '/data/description', html.replace('粗体', '斜体'))
  await wait(140)

  const entry = lastEntry(await host.call('card-diff:timeline', { card: CARD }))
  const change = entry.changes[0]
  assert.equal(change.to.value, '<b>斜体</b><script>window.__pwned = 1</script>')
  const view = await host.call('card-diff:text', { card: CARD, seq: entry.seq, path: '/description' })
  const add = view.rows.find(row => row.kind === 'add')
  assert.match(add.text, /<script>/, 'HTML 必须原样按文本给出')
  assert.equal(typeof add.text, 'string')

  const client = await readFile(path.join(root, 'lib/client.js'), 'utf8')
  assert.doesNotMatch(client, /innerHTML|dangerouslySetInnerHTML|insertAdjacentHTML|createContextualFragment/, '浏览器侧不得把卡片内容当 HTML 注入')
  ctx.disposeAll()
}))

// --------------------------------------- 首票能力不回退：分页 + 按需取值

await check('不回退首票能力：字节分页仍有效，折叠的大值仍可完整读回', scenario(async dir => {
  const big = '图'.repeat(200_000)
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: '旧' }))
  const ctx = await startPlugin(host)
  await host.setField(CARD, '/data/description', big)
  await wait(160)

  const page = await host.call('card-diff:timeline', { card: CARD, maxBytes: 60 * 1024 })
  assert.ok('cursor' in page, '分页游标必须保留')
  const entry = page.entries[page.entries.length - 1]
  const change = entry.changes[0]
  assert.ok(Number.isFinite(change.to.omitted), '超大单侧仍走折叠标记')
  let offset = 0
  let text = ''
  for (let guard = 0; guard < 50; guard += 1) {
    const chunk = await host.call('card-diff:value', { card: CARD, seq: entry.seq, path: '/description', side: 'to', offset })
    text += chunk.text
    if (chunk.next === null) break
    offset = chunk.next
  }
  assert.equal(text, big)
  ctx.disposeAll()
}))

// ------------------------------------------- 浏览器侧：分组折叠与行块按文本渲染

await check('浏览器侧：核心组默认展开、其余折叠，行块按纯文本渲染', async () => {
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
  try { await import(pathToFileURL(path.join(root, 'lib/client.js')).href) } finally { delete globalThis.window }
  const { Entry, TextDiff, Row } = loaded[0].factory(fakeRequire).__test

  const entry = {
    seq: 3, at: '2026-11-15T10:00:00.000Z', notifications: 2, unstable: false,
    groups: [{ id: 'core', label: '核心字段', count: 1, open: true }, { id: 'worldbook', label: '内置世界书', count: 1, open: false }],
    changes: [
      { path: '/description', kind: 'changed', group: 'core', from: { present: true, value: '旧' }, to: { present: true, value: '新' } },
      { path: '/character_book/entries', kind: 'changed', group: 'worldbook', structural: true, from: { present: true, value: [] }, to: { present: true, value: [] }, items: [{ op: 'added', identity: { kind: 'uid', value: 9 }, indexTo: 0, preview: 'c9' }] },
    ],
  }
  const node = Entry({ entry, card: '/cards/a.json', call: async () => ({ rows: [] }) })
  // 组件函数在这里就地展开：假 React 只搭树，不跑渲染器。
  const flatten = tree => {
    if (tree === null || tree === undefined || tree === false) return []
    if (Array.isArray(tree)) return tree.flatMap(flatten)
    if (typeof tree !== 'object') return [tree]
    if (typeof tree.type === 'function') return flatten(tree.type(tree.props || {}))
    return [tree, ...flatten(tree.children || [])]
  }
  const all = flatten(node)
  const heads = all.filter(item => item.type === 'button' && item.props?.['aria-expanded'] !== undefined)
  assert.deepEqual(heads.map(head => head.props['aria-expanded']), [true, false], '核心组展开、其余折叠')
  const textOf = tree => flatten(tree).filter(item => typeof item === 'string').join('')
  assert.match(textOf(heads[1]), /内置世界书/, '折叠组仍显示标题与条数')
  // 折叠组不渲染条目内容；展开的核心组渲染出改动行。
  assert.match(textOf(node), /\/description/)
  assert.doesNotMatch(textOf(node), /uid 9/, '折叠组的内容不内联')

  const rows = [
    { kind: 'del', text: '旧说明', parts: [{ text: '旧', mark: true }, { text: '说明', mark: false }] },
    { kind: 'add', text: '新说明', parts: [{ text: '新', mark: true }, { text: '说明', mark: false }] },
    { kind: 'del', text: '<b>x</b>', parts: [{ text: '', mark: false, omitted: 20 }, { text: '<b>x</b>', mark: true }] },
  ]
  // 未读取前不渲染行：折叠入口只给按钮。
  const folded = flatten(TextDiff({ change: { path: '/description' }, card: '/cards/a.json', call: async () => ({ rows }) }))
  assert.ok(!folded.some(item => item?.style?.whiteSpace === 'pre-wrap'), '未读取前不渲染行')
  assert.ok(folded.some(item => typeof item === 'string' && item.includes('查看行级差异')))

  // 行块：mark 段加高亮，omitted 段如实标注省略量，内容一律按文本。
  const del = flatten(Row({ row: rows[0] }))
  const marked = del.filter(item => item?.props?.style?.borderRadius === '2px').map(item => flatten(item.children).join('')).join('')
  assert.equal(marked, '旧', '变化字符必须被单独标出')
  const omittedRow = flatten(Row({ row: rows[2] }))
  assert.ok(omittedRow.some(item => typeof item === 'string' && item.includes('省略 20 字')), '省略量必须如实显示：' + JSON.stringify(omittedRow))
  assert.ok(omittedRow.some(item => typeof item === 'string' && item.includes('<b>x</b>')), 'HTML 原样按文本给出')
  assert.ok(!omittedRow.some(item => item?.props?.dangerouslySetInnerHTML), '不得把卡片内容当 HTML 注入')
})
console.log('\n票 02 自动化检查（语义对齐与可读差异）')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)
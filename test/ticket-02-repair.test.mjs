// 票 02 修复回归：01/02 集成后已报告的五条正确性缺陷。
// 唯一宿主接缝：真实 apply + 假 ctx.tavern + 注册的 handle 处理器；浏览器侧真 lib/client.js + 假 React。
// 失败以非零退出码结束；不为内部算法另加测试导出。
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createFakeHost } from './fake-tavern.mjs'
import { apply as pluginApply } from '../lib/index.mjs'
import { createStore } from '../lib/store.mjs'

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
  await pluginApply(ctx, { dataDir: host.dir, notifyWindowMs: 20, checkpointEvery: 999, ...config })
  return ctx
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

function scenario(body) {
  return async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-02-repair-'))
    try { await body(dir) } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

const CARD = '/cards/a.json'
const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })
const entryOf = (uid, content) => ({ uid, keys: ['k' + uid], content })
const lastEntry = timeline => timeline.entries[timeline.entries.length - 1]

/** 手写一行历史：只用于构造正常 diff 不会产生的坏行 / 部分写入行。 */
async function seedBaseline(dir, body) {
  const host = createFakeHost({ dir })
  const store = createStore({ dir, host: {
    readIndex: () => host.tavern.readPluginData(),
    saveIndex: data => host.tavern.savePluginData({ data }),
  } })
  await store.load()
  await store.setBaseline(CARD, { body: body.data || body, revision: 0 }, 'first-capture')
}

async function appendRawEntry(dir, card, changes, { seq = 1, revision = 1 } = {}) {
  const folders = (await readdir(path.join(dir, 'history'), { withFileTypes: true }))
    .filter(item => item.isDirectory()).map(item => item.name)
  assert.ok(folders.length, '需要先有基线分片')
  const file = path.join(dir, 'history', folders[0], 'log.jsonl')
  const record = { type: 'entry', card, seq, at: new Date().toISOString(), revision, notifications: 1, unstable: false, origin: 'observe', changes }
  await writeFile(file, (await readFile(file, 'utf8')) + JSON.stringify(record) + '\n', 'utf8')
}

// ------------------------------------------------------------ 浏览器侧装载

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
  try { await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?repair=' + tag) } finally { delete globalThis.window }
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

// ------------------------------------------------ 1（NUL 碰撞 / 冲刷错误可见）
//
// 缺陷：pairByValue 用 [...from].sort().join('\u0000') 判多重集相等。
// tags ['a\0b','c'] → ['a','b\0c'] 的拼接都是 "a\0b\0c"，被当成同一多重集，
// 随后 positions.get(...).shift() 抛错；异常被窗口计时器的 catch 吞掉，整卡从此静默停更。

await check('NUL 碰撞：含 NUL 的标签数组照常记录、结构条目旧新值正确、重放与真实卡一致', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', tags: ['a\u0000b', 'c'], description: 'D1' }))
  let ctx = await startPlugin(host)

  await host.mutate(CARD, json => { json.data.tags = ['a', 'b\u0000c'] })
  await wait(160)

  const overview = await host.call('card-diff:overview')
  const timeline = await host.call('card-diff:timeline', { card: CARD })
  assert.equal(overview.lastError, '', '正常改动不得留下错误：' + overview.lastError)
  assert.equal(timeline.entries.length, 1, '含 NUL 的标签数组必须照常记录，不能整卡停更')
  const changes = lastEntry(timeline).changes
  const byPath = new Map(changes.map(item => [item.path, item]))
  // 两侧没有共同内容 → 同槽位按值替换上报，旧新值必须正确，且不虚构移动。
  assert.deepEqual(changes.map(item => item.path).sort(), ['/tags/0', '/tags/1'])
  assert.equal(byPath.get('/tags/0').from.value, 'a\u0000b')
  assert.equal(byPath.get('/tags/0').to.value, 'a')
  assert.equal(byPath.get('/tags/1').from.value, 'c')
  assert.equal(byPath.get('/tags/1').to.value, 'b\u0000c')
  assert.equal(changes.filter(item => (item.items || []).some(entry => entry.op === 'moved')).length, 0, '不得虚构移动')
  ctx.disposeAll()

  const restarted = createFakeHost({ dir })
  restarted.addCard(CARD, host.snapshot(CARD))
  ctx = await startPlugin(restarted)
  await wait(120)
  assert.equal((await restarted.call('card-diff:timeline', { card: CARD })).entries.length, 1, '重放不得产生伪记录')

  await restarted.setField(CARD, '/data/description', 'D2')
  await wait(160)
  const after = lastEntry(await restarted.call('card-diff:timeline', { card: CARD }))
  assert.deepEqual(after.changes.map(item => item.path), ['/description'], '重放后的前态必须与真实卡一致：' + after.changes.map(item => item.path).join(','))
  ctx.disposeAll()
}))

await check('冲刷过程出错时错误进 store 可查询，不是静默停更', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: 'D1' }))
  const ctx = await startPlugin(host)

  // 把历史目录换成普通文件：下一次追加必然失败（不是采集失败，是冲刷后半段失败）。
  await rm(path.join(dir, 'history'), { recursive: true, force: true })
  await writeFile(path.join(dir, 'history'), 'not a directory', 'utf8')

  await host.setField(CARD, '/data/description', 'D2')
  await wait(200)

  const overview = await host.call('card-diff:overview')
  assert.match(String(overview.lastError || ''), /失败/, '冲刷失败必须能在面板查询里看到：' + JSON.stringify(overview.lastError))
  assert.match(String(overview.lastError || ''), /记录失败/, '错误要指明是记录阶段：' + overview.lastError)
  ctx.disposeAll()
}))

// ---------------------------------- 2（字符串数组不虚构身份、不重复上报）
//
// 缺陷：字符串数组把目标下标当成 identity.value（客户端显示成 name 2），
// 并把 [a,b] → [x,a,y] 里的 b→y 报成 moved（内容已经不同），还在结构条目之外重复计入子字段改动。

await check('字符串替换不虚构移动：b→y 不再报 moved，身份是真实内容，每个语义条目只报一次', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', alternate_greetings: ['a', 'b'] }))
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { json.data.alternate_greetings = ['x', 'a', 'y'] })
  await wait(160)

  const entry = lastEntry(await host.call('card-diff:timeline', { card: CARD }))
  const items = entry.changes.filter(item => item.items).flatMap(item => item.items)
  assert.equal(items.filter(item => item.op === 'moved').length, 0, '内容不同不是移动：' + JSON.stringify(items))
  // 每个语义条目只报一次：被顶后一位的 a 不报改动，b→y 只在它自己的槽位上出现一次。
  assert.deepEqual(entry.changes.map(item => item.path).sort(), ['/alternate_greetings', '/alternate_greetings/2'],
    '不得同时在结构条目与子路径重复上报：' + entry.changes.map(item => item.path).join(','))
  assert.deepEqual(items.map(item => item.op + ':' + item.identity.value), ['added:x'])
  const replaced = entry.changes.find(item => item.path === '/alternate_greetings/2')
  assert.equal(replaced.from.value, 'b')
  assert.equal(replaced.to.value, 'y')
  for (const item of items) {
    assert.equal(item.identity.kind, 'value')
    assert.doesNotMatch(String(item.identity.value), /^\d+$/, '身份不得是目标下标：' + JSON.stringify(item))
  }
  ctx.disposeAll()
}))

await check('字符串数组的身份在浏览器侧按真实内容显示，不冒充 name <下标>', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', alternate_greetings: ['a', 'b'] }))
  const ctx = await startPlugin(host)
  await host.mutate(CARD, json => { json.data.alternate_greetings = ['x', 'a', 'y'] })
  await wait(160)
  const entry = lastEntry(await host.call('card-diff:timeline', { card: CARD }))
  ctx.disposeAll()

  const client = await loadClient('identity')
  const opened = { ...entry, groups: [{ id: 'greetings', label: '开场白', count: entry.changes.length, open: true }] }
  const text = renderedText(client.Entry({ entry: opened, card: CARD, call: async () => ({ rows: [] }) }))
  assert.match(text, /内容 x/, '身份要显示真实内容：' + text)
  assert.doesNotMatch(text, /name \d/, '不得把目标下标冒充成 name：' + text)
  assert.doesNotMatch(text, /内容 \d+$/, '身份不得是下标：' + text)
}))

await check('浏览器侧：预算降级的记录不会假装完整，条数与未展开数都显示', async () => {
  const client = await loadClient('truncated')
  const entry = {
    seq: 7, at: '2026-11-15T10:00:00.000Z', notifications: 1, unstable: false, truncated: 5000,
    groups: [{ id: 'other', label: '其他字段', count: 1, open: true }],
    changes: [{ path: '/big/f1', kind: 'changed', group: 'other', from: { present: true, value: 'v' }, to: { present: true, value: 'w' } }],
  }
  const text = renderedText(client.Entry({ entry, card: CARD, call: async () => ({ rows: [] }) }))
  assert.match(text, /1 项/, '已展开条数仍要显示：' + text)
  assert.match(text, /5000 项未展开/, '被预算挤掉的条数必须显示，不能假装完整：' + text)
})

// 真实重排仍然是移动（内容相同），不能因为这次修复把真实移动吞掉。
await check('真正的内容重排仍报移动，且不产生增删误报', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', alternate_greetings: ['甲', '乙', '丙'] }))
  const ctx = await startPlugin(host)
  await host.mutate(CARD, json => { json.data.alternate_greetings = ['丙', '甲', '乙'] })
  await wait(160)
  const items = lastEntry(await host.call('card-diff:timeline', { card: CARD })).changes[0].items
  assert.ok(items.some(item => item.op === 'moved'), '重排必须能看出是移动：' + JSON.stringify(items))
  assert.equal(items.filter(item => item.op === 'added' || item.op === 'removed').length, 0, '重排不得报成增删：' + JSON.stringify(items))
  ctx.disposeAll()
}))

// ---------------------------------------------- 3（保留文本与省略并存可见）
//
// 缺陷：text.mjs 的 parts 同时带 text+omitted（窗口模式保留的 401 字），
// 浏览器侧 Row 只渲染省略提示、丢掉 part.text；gap 行只有 head/tail/omitted，Row 全不读，上下文为空。

await check('单行超长：保留的 401 字与省略提示同时渲染，不再只剩省略号', scenario(async dir => {
  // 变化段本身 600 字 > 401，保留段与 omitted 才会同时出现在同一 parts 项里。
  const from = 'A'.repeat(5000) + '旧'.repeat(600) + 'B'.repeat(5000)
  const to = 'A'.repeat(5000) + '新'.repeat(600) + 'B'.repeat(5000)
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: from }))
  const ctx = await startPlugin(host)
  await host.setField(CARD, '/data/description', to)
  await wait(160)

  const entry = lastEntry(await host.call('card-diff:timeline', { card: CARD }))
  const view = await host.call('card-diff:text', { card: CARD, seq: entry.seq, path: '/description' })
  const del = view.rows.find(row => row.kind === 'del')
  const kept = del.parts.filter(part => part.omitted > 0 && part.text).map(part => part.text.length)
  assert.deepEqual(kept, [401], '未展开时两侧各 200 字 + 1 字变化点：' + JSON.stringify(kept))
  assert.equal(del.parts.filter(part => part.mark).map(part => part.text).join(''), '旧'.repeat(401), '保留的变化段要带高亮')

  const client = await loadClient('text-kept')
  const rendered = renderedText(client.Row({ row: del }))
  assert.ok(rendered.includes('旧'.repeat(401)), '保留的变化段不得被省略提示吞掉：' + rendered.length)
  assert.ok(rendered.includes('A'.repeat(200)) && rendered.includes('B'.repeat(200)), '两侧各 200 字上下文也要渲染：' + rendered.length)
  assert.match(rendered, /省略/)
  ctx.disposeAll()
}))

await check('窗口模式的 gap 行：前后各 200 字上下文真的渲染出来', scenario(async dir => {
  const lines = Array.from({ length: 200 }, (_, index) => '行' + index + '：' + 'x'.repeat(50))
  const to = lines.map((line, index) => (index === 100 ? '行100：改了这一行' : line))
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: lines.join('\n') }))
  const ctx = await startPlugin(host)
  await host.setField(CARD, '/data/description', to.join('\n'))
  await wait(160)

  const entry = lastEntry(await host.call('card-diff:timeline', { card: CARD }))
  const view = await host.call('card-diff:text', { card: CARD, seq: entry.seq, path: '/description' })
  const gaps = view.rows.filter(row => row.kind === 'gap')
  assert.ok(gaps.length, '窗口模式必须有 gap 行：' + JSON.stringify(view.rows.map(row => row.kind)))
  const client = await loadClient('text-gap')
  const rendered = gaps.map(gap => renderedText(client.Row({ row: gap })))
  assert.ok(rendered.every(text => text.length > 0), 'gap 行不得渲染成空：' + JSON.stringify(rendered.map(text => text.length)))
  const first = gaps[0]
  assert.ok(first.head.length > 0 && rendered[0].includes(first.head), 'gap 的 head 上下文必须渲染：' + rendered[0])
  if (first.tail) assert.ok(rendered[0].includes(first.tail), 'gap 的 tail 上下文必须渲染')
  assert.match(rendered[0], /省略/)
  ctx.disposeAll()
}))

// --------------------------- 4（预算降级保留完整终态与正确旧新值）
//
// 缺陷：diffBodies 到 4000 条就静默截断。重放只推进被记录的部分 → 状态永久落后：
// 前置字段能吃满预算、吞掉数组结构补丁；9000 个字段连续重启也补不回来，后续记录的旧值是陈旧值。

await check('前置字段吃满预算时结构补丁仍然保留，重放终态正确', scenario(async dir => {
  const aaa = {}
  for (let index = 0; index < 4500; index += 1) aaa['f' + index] = 'v' + index
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', aaa, character_book: { entries: [entryOf(1, 'c1'), entryOf(2, 'c2')] } }))
  let ctx = await startPlugin(host)

  await host.mutate(CARD, json => {
    for (const key of Object.keys(json.data.aaa)) json.data.aaa[key] = 'w' + key
    json.data.character_book.entries.splice(1, 0, entryOf(9, 'c9'))
  })
  await wait(500)

  const entry = lastEntry(await host.call('card-diff:timeline', { card: CARD, maxBytes: 4 * 1024 * 1024 }))
  assert.ok(entry.changes.some(item => item.structural === true && item.path === '/character_book/entries'),
    '数组结构补丁不能被前置字段吞掉：' + entry.changes.filter(item => item.path.includes('character_book')).map(item => item.path).join(','))
  assert.ok(entry.truncated > 0, '预算降级必须如实标注未展开条数：' + entry.truncated)
  assert.ok(entry.changes.length < 4500, '预算必须仍然有界：' + entry.changes.length)
  ctx.disposeAll()

  const restarted = createFakeHost({ dir })
  restarted.addCard(CARD, host.snapshot(CARD))
  ctx = await startPlugin(restarted)
  await wait(200)
  assert.equal((await restarted.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 })).entries.length, 1, '降级记录必须能被重放成正确终态')

  await restarted.mutate(CARD, json => { json.data.character_book.entries.find(item => item.uid === 2).content = 'c2改' })
  await wait(300)
  const after = lastEntry(await restarted.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 }))
  assert.deepEqual(after.changes.map(item => item.path), ['/character_book/entries/2/content'], '数组必须在正确位置：' + after.changes.map(item => item.path).join(','))
  assert.equal(after.changes[0].from.value, 'c2', '旧值必须是重放出来的真实前态')
  ctx.disposeAll()
}))

await check('一次改 9000 个字段：降级记录带检查点，重启后旧值仍是真实前态', scenario(async dir => {
  const big = {}
  for (let index = 0; index < 9000; index += 1) big['f' + index] = 'v' + index
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', big }))
  let ctx = await startPlugin(host)

  await host.mutate(CARD, json => { for (const key of Object.keys(json.data.big)) json.data.big[key] = 'w' + key })
  await wait(800)

  const timeline = await host.call('card-diff:timeline', { card: CARD, maxBytes: 4 * 1024 * 1024 })
  const entry = lastEntry(timeline)
  assert.ok(entry.truncated > 0, '未展开条数必须可见：' + entry.truncated)
  assert.ok(entry.changes.length <= 4000, '单条记录必须仍然有界：' + entry.changes.length)
  ctx.disposeAll()

  const restarted = createFakeHost({ dir })
  restarted.addCard(CARD, host.snapshot(CARD))
  ctx = await startPlugin(restarted)
  await wait(300)
  assert.equal((await restarted.call('card-diff:timeline', { card: CARD, maxBytes: 4 * 1024 * 1024 })).entries.length, 1, '重启后不得出现伪差异记录（说明降级已落检查点）')

  await restarted.setField(CARD, '/data/big/f8999', 'X')
  await wait(300)
  const change = lastEntry(await restarted.call('card-diff:timeline', { card: CARD, maxBytes: 4 * 1024 * 1024 }))
    .changes.find(item => item.path === '/big/f8999')
  assert.ok(change, '被降级吞掉的字段后续改动仍要能记录')
  assert.equal(change.from.value, 'wf8999', '旧值必须是真实前态，不能是降级前的陈旧值')
  assert.equal(change.to.value, 'X')
  ctx.disposeAll()
}))

// --------------------------------- 5（坏删除行可见、不部分污染状态）
//
// 缺陷：pointer.applyChanges 对所有 delete 异常一律 catch 成 no-op。
// 一条坏行（同一批里先删成功、后删失败）会让状态悄悄推进一半，badLines 仍是 0，之后所有旧值都错。

await check('坏删除行保持可见，且状态不被推进一半', scenario(async dir => {
  let host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', tags: ['a', 'b'], description: 'D1' }))
  let ctx = await startPlugin(host)
  ctx.disposeAll()
  await seedBaseline(dir, wrap({ name: '卡', tags: ['a', 'b'], description: 'D1' }))

  await appendRawEntry(dir, CARD, [
    { path: '/tags/1', kind: 'removed', group: 'core', from: { present: true, value: 'b' }, to: { present: false } },
    { path: '/absent/deep', kind: 'removed', group: 'core', from: { present: true, value: 'x' }, to: { present: false } },
  ])

  host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', tags: ['a', 'b'], description: 'D1' }))
  ctx = await startPlugin(host)
  await wait(250)

  const timeline = await host.call('card-diff:timeline', { card: CARD })
  assert.ok(timeline.badLines >= 1, '坏行必须计坏行并显示：' + timeline.badLines)
  assert.equal(timeline.entries.length, 0, '坏行不得让重放状态偏离后被误报成真实改动：' + JSON.stringify(timeline.entries.map(item => item.changes.map(change => change.path))))

  await host.setField(CARD, '/data/description', 'D2')
  await wait(250)
  const after = lastEntry(await host.call('card-diff:timeline', { card: CARD }))
  assert.deepEqual(after.changes.map(item => item.path), ['/description'], '状态被污染时这里会多出 /tags 差异：' + after.changes.map(item => item.path).join(','))
  assert.equal(after.changes[0].from.value, 'D1')
  ctx.disposeAll()
}))

await check('同批结构补丁覆盖住的幂等删除被容忍，其余删除仍报坏行', scenario(async dir => {
  let host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', tags: ['a', 'b', 'c'] }))
  let ctx = await startPlugin(host)
  ctx.disposeAll()
  await seedBaseline(dir, wrap({ name: '卡', tags: ['a', 'b', 'c'] }))

  // 结构补丁把 /tags 整体换成更短的数组；随后那条删除指向已被替换掉的旧下标 → 幂等 no-op。
  await appendRawEntry(dir, CARD, [
    { path: '/tags', kind: 'changed', group: 'core', structural: true, from: { present: true, value: ['a', 'b', 'c'] }, to: { present: true, value: ['a'] } },
    { path: '/tags/5', kind: 'removed', group: 'core', from: { present: true, value: 'gone' }, to: { present: false } },
  ])

  host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', tags: ['a', 'b', 'c'] }))
  ctx = await startPlugin(host)
  await wait(250)
  const timeline = await host.call('card-diff:timeline', { card: CARD })
  assert.equal(timeline.badLines, 0, '被结构补丁覆盖的幂等删除不该算坏行：' + timeline.badLines)
  ctx.disposeAll()
}))

console.log('\n票 02 修复回归（01/02 正确性缺陷）')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)

// 票 05 多条目原子恢复（勾选多条 → 统一预览 → 一次 updateCardRaw 共享 expectedRevision）。
// 唯一宿主接缝：真实 apply + 假 ctx.tavern + 注册的 handle 处理器；浏览器侧真 lib/client.js + 假 React。
// 失败以非零退出码结束；不为内部算法另加测试导出。
import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createFakeHost } from './fake-tavern.mjs'
import { buttonsOf, createReact, labelOf, textOfTree } from './fake-react.mjs'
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
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-05-'))
    try { await body(dir) } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

const CARD = '/cards/a.json'
globalThis.localStorage = { getItem: key => (key === 'dsh-tavern-card-diff:last-card' ? CARD : null), setItem() {}, removeItem() {} }

const wrap = data => ({ spec: 'char...', spec_version: '2.0', data })

const baseCard = () => wrap({
  name: '卡', description: '旧说明', personality: '旧性格', first_mes: '旧开场',
  alternate_greetings: ['开场A', '开场B', '开场C'],
  extensions: { regex_scripts: [{ id: 'r1', scriptName: '正则一', replaceString: '甲' }, { id: 'r2', scriptName: '正则二', replaceString: '乙' }] },
})

async function logLines(dir, card = CARD) {
  const folders = (await readdir(path.join(dir, 'history'), { withFileTypes: true })).filter(item => item.isDirectory())
  for (const folder of folders) {
    const text = await readFile(path.join(dir, 'history', folder.name, 'log.jsonl'), 'utf8')
    const parsed = text.split('\n').filter(line => line.trim()).map(line => {
      try { return JSON.parse(line) } catch { return null }
    }).filter(Boolean)
    if (parsed.some(line => line.card === card)) return parsed
  }
  return []
}

/** 只锁住追加（不动已有历史）：日志文件改成只读，appendFile 抛 EPERM，读与重放照常（票 07 同一套注入）。 */
async function lockLog(dir) {
  for (const folder of await readdir(path.join(dir, 'history'), { withFileTypes: true }).catch(() => [])) {
    if (!folder.isDirectory()) continue
    await chmod(path.join(dir, 'history', folder.name, 'log.jsonl'), 0o444).catch(() => {})
  }
}
async function unlockLog(dir) {
  for (const folder of await readdir(path.join(dir, 'history'), { withFileTypes: true }).catch(() => [])) {
    if (!folder.isDirectory()) continue
    await chmod(path.join(dir, 'history', folder.name, 'log.jsonl'), 0o666).catch(() => {})
  }
}

/** 时间线里最后一条记录的 seq。 */
async function lastSeq(host) {
  const timeline = await host.call('card-diff:timeline', { card: CARD })
  return timeline.entries.at(-1).seq
}

// ------------------------------- 1（统一预览：整组一次给齐，确认之前一条都不写）

await check('统一预览给出整组目标/当前/目标值与合计，确认前一条都不写', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { json.data.description = '新说明'; json.data.first_mes = '新开场' })
  await wait(120)
  const seq = await lastSeq(host)
  const before = host.snapshot(CARD)
  const revision = host.revision(CARD)
  const linesBefore = (await logLines(dir)).length

  const preview = await host.call('card-diff:preview-group', {
    card: CARD,
    items: [{ seq, path: '/description' }, { seq, path: '/first_mes' }],
  })
  assert.equal(preview.writable.ok, true, JSON.stringify(preview.writable))
  assert.equal(preview.count, 2)
  assert.equal(preview.ops, 2)
  assert.equal(preview.limit, 20, '底层单次上限要如实报出来')
  assert.equal(preview.expectedRevision, revision, '整组共享一个条件令牌')
  const byPath = new Map(preview.items.map(item => [item.path, item]))
  assert.equal(byPath.get('/description').current.value, '新说明')
  assert.equal(byPath.get('/description').target.value, '旧说明')
  assert.equal(byPath.get('/first_mes').current.value, '新开场')
  assert.equal(byPath.get('/first_mes').target.value, '旧开场')
  assert.deepEqual(byPath.get('/description').expect, { path: '/description', present: true, value: '新说明' })

  assert.deepEqual(host.snapshot(CARD), before, '预览不得写卡')
  assert.equal(host.revision(CARD), revision)
  assert.equal((await logLines(dir)).length, linesBefore, '预览不得追加历史')
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 0, '预览不得调用写回')
  ctx.disposeAll()
}))

await check('预览对空选、世界书、未来格式、坏记录分别给出明确不可写原因', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  const empty = await host.call('card-diff:preview-group', { card: CARD, items: [] })
  assert.equal(empty.writable.ok, false)
  assert.equal(empty.writable.code, 'empty')

  // 这张卡本来没有内置世界书：先建一条，再改它的 content（公开 API 对此一律拒绝写回）。
  await host.mutate(CARD, json => { json.data.character_book = { entries: [{ uid: 1, name: '条目1', content: '设定一' }] } })
  await wait(120)
  await host.setField(CARD, '/data/character_book/entries/0/content', '设定改')
  await host.mutate(CARD, json => { json.data.description = '新说明' })
  await wait(120)
  const seq = await lastSeq(host)
  const wb = (await host.call('card-diff:timeline', { card: CARD })).entries
    .find(entry => (entry.changes || []).some(change => change.group === 'worldbook'))
  const blocked = await host.call('card-diff:preview-group', {
    card: CARD, items: [{ seq, path: '/description' }, { seq: wb.seq, path: '/character_book/entries/0/content' }],
  })
  assert.equal(blocked.writable.ok, false)
  assert.equal(blocked.writable.code, 'unsupported', JSON.stringify(blocked.writable))
  assert.match(blocked.writable.message, /世界书/)

  const unknown = await host.call('card-diff:preview-group', { card: CARD, items: [{ seq: 99, path: '/description' }] })
  assert.equal(unknown.writable.ok, false)
  assert.equal(unknown.writable.code, 'unknown-target')
  ctx.disposeAll()
}))

// ------------------------------- 2（一次提交：共享 expectedRevision，整组原子落一条新记录）

await check('整组一次 updateCardRaw 提交：两个字段一起写回，只调一次写、只追加一条记录', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { json.data.description = '新说明'; json.data.personality = '新性格' })
  await wait(120)
  const seq = await lastSeq(host)
  const items = [{ seq, path: '/description' }, { seq, path: '/personality' }]
  const preview = await host.call('card-diff:preview-group', { card: CARD, items })
  const linesBefore = (await logLines(dir)).length

  const written = await host.call('card-diff:restore-group', {
    card: CARD, expectedRevision: preview.expectedRevision,
    items: items.map(entry => ({ ...entry, expect: preview.items.find(item => item.path === entry.path).expect })),
  })
  assert.equal(written.ok, true, JSON.stringify(written))
  assert.equal(written.changed, true)
  assert.equal(written.action, 'group')
  assert.equal(written.count, 2)
  assert.equal(written.ops, 2)
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 1, '整组只写一次，不许拆批')
  const data = host.snapshot(CARD).data
  assert.equal(data.description, '旧说明')
  assert.equal(data.personality, '旧性格')

  const lines = await logLines(dir)
  assert.equal(lines.length, linesBefore + 1, '整组只追加一条记录')
  const entry = lines.filter(line => line.type === 'entry').at(-1)
  assert.equal(entry.origin, 'restore')
  assert.equal(entry.restore.action, 'group')
  assert.equal(entry.restore.count, 2)
  assert.deepEqual(entry.restore.items.map(item => item.path).sort(), ['/description', '/personality'])
  assert.deepEqual(entry.changes.map(change => change.path).sort(), ['/description', '/personality'])
  assert.equal(entry.changes.find(change => change.path === '/description').to.value, '旧说明')
  ctx.disposeAll()
}))

await check('新增与删除混在一组：set 与 delete 同一次提交，不存在的字段真的被删掉', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  // 加字段 → 记录里是 added；删字段 → 记录里是 removed。
  await host.mutate(CARD, json => { json.data.nickname = '小名' })
  await wait(120)
  const addSeq = await lastSeq(host)
  await host.mutate(CARD, json => { delete json.data.personality })
  await wait(120)
  const delSeq = await lastSeq(host)
  assert.notEqual(addSeq, delSeq)

  const items = [{ seq: addSeq, path: '/nickname' }, { seq: delSeq, path: '/personality' }]
  const preview = await host.call('card-diff:preview-group', { card: CARD, items })
  assert.equal(preview.writable.ok, true, JSON.stringify(preview.writable))
  const actions = new Map(preview.items.map(item => [item.path, item.action]))
  assert.equal(actions.get('/nickname'), 'delete')
  assert.equal(actions.get('/personality'), 'set')

  const written = await host.call('card-diff:restore-group', {
    card: CARD, expectedRevision: preview.expectedRevision,
    items: items.map(entry => ({ ...entry, expect: preview.items.find(item => item.path === entry.path).expect })),
  })
  assert.equal(written.ok, true, JSON.stringify(written))
  const data = host.snapshot(CARD).data
  assert.equal('nickname' in data, false, '不存在的字段删除，不是设成 null')
  assert.equal(data.personality, '旧性格', '删掉的字段按原值加回')
  ctx.disposeAll()
}))

// ------------------------------- 3（超限：整组停下，不拆成可能部分成功的多批）

await check('超过底层 20 项：整组拒绝、一条都不写，提示取消几条而不是拆批', scenario(async dir => {
  const host = createFakeHost({ dir })
  const wide = { spec: 'char...', spec_version: '2.0', data: { description: '旧' } }
  for (let index = 0; index < 25; index += 1) wide.data['f' + index] = 'old' + index
  host.addCard(CARD, wide)
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { for (let index = 0; index < 25; index += 1) json.data['f' + index] = 'new' + index })
  await wait(150)
  const seq = await lastSeq(host)
  const items = Array.from({ length: 25 }, (_, index) => ({ seq, path: '/f' + index }))

  const preview = await host.call('card-diff:preview-group', { card: CARD, items })
  assert.equal(preview.writable.ok, false)
  assert.equal(preview.writable.code, 'too-many', JSON.stringify(preview.writable))
  assert.match(preview.writable.message, /20/)
  assert.match(preview.writable.message, /不拆/)

  const before = host.snapshot(CARD)
  const written = await host.call('card-diff:restore-group', {
    card: CARD, expectedRevision: preview.expectedRevision,
    items: items.map(entry => ({ ...entry, expect: { path: entry.path, present: true, value: 'new' + entry.path.slice(2) } })),
  })
  assert.equal(written.ok, false)
  assert.equal(written.code, 'too-many')
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 0, '超限一条都不写')
  assert.deepEqual(host.snapshot(CARD), before)
  ctx.disposeAll()
}))

await check('单项值超过 2 MB：整组停下并指出是哪一条，不写半组', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  // 唯一能让单项值超限的恢复：记录的前态里有 2 MB 以上的值（巨值被改小时记下），把它写回去。
  // 先把它设成巨值（记录 A：小 → 巨），再改小（记录 B：巨 → 小）；恢复 B 就会写回那个巨值。
  await host.setField(CARD, '/data/mes_example', 'y'.repeat(2 * 1024 * 1024 + 8))
  await wait(400)
  await host.setField(CARD, '/data/mes_example', '小值')
  await wait(250)
  const hugeSeq = await lastSeq(host)
  assert.equal((await host.call('card-diff:timeline', { card: CARD })).entries.at(-1).seq, hugeSeq)

  const items = [{ seq: hugeSeq, path: '/mes_example' }]
  const preview = await host.call('card-diff:preview-group', { card: CARD, items })
  assert.equal(preview.writable.ok, false, '2 MB 以上的恢复值必须提前拒绝：' + JSON.stringify(preview.writable))
  assert.equal(preview.writable.code, 'too-large', JSON.stringify(preview.writable))
  assert.match(preview.writable.message, /2 MB/)

  const written = await host.call('card-diff:restore-group', {
    card: CARD, expectedRevision: preview.expectedRevision,
    items: items.map(entry => ({ ...entry, expect: { path: entry.path, present: false } })),
  })
  assert.equal(written.ok, false)
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 0)
  assert.equal(host.snapshot(CARD).data.mes_example, '小值', '卡一个字节没动')
  ctx.disposeAll()
}))

// ------------------------------- 4（父子路径重叠 / 数组删降序 / 身份重定位）

await check('两条记录落在同一位置：目标值相同时去重成一次写，值不同就整组停下说清冲突', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  // 说明字段改过两轮：记录 A（旧说明→中说明）、记录 B（中说明→新说明）。
  // 同时选中 A、B 去恢复 → 两条都要写 /description，目标值不同，一次写得只有一个值。
  await host.setField(CARD, '/data/description', '中说明')
  await wait(150)
  const seqA = await lastSeq(host)
  await host.setField(CARD, '/data/description', '新说明')
  await wait(150)
  const seqB = await lastSeq(host)
  assert.notEqual(seqA, seqB)

  const clash = await host.call('card-diff:preview-group', {
    card: CARD, items: [{ seq: seqA, path: '/description' }, { seq: seqB, path: '/description' }],
  })
  assert.equal(clash.writable.ok, false, '同位置两个不同目标必须明说：' + JSON.stringify(clash.writable))
  assert.equal(clash.writable.code, 'overlap')
  assert.match(clash.writable.message, /同一个位置/)
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 0)

  // 同一位置、同一目标（两条记录都指向「旧说明」的路径不会出现，这里用同一条记录选两次）→ 去重成一次写。
  const dup = { seq: seqB, path: '/description' }
  const preview = await host.call('card-diff:preview-group', { card: CARD, items: [dup, { ...dup }] })
  assert.equal(preview.writable.ok, true, JSON.stringify(preview.writable))
  assert.equal(preview.ops, 1, '同一位置同目标去重成一次写：' + preview.ops)

  const written = await host.call('card-diff:restore-group', {
    card: CARD, expectedRevision: preview.expectedRevision,
    items: [{ ...dup, expect: preview.items[0].expect }],
  })
  assert.equal(written.ok, true, JSON.stringify(written))
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 1)
  assert.equal(host.snapshot(CARD).data.description, '中说明', '写回的是 B 记录的前态')
  ctx.disposeAll()
}))

await check('同一数组里删多条：按降序执行，先删前面的不会把后面的下标顶掉', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  // 追加两条 → 记录里是结构改动，两条都是 added。
  await host.mutate(CARD, json => { json.data.alternate_greetings.push('新增X', '新增Y') })
  await wait(120)
  const seq = await lastSeq(host)
  const entry = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1)
  const structural = entry.changes.find(change => change.structural === true)
  assert.ok(structural, '追加两条必须是结构改动')
  const addedItems = (await host.call('card-diff:items', { card: CARD, seq, path: structural.path })).items
    .filter(item => item.op === 'added')
  assert.equal(addedItems.length, 2)

  const items = addedItems.map(item => ({ seq, path: structural.path, item }))
  const preview = await host.call('card-diff:preview-group', { card: CARD, items })
  assert.equal(preview.writable.ok, true, JSON.stringify(preview.writable))
  assert.equal(preview.ops, 2)

  const written = await host.call('card-diff:restore-group', {
    card: CARD, expectedRevision: preview.expectedRevision,
    items: items.map((entryItem, index) => ({ ...entryItem, expect: preview.items[index].expect })),
  })
  assert.equal(written.ok, true, JSON.stringify(written))
  assert.deepEqual(host.snapshot(CARD).data.alternate_greetings, ['开场A', '开场B', '开场C'], '两条都删掉，且没删错位置')
  ctx.disposeAll()
}))

await check('数组重排后整组按身份重定位：写回落在当前下标，旧索引不被直接使用', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => {
    json.data.alternate_greetings[0] = '开场A改'
    json.data.alternate_greetings[2] = '开场C改'
  })
  await wait(120)
  const seq = await lastSeq(host)
  // 两条都位移 1 位：前面插一条。
  await host.mutate(CARD, json => { json.data.alternate_greetings.unshift('新开场') })
  await wait(120)

  const items = [{ seq, path: '/alternate_greetings/0' }, { seq, path: '/alternate_greetings/2' }]
  const preview = await host.call('card-diff:preview-group', { card: CARD, items })
  assert.equal(preview.writable.ok, true, JSON.stringify(preview.writable))
  const located = preview.items.map(item => item.located.path)
  assert.deepEqual(located, ['/alternate_greetings/1', '/alternate_greetings/3'], '必须重定位到当前下标：' + JSON.stringify(preview.items.map(item => item.located)))

  const written = await host.call('card-diff:restore-group', {
    card: CARD, expectedRevision: preview.expectedRevision,
    items: items.map((entry, index) => ({ ...entry, expect: preview.items[index].expect })),
  })
  assert.equal(written.ok, true, JSON.stringify(written))
  assert.deepEqual(host.snapshot(CARD).data.alternate_greetings, ['新开场', '开场A', '开场B', '开场C'], '两条都回到旧值，顺序不动')
  ctx.disposeAll()
}))

await check('数组身份歧义：整组预判不可写，一条都不写', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { json.data.extensions.regex_scripts[1].replaceString = '乙改'; json.data.description = '新说明' })
  await wait(120)
  const seq = await lastSeq(host)
  await host.mutate(CARD, json => { json.data.extensions.regex_scripts[0].id = 'r2' })
  await wait(120)

  const items = [{ seq, path: '/extensions/regex_scripts/1/replaceString' }, { seq, path: '/description' }]
  const preview = await host.call('card-diff:preview-group', { card: CARD, items })
  assert.equal(preview.writable.ok, false)
  assert.equal(preview.writable.code, 'ambiguous', JSON.stringify(preview.writable))

  const written = await host.call('card-diff:restore-group', {
    card: CARD, expectedRevision: preview.expectedRevision,
    items: items.map(entry => ({ ...entry, expect: { path: entry.path, present: true, value: 'x' } })),
  })
  assert.equal(written.ok, false)
  assert.equal(written.code, 'ambiguous')
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 0, '歧义时一条都不写')
  ctx.disposeAll()
}))

// ------------------------------- 5（冲突：任一已审阅项变了整组重审；异项冲突只重试一次）

await check('任一已审阅项并发改变：整组停下要求重审，另一个字段也不写', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { json.data.description = '新说明'; json.data.personality = '新性格' })
  await wait(120)
  const seq = await lastSeq(host)
  const items = [{ seq, path: '/description' }, { seq, path: '/personality' }]
  const preview = await host.call('card-diff:preview-group', { card: CARD, items })

  let injected = 0
  host.hooks.beforeWrite = async () => {
    if (injected) return
    injected += 1
    await host.silentField(CARD, '/data/personality', '别人又改了')
  }
  const written = await host.call('card-diff:restore-group', {
    card: CARD, expectedRevision: preview.expectedRevision,
    items: items.map(entry => ({ ...entry, expect: preview.items.find(item => item.path === entry.path).expect })),
  })
  host.hooks.beforeWrite = undefined

  assert.equal(written.ok, false, '任一项被改就整组重审：' + JSON.stringify(written))
  assert.equal(written.code, 'same-entry')
  assert.match(written.message, /并发改动|确认/)
  assert.ok(written.preview, '必须回一份整组新预览')
  assert.equal(written.preview.items.find(item => item.path === '/personality').current.value, '别人又改了')
  const data = host.snapshot(CARD).data
  assert.equal(data.description, '新说明', '另一个字段也不许写进去')
  assert.equal(data.personality, '别人又改了')
  // 那一次 updateCardRaw 是被 revision 条件挡下的（注入发生在写队列之前），所以计数是 1 而不是 0；
  // 关键断言是卡上内容：整组一个字节都没落地，也不许再自动补一次写。
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 1, '冲突挡下一次，之后不再写：' + host.calls.join(','))
  ctx.disposeAll()
}))

await check('异条目并发改动：整组静默重试一次并成功，两字段都写回、只追加一条记录', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { json.data.description = '新说明'; json.data.personality = '新性格' })
  await wait(120)
  const seq = await lastSeq(host)
  const items = [{ seq, path: '/description' }, { seq, path: '/personality' }]
  const preview = await host.call('card-diff:preview-group', { card: CARD, items })
  const linesBefore = (await logLines(dir)).length

  let injected = 0
  host.hooks.beforeWrite = async () => {
    if (injected) return
    injected += 1
    await host.silentField(CARD, '/data/first_mes', '别人改的开场')
  }
  const written = await host.call('card-diff:restore-group', {
    card: CARD, expectedRevision: preview.expectedRevision,
    items: items.map(entry => ({ ...entry, expect: preview.items.find(item => item.path === entry.path).expect })),
  })
  host.hooks.beforeWrite = undefined

  assert.equal(written.ok, true, '异条目冲突整组静默重试：' + JSON.stringify(written))
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 2, '一次冲突 = 两次尝试')
  const data = host.snapshot(CARD).data
  assert.equal(data.description, '旧说明')
  assert.equal(data.personality, '旧性格')
  assert.equal(data.first_mes, '别人改的开场', '不覆盖别人的改动')
  const lines = await logLines(dir)
  assert.equal(lines.length, linesBefore + 2, '先补别人的观察，再记整组恢复：两条')
  const entries = lines.filter(line => line.type === 'entry')
  assert.equal(entries.at(-1).restore.prior, entries.at(-2).seq, '别人那次写入被单独记成观察')
  ctx.disposeAll()
}))

await check('再次冲突：连续两次被异条目改动也要求确认，不无限重试', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { json.data.description = '新说明'; json.data.personality = '新性格' })
  await wait(120)
  const seq = await lastSeq(host)
  const items = [{ seq, path: '/description' }, { seq, path: '/personality' }]
  const preview = await host.call('card-diff:preview-group', { card: CARD, items })

  let injected = 0
  host.hooks.beforeWrite = async () => {
    injected += 1
    await host.silentField(CARD, '/data/first_mes', '第' + injected + '次并发')
  }
  const written = await host.call('card-diff:restore-group', {
    card: CARD, expectedRevision: preview.expectedRevision,
    items: items.map(entry => ({ ...entry, expect: preview.items.find(item => item.path === entry.path).expect })),
  })
  host.hooks.beforeWrite = undefined

  assert.equal(written.ok, false)
  assert.equal(written.code, 'again', JSON.stringify(written))
  assert.match(written.message, /再次冲突/)
  assert.equal(host.snapshot(CARD).data.description, '新说明', '两次都没写进去')
  ctx.disposeAll()
}))

await check('缺 expectedRevision 或任一 expect：明确拒绝，一条都不写', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)
  await host.mutate(CARD, json => { json.data.description = '新说明'; json.data.personality = '新性格' })
  await wait(120)
  const seq = await lastSeq(host)

  const noRevision = await host.call('card-diff:restore-group', {
    card: CARD, items: [{ seq, path: '/description', expect: { path: '/description', present: true, value: '新说明' } }],
  }).then(() => '', error => String(error.message))
  assert.match(noRevision, /expectedRevision/)

  const noExpect = await host.call('card-diff:restore-group', {
    card: CARD, expectedRevision: host.revision(CARD), items: [{ seq, path: '/description' }],
  }).then(() => '', error => String(error.message))
  assert.match(noExpect, /expect/)
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 0)
  ctx.disposeAll()
}))

// ------------------------------- 6（历史与真实结果一致）

await check('整组成功后的历史与卡上真实结果一致：新记录可回放，下一轮采集不重复记账', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { json.data.description = '新说明'; json.data.personality = '新性格' })
  await wait(120)
  const seq = await lastSeq(host)
  const items = [{ seq, path: '/description' }, { seq, path: '/personality' }]
  const preview = await host.call('card-diff:preview-group', { card: CARD, items })
  const written = await host.call('card-diff:restore-group', {
    card: CARD, expectedRevision: preview.expectedRevision,
    items: items.map(entry => ({ ...entry, expect: preview.items.find(item => item.path === entry.path).expect })),
  })
  assert.equal(written.ok, true, JSON.stringify(written))

  // 再等一轮采集窗口：宿主的观察回调看到的是「卡已经回到旧值」，不该再记一条新改动。
  await wait(150)
  const lines = await logLines(dir)
  const entries = lines.filter(line => line.type === 'entry')
  assert.equal(entries.at(-1).seq, written.entry.seq, '恢复之后不许再冒出一条重复记录：' + JSON.stringify(entries.map(e => ({ seq: e.seq, origin: e.origin }))))
  assert.equal(entries.at(-1).origin, 'restore')

  // 基线 → 最新：整组恢复把两个字段改回基线值，净差异为空，说明记录与卡上结果一致。
  const timeline = await host.call('card-diff:timeline', { card: CARD })
  const compare = await host.call('card-diff:compare', { card: CARD, from: timeline.baselineSeq, to: timeline.entries.at(-1).seq })
  assert.equal(compare.total, 0, '回到基线后净差异为空：' + JSON.stringify(compare.changes.map(row => row.path)))
  ctx.disposeAll()
}))

await check('整组写回成功但记录没落盘：卡已改、进待写队列并如实说，不当成失败', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { json.data.description = '新说明'; json.data.personality = '新性格' })
  await wait(120)
  const seq = await lastSeq(host)
  const items = [{ seq, path: '/description' }, { seq, path: '/personality' }]
  const preview = await host.call('card-diff:preview-group', { card: CARD, items })

  // 记账失败（日志文件只读，票 07 同一套注入）：卡已经整组写回，记录进待写队列并如实说，不报成写回失败。
  const { chmod } = await import('node:fs/promises')
  await lockLog(dir)
  const written = await host.call('card-diff:restore-group', {
    card: CARD, expectedRevision: preview.expectedRevision,
    items: items.map(entry => ({ ...entry, expect: preview.items.find(item => item.path === entry.path).expect })),
  })
  await unlockLog(dir)

  assert.equal(written.ok, true, '卡已经改了，不许把它报成写回失败：' + JSON.stringify(written))
  assert.equal(written.changed, true)
  assert.equal(written.entry, null, '没有记账就不要给一个假的记录序号')
  assert.match(String(written.pendingNotice || ''), /待写/, '要说清记录还没落盘：' + written.pendingNotice)
  const data = host.snapshot(CARD).data
  assert.equal(data.description, '旧说明', '整组两个字段都真的写回了')
  assert.equal(data.personality, '旧性格')
  ctx.disposeAll()
}))

// ------------------------------- 7（浏览器侧：勾选多条 → 统一预览 → 一次确认）

async function loadClient(tag) {
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?ticket05=' + tag) } finally { delete globalThis.window }
  return loaded[0]
}

const ENTRY = {
  seq: 1, at: '2026-11-16T10:00:01.000Z', notifications: 1, unstable: false, origin: 'observe',
  changesTotal: 2, groups: [{ id: 'core', label: '核心字段', count: 2, open: true }],
  changes: [
    { path: '/description', kind: 'changed', group: 'core', from: { present: true, value: '旧说明' }, to: { present: true, value: '新说明' } },
    { path: '/first_mes', kind: 'changed', group: 'core', from: { present: true, value: '旧开场' }, to: { present: true, value: '新开场' } },
  ],
}

function groupPreview(overrides = {}) {
  return {
    card: CARD, expectedRevision: 7, limit: 20, count: 2, ops: 2,
    items: [
      { seq: 1, path: '/description', item: null, action: 'set', located: { path: '/description', rawPath: '/data/description' }, via: [], note: '', current: { present: true, value: '新说明' }, target: { present: true, value: '旧说明' }, covered: { changes: 1 }, expect: { path: '/description', present: true, value: '新说明' }, writable: { ok: true, code: 'ok', message: '' } },
      { seq: 1, path: '/first_mes', item: null, action: 'set', located: { path: '/first_mes', rawPath: '/data/first_mes' }, via: [], note: '', current: { present: true, value: '新开场' }, target: { present: true, value: '旧开场' }, covered: { changes: 1 }, expect: { path: '/first_mes', present: true, value: '新开场' }, writable: { ok: true, code: 'ok', message: '' } },
    ],
    writable: { ok: true, code: 'ok', message: '' },
    ...overrides,
  }
}

function baseUi(calls, extra = {}) {
  return {
    apiVersion: 8,
    async callHost(name, args) {
      calls.push([name, args])
      if (name === 'card-diff:overview') {
        return { schemaVersion: 1, lastError: '', cards: [{ card: CARD, name: '卡', baseline: { revision: 0, origin: 'first-capture', at: '2026-11-16T09:00:00.000Z', seq: 0 }, entries: 1 }] }
      }
      if (name === 'card-diff:timeline') {
        return { card: args.card, baseline: { revision: 0, origin: 'first-capture', at: '2026-11-16T09:00:00.000Z', seq: 0 }, baselineSeq: 0, entries: [ENTRY], gaps: [], badLines: 0, cursor: null, total: 1, readableFrom: 1, replayable: true }
      }
      if (name === 'card-diff:preview-group') return extra.preview ? extra.preview(args) : groupPreview()
      if (name === 'card-diff:restore-group') {
        if (extra.restore) return extra.restore(args)
        return { ok: true, changed: true, action: 'group', revision: 9, count: 2, ops: 2, entry: { seq: 2, at: '2026-11-16T10:00:09.000Z', changes: 2 } }
      }
      throw new Error('未预期的处理器：' + name)
    },
    openOverlay() { return { close() {} } },
  }
}

const checkboxInputs = tree => flattenTree(tree)
  .filter(item => item && typeof item === 'object' && item.type === 'input' && item.props?.type === 'checkbox')
  .map(item => item.props)

function flattenTree(tree) {
  if (tree === null || tree === undefined || tree === false || tree === true) return []
  if (Array.isArray(tree)) return tree.flatMap(flattenTree)
  if (typeof tree !== 'object') return [tree]
  return [tree, ...flattenTree(tree.children || [])]
}

await check('侧栏：勾选两条再预览整组，确认前不发写、确认后只发一次整组写', async () => {
  const fake = createReact()
  const loaded = await loadClient('batch')
  const client = loaded.factory(() => fake.React).__test
  const calls = []
  const ui = baseUi(calls)

  const renderPanel = () => fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'session-1' }), 'panel05')
  let tree = await renderPanel()
  const boxes = checkboxInputs(tree)
  assert.ok(boxes.length >= 2, '每条改动都要有勾选框：' + JSON.stringify(flattenTree(tree).filter(i => i && typeof i === 'object' && i.type === 'input').map(i => i.props.type)))
  assert.equal(calls.filter(([name]) => name === 'card-diff:restore-group').length, 0)

  for (const box of boxes) box.onChange({ target: { checked: true } })
  tree = await renderPanel()
  assert.match(textOfTree(tree), /已勾选 2 条/, '勾选数必须可见：' + textOfTree(tree).slice(0, 400))

  const previewButton = buttonsOf(tree).find(node => /预览整组恢复/.test(labelOf(node)))
  assert.ok(previewButton, '必须有整组预览入口：' + JSON.stringify(buttonsOf(tree).map(labelOf)))
  await previewButton.props.onClick({ preventDefault() {} })
  tree = await renderPanel()

  const text = textOfTree(tree)
  assert.match(text, /整组恢复/, '整组预览要出现：' + text.slice(0, 500))
  assert.match(text, /实际写 2 条 \/ 2 个指针/, '要报合计条数与指针数：' + text.slice(0, 500))
  assert.match(text, /底层单次上限 20/, '上限来自宿主，客户端不自己算')
  assert.match(text, /新说明/, '预览要显示当前值')
  assert.match(text, /旧说明/, '预览要显示目标值')
  assert.equal(calls.filter(([name]) => name === 'card-diff:restore-group').length, 0, '确认前不得写回')

  const confirm = buttonsOf(tree).find(node => /确认整组恢复/.test(labelOf(node)))
  assert.ok(confirm, '预览必须给确认入口')
  await confirm.props.onClick({ preventDefault() {} })
  tree = await renderPanel()

  const writes = calls.filter(([name]) => name === 'card-diff:restore-group')
  assert.equal(writes.length, 1, '确认后只发一次整组写：' + writes.length)
  assert.equal(writes[0][1].expectedRevision, 7, '共享条件令牌来自预览')
  assert.deepEqual(writes[0][1].items.map(item => item.path), ['/description', '/first_mes'])
  assert.deepEqual(writes[0][1].items[0].expect, { path: '/description', present: true, value: '新说明' }, '每条都带已审阅状态')
  assert.match(textOfTree(tree), /已整组恢复 2 条/, '成功后要有明确反馈：' + textOfTree(tree).slice(0, 300))
  assert.ok(calls.filter(([name]) => name === 'card-diff:timeline').length >= 2, '成功后要重读时间线')
  fake.unmount()
})

await check('侧栏：整组冲突时换上新预览并要求再确认，不自动重写', async () => {
  const fake = createReact()
  const loaded = await loadClient('batchconflict')
  const client = loaded.factory(() => fake.React).__test
  const calls = []
  let attempts = 0
  const ui = baseUi(calls, {
    restore: () => {
      attempts += 1
      return {
        ok: false, changed: false, code: 'same-entry',
        message: '所选条目里有并发改动：整组没有写入，请按下面的新差异确认',
        preview: groupPreview({
          expectedRevision: 11,
          items: [
            { seq: 1, path: '/description', item: null, action: 'set', located: { path: '/description', rawPath: '/data/description' }, via: [], note: '', current: { present: true, value: '别人又改了' }, target: { present: true, value: '旧说明' }, covered: { changes: 1 }, expect: { path: '/description', present: true, value: '别人又改了' }, writable: { ok: true, code: 'ok', message: '' } },
            { seq: 1, path: '/first_mes', item: null, action: 'set', located: { path: '/first_mes', rawPath: '/data/first_mes' }, via: [], note: '', current: { present: true, value: '新开场' }, target: { present: true, value: '旧开场' }, covered: { changes: 1 }, expect: { path: '/first_mes', present: true, value: '新开场' }, writable: { ok: true, code: 'ok', message: '' } },
          ],
        }),
      }
    },
  })

  const renderPanel = () => fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'session-1' }), 'panel05b')
  let tree = await renderPanel()
  for (const box of checkboxInputs(tree)) box.onChange({ target: { checked: true } })
  tree = await renderPanel()
  await buttonsOf(tree).find(node => /预览整组恢复/.test(labelOf(node))).props.onClick({ preventDefault() {} })
  tree = await renderPanel()
  await buttonsOf(tree).find(node => /确认整组恢复/.test(labelOf(node))).props.onClick({ preventDefault() {} })
  tree = await renderPanel()

  const text = textOfTree(tree)
  assert.match(text, /冲突|并发/, '冲突必须可见：' + text.slice(0, 400))
  assert.match(text, /别人又改了/, '要展示冲突后的当前值')
  assert.equal(attempts, 1, '冲突后不得自动再写一次：' + attempts)
  assert.ok(buttonsOf(tree).some(node => /确认整组恢复（已更新的差异）/.test(labelOf(node))), '必须留下再确认入口')
  fake.unmount()
})

await check('侧栏：不可写（超限/世界书）时不给确认入口，如实显示原因', async () => {
  const fake = createReact()
  const loaded = await loadClient('batchblocked')
  const client = loaded.factory(() => fake.React).__test
  const calls = []
  const ui = baseUi(calls, {
    preview: () => groupPreview({
      count: 2, ops: 21,
      writable: { ok: false, code: 'too-many', message: '所选 21 条要写 21 个 JSON Pointer，超过宿主底层单次上限 20 项：整组停下，不拆成可能部分成功的多批' },
    }),
  })

  const renderPanel = () => fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'session-1' }), 'panel05c')
  let tree = await renderPanel()
  for (const box of checkboxInputs(tree)) box.onChange({ target: { checked: true } })
  tree = await renderPanel()
  await buttonsOf(tree).find(node => /预览整组恢复/.test(labelOf(node))).props.onClick({ preventDefault() {} })
  tree = await renderPanel()

  const text = textOfTree(tree)
  assert.match(text, /不可写/, '必须明确说不可写：' + text.slice(0, 400))
  assert.match(text, /不拆/, '要说清不拆批')
  assert.ok(!buttonsOf(tree).some(node => /确认整组恢复/.test(labelOf(node))), '不可写时不得给确认入口')
  assert.equal(calls.filter(([name]) => name === 'card-diff:restore-group').length, 0)
  fake.unmount()
})

console.log('\n票 05 多条目原子恢复')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)

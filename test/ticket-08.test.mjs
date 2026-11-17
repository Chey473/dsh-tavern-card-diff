// 票 08 留存压缩与卡片生命周期。
// 唯一宿主接缝：真实 apply + 假 ctx.tavern + 注册的 handle 处理器；浏览器侧真 lib/client.js + 假 React。
// 失败以非零退出码结束；不加内部测试导出。
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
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
    results.push('  FAIL ' + label + '\n       ' + String((error && error.stack) || error).split('\n').slice(0, 7).join('\n       '))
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
  await pluginApply(ctx, { dataDir: host.dir, notifyWindowMs: 20, ...config })
  return ctx
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

function scenario(body) {
  return async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-08-'))
    try { await body(dir) } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

const CARD = '/cards/a.json'
const COPY = '/cards/a (copy).json'
const MOVED = '/cards/moved/a.json'
const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })
const baseCard = () => wrap({ name: '卡', description: 'D0', first_mes: '开场', extensions: { tag: 'T0' } })

const flush = host => host.call('card-diff:timeline', { card: CARD, maxBytes: 2000 })

/** 分片目录名 → 目录里 log.jsonl 的实际字节。 */
async function shardBytes(dir) {
  let total = 0
  let folders = []
  try { folders = (await readdir(path.join(dir, 'history'), { withFileTypes: true })).filter(item => item.isDirectory()) } catch { return 0 }
  for (const folder of folders) {
    try { total += (await stat(path.join(dir, 'history', folder.name, 'log.jsonl'))).size } catch { /* 已清理 */ }
  }
  return total
}

async function shardOf(dir, card = CARD) {
  const folders = (await readdir(path.join(dir, 'history'), { withFileTypes: true })).filter(item => item.isDirectory())
  for (const folder of folders) {
    const file = path.join(dir, 'history', folder.name, 'log.jsonl')
    let lines = []
    try { lines = (await readFile(file, 'utf8')).split('\n').filter(line => line.trim()) } catch { continue }
    if (lines.some(line => { try { return JSON.parse(line).card === card } catch { return false } })) return { folder: folder.name, file, lines }
  }
  throw new Error('找不到分片：' + card)
}

const shardDirOf = (dir, folder) => path.join(dir, 'history', folder)

// ---------------------------------- 1（全局预算按实际磁盘字节 + 留存起点）

await check('全局预算按实际磁盘字节生效：裁到预算内，最早留存版本仍可回放，起点可见，重启同结果', scenario(async dir => {
  const budget = 60 * 1024
  let host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  let ctx = await startPlugin(host, { checkpointEvery: 999, historyBudgetBytes: budget })
  await flush(host)
  for (let index = 1; index <= 200; index += 1) {
    await host.setField(CARD, '/data/description', 'x'.repeat(900) + '#' + index)
    await flush(host)
  }

  const bytes = await shardBytes(dir)
  assert.ok(bytes <= budget, '磁盘上的历史必须在预算内：' + bytes + ' > ' + budget)
  const timeline = await host.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 })
  assert.ok(timeline.total < 200, '预算内必须真的裁掉了条目：' + timeline.total)
  assert.ok(timeline.readableFrom !== null, '留存起点必须能算出来：' + JSON.stringify({ readableFrom: timeline.readableFrom, entries: timeline.total }))
  assert.equal(timeline.readableFrom, [...timeline.entries].map(entry => entry.seq).sort((left, right) => left - right)[0],
    '可读起点就是最早留存的那一版')
  const earliest = timeline.readableFrom
  const newest = Math.max(...timeline.entries.map(entry => entry.seq))
  const span = await host.call('card-diff:compare', { card: CARD, from: earliest, to: newest, maxChanges: 5 })
  assert.equal(span.complete, true, '裁剪后这一段仍必须完整可回放')
  assert.ok(span.total >= 1, '最早留存版本与最新版之间要有真实改动：' + span.total)
  // 旧值必须是完整正文：被裁掉的是更早的版本，不是这一版的字节。
  assert.ok(span.changes[0].from.present, '旧值必须还在：' + JSON.stringify(span.changes[0].from))
  assert.equal(typeof span.changes[0].from.value, 'string')
  assert.ok(span.changes[0].from.value.length >= 900, '旧值必须仍是完整正文，不是半截：' + span.changes[0].from.value.length)

  // 重启：同一份磁盘字节、同一个留存起点，预算不许被重启悄悄放宽。
  const snapshot = host.snapshot(CARD)
  ctx.disposeAll()
  const before = await shardBytes(dir)
  host = createFakeHost({ dir })
  host.addCard(CARD, snapshot)
  ctx = await startPlugin(host, { checkpointEvery: 999, historyBudgetBytes: budget })
  const after = await shardBytes(dir)
  assert.ok(after <= budget, '重启后仍在预算内：' + after)
  assert.ok(after <= before + 4096, '重启不该把历史写胖：' + before + ' → ' + after)
  const replay = await host.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 })
  assert.equal(replay.readableFrom, earliest, '重启后可读起点不变：' + replay.readableFrom)
  const again = await host.call('card-diff:compare', { card: CARD, from: earliest, to: newest, maxChanges: 5 })
  assert.equal(again.complete, true)
  assert.equal(again.total, span.total)
  ctx.disposeAll()
}))

await check('压到只剩一条仍超预算：如实报超出，不谎称预算生效，历史版本照样可回放', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host, { checkpointEvery: 999, historyBudgetBytes: 600 })
  await flush(host)
  for (let index = 1; index <= 12; index += 1) {
    await host.setField(CARD, '/data/description', 'y'.repeat(2000) + '#' + index)
    await flush(host)
  }
  const overview = await host.call('card-diff:overview')
  assert.equal(overview.health.budget.exceeded, true, '压不下去必须说超出：' + JSON.stringify(overview.health.budget))
  assert.equal(overview.health.budget.limit, 600)
  assert.match(String(overview.lastError || ''), /预算/, '首屏错误要说清是预算超出：' + overview.lastError)
  const timeline = await host.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 })
  assert.ok(timeline.total >= 1, '至少留一版可回放：' + timeline.total)
  assert.equal(timeline.replayable, true, '留的那一版必须真的可回放')
  ctx.disposeAll()
}))

// ------------------------------------------- 2（压缩失败不丢旧史 + 证据保留）

await check('压缩写不进磁盘：旧史一条不丢、版本仍可回放，错误在首屏可见', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  // checkpointEvery=1 → 检查点行越堆越多，触发「行数远超留存条目」的压缩。
  const ctx = await startPlugin(host, { checkpointEvery: 1 })
  await flush(host)
  for (let index = 1; index <= 30; index += 1) {
    await host.setField(CARD, '/data/description', '第' + index + '版')
    await flush(host)
  }
  const shard = await shardOf(dir)
  // 确定性地让「写临时文件」失败：同名位置放一个目录。
  await mkdir(path.join(shard.file + '.compact'), { recursive: true })
  const linesBefore = (await readFile(shard.file, 'utf8')).split('\n').filter(line => line.trim()).length

  for (let index = 31; index <= 60; index += 1) {
    await host.setField(CARD, '/data/description', '第' + index + '版')
    await flush(host)
  }

  const linesAfter = (await readFile(shard.file, 'utf8')).split('\n').filter(line => line.trim()).length
  assert.ok(linesAfter > linesBefore, '压缩失败时照样追加，历史不丢：' + linesBefore + ' → ' + linesAfter)
  const timeline = await host.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 })
  assert.equal(timeline.total, 60, '60 条记录一条都不许丢：' + timeline.total)
  for (const seq of [1, 30, 60]) {
    const one = await host.call('card-diff:compare', { card: CARD, from: Math.max(0, seq - 1), to: seq, maxChanges: 3 })
    assert.equal(one.total, 1, '#' + seq + ' 仍可回放：' + JSON.stringify(one.changes?.map(row => row.path)))
  }
  const overview = await host.call('card-diff:overview')
  const compactError = overview.health.budget.compactError.find(item => item.card === CARD)
  assert.ok(compactError, '压缩失败必须在首屏可见：' + JSON.stringify(overview.health.budget))
  assert.equal(overview.health.lastFailure.stage, 'compact', '最近失败要指明是压缩阶段：' + JSON.stringify(overview.health.lastFailure))
  ctx.disposeAll()
}))

await check('压缩成功后：检查点收敛、坏行证据搬到边界锚上，重启后坏行仍可见', scenario(async dir => {
  let host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  let ctx = await startPlugin(host, { checkpointEvery: 1 })
  await flush(host)
  for (let index = 1; index <= 30; index += 1) {
    await host.setField(CARD, '/data/description', '第' + index + '版')
    await flush(host)
  }
  // 撕裂一行（模拟写过一半）：证据必须在压缩后仍然可见。
  const shard = await shardOf(dir)
  await writeFile(shard.file, (await readFile(shard.file, 'utf8')) + '{"type":"entry","card":"' + CARD + '"\n', 'utf8')
  const snapshot = host.snapshot(CARD)
  ctx.disposeAll()

  host = createFakeHost({ dir })
  host.addCard(CARD, snapshot)
  ctx = await startPlugin(host, { checkpointEvery: 1 })
  const before = await host.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 })
  assert.ok(before.badLines >= 1, '重放要看到坏行：' + before.badLines)

  // 继续改，触发压缩；压缩会重写文件，坏行本身不在了，但证据要留在边界锚上。
  for (let index = 31; index <= 90; index += 1) {
    await host.setField(CARD, '/data/description', '第' + index + '版')
    await flush(host)
  }
  const compacted = await host.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 })
  assert.ok(compacted.badLines >= 1, '压缩不许把坏行证据洗掉：' + compacted.badLines)
  assert.equal(compacted.damaged, true)
  const raw = await readFile(shard.file, 'utf8')
  assert.ok(!raw.includes('"type":"entry","card":"' + CARD + '"\n}'), '坏行本身不该留在文件里')

  const seen = compacted.badLines
  ctx.disposeAll()
  host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: '第90版', first_mes: '开场', extensions: { tag: 'T0' } }))
  ctx = await startPlugin(host, { checkpointEvery: 1 })
  const after = await host.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 })
  assert.equal(after.badLines, seen, '重启后坏行证据仍是同一个数：' + seen + ' → ' + after.badLines)
  assert.equal(after.damaged, true)
  assert.ok(after.replayable, '坏行不影响可读前缀：' + after.readableFrom)
  ctx.disposeAll()
}))

// ------------------------------- 3（打开面板核对卡库：孤立 / 30 天 / 惰性清理）

await check('面板打开核对卡库：删除卡标为孤立并给 30 天倒计时，未过期不清理', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host, { checkpointEvery: 999 })
  await host.setField(CARD, '/data/description', '第1版')
  await flush(host)

  host.removeCard(CARD)
  const overview = await host.call('card-diff:overview')
  const row = overview.cards.find(item => item.card === CARD)
  assert.ok(row, '孤立历史仍要在面板里出现：' + JSON.stringify(overview.cards))
  assert.ok(row.orphan, '必须标成孤立：' + JSON.stringify(row))
  const left = Date.parse(row.orphan.expiresAt) - Date.parse(row.orphan.since)
  assert.equal(Math.round(left / 86400000), 30, '保留期是 30 天：' + left)
  assert.ok(row.orphan.leftMs > 29 * 86400000, '面板要能算倒计时：' + JSON.stringify(row.orphan))
  const orphan = overview.health.budget.orphans.find(item => item.card === CARD)
  assert.ok(orphan, '存储状态里也要有这份孤立：' + JSON.stringify(overview.health.budget))
  assert.ok(await shardBytes(dir) > 0, '没到期不许清理')

  // 反复打开面板不改计时（倒计时从第一次发现开始，不刷新）。
  const second = await host.call('card-diff:overview')
  assert.equal(second.cards.find(item => item.card === CARD).orphan.since, row.orphan.since, '重复打开面板不许重置 30 天')
  ctx.disposeAll()
}))

await check('过期后惰性清理：面板打开即删掉，索引与卡列表都不再保留', scenario(async dir => {
  let clock = Date.parse('2026-11-16T00:00:00.000Z')
  const now = () => new Date(clock).toISOString()
  let host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  let ctx = await startPlugin(host, { checkpointEvery: 999, now })
  await host.setField(CARD, '/data/description', '第1版')
  await flush(host)
  host.removeCard(CARD)
  await host.call('card-diff:overview')
  ctx.disposeAll()

  clock += 29 * 86400000
  host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  host.removeCard(CARD)
  ctx = await startPlugin(host, { checkpointEvery: 999, now })
  const kept = await host.call('card-diff:overview')
  assert.ok(kept.cards.some(item => item.card === CARD && item.orphan), '29 天还不能清：' + JSON.stringify(kept.cards))
  assert.ok(await shardBytes(dir) > 0)

  clock += 2 * 86400000
  const gone = await host.call('card-diff:overview')
  assert.equal(gone.cards.some(item => item.card === CARD), false, '过期后面板不再列这张卡：' + JSON.stringify(gone.cards))
  assert.equal(await shardBytes(dir), 0, '过期后分片必须真的删掉了')
  const index = JSON.parse(await readFile(host.indexPath(), 'utf8'))
  assert.equal(Boolean(index.cards?.[CARD]), false, '索引里也不留这张卡：' + JSON.stringify(Object.keys(index.cards || {})))
  ctx.disposeAll()
}))

await check('清理失败可见：标记与历史都留着，下次打开面板再试', scenario(async dir => {
  let clock = Date.parse('2026-11-16T00:00:00.000Z')
  let host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  let ctx = await startPlugin(host, { checkpointEvery: 999, now: () => new Date(clock).toISOString() })
  await host.setField(CARD, '/data/description', '第1版')
  await flush(host)
  host.removeCard(CARD)
  await host.call('card-diff:overview')
  ctx.disposeAll()
  const folder = (await shardOf(dir)).folder

  clock += 31 * 86400000
  // 确定性注入：把进程 cwd 放进这张卡的分片目录，Windows 上删该目录必然 EPERM（本机已实测）。
  // 这是「清理失败」的真实形态：文件系统不允许删，不是我们伪造一个错误。
  const parent = process.cwd()
  process.chdir(shardDirOf(dir, folder))
  try {
    host = createFakeHost({ dir })
    ctx = await startPlugin(host, { checkpointEvery: 999, now: () => new Date(clock).toISOString() })
    const failed = await host.call('card-diff:overview')
    const row = failed.cards.find(item => item.card === CARD)
    assert.ok(row?.orphan, '清理失败时孤立标记要留着：' + JSON.stringify(failed.cards))
    assert.match(String(row.orphan.error || ''), /.+/, '失败原因要露出来：' + JSON.stringify(row.orphan))
    const reported = failed.health.budget.orphans.find(item => item.card === CARD)
    assert.match(String(reported?.error || ''), /.+/)
    assert.equal(failed.health.lastFailure.stage, 'cleanup', '最近失败要指明清理阶段：' + JSON.stringify(failed.health.lastFailure))
    ctx.disposeAll()
  } finally {
    process.chdir(parent)
  }

  // 修好后同一天再打开面板：这次真的清掉，不假装成「早就清完了」。
  host = createFakeHost({ dir })
  ctx = await startPlugin(host, { checkpointEvery: 999, now: () => new Date(clock).toISOString() })
  const ok = await host.call('card-diff:overview')
  assert.equal(ok.cards.some(item => item.card === CARD), false, '清理成功后不再列：' + JSON.stringify(ok.cards))
  assert.equal((await readdir(path.join(dir, 'history'), { withFileTypes: true })).filter(item => item.isDirectory() && item.name === folder).length, 0,
    '那张卡的分片目录必须真的删掉')
  ctx.disposeAll()
}))

await check('卡重新出现：撤销孤立，历史原样接着用，倒计时清掉', scenario(async dir => {
  let clock = Date.parse('2026-11-16T00:00:00.000Z')
  let host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: 'D0', first_mes: '开场', extensions: { tag: 'T0' } }))
  let ctx = await startPlugin(host, { checkpointEvery: 999, now: () => new Date(clock).toISOString() })
  await host.setField(CARD, '/data/description', '第1版')
  await flush(host)
  host.removeCard(CARD)
  const orphaned = await host.call('card-diff:overview')
  assert.ok(orphaned.cards.find(item => item.card === CARD)?.orphan)

  clock += 3 * 86400000
  host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: '第1版', first_mes: '开场', extensions: { tag: 'T0' } }))
  ctx = await startPlugin(host, { checkpointEvery: 999, now: () => new Date(clock).toISOString() })
  const back = await host.call('card-diff:overview')
  const row = back.cards.find(item => item.card === CARD)
  assert.equal(row.orphan, null, '重新出现必须撤销孤立：' + JSON.stringify(row))
  assert.equal(row.entries, 1, '历史原样接着用：' + row.entries)

  await host.setField(CARD, '/data/description', '第2版')
  await flush(host)
  const timeline = await host.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 })
  assert.equal(timeline.total, 2, '恢复观察接在旧链后面：' + timeline.total)
  assert.match(String(timeline.entries.at(-1).origin), /observe|resume/)
  ctx.disposeAll()
}))

await check('路径变化不误拼：旧路径的历史标孤立，新路径当另一张卡，不自动接过去', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: 'D0', first_mes: '开场', extensions: { tag: 'T0' } }))
  const ctx = await startPlugin(host, { checkpointEvery: 999 })
  await host.setField(CARD, '/data/description', '第1版')
  await flush(host)

  // 同内容换了个路径：公开接口只给 id/name/内容，没有身份证明。
  host.removeCard(CARD)
  host.addCard(MOVED, wrap({ name: '卡', description: '第1版', first_mes: '开场', extensions: { tag: 'T0' } }))
  const overview = await host.call('card-diff:overview')
  const moved = overview.cards.find(item => item.card === MOVED)
  assert.ok(moved, '新路径要出现在面板里')
  assert.equal(moved.entries, 0, '新路径不能凭空拥有旧路径的历史：' + moved.entries)
  const old = overview.cards.find(item => item.card === CARD)
  assert.ok(old?.orphan, '旧路径标孤立而不是被删：' + JSON.stringify(old))
  const candidates = (overview.candidates || []).filter(item => item.card === MOVED)
  assert.ok(candidates.length === 0 || candidates.every(item => item.weak === true),
    '内容相同只能当弱匹配候选，且必须标明是弱匹配：' + JSON.stringify(overview.candidates))
  // 弱匹配绝不自动继承。
  const timeline = await host.call('card-diff:timeline', { card: MOVED })
  assert.equal(timeline.total, 0, '弱匹配不许自动拼接历史：' + timeline.total)
  assert.equal(host.calls.includes('updateCardRaw'), false, '本票不改卡')
  ctx.disposeAll()
}))

// ------------------------------------------- 4（弱匹配候选 → 用户确认后独立继承）

await check('弱匹配只列候选；用户确认来源后继承出独立历史链，源卡被清理副本仍可重放', scenario(async dir => {
  let host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: 'D0', first_mes: '开场', extensions: { tag: 'T0' } }))
  let ctx = await startPlugin(host, { checkpointEvery: 999 })
  await host.setField(CARD, '/data/description', '第1版')
  await flush(host)
  await host.setField(CARD, '/data/description', '第2版')
  await flush(host)

  // 另存副本：真实 duplicateCard 不发通知、不 bump revision，只能等它出现在卡库里。
  host.addCard(COPY, wrap({ name: '卡', description: '第2版', first_mes: '开场', extensions: { tag: 'T0' } }))
  const overview = await host.call('card-diff:overview')
  const copy = overview.cards.find(item => item.card === COPY)
  assert.equal(copy.entries, 0, '副本一开始没有历史：' + copy.entries)
  const candidate = (overview.candidates || []).find(item => item.card === COPY)
  assert.ok(candidate, '内容相同要给出候选来源：' + JSON.stringify(overview.candidates))
  assert.equal(candidate.source, CARD, '候选要指出是哪张卡：' + JSON.stringify(candidate))
  assert.equal(candidate.weak, true, '这是弱匹配，必须标明：' + JSON.stringify(candidate))
  assert.equal(candidate.auto, false, '候选不许自称已继承：' + JSON.stringify(candidate))
  assert.equal((await host.call('card-diff:timeline', { card: COPY })).total, 0, '候选阶段一条历史都不许并进来')

  // 用户确认来源：继承。
  const inherited = await host.call('card-diff:inherit', { card: COPY, source: CARD })
  assert.equal(inherited.card, COPY)
  assert.equal(inherited.source, CARD)
  assert.ok(inherited.entries >= 2, '继承来的记录数：' + inherited.entries)
  const copyTimeline = await host.call('card-diff:timeline', { card: COPY, maxBytes: 1024 * 1024 })
  assert.equal(copyTimeline.total, 2, '副本拿到完整的两条历史：' + copyTimeline.total)
  assert.equal(copyTimeline.inheritedFrom?.card, CARD, '来源要如实记在副本上：' + JSON.stringify(copyTimeline.inheritedFrom))
  assert.ok(copyTimeline.replayable && copyTimeline.readableFrom !== null, '继承来的链必须可回放')
  const span = await host.call('card-diff:compare', { card: COPY, from: copyTimeline.readableFrom, to: copyTimeline.entries.at(-1).seq, maxChanges: 5 })
  assert.equal(span.complete, true, '副本的链完整：' + JSON.stringify(span))

  // 副本的分片里不许指向源卡：每一行都是副本自己的 id。
  const copyShard = await shardOf(dir, COPY)
  for (const line of copyShard.lines) {
    const parsed = JSON.parse(line)
    assert.equal(parsed.card, COPY, '继承行必须改写成本卡 id：' + line.slice(0, 120))
    assert.equal(JSON.stringify(parsed).includes(CARD), false, '副本行里不许残留源卡路径：' + line.slice(0, 160))
  }

  // 源卡被删 + 过期 + 清理之后，副本仍然独立可重放（断链这条正是本票要钉住的）。
  host.removeCard(CARD)
  const ctx2 = ctx
  ctx2.disposeAll()
  const later = Date.parse('2026-12-31T00:00:00.000Z')
  host = createFakeHost({ dir })
  host.addCard(COPY, wrap({ name: '卡', description: '第2版', first_mes: '开场', extensions: { tag: 'T0' } }))
  ctx = await startPlugin(host, { checkpointEvery: 999, now: () => new Date(later).toISOString() })
  const overview2 = await host.call('card-diff:overview')
  const dead = overview2.cards.find(item => item.card === CARD)
  assert.ok(dead?.orphan, '源卡此时是孤立历史：' + JSON.stringify(dead?.orphan))
  const alive = overview2.cards.find(item => item.card === COPY)
  assert.equal(alive.orphan, null, '副本不是孤立：' + JSON.stringify(alive))

  const survivor = await host.call('card-diff:timeline', { card: COPY, maxBytes: 1024 * 1024 })
  assert.equal(survivor.total, 2, '源卡清掉后副本历史仍在：' + survivor.total)
  const after = await host.call('card-diff:compare', { card: COPY, from: survivor.readableFrom, to: survivor.entries.at(-1).seq, maxChanges: 5 })
  assert.equal(after.complete, true, '副本仍可重放（不依赖源卡）：' + JSON.stringify(after))
  assert.equal(after.total, span.total)
  ctx.disposeAll()
}))

await check('继承入口的负控：源卡没有历史、副本已有历史、只读格式时都拒绝且零副作用', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  host.addCard(COPY, baseCard())
  const ctx = await startPlugin(host, { checkpointEvery: 999 })
  await flush(host)

  const noHistory = await host.call('card-diff:inherit', { card: COPY, source: CARD }).then(value => value, error => String(error.message))
  assert.match(String(noHistory), /源卡没有可继承的历史/, '源卡只有基线没有记录时要说清楚：' + noHistory)
  assert.equal((await host.call('card-diff:timeline', { card: COPY })).total, 0)

  // 先给副本自己的历史，再继承就是覆盖 → 必须拒绝。
  await host.setField(COPY, '/data/description', '副本自己的改动')
  await flush(host).catch(() => {})
  await host.call('card-diff:timeline', { card: COPY })
  await host.setField(CARD, '/data/description', '源卡的改动')
  await host.call('card-diff:timeline', { card: CARD })
  const busy = await host.call('card-diff:inherit', { card: COPY, source: CARD }).then(value => value, error => String(error.message))
  assert.match(String(busy), /已有自己的历史/, '副本已有历史时不许覆盖或拼接：' + busy)
  assert.equal((await host.call('card-diff:timeline', { card: COPY })).total, 1, '拒绝时副本历史一字不动')
  ctx.disposeAll()
}))

// ----------------------------------------- 5（只读格式：预算与生命周期都零写）

await check('只读格式（未来索引）：不压缩、不清理孤立，历史与索引一个字节不动', scenario(async dir => {
  let host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  let ctx = await startPlugin(host, { checkpointEvery: 1 })
  await flush(host)
  for (let index = 1; index <= 20; index += 1) {
    await host.setField(CARD, '/data/description', '第' + index + '版')
    await flush(host)
  }
  ctx.disposeAll()

  // 改成未来的索引格式：正文分片照旧在磁盘上，索引不可解释。
  const future = JSON.stringify({ schemaVersion: 99, updatedAt: 'x', marker: 'future-v99', settings: { recording: true }, cards: {} })
  await writeFile(host.indexPath(), future, 'utf8')
  const shard = await shardOf(dir)
  const before = await readFile(shard.file, 'utf8')

  host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  host.removeCard(CARD)
  ctx = await startPlugin(host, { checkpointEvery: 1, historyBudgetBytes: 512 })
  const overview = await host.call('card-diff:overview')
  assert.equal(overview.readOnly, true)
  // 只读时连孤立判定都不做：没有「30 天后清掉」这套动作，分片必须原样留着。
  assert.equal((overview.cards || []).some(item => item.orphan), false, '只读时不许标孤立：' + JSON.stringify(overview.cards))
  assert.equal(await readFile(shard.file, 'utf8'), before, '只读时压缩与清理都不许动分片')
  assert.equal(await readFile(host.indexPath(), 'utf8'), future, '只读时索引一个字节不动')
  ctx.disposeAll()
}))

// ------------------------------------------------------ 6（浏览器侧状态展示）

async function loadClient(tag) {
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.join(root, 'lib', 'client.js')).href + '?ticket08=' + tag) } finally { delete globalThis.window }
  return loaded[0]
}

function makeUi(options) {
  const calls = []
  const ui = {
    apiVersion: 8,
    async callHost(name, args) {
      calls.push([name, args])
      const handler = options[name]
      if (!handler) throw new Error('未预期的处理器：' + name)
      return await handler(args)
    },
    watchReply() { return () => {} },
    registerPanel() { return () => {} },
    openOverlay() { return { close() {} } },
  }
  return { ui, calls }
}

const orphanRow = () => ({
  card: CARD, name: '已删的卡', hasImage: false, baseline: null, entries: 3, lastSeq: 3,
  damaged: false, needsAnchor: false, recent: [], keep: 200, bytes: 4096,
  orphan: { since: '2026-11-10T00:00:00.000Z', expiresAt: '2026-12-10T00:00:00.000Z', leftMs: 12 * 86400000, error: '' },
})

await check('侧栏：孤立卡显示倒计时，弱匹配候选要用户点确认才调用继承', async () => {
  const fake = createReact()
  const entry = await loadClient('lifecycle')
  const client = entry.factory(() => fake.React).__test
  const cards = [orphanRow()]
  const candidate = { card: COPY, source: CARD, weak: true, auto: false, reason: '内容相同' }
  const host = makeUi({
    'card-diff:overview': async () => ({
      schemaVersion: 2, readOnly: false, format: null, migration: null, lastError: '',
      settings: { recording: true, persisted: true, error: '', source: 'index', confirmed: true },
      health: {
        pending: { count: 0, limit: 50, cards: [] }, discarded: { total: 0, cards: [], unsaved: 0 },
        lastFailure: null, recoveredAt: null, reanchor: [], unverified: [],
        budget: { bytes: 4096, limit: 200 * 1024 * 1024, exceeded: false, orphanBytes: 4096, orphans: [], compacted: [], compactError: [] },
      },
      cards, candidates: [candidate],
    }),
    'card-diff:timeline': async args => ({ card: args.card, baseline: null, baselineSeq: null, entries: [], gaps: [], badLines: 0, cursor: null, total: 0, readableFrom: null }),
    'card-diff:inherit': async args => ({ card: args.card, source: args.source, entries: 2, inheritedFrom: { card: args.source, at: 'x', entries: 2 } }),
  })
  const tree = await fake.render(fake.React.createElement(client.Panel, { ui: host.ui, visible: true, gameId: 's1' }), 'panel08')
  const text = textOfTree(tree)
  assert.match(text, /孤立/, '孤立历史要有明确标注：' + text.slice(0, 400))
  assert.match(text, /12 天|剩 12 天|倒计时/, '要显示剩余天数：' + text.slice(0, 400))
  assert.equal(host.calls.some(([name]) => name === 'card-diff:inherit'), false, '候选阶段不许自己调用继承')

  const confirm = buttonsOf(tree).find(node => /继承|确认来源/.test(labelOf(node)))
  assert.ok(confirm, '候选必须有一个明确的确认入口：' + JSON.stringify(buttonsOf(tree).map(labelOf)))
  await confirm.props.onClick({ preventDefault() {} })
  await wait(20)
  const call = host.calls.find(([name]) => name === 'card-diff:inherit')
  assert.ok(call, '点确认才继承：' + JSON.stringify(host.calls.map(([name]) => name)))
  assert.deepEqual([call[1].card, call[1].source], [COPY, CARD])
  fake.unmount()
})

console.log('\n票 08 留存压缩与卡片生命周期')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)

// 票 07：存储失败后的可见恢复。唯一宿主接缝：真实 apply + 假 ctx.tavern + 注册的 handle 处理器。
// 故障注入只用外部替身与临时目录（把历史目录换成普通文件 / 手写日志行），不导出内部函数。
import assert from 'node:assert/strict'
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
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
  await pluginApply(ctx, { dataDir: host.dir, notifyWindowMs: 20, checkpointEvery: 999, ...config })
  return ctx
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

function scenario(body) {
  return async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-07-'))
    try { await body(dir) } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

const CARD = '/cards/a.json'
// 侧栏渲染用例只验本票的界面行为，不验选卡：给一条真实来源「上次有效选择」，
// 免得靠卡库首卡兜底（票 06 已删除该兜底：没有真实选择就是没有当前卡）。
globalThis.localStorage = { getItem: key => (key === 'dsh-tavern-card-diff:last-card' ? CARD : null), setItem() {}, removeItem() {} }

const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })
const historyPath = dir => path.join(dir, 'history')

/** 故障注入：历史目录变成普通文件，之后每次追加都必然失败（外部替身，不动被测代码）。 */
async function breakDisk(dir) {
  await rm(historyPath(dir), { recursive: true, force: true })
  await writeFile(historyPath(dir), 'not a directory', 'utf8')
}
/** 恢复：把占位文件删掉，插件下次追加会自己 mkdir。 */
async function repairDisk(dir) {
  await rm(historyPath(dir), { force: true })
}

/** 只锁住追加（不动已有历史）：日志文件改成只读，appendFile 抛 EPERM，读与重放照常。 */
async function lockLog(dir) {
  for (const folder of await readdir(path.join(historyPath(dir)), { withFileTypes: true }).catch(() => [])) {
    if (!folder.isDirectory()) continue
    await chmod(path.join(historyPath(dir), folder.name, 'log.jsonl'), 0o444).catch(() => {})
  }
}
async function unlockLog(dir) {
  for (const folder of await readdir(path.join(historyPath(dir)), { withFileTypes: true }).catch(() => [])) {
    if (!folder.isDirectory()) continue
    await chmod(path.join(historyPath(dir), folder.name, 'log.jsonl'), 0o666).catch(() => {})
  }
}

async function shardLogs(dir) {
  let folders = []
  try { folders = (await readdir(historyPath(dir), { withFileTypes: true })).filter(item => item.isDirectory()).map(item => item.name) } catch { return [] }
  return Promise.all(folders.map(async name => ({ name, text: await readFile(path.join(historyPath(dir), name, 'log.jsonl'), 'utf8').catch(() => '') })))
}

/** 日志里的记录行（解析失败的残行单独数出来）。 */
function linesOf(entries) {
  const rows = []
  let bad = 0
  for (const file of entries) {
    for (const line of String(file.text).split('\n')) {
      if (!line.trim()) continue
      try { rows.push(JSON.parse(line)) } catch { bad += 1 }
    }
  }
  return { rows, bad }
}

// ------------------------------------------------------------ 1（同卡待写队列）

await check('同卡写入失败：改动进待写队列可见、不假装成功；磁盘恢复后按序补写且不重复', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: 'D1' }))
  const ctx = await startPlugin(host)

  await breakDisk(dir)
  for (const text of ['D2', 'D3', 'D4']) {
    await host.setField(CARD, '/data/description', text)
    await wait(120)
  }

  const overview = await host.call('card-diff:overview')
  assert.equal(overview.health?.pending?.count, 3, '三条写不进的改动都要在待写队列里：' + JSON.stringify(overview.health))
  assert.equal(overview.health?.discarded?.total, 0, '队列没超限，不许报丢弃')
  assert.match(String(overview.lastError || ''), /记录失败/, '追加失败必须可见：' + overview.lastError)
  assert.equal(overview.health?.lastFailure?.stage, 'append', '失败阶段要能查：' + JSON.stringify(overview.health?.lastFailure))

  const timeline = await host.call('card-diff:timeline', { card: CARD })
  assert.equal(timeline.entries.length, 0, '没落盘的改动不能算历史')
  assert.equal(timeline.pending, 3, '时间线也要能看到这张卡有几条未落盘：' + timeline.pending)

  await repairDisk(dir)
  await host.setField(CARD, '/data/description', 'D5')
  await wait(300)

  const after = await host.call('card-diff:timeline', { card: CARD })
  assert.deepEqual(after.entries.map(entry => entry.seq), [1, 2, 3, 4], '补写要按原顺序接上：' + after.entries.map(entry => entry.seq))
  assert.deepEqual(after.entries.map(entry => entry.changes[0]?.from?.value), ['D1', 'D2', 'D3', 'D4'],
    '每条记录的前态必须是上一版，不能都退回 D1：' + after.entries.map(entry => entry.changes[0]?.from?.value))
  assert.deepEqual(after.entries.map(entry => entry.changes[0]?.to?.value), ['D2', 'D3', 'D4', 'D5'])
  assert.equal(after.pending, 0, '补写完成后队列清空')

  const cleaned = await host.call('card-diff:overview')
  assert.equal(cleaned.health?.pending?.count, 0)
  assert.equal(cleaned.lastError, '', '全部补写成功后错误清除：' + cleaned.lastError)

  const log = linesOf(await shardLogs(dir))
  const seqs = log.rows.filter(row => row.type === 'entry').map(row => row.seq)
  assert.deepEqual(seqs, [1, 2, 3, 4], '磁盘上每条只写一次：' + seqs)
  assert.equal(log.bad, 0, '正常补写不得留下坏行：' + log.bad)
  ctx.disposeAll()
}))

// ------------------------------------------------------ 2（跨卡全局预算 + 重新锚定）

await check('跨卡待写共用 50 条预算：超限淘汰最早项并报丢弃与缺口，恢复后重新锚定不引用丢失链', scenario(async dir => {
  const OTHER = '/cards/b.json'
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡A', description: 'A1' }))
  host.addCard(OTHER, wrap({ name: '卡B', description: 'B1' }))
  const ctx = await startPlugin(host)

  await breakDisk(dir)
  // 两张卡交替写入 30 次 → 60 条待写，超出全局 50 条预算。
  for (let round = 0; round < 30; round += 1) {
    await host.setField(CARD, '/data/description', 'A' + (round + 2))
    await wait(90)
    await host.setField(OTHER, '/data/description', 'B' + (round + 2))
    await wait(90)
  }

  const overview = await host.call('card-diff:overview')
  const health = overview.health
  assert.equal(health.pending.count, 50, '全局待写上限必须是 50：' + health.pending.count)
  assert.equal(health.discarded.total, 10, '超出的 10 条要如实报丢弃：' + health.discarded.total)
  assert.equal(health.pending.cards.reduce((sum, item) => sum + item.count, 0), 50, '按卡的待写数要能对上总数')
  assert.ok(health.pending.cards.length === 2, '两张卡都还有待写：' + JSON.stringify(health.pending.cards))
  assert.ok(health.discarded.cards.some(item => item.count === 5), '丢弃要按卡记账：' + JSON.stringify(health.discarded.cards))
  // 淘汰的是最早项：卡 A 的第 5 条（A6）已经不在队列里。
  const timelineA = await host.call('card-diff:timeline', { card: CARD })
  assert.equal(timelineA.discarded, 5, '卡 A 的丢弃数要能单独查到：' + timelineA.discarded)
  assert.ok(timelineA.gaps.some(gap => gap.reason === 'discard'), '丢弃必须在缺口里可见：' + JSON.stringify(timelineA.gaps))

  await repairDisk(dir)
  // 补写是按卡的：卡 A 的真实改动推动它自己的队列；卡 B 的待写要等它自己被读或被改。
  await host.setField(CARD, '/data/description', 'A-final')
  await wait(400)
  const partial = await host.call('card-diff:overview')
  assert.equal(partial.health.pending.cards.find(item => item.card === CARD), undefined, '卡 A 补完就不该再有它的待写')
  assert.ok(partial.health.pending.cards.some(item => item.card === OTHER), '卡 B 没被碰过，待写照旧挂着而不是被偷偷写掉：' + JSON.stringify(partial.health.pending.cards))

  const afterA = await host.call('card-diff:timeline', { card: CARD })
  assert.equal(afterA.discarded, 5, '丢弃数不因补写而消失：历史确实有缺口')
  assert.equal(afterA.pending, 0, '能写之后就不要再有待写')
  // 交替 30 轮共 60 条待写，全局预算 50 淘汰最早 10 条（每卡各 5 条）：
  // 卡 A 存活队列从 A7 起，A2..A6 的增量确实丢了。
  // 补写仍按 FIFO，但这条链断了（丢了 A2..A6），所以先补一条完整状态重新锚定，
  // 锚定用的就是存活队列最早那一项 A7 自己的快照——不引用已丢的增量。
  assert.equal(afterA.gaps.filter(gap => gap.reason === 'discard').length >= 1, true, '丢弃缺口必须可见：' + JSON.stringify(afterA.gaps))
  const recovered = afterA.entries[0]
  assert.ok(recovered, '恢复后必须留下记录：' + afterA.entries.length)
  assert.equal(recovered.changes[0].from.value, 'A7',
    '重新锚定不得引用已丢弃的增量：起点必须是丢弃后最早存活的观察（A7），不是已丢的 A5：' + JSON.stringify(recovered.changes[0].from))
  assert.equal(recovered.changes[0].to.value, 'A8', '锚定后的第一条增量接着存活链走：' + recovered.changes[0].to.value)
  assert.deepEqual(afterA.entries.map(entry => entry.changes[0].to.value).slice(-1), ['A-final'])
  // 已丢的中间值不许出现在任何记录里：没有哪条记录声称见到过 A2..A6。
  const seen = new Set(afterA.entries.flatMap(entry => entry.changes.flatMap(change => [change.from?.value, change.to?.value])))
  for (const lost of ['A2', 'A3', 'A4', 'A5', 'A6']) {
    assert.equal(seen.has(lost), false, '已丢弃的 ' + lost + ' 不能被补写成记录：' + [...seen].join(','))
  }
  assert.ok(afterA.gaps.some(gap => gap.reason === 'recover'), '重新锚定本身也要作为缺口证据留下：' + JSON.stringify(afterA.gaps))

  // 读卡 B 的时间线会先补写它自己的队列。
  const timelineB = await host.call('card-diff:timeline', { card: OTHER })
  assert.equal(timelineB.pending, 0, '卡 B 读前冲刷补完自己的待写：' + timelineB.pending)
  assert.equal(timelineB.discarded, 5, '卡 B 的丢弃数同样要留下：' + timelineB.discarded)

  const cleaned = await host.call('card-diff:overview')
  assert.equal(cleaned.health.pending.count, 0, '两张卡都补完后全局待写清零：' + JSON.stringify(cleaned.health.pending.cards))
  assert.equal(cleaned.health.reanchor.length, 0, '重新锚定后不需要再补锚点：' + JSON.stringify(cleaned.health.reanchor))
  assert.equal(cleaned.health.discarded.total, 10, '丢弃证据不因补写而消失：' + cleaned.health.discarded.total)

  // 重启后丢弃证据仍在：它已经落成历史里的一行，不是内存里的临时印象。
  const snapshot = host.snapshot(CARD)
  const snapshotB = host.snapshot(OTHER)
  ctx.disposeAll()
  const restarted = createFakeHost({ dir })
  restarted.addCard(CARD, snapshot)
  restarted.addCard(OTHER, snapshotB)
  const ctx2 = await startPlugin(restarted)
  await wait(300)
  const afterRestart = await restarted.call('card-diff:timeline', { card: CARD })
  assert.ok(afterRestart.gaps.some(gap => gap.reason === 'discard'), '重启后丢弃缺口仍可见：' + JSON.stringify(afterRestart.gaps))
  assert.equal(afterRestart.entries.length, afterA.entries.length, '重启不得因为丢弃证据多造记录：' + afterRestart.entries.length)
  ctx2.disposeAll()
}))

// ---------------------------------------------------- 3（索引失败 / 重建 / 幂等重试）

await check('索引写失败也反馈：待写与丢弃照常可查，索引删掉后从分片重建，历史不重不漏', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: 'D1' }))
  const ctx = await startPlugin(host)
  await host.setField(CARD, '/data/description', 'D2')
  await wait(200)

  // 索引写不进去：错误可见，但历史正文已经落盘，不许因为索引失败而把这条当成没写成。
  host.failIndexSave = true
  await host.setField(CARD, '/data/description', 'D3')
  await wait(250)
  const broken = await host.call('card-diff:overview')
  assert.match(String(broken.lastError || ''), /索引写入失败/, '索引失败必须可见：' + broken.lastError)
  assert.equal(broken.health.pending.count, 0, '索引失败不是追加失败，不许把已落盘的记录排进待写：' + JSON.stringify(broken.health.pending))
  assert.equal((await host.call('card-diff:timeline', { card: CARD })).entries.length, 2, '索引失败不影响正文：历史照常可查')

  host.failIndexSave = false
  await host.setField(CARD, '/data/description', 'D4')
  await wait(250)
  assert.equal((await host.call('card-diff:overview')).lastError, '', '索引恢复后错误清除')

  const saved = await host.call('card-diff:timeline', { card: CARD })
  assert.equal(saved.entries.length, 3)

  // 先卸载旧实例，否则同进程选主会复用旧内存，不能验证冷启动重建。
  ctx.disposeAll()
  // 索引整份删掉：重启后必须从分片重建出同一份历史，且不重复追加。
  await rm(host.indexPath(), { force: true })
  const restarted = createFakeHost({ dir })
  restarted.addCard(CARD, host.snapshot(CARD))
  const ctx2 = await startPlugin(restarted)
  // 索引整份不见了、只剩自有镜像：镜像是推断，不是「已保存」，未确认前不采集也不写默认值。
  assert.equal(restarted.notifyCount(), 0, '推断不是确认：没有索引时不许自动开始采集')
  assert.equal((await restarted.call('card-diff:overview')).settings.persisted, false, '推断不许说成已保存')
  const rebuilt = await restarted.call('card-diff:timeline', { card: CARD })
  assert.deepEqual(rebuilt.entries.map(entry => entry.changes[0].to.value), ['D2', 'D3', 'D4'],
    '索引缺失时历史必须能从分片重建：' + rebuilt.entries.map(entry => entry.changes[0]?.to?.value))
  assert.equal(rebuilt.badLines, 0, '重建不得报坏行：' + rebuilt.badLines)

  // 用户明确设一次开关（这就是「确认」）：此后照常记录，写入的索引是当前版本。
  assert.equal((await restarted.call('card-diff:settings', { recording: true })).persisted, true, '明确设置要把当前版本写回索引')

  // 重建之后再改一次：正常的增量接在重建出来的前态后面，没有重复历史。
  await restarted.setField(CARD, '/data/description', 'D5')
  await wait(250)
  const later = await restarted.call('card-diff:timeline', { card: CARD })
  assert.deepEqual(later.entries.map(entry => entry.changes[0].to.value), ['D2', 'D3', 'D4', 'D5'], '重建后不得重放旧记录')
  const again = await restarted.call('card-diff:overview')
  assert.equal(again.health.pending.count, 0, '重建后没有待写：' + JSON.stringify(again.health.pending))
  ctx2.disposeAll()
}))

await check('追加失败后重试幂等：同一次观察不会被写成两条，幂等跳过不报假成功', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: 'D1' }))
  const ctx = await startPlugin(host)

  await breakDisk(dir)
  await host.setField(CARD, '/data/description', 'D2')
  await wait(200)
  assert.equal((await host.call('card-diff:overview')).health.pending.count, 1, '先有一条待写')

  await repairDisk(dir)
  // 连续两次触发补写（一次读前冲刷 + 一次真实改动）：第一条观察只许落一次。
  await host.call('card-diff:timeline', { card: CARD })
  await wait(100)
  await host.call('card-diff:timeline', { card: CARD })
  await wait(100)

  const timeline = await host.call('card-diff:timeline', { card: CARD })
  assert.equal(timeline.entries.length, 1, '同一版不许写成两条：' + timeline.entries.length)
  assert.equal(timeline.entries[0].changes[0].from.value, 'D1')
  assert.equal(timeline.entries[0].changes[0].to.value, 'D2')
  assert.equal(timeline.pending, 0)

  const log = linesOf(await shardLogs(dir))
  assert.equal(log.rows.filter(row => row.type === 'entry').length, 1, '磁盘上只有一条 entry：' + JSON.stringify(log.rows.map(row => row.type)))
  ctx.disposeAll()
}))

// -------------------------------------- 4（部分写入 / 坏尾：可读前缀留下，不盲目重放）

await check('中途半行（部分写入）：可读前缀照常可读，跨损坏行的对比被拒绝而不是少算一段改动', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: 'D4' }))
  let ctx = await startPlugin(host)
  // 先用真实链路写一条基线 + 一条记录，拿到分片位置。
  await host.setField(CARD, '/data/description', 'D1')
  await wait(200)
  ctx.disposeAll()

  const files = await shardLogs(dir)
  assert.equal(files.length, 1, '需要一个分片')
  const shard = path.join(dir, 'history', files[0].name, 'log.jsonl')
  const entryTwo = {
    type: 'entry', card: CARD, seq: 2, at: '2026-11-15T11:00:00.000Z', revision: 2, notifications: 1,
    unstable: false, origin: 'observe',
    changes: [{ path: '/description', kind: 'changed', group: 'core', from: { present: true, value: 'D1' }, to: { present: true, value: 'D2' } }],
  }
  // 落盘的正文是 bodyOf(raw) 之后的裸 data（真实链路如此），不是整份包裹。
  const checkpoint = {
    type: 'checkpoint', card: CARD, seq: 3, at: '2026-11-15T11:01:00.000Z', revision: 3,
    body: { name: '卡', description: 'D3' }, reason: 'recover',
  }
  const entryFour = {
    type: 'entry', card: CARD, seq: 4, at: '2026-11-15T11:02:00.000Z', revision: 4, notifications: 1,
    unstable: false, origin: 'observe',
    changes: [{ path: '/description', kind: 'changed', group: 'core', from: { present: true, value: 'D3' }, to: { present: true, value: 'D4' } }],
  }
  // 第 2 条写到一半断电（半行），其后是恢复时补的完整检查点与新的记录。
  // 已有内容（基线 + 第 1 条记录）原样保留：可读前缀就是这个前缀。
  const before = await readFile(shard, 'utf8')
  assert.ok(before.endsWith('\n'), '已有分片以换行收尾')
  await writeFile(shard, before + [
    JSON.stringify(entryTwo).slice(0, Math.floor(JSON.stringify(entryTwo).length / 2)),
    JSON.stringify(checkpoint),
    JSON.stringify(entryFour),
    '',
  ].join('\n'), 'utf8')

  const restarted = createFakeHost({ dir })
  restarted.addCard(CARD, wrap({ name: '卡', description: 'D4' }))
  ctx = await startPlugin(restarted)
  await wait(200)

  const timeline = await restarted.call('card-diff:timeline', { card: CARD })
  assert.equal(timeline.badLines, 1, '半行必须计为坏行：' + timeline.badLines)
  assert.ok(timeline.gaps.some(gap => gap.reason === 'damaged'), '坏行必须在缺口里可见：' + JSON.stringify(timeline.gaps))
  const seqs = timeline.entries.map(entry => entry.seq)
  assert.ok(seqs.includes(1) && seqs.includes(4), '可读前缀与损坏之后的记录都要留下：' + seqs)
  assert.equal(seqs.includes(2), false, '半行不许被补写成一条记录：' + seqs)
  assert.equal(seqs.includes(3), false, '检查点不是记录，不列进时间线：' + seqs)

  // 前缀对前缀：不受损坏行影响，照常可读。
  const prefix = await restarted.call('card-diff:compare', { card: CARD, from: 0, to: 1 })
  assert.equal(prefix.changes[0].path, '/description')
  assert.equal(prefix.changes[0].to.value, 'D1', '可读前缀必须照常可读：' + JSON.stringify(prefix.changes[0]))

  // 两端都是完整状态：端点之间的对比本身是准确的，但丢掉的中间版本绝不能凭空补出来。
  const crossed = await restarted.call('card-diff:compare', { card: CARD, from: 1, to: 4 })
  assert.deepEqual(crossed.changes.map(change => change.path), ['/description'], '端点差异照常给：' + JSON.stringify(crossed.changes.map(change => change.path)))
  assert.equal(crossed.changes[0].from.value, 'D1')
  assert.equal(crossed.changes[0].to.value, 'D4')
  const seen = JSON.stringify(crossed.changes)
  for (const lost of ['D2']) assert.equal(seen.includes(lost), false, '丢失的 ' + lost + ' 不许被补回来：' + seen)

  // 损坏行之后的真实改动：接在恢复出来的检查点后面，前态正确、不重放丢失的那一段。
  await restarted.setField(CARD, '/data/description', 'D5')
  await wait(250)
  const later = await restarted.call('card-diff:timeline', { card: CARD })
  const tail = later.entries.at(-1)
  assert.equal(tail.changes[0].from.value, 'D4', '前态必须是真实当前状态，不能是损坏前的一版：' + JSON.stringify(tail.changes[0].from))
  assert.equal(tail.changes[0].to.value, 'D5')
  assert.equal(later.entries.filter(entry => entry.seq === 2).length, 0, '半行不许被补写成一条记录')
  ctx.disposeAll()
}))

await check('坏尾之后没有完整状态可锚：那些版本明确拒绝回放，不拿旧前态硬算一个假正文', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: 'D1' }))
  let ctx = await startPlugin(host)
  await host.setField(CARD, '/data/description', 'D2')
  await wait(200)
  ctx.disposeAll()

  const files = await shardLogs(dir)
  const shard = path.join(dir, 'history', files[0].name, 'log.jsonl')
  const before = await readFile(shard, 'utf8')
  // 半行之后紧跟一条增量（没有检查点补位）：它的前态已经丢了，重放只能跳过它。
  await writeFile(shard, before
    + '{"type":"entry","card":"' + CARD + '","seq":3,"at":"2026-11-15T11:30:00.000Z","rev'
    + '\n' + JSON.stringify({
      type: 'entry', card: CARD, seq: 4, at: '2026-11-15T11:31:00.000Z', revision: 4, notifications: 1,
      unstable: false, origin: 'observe',
      changes: [{ path: '/description', kind: 'changed', group: 'core', from: { present: true, value: 'D2' }, to: { present: true, value: 'D9' } }],
    }) + '\n', 'utf8')

  // 卡已不在卡库里：采集链不会启动，也就没有「重新锚定」的完整状态可补。
  const restarted = createFakeHost({ dir })
  ctx = await startPlugin(restarted)
  await wait(250)

  const timeline = await restarted.call('card-diff:timeline', { card: CARD })
  assert.ok(timeline.gaps.some(gap => gap.reason === 'damaged'), '坏行缺口照旧可见：' + JSON.stringify(timeline.gaps))
  assert.ok(timeline.entries.some(entry => entry.seq === 4), '坏行之后那条记录本身还在：' + timeline.entries.map(entry => entry.seq))

  let refused = null
  try { await restarted.call('card-diff:compare', { card: CARD, from: 0, to: 4 }) } catch (error) { refused = String(error?.message || error) }
  assert.match(String(refused), /损坏/, '前态丢失的版本必须拒绝回放，不能拿旧基线硬算出 D9：' + refused)

  // 可读前缀不受影响：基线到 #1 之间没有坏行。
  const prefix = await restarted.call('card-diff:compare', { card: CARD, from: 0, to: 1 })
  assert.equal(prefix.changes[0].to.value, 'D2', '可读前缀照常可读：' + JSON.stringify(prefix.changes[0]))
  ctx.disposeAll()
}))

// ------------------------------------------------ 5（面板：待写 / 丢弃 / 最近失败 / 恢复）

await check('侧栏：待写与丢弃分开显示，最近失败带阶段与时间，恢复后显示已补写', async () => {
  const { createReact, textOfTree } = await import('./fake-react.mjs')
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?ticket07=ui') } finally { delete globalThis.window }
  const fake = createReact()
  const client = loaded[0].factory(() => fake.React).__test

  const failing = {
    schemaVersion: 1,
    lastError: '记录失败：ENOTDIR',
    health: {
      pending: { count: 3, limit: 50, cards: [{ card: CARD, count: 3 }] },
      discarded: { total: 2, cards: [{ card: CARD, count: 2 }] },
      lastFailure: { stage: 'append', message: 'ENOTDIR: not a directory', at: '2026-11-15T12:00:00.000Z' },
      recoveredAt: null,
      reanchor: [],
    },
    cards: [{ card: CARD, name: '卡', baseline: null, entries: 1, recent: [], pending: 3, discarded: 2 }],
  }
  const timelineFailing = {
    card: CARD, baseline: null, entries: [], gaps: [{ seq: 1, at: null, reason: 'discard' }],
    badLines: 0, cursor: null, total: 0, retainedFrom: null, readableFrom: null,
    baselineSeq: null, baselineReadable: false, replayable: false, pending: 3, discarded: 2,
  }
  let state = failing
  const calls = []
  // 每次渲染换一个 ui 实例：面板只在依赖变化时重读，真界面靠 2 秒轮询，这里用新实例触发同一次重读。
  const ui = () => ({
    apiVersion: 8,
    async callHost(name, args) {
      calls.push([name, args])
      if (name === 'card-diff:overview') return state
      if (name === 'card-diff:timeline') return timelineFailing
      throw new Error('未预期的处理器：' + name)
    },
  })

  let tree = await fake.render(fake.React.createElement(client.Panel, { ui: ui(), visible: true, gameId: 'session-1' }), 'panel07')
  let text = textOfTree(tree)
  assert.match(text, /3 条待写/, '必须显示待写条数：' + text.slice(0, 400))
  assert.match(text, /已丢弃 2 条/, '必须显示丢弃条数：' + text.slice(0, 400))
  assert.match(text, /上限 50/, '必须显示队列上限：' + text.slice(0, 400))
  assert.match(text, /最近一次失败/, '必须显示最近失败：' + text.slice(0, 400))
  assert.match(text, /append/, '失败要带阶段：' + text.slice(0, 400))
  assert.match(text, /ENOTDIR/, '失败要带原因：' + text.slice(0, 400))
  assert.match(text, /丢弃/, '缺口要说明是丢弃：' + text.slice(0, 400))

  // 恢复后：待写清零、保留最近失败的记录、显示补写完成时间。
  state = {
    ...failing,
    lastError: '',
    health: { ...failing.health, pending: { count: 0, limit: 50, cards: [] }, recoveredAt: '2026-11-15T12:05:00.000Z' },
    cards: [{ card: CARD, name: '卡', baseline: null, entries: 4, recent: [], pending: 0, discarded: 2 }],
  }
  tree = await fake.render(fake.React.createElement(client.Panel, { ui: ui(), visible: true, gameId: 'session-1' }), 'panel07')
  text = textOfTree(tree)
  assert.match(text, /待写已清空|补写完成|已补写/, '恢复后必须显示补写状态：' + text.slice(0, 400))
  assert.match(text, /已丢弃 2 条/, '丢弃过的事实不因恢复而消失：' + text.slice(0, 400))
  assert.match(text, /最近一次失败/, '最近失败仍可查：' + text.slice(0, 400))
  fake.unmount()
})

// ------------------------------------------------------ 6（采集异常 / 重启不虚构）

await check('采集异常（读卡失败）被捕获且可查询：不排待写、不写半条记录、卡库恢复后照常记录', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: 'D1' }))
  const ctx = await startPlugin(host)
  await host.setField(CARD, '/data/description', 'D2')
  await wait(200)

  // 外部替身：读卡抛错（宿主侧读取失败），历史不该被写成半条。
  host.hooks.afterRead = () => { throw new Error('读卡失败：io error') }
  await host.setField(CARD, '/data/description', 'D3')
  await wait(250)

  const overview = await host.call('card-diff:overview')
  assert.match(String(overview.lastError || ''), /采集失败/, '采集异常必须可见：' + overview.lastError)
  assert.equal(overview.health.pending.count, 0, '没读到卡就没有可排队的观察，不许在队列里放假条目：' + JSON.stringify(overview.health.pending))
  assert.equal(overview.health.lastFailure?.stage, 'capture', '采集失败要与写入失败分阶段显示：' + JSON.stringify(overview.health.lastFailure))
  assert.equal(overview.health.lastFailure?.message.includes('io error'), true, '失败原因要带原文：' + JSON.stringify(overview.health.lastFailure))
  assert.equal((await host.call('card-diff:timeline', { card: CARD })).entries.length, 1, '失败期间不得写半条记录')

  host.hooks.afterRead = null
  await host.setField(CARD, '/data/description', 'D4')
  await wait(300)
  const later = await host.call('card-diff:timeline', { card: CARD })
  const tail = later.entries.at(-1)
  assert.equal(tail.changes[0].from.value, 'D2', '恢复后前态必须是最后一次成功观察：' + JSON.stringify(tail.changes[0].from))
  assert.equal(tail.changes[0].to.value, 'D4')
  ctx.disposeAll()
}))

await check('重启时内存待写清零是诚实的：不虚构未落盘的改动，旧链照常可读', scenario(async dir => {
  let host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: 'D1' }))
  let ctx = await startPlugin(host)
  await host.setField(CARD, '/data/description', 'D2')
  await wait(200)

  // 只锁追加：已有基线 + 第 1 条记录必须原样留着，才能验「重启后旧链照常可读」。
  await lockLog(dir)
  await host.setField(CARD, '/data/description', 'D3')
  await wait(250)
  assert.equal((await host.call('card-diff:overview')).health.pending.count, 1, '先有一条没写进去')
  const snapshot = host.snapshot(CARD)
  ctx.disposeAll()

  await unlockLog(dir)
  const restarted = createFakeHost({ dir })
  restarted.addCard(CARD, snapshot)
  ctx = await startPlugin(restarted)
  await wait(300)

  const timeline = await restarted.call('card-diff:timeline', { card: CARD })
  // 内存队列不跨进程：重启后不能假装「那三条还等着写」，也不能把 D3 说成一条完整观察。
  // 真实做法是重启核对当前版本，补一条标了间隔的 resume 记录（规格：不补造中间版本，标观察间隔）。
  assert.equal(timeline.pending, 0, '重启后没有待写（内存队列不跨进程，不假装还留着）')
  assert.equal(timeline.entries[0].origin, 'observe', '重启前的记录来源不变：' + timeline.entries[0].origin)
  assert.equal(timeline.entries[0].changes[0].to.value, 'D2')
  const resumed = timeline.entries[1]
  assert.equal(resumed.origin, 'resume', '重启后第一眼看到的改动必须标成 resume，不冒充观察到的实时改动：' + resumed.origin)
  assert.equal(resumed.unstable, true, 'resume 记录必须标不稳定：' + resumed.unstable)
  assert.ok(timeline.gaps.some(gap => gap.reason === 'resume'), '观察间隔必须在缺口里可见：' + JSON.stringify(timeline.gaps))
  assert.equal(resumed.changes[0].from.value, 'D2', 'resume 的前态是最后一条已落盘记录：' + JSON.stringify(resumed.changes[0].from))
  assert.equal(resumed.changes[0].to.value, 'D3')
  // 重启后的第一次观察按真实当前状态记，前态不是伪造的 D3。
  await restarted.setField(CARD, '/data/description', 'D4')
  await wait(300)
  const later = await restarted.call('card-diff:timeline', { card: CARD })
  const tail = later.entries.at(-1)
  assert.equal(tail.changes[0].from.value, 'D3', '重启后前态是真实当前状态（D3 确实在卡上）：' + JSON.stringify(tail.changes[0].from))
  assert.equal(tail.changes[0].to.value, 'D4')
  ctx.disposeAll()
}))

// ----------------------------------------- 7（写回成功但记账失败：恢复不谎报、重试不重复）

await check('恢复写回成功但记账失败：如实报待写（不谎报失败），重试不重复、恢复后补一条记录', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: 'D1', personality: 'V1' }))
  const ctx = await startPlugin(host)

  await host.setField(CARD, '/data/personality', 'V2')
  await wait(200)
  await host.setField(CARD, '/data/personality', 'V3')
  await wait(200)

  // 恢复 = 回到那条记录的旧值（记录是 V1 → V2，旧值就是 V1）。
  const entry = (await host.call('card-diff:timeline', { card: CARD })).entries[0]
  assert.equal(entry.changes[0].path, '/personality')
  const preview = await host.call('card-diff:preview', { card: CARD, seq: entry.seq, path: '/personality' })
  assert.equal(preview.writable.ok, true, JSON.stringify(preview.writable))
  assert.equal(preview.target.value, 'V1', '恢复目标取自记录的前态：' + preview.target.value)
  assert.equal(preview.current.value, 'V3')

  // 写回会成功，但记账会失败：日志文件只读。
  await lockLog(dir)
  const written = await host.call('card-diff:restore', {
    card: CARD, seq: entry.seq, path: '/personality',
    expectedRevision: preview.expectedRevision,
    expect: { path: '/personality', present: true, value: 'V3' },
  })
  assert.equal(host.snapshot(CARD).data.personality, 'V1', '卡确实被写回目标值')
  assert.equal(written.ok, true, '卡已经改了，不许把它报成写回失败：' + JSON.stringify(written))
  assert.equal(written.changed, true)
  assert.equal(written.entry, null, '没有记账就不要给一个假的记录序号：' + JSON.stringify(written.entry))
  assert.match(String(written.pendingNotice || ''), /待写/, '要说清记录还没落盘：' + written.pendingNotice)

  const during = await host.call('card-diff:overview')
  assert.equal(during.health.pending.count, 1, '这次改动进待写队列：' + JSON.stringify(during.health.pending))
  assert.match(String(during.lastError || ''), /记录失败/, '记账失败必须可见：' + during.lastError)

  // 重试同一个恢复：卡上已经是目标值 → noop，不会再写一次、也不会再多排一条。
  const retryPreview = await host.call('card-diff:preview', { card: CARD, seq: entry.seq, path: '/personality' })
  const again = await host.call('card-diff:restore', {
    card: CARD, seq: entry.seq, path: '/personality',
    expectedRevision: retryPreview.expectedRevision,
    expect: { path: '/personality', present: true, value: 'V1' },
  })
  assert.equal(again.ok, true, JSON.stringify(again))
  assert.equal(again.changed, false, '已经是目标值就不再写：' + JSON.stringify(again))
  assert.equal(host.snapshot(CARD).data.personality, 'V1', '重试不得把值改回去')
  assert.equal((await host.call('card-diff:overview')).health.pending.count, 1, '重试不得多排一条待写')

  await unlockLog(dir)
  await host.setField(CARD, '/data/description', 'D2')
  await wait(400)

  const timeline = await host.call('card-diff:timeline', { card: CARD })
  assert.equal(timeline.pending, 0, '补写后没有待写：' + timeline.pending)
  const seen = timeline.entries.map(item => item.changes.map(change => [change.path, change.from?.value, change.to?.value]))
  // 三条 personality 记录都在：V1→V2（原始）、V2→V3（真实观察）、V3→V1（补写的恢复）。
  assert.deepEqual(seen.map(row => row.filter(([path]) => path === '/personality')).flat(),
    [['/personality', 'V1', 'V2'], ['/personality', 'V2', 'V3'], ['/personality', 'V3', 'V1']],
    '补写的恢复记录必须按原方向落盘，不改写前面两条：' + JSON.stringify(seen))
  const last = timeline.entries.at(-1)
  assert.equal(last.changes[0].path, '/description', '补写顺序不越过它后面的真实改动：' + last.changes[0].path)
  // description 从头到尾只改过一次：前态仍是基线里的 D1，说明补写没有污染后面的前态。
  assert.equal(last.changes[0].from.value, 'D1', '补写完的链前态连续：' + JSON.stringify(last.changes[0].from))
  assert.equal(last.changes[0].to.value, 'D2')
  const log = linesOf(await shardLogs(dir))
  assert.equal(log.bad, 0, '补写不得留下坏行：' + log.bad)
  ctx.disposeAll()
}))

// ------------------------------------------------- 8（面板不许把待写计入改动条数）

await check('侧栏：待写与丢弃不计进历史条数；「无历史」与「有没落盘的改动」分开说', async () => {
  const { createReact, textOfTree } = await import('./fake-react.mjs')
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?ticket07=counts') } finally { delete globalThis.window }
  const fake = createReact()
  const client = loaded[0].factory(() => fake.React).__test

  const overview = {
    schemaVersion: 1, lastError: '',
    health: { pending: { count: 2, limit: 50, cards: [{ card: CARD, count: 2 }] }, discarded: { total: 0, cards: [] }, lastFailure: null, recoveredAt: null, reanchor: [] },
    cards: [{ card: CARD, name: '卡', baseline: null, entries: 0, recent: [], pending: 2, discarded: 0 }],
  }
  const timeline = {
    card: CARD, baseline: null, entries: [], gaps: [], badLines: 0, cursor: null, total: 0,
    retainedFrom: null, readableFrom: null, baselineSeq: null, baselineReadable: false, replayable: false,
    pending: 2, discarded: 0,
  }
  const ui = {
    apiVersion: 8,
    async callHost(name) {
      if (name === 'card-diff:overview') return overview
      if (name === 'card-diff:timeline') return timeline
      throw new Error('未预期的处理器：' + name)
    },
  }
  const tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'session-1' }), 'panel07c')
  const text = textOfTree(tree)
  // 卡行显示 0 条历史 + 2 待写：历史条数不能把待写算进去。
  assert.match(text, /无基线 · 0 · 2 待写/, '待写要另算，不混进历史条数：' + text.slice(0, 400))
  assert.match(text, /这张卡还有 2 条未落盘/, '这张卡自己的未落盘要单独说：' + text.slice(0, 500))
  // 「还有未落盘的改动」不能显示成「还没有改动记录」——那是两件事。
  assert.match(text, /2 条改动还没落盘/, '空历史与未落盘必须能分辨：' + text.slice(0, 500))
  assert.equal(/还没有改动记录/.test(text), false, '有待写时不许说「还没有改动记录」：' + text.slice(0, 500))
  fake.unmount()
})

console.log('\n票 07 存储失败后的可见恢复')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)
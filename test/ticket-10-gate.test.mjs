// 票 10 修复（格式闸门）：设置读取失败之后的恢复路径必须走同一条格式接纳/迁移路径。
// 唯一宿主接缝：真实 apply + 假 ctx.tavern + 注册的 handle 处理器。
//
// 反例（本轮要修的三条同源缺陷）：
//   1) 镜像推断为开时被当成「已保存」，直接放行采集，随后整份替换把坏索引/未来索引覆盖；
//   2) 启动读失败后，面板刷新（retrySettings）与写前重读（resolveUnknownSettings）只看 settings，
//      跳过 schemaVersion 闸门 → 未来格式 v99 被改写成 v2；旧版 v1 不备份就直接升版；
//   3) 冻结结论只落在 store 里，采集侧照旧按推断开始记录。
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createFakeHost } from './fake-tavern.mjs'
import { apply as pluginApply } from '../lib/index.mjs'
import { SCHEMA_VERSION, shardOf } from '../lib/store.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CARD = '/cards/a.json'
const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })
const baseCard = () => wrap({ name: '卡', description: '旧说明' })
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
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-10g-'))
    try { await body(dir) } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

const bytesOf = async host => {
  try { return await readFile(host.indexPath(), 'utf8') } catch { return null }
}
const indexOnDisk = async host => {
  try { return JSON.parse(await readFile(host.indexPath(), 'utf8')) } catch { return null }
}
const backupNames = async dir => {
  try { return (await readdir(path.join(dir, 'backups'))).sort() } catch { return [] }
}
const FUTURE = JSON.stringify({ schemaVersion: 99, marker: 'future-v99', settings: { recording: true }, cards: {} })
const LEGACY = JSON.stringify({
  schemaVersion: 1,
  updatedAt: '2026-11-15T09:30:00.000Z',
  lastError: '',
  settings: { recording: true },
  cards: { [CARD]: { name: '旧卡', lastSeq: 0, entries: [] } },
})

/** 一次成功写入把自有镜像留在 settings.json 里：镜像值是上一次确认落盘的开关。 */
async function withMirror(dir, recording) {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)
  await host.setField(CARD, '/data/description', '先写一次')
  await wait(120)
  const saved = await host.call('card-diff:settings', { recording })
  assert.equal(saved.persisted, true, '前置条件：要把开关真的存进磁盘：' + JSON.stringify(saved))
  ctx.disposeAll()
  return { mirror: JSON.parse(await readFile(path.join(dir, 'settings.json'), 'utf8')), snapshot: host.snapshot(CARD) }
}

// ------------------------------------------- 1 镜像推断为开 + 持续读错：推断不是「已保存」

await check('镜像推断为开 + 持续读错：persisted=false、source=mirror、不订阅采集、索引一个字节不动', scenario(async dir => {
  const { mirror, snapshot } = await withMirror(dir, true)
  assert.equal(mirror.recording, true, '前置条件：镜像里写着开启')
  await writeFile(createFakeHost({ dir }).indexPath(), '{ 坏 JSON', 'utf8')
  const savedBytes = await bytesOf({ indexPath: () => path.join(dir, 'plugin-data.json') })

  const restarted = createFakeHost({ dir })
  restarted.addCard(CARD, snapshot)
  restarted.failIndexRead = true
  const ctx = await startPlugin(restarted)
  const overview = await restarted.call('card-diff:overview')

  assert.equal(overview.settings.recording, true, '推断值是开着，界面可以显示它')
  assert.equal(overview.settings.persisted, false, '镜像是推断，不是「已保存」：' + JSON.stringify(overview.settings))
  assert.equal(overview.settings.source, 'mirror', '来源必须说成推断：' + JSON.stringify(overview.settings))
  assert.match(String(overview.settings.error || ''), /镜像|推断/, '要说明这是推断：' + overview.settings.error)
  assert.equal(restarted.notifyCount(), 0, '未确认的开关不许自动开始采集')

  await restarted.setField(CARD, '/data/description', '推断期改动')
  await wait(150)
  assert.deepEqual(restarted.calls.filter(name => name === 'readCardRaw'), [], '未确认时不读卡正文')
  assert.equal(await bytesOf(restarted), savedBytes, '未确认时索引一个字节都不许写（否则整份替换会覆盖原文件）')
  assert.equal((await restarted.call('card-diff:timeline', { card: CARD })).entries.length, 1, '推断期不记新观察')
  ctx.disposeAll()
}))

// ------------------------------------ 2 镜像推断为关 + 持续读错：同样只是推断，不是已知

await check('镜像推断为关 + 持续读错：persisted=false、source=mirror、不采集、索引原样', scenario(async dir => {
  const { mirror, snapshot } = await withMirror(dir, false)
  assert.equal(mirror.recording, false, '前置条件：镜像里写着关闭')
  await writeFile(path.join(dir, 'plugin-data.json'), '{ 坏 JSON', 'utf8')

  const restarted = createFakeHost({ dir })
  restarted.addCard(CARD, snapshot)
  restarted.failIndexRead = true
  const ctx = await startPlugin(restarted)
  const overview = await restarted.call('card-diff:overview')

  assert.equal(overview.settings.recording, false, '推断为关闭就按关闭')
  assert.equal(overview.settings.persisted, false, '推断不是已知：' + JSON.stringify(overview.settings))
  assert.equal(overview.settings.source, 'mirror')
  assert.equal(restarted.notifyCount(), 0, '推断为关闭同样不订阅')
  assert.equal(await bytesOf(restarted), '{ 坏 JSON', '索引原样')
  ctx.disposeAll()
}))

// ---------------------- 3 启动两次读错后一次面板刷新读到 v99：冻结、不采集、不覆盖、不写卡

await check('启动两次读错后读到未来格式 v99：overview 即冻结——不采集、不读卡、不覆盖索引', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  host.failIndexRead = true
  const ctx = await startPlugin(host)
  assert.equal((await host.call('card-diff:overview')).readOnly, false, '起点：读不回来，还不知道是未来格式')

  await writeFile(host.indexPath(), FUTURE, 'utf8')
  host.failIndexRead = 0
  const overview = await host.call('card-diff:overview')

  assert.equal(overview.readOnly, true, '读到未来格式就必须冻结：' + JSON.stringify({ readOnly: overview.readOnly, lastError: overview.lastError }))
  assert.equal(overview.format?.schemaVersion, 99, '只给能解释的元信息：' + JSON.stringify(overview.format))
  assert.match(String(overview.lastError || ''), /格式版本/, '要说清为什么只读：' + overview.lastError)
  assert.equal(host.notifyCount(), 0, '未来格式下不许订阅采集')

  await host.setField(CARD, '/data/description', '不该被记录')
  await wait(150)
  assert.equal(await bytesOf(host), FUTURE, '未来格式的索引一个字节都不许覆盖')
  assert.deepEqual(host.calls.filter(name => name === 'readCardRaw' || name === 'updateCardRaw'), [], '不读卡、不写卡')
  let refused = ''
  try { await host.call('card-diff:timeline', { card: CARD }) } catch (error) { refused = String(error?.message || error) }
  assert.match(refused, /只读/, '正文读取必须被拒绝：' + refused)
  ctx.disposeAll()
}))

// ----------------------------------------- 4 冻结后点设置：零写，且如实说没保存

await check('未来冻结后设置按钮零写：明确设置不绕过格式冻结', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  host.failIndexRead = true
  const ctx = await startPlugin(host)
  await writeFile(host.indexPath(), FUTURE, 'utf8')
  host.failIndexRead = 0
  assert.equal((await host.call('card-diff:overview')).readOnly, true, '先要真的冻结')

  const saved = await host.call('card-diff:settings', { recording: false })
  assert.equal(saved.persisted, false, '冻结时设置不算保存：' + JSON.stringify(saved))
  assert.match(String(saved.error || ''), /只读|未来|格式/, '要说清冻结挡住了这次写入：' + saved.error)
  assert.equal(await bytesOf(host), FUTURE, '设置按钮不许写未来格式的索引')
  assert.equal(host.notifyCount(), 0, '设置也不许顺带订阅采集')
  ctx.disposeAll()
}))

// ------------------------------------- 5 启动两次读错后读到旧版 v1：先备份，再升版

await check('启动两次读错后读到旧版 v1：先写整份备份再升到当前版本', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  host.failIndexRead = true
  const ctx = await startPlugin(host)
  assert.equal((await host.call('card-diff:overview')).readOnly, false, '起点：读不回来')

  await writeFile(host.indexPath(), LEGACY, 'utf8')
  host.failIndexRead = 0
  const overview = await host.call('card-diff:overview')

  assert.equal(overview.readOnly, false, '旧版不是只读：' + overview.lastError)
  assert.equal(overview.migration?.status, 'done', '恢复读到旧版要真的迁移：' + JSON.stringify(overview.migration))
  assert.deepEqual(await backupNames(dir), ['index-v1.json'], '升级前必须留一份完整备份：' + JSON.stringify(await backupNames(dir)))
  const backup = JSON.parse(await readFile(path.join(dir, 'backups', 'index-v1.json'), 'utf8'))
  assert.deepEqual(backup, JSON.parse(LEGACY), '备份必须是升级前索引的完整内容')
  assert.equal((await indexOnDisk(host)).schemaVersion, SCHEMA_VERSION, '备份完成后才升版：' + (await indexOnDisk(host))?.schemaVersion)
  ctx.disposeAll()
}))

// ------------------------------ 6 写入口（设基线）见到 v99：先冻结，绝不写索引、不写分片

await check('基线写入口见到未来格式 v99：拒绝并把索引原样留住', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  host.failIndexRead = true
  const ctx = await startPlugin(host)
  await writeFile(host.indexPath(), FUTURE, 'utf8')
  host.failIndexRead = 0

  let refused = ''
  try { await host.call('card-diff:baseline', { card: CARD }) } catch (error) { refused = String(error?.message || error) }
  assert.match(refused, /只读|未来|格式/, '写入口必须先冻结再动手：' + refused)
  assert.equal(await bytesOf(host), FUTURE, '索引不许被覆盖')
  await wait(100)
  assert.deepEqual(await readdir(path.join(dir, 'history')).catch(() => []), [], '冻结时不许新建历史分片')
  assert.equal(host.notifyCount(), 0, '冻结时也不许订阅')
  ctx.disposeAll()
}))

// ------------------------------ 7 写入口（设基线）见到旧版 v1：备份完成后照常写

await check('基线写入口见到旧版 v1：备份成功后继续写，历史不丢', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  host.failIndexRead = true
  const ctx = await startPlugin(host)
  await writeFile(host.indexPath(), LEGACY, 'utf8')
  host.failIndexRead = 0

  const result = await host.call('card-diff:baseline', { card: CARD })
  assert.ok(result?.baseline, '旧版索引照常能设基线：' + JSON.stringify(result))
  assert.deepEqual(await backupNames(dir), ['index-v1.json'], '升版前必须先备份：' + JSON.stringify(await backupNames(dir)))
  const disk = await indexOnDisk(host)
  assert.equal(disk.schemaVersion, SCHEMA_VERSION, '备份完成后才升版')
  assert.equal(disk.migratedFrom?.from, 1, '迁移出处要留档：' + JSON.stringify(disk.migratedFrom))
  assert.ok(disk.cards?.[CARD], '索引里要有这张卡')
  assert.deepEqual(await readdir(path.join(dir, 'history')), [shardOf(CARD)], '基线正文落在分片里')
  ctx.disposeAll()
}))

// ------------------------------ 8 恢复写入口见到未来格式 v99：不写卡、不加记录

await check('恢复写入口见到未来格式 v99：预览与写回都停下，卡与索引一个字节不动', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  let ctx = await startPlugin(host)
  await host.setField(CARD, '/data/description', '改一')
  await wait(150)
  const seq = (await host.call('card-diff:timeline', { card: CARD })).entries[0].seq
  ctx.disposeAll()

  // 重启读两次都失败（历史从分片重放出来），然后磁盘上出现未来格式索引。
  const restarted = createFakeHost({ dir })
  restarted.addCard(CARD, host.snapshot(CARD))
  restarted.failIndexRead = true
  ctx = await startPlugin(restarted)
  await writeFile(restarted.indexPath(), FUTURE, 'utf8')
  restarted.failIndexRead = 0

  const preview = await restarted.call('card-diff:preview', { card: CARD, seq, path: '/description' })
  assert.equal(preview.writable.ok, false, '未来格式不许给可写结论：' + JSON.stringify(preview.writable))
  assert.equal(preview.writable.code, 'frozen', '要明确说是只读：' + JSON.stringify(preview.writable))

  const written = await restarted.call('card-diff:restore', {
    card: CARD, seq, path: '/description', expectedRevision: preview.expectedRevision,
    expect: { path: '/description', present: true, value: '改一' },
  })
  assert.equal(written.ok, false, '写回必须被拒绝：' + JSON.stringify(written))
  assert.equal(written.code, 'frozen')
  assert.deepEqual(restarted.calls.filter(name => name === 'updateCardRaw'), [], '卡一个字节都不许写')
  assert.equal(await bytesOf(restarted), FUTURE, '索引不许被覆盖')
  ctx.disposeAll()
}))

console.log('\n票 10 修复（格式闸门）：读失败后的恢复路径')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)

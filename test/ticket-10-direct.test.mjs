// 票 10 直接设置入口（残余格式闸门）：启动读失败后，用户不先看面板、直接点开关。
// 唯一宿主接缝：真实 apply + 假 ctx.tavern + 注册的 handle 处理器。
//
// 反例（本轮要修的残余缺陷）：
//   启动 readPluginData 连续两次抛错 → 状态未知；磁盘随后恢复成未来格式 v99 或旧版 v1；
//   用户直接 card-diff:settings（不先 overview）：
//     · setRecording 先置 settingsKnown = true，saveIndex 因此跳过 resolve/settle 的格式闸门；
//     · v99 被整份覆写成当前版本（原文件一个字节都没留下）；
//     · v1 没有备份就直接升版（迁移出处也丢了）。
//   断言只看外部：索引字节、备份内容、settings 回报、订阅数、卡读写调用。
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createFakeHost } from './fake-tavern.mjs'
import { apply as pluginApply } from '../lib/index.mjs'
import { SCHEMA_VERSION } from '../lib/store.mjs'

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
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-10d-'))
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
const BROKEN_VERSION = JSON.stringify({ schemaVersion: 'v2', marker: 'unexplainable', settings: { recording: true }, cards: {} })

/** 启动时两次读取都抛错，之后把磁盘换成 target，再让读取恢复：不先 overview。 */
async function blindStart(dir, target) {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  host.failIndexRead = true
  const ctx = await startPlugin(host)
  await mkdir(dir, { recursive: true })
  await writeFile(host.indexPath(), target, 'utf8')
  host.failIndexRead = 0
  return { host, ctx }
}

// --------------------------- 1 读失败 → 磁盘恢复为未来格式 v99：直接点开关也零写

await check('启动读失败后磁盘是 v99：直接点「关闭记录」（不先看面板）——索引一个字节不动、如实说只读', scenario(async dir => {
  const { host, ctx } = await blindStart(dir, FUTURE)
  const saved = await host.call('card-diff:settings', { recording: false })

  assert.equal(saved.recording, false, '内存里明确生效：' + JSON.stringify(saved))
  assert.equal(saved.persisted, false, '未来格式不许说保存成功：' + JSON.stringify(saved))
  assert.match(String(saved.error || ''), /只读|未来|格式/, '要说清是格式闸门挡住：' + saved.error)
  assert.equal(await bytesOf(host), FUTURE, 'v99 的索引一个字节都不许被覆写')
  assert.equal(host.notifyCount(), 0, '冻结时不许订阅采集')
  assert.equal(host.calls.includes('listCards'), false, '本用例不先看面板（overview）')
  assert.deepEqual(host.calls.filter(name => name === 'readCardRaw' || name === 'updateCardRaw'), [], '不读卡、不写卡')
  ctx.disposeAll()
}))

await check('启动读失败后磁盘是 v99：直接点「开启记录」——同样零写、不订阅', scenario(async dir => {
  const { host, ctx } = await blindStart(dir, FUTURE)
  const saved = await host.call('card-diff:settings', { recording: true })

  assert.equal(saved.recording, true, '内存里明确生效')
  assert.equal(saved.persisted, false, '未来格式不许说保存成功：' + JSON.stringify(saved))
  assert.match(String(saved.error || ''), /只读|未来|格式/, '要说清是格式闸门挡住：' + saved.error)
  assert.equal(await bytesOf(host), FUTURE, 'v99 原文件必须原样留着')
  assert.equal(host.notifyCount(), 0, '冻结时不许订阅采集')
  assert.equal(host.calls.includes('listCards'), false, '本用例不先看面板')
  ctx.disposeAll()
}))

// --------------------------- 2 读失败 → 磁盘恢复为旧版 v1：先整份备份，再升版

await check('启动读失败后磁盘是旧版 v1：直接点开关——先落整份备份再升版，备份内容逐字精确', scenario(async dir => {
  const { host, ctx } = await blindStart(dir, LEGACY)
  const saved = await host.call('card-diff:settings', { recording: true })

  assert.equal(saved.persisted, true, '旧版不是只读，开关要真的存住：' + JSON.stringify(saved))
  assert.deepEqual(await backupNames(dir), ['index-v1.json'], '升版前必须留一份完整备份：' + JSON.stringify(await backupNames(dir)))
  const backup = JSON.parse(await readFile(path.join(dir, 'backups', 'index-v1.json'), 'utf8'))
  assert.deepEqual(backup, JSON.parse(LEGACY), '备份必须是升级前索引的完整内容，一字不差')
  const disk = await indexOnDisk(host)
  assert.equal(disk?.schemaVersion, SCHEMA_VERSION, '备份完成后才升版：' + JSON.stringify(disk?.schemaVersion))
  assert.equal(disk?.settings?.recording, true, '用户这次明确设置要写进索引')
  assert.equal(disk?.migratedFrom?.from, 1, '迁移出处要留档：' + JSON.stringify(disk?.migratedFrom))
  // 开启后 collector.resume 会按启动校验路径列一遍卡库（不是面板 overview）：这里只确认没有走 overview 处理器。
  assert.equal(host.calls.includes('listCards'), true, '开启后按启动校验路径恢复采集')
  ctx.disposeAll()
}))

await check('启动读失败后磁盘是旧版 v1：直接点「关闭记录」——同样先备份再升版，不丢迁移出处', scenario(async dir => {
  const { host, ctx } = await blindStart(dir, LEGACY)
  const saved = await host.call('card-diff:settings', { recording: false })

  assert.equal(saved.persisted, true, '旧版可写：' + JSON.stringify(saved))
  assert.deepEqual(await backupNames(dir), ['index-v1.json'], '升版前必须留一份完整备份')
  assert.deepEqual(JSON.parse(await readFile(path.join(dir, 'backups', 'index-v1.json'), 'utf8')), JSON.parse(LEGACY), '备份内容必须精确')
  const disk = await indexOnDisk(host)
  assert.equal(disk?.schemaVersion, SCHEMA_VERSION, '备份完成后才升版')
  assert.equal(disk?.settings?.recording, false, '关闭要写进索引')
  assert.equal(disk?.migratedFrom?.from, 1, '迁移出处要留档')
  ctx.disposeAll()
}))

// --------------------------- 3 读失败 → 磁盘版本号无法解释：同样零写

await check('启动读失败后磁盘版本号不可解释：直接点开关——零写、只说只读', scenario(async dir => {
  const { host, ctx } = await blindStart(dir, BROKEN_VERSION)
  const saved = await host.call('card-diff:settings', { recording: false })

  assert.equal(saved.persisted, false, '不可解释的格式不许说保存成功：' + JSON.stringify(saved))
  assert.match(String(saved.error || ''), /只读|格式|解释/, '要说清是格式闸门挡住：' + saved.error)
  assert.equal(await bytesOf(host), BROKEN_VERSION, '无法解释的索引一个字节都不许改')
  assert.equal(host.notifyCount(), 0, '不许订阅采集')
  ctx.disposeAll()
}))

// ------------------------------------------------ 4 读一直失败：明确设置仍是出路（不许被 guard 锁死）

await check('读一直失败时直接点开关：仍是明确设置、照常生效并可写，未知不被永久锁死', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  host.failIndexRead = true
  const ctx = await startPlugin(host)

  const saved = await host.call('card-diff:settings', { recording: true })
  assert.equal(saved.recording, true, '明确设置立即生效')
  assert.equal(saved.persisted, true, '写得进去就是存住了：' + JSON.stringify(saved))
  assert.equal(host.notifyCount(), 1, '明确开启后要采集')
  assert.equal((await indexOnDisk(host))?.settings?.recording, true, '要真的写进索引')
  ctx.disposeAll()
}))

// ------------------------------------------------ 5 读失败后恢复为当前版本：照常写，不误伤

await check('启动读失败后磁盘是当前版本：直接点开关照常写，不冻不炸', scenario(async dir => {
  const current = JSON.stringify({ schemaVersion: SCHEMA_VERSION, updatedAt: '2026-11-15T09:30:00.000Z', lastError: '', settings: { recording: true }, cards: {} })
  const { host, ctx } = await blindStart(dir, current)
  const saved = await host.call('card-diff:settings', { recording: false })

  assert.equal(saved.persisted, true, '当前版本没有任何闸门：' + JSON.stringify(saved))
  const disk = await indexOnDisk(host)
  assert.equal(disk?.schemaVersion, SCHEMA_VERSION)
  assert.equal(disk?.settings?.recording, false)
  assert.deepEqual(await backupNames(dir), [], '当前版本不该产生迁移备份')
  ctx.disposeAll()
}))

console.log('\n票 10 直接设置入口（残余格式闸门）：读失败后的第一动作就是点开关')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)

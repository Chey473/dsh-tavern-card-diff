// 票 09 非阻断缺陷修复：迁移出处（索引里的 migratedFrom）必须跨重启、跨后续写入保留。
// 缺陷现场：migratedFrom 只来自本次启动的 migration 状态；重启后 migration 为 null，
// 一次 saveIndex 就把磁盘上的 migratedFrom 整份抹掉，回滚证据只剩一个没人记的备份文件名。
// 接缝与票 09 相同：真实 apply + 假 ctx.tavern + 注册的 handle 处理器；失败以非零退出码结束。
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
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} }

const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })
const clone = value => JSON.parse(JSON.stringify(value))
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
      const dispose = fn()
      disposers.push(typeof dispose === 'function' ? dispose : () => {})
      return () => {}
    },
    disposeAll() { for (const fn of disposers.splice(0)) fn() },
  }
}

async function startPlugin(host) {
  const ctx = createCtx(host)
  await pluginApply(ctx, { dataDir: host.dir, notifyWindowMs: 20, checkpointEvery: 999 })
  return ctx
}

function scenario(body) {
  return async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-09p-'))
    try { await body(dir) } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

// ------------------------------------------------------- v1 fixture（本仓库真写过的形状）

const LEGACY_BODY = wrap({ name: '旧卡', description: 'D1' }).data

function legacyIndex() {
  return {
    schemaVersion: 1,
    updatedAt: '2026-11-15T09:30:00.000Z',
    lastError: '',
    cards: {
      [CARD]: {
        name: '旧卡',
        lastSeq: 1,
        badLines: 0,
        baseline: { revision: 0, origin: 'first-capture', at: '2026-11-15T09:00:00.000Z', seq: 0 },
        entries: [{ seq: 1, at: '2026-11-15T09:10:00.000Z', notifications: 1, changes: 1, unstable: false, degraded: false }],
      },
    },
  }
}

function legacyShard() {
  const lines = [
    { type: 'baseline', card: CARD, seq: 0, at: '2026-11-15T09:00:00.000Z', revision: 0, origin: 'first-capture', body: clone(LEGACY_BODY) },
    {
      type: 'entry', card: CARD, seq: 1, at: '2026-11-15T09:10:00.000Z', revision: 1, notifications: 1,
      unstable: false, origin: 'observe',
      changes: [{ path: '/description', kind: 'changed', group: 'core', from: { present: true, value: 'D1' }, to: { present: true, value: 'D2' } }],
    },
  ]
  return lines.map(line => JSON.stringify(line)).join('\n') + '\n'
}

async function writeLegacy(dir) {
  const folder = path.join(dir, 'history', shardOf(CARD))
  await mkdir(folder, { recursive: true })
  await writeFile(path.join(folder, 'log.jsonl'), legacyShard(), 'utf8')
  await writeFile(path.join(dir, 'plugin-data.json'), JSON.stringify(legacyIndex()), 'utf8')
}

const indexFile = dir => path.join(dir, 'plugin-data.json')
const backupFile = dir => path.join(dir, 'backups', 'index-v1.json')
const indexOnDisk = async dir => JSON.parse(await readFile(indexFile(dir), 'utf8'))
const settledCard = () => wrap({ name: '旧卡', description: 'D2' })
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

// ------------------------------------------- 1 迁移当次：出处写进索引

await check('v1 迁移：索引带 migratedFrom，且指向真实备份', scenario(async dir => {
  await writeLegacy(dir)
  const legacyBytes = await readFile(indexFile(dir), 'utf8')
  const host = createFakeHost({ dir })
  host.addCard(CARD, settledCard())
  const ctx = await startPlugin(host)

  const index = await indexOnDisk(dir)
  assert.equal(index.schemaVersion, SCHEMA_VERSION, '迁移后必须是当前版本')
  assert.deepEqual(index.migratedFrom?.from, 1, '迁移出处要写进索引：' + JSON.stringify(index.migratedFrom))
  assert.equal(index.migratedFrom?.backup, 'backups/index-v1.json', '出处要指向备份文件')
  assert.equal(await readFile(backupFile(dir), 'utf8'), legacyBytes, '备份是迁移前索引的原始字节')
  ctx.disposeAll()
}))

// ---------------------- 2 重启后一次写入触发 saveIndex：出处仍在，备份字节不变

await check('重启后改卡触发 saveIndex：migratedFrom 不被抹掉，备份字节一字不动', scenario(async dir => {
  await writeLegacy(dir)
  const legacyBytes = await readFile(indexFile(dir), 'utf8')

  const first = createFakeHost({ dir })
  first.addCard(CARD, settledCard())
  const ctx1 = await startPlugin(first)
  const migrated = (await indexOnDisk(dir)).migratedFrom
  ctx1.disposeAll()

  // 重启：磁盘已是当前版本，本次启动没有迁移动作。
  const second = createFakeHost({ dir })
  second.addCard(CARD, settledCard())
  const ctx2 = await startPlugin(second)
  const overview = await second.call('card-diff:overview')
  assert.equal(overview.migration, null, '已迁移的索引不再挂本次迁移状态')
  assert.deepEqual((await indexOnDisk(dir)).migratedFrom, migrated, '只是重启也不许改写出处')

  // 改卡 → 采集 → append → saveIndex。
  await second.setField(CARD, '/data/description', 'D3')
  await wait(120)
  const afterCard = await indexOnDisk(dir)
  assert.equal(afterCard.schemaVersion, SCHEMA_VERSION)
  assert.deepEqual(afterCard.migratedFrom, migrated, '重启后改卡写入不许抹掉迁移出处：' + JSON.stringify(afterCard.migratedFrom))
  assert.equal(await readFile(backupFile(dir), 'utf8'), legacyBytes, '原备份字节不许被改写')
  ctx2.disposeAll()
}))

await check('重启后改设置触发 saveIndex：migratedFrom 同样保留', scenario(async dir => {
  await writeLegacy(dir)
  const legacyBytes = await readFile(indexFile(dir), 'utf8')

  const first = createFakeHost({ dir })
  first.addCard(CARD, settledCard())
  const ctx1 = await startPlugin(first)
  const migrated = (await indexOnDisk(dir)).migratedFrom
  ctx1.disposeAll()

  const second = createFakeHost({ dir })
  second.addCard(CARD, settledCard())
  const ctx2 = await startPlugin(second)
  const saved = await second.call('card-diff:settings', { recording: false })
  assert.equal(saved.persisted, true, '设置要真的写进索引：' + JSON.stringify(saved))

  const afterSettings = await indexOnDisk(dir)
  assert.equal(afterSettings.settings?.recording, false, '开关写进索引')
  assert.deepEqual(afterSettings.migratedFrom, migrated, '设置写入不许抹掉迁移出处：' + JSON.stringify(afterSettings.migratedFrom))
  assert.equal(await readFile(backupFile(dir), 'utf8'), legacyBytes, '原备份字节不许被改写')
  ctx2.disposeAll()
}))

// ----------------------------------- 3 未来格式：出处照样不写（一个字节都不动）

await check('未来格式索引：既有字段（含 migratedFrom）原样留着，零写', scenario(async dir => {
  await writeLegacy(dir)
  const future = JSON.stringify({ schemaVersion: 99, updatedAt: '2026-11-16T00:00:00.000Z', lastError: '', cards: {} })
  await writeFile(indexFile(dir), future, 'utf8')

  const host = createFakeHost({ dir })
  host.addCard(CARD, settledCard())
  const ctx = await startPlugin(host)
  assert.equal((await host.call('card-diff:overview')).readOnly, true, '未来格式必须只读')

  await host.call('card-diff:settings', { recording: false })
  await host.setField(CARD, '/data/description', '不该被记录')
  await wait(80)
  assert.equal(await readFile(indexFile(dir), 'utf8'), future, '未来格式索引一个字节都不许动')
  ctx.disposeAll()
}))

// ---------------------------------- 4 没有迁移过的索引：不凭空造出处

await check('从未迁移的当前版本索引：不凭空写 migratedFrom', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '新卡', description: 'D1' }))
  const ctx = await startPlugin(host)
  await host.setField(CARD, '/data/description', 'D2')
  await wait(120)
  const index = await indexOnDisk(dir)
  assert.equal(index.schemaVersion, SCHEMA_VERSION)
  assert.equal(index.migratedFrom, undefined, '没迁移过就不许有出处：' + JSON.stringify(index.migratedFrom))
  assert.deepEqual(await readdir(path.join(dir, 'backups')).catch(() => []), [], '没迁移就不该有备份')
  ctx.disposeAll()
}))

console.log('\n票 09 修复：迁移出处跨重启保留')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)

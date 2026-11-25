import assert from 'node:assert/strict'
import fs, { mkdtemp, rm } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { createStore, shardOf } from '../lib/store.mjs'

const dir = await mkdtemp(path.join(fileURLToPath(new URL('..', import.meta.url)), '.card-diff-orphan-'))
let index = null
let fail = false
let beforeIndexSave = null
const host = {
  readIndex: async () => structuredClone(index),
  saveIndex: async next => {
    if (fail) throw new Error('index fault')
    index = structuredClone(next)
    await beforeIndexSave?.()
  },
}
const shot = (description, revision) => ({ body: { description }, revision, name: '目标卡' })
const library = [{ id: 'target' }]
try {
  let store = createStore({ dir, host })
  await store.load()
  await store.setBaseline('source', shot('原版', 1), 'first-capture')
  store.queue('source', shot('源改动', 2))
  await store.drain('source')
  await store.setBaseline('target', shot('工作版', 3), 'first-capture')
  await store.syncLibrary(library)
  const previousIndex = structuredClone(index)
  let checks = 0
  await assert.rejects(store.moveOrphan('target', 'source', async () => library, shot('工作版', 3), async () => {
    if (++checks === 2) {
      fail = true
      throw new Error('final check fault')
    }
  }), /final check fault/)
  assert.deepEqual(index, previousIndex, '最终复核拒绝时索引不能提前发布目标')
  fail = false
  store = createStore({ dir, host })
  await store.load()
  assert.equal(store.timeline('source').total, 1)
  assert.equal(store.timeline('target').total, 0)
  // 索引首次写失败后，任何日志回写也失败；重启仍应读到原链。
  const writeFile = fs.writeFile
  let noSpace = false
  fs.writeFile = async (...args) => {
    if (noSpace) throw Object.assign(new Error('rollback ENOSPC'), { code: 'ENOSPC' })
    return writeFile(...args)
  }
  syncBuiltinESMExports()
  beforeIndexSave = async () => {
    noSpace = true
    throw Object.assign(new Error('index EIO'), { code: 'EIO' })
  }
  let failure
  try { await store.resetHistory('source', shot('不能覆盖原链', 3)) } catch (error) { failure = error }
  finally {
    fs.writeFile = writeFile
    syncBuiltinESMExports()
    beforeIndexSave = null
  }
  store = createStore({ dir, host })
  await store.load()
  assert.equal(store.bodyAt('source', 1).body?.description, '源改动')
  assert.match(failure?.message || '', /index EIO/)
  // 停放失败且后续写入不可用：原分片和持久索引都不应改变。
  const targetLog = path.join(dir, 'history', shardOf('target'), 'log.jsonl')
  const originalTarget = await fs.readFile(targetLog, 'utf8')
  const log = path.join(dir, 'history', shardOf('source'), 'log.jsonl')
  const marker = path.join(dir, 'history', 'move.json')
  const fsRename = fs.rename, fsRead = fs.readFile, fsUnlink = fs.unlink
  const fault = message => Object.assign(new Error(message), { code: 'EPERM' })
  let verifyCalls = 0
  await assert.rejects(store.moveOrphan('target', 'source', async () => library, shot('工作版', 3), async () => {
    if (++verifyCalls !== 2) return
    await store.setRecording(false)
    throw new Error('reject after settings save')
  }), /reject after settings save/)
  assert.equal(index.cards.target.inheritedFrom, undefined)
  assert.equal(index.settings.recording, false)
  await store.setRecording(true)

  fs.writeFile = async (file, data, ...args) => {
    if (file === marker || file.startsWith(marker + '.')) {
      await writeFile(file, String(data).slice(0, 9), ...args)
      throw fault('short marker write')
    }
    return writeFile(file, data, ...args)
  }
  syncBuiltinESMExports()
  try { await assert.rejects(store.moveOrphan('target', 'source', async () => library, shot('工作版', 3)), /short marker write/) }
  finally { fs.writeFile = writeFile; syncBuiltinESMExports() }
  await assert.rejects(fs.readFile(marker), { code: 'ENOENT' })
  store = createStore({ dir, host })
  await store.load()
  assert.equal(store.frozen, false)
  assert.equal(store.timeline('source').total, 1)
  assert.equal(await fs.readFile(targetLog, 'utf8'), originalTarget)
  const priorIndex = structuredClone(index)
  fs.rename = async (from, to) => {
    if (from === log) {
      fail = true
      throw fault('park fault')
    }
    return fsRename(from, to)
  }
  syncBuiltinESMExports()
  try { await assert.rejects(store.moveOrphan('target', 'source', async () => library, shot('工作版', 3)), /park fault/) }
  finally { fs.rename = fsRename; syncBuiltinESMExports(); fail = false }
  assert.deepEqual(index, priorIndex)
  store = createStore({ dir, host })
  await store.load()
  assert.equal(store.bodyAt('source', 1).body.description, '源改动')
  assert.equal(await fs.readFile(targetLog, 'utf8'), originalTarget)
  assert.equal(store.timeline('target').total, 0)
  assert.equal(store.timeline('target').inheritedFrom, null)
  // 发布目标和即时恢复都失败；启动重放前须把源文件原样移回。
  fs.rename = async (from, to) => {
    if (to === targetLog) throw fault('publish fault')
    if (to === log && from.startsWith(log + '.parked-')) throw fault('restore fault')
    return fsRename(from, to)
  }
  syncBuiltinESMExports()
  try { await assert.rejects(store.moveOrphan('target', 'source', async () => library, shot('工作版', 3)), /publish fault/) }
  finally { fs.rename = fsRename; syncBuiltinESMExports() }
  assert.equal(store.frozen, true)
  await assert.rejects(store.setBaseline('third', shot('不能写入', 0), 'first-capture'), /需要重启恢复/)
  const markerText = await fs.readFile(marker, 'utf8')
  const parked = log + '.parked-' + JSON.parse(markerText).id
  fs.readFile = async (file, ...args) => {
    if (file === parked) throw fault('read recovery fault')
    return fsRead(file, ...args)
  }
  syncBuiltinESMExports()
  try {
    store = createStore({ dir, host })
    await store.load()
    assert.equal(store.frozen, true)
    assert.match(store.lastError, /read recovery fault/)
    assert.equal(await fs.readFile(marker, 'utf8'), markerText)
  } finally { fs.readFile = fsRead; syncBuiltinESMExports() }
  await fs.writeFile(targetLog, '损坏的目标原日志')
  store = createStore({ dir, host })
  await store.load()
  assert.equal(store.frozen, true)
  assert.match(store.lastError, /恢复材料不一致/)
  assert.equal(await fs.readFile(marker, 'utf8'), markerText)
  assert.equal(await fs.readFile(targetLog, 'utf8'), '损坏的目标原日志')
  await fs.writeFile(targetLog, originalTarget)
  store = createStore({ dir, host })
  await store.load()
  assert.equal(store.frozen, false)
  assert.equal(store.bodyAt('source', 1).body.description, '源改动')
  assert.equal(await fs.readFile(targetLog, 'utf8'), originalTarget)
  assert.equal(store.timeline('target').total, 0)
  assert.equal(store.timeline('target').inheritedFrom, null)

  // 发布已提交，但索引故障：保留标记和停放源，重启补写索引而不是回滚已发布目标。
  const beforePublish = structuredClone(index)
  fail = true
  try { assert.equal((await store.moveOrphan('target', 'source', async () => library, shot('工作版', 3))).ok, true) }
  finally { fail = false }
  assert.equal(store.frozen, true)
  assert.deepEqual(index, beforePublish)
  const committedMarker = JSON.parse(await fs.readFile(marker, 'utf8'))
  assert.ok(await fs.readFile(log + '.parked-' + committedMarker.id, 'utf8'))

  // 重启首次读索引失败、重读时只拿到迁移前的旧索引。
  const readIndex = host.readIndex
  let reads = 0
  host.readIndex = async () => {
    if (++reads <= 2) throw fault('transient index read fault')
    return readIndex()
  }
  // 重启陆续遇到停放文件与标记清理故障，不能丢恢复信息或复活源。
  fs.unlink = async file => {
    if (file.startsWith(log + '.parked-')) throw fault('parked cleanup fault')
    return fsUnlink(file)
  }
  syncBuiltinESMExports()
  try {
    store = createStore({ dir, host })
    await store.load()
    assert.equal(store.frozen, true)
    assert.match(store.lastError, /parked cleanup fault/)
    assert.equal(index.cards.source, undefined, '旧索引重读不得复活迁移源')
    assert.equal(index.cards.target.inheritedFrom.kind, 'move')
    assert.ok(await fs.readFile(marker, 'utf8'))
  } finally { host.readIndex = readIndex; fs.unlink = fsUnlink; syncBuiltinESMExports() }
  let cleanupFault = false
  fs.unlink = async file => {
    if (file === marker) {
      cleanupFault = true
      throw fault('cleanup fault')
    }
    return fsUnlink(file)
  }
  syncBuiltinESMExports()
  try {
    store = createStore({ dir, host })
    await store.load()
    assert.equal(store.frozen, true)
    assert.ok(await fs.readFile(marker, 'utf8'), '清理失败不能先删除迁移标记')
  } finally { fs.unlink = fsUnlink; syncBuiltinESMExports() }
  assert.equal(cleanupFault, true)
  assert.equal(index.cards.source, undefined)
  assert.equal(index.cards.target.inheritedFrom.kind, 'move')
  store = createStore({ dir, host })
  await store.load()
  assert.equal(store.known('source'), false)
  assert.deepEqual(store.state('target'), { body: { description: '工作版' }, revision: 3 })
  assert.equal(store.bodyAt('target', 1).body.description, '源改动')
  store.queue('target', shot('待写旧版', 4))
  await assert.rejects(() => store.deleteOrphan('target', async () => library), /孤立历史/)
  const reset = await store.resetHistory('target', shot('清除时工作版', 5))
  assert.equal(reset.baseline.seq, 0)
  assert.equal(store.pendingOf('target'), 0)
  store = createStore({ dir, host })
  await store.load()
  assert.equal(store.timeline('target').total, 0)
  assert.equal(store.state('target').body.description, '清除时工作版')
  assert.equal(store.summary().cards[0].inheritedFrom, null)
  await assert.rejects(() => store.deleteOrphan('target', async () => null), /卡库/)
  await store.deleteOrphan('target', async () => [])
  store = createStore({ dir, host })
  await store.load()
  assert.deepEqual(store.summary().cards, [])

  store = createStore({ dir, host, keepPerCard: 2 })
  await store.load()
  await store.setBaseline('source', shot('零', 0), 'first-capture')
  for (const [description, revision] of [['第一版', 1], ['第二版', 2]]) {
    store.queue('source', shot(description, revision))
    await store.drain('source')
  }
  await store.moveOrphan('target', 'source', async () => library, shot('目标工作版', 3))
  store = createStore({ dir, host, keepPerCard: 2 })
  await store.load()
  assert.deepEqual(store.timeline('target').entries.map(entry => entry.seq), [1, 2])
  assert.equal(store.bodyAt('target', 1).body?.description, '第一版')
  assert.equal(store.bodyAt('target', 2).body?.description, '第二版')
  assert.equal(store.state('target').body.description, '目标工作版')
} finally {
  await rm(dir, { recursive: true, force: true })
}
console.log('orphan store: OK')

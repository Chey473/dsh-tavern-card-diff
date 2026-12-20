import assert from 'node:assert/strict'
import fs, { mkdtemp, readFile, rm, stat, unlink } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createStore, safeErrorMessage, shardOf } from '../lib/store.mjs'

const shot = (description, revision) => ({ body: { description }, revision, name: '测试卡' })
const makeHost = () => {
  let index = null
  return { host: {
    readIndex: async () => structuredClone(index),
    saveIndex: async next => { index = structuredClone(next) },
  }, library: async () => [{ id: 'card' }] }
}
const exists = async file => { try { await stat(file); return true } catch (error) { if (error.code === 'ENOENT') return false; throw error } }

test('自动空首采可安全删除并回收本卡分片与空根目录', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'workshop-history-cleanup-'))
  try {
    const { host, library } = makeHost()
    const store = createStore({ dir, host })
    await store.load()
    await store.setBaseline('card', shot('首次采集', 1), 'first-capture')
    assert.equal(store.isEmptyFirstCapture('card'), true)
    const shard = path.join(dir, 'history', shardOf('card'))
    assert.equal(await exists(path.join(shard, 'log.jsonl')), true)
    assert.deepEqual(await store.deleteEmptyHistory('card', library, async () => {}), { ok: true, card: 'card', removed: true })
    assert.deepEqual(store.summary().cards, [])
    assert.equal(await exists(shard), false)
    assert.equal(await exists(path.join(dir, 'history')), false)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('目录回收失败不把已删除历史误报为失败', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'workshop-history-prune-failure-'))
  const original = fs.rmdir
  try {
    const { host, library } = makeHost()
    const store = createStore({ dir, host })
    await store.load()
    await store.setBaseline('card', shot('首次采集', 1), 'first-capture')
    fs.rmdir = async () => { throw Object.assign(new Error('目录忙'), { code: 'EBUSY' }) }
    syncBuiltinESMExports()
    assert.deepEqual(await store.deleteEmptyHistory('card', library, async () => {}), { ok: true, card: 'card', removed: true })
    assert.deepEqual(store.summary().cards, [])
  } finally {
    fs.rmdir = original
    syncBuiltinESMExports()
    await rm(dir, { recursive: true, force: true })
  }
})

test('目标存在但分片缺失时拒绝改名覆盖不明状态', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'workshop-history-unknown-target-'))
  try {
    let index = null
    const host = {
      readIndex: async () => structuredClone(index),
      saveIndex: async next => { index = structuredClone(next) },
    }
    const store = createStore({ dir, host })
    await store.load()
    await store.setBaseline('source', shot('源卡', 1), 'first-capture')
    store.queue('source', shot('源改动', 2))
    await store.drain('source')
    await store.setBaseline('target', shot('目标卡', 1), 'first-capture')
    await unlink(path.join(dir, 'history', shardOf('target'), 'log.jsonl'))
    const reopened = createStore({ dir, host })
    await reopened.load()
    await assert.rejects(
      reopened.moveOrphan('target', 'source', async () => [{ id: 'target' }], shot('目标卡', 3)),
      /目标已有独立历史/
    )
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('目标分片存在但无法解析时拒绝改名覆盖未知内容', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'workshop-history-opaque-target-'))
  try {
    const { host } = makeHost()
    const store = createStore({ dir, host })
    await store.load()
    await store.setBaseline('source', shot('源卡', 1), 'first-capture')
    store.queue('source', shot('源改动', 2))
    await store.drain('source')
    const targetLog = path.join(dir, 'history', shardOf('target'), 'log.jsonl')
    await fs.mkdir(path.dirname(targetLog), { recursive: true })
    await fs.writeFile(targetLog, '无法解析的历史行\n', 'utf8')
    const reopened = createStore({ dir, host })
    await reopened.load()
    await assert.rejects(
      reopened.moveOrphan('target', 'source', async () => [{ id: 'target' }], shot('目标卡', 3)),
      /目标分片存在但无法确认其内容/
    )
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('错误摘要脱敏绝对路径', () => {
  const windowsPath = ['C:', 'private', 'history', 'log.jsonl'].join('\\')
  const unixPath = ['', 'private', 'history', 'log.jsonl'].join('/')
  const message = safeErrorMessage(new Error(`open ${windowsPath} ${unixPath}`))
  assert.equal(message.includes(windowsPath), false)
  assert.equal(message.includes(unixPath), false)
  assert.match(message, /<path>/)
})

test('目标仅残留迁移元数据且分片缺失时仍可安全续链', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'workshop-history-recoverable-target-'))
  try {
    let index = null
    const host = { readIndex: async () => structuredClone(index), saveIndex: async next => { index = structuredClone(next) } }
    const first = createStore({ dir, host })
    await first.load()
    await first.setBaseline('source', shot('源卡', 1), 'first-capture')
    await first.append('source', { from: { description: '源卡' }, body: { description: '源卡改动' }, changes: [{ path: '/description', from: { present: true, value: '源卡' }, to: { present: true, value: '源卡改动' } }], revision: 2, origin: 'observe' })
    index.cards.target = { inheritedFrom: { card: 'source', kind: 'move', entries: 1 }, lastSeq: 0, baseline: null }
    const reopened = createStore({ dir, host })
    await reopened.load()
    assert.equal(reopened.isRecoverableMoveTarget('target'), true)
    await reopened.moveOrphan('target', 'source', async () => [{ id: 'target' }], shot('目标卡', 3))
    assert.equal(reopened.summary().cards.find(item => item.card === 'target').inheritedFrom.card, 'source')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('真实目标分片存在时保留无 kind 的继承出处', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'workshop-history-inherit-meta-'))
  try {
    let index = null
    const host = { readIndex: async () => structuredClone(index), saveIndex: async next => { index = structuredClone(next) } }
    const first = createStore({ dir, host })
    await first.load()
    await first.setBaseline('target', shot('目标卡', 1), 'first-capture')
    await first.append('target', { from: { description: '目标卡' }, body: { description: '目标卡改动' }, changes: [{ path: '/description', from: { present: true, value: '目标卡' }, to: { present: true, value: '目标卡改动' } }], revision: 2, origin: 'observe' })
    index.cards.target.inheritedFrom = { card: 'source', entries: 1 }
    const reopened = createStore({ dir, host })
    await reopened.load()
    assert.deepEqual(reopened.summary().cards.find(item => item.card === 'target').inheritedFrom, { card: 'source', entries: 1 })
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('目标分片缺失时无 kind 的继承出处不得自动续链', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'workshop-history-inherit-unknown-'))
  try {
    let index = null
    const host = { readIndex: async () => structuredClone(index), saveIndex: async next => { index = structuredClone(next) } }
    const first = createStore({ dir, host })
    await first.load()
    await first.setBaseline('source', shot('源卡', 1), 'first-capture')
    await first.append('source', { from: { description: '源卡' }, body: { description: '源卡改动' }, changes: [{ path: '/description', from: { present: true, value: '源卡' }, to: { present: true, value: '源卡改动' } }], revision: 2, origin: 'observe' })
    index.cards.target = { inheritedFrom: { card: 'source', entries: 1 }, lastSeq: 0, baseline: null }
    const reopened = createStore({ dir, host })
    await reopened.load()
    assert.equal(reopened.isRecoverableMoveTarget('target'), false)
    await assert.rejects(
      reopened.moveOrphan('target', 'source', async () => [{ id: 'target' }], shot('目标卡', 3)),
      /目标已有独立历史/
    )
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('目标缺少分片但仍有缺口或标注时不允许续链覆盖保护元数据', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'workshop-history-protected-target-'))
  try {
    let index = null
    const host = { readIndex: async () => structuredClone(index), saveIndex: async next => { index = structuredClone(next) } }
    const first = createStore({ dir, host })
    await first.load()
    await first.setBaseline('source', shot('源卡', 1), 'first-capture')
    await first.append('source', { from: { description: '源卡' }, body: { description: '源卡改动' }, changes: [{ path: '/description', from: { present: true, value: '源卡' }, to: { present: true, value: '源卡改动' } }], revision: 2, origin: 'observe' })
    index.cards.target = {
      inheritedFrom: { card: 'source', kind: 'move', entries: 1 }, lastSeq: 0, baseline: null,
      gaps: [{ seq: 1, reason: 'discard' }], annotations: { 1: '保留' }, hiddenSeqs: [1],
    }
    const reopened = createStore({ dir, host })
    await reopened.load()
    assert.equal(reopened.isRecoverableMoveTarget('target'), false)
    await assert.rejects(
      reopened.moveOrphan('target', 'source', async () => [{ id: 'target' }], shot('目标卡', 3)),
      /目标已有独立历史/
    )
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('带标注或隐藏元数据的首采不能物理删除，时间线隐藏保持 JSONL 不变', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'workshop-history-metadata-'))
  try {
    const { host, library } = makeHost()
    const store = createStore({ dir, host })
    await store.load()
    await store.setBaseline('card', shot('初始', 1), 'first-capture')
    store.queue('card', shot('改动一', 2))
    await store.drain('card')
    const log = path.join(dir, 'history', shardOf('card'), 'log.jsonl')
    const before = await readFile(log, 'utf8')
    await store.annotate('card', 1, '保留说明')
    await store.setHidden('card', 1, true)
    assert.equal(store.isEmptyFirstCapture('card'), false)
    await assert.rejects(store.deleteEmptyHistory('card', library, async () => {}), /空历史可删除/)
    assert.equal(await readFile(log, 'utf8'), before)
    assert.equal(store.timeline('card').total, 1)
    assert.equal(store.timeline('card').entries[0].annotation, '保留说明')
    assert.equal(store.timeline('card').entries[0].hidden, true)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

console.log('history cleanup: OK')

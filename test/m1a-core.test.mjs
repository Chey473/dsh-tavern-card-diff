import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createHash } from 'node:crypto'

import { HISTORY_PROTOCOL_VERSION, historyKey, planHistoryRestore, writeHistoryRestore } from '../lib/history-core.mjs'
import { createStore } from '../lib/store.mjs'

const canonicalStringify = value => {
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null'
  if (typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(item => item === undefined || typeof item === 'function' || typeof item === 'symbol' ? 'null' : canonicalStringify(item)).join(',') + ']'
  if (typeof value === 'object') return '{' + Object.keys(value).sort().filter(key => value[key] !== undefined && typeof value[key] !== 'function' && typeof value[key] !== 'symbol')
    .map(key => JSON.stringify(key) + ':' + canonicalStringify(value[key])).join(',') + '}'
  return 'null'
}
const contentHash = snapshot => 'sha256:' + createHash('sha256').update(canonicalStringify(snapshot)).digest('hex')
const envelope = ({ key = 'card:/cards/alice.json', target = { kind: 'card', scope: 'card', cardPath: '/cards/alice.json' }, seq, txId, before, after, origin = 'agent', phase = 'published', extra = {} }) => ({
  opId: 'op-' + txId, txId, seq, resourceKey: key, target, origin, phase, timestamp: Date.now(), actor: origin,
  beforeHash: contentHash(before), afterHash: contentHash(after), beforeSnapshot: before, afterSnapshot: after, ...extra,
})

test('history key canonicalizes card and standalone worldbook targets', () => {
  assert.equal(HISTORY_PROTOCOL_VERSION, 1)
  assert.equal(historyKey({ kind: 'mixed', scope: 'mixed', cardPath: '/cards/a.json', worldbookPath: '/books/x.json' }), '/cards/a.json')
  assert.equal(historyKey({ kind: 'worldbook', scope: 'standalone', worldbookPath: '/books/x.json' }), 'wb:/books/x.json')
  assert.equal(historyKey('worldbook:/books/x.json'), 'wb:/books/x.json')
})

test('restore plan relocates by stable identity and checks the reviewed working snapshot', async () => {
  const plan = planHistoryRestore({
    target: { kind: 'worldbook', scope: 'standalone', worldbookPath: '/books/x.json' },
    historySnapshot: { entries: [{ uid: 1, content: 'old' }, { uid: 2, content: 'stable' }] },
    targetSnapshot: { entries: [{ uid: 1, content: 'target' }, { uid: 2, content: 'stable' }] },
    reviewedSnapshot: { entries: [{ uid: 2, content: 'stable' }, { uid: 1, content: 'current' }] },
    currentSnapshot: { entries: [{ uid: 2, content: 'stable' }, { uid: 1, content: 'current' }] },
  })
  assert.equal(plan.ok, true)
  assert.equal(plan.key, 'wb:/books/x.json')
  assert.equal(plan.operations[0].path, '/entries/1/content')
  assert.equal(plan.operations[0].expected.value, 'current')
  let written = false
  await writeHistoryRestore(plan, async received => { written = true; assert.equal(received, plan) })
  assert.equal(written, true)

  const conflict = planHistoryRestore({
    target: { kind: 'worldbook', scope: 'standalone', worldbookPath: '/books/x.json' },
    historySnapshot: { entries: [{ uid: 1, content: 'old' }] },
    targetSnapshot: { entries: [{ uid: 1, content: 'target' }] },
    reviewedSnapshot: { entries: [{ uid: 1, content: 'current' }] },
    currentSnapshot: { entries: [{ uid: 1, content: 'concurrent' }] },
  })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.code, 'concurrent-change')
  await assert.rejects(writeHistoryRestore(conflict, async () => assert.fail('writer must not run')))
})

test('restore plan relocates string arrays by source identity and matches uid across string/number', async () => {
  const target = { kind: 'card', scope: 'card', cardPath: '/cards/a.json' }
  const historySnapshot = { tags: ['v2', 'keep'] }
  const targetSnapshot = { tags: ['v1', 'keep'] }

  const unchanged = planHistoryRestore({
    target, historySnapshot, targetSnapshot,
    reviewedSnapshot: { tags: ['v2', 'keep'] },
    currentSnapshot: { tags: ['v2', 'keep'] },
  })
  assert.equal(unchanged.ok, true)
  assert.equal(unchanged.operations.length, 1)
  assert.equal(unchanged.operations[0].path, '/tags/0')
  assert.equal(unchanged.operations[0].expected.value, 'v2')
  assert.equal(unchanged.operations[0].value.value, 'v1')
  assert.deepEqual(unchanged.operations[0].via, [])

  const reordered = planHistoryRestore({
    target, historySnapshot, targetSnapshot,
    reviewedSnapshot: { tags: ['keep', 'v2'] },
    currentSnapshot: { tags: ['keep', 'v2'] },
  })
  assert.equal(reordered.ok, true)
  assert.equal(reordered.operations[0].path, '/tags/1')
  assert.equal(reordered.operations[0].expected.value, 'v2')
  assert.equal(reordered.operations[0].value.value, 'v1')
  assert.deepEqual(reordered.operations[0].via, [{ path: '/tags/0', key: 'value', value: 'v2', from: 0, to: 1 }])

  const duplicateCurrent = planHistoryRestore({
    target, historySnapshot, targetSnapshot,
    reviewedSnapshot: { tags: ['v2', 'v2', 'keep'] },
    currentSnapshot: { tags: ['v2', 'v2', 'keep'] },
  })
  assert.equal(duplicateCurrent.ok, false)
  assert.equal(duplicateCurrent.code, 'ambiguous')
  assert.deepEqual(duplicateCurrent.candidates, [0, 1])
  await assert.rejects(writeHistoryRestore(duplicateCurrent, async () => assert.fail('writer must not run')))

  const duplicateSource = planHistoryRestore({
    target,
    historySnapshot: { tags: ['v2', 'v2', 'keep'] },
    targetSnapshot: { tags: ['v1', 'v2', 'keep'] },
    reviewedSnapshot: { tags: ['v2', 'keep'] },
    currentSnapshot: { tags: ['v2', 'keep'] },
  })
  assert.equal(duplicateSource.ok, false)
  assert.equal(duplicateSource.code, 'ambiguous')

  const modifiedAfterReview = planHistoryRestore({
    target, historySnapshot, targetSnapshot,
    reviewedSnapshot: { tags: ['v2', 'keep'] },
    currentSnapshot: { tags: ['v3', 'keep'] },
  })
  assert.equal(modifiedAfterReview.ok, false)
  await assert.rejects(writeHistoryRestore(modifiedAfterReview, async () => assert.fail('writer must not run')))

  const numToStr = planHistoryRestore({
    target: { kind: 'worldbook', scope: 'standalone', worldbookPath: '/books/x.json' },
    historySnapshot: { entries: [{ uid: 1, content: 'old' }, { uid: 2, content: 'stable' }] },
    targetSnapshot: { entries: [{ uid: 1, content: 'target' }, { uid: 2, content: 'stable' }] },
    reviewedSnapshot: { entries: [{ uid: '2', content: 'stable' }, { uid: '1', content: 'current' }] },
    currentSnapshot: { entries: [{ uid: '2', content: 'stable' }, { uid: '1', content: 'current' }] },
  })
  assert.equal(numToStr.ok, true)
  assert.equal(numToStr.operations[0].path, '/entries/1/content')
  assert.equal(numToStr.operations[0].expected.value, 'current')
  assert.equal(numToStr.operations[0].value.value, 'target')

  const strToNum = planHistoryRestore({
    target: { kind: 'worldbook', scope: 'standalone', worldbookPath: '/books/x.json' },
    historySnapshot: { entries: [{ uid: '1', content: 'old' }, { uid: '2', content: 'stable' }] },
    targetSnapshot: { entries: [{ uid: '1', content: 'target' }, { uid: '2', content: 'stable' }] },
    reviewedSnapshot: { entries: [{ uid: 2, content: 'stable' }, { uid: 1, content: 'current' }] },
    currentSnapshot: { entries: [{ uid: 2, content: 'stable' }, { uid: 1, content: 'current' }] },
  })
  assert.equal(strToNum.ok, true)
  assert.equal(strToNum.operations[0].path, '/entries/1/content')
  assert.equal(strToNum.operations[0].expected.value, 'current')
})

test('ingest persists tx dedupe, source ordering, annotations, hidden state and worldbook keys', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'm1a-core-'))
  let index = null
  const host = {
    readIndex: async () => structuredClone(index),
    saveIndex: async next => { index = structuredClone(next) },
  }
  try {
    let store = createStore({ dir, host, checkpointEvery: 0, keepPerCard: 1 })
    await store.load()
    const first = envelope({ seq: 1, txId: 'tx-1', before: { description: 'before' }, after: { description: 'after' }, origin: 'user-manual' })
    assert.equal((await store.ingest(first)).status, 'accepted')
    assert.equal((await store.ingest(first)).status, 'duplicate')
    assert.equal(store.timeline('/cards/alice.json').entries[0].origin, 'manual')
    assert.equal(store.timeline('/cards/alice.json').entries[0].txId, 'tx-1')
    assert.equal(store.timeline('/cards/alice.json').baseline.origin, 'first-capture')

    const noop = envelope({ seq: 2, txId: 'tx-noop', before: { description: 'after' }, after: { description: 'after' } })
    assert.equal((await store.ingest(noop)).status, 'noop')
    assert.equal((await store.ingest(envelope({ seq: 1, txId: 'tx-old', before: { description: 'after' }, after: { description: 'stale' } }))).status, 'out-of-order')
    const second = envelope({ seq: 3, txId: 'tx-2', before: { description: 'after' }, after: { description: 'latest' }, origin: 'restore' })
    assert.equal((await store.ingest(second)).status, 'accepted')
    assert.equal(await store.annotate('/cards/alice.json', 2, 'reviewed'), 'reviewed')
    assert.equal(await store.setHidden('/cards/alice.json', 2, true), true)
    assert.equal(store.timeline('/cards/alice.json').entries.find(entry => entry.seq === 2).hidden, true)
    assert.equal(store.timeline('/cards/alice.json').entries.find(entry => entry.seq === 2).annotation, 'reviewed')
    assert.deepEqual(store.timeline('/cards/alice.json').entries.map(entry => entry.seq), [2])
    assert.equal((await store.ingest(first)).status, 'duplicate', 'compaction must retain dedupe history')

    const bookTarget = { kind: 'worldbook', scope: 'standalone', worldbookPath: '/books/lore.json' }
    const bookEvent = envelope({ key: 'worldbook:/books/lore.json', target: bookTarget, seq: 1, txId: 'book-tx', before: [{ uid: 1, content: 'old' }], after: [{ uid: 1, content: 'new' }] })
    assert.equal((await store.ingest(bookEvent)).status, 'accepted')
    assert.equal((await store.ingest({ ...bookEvent, target: { kind: 'standalone-worldbook', worldbookPath: '/books/lore.json' } })).status, 'duplicate')
    assert.equal(store.timeline('wb:/books/lore.json').entries[0].txId, 'book-tx')
    assert.deepEqual((await store.syncLibrary([])).orphaned, ['/cards/alice.json'])

    const library = [{ id: '/cards/target.json' }]
    await store.setBaseline('/cards/target.json', { body: { description: 'target' }, revision: 1 }, 'first-capture')
    await store.moveOrphan('/cards/target.json', '/cards/alice.json', async () => library, { body: { description: 'latest' }, revision: 2 })
    const moved = store.timeline('/cards/target.json')
    assert.equal(moved.entries.find(entry => entry.seq === 2).annotation, 'reviewed')
    assert.equal(moved.entries.find(entry => entry.seq === 2).hidden, true)
    const movedFirst = { ...first, resourceKey: 'card:/cards/target.json', target: { ...first.target, cardPath: '/cards/target.json' } }
    assert.equal((await store.ingest(movedFirst)).status, 'duplicate', 'move must carry tx dedupe')

    store = createStore({ dir, host, checkpointEvery: 0, keepPerCard: 1 })
    await store.load()
    const restored = store.timeline('/cards/target.json')
    assert.equal(restored.entries.find(entry => entry.seq === 2).annotation, 'reviewed')
    assert.equal(restored.entries.find(entry => entry.seq === 2).hidden, true)
    assert.equal((await store.ingest(movedFirst)).status, 'duplicate')
    assert.equal(store.summary().cards.find(row => row.card === 'wb:/books/lore.json').orphan, null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('关闭记录不接收发布事件，索引写失败的标注与隐藏不被后续保存带入', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'm1a-metadata-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const card = '/cards/alice.json'
  let index = null, fail = false
  const host = { readIndex: async () => index, saveIndex: async value => {
    if (fail) throw new Error('disk full')
    index = structuredClone(value)
  } }
  const store = createStore({ dir, host })
  await store.load()
  const published = envelope({ seq: 1, txId: 'tx', before: { x: 1 }, after: { x: 2 } })
  await store.setRecording(false)
  assert.equal((await store.ingest(published)).status, 'ignored')
  assert.equal(store.known(card), false)
  await store.setRecording(true)
  assert.equal((await store.ingest(published)).status, 'accepted')
  await store.annotate(card, 1, '保留')
  fail = true
  await assert.rejects(store.annotate(card, 1, '未保存'), /disk full/)
  await assert.rejects(store.setHidden(card, 1, true), /disk full/)
  fail = false
  await store.saveIndex()
  assert.equal(index.cards[card].annotations[1], '保留')
  assert.deepEqual(index.cards[card].hiddenSeqs, [])
})

test('ingest ignores non-published and rebuild/replay envelopes and rejects incomplete payloads', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'm1a-filter-'))
  const host = { readIndex: async () => null, saveIndex: async () => {} }
  try {
    const store = createStore({ dir, host })
    await store.load()
    const base = envelope({ seq: 1, txId: 'tx', before: { x: 1 }, after: { x: 2 } })
    assert.equal((await store.ingest({ ...base, phase: 'write-ok' })).status, 'ignored')
    assert.equal((await store.ingest({ ...base, replay: true })).status, 'ignored')
    assert.equal((await store.ingest({ ...base, afterSnapshot: null })).status, 'incomplete')
    assert.equal(store.timeline('/cards/alice.json').total, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

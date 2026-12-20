import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, stat, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createObservationCache } from '../lib/observation-cache.mjs'
import { createResourceTracker } from '../lib/history-resources.mjs'
import { createStore } from '../lib/store.mjs'
import { createFakeHost } from './fake-tavern.mjs'

const exists = async file => { try { await stat(file); return true } catch (error) { if (error.code === 'ENOENT') return false; throw error } }
const makeHost = () => {
  let index = null
  return { host: { readIndex: async () => structuredClone(index), saveIndex: async next => { index = structuredClone(next) } } }
}

test('观测缓存压缩写入可重启读取，损坏按未命中处理', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'workshop-observation-cache-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cache = createObservationCache({ dir, maxEntries: 1 })
  const item = { resourceKey: 'card:cards/a.json', hash: 'sha256:a', revision: 3, snapshot: { description: '正文' } }
  await cache.write(item.resourceKey, item)
  await cache.flush()
  assert.deepEqual(await cache.read(item.resourceKey), item)
  const file = cache.pathOf(item.resourceKey)
  assert.equal(await exists(file), true)
  await writeFile(file, '损坏缓存')
  cache.clearMemory()
  assert.equal(await cache.read(item.resourceKey), null)
})

test('独立世界书首读只更新观测，不创建空历史基线', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'workshop-lazy-worldbook-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { host } = makeHost()
  const store = createStore({ dir: path.join(root, 'card-history'), host })
  await store.load()
  const tracker = createResourceTracker({
    dataRoot: root,
    store,
    tavern: { listCards: async () => [] },
    ids: new Map(),
  })
  await mkdir(path.join(root, 'resources', 'worldbooks'), { recursive: true })
  await writeFile(path.join(root, 'resources', 'worldbooks', 'book.json'), JSON.stringify({ entries: [] }))
  await tracker.checkBook('worldbooks/book.json', true)
  assert.equal(store.known('wb:worldbooks/book.json'), false)
  assert.deepEqual(store.summary().cards, [])
})

test('缓存缺失时保留缺口而不伪造历史前态', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'workshop-gap-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { host } = makeHost()
  const store = createStore({ dir, host })
  await store.load()
  await store.markGap('card:cards/a.json', { seq: 1, reason: 'observation-cache-missing', at: null })
  const timeline = store.timeline('card:cards/a.json')
  assert.equal(timeline.entries.length, 0)
  assert.equal(timeline.gaps.at(-1).reason, 'observation-cache-missing')
})

test('缺口索引写失败保留旧状态并可重试', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'workshop-gap-index-failure-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let index = null
  let fail = true
  const store = createStore({
    dir,
    host: {
      readIndex: async () => structuredClone(index),
      saveIndex: async next => {
        if (fail) throw new Error('synthetic index failure')
        index = structuredClone(next)
      },
    },
  })
  await store.load()
  await assert.rejects(() => store.markGap('card:cards/a.json', { seq: 1, reason: 'observation-cache-missing' }), /synthetic index failure/)
  assert.deepEqual(store.timeline('card:cards/a.json').gaps, [])
  fail = false
  await store.markGap('card:cards/a.json', { seq: 1, reason: 'observation-cache-missing' })
  assert.equal(store.timeline('card:cards/a.json').gaps.at(-1).reason, 'observation-cache-missing')
})

test('全局预算按真实分片字节清理安全空基线，保留孤立链和单条超大历史', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'workshop-budget-safety-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { host } = makeHost()
  const store = createStore({ dir, host, budgetBytes: 1 })
  await store.load()
  await store.setBaseline('empty', { body: { description: 'empty' }, revision: 1 }, 'first-capture')
  await store.setBaseline('large', { body: { description: 'large' }, revision: 1 }, 'first-capture')
  await store.append('large', { from: { description: 'large' }, body: { description: 'x'.repeat(300) }, changes: [{ path: '/description', from: { present: true, value: 'large' }, to: { present: true, value: 'x'.repeat(300) } }], revision: 2, origin: 'observe' })
  await store.syncLibrary([{ id: 'large' }])
  await store.enforceBudget()
  assert.equal(store.known('empty'), false)
  assert.equal(store.known('large'), true)
  assert.equal(store.health().budget.exceeded, true)
  assert.equal(store.health().budget.bytes > store.health().budget.limit, true)
  assert.equal(store.summary().cards.find(item => item.card === 'large').entries, 1)
})

test('启动元数据模式不保留全库正文，选中卡片时才重放', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'workshop-lazy-start-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { host } = makeHost()
  const first = createStore({ dir, host })
  await first.load()
  await first.setBaseline('card', { body: { description: 'v0' }, revision: 1 }, 'first-capture')
  await first.append('card', { from: { description: 'v0' }, body: { description: 'v1' }, changes: [{ path: '/description', from: { present: true, value: 'v0' }, to: { present: true, value: 'v1' } }], revision: 2, origin: 'observe' })
  const reopened = createStore({ dir, host, deferBodies: true })
  await reopened.load()
  assert.equal(reopened.summary().cards[0].entries, 1)
  assert.equal(reopened.state('card').body.description, 'v1')
  assert.equal(reopened.timeline('card').entries.length, 1)
})

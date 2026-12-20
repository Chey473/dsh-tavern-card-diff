import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { createResourceTracker } from '../lib/history-resources.mjs'
import { createStore } from '../lib/store.mjs'
import { createFakeHost } from './fake-tavern.mjs'

const raw = { name: 'A', description: '原始卡' }
const workspace = id => ({ kind: 'dsh-tavern-character-workspace', version: 1, raw, meta: { id } })

test('改名续链允许覆盖没有增量的空首采目标', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'workshop-resource-rebind-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(path.join(root, 'resources', 'cards'), { recursive: true })
  const fake = createFakeHost({ dir: root })
  const host = { readIndex: () => fake.tavern.readPluginData(), saveIndex: data => fake.tavern.savePluginData({ data }) }
  const store = createStore({ dir: path.join(root, 'card-history'), host })
  await store.load()
  const old = 'cards/a.json', next = 'cards/b.json'
  await writeFile(path.join(root, 'resources', old), JSON.stringify(workspace('alpha')))
  fake.addCard(old, raw)
  await store.setBaseline(old, { body: raw, revision: 0 }, 'first-capture')
  await store.queue(old, { body: { ...raw, description: '已修改' }, revision: 1, notifications: 1 })
  await store.drain(old)
  const ids = new Map()
  const tracker = createResourceTracker({ dataRoot: root, store, tavern: fake.tavern, ids })
  await tracker.remember(old)
  await rename(path.join(root, 'resources', old), path.join(root, 'resources', next))
  fake.removeCard(old)
  fake.addCard(next, raw)
  await store.setBaseline(next, { body: raw, revision: 0 }, 'first-capture')

  const result = await tracker.reconcile()

  assert.deepEqual(result.ambiguous, [])
  assert.equal(store.known(old), false)
  assert.equal(store.known(next), true)
  assert.equal(store.summary().cards.find(item => item.card === next).inheritedFrom.card, old)
})

test('源卡只有首采基线时不自动续链', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'workshop-resource-baseline-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(path.join(root, 'resources', 'cards'), { recursive: true })
  const fake = createFakeHost({ dir: root })
  const host = { readIndex: () => fake.tavern.readPluginData(), saveIndex: data => fake.tavern.savePluginData({ data }) }
  const store = createStore({ dir: path.join(root, 'card-history'), host })
  await store.load()
  const old = 'cards/a.json', next = 'cards/b.json'
  await writeFile(path.join(root, 'resources', old), JSON.stringify(workspace('alpha')))
  fake.addCard(old, raw)
  await store.setBaseline(old, { body: raw, revision: 0 }, 'first-capture')
  const ids = new Map()
  const tracker = createResourceTracker({ dataRoot: root, store, tavern: fake.tavern, ids })
  await tracker.remember(old)
  await rename(path.join(root, 'resources', old), path.join(root, 'resources', next))
  fake.removeCard(old)
  fake.addCard(next, raw)

  const result = await tracker.reconcile()

  assert.deepEqual(result.ambiguous, [old])
  assert.equal(store.known(old), true)
  assert.equal(store.known(next), false)
})

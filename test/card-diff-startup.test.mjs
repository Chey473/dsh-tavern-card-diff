import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.mjs'
import { createCollector } from '../lib/collect.mjs'
import { createResourceTracker } from '../lib/history-resources.mjs'
import { createCardDiffTracker } from '../lib/card-diff-adapter.mjs'
import { openHistoryStorage } from '../lib/history-migration.mjs'
import { createFakeHost } from './fake-tavern.mjs'

async function cardFixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'card-diff-startup-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = path.join(root, 'card-history')
  const fake = createFakeHost({ dir })
  fake.addCard('cards/a.json', { name: 'A', description: 'before-a' })
  fake.addCard('cards/b.json', { name: 'B', description: 'before-b' })
  const store = createStore({ dir, host: {
    readIndex: () => fake.tavern.readPluginData(),
    saveIndex: data => fake.tavern.savePluginData({ data }),
  } })
  await store.load()
  return { root, dir, fake, store }
}

test('启动扫描多张未修改卡只建立内存观测，首次真实变化才写基线和增量', async t => {
  const { fake, store } = await cardFixture(t)
  const collector = createCollector({ tavern: fake.tavern, store, windowMs: 0 })
  t.after(() => collector.stop())
  collector.listen()
  await collector.start()

  assert.equal(store.known('cards/a.json'), false)
  assert.equal(store.known('cards/b.json'), false)

  await fake.setField('cards/a.json', '/description', 'after-a')
  await collector.flushCard('cards/a.json')

  assert.equal(store.timeline('cards/b.json').total, 0)
  assert.equal(store.timeline('cards/a.json').total, 1)
  assert.equal(store.bodyAt('cards/a.json', 0).body.description, 'before-a')
  assert.equal(store.bodyAt('cards/a.json', 1).body.description, 'after-a')
})

test('启动后首次看见的新卡没有可靠前态时不伪造采集间隔', async t => {
  const { fake, store } = await cardFixture(t)
  const collector = createCollector({ tavern: fake.tavern, store, windowMs: 0 })
  t.after(() => collector.stop())
  collector.listen()
  await collector.start()

  fake.addCard('cards/new.json', { name: 'New', description: '初始' })
  await fake.repeatNotification('cards/new.json')

  const timeline = store.timeline('cards/new.json')
  assert.equal(timeline.total, 0)
  assert.deepEqual(timeline.gaps, [])
})

test('启动扫描未修改独立世界书只建立内存观测，首次真实变化才写基线和增量', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'card-diff-worldbook-startup-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = path.join(root, 'card-history')
  const worldbooks = path.join(root, 'resources', 'worldbooks')
  await mkdir(worldbooks, { recursive: true })
  const fake = createFakeHost({ dir })
  const store = createStore({ dir, host: {
    readIndex: () => fake.tavern.readPluginData(),
    saveIndex: data => fake.tavern.savePluginData({ data }),
  } })
  await store.load()
  const shared = createResourceTracker({ dataRoot: root, store, tavern: fake.tavern })
  const tracker = await createCardDiffTracker({ tracker: shared, dataRoot: root, historyDir: dir, store, tavern: fake.tavern })
  const book = 'worldbooks/startup.json'
  const key = 'wb:' + book
  await writeFile(path.join(worldbooks, 'startup.json'), JSON.stringify({ entries: [{ uid: 1, content: 'before' }] }))

  const stop = await tracker.watchBooks(() => {})
  assert.equal(store.known(key), false)

  await writeFile(path.join(worldbooks, 'startup.json'), JSON.stringify({ entries: [{ uid: 1, content: 'after' }] }))
  await tracker.checkBook(book, true)
  await stop(false)

  assert.equal(store.timeline(key).total, 1)
  assert.equal(store.bodyAt(key, 0).body.entries[0].content, 'before')
  assert.equal(store.bodyAt(key, 1).body.entries[0].content, 'after')
})

test('迁移备份失败时保留旧历史源，不推进目标索引', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'card-diff-migration-source-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const legacy = path.join(root, 'card-diff')
  const log = path.join(legacy, 'history', 'cards-a-12345678')
  await mkdir(log, { recursive: true })
  await writeFile(path.join(legacy, 'settings.json'), JSON.stringify({ v: 1, recording: true }))
  const oldLog = JSON.stringify({ card: 'cards/a.json' }) + '\n'
  await writeFile(path.join(log, 'log.jsonl'), oldLog)
  await writeFile(path.join(legacy, 'backups'), '占位文件')

  const opened = await openHistoryStorage({ dataRoot: root, legacyDir: legacy })
  assert.equal(opened.migration.status, 'failed')
  assert.match(opened.migration.message, /备份|目录|ENOTDIR|not a directory/i)
  assert.equal(await readFile(path.join(log, 'log.jsonl'), 'utf8'), oldLog)
  assert.equal(await readFile(path.join(legacy, 'settings.json'), 'utf8'), JSON.stringify({ v: 1, recording: true }))
  await assert.rejects(readFile(path.join(root, 'card-history', 'index.json'), 'utf8'))
})

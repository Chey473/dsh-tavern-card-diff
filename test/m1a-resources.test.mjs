import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createFakeHost } from './fake-tavern.mjs'
import { createStore } from '../lib/store.mjs'
import { createResourceTracker, readCardIdentity } from '../lib/history-resources.mjs'
import { createCardDiffTracker } from '../lib/card-diff-adapter.mjs'

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'diff-history-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = path.join(root, 'card-history')
  for (const name of ['cards', 'worldbooks']) await mkdir(path.join(root, 'resources', name), { recursive: true })
  const fake = createFakeHost({ dir })
  const store = createStore({ dir, host: {
    readIndex: () => fake.tavern.readPluginData(), saveIndex: data => fake.tavern.savePluginData({ data }),
  } })
  await store.load()
  const file = name => path.join(root, 'resources', name)
  const makeTracker = (ids, clock = Date.now) => createCardDiffTracker({
    tracker: createResourceTracker({ dataRoot: root, store, tavern: fake.tavern, ids, clock }),
    dataRoot: root, historyDir: dir, store, tavern: fake.tavern, ids, clock,
  })
  return { root, store, fake, file, makeTracker }
}

for (const duplicates of [false, true]) test('改名后按工作副本尾部身份续链，重复候选=' + duplicates, async t => {
  const { root, store, fake, file, makeTracker } = await fixture(t)
  const ids = new Map()
  const tracker = await makeTracker(ids)
  const old = 'cards/a.json', next = 'cards/b.json'
  const raw = { name: 'A', description: 'a'.repeat(8000) }
  const workspace = JSON.stringify({ kind: 'dsh-tavern-character-workspace', version: 1, raw, meta: { id: 'alpha' } })
  await writeFile(file(old), workspace)
  fake.addCard(old, raw)
  await store.setBaseline(old, { body: raw, revision: 0 }, 'first-capture')
  await store.queue(old, { body: { ...raw, description: 'changed' }, revision: 1, notifications: 1 })
  await store.drain(old)
  await tracker.remember(old)
  assert.equal(ids.get(old), 'alpha')
  await rename(file(old), file(next))
  fake.removeCard(old)
  fake.addCard(next, raw)
  if (duplicates) {
    await writeFile(file('cards/c.json'), workspace)
    fake.addCard('cards/c.json', raw)
  }
  const result = await tracker.reconcile()
  assert.equal(store.known(old), duplicates)
  assert.equal(store.known(next), !duplicates)
  if (duplicates) assert.deepEqual(result.ambiguous, [old])
  else assert.deepEqual(store.state(next).body, raw)
  assert.equal(await readCardIdentity(root, 'cards/../cards/b.json'), null)
})

for (const scenario of ['已有独立历史', '源仅有基线', '核对中又出现同身份卡']) test('不自动迁移到' + scenario, async t => {
  const { root, store, fake, file, makeTracker } = await fixture(t)
  const old = 'cards/a.json', next = 'cards/b.json', copy = 'cards/c.json'
  const raw = { name: 'A' }
  const workspace = JSON.stringify({ kind: 'dsh-tavern-character-workspace', version: 1, raw, meta: { id: 'alpha' } })
  await store.setBaseline(old, { body: raw, revision: 0 }, 'first-capture')
  const ids = new Map([[old, 'alpha']])
  const tracker = await makeTracker(ids)
  await writeFile(file(next), workspace)
  fake.addCard(next, raw)
  if (scenario === '已有独立历史') {
    await store.setBaseline(next, { body: raw, revision: 0 }, 'first-capture')
    await store.queue(next, { body: { ...raw, description: '独立改动' }, revision: 1, notifications: 1 })
    await store.drain(next)
    ids.set(next, 'alpha')
  } else if (scenario === '源仅有基线') {
    await store.setBaseline(next, { body: raw, revision: 0 }, 'first-capture')
  } else {
    await writeFile(file(copy), workspace)
    const read = fake.tavern.readCardRaw
    fake.tavern.readCardRaw = args => { fake.addCard(copy, raw); return read(args) }
  }
  await tracker.reconcile().catch(error => assert.match(error.message, /核对/))
  assert.equal(store.known(old), true)
  assert.equal(store.known(next), scenario !== '核对中又出现同身份卡')
})

test('旧索引未缓存身份的同名副本也参与唯一性核对', async t => {
  const { root, store, fake, file, makeTracker } = await fixture(t)
  const old = 'cards/a.json', copy = 'cards/c.json'
  const raw = { name: 'A' }
  const tracker = await makeTracker(new Map([[old, 'alpha']]))
  for (const card of [old, copy]) await store.setBaseline(card, { body: raw, revision: 0 }, 'first-capture')
  for (const card of ['cards/b.json', copy]) {
    fake.addCard(card, raw)
    await writeFile(file(card), JSON.stringify({ kind: 'dsh-tavern-character-workspace', version: 1, raw, meta: { id: 'alpha' } }))
  }
  assert.deepEqual((await tracker.reconcile()).ambiguous, [old])
  assert.equal(store.known(old), true)
})

test('打开独立书只保留观测，首次真实变化写入基线和增量', async t => {
  const { root, store, fake, file, makeTracker } = await fixture(t)
  let now = 0
  const tracker = await makeTracker(new Map(), () => now)
  const book = 'worldbooks/a.json', key = 'wb:' + book
  await writeFile(file(book), JSON.stringify({ entries: [] }))
  await tracker.checkBook(book)
  assert.equal(store.known(key), false)
  await writeFile(file(book), JSON.stringify({ entries: [{ uid: 1, content: 'next' }] }))
  now = 29999
  await tracker.checkBook(book)
  assert.equal(store.timeline(key).total, 0)
  now++
  await tracker.checkBook(book)
  await tracker.checkBook(book, true)
  assert.equal(store.timeline(key).total, 1)
  assert.equal(store.state(key).body.entries[0].content, 'next')
  await assert.rejects(tracker.checkBook('worldbooks/../../outside.json'), /路径/)
})

test('仅采信宿主工作副本身份，超长元数据与非标准字段顺序回退解析', async t => {
  const { root, file } = await fixture(t)
  const card = 'cards/identity.json'
  const raw = { name: 'plain', meta: { id: 'not-a-workspace' } }
  await writeFile(file(card), JSON.stringify(raw))
  assert.equal(await readCardIdentity(root, card), null)
  const meta = { id: 'long', note: 'n'.repeat(5000) }
  await writeFile(file(card), JSON.stringify({ kind: 'dsh-tavern-character-workspace', version: 1, raw, meta }))
  assert.equal(await readCardIdentity(root, card), 'long')
  await writeFile(file(card), JSON.stringify({ meta, raw, kind: 'dsh-tavern-character-workspace', version: 1 }))
  assert.equal(await readCardIdentity(root, card), 'long')
})

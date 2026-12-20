import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { shardOf } from '../lib/store.mjs'
import { apply, HANDLERS } from '../lib/index.mjs'
import { createFakeHost } from './fake-tavern.mjs'
import { openHistoryRuntime } from '../lib/history-runtime.mjs'
import { joinHistory } from '../lib/history-session.mjs?workshop'

async function fixture(t) {
  const home = await mkdtemp(path.join(tmpdir(), 'm1a-host-'))
  const dataRoot = path.join(home, 'data')
  const dir = path.join(dataRoot, 'card-history')
  const host = createFakeHost({ dir: path.join(home, 'legacy') })
  const card = 'cards/a.json'
  host.addCard(card, { data: { name: 'A', description: 'before' } })
  const disposers = []
  t.after(async () => {
    try { for (const stop of disposers.reverse()) await stop() }
    finally { await rm(home, { recursive: true, force: true }) }
  })
  const start = () => apply({ tavern: host.tavern, get: () => ({ home }), effect(fn) { disposers.push(fn()) } }, { tavernDataDir: dataRoot, notifyWindowMs: 60000 })
  return { dataRoot, dir, host, card, start, disposers }
}

test('工作台接入前结算窗口，共存不重复订阅，卸载后恢复采集', async t => {
  const { dir, host, card, start } = await fixture(t)
  await start()
  assert.equal(host.notifyCount(), 1)
  await host.setField(card, '/data/description', 'after')
  const peer = await joinHistory({ dir, role: 'workshop', version: 1, open() { assert.fail('同版不抢先启动者') } })
  t.after(() => peer.close())
  assert.equal(host.notifyCount(), 0)
  assert.equal(await peer.run(({ store }) => store.timeline(card).total), 1)
  const first = await host.call(HANDLERS.overview)
  assert.ok(first.coexistence.message)
  assert.equal(peer.notice(), null)
  assert.equal((await host.call(HANDLERS.timeline, { card })).total, 1)
  await peer.close()
  assert.equal((await host.call(HANDLERS.overview)).coexistence, undefined)
  assert.equal(host.notifyCount(), 1)
  assert.equal((await host.call(HANDLERS.timeline, { card })).total, 1)
  await host.setField(card, '/data/description', 'latest')
  assert.equal((await host.call(HANDLERS.timeline, { card })).total, 2)
})

test('浏览器仅轮询 overview({summaryOnly:true}) 也能拿到共存提示并在断开后消失', async t => {
  const { dir, host, start } = await fixture(t)
  await start()
  const peer = await joinHistory({ dir, role: 'workshop', version: 1, open() { assert.fail('同版不抢先启动者') } })
  t.after(() => peer.close())
  const first = await host.call(HANDLERS.overview, { summaryOnly: true })
  assert.ok(first.coexistence?.message)
  assert.equal(peer.notice(), null)
  const second = await host.call(HANDLERS.overview, { summaryOnly: true })
  assert.equal(second.coexistence?.message, first.coexistence.message)
  await peer.close()
  const after = await host.call(HANDLERS.overview, { summaryOnly: true })
  assert.equal(after.coexistence, undefined)
})

test('运行中改名先结算旧窗口，收到新路径通知也能续链', async t => {
  const { host, card, start, dataRoot } = await fixture(t)
  const next = 'cards/renamed.json'
  await mkdir(path.join(dataRoot, 'resources/cards'), { recursive: true })
  const save = id => writeFile(path.join(dataRoot, 'resources', id), JSON.stringify({
    kind: 'dsh-tavern-character-workspace', version: 1, raw: host.snapshot(id), meta: { id: 'same' },
  }))
  await save(card)
  await start()
  await host.setField(card, '/data/description', 'edited')
  await new Promise(resolve => setImmediate(resolve))
  host.addCard(next, host.snapshot(card))
  host.removeCard(card)
  await save(next)
  await host.repeatNotification(next)
  const page = await host.call(HANDLERS.timeline, { card: next })
  assert.equal(page.total, 1)
  assert.equal(page.entries[0].origin, 'observe')
  assert.equal((await host.call(HANDLERS.timeline, { card })).total, 0)
})

test('默认共享目录发现高版本索引时不触发采集、不清旧源、不改索引', async t => {
  const { dir, host, start, dataRoot } = await fixture(t)
  const file = path.join(dir, 'index.json')
  const old = path.join(dataRoot, 'plugin-data', 'dsh-tavern-card-diff.json')
  await mkdir(dir, { recursive: true })
  await mkdir(path.dirname(old), { recursive: true })
  const future = JSON.stringify({ schemaVersion: 9999, cards: {} })
  await writeFile(file, future)
  await writeFile(old, '{"schemaVersion":2}')
  await start()
  assert.equal((await host.call(HANDLERS.overview)).readOnly, true)
  assert.equal(host.notifyCount(), 0)
  assert.equal(await readFile(file, 'utf8'), future)
  assert.equal(await readFile(old, 'utf8'), '{"schemaVersion":2}')
})

test('旧版真实分片与关闭开关迁移后能回放，重启不重复采集', async t => {
  const { host, dataRoot, dir, start, disposers, card } = await fixture(t)
  const legacyDir = path.join(path.dirname(dataRoot), 'card-diff')
  const oldIndex = path.join(dataRoot, 'plugin-data', 'dsh-tavern-card-diff.json')
  const { store } = await openHistoryRuntime({ dataRoot, legacyDir, tavern: host.tavern, isolated: true })
  const from = { description: 'old' }, body = { description: 'new' }
  const changes = [{ path: '/description', from: { present: true, value: 'old' }, to: { present: true, value: 'new' } }]
  await store.setBaseline(card, { body: from, revision: 0 }, 'first-capture')
  await store.append(card, { body, from, revision: 1, changes, origin: 'observe' })
  await store.setRecording(false)
  await mkdir(path.dirname(oldIndex), { recursive: true })
  await writeFile(oldIndex, JSON.stringify(await host.tavern.readPluginData()))
  const relative = path.join('history', shardOf(card), 'log.jsonl')
  const original = await readFile(path.join(legacyDir, relative))
  const mirror = await readFile(path.join(legacyDir, 'settings.json'))
  for (let i = 0; i < 2; i++) {
    await start()
    assert.equal(host.notifyCount(), 0)
    const page = await host.call(HANDLERS.timeline, { card })
    assert.equal(page.total, 1)
    const diff = await host.call(HANDLERS.compare, { card, from: 0, to: 1 })
    assert.equal(diff.changes[0].from.value, 'old')
    assert.equal(diff.changes[0].to.value, 'new')
    assert.deepEqual(await readFile(path.join(dir, relative)), original)
    assert.deepEqual(await readFile(path.join(dir, 'settings.json')), mirror)
    await assert.rejects(readFile(oldIndex), { code: 'ENOENT' })
    await assert.rejects(readFile(path.join(legacyDir, relative)), { code: 'ENOENT' })
    await disposers.pop()()
  }
})

test('切换酒馆数据根不会迁走另一套数据的历史', async t => {
  const { dataRoot, start } = await fixture(t)
  const legacy = path.join(path.dirname(dataRoot), 'profile-data', 'tavern', 'card-diff')
  await mkdir(legacy, { recursive: true })
  const mirror = path.join(legacy, 'settings.json')
  const saved = JSON.stringify({ v: 1, recording: false })
  await writeFile(mirror, saved)
  await start()
  assert.equal(await readFile(mirror, 'utf8'), saved)
})

test('注册中途失败释放订阅和已注册的处理器，重试只有一位采集者', async t => {
  const { host, start } = await fixture(t)
  const release = host.tavern.handle(HANDLERS.timeline, () => {})
  await assert.rejects(start(), /已被注册/)
  release()
  assert.equal(host.notifyCount(), 0)
  await start()
  assert.equal(host.notifyCount(), 1)
  assert.equal((await host.call(HANDLERS.overview)).coexistence, undefined)
})

test('独立书先建基线，首次写入在未打开面板时也能通过监听记下，交接与重启不重复', async t => {
  const { dataRoot, dir, start, disposers } = await fixture(t)
  const folder = path.join(dataRoot, 'resources', 'worldbooks')
  const file = path.join(folder, 'book.json')
  const key = 'wb:worldbooks/book.json'
  await mkdir(folder, { recursive: true })
  await writeFile(file, JSON.stringify({ name: 'old', entries: [] }))
  await start()
  await writeFile(file, JSON.stringify({ name: 'new', entries: [] }))
  const inspect = async () => {
    const peer = await joinHistory({ dir, role: 'workshop', version: 1, open() { assert.fail('独立插件已经启动') } })
    try {
      await peer.run(({ store }) => {
        assert.equal(store.timeline(key).total, 1)
        assert.equal(store.state(key).body.name, 'new')
      })
    } finally { await peer.close() }
  }
  await inspect()
  await disposers.pop()()
  await start()
  await inspect()
})

for (const version of [1, 2]) test('双插件共享同一条手动历史，卸载、重新采集和重启不重记，协议 ' + version, async t => {
  const { dir, host, card, start, dataRoot, disposers } = await fixture(t)
  await start()
  const peer = await joinHistory({ dir, role: 'workshop', version,
    open: () => openHistoryRuntime({ dataRoot, tavern: host.tavern }),
  })
  t.after(() => peer.close())
  const beforeSnapshot = host.snapshot(card)
  await host.setField(card, '/data/description', 'manual')
  const event = { resourceKey: 'card:' + card, target: { kind: 'card', scope: 'card', cardPath: card },
    txId: 'shared-tx', opId: 'shared-op', seq: 1, actor: 'user-manual', origin: 'user-manual', phase: 'published', timestamp: Date.now(),
    beforeSnapshot, afterSnapshot: host.snapshot(card), afterRevision: host.revision(card),
    beforeHash: 'sha256:164473966f26270c25bcb33dd97fcaa86d9e20b53857e49ed72020f19f2cfd36',
    afterHash: 'sha256:6aeee769a61d32964ec6a842b884b74273073c818241ccdb95555f209c0fcd7d' }
  await peer.run(async ({ store }) => {
    assert.equal((await store.ingest(event)).status, 'accepted')
    assert.equal((await store.ingest(event)).status, 'duplicate')
    assert.equal(store.bodyAt(card, 0).body.description, 'before')
    assert.equal(store.bodyAt(card, 1).body.description, 'manual')
  })
  await peer.close()
  await host.repeatNotification(card)
  await disposers.pop()()
  await start()
  const timeline = await host.call(HANDLERS.timeline, { card })
  assert.equal(timeline.total, 1)
  assert.equal(timeline.entries[0].origin, 'manual')
  assert.equal(timeline.entries[0].txId, event.txId)
})

test('并发采集不同卡片时自己的索引替换不会触发异写冻结', async t => {
  const { dataRoot, host } = await fixture(t)
  const { store } = await openHistoryRuntime({ dataRoot, tavern: host.tavern })
  await Promise.all(Array.from({ length: 8 }, async (_, i) => {
    const card = 'cards/' + i + '.json'
    for (let revision = 0; revision < 4; revision++) {
      await store.setBaseline(card, { revision, body: { name: String(revision) } }, 'manual')
    }
  }))
  assert.equal(store.frozen, false)
  const reopened = await openHistoryRuntime({ dataRoot, tavern: host.tavern })
  for (let i = 0; i < 8; i++) assert.equal(reopened.store.state('cards/' + i + '.json').body.name, '3')
})

test('单进程并发 setBaseline 与 settleFormat/setRecording 不误冻且不死锁', async t => {
  const { dataRoot, host } = await fixture(t)
  const { store } = await openHistoryRuntime({ dataRoot, tavern: host.tavern })
  let done = false
  const baselines = (async () => {
    try {
      for (let i = 0; i < 25; i++) {
        await store.setBaseline('cards/race.json', { revision: i, body: { name: 'v' + i } }, 'manual')
      }
    } finally {
      done = true
    }
  })()
  const probes = (async () => {
    for (let i = 0; !done && i < 2000; i++) {
      assert.equal(await store.settleFormat(), false)
    }
  })()
  const toggles = (async () => {
    let on = true
    for (let i = 0; !done && i < 200; i++) {
      on = !on
      const saved = await store.setRecording(on)
      assert.equal(saved.persisted, true, saved.error || 'setRecording should persist')
    }
    const final = await store.setRecording(true)
    assert.equal(final.persisted, true)
  })()
  await Promise.all([baselines, probes, toggles])
  assert.equal(store.frozen, false)
  const reopened = await openHistoryRuntime({ dataRoot, tavern: host.tavern })
  assert.equal(reopened.store.state('cards/race.json').body.name, 'v24')
  assert.equal(reopened.store.settings().recording, true)
})

for (const schemaVersion of [2, 999]) test('第二写者替换索引后，下一笔写前冻结并保留分片，格式 ' + schemaVersion, async t => {
  const { dir, dataRoot, host, card } = await fixture(t)
  const { store } = await openHistoryRuntime({ dataRoot, tavern: host.tavern })
  const shot = { revision: 1, body: { name: 'A' } }
  await store.setBaseline(card, shot, 'first-capture')
  const log = path.join(dir, 'history', shardOf(card), 'log.jsonl')
  const original = await readFile(log)
  const index = path.join(dir, 'index.json')
  const other = JSON.stringify({ schemaVersion, cards: {}, updatedAt: 42 })
  await writeFile(index, other)
  await assert.rejects(store.setBaseline(card, { ...shot, revision: 2 }, 'manual'))
  assert.equal(store.frozen, true)
  assert.deepEqual(await readFile(log), original)
  assert.equal(await readFile(index, 'utf8'), other)
})

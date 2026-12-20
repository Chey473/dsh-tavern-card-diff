import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { apply } from '../lib/index.mjs'
import { createFakeHost } from './fake-tavern.mjs'

const source = '/synthetic/source.json', target = '/synthetic/target.json'
const card = description => ({ name: description, description })
const rpc = (host, name, args) => host.call('card-diff:' + name, args)
const timeline = (host, card) => rpc(host, 'timeline', { card })
const setup = run => async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'card-history-management-'))
  const host = createFakeHost({ dir }).addCard(source, card('原卡')).addCard(target, card('目标卡'))
  const disposers = []
  const start = () => apply({ tavern: host.tavern, effect(fn) { disposers.push(fn()) } }, { dataDir: dir, notifyWindowMs: 60_000 })
  const stop = () => { for (const dispose of disposers.splice(0).reverse()) dispose?.() }
  try {
    await start()
    await host.setField(source, '/description', '已有历史')
    assert.equal((await timeline(host, source)).total, 1)
    await run(host, { start, stop })
  } finally { stop(); await rm(dir, { recursive: true, force: true }) }
}

test('只删除手选孤立历史，重新出现或卡库读取失败时拒绝', setup(async (host, { start, stop }) => {
  const remove = () => rpc(host, 'delete-orphan', { charId: source })
  await assert.rejects(remove(), /孤立/)
  host.removeCard(source)
  await rpc(host, 'overview')
  const list = host.tavern.listCards
  host.tavern.listCards = async () => null
  try { await assert.rejects(remove(), /卡库/) } finally { host.tavern.listCards = list }
  assert.equal((await timeline(host, source)).total, 1)
  await remove()
  assert.equal((await timeline(host, source)).total, 0)
  stop(); await start()
  assert.equal((await timeline(host, source)).total, 0)
  assert.deepEqual(host.snapshot(target), card('目标卡'))
}))

test('删除排队期间源卡重新出现时，保留原历史', setup(async (host, { start, stop }) => {
  host.removeCard(source)
  const save = host.tavern.savePluginData
  const entered = Promise.withResolvers(), gate = Promise.withResolvers()
  host.tavern.savePluginData = async args => {
    if (args.data.cards[target]?.baseline?.origin === 'reset') {
      entered.resolve()
      await gate.promise
    }
    return save(args)
  }
  const clear = rpc(host, 'clear-history', { charId: target, confirm: true })
  await Promise.race([entered.promise, clear.then(() => { throw new Error('没有观察到索引写入') })])
  const remove = rpc(host, 'delete-orphan', { charId: source })
  const rejected = assert.rejects(remove, /孤立/)
  try {
    await new Promise(resolve => setImmediate(resolve))
    host.addCard(source, card('原卡')).setField(source, '/description', '已有历史')
  } finally { gate.resolve() }
  await clear
  await rejected
  stop(); await start()
  assert.equal((await timeline(host, source)).total, 1)
}))

test('删除写索引期间源卡重新出现时，保留原历史', setup(async (host, { start, stop }) => {
  host.removeCard(source)
  const save = host.tavern.savePluginData
  let restored = false
  host.tavern.savePluginData = async args => {
    if (!restored && !args.data.cards[source]) {
      restored = true
      host.addCard(source, { ...card('原卡'), description: '已有历史' })
    }
    return save(args)
  }
  await assert.rejects(rpc(host, 'delete-orphan', { charId: source }), /孤立/)
  stop(); await start()
  assert.equal((await timeline(host, source)).total, 1)
}))

for (const stage of ['排队', '提交']) test('迁移' + stage + '期间源卡重新出现时拒绝', setup(async (host, { start, stop }) => {
  host.removeCard(source)
  const blockerId = '/synthetic/blocker.json'
  host.addCard(blockerId, card('排队用卡'))
  const save = host.tavern.savePluginData
  const gate = Promise.withResolvers(), entered = Promise.withResolvers()
  let blocked = false
  host.tavern.savePluginData = async args => {
    if (!blocked && stage === '排队' && args.data.cards[blockerId]?.baseline?.origin === 'reset') {
      blocked = true
      entered.resolve()
      await gate.promise
    }
    return save(args)
  }
  const list = host.tavern.listCards
  let reads = 0
  if (stage === '提交') host.tavern.listCards = async (...args) => {
    if (++reads === 3) { // RPC 入口、出队、提交前最终复核
      entered.resolve()
      await gate.promise
    }
    return list(...args)
  }
  const blocker = stage === '排队' && rpc(host, 'clear-history', { charId: blockerId, confirm: true })
  if (blocker) await Promise.race([entered.promise, blocker.then(() => { throw new Error('没有观察到阻塞写入') })])
  const move = rpc(host, 'rebind-orphan', { charId: source, targetCharId: target })
  const rejected = assert.rejects(move, /孤立/)
  try {
    await Promise.race([entered.promise, move.then(() => { throw new Error('没有观察到索引写入') })])
    if (blocker) await new Promise(resolve => setImmediate(resolve))
    host.addCard(source, { ...card('原卡'), description: '已有历史' })
  } finally { gate.resolve() }
  await blocker
  await rejected
  host.tavern.listCards = list
  stop(); await start()
  assert.equal((await timeline(host, source)).total, 1)
  assert.equal((await timeline(host, target)).total, 0)
}))

test('迁移拒绝待落盘与已有历史，成功后原链消失且写入接续目标工作版', setup(async (host, { start, stop }) => {
  const move = () => rpc(host, 'rebind-orphan', { charId: source, targetCharId: target })
  host.removeCard(source)
  await rpc(host, 'overview')
  await host.setField(target, '/description', '待落盘')
  await assert.rejects(move(), /待落盘/)
  assert.equal((await timeline(host, target)).total, 1)
  await assert.rejects(move(), /历史|记录/)
  assert.equal((await timeline(host, source)).total, 1)
  const fresh = '/synthetic/fresh.json'
  host.addCard(fresh, card('不同工作版'))
  await rpc(host, 'rebind-orphan', { charId: source, targetCharId: fresh })
  assert.equal((await timeline(host, source)).total, 0)
  assert.deepEqual(host.snapshot(fresh), card('不同工作版'))
  stop(); await start()
  const before = await timeline(host, fresh)
  assert.ok(before.total >= 1)
  await host.setField(fresh, '/description', '迁移后的编辑')
  const after = await timeline(host, fresh)
  assert.equal(after.total, before.total + 1)
  const record = await rpc(host, 'value', { card: fresh, seq: Math.max(...after.entries.map(entry => entry.seq)), path: '/description', side: 'from' })
  assert.match(JSON.stringify(record), /不同工作版/)
  assert.equal(host.calls.includes('updateCardRaw'), false)
}))


test('迁移最终复核期间目标有新保存时，拒绝迁移并保留双方历史', setup(async (host, { start, stop }) => {
  host.removeCard(source)
  const list = host.tavern.listCards
  const entered = Promise.withResolvers(), gate = Promise.withResolvers()
  let reads = 0
  host.tavern.listCards = async (...args) => {
    if (++reads === 3) {
      entered.resolve()
      await gate.promise
    }
    return list(...args)
  }
  const move = rpc(host, 'rebind-orphan', { charId: source, targetCharId: target })
  await Promise.race([entered.promise, move.then(() => { throw new Error('没有观察到迁移最终复核') })])
  const rejected = assert.rejects(move, /目标工作版已变化/)
  try { await host.setField(target, '/description', '迁移期间新增保存') }
  finally { gate.resolve() }
  await rejected
  assert.equal((await timeline(host, source)).total, 1)
  assert.equal((await timeline(host, target)).total, 1)
  stop(); await start()
  assert.equal((await timeline(host, source)).total, 1)
  const result = await timeline(host, target)
  assert.equal(result.total, 1)
  assert.equal(result.inheritedFrom, null)
  const args = { card: target, seq: result.entries[0].seq, path: '/description' }
  assert.match(JSON.stringify(await rpc(host, 'value', { ...args, side: 'from' })), /目标卡/)
  assert.match(JSON.stringify(await rpc(host, 'value', { ...args, side: 'to' })), /迁移期间新增保存/)
}))

test('清除以稳定快照为界：写索引期间的新保存仍会记录', setup(async host => {
  const save = host.tavern.savePluginData
  let started, release
  const entered = new Promise(resolve => { started = resolve })
  const gate = new Promise(resolve => { release = resolve })
  let blocked = false
  host.tavern.savePluginData = async args => {
    if (!blocked && args.data.cards[source]?.baseline?.origin === 'reset') {
      blocked = true
      started()
      await gate
    }
    return save(args)
  }
  await host.setField(source, '/description', '清除前保存')
  const clear = rpc(host, 'clear-history', { charId: source, confirm: true })
  await Promise.race([entered, clear.then(() => { throw new Error('没有观察到清除写入') })])
  let saveAfter
  try { saveAfter = host.setField(source, '/description', '清除切点后保存') }
  finally { release() }
  await clear
  await saveAfter
  const result = await timeline(host, source)
  assert.equal(result.total, 1)
  const args = { card: source, seq: result.entries[0].seq, path: '/description' }
  assert.match(JSON.stringify(await rpc(host, 'value', { ...args, side: 'from' })), /清除前保存/)
  assert.match(JSON.stringify(await rpc(host, 'value', { ...args, side: 'to' })), /清除切点后保存/)
}))

test('清除包括确认后新增记录和窗口，后续存卡从执行时工作版开始', setup(async host => {
  const clear = confirm => rpc(host, 'clear-history', { charId: source, confirm })
  await assert.rejects(clear(false), /确认/)
  assert.equal((await timeline(host, source)).total, 1)
  await host.setField(source, '/description', '确认期间新增历史')
  assert.equal((await timeline(host, source)).total, 2)
  await host.setField(source, '/description', '执行时工作版')
  const readSummary = () => rpc(host, 'overview', { summaryOnly: true })
  assert.equal((await readSummary()).cards.find(row => row.card === source).pending, 1)
  await clear(true)
  assert.equal((await timeline(host, source)).total, 0)
  assert.equal((await readSummary()).cards.find(row => row.card === source).pending, 0)
  assert.equal((await rpc(host, 'settings')).recording, true)
  await host.setField(source, '/description', '清除后编辑')
  const after = await timeline(host, source)
  assert.equal(after.total, 1)
  assert.match(JSON.stringify(await rpc(host, 'value', { card: source, seq: after.entries[0].seq, path: '/description', side: 'from' })), /执行时工作版/)
  await rpc(host, 'settings', { recording: false })
  await clear(true)
  assert.equal((await rpc(host, 'settings')).recording, false)
  assert.equal((await timeline(host, source)).total, 0)
  assert.equal(host.calls.includes('updateCardRaw'), false)
}))

test('批量清理遇到待写窗口时跳过且不冲刷历史', setup(async host => {
  await host.setField(target, '/description', '待写但尚未落盘')
  const result = await rpc(host, 'bulk-delete-empty', { confirm: true })
  assert.equal(result.deleted.includes(target), false)
  assert.ok(result.skipped.some(item => item.card === target && /待写/.test(item.reason)))
  const index = await host.tavern.readPluginData()
  assert.equal(index.cards[target], undefined)
}))

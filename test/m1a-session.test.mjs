import test from 'node:test'
import assert from 'node:assert/strict'
import { joinHistory } from '../lib/history-session.mjs'
const second = await import('../lib/history-session.mjs?other-plugin')

for (const [first, next] of [[1, 2], [2, 1], [1, 1]]) {
  test('同目录 ' + first + ' → ' + next + ' 共享单写者并在卸载后交接', async t => {
    const dir = 'history-test-' + first + '-' + next
    const events = []
    let active = 0
    function member(id, version) {
      return { dir, version, role: id,
        async open() {
          assert.equal(active++, 0)
          events.push('open ' + id)
          return { id, close() { active--; events.push('close ' + id) } }
        },
      }
    }
    const a = await joinHistory(member('diff', first))
    t.after(() => a.close())
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    const writing = a.run(async value => {
      entered.resolve()
      await release.promise
      assert.equal(value.id, 'diff')
      events.push('written')
    })
    await entered.promise
    const pending = second.joinHistory(member('workshop', next))
    release.resolve()
    const [, b] = await Promise.all([writing, pending])
    t.after(() => b.close())
    const [leader, follower] = next > first ? [b, a] : [a, b]
    assert.ok(leader.isLeader)
    assert.equal(follower.isLeader, false)
    assert.equal(await a.run(value => value), await b.run(value => value))
    assert.deepEqual(events.slice(0, 2), ['open diff', 'written'])
    assert.equal([a.notice(), b.notice(), a.notice(), b.notice()].filter(Boolean).length, 1)
    const order = []
    await Promise.all([a.run(async () => { order.push(1); await new Promise(r => setImmediate(r)); order.push(2) }), b.run(() => order.push(3))])
    assert.deepEqual(order, [1, 2, 3])
    await leader.close()
    assert.ok(follower.isLeader)
    await assert.rejects(leader.run(() => assert.fail()), /卸载/)
    assert.equal(await follower.run(value => value.id), follower === a ? 'diff' : 'workshop')
    await follower.close()
    assert.equal(active, 0)
  })
}

test('新版本初始化失败后保留原写者，单条失败不阻断队列', async t => {
  const dir = 'history-test-failed'
  const a = await joinHistory({ dir, role: 'diff', version: 1, open: () => ({ value: 1 }) })
  t.after(() => a.close())
  await assert.rejects(second.joinHistory({ dir, role: 'workshop', version: 2, open() { throw Error('EIO') } }), /EIO/)
  assert.equal(a.isLeader, true)
  assert.equal(a.notice(), null)
  await assert.rejects(a.run(() => { throw Error('write') }), /write/)
  assert.equal(await a.run(store => store.value), 1)
})

test('卸载交接打开失败时不复活已卸载成员，后续新成员可以接管', async t => {
  const dir = 'history-test-reopen'
  let broken = false, resurrected = false
  const a = await joinHistory({ dir, role: 'diff', version: 1, open() {
    if (broken) throw Error('EIO')
    return { id: 'a' }
  } })
  t.after(() => a.close())
  const b = await second.joinHistory({ dir, role: 'workshop', version: 3, open() {
    if (broken) resurrected = true
    return { id: 'b' }
  } })
  broken = true
  await assert.rejects(b.close(), /EIO/)
  await assert.rejects(a.run(() => assert.fail('未重新打开时不可派发操作')), /不可用/)
  const c = await second.joinHistory({ dir, version: 2, role: 'workshop', open: () => ({ id: 'c' }) })
  t.after(() => { broken = false; return c.close() })
  assert.equal(resurrected, false)
  assert.equal(await a.run(runtime => runtime.id), 'c')
})

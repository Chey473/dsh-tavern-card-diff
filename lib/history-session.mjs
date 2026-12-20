// 两份独立打包的模块也要看到同一个队列。只协调同一 Node 进程。
import path from 'node:path'

const registry = Symbol.for('dsh-tavern.card-history.sessions')
const sessions = globalThis[registry] ??= new Map()

// 选主、切换实现和操作共享同一条队列，交接不越过正在执行的写入。
export async function joinHistory({ dir, version, role, open, attach }) {
  if (!dir || !Number.isSafeInteger(version) || version < 1 || typeof open !== 'function') {
    throw new TypeError('需要历史目录、正整数协议版本和存储入口')
  }
  const absolute = path.resolve(dir)
  const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute
  const group = sessions.get(key) ?? { members: [], tail: Promise.resolve(), refs: 0 }
  sessions.set(key, group)
  group.refs++
  const member = { version, role, open, attach }
  const enqueue = task => {
    const result = group.tail.then(task)
    group.tail = result.catch(() => {})
    return result
  }
  function release() {
    if (!--group.refs) sessions.delete(key)
  }
  async function elect(members) {
    const leader = members.reduce((best, m) => !best || m.version > best.version ? m : best, null)
    const previous = group.members
    group.members = members
    group.ready = false
    let failure
    for (const m of previous) {
      const stop = m.stop
      m.stop = null
      try { await stop?.() } catch (error) { failure ??= error }
    }
    if (group.leader !== leader || failure) {
      const runtime = group.runtime
      group.leader = null
      group.runtime = null
      await runtime?.close?.()
      if (failure) throw failure
      if (leader) {
        group.runtime = await leader.open()
        group.leader = leader
      }
    }
    const coordinated = members.some(m => m.role === 'workshop')
    for (const m of members) m.stop = await m.attach?.(group.runtime, { coordinated, leader: m === leader })
    group.ready = true
  }
  try {
    await enqueue(async () => {
      const previous = group.members
      try { await elect([...previous, member]) }
      catch (error) { await elect(previous); throw error }
    })
  } catch (error) { release(); throw error }

  let closing
  return {
    get isLeader() { return !closing && group.leader === member },
    notice() {
      if (closing || group.notified || group.members.length < 2) return null
      group.notified = true
      return { message: '制卡工作台与改卡历史已共用一份记录。' }
    },
    run(work) {
      if (closing) return Promise.reject(new Error('历史插件已卸载'))
      return enqueue(() => {
        if (!group.ready) throw new Error('历史存储暂不可用，请重新加载插件')
        return work(group.runtime)
      })
    },
    close() {
      return closing ??= enqueue(() => elect(group.members.filter(m => m !== member))).finally(release)
    },
  }
}

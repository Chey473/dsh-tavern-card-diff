// 采集：1.5 秒静默窗口合并同卡通知，读前后比对版本令牌，追加与冲刷串行。
import { bodyOf, diffBodies } from './diff.mjs'

const messageOf = error => String((error && error.message) || error).slice(0, 400)

/**
 * 卡库列表的唯一读取边界：只有回真数组才算读到。
 * 成功但形状不对（null / undefined / 对象）与抛错是同一件事——「这一次没读到卡库」。
 * 少了这条，调用方拿到的「空」会被当成「卡全被删了」：一张卡都不在，整库历史标孤立。
 */
export async function readLibrary(tavern) {
  try {
    const cards = await tavern.listCards()
    if (Array.isArray(cards)) return { cards, failure: '' }
    return { cards: [], failure: 'listCards 的返回不是数组（' + (cards === null ? 'null' : typeof cards) + '）' }
  } catch (error) {
    return { cards: [], failure: messageOf(error) }
  }
}

/**
 * @param {object} options
 * @param {object} options.tavern Tavern 公开卡库能力
 * @param {object} options.store 历史存储
 */
export function createCollector({ tavern, store, windowMs = 1500, logger }) {
  const windows = new Map()
  const queues = new Map()
  let closed = false

  const warn = message => { try { logger?.warn?.(message) } catch {} }

  function enqueue(card, work) {
    const previous = queues.get(card) || Promise.resolve()
    const next = previous.catch(() => {}).then(work)
    queues.set(card, next.catch(() => {}))
    return next
  }

  /** 读卡前后两次取版本令牌；不一致时重读一次，仍不一致就标出采集间隔。 */
  async function capture(card) {
    let revision = await tavern.cardRevision({ card })
    let raw = await tavern.readCardRaw({ card })
    let after = await tavern.cardRevision({ card })
    let unstable = revision !== after
    if (unstable) {
      revision = await tavern.cardRevision({ card })
      raw = await tavern.readCardRaw({ card })
      after = await tavern.cardRevision({ card })
      unstable = revision !== after
    }
    return { body: bodyOf(raw), revision: unstable ? after : revision, unstable }
  }

  function arm(card, window) {
    // 冲刷出的异常已由 flush 自己写进 store（面板首屏可见），这里只补一条日志，不重复写。
    window.timer = setTimeout(() => {
      void flush(card).catch(error => warn('记录失败：' + messageOf(error)))
    }, windowMs)
    window.timer.unref?.()
  }

  function notify(payload) {
    if (closed) return
    const card = payload?.card
    if (!card) return
    const existing = windows.get(card)
    if (existing) {
      existing.notifications += 1
      clearTimeout(existing.timer)
      arm(card, existing)
      return
    }
    const window = { notifications: 1, timer: null }
    windows.set(card, window)
    arm(card, window)
  }

  function flush(card) {
    return enqueue(card, async () => {
      const window = windows.get(card)
      if (!window) return null
      windows.delete(card)
      clearTimeout(window.timer)
      if (closed) return null
      const notifications = window.notifications
      let shot
      try { shot = await capture(card) } catch (error) {
        if (error?.code === 'TAVERN_PLUGIN_NOT_FOUND') return null
        store.fail('capture', error)
        warn('采集失败：' + messageOf(error))
        return null
      }
      const meta = { notifications, unstable: shot.unstable, origin: 'observe' }
      // 这张卡上还有更早的未落盘观察：先补写；磁盘仍写不进才把新观察排在它们后面（顺序不许倒）。
      // 先补再排还有一个用处：队列满时不会因为「随手塞一条」把别人的待写挤掉。
      if (store.pendingOf(card)) {
        await store.drain(card)
        if (store.pendingOf(card)) { store.queue(card, shot, meta); return null }
      }
      try {
        const previous = store.state(card)
        // 前态不可用（首见、或上一条是坏行）时不能拿「无前态」当基线：那会把伪增量写成真改动。
        // 撕裂后重新锚定一条完整检查点，缺口留给面板显示。
        if (!previous || store.needsAnchor(card)) {
          if (!store.known(card)) await store.setBaseline(card, shot, 'first-capture')
          else await store.recover(card, shot)
          return null
        }
        const { changes } = diffBodies(previous.body, shot.body)
        if (!changes.length && !shot.unstable) {
          store.adopt(card, shot)
          return null
        }
        // 缺口由 append 按这条记录自己的不稳定标记记（store 里只此一处），这里不再补第二次：
        // 活进程与重启重放因此给出同一份缺口，同一条记录不会记两遍。
        return await store.append(card, {
          changes, revision: shot.revision, notifications, unstable: shot.unstable,
          body: shot.body, from: previous.body, origin: 'observe',
        })
      } catch (error) {
        // 写入链路失败：错误进 store，历史不静默残缺；这次观察进待写队列，恢复后按序补写。
        store.fail('append', error)
        store.queue(card, shot, meta)
        throw error
      }
    })
  }

  /** 读前冲刷：把该卡的窗口提前合并，并等已经排队的写入落定。 */
  async function flushCard(card) {
    if (closed) return
    if (store.pendingOf(card)) await store.drain(card)
    if (windows.has(card)) { await flush(card); return }
    await (queues.get(card) || Promise.resolve()).catch(() => {})
  }

  async function start() {
    const { cards, failure } = await readLibrary(tavern)
    if (failure) {
      store.fail('capture', new Error(failure))
      return
    }
    for (const item of cards) {
      const card = item?.id
      if (!card) continue
      store.setName(card, item.name)
      // 这张卡重启前还有没落盘的观察：先补写，补写不成就不在它后面排新的（顺序不许倒）。
      if (store.pendingOf(card)) {
        const placed = await store.drain(card)
        if (placed.left) continue
      }
      let shot = null
      try {
        // 前态不可用：从未有过历史就首采基线；有历史但被撕裂过就补一条完整检查点重新锚定，
        // 不能拿「无前态」当首采基线——那会抹掉已有历史并把伪增量写成真改动。
        if (!store.state(card)) {
          shot = await capture(card)
          if (store.known(card)) await store.recover(card, shot)
          else await store.setBaseline(card, shot, 'first-capture')
          continue
        }
        // 已有历史：核对当前版本。离线期间动过的不补造中间版本，只记一条带间隔标记的观察。
        // 版本令牌相等不能当「内容没变」：磁盘外部写盘、导入、另存副本都不 bump revision，
        // 停用期间改过的正文只有比内容才看得见（README「写前无条件核对已审阅值」同一条理由）。
        shot = await capture(card)
        if (store.needsAnchor(card)) { await store.recover(card, shot); continue }
        const previous = store.state(card)
        // 先按序列化字面比一次：重启时绝大多数卡没变，这一步比构造整份改动便宜得多，
        // 只有真的变了才值得去 diff（结论与下面完全一致，不是另一条判定）。
        if (!shot.unstable && JSON.stringify(previous.body) === JSON.stringify(shot.body)) { store.adopt(card, shot); continue }
        const { changes } = diffBodies(previous.body, shot.body)
        if (!changes.length && !shot.unstable) { store.adopt(card, shot); continue }
        // 缺口由 append 按这条记录自己的出处记（resume 记 resume、其余记 unstable）：
        // 活进程与重启重放因此给出同一份缺口，不在两处各补一条。
        await store.append(card, {
          changes, revision: shot.revision, notifications: 0, unstable: true,
          body: shot.body, from: previous.body, origin: 'resume',
        })
      } catch (error) {
        if (error?.code === 'TAVERN_PLUGIN_NOT_FOUND') continue
        store.fail('capture', error)
        if (shot) store.queue(card, shot, { notifications: 0, unstable: true, origin: 'resume' })
      }
    }
  }

  /** 把一段工作排进该卡的串行队列（恢复的写入与追加记录必须同序，不能被读前冲刷插进去）。 */
  function run(card, work) {
    return enqueue(card, work)
  }

  /**
   * 注册通知；返回取消函数。插件自己也留一份：全局开关关掉时要真的退订，
   * 不能只靠「回调进来后什么都不做」——那仍然会占着每个通知。
   */
  let disposeListen = null
  function listen() {
    if (disposeListen) return disposeListen
    const dispose = tavern.onCardChanged(payload => {
      try { notify(payload) } catch (error) { store.setError('通知处理失败：' + messageOf(error)) }
    })
    disposeListen = () => {
      try { dispose?.() } catch (error) { warn('退订失败：' + messageOf(error)) }
      disposeListen = null
    }
    return disposeListen
  }

  /** 关掉记录：退订、弃掉未到期的窗口。已经落盘的历史一条不动。 */
  function pause() {
    closed = true
    for (const window of windows.values()) clearTimeout(window.timer)
    windows.clear()
    disposeListen?.()
  }

  /**
   * 重新开启：先订回通知，再走一次启动校验（与重启同一条路径）。
   * 关闭期间的多次写入只体现为一条带间隔标记的观察——不补造中间版本，也不把关闭期的终态当成实时改动。
   */
  async function resume() {
    closed = false
    listen()
    await start()
  }

  function stop() {
    closed = true
    for (const window of windows.values()) clearTimeout(window.timer)
    windows.clear()
    disposeListen?.()
  }

  return { start, listen, stop, pause, resume, flushCard, run, get paused() { return closed } }
}
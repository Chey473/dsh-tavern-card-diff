// 通知后尽早采集；不相交的有效变化按滑动静默窗口合并，提交与冲刷按卡串行。
import { bodyOf, BOOK_KEYS, diffBodies, identityKeyOf } from './diff.mjs'
import { tokensOf } from './pointer.mjs'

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
export function createCollector({ tavern, store, windowMs = 30_000, logger, remember, onNewCard }) {
  const windows = new Map()
  const observations = new Map()
  const observedNames = new Map()
  const queuedBaselines = new Set()
  const queues = new Map()
  const gaps = new Set()
  let closed = false
  let epoch = 0

  const warn = message => { try { logger?.warn?.(message) } catch {} }

  function enqueue(card, work) {
    const previous = queues.get(card) || Promise.resolve()
    const next = previous.catch(() => {}).then(work)
    queues.set(card, next.catch(() => {}))
    return next
  }

  /** 读卡前后两次取版本令牌；不一致时重读一次，仍不一致就标出采集间隔。 */
  async function capture(card) {
    if (remember) await remember(card)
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

  async function restoreQueuedBaseline(card) {
    if (!queuedBaselines.has(card) || store.known(card)) return true
    const observed = observations.get(card)
    if (!observed) return true
    try {
      await store.setBaseline(card, observed, 'first-capture')
      if (observedNames.get(card)) store.setName(card, observedNames.get(card))
      queuedBaselines.delete(card)
      return true
    } catch (error) {
      store.fail('append', error)
      return false
    }
  }

  function unitsOf(changes, from, to) {
    const keys = new Map()
    return changes.flatMap(change => {
      const tokens = tokensOf(change.path)
      const [book, entries, index] = tokens
      if (!BOOK_KEYS.includes(book) || entries !== 'entries') return [tokens]
      const group = tokens.slice(0, 2)
      const before = from[book]?.entries, after = to[book]?.entries
      if (!Array.isArray(before) || !Array.isArray(after)) return [tokens.slice(0, 3)]
      if (!keys.has(book)) {
        const left = identityKeyOf(before), right = identityKeyOf(after)
        keys.set(book, !before.length ? right : !after.length || left === right ? left : null)
      }
      const key = keys.get(book)
      // 身份不可靠或结构明细不全时按整组保守分窗，不拿位移后的下标比较。
      if (!key) return [group]
      const unit = id => [...group, JSON.stringify([key, String(id)])]
      if (change.structural && change.items.length === change.itemsTotal
        && change.items.every(item => item.identity?.kind === key)) {
        return change.items.map(item => unit(item.identity.value))
      }
      if (index === undefined) return [group]
      return [...new Set([before[index]?.[key], after[index]?.[key]].filter(id => id !== undefined))]
        .map(unit)
    })
  }

  const overlaps = (a, b) => (a.length <= b.length ? a : b).every((token, i) => token === (a.length <= b.length ? b : a)[i])

  function arm(card, window) {
    clearTimeout(window.timer)
    const timer = setTimeout(() => {
      void enqueue(card, () => windows.get(card)?.timer === timer ? flush(card) : null)
        .catch(error => warn('记录失败：' + messageOf(error)))
    }, Math.max(0, window.at + windowMs - performance.now()))
    timer.unref?.()
    window.timer = timer
  }

  function notify(payload) {
    if (closed || !payload?.card) return
    const { card, revision } = payload
    const at = performance.now()
    const generation = epoch
    void enqueue(card, async () => {
      if (closed || generation !== epoch) return
      const window = windows.get(card)
      const observed = window?.shot ?? store.state(card) ?? observations.get(card)
      if (revision != null && revision === observed?.revision && !gaps.has(card)
        && !store.pendingOf(card) && !store.needsAnchor(card)) {
        if (window) window.notifications++
        return
      }
      let shot
      try {
        if (!store.known(card)) {
          // 新路径可能是刚改名的卡。先把已有内存观测的真实变化结算，
          // 让身份续链看到完整源历史，启动未修改资源仍不会因此落盘。
          for (const source of observations.keys()) {
            if (source !== card && windows.has(source)) await flushCard(source)
          }
          await onNewCard?.(card, flushCard)
        }
        shot = await capture(card)
      } catch (error) {
        if (closed || generation !== epoch || error?.code === 'TAVERN_PLUGIN_NOT_FOUND') return
        gaps.add(card)
        store.fail('capture', error)
        warn('采集失败：' + messageOf(error))
        return
      }
      if (closed || generation !== epoch) return
      // 通知与读取之间已越过该版本：只能记实际读到的正文，不把它冒充中间值。
      const missed = gaps.delete(card)
      const skippedVersion = revision != null && shot.revision !== revision
      if (!missed && !shot.unstable && store.hasPendingShot(card, shot)) return
      await restoreQueuedBaseline(card)
      if (store.pendingOf(card)) {
        await store.drain(card)
        if (closed || generation !== epoch) return
        if (store.pendingOf(card)) { store.queue(card, shot, { notifications: 1, unstable: shot.unstable }); return }
      }
      const previous = window?.shot ?? store.state(card) ?? observations.get(card)
      if (!previous || store.needsAnchor(card)) {
        // 新卡的首个通知没有可靠前态。先留在内存观测旁路，不能把通知与读取竞态伪造为缺口。
        // 之后第一次真实变化会用这份观测写入基线和增量。
        if (!previous && !store.known(card) && !store.pendingOf(card)) {
          observations.set(card, shot)
          return
        }
        shot.unstable ||= missed || skippedVersion
        await persist(card, shot, 1)
        return
      }
      const { changes } = diffBodies(previous.body, shot.body)
      if (!changes.length && !shot.unstable && !missed) {
        if (window) { window.notifications++; window.shot = { ...shot, unstable: window.shot.unstable } }
        else store.adopt(card, shot)
        return
      }
      const reliableRead = !shot.unstable && !missed
      shot.unstable ||= missed || skippedVersion
      const units = unitsOf(changes, previous.body, shot.body)
      if (window && (!reliableRead || at - window.at >= windowMs
        || units.some(unit => window.units.some(other => overlaps(unit, other))))) {
        await flush(card).catch(error => warn('记录失败：' + messageOf(error)))
        if (closed || generation !== epoch) return
      }
      if (!reliableRead || store.pendingOf(card)) { await persist(card, shot, 1); return }
      const batch = windows.get(card) ?? { units: [], notifications: 0, timer: null }
      shot.unstable ||= Boolean(batch.shot?.unstable)
      batch.shot = shot
      batch.at = at
      batch.units.push(...units)
      batch.notifications++
      windows.set(card, batch)
      arm(card, batch)
    }).catch(error => warn('记录失败：' + messageOf(error)))
  }

  async function persist(card, shot, notifications) {
    const meta = { notifications, unstable: shot.unstable, origin: 'observe' }
    if (queuedBaselines.has(card) && !store.known(card)) {
      try {
        const observed = observations.get(card)
        if (observed) {
          await store.setBaseline(card, observed, 'first-capture')
          if (observedNames.get(card)) store.setName(card, observedNames.get(card))
        }
        queuedBaselines.delete(card)
      } catch (error) {
        store.fail('append', error)
        store.queue(card, shot, meta)
        throw error
      }
    }
    if (store.pendingOf(card)) {
      await store.drain(card)
      if (store.pendingOf(card)) { store.queue(card, shot, meta); return null }
    }
    const state = store.state(card)
    const observed = observations.get(card)
    const previous = state ?? observed
    try {
      if (!previous || store.needsAnchor(card)) {
        if (!store.known(card)) {
          await store.setBaseline(card, shot, 'first-capture')
          if (observedNames.get(card)) store.setName(card, observedNames.get(card))
        } else await store.recover(card, shot)
        observations.set(card, shot)
        return null
      }
      const { changes } = diffBodies(previous.body, shot.body)
      if (!changes.length && !shot.unstable) {
        if (state) store.adopt(card, shot)
        observations.set(card, shot)
        return null
      }
      if (!state) {
        // 启动只保留内存观测。第一次真实变化先落观测时的基线，再落当前变化。
        await store.setBaseline(card, previous, 'first-capture')
        if (observedNames.get(card)) store.setName(card, observedNames.get(card))
        queuedBaselines.delete(card)
      }
      const result = await store.append(card, { ...meta, changes, revision: shot.revision, body: shot.body, from: previous.body })
      observations.set(card, shot)
      return result
    } catch (error) {
      store.fail('append', error)
      // 首次基线失败时，先排旧观测再排当前快照，恢复后才能保留真实 before。
      if (!state && observed && !store.known(card)) queuedBaselines.add(card)
      store.queue(card, shot, meta)
      throw error
    }
  }

  async function flush(card) {
    if (closed) return
    const window = windows.get(card)
    if (!window) {
      if (store.pendingOf(card)) await store.drain(card)
      return
    }
    windows.delete(card)
    clearTimeout(window.timer)
    await persist(card, window.shot, window.notifications)
  }

  /** 读前冲刷：等已收到的通知采集完成，再结算该卡当前窗口。 */
  async function flushCard(card) {
    if (!closed) {
      await restoreQueuedBaseline(card)
      await enqueue(card, () => flush(card))
    }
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
      observedNames.set(card, item.name)
      const existing = store.state(card)
      if (existing || store.known(card)) store.setName(card, item.name)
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
          else observations.set(card, shot)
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
    epoch++
    gaps.clear()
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

  // 只在历史事务提交后撤销对应的窗口，失败时仍可正常落盘。
  function discardWindow(card) {
    clearTimeout(windows.get(card)?.timer)
    windows.delete(card)
    gaps.delete(card)
  }

  // 交接先退订，再等所有已排队通知完成并结算，最后才释放存储。
  async function drainAndStop() {
    disposeListen?.()
    try {
      await Promise.all(queues.values())
      for (const card of windows.keys()) await flushCard(card)
    } finally { pause() }
  }

  return { start, listen, stop: pause, unsubscribe: () => disposeListen?.(), drainAndStop, pause, resume, flushCard, flush, discardWindow, capture, hasWindow: card => windows.has(card), run, get paused() { return closed } }
}

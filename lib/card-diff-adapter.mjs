// 独立插件适配层：共享核心保持工坊来源，本层只补旧布局探测与卡改名续链。
import { lstat, readFile, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { bodyOf } from './diff.mjs'
import { readCardIdentity } from './history-resources.mjs'


async function readWorldbookSnapshot(dataRoot, book) {
  const parts = typeof book === 'string' ? book.split('/') : []
  if (parts[0] !== 'worldbooks' || !book.endsWith('.json') || parts.some(part => !part || part === '.' || part === '..' || /[\\:\0]/.test(part))) {
    throw new Error('世界书路径无效')
  }
  const base = await realpath(path.join(dataRoot, 'resources'))
  const file = path.join(base, ...parts)
  if (await realpath(file) !== file) throw new Error('世界书路径不可用')
  const info = await lstat(file)
  if (!info.isFile()) throw new Error('世界书路径不可用')
  const body = JSON.parse(await readFile(file, 'utf8'))
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('世界书内容无效')
  return { body, revision: info.mtimeMs + ':' + info.size }
}

async function hasEntry(file) {
  try {
    const info = await lstat(file)
    if (info.isFile()) return true
    if (!info.isDirectory()) return false
    for (const name of await readdir(file)) if (await hasEntry(path.join(file, name))) return true
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  return false
}

export async function resolveLegacyDir(dataRoot, explicit) {
  if (explicit !== undefined) return explicit
  const root = path.resolve(dataRoot)
  const candidates = [path.join(root, 'card-diff'), path.join(path.dirname(root), 'card-diff'), path.join(path.dirname(path.dirname(root)), 'card-diff')]
  for (const candidate of candidates) {
    try {
      const info = await lstat(candidate)
      if (!info.isDirectory()) continue
      if (await lstat(path.join(candidate, 'settings.json')).then(item => item.isFile()).catch(error => { if (error.code === 'ENOENT') return false; throw error })) return candidate
      if (await hasEntry(path.join(candidate, 'history')) || await hasEntry(path.join(candidate, 'backups'))) return candidate
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  return candidates[0]
}

export async function createCardDiffTracker({ tracker, dataRoot, historyDir, store, tavern, ids: initialIds, clock = Date.now }) {
  if (!tracker) return tracker
  const ids = initialIds || new Map()
  const observedBooks = new Map()
  async function checkBook(book, force = false) {
    const previous = observedBooks.get(book)
    if (!force && previous && clock() - previous.checked < 30_000) return
    const current = await readWorldbookSnapshot(dataRoot, book)
    const key = 'wb:' + book
    if (!store.state(key)?.body && previous && !isDeepStrictEqual(previous.body, current.body)) {
      // 先写观测时的基线，再让共享追踪器用自己的旧观测追加当前版本。
      // 这样共享核心仍负责差异计算、节流和重放，适配层只负责首采延迟。
      await store.setBaseline(key, { body: previous.body, revision: previous.revision }, 'first-capture')
      await tracker.checkBook(book, true)
    } else {
      await tracker.checkBook(book, force)
    }
    const latest = await readWorldbookSnapshot(dataRoot, book)
    observedBooks.set(book, { ...latest, checked: clock() })
  }
  async function watchBooks(onChange) {
    const stop = await tracker.watchBooks(onChange)
    const dir = path.join(dataRoot, 'resources', 'worldbooks')
    const names = await readdir(dir).catch(error => { if (error.code !== 'ENOENT') throw error; return [] })
    for (const file of names) if (file.endsWith('.json')) await checkBook('worldbooks/' + file, true)
    return async flush => {
      await stop?.(false)
      if (flush) {
        for (const book of [...observedBooks.keys()]) await checkBook(book, true)
      }
    }
  }
  if (!initialIds) try {
    const index = JSON.parse(await readFile(path.join(historyDir, 'index.json'), 'utf8'))
    for (const [card, id] of Object.entries(index.cardIdentities || {})) if (typeof id === 'string' && id) ids.set(card, id)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }

  async function remember(card) {
    if (ids.has(card)) return
    await tracker.remember(card)
    const id = await readCardIdentity(dataRoot, card)
    if (id) ids.set(card, id)
  }

  async function reconcile(flush, target) {
    const ambiguous = []
    if (store.frozen || !store.settings().confirmed || !store.settings().recording || !ids.size) return { ambiguous }
    const cards = await tavern.listCards()
    if (!Array.isArray(cards) || cards.some(item => !item?.id)) throw new Error('卡库列表不可用')
    const present = new Set(cards.map(item => item.id))
    await store.syncLibrary(cards)
    const missing = [...ids].filter(([card]) => !present.has(card) && store.known(card))
    if (!missing.length) return { ambiguous }
    const fresh = cards.filter(({ id }) => !store.known(id) || store.isEmptyFirstCapture?.(id) || store.isRecoverableMoveTarget?.(id))
    if (!fresh.length) return { ambiguous }
    for (const { id: card } of cards) await remember(card)
    const sameLibrary = async () => {
      const current = await tavern.listCards()
      if (!Array.isArray(current) || current.length !== present.size || current.some(item => !present.has(item?.id))) throw new Error('卡库已变化，请重新核对')
      return current
    }
    for (const [source, id] of missing) {
      const matches = cards.filter(item => ids.get(item.id) === id)
      if (!matches.length) continue
      if (matches.length !== 1 || !fresh.some(item => item.id === matches[0].id)
        || missing.filter(pair => pair[1] === id).length !== 1) {
        ambiguous.push(source)
        continue
      }
      const { id: card, name } = matches[0]
      if (target && card !== target) continue
      // 改名通知可能与旧卡的观察窗口并发到达，先结算源卡再判断是否确有可迁移增量。
      await flush?.(source)
      const sourceState = store.summary().cards.find(item => item.card === source)
      if (!(sourceState?.entries > 0)
        || (!store.isEmptyFirstCapture?.(card) && !store.isRecoverableMoveTarget?.(card) && store.known(card))) {
        ambiguous.push(source)
        continue
      }
      const revision = await tavern.cardRevision({ card })
      const body = bodyOf(await tavern.readCardRaw({ card }))
      const verify = async () => {
        if (revision == null || revision !== await tavern.cardRevision({ card }) || id !== await readCardIdentity(dataRoot, card)) throw new Error('目标卡已变化，请重新核对')
      }
      await store.moveOrphan(card, source, sameLibrary, { revision, body, name }, verify)
      ids.delete(source)
    }
    return { ambiguous }
  }

  async function onNewCard(card, flush) {
    await remember(card)
    const id = ids.get(card)
    if (id && [...ids].some(([key, value]) => key !== card && value === id && store.known(key))) {
      const result = await reconcile(flush, card)
      if (result.ambiguous.length) store.setError('多张卡片身份相同，请手动绑定历史')
    }
  }

  return { ...tracker, remember, reconcile, onNewCard, checkBook, watchBooks }
}

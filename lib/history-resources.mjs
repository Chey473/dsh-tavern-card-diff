// 只读宿主工作副本。路径和身份均不作为写卡权限。
import { watch } from 'node:fs'
import { open, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { bodyOf, diffBodies } from './diff.mjs'

async function resource(root, id, kind) {
  const parts = typeof id === 'string' ? id.split('/') : []
  if (parts[0] !== kind || !id.endsWith('.json') || parts.some(p => !p || p === '.' || p === '..' || /[\\:\0]/.test(p))) {
    throw new Error('无效资源路径')
  }
  const base = await realpath(path.join(root, 'resources'))
  const file = path.join(base, ...parts)
  if (await realpath(file) !== file) throw new Error('资源路径不能经过链接')
  return open(file, 'r')
}

export async function readCardIdentity(root, card) {
  let file
  try {
    file = await resource(root, card, 'cards')
    const { size } = await file.stat()
    const tail = Buffer.alloc(Math.min(size, 4096))
    const { bytesRead } = await file.read(tail, 0, tail.length, size - tail.length)
    if (bytesRead !== tail.length) return null
    const text = tail.toString('utf8')
    let meta
    if (size > tail.length) {
      const head = Buffer.alloc(256)
      await file.read(head, 0, head.length, 0)
      const start = text.lastIndexOf('"meta"')
      if (start !== -1 && /^\s*\{\s*"kind"\s*:\s*"dsh-tavern-character-workspace"\s*,\s*"version"\s*:\s*1\s*,\s*"raw"\s*:\s*\{/.test(head.toString('utf8'))) {
        try { meta = JSON.parse('{' + text.slice(start)).meta } catch { /* 非标准顺序交给完整解析 */ }
      }
    }
    if (!meta) {
      const doc = JSON.parse(size === tail.length ? text : await file.readFile('utf8'))
      if (doc?.kind !== 'dsh-tavern-character-workspace' || doc.version !== 1 || !doc.raw || typeof doc.raw !== 'object' || Array.isArray(doc.raw)) return null
      meta = doc.meta
    }
    return typeof meta?.id === 'string' && meta.id.trim() ? meta.id : null
  } catch { return null }
  finally { await file?.close() }
}

export function createResourceTracker({ dataRoot, store, tavern, ids, clock = Date.now }) {
  const books = new Map()
  const writable = () => !store.frozen && store.settings().confirmed && store.settings().recording

  async function remember(card) {
    if (!writable() || ids.has(card)) return
    const id = await readCardIdentity(dataRoot, card)
    if (id) ids.set(card, id)
  }

  async function reconcile(flush, target) {
    const ambiguous = []
    if (!writable() || !ids.size) return { ambiguous }
    const cards = await tavern.listCards()
    if (!Array.isArray(cards) || cards.some(item => !item?.id)) throw new Error('卡库列表不可用')
    const present = new Set(cards.map(item => item.id))
    const missing = [...ids].filter(([card]) => !present.has(card) && store.known(card))
    if (!missing.length) return { ambiguous }
    const fresh = cards.filter(({ id }) => !store.known(id) || store.isEmptyFirstCapture?.(id) || store.isRecoverableMoveTarget?.(id))
    if (!fresh.length) return { ambiguous }
    // 迁移来的已有基线可能没有身份缓存。同身份副本也必须参与消歧。
    for (const { id: card } of cards) await remember(card)
    const sameLibrary = async () => {
      const current = await tavern.listCards()
      if (!Array.isArray(current) || current.length !== present.size || current.some(item => !present.has(item?.id))) {
        throw new Error('卡库已变化，请重新核对')
      }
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
        if (revision == null || revision !== await tavern.cardRevision({ card }) || id !== await readCardIdentity(dataRoot, card)) {
          throw new Error('目标卡已变化，请重新核对')
        }
      }
      await store.moveOrphan(card, source, sameLibrary, { revision, body, name }, verify)
      ids.delete(source)
    }
    return { ambiguous }
  }

  // 仅独立插件单独运行时采集。工作台在场时统一交给事务协调器。
  async function checkBook(book, force = false) {
    if (!writable()) return
    const previous = books.get(book)
    if (!force && previous && clock() - previous.checked < 30_000) return
    const file = await resource(dataRoot, book, 'worldbooks')
    try {
      const { mtimeMs, size } = await file.stat()
      const revision = mtimeMs + ':' + size
      if (!force && previous?.revision === revision) { previous.checked = clock(); return }
      const body = JSON.parse(await file.readFile('utf8'))
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('世界书文档无效')
      const key = 'wb:' + book
      const from = store.state(key)?.body
      // 首次读取只确认当前工作版，历史正文等到真实变化时由协调器一次性写入基线和增量。
      // 已存在链条仍可由独立追踪器补记外部变化，避免重启后丢掉已有世界书历史。
      if (from) {
        const { changes } = diffBodies(from, body)
        if (changes.length) await store.append(key, { from, body, changes, revision, origin: 'external', notifications: 1 })
      }
      books.set(book, { revision, checked: clock() })
    } finally { await file.close() }
  }

  async function watchBooks(onChange) {
    if (!writable()) return
    const dir = path.join(dataRoot, 'resources', 'worldbooks')
    const pending = new Map()
    const warn = () => store.setError('世界书暂时无法读取，打开时将重试')
    let watcher
    try {
      watcher = watch(dir, { persistent: false }, (_, file) => {
        if (!file?.endsWith('.json')) return
        const book = 'worldbooks/' + file
        clearTimeout(pending.get(book))
        pending.set(book, setTimeout(() => {
          pending.delete(book)
          onChange(book)
        }, 100))
      })
      watcher.on('error', () => store.setError('世界书监听中断，打开时将重新核对'))
    } catch (error) {
      if (error.code !== 'ENOENT') store.setError('世界书监听不可用，打开时将重新核对')
    }
    // 读取一次现有书，避免未打开面板时把第一次修改当成初始基线。
    const names = await readdir(dir).catch(error => { if (error.code !== 'ENOENT') warn(); return [] })
    for (const file of names) {
      if (file.endsWith('.json')) await checkBook('worldbooks/' + file, true).catch(warn)
    }
    return async (flush = false) => {
      watcher?.close()
      const books = [...pending.keys()]
      for (const timer of pending.values()) clearTimeout(timer)
      pending.clear()
      if (flush) for (const book of books) await checkBook(book, true).catch(warn)
    }
  }
  async function onNewCard(card, flush) {
    await remember(card)
    const id = ids.get(card)
    if (id && [...ids].some(([key, value]) => key !== card && value === id && store.known(key))) {
      const { ambiguous } = await reconcile(flush, card)
      if (ambiguous.length) store.setError('多张卡片身份相同，请手动绑定历史')
    }
  }
  return { remember, reconcile, onNewCard, checkBook, watchBooks }
}

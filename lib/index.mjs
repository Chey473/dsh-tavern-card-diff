// 宿主入口：只做装配。模型工具/提示词一律不注册，浏览器界面在 lib/client.js。
import { createHash } from 'node:crypto'
import path from 'node:path'

import { createCollector, readLibrary } from './collect.mjs'
import { bodyOf, groupsOf } from './diff.mjs'
import { compareWorkingCards, resolveFieldPointer } from './working-compare.mjs'
import { pairMarkdown, pageOf, recordMarkdown } from './markdown.mjs'
import { createRestore } from './restore.mjs'
import { foldSide, PAGE_BYTES, safeErrorMessage } from './store.mjs'
import { HISTORY_PROTOCOL_VERSION } from './history-core.mjs'
import { joinHistory } from './history-session.mjs'
import { openHistoryRuntime } from './history-runtime.mjs'
import { createCardDiffTracker, resolveLegacyDir } from './card-diff-adapter.mjs'
import { textDiffOf, textOfValue } from './text.mjs'

export const name = 'dsh-tavern-card-diff'
export const inject = ['tavern']

export const HANDLERS = Object.freeze({
  overview: 'card-diff:overview',
  timeline: 'card-diff:timeline',
  clue: 'card-diff:clue',
  changes: 'card-diff:changes',
  items: 'card-diff:items',
  value: 'card-diff:value',
  text: 'card-diff:text',
  compare: 'card-diff:compare',
  compareText: 'card-diff:compare-text',
  compareCards: 'card-diff:compare-cards',
  compareCardsText: 'card-diff:compare-cards-text',
  baseline: 'card-diff:baseline',
  preview: 'card-diff:preview',
  restore: 'card-diff:restore',
  restoreValue: 'card-diff:restore-value',
  previewGroup: 'card-diff:preview-group',
  restoreGroup: 'card-diff:restore-group',
  settings: 'card-diff:settings',
  markdown: 'card-diff:markdown',
  inherit: 'card-diff:inherit',
  deleteOrphan: 'card-diff:delete-orphan',
  rebindOrphan: 'card-diff:rebind-orphan',
  clearHistory: 'card-diff:clear-history',
  deleteEmpty: 'card-diff:delete-empty',
  bulkDeleteEmpty: 'card-diff:bulk-delete-empty',
  annotate: 'card-diff:annotate',
  setHidden: 'card-diff:set-hidden',
})

const messageOf = safeErrorMessage

// 一条记录只可能在「浏览器看到 cardSave 变化之后、合并窗口内」落盘。更早的线索是陈旧 cardSave，
// 当场外信息处理，不当这一轮的改卡证据（api-evidence §5.4：cardSave 会长期停在上一次工作台保存）。
const CLUE_WINDOW_MS = 60_000

/**
 * 工作台轮次线索：浏览器上报「哪一轮保存了哪张卡」，宿主只把它当推断来源。
 * 线索与历史正文分开存：晚到的线索只改变读出来的标注，一个字节都不改已落盘记录。
 * ponytail: 只在内存里留最近 keep 条，不落盘——重启后来源回到「未知」，那是诚实的默认。
 */
function createClues({ windowMs = CLUE_WINDOW_MS, keep = 500 } = {}) {
  const list = []
  function add(input) {
    const card = String(input.card || '')
    const at = Number.isFinite(Date.parse(input.at || '')) ? String(input.at) : new Date().toISOString()
    const item = { sessionId: String(input.sessionId || ''), card, turn: Math.max(0, Math.trunc(Number(input.turn) || 0)), at, ms: Date.parse(at) }
    list.push(item)
    if (list.length > keep) list.splice(0, list.length - keep)
    return { card, sessionId: item.sessionId, turn: item.turn, at }
  }
  /** 这条记录的来源标注：命中线索才算工作台，且永远标 inference；没命中就是未知，不猜。 */
  function sourceOf(card, entry) {
    const ms = Date.parse(entry?.at || '')
    if (!Number.isFinite(ms)) return { kind: 'unknown', inference: false }
    let best = null
    for (const clue of list) {
      if (clue.card !== card) continue
      // 窗口对两侧都成立：线索可能晚到（观察在记录之后），也可能迟到得离谱（陈旧 cardSave）。
      // 只有「记录与线索相距在窗口内」才算同一次工作台保存的证据。
      if (Math.abs(ms - clue.ms) > windowMs) continue
      if (!best || clue.ms > best.ms) best = clue
    }
    return best ? { kind: 'workbench', turn: best.turn, at: best.at, inference: true } : { kind: 'unknown', inference: false }
  }
  return { add, sourceOf, get size() { return list.length } }
}

/**
 * 插件自有数据区：尊重实际 DSH home，不写死用户名。
 * 优先宿主真实服务：profileContext.home（profile-boot 提供）→ dshHomePath()（app-boot 提供），
 * 两者都没有才退回 DSH_HOME/用户主目录——那是环境变量，不是硬编码的用户名。
 */
export function dataDirOf(ctx, config) {
  if (typeof config?.dataDir === 'string' && config.dataDir.trim()) return path.resolve(config.dataDir)
  const service = name => {
    try { return ctx?.get?.(name) } catch { return undefined }
  }
  const homeOfService = service('profileContext')?.home
  if (typeof homeOfService === 'string' && homeOfService.trim()) {
    return path.join(path.resolve(homeOfService), 'profile-data', 'tavern', 'card-diff')
  }
  const fromHomePath = service('dshHomePath')
  if (typeof fromHomePath === 'function') {
    try {
      const home = fromHomePath()
      if (typeof home === 'string' && home.trim()) return path.join(path.resolve(home), 'profile-data', 'tavern', 'card-diff')
    } catch { /* 拿不到就走环境变量 */ }
  }
  const home = process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh')
  return path.join(path.resolve(home), 'profile-data', 'tavern', 'card-diff')
}

/**
 * 面板首屏：卡库现状 + 本插件有历史的卡；卡库读不到不阻断面板。
 * 只读格式（未来/不可解释）不给这些卡的正文口径：条目数为 null，明确标 readOnly。
 */
async function overviewOf(tavern, store, clues, collector, summaryOnly) {
  // 与采集器共用同一个读库边界：抛错、以及「成功但不是数组」，都只算「这一次没读到卡库」。
  const { cards, failure: listFailure } = await readLibrary(tavern)
  // 读回来就撤掉「卡库列表读取失败」这一条；别用空字符串整段覆盖，采集/写入的失败跟它无关。
  if (listFailure) store.setError('卡库列表读取失败：' + listFailure)
  else store.clearError('卡库列表读取失败')
  // 只同步孤立标记；孤立历史不再按时间自动删除。
  if (!summaryOnly && !store.frozen && !listFailure) await store.syncLibrary(cards)
  const summary = store.summary()
  if (summary.health?.budget?.exceeded && !String(summary.lastError || '').includes('预算')) {
    const message = '历史已超出全局预算（' + summary.health.budget.bytes + ' / ' + summary.health.budget.limit + ' 字节），每张卡只剩一份可回放状态'
    store.setError(message)
    summary.lastError = message
  }
  const known = new Map(summary.cards.map(item => [item.card, item]))
  // 首屏只给每卡最近 5 条摘要（store 的索引口径），来源标注按线索现算——不改索引也不改正文。
  const recentOf = (card, list) => (list || []).map(entry => ({ ...entry, source: clues.sourceOf(card, entry) }))
  const rowOf = (card, item) => {
    const own = known.get(card)
    return {
      card, name: item?.name || own?.name || card, hasImage: Boolean(item?.imageUrl),
      baseline: own?.baseline || null, entries: own?.entries || 0, recent: recentOf(card, own?.recent),
      lastSeq: own?.lastSeq ?? null,
      pending: store.pendingOf(card) + Number(collector.hasWindow(card)),
      discarded: store.discardedOf(card),
      damaged: Boolean(own?.damaged), needsAnchor: Boolean(own?.needsAnchor),
      keep: own?.keep ?? null, bytes: own?.bytes ?? null,
      orphan: item ? null : own?.orphan || null,
      inheritedFrom: own?.inheritedFrom || null,
    }
  }
  const listed = cards.map(item => rowOf(item.id, item))
  // 孤立历史不在卡库里（listCards 只回现存卡）：它们单独补进列表，供用户按条管理。
  const present = new Set(listed.map(item => item.card))
  for (const state of summary.cards) {
    if (present.has(state.card) || !state.orphan) continue
    listed.push(rowOf(state.card, null))
  }
  if (!summary.readOnly) {
    return { ...summary, cards: listed, candidates: await candidatesOf(tavern, store, listed) }
  }
  // 未来格式：卡片列表与索引元信息合并成「只读元信息」，不冒充历史条目数。
  const byCard = new Map((summary.format?.cards || []).map(item => [item.card, item]))
  for (const item of listed) {
    const meta = byCard.get(item.card)
    byCard.delete(item.card)
    Object.assign(item, { readOnly: true, entries: meta?.entries ?? null, recent: [], baseline: null, damaged: false, needsAnchor: false, lastSeq: meta?.lastSeq ?? null })
  }
  for (const meta of byCard.values()) listed.push({ ...meta, readOnly: true, name: meta.name || meta.card, hasImage: false, orphan: null, inheritedFrom: null })
  return { ...summary, cards: listed, candidates: [] }
}

/**
 * 弱匹配候选：只在「卡库里有这张卡、但插件还没有它任何历史」时给候选。
 * 证据全部来自公开能力：listCards 的显示名 + readCardRaw 的当前正文，与源卡**最近观察到的正文**比摘要。
 * 不触碰未公开的 meta.id（api-evidence 只证明了 duplicateCard 不会给出源→副本关联）。
 * 候选是提示，不是决定：auto 恒为 false，界面必须让用户明确确认来源才调用 inherit。
 * ponytail: 只对「还没有历史」的卡读一次正文；它们通常只有个位数，不会把面板轮询拖成读全库。
 */
// 面板每 2 秒轮询一次，候选计算不该每次都把没历史的卡读一遍：按卡缓存摘要 30 秒。
// ponytail: 简单 TTL 表，无上限——候选只覆盖「卡库里还没历史的卡」，量级是个位数。
const digestCache = new Map()
const DIGEST_TTL_MS = 30_000

async function candidatesOf(tavern, store, listed) {
  const withHistory = listed.filter(item => Number(item.entries) > 0)
  if (!withHistory.length) return []
  const fresh = listed.filter(item => !Number(item.entries) && !item.orphan && !item.inheritedFrom)
  const out = []
  for (const row of fresh) {
    let digest = null
    const cached = digestCache.get(row.card)
    if (cached && Date.now() - cached.at < DIGEST_TTL_MS) digest = cached.digest
    else {
      try {
        const raw = await tavern.readCardRaw({ card: row.card })
        digest = createHash('sha1').update(JSON.stringify(bodyOf(raw))).digest('hex')
        digestCache.set(row.card, { digest, at: Date.now() })
      } catch { continue }
    }
    if (!digest) continue
    for (const source of withHistory) {
      const same = store.digestOf(source.card)
      const byName = row.name && source.name && row.name === source.name
      if (!byName && digest !== same) continue
      out.push({
        card: row.card, source: source.card, weak: true, auto: false,
        reason: (byName ? '卡名相同（' + row.name + '）' : '当前正文与源卡最近一次记录一致')
          + '：这是弱匹配，不会自动继承，需你确认来源',
      })
    }
  }
  return out
}

// 每次重新读工作版，不缓存卡片内容。令牌只判相等；快照指纹还绑定方向及实际读到的正文。
async function workingComparison(tavern, left, right, expected, options = {}) {
  if (![left, right].every(id => typeof id === 'string' && id.trim() && id.length <= 4096) || left === right) {
    throw new Error('请选择两张不同的角色卡')
  }
  if (expected !== undefined && (typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected))) throw new Error('缺少有效的对比快照，请重新对比')
  // 用公开选卡列表核对原始 ID，避免宿主把两个路径拼写归一到同一张卡。
  const cards = [left, right]
  const present = new Set((await tavern.listCards()).map(item => item.id))
  if (cards.some(id => !present.has(id))) throw new Error('请选择卡库中两张不同的角色卡')
  const revisions = () => Promise.all(cards.map(card => tavern.cardRevision({ card })))
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const before = await revisions()
    const raws = await Promise.all(cards.map(card => tavern.readCardRaw({ card })))
    const after = await revisions()
    if (before.some((revision, i) => revision !== after[i])) continue
    if (raws.some(raw => !raw || typeof raw !== 'object' || Array.isArray(raw))) throw new Error('未能读取两张角色卡的已保存工作版')
    const bodies = raws.map(bodyOf)
    const snapshot = createHash('sha256').update(JSON.stringify([cards, before, bodies])).digest('hex')
    if (expected !== undefined && expected !== snapshot) throw new Error('角色卡工作版已变化，请重新对比')
    return { snapshot, ...compareWorkingCards(...bodies, options) }
  }
  throw new Error('读取期间角色卡仍在变化，请重新对比')
}

function workingPage(changes, offset, maxChanges, meta = {}) {
  const start = Math.min(changes.length, Math.max(0, Math.floor(Number(offset) || 0)))
  const limit = Math.min(2000, Math.max(1, Math.floor(Number(maxChanges) || 200)))
  const rows = []
  let bytes = 0
  for (let index = start; index < changes.length && rows.length < limit; index += 1) {
    const { items, ...change } = changes[index]
    let row
    if (change.aggregated) {
      const fields = (change.fields || []).map(({ items: _items, ...field }) => ({
        ...field,
        from: foldSide(field.from),
        to: foldSide(field.to),
      }))
      const { from, to, ...rest } = change
      row = {
        ...rest,
        index,
        fields,
        ...(change.kind === 'added' || change.kind === 'removed' ? { from: foldSide(from), to: foldSide(to) } : {}),
      }
    } else if (change.listKind === 'object') {
      row = {
        ...change,
        index,
        fields: (change.fields || []).map(field => ({
          ...field,
          from: foldSide(field.from),
          to: foldSide(field.to),
        })),
      }
    } else if (change.listKind === 'array') {
      const allArrItems = change.arrayItems || []
      const itemsTotal = Number.isFinite(change.itemsTotal) ? change.itemsTotal : allArrItems.length
      const inlineArr = allArrItems.slice(0, 200).map(({ rawText: _rt, fields: itemFields, ...it }) => ({
        ...it,
        ...(itemFields ? { fields: itemFields.map(f => ({ ...f, from: foldSide(f.from), to: foldSide(f.to) })) } : {}),
      }))
      row = {
        ...change,
        index,
        itemsTotal,
        itemsOmitted: Math.max(0, itemsTotal - inlineArr.length),
        arrayItems: inlineArr,
      }
    } else {
      // 两卡对比没有历史 items RPC。结构项仍可按行号展开完整两侧差异，不回传可能很大的列表。
      row = { ...change, index, from: foldSide(change.from), to: foldSide(change.to) }
    }
    if (row.entry) row.entry = { ...row.entry, titleFrom: String(row.entry.titleFrom || '').slice(0, 256), titleTo: String(row.entry.titleTo || '').slice(0, 256) }
    let size = Buffer.byteLength(JSON.stringify(row)) + 1
    if (size > PAGE_BYTES && row.entry?.candidateHints) {
      const { candidateHints: _dropped, ...entryRest } = row.entry
      row.entry = { ...entryRest, candidateHintsTruncated: true }
      size = Buffer.byteLength(JSON.stringify(row)) + 1
    }
    if (size > PAGE_BYTES) throw new Error('差异字段路径过长，无法返回两卡对比')
    if (bytes + size > PAGE_BYTES) break
    rows.push(row)
    bytes += size
  }
  const next = start + rows.length < changes.length ? start + rows.length : null
  return { offset: start, nextOffset: next, total: changes.length, changes: rows, groups: groupsOf(changes), ...meta }
}

export async function apply(ctx, config = {}) {
  const tavern = ctx.tavern
  if (!Number.isInteger(tavern?.apiVersion) || tavern.apiVersion < 3) {
    ctx.logger?.warn?.('[dsh-tavern-card-diff] 需要 Tavern API >= 3，插件不启动')
    return
  }
  // 卡版本/通知与跨局插件数据自官方 API 3 起提供；保留 tavern.method() 的调用归属追踪。
  const required = ['listCards', 'readCardRaw', 'cardRevision', 'updateCardRaw', 'onCardChanged', 'readPluginData', 'savePluginData', 'handle']
  const missing = required.filter(method => typeof tavern[method] !== 'function')
  if (missing.length) {
    ctx.logger?.warn?.('[dsh-tavern-card-diff] Tavern API 缺少必需方法：' + missing.join(', ') + '，插件不启动')
    return
  }
  const rootOverride = config.tavernDataDir || process.env.TAVERN_DATA_DIR
  const dataRoot = path.resolve(rootOverride || path.join(path.dirname(dataDirOf(ctx, {})), 'data'))
  // 私有 dataDir 保持旧版隔离存储，共享模式由独立适配层探测兼容的旧目录。
  const legacyDir = await resolveLegacyDir(dataRoot, config.dataDir ? dataDirOf(ctx, config) : undefined)
  const isolated = config.dataDir && !rootOverride
  const dir = isolated ? legacyDir : path.join(dataRoot, 'card-history')
  const disposers = []
  const handlers = []
  let store, collector, restore, tracker, session, stopBooks, notice
  let listening = false, standalone = false, markdownCache = null
  const mayRecord = () => standalone && !store.frozen && store.settings().confirmed && store.settings().recording
  async function startRecording() {
    if (listening || !mayRecord()) return
    await tracker?.reconcile().catch(error => store.setError('卡片历史归属核对失败：' + messageOf(error)))
    await collector.resume()
    listening = true
    stopBooks = await tracker?.watchBooks(book => {
      void session?.run(() => listening && tracker.checkBook(book, true)).catch(() => store.setError('世界书暂时无法读取，打开时将重试'))
    })
  }
  session = await joinHistory({
    dir, version: HISTORY_PROTOCOL_VERSION, role: 'diff',
    open: () => openHistoryRuntime({ dataRoot, legacyDir, tavern, config, isolated }),
    async attach(runtime, { coordinated, leader }) {
      store = runtime.store
      tracker = await createCardDiffTracker({ tracker: runtime.tracker, dataRoot, historyDir: dir, store, tavern })
      standalone = leader && !coordinated
      if (!coordinated) notice = null
      markdownCache = null
      collector = createCollector({ tavern, store, windowMs: config.notifyWindowMs, logger: ctx.logger, remember: tracker?.remember, onNewCard: tracker?.onNewCard })
      restore = createRestore({ tavern, store, collector })
      collector.pause()
      try { await startRecording() } catch (error) { collector.stop(); throw error }
      return async () => {
        listening = false
        collector.unsubscribe()
        const stop = stopBooks
        stopBooks = null
        await stop?.(true)
        await collector.drainAndStop()
      }
    },
  })
  const handle = (id, fn) => handlers.push([id, args => session.run(() => fn(args))])
  const clues = createClues()
  handle(HANDLERS.overview, async ({ summaryOnly } = {}) => {
    // 开关状态未知时，面板这次查询顺手重读一次：先过格式闸门（未来格式会立刻冻结），
    // 版本能解释才采纳磁盘上的值。采纳到「开启」而当前没在采集，就走同一条启动校验路径补上。
    if (summaryOnly !== true && await store.retrySettings()) await startRecording()
    if (summaryOnly !== true && standalone) {
      const status = await tracker?.reconcile(collector.flushCard).catch(error => store.setError('卡片历史归属核对失败：' + messageOf(error)))
      if (status?.ambiguous?.length) store.setError('多张卡片身份相同，请手动绑定历史')
    }
    const result = await overviewOf(tavern, store, clues, collector, summaryOnly === true)
    notice ??= session.notice()
    return notice ? { ...result, coexistence: notice } : result
  })
  // 工作台轮次线索：浏览器把「这一轮保存了哪张卡」上报，宿主只当推断来源，不改任何历史正文。
  handle(HANDLERS.clue, async ({ sessionId, card, turn, at } = {}) => {
    if (!card) throw new Error('需要 card')
    return clues.add({ sessionId, card, turn, at })
  })
  // 分页：cursor 是上一页最旧一条的序号；单侧过大的值只回长度标记，正文经 value 分块取。
  handle(HANDLERS.timeline, async ({ card, cursor, maxBytes } = {}) => {
    if (!card) return { card: '', baseline: null, entries: [], gaps: [], badLines: 0, cursor: null, total: 0 }
    if (store.frozen) throw new Error('历史处于只读状态（索引是未来或不可解释的格式），不读正文')
    await collector.flushCard(card)
    if (standalone && card.startsWith('wb:')) await tracker?.checkBook(card.slice(3))
    const page = store.timeline(card, { before: cursor, maxBytes })
    // 来源标注在读取时算：晚到的线索能补上关联，落盘的正文与旧标注都不动。
    return { ...page, entries: (page.entries || []).map(entry => ({ ...entry, source: clues.sourceOf(card, entry) })) }
  })
  // 标注和隐藏复用共享核心元数据层，JSONL 历史正文保持不可变。
  handle(HANDLERS.annotate, async ({ card, seq, annotation } = {}) => {
    if (!card) throw new Error('需要 card')
    if (typeof annotation !== 'string' || annotation.length > 2000) throw new TypeError('标注需为 2000 字以内文本')
    if (store.frozen) throw new Error('历史只读，不能修改标注或隐藏状态')
    await collector.flushCard(card)
    return { ok: true, annotation: await store.annotate(card, Number(seq), annotation) }
  })
  handle(HANDLERS.setHidden, async ({ card, seq, hidden } = {}) => {
    if (!card) throw new Error('需要 card')
    if (typeof hidden !== 'boolean') throw new TypeError('隐藏状态无效')
    if (store.frozen) throw new Error('历史只读，不能修改标注或隐藏状态')
    await collector.flushCard(card)
    return { ok: true, hidden: await store.setHidden(card, Number(seq), hidden) }
  })
  // 降级记录的逐条改动用这个入口翻页读：total 是真实条数，不拿内联条数冒充。
  handle(HANDLERS.changes, async ({ card, seq, path: pointer, offset, maxChanges } = {}) => {
    if (!card) throw new Error('需要 card')
    await collector.flushCard(card)
    return store.changePage(card, { seq, path: pointer, offset, maxChanges })
  })
  // 结构条目的 items：超出内联上限的部分按语义身份重算分页读。
  handle(HANDLERS.items, async ({ card, seq, path: pointer, offset, limit } = {}) => {
    if (!card) throw new Error('需要 card')
    if (!pointer) throw new Error('需要 path')
    await collector.flushCard(card)
    return store.itemPage(card, { seq, path: pointer, offset, limit })
  })
  handle(HANDLERS.value, async ({ card, seq, path: pointer, cardId, fieldPath, side, offset } = {}) => {
    if (!card) throw new Error('需要 card')
    // 与其余读入口同一条规则：先冲刷这张卡的窗口，否则刚改完还没合并的记录会被报成「没有这条」。
    await collector.flushCard(card)
    return store.changeValue(card, { seq, path: pointer, cardId, fieldPath, side, offset })
  })
  // 单字段可读差异：行级切块 + 字符高亮；超 8000 字先给窗口，expand 才给全文。
  handle(HANDLERS.text, async ({ card, seq, path: pointer, cardId, fieldPath, expand, offset } = {}) => {
    if (!card) throw new Error('需要 card')
    if (!pointer && !cardId) throw new Error('需要 path')
    await collector.flushCard(card)
    const { from, to } = store.changePair(card, { seq, path: pointer, cardId, fieldPath })
    const view = textDiffOf(from?.present ? textOfValue(from.value) : '', to?.present ? textOfValue(to.value) : '', { expand: Boolean(expand), offset })
    return { card, seq, path: pointer, ...(cardId ? { cardId } : {}), ...(fieldPath ? { fieldPath } : {}), present: { from: Boolean(from?.present), to: Boolean(to?.present) }, ...view }
  })
  // 同卡任意两留存版本对比：分页读改动，形状与 card-diff:changes 一致，客户端共用一套行渲染。
  handle(HANDLERS.compare, async ({ card, from, to, offset, maxChanges } = {}) => {
    if (!card) throw new Error('需要 card')
    if (from === undefined || to === undefined) throw new Error('需要 from 与 to 两个版本号')
    await collector.flushCard(card)
    return store.comparePage(card, { from, to, offset, maxChanges })
  })
  // 全屏并排的单字段可读差异：两侧值来自同一对版本，不跨卡。
  handle(HANDLERS.compareText, async ({ card, from, to, path: pointer, cardId, fieldPath, expand, offset } = {}) => {
    if (!card) throw new Error('需要 card')
    if (!pointer && !cardId) throw new Error('需要 path')
    await collector.flushCard(card)
    const pair = store.comparePair(card, { from, to, path: pointer, cardId, fieldPath })
    const view = textDiffOf(pair.from?.present ? textOfValue(pair.from.value) : '', pair.to?.present ? textOfValue(pair.to.value) : '', { expand: Boolean(expand), offset })
    return { card, from, to, path: pointer, ...(cardId ? { cardId } : {}), ...(fieldPath ? { fieldPath } : {}), present: { from: Boolean(pair.from?.present), to: Boolean(pair.to?.present) }, ...view }
  })
  // 两卡工作版对比完全独立于历史：仅用 Tavern 公共读接口，不读写 store，也不 flush。
  handle(HANDLERS.compareCards, async ({ left, right, snapshot: expected, mode, fillRemaining, overrides, offset, maxChanges } = {}) => {
    if (Number(offset) > 0 && expected === undefined) throw new Error('续页需要首屏的对比快照')
    const { snapshot, changes, catalog, mode: actualMode, fillRemaining: actualFill, pairingMeta } = await workingComparison(
      tavern, left, right, expected, { mode, fillRemaining, overrides },
    )
    const isFirstPage = !(Math.floor(Number(offset) || 0) > 0)
    const result = {
      left,
      right,
      snapshot,
      ...workingPage(changes, offset, maxChanges, { mode: actualMode, fillRemaining: actualFill, pairingMeta }),
      ...(isFirstPage ? { catalog } : {}),
    }
    if (isFirstPage && Buffer.byteLength(JSON.stringify(result)) > 4 * 1024 * 1024 - 1024) {
      for (const row of result.changes || []) {
        if (row.entry?.candidateHints) {
          const { candidateHints: _dropped, ...entryRest } = row.entry
          row.entry = { ...entryRest, candidateHintsTruncated: true }
        }
      }
      if (Buffer.byteLength(JSON.stringify(result)) > 4 * 1024 * 1024 - 1024) {
        for (const group of Object.values(result.catalog || {})) {
          for (const side of [group.left, group.right]) {
            for (const item of side) item.title = String(item.title || '').slice(0, 48)
          }
        }
      }
      if (Buffer.byteLength(JSON.stringify(result)) > 4 * 1024 * 1024 - 1024) throw new Error('两卡对比条目目录超出返回限制')
    }
    return result
  })
  handle(HANDLERS.compareCardsText, async ({ left, right, snapshot: expected, mode, fillRemaining, overrides, index, fieldPath, expand, offset } = {}) => {
    if (expected === undefined || !Number.isSafeInteger(index) || index < 0) throw new Error('需要对比快照和有效的差异行号')
    const { snapshot, changes } = await workingComparison(tavern, left, right, expected, { mode, fillRemaining, overrides })
    const row = changes[index]
    if (!row) throw new Error('找不到这条对比差异')
    let target = { from: row.from, to: row.to, path: row.path }
    if (typeof fieldPath === 'string' && fieldPath) {
      const resolved = resolveFieldPointer(row, fieldPath)
      if (!resolved) throw new Error('找不到这条对比子字段')
      target = resolved
    }
    const { from, to, path: targetPath } = target
    const view = textDiffOf(from?.present ? textOfValue(from.value) : '', to?.present ? textOfValue(to.value) : '', { expand: expand === true, offset, full: true })
    const result = {
      left,
      right,
      snapshot,
      index,
      ...(fieldPath ? { fieldPath } : {}),
      path: targetPath,
      present: { from: Boolean(from?.present), to: Boolean(to?.present) },
      ...view,
    }
    if (Buffer.byteLength(JSON.stringify(result)) > 4 * 1024 * 1024 - 1024) throw new Error('差异内容超出返回限制')
    return result
  })
  async function managementLibrary() {
    if (await store.settleFormat()) throw new Error('历史处于只读状态，不写回')
    const { cards, failure } = await readLibrary(tavern)
    if (failure || cards.some(item => typeof item?.id !== 'string' || !item.id)) {
      throw new Error('卡库读取失败：' + (failure || '卡片路径无效'))
    }
    return cards
  }

  handle(HANDLERS.deleteOrphan, async ({ charId } = {}) => {
    if (typeof charId !== 'string' || !charId) throw new Error('请选择孤立历史')
    return collector.run(charId, async () => {
      const result = await store.deleteOrphan(charId, managementLibrary)
      collector.discardWindow(charId)
      markdownCache = null
      return result
    })
  })

  handle(HANDLERS.rebindOrphan, async ({ charId, targetCharId } = {}) => {
    if (typeof charId !== 'string' || !charId || typeof targetCharId !== 'string' || !targetCharId || charId === targetCharId) {
      throw new Error('请选择不同的现存目标卡')
    }
    // 多卡操作按固定顺序排队，避免两次反向请求互相等锁。
    const [first, second] = [charId, targetCharId].sort()
    return collector.run(first, () => collector.run(second, async () => {
      const initial = await managementLibrary()
      if (initial.some(item => item.id === charId)) throw new Error('源卡已在卡库中，不是孤立历史')
      if (!initial.some(item => item.id === targetCharId)) throw new Error('目标卡已不在卡库中')
      if (collector.hasWindow(targetCharId) || store.pendingOf(targetCharId)) throw new Error('目标卡还有待落盘改动')
      const shot = await collector.capture(targetCharId)
      const target = initial.find(item => item.id === targetCharId)
      const verifyTarget = async () => {
        if (shot.unstable || shot.revision !== await tavern.cardRevision({ card: targetCharId })) {
          throw new Error('目标工作版已变化，请重试')
        }
      }
      const result = await store.moveOrphan(targetCharId, charId, managementLibrary, { ...shot, name: target.name }, verifyTarget)
      collector.discardWindow(charId)
      markdownCache = null
      return result
    }))
  })

  handle(HANDLERS.clearHistory, async ({ charId, confirm } = {}) => {
    if (confirm !== true) throw new Error('请确认清除本卡历史')
    if (typeof charId !== 'string' || !charId) throw new Error('请选择现存卡')
    return collector.run(charId, async () => {
      if (!(await managementLibrary()).some(item => item.id === charId)) throw new Error('人物卡已不在卡库中')
      const shot = await collector.capture(charId)
      const target = (await managementLibrary()).find(item => item.id === charId)
      if (shot.unstable || !target || shot.revision !== await tavern.cardRevision({ card: charId })) {
        throw new Error('工作版已变化，请重试')
      }
      const result = await store.resetHistory(charId, { ...shot, name: target.name })
      collector.discardWindow(charId)
      markdownCache = null
      return result
    })
  })

  async function manageCurrentCard(card, action, { flush = true } = {}) {
    if (typeof card !== 'string' || !card) throw new Error('请选择现存卡')
    return collector.run(card, async () => {
      const initial = await managementLibrary()
      const target = initial.find(item => item.id === card)
      if (!target) throw new Error('人物卡已不在卡库中')
      if (!flush && (collector.hasWindow(card) || store.pendingOf(card))) {
        throw new Error('存在待写历史，先完成写入后再清理')
      }
      if (flush) await collector.flushCard(card)
      const shot = await collector.capture(card)
      const verify = async () => {
        if (shot.unstable || shot.revision !== await tavern.cardRevision({ card })) throw new Error('工作版已变化，请重试')
      }
      await verify()
      return action({ target, shot, verify })
    })
  }

  handle(HANDLERS.deleteEmpty, async ({ card, confirm } = {}) => {
    if (confirm !== true) throw new Error('请确认删除自动创建的空历史')
    const result = await manageCurrentCard(card, ({ shot, target, verify }) =>
      store.deleteEmptyHistory(card, managementLibrary, verify), { flush: false })
    collector.discardWindow(card)
    markdownCache = null
    return result
  })

  handle(HANDLERS.bulkDeleteEmpty, async ({ confirm } = {}) => {
    if (confirm !== true) throw new Error('请确认清理自动创建的空历史')
    const cards = await managementLibrary()
    const deleted = []
    const skipped = []
    for (const item of cards) {
      try {
        await manageCurrentCard(item.id, ({ verify }) => store.deleteEmptyHistory(item.id, managementLibrary, verify), { flush: false })
        collector.discardWindow(item.id)
        deleted.push(item.id)
      } catch (error) {
        skipped.push({ card: item.id, reason: messageOf(error) })
      }
    }
    markdownCache = null
    return { ok: true, deleted, skipped }
  })


  handle(HANDLERS.baseline, async ({ card } = {}) => {
    // 写入口先确认格式：状态未知时重读一次索引，未来格式立刻冻结（不写卡、不写索引、不建分片）。
    if (await store.settleFormat()) throw new Error('历史处于只读状态（未来的索引格式），不写回')
    if (!card) throw new Error('需要 card')
    return collector.run(card, async () => {
      if (!collector.paused) await collector.flush(card)
      const shot = await collector.capture(card)
      if (shot.unstable) throw new Error('工作版已变化，请重试')
      const baseline = await store.setBaseline(card, shot, 'manual')
      return { card, baseline, origin: 'manual' }
    })
  })

  // 恢复预览：先给目标版本、当前值、目标值与覆盖范围；写入是另一次明确调用。
  // item 是结构条目里被选中的那一条（单条数组增删才需要），其余情况可以不传。
  handle(HANDLERS.preview, async ({ card, seq, versions, path: pointer, item, offset } = {}) => {
    if (!card) throw new Error('需要 card')
    if (!pointer) throw new Error('需要 path')
    return await restore.preview(card, { seq, versions, path: pointer, item, offset })
  })
  // 单条目恢复：expectedRevision 条件写一条，成功后追加一条新记录（不改旧记录）。
  handle(HANDLERS.restore, async ({ card, seq, versions, path: pointer, item, expectedRevision, expect } = {}) => {
    if (!card) throw new Error('需要 card')
    if (!pointer) throw new Error('需要 path')
    return await restore.apply(card, { seq, versions, path: pointer, item, expectedRevision, expect })
  })
  handle(HANDLERS.restoreValue, async ({ card, seq, versions, path: pointer, item, side, offset } = {}) => {
    if (!card) throw new Error('需要 card')
    if (!pointer) throw new Error('需要 path')
    // 同上：预览里折叠的大值也走这条读路径，窗口没合并时同样要能读到。
    await collector.flushCard(card)
    return await restore.value(card, { seq, versions, path: pointer, item, side, offset })
  })
  // 成组恢复（票 05）：勾选多条 → 统一预览 → 一次条件提交整组。预览与写入是两次明确调用。
  handle(HANDLERS.previewGroup, async ({ card, items } = {}) => {
    if (!card) throw new Error('需要 card')
    return await restore.previewGroup(card, { items })
  })
  handle(HANDLERS.restoreGroup, async ({ card, items, expectedRevision } = {}) => {
    if (!card) throw new Error('需要 card')
    return await restore.applyGroup(card, { items, expectedRevision })
  })
  // 全局开关：关闭立即生效（退订 + 不再冲刷新观察），历史一条不删；落盘状态单独回报，不假装保存成功。
  handle(HANDLERS.settings, async ({ recording } = {}) => {
    if (recording === undefined) return store.settings()
    const next = Boolean(recording)
    // 值相同也要真的走一遍写：状态未知或上次没写进去时，用户这次点的「关闭」正是要把未知变成已知。
    if (next === store.settings().recording && store.settings().persisted !== false) return store.settings()
    if (!next) {
      // 先停采集再写设置：写盘失败也必须是「确实不记了」，不能让一次失败的磁盘写把开关翻回去。
      if (listening) { stopBooks?.(); stopBooks = null; collector.pause(); listening = false }
      return await store.setRecording(false)
    }
    const saved = await store.setRecording(true).catch(error => ({ recording: true, persisted: false, error: messageOf(error) }))
    // 开启后才采集：与重启同一条校验路径（核对基线、只在变化时记一条带间隔标记的观察）。
    // 用户明确开了就是明确意图——即使这次没写进磁盘，本进程里也照办（persisted=false 会说清楚）。
    await startRecording()
    return saved
  })
  // 复制：只产出可读 Markdown 文本（值一律完整），由浏览器写剪贴板；不发消息、不下载、不碰模型。
  // ponytail: 整份 Markdown 只缓存一个槽；分块读同一份时不必每次重算（大值 2 MB → 32 块 = 32 次重建）。
  // 换卡/换记录就重算，历史是只读的，不存在陈旧问题。

  handle(HANDLERS.markdown, async ({ card, seq, from, to, offset } = {}) => {
    if (!card) throw new Error('需要 card')
    const single = seq !== undefined && seq !== null
    if (!single && (from === undefined || to === undefined)) throw new Error('需要 seq，或 from 与 to 两个版本号')
    await collector.flushCard(card)
    const key = single ? card + '\u0000' + seq : card + '\u0000' + from + '\u0000' + to
    if (markdownCache?.key !== key) {
      if (single) {
        const record = store.recordOf(card, seq)
        markdownCache = { key, scope: 'record', seq: record.seq, text: recordMarkdown(record) }
      } else {
        const pair = store.compareAll(card, from, to)
        markdownCache = { key, scope: 'pair', from: pair.from.seq, to: pair.to.seq, text: pairMarkdown(pair) }
      }
    }
    const { scope, text } = markdownCache
    const ids = scope === 'record' ? { seq: markdownCache.seq } : { from: markdownCache.from, to: markdownCache.to }
    return { card, scope, ...ids, ...pageOf(text, offset) }
  })

  // 副本继承：只在用户明确确认来源后执行（弱匹配候选只出现在面板里，绝不自动调用）。
  // 继承是复制：副本拿到自己的一份完整链，源卡之后被清理也不影响副本可重放。
  handle(HANDLERS.inherit, async ({ card, source } = {}) => {
    if (!card) throw new Error('需要 card')
    if (!source) throw new Error('需要 source：请先确认这张副本的历史来自哪张卡')
    card = String(card)
    source = String(source)
    if (card === source) throw new Error('源卡与目标不能相同')
    const [first, second] = [card, source].sort()
    return collector.run(first, () => collector.run(second, () => {
      if (collector.hasWindow(card) || store.pendingOf(card)) throw new Error('目标卡还有待落盘改动')
      return store.inheritFrom(card, source)
    }))
  })

  function disposePlugin() {
    // 显式停用立即取消未到期的窗口。其他成员接入触发的交接仍先结算。
    collector.stop()
    for (const dispose of disposers.splice(0)) {
      try { dispose() } catch (error) { ctx.logger?.warn?.('清理失败：' + messageOf(error)) }
    }
    return session.close()
  }
  try {
    for (const [id, handler] of handlers) {
      const dispose = tavern.handle(id, handler)
      if (typeof dispose === 'function') disposers.push(dispose)
    }
    ctx.effect?.(() => disposePlugin, 'dsh-tavern-card-diff: subscriptions')
  } catch (error) {
    await disposePlugin()
    throw error
  }
}

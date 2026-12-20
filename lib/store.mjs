// 历史落盘：索引走宿主插件存储，历史正文按卡分片追加 JSONL，重放从最近检查点开始。
import { readFileSync } from 'node:fs'
import { appendFile, lstat, mkdir, open, readFile, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import path from 'node:path'
import { applyChanges, tokensOf } from './pointer.mjs'
import { textOfValue } from './text.mjs'
import { alignArray, bodyOf, changeRatio, diffBodies, groupsOf, LARGE_CHANGE_RATIO } from './diff.mjs'
import { historyKey } from './history-core.mjs'
import { foldEntryCard, projectEntryCards, resolveProjectedPair } from './entry-cards.mjs'

// 索引格式版本。v1 横跨票 01..07 的多个修订，形状并不统一：票 01 的条目摘要只算内联条数，
// 票 02 的预算修复起已经改用 totalOf（degraded / truncated 都算进去），票 07 起卡片摘要已带 discarded。
// 2 起额外把迁移出处 migratedFrom 记进索引；分片行本身没有版本号，升级不改写它们。
export const SCHEMA_VERSION = 2

// 传输预算：宿主 callHost 参数 ≤ 256 KB、返回 ≤ 4 MB（plugin-api.js:26-27,1375,1382）。
// 页面按「实际序列化字节」切，单侧超 FOLD_BYTES 就不内联，改经 card-diff:value 分块读。
export const PAGE_BYTES = 1024 * 1024
export const FOLD_BYTES = 64 * 1024
export const VALUE_CHUNK = 64 * 1024
// 单条记录内联的改动条数上限。超出的不丢也不虚报：条目降级为「整卡结构差异」，
// 旧新两侧完整正文随同一条记录一次落盘，逐条改动经 card-diff:changes 重算分页读。
export const INLINE_CHANGES = 4000
// 单次分页返回的条目上限与字节上限。
const MAX_PAGE_ITEMS = 2000
const PAGE_BUDGET = 512 * 1024
// 待写队列的全局上限（不分卡）：写不进磁盘的快照先留内存，超限淘汰最早项并如实报丢弃。
export const PENDING_LIMIT = 50
// 全局历史预算按分片的实际磁盘字节算，不按内存里的对象估：裁剪要真的让文件变小。
export const GLOBAL_BUDGET_BYTES = 200 * 1024 * 1024
// 分片里的行数超过「留存条目 + 这些行」才真的重写文件：否则每追加一次都变成一次整片重写。
export const COMPACT_SLACK_LINES = 40

const clone = value => (value === undefined ? undefined : structuredClone(value))
const canonicalStringify = value => {
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  const kind = typeof value
  if (kind === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null'
  if (kind === 'boolean' || kind === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(item => (item === undefined || typeof item === 'function' || typeof item === 'symbol' ? 'null' : canonicalStringify(item))).join(',') + ']'
  if (kind === 'object') return '{' + Object.keys(value).sort().filter(key => {
    const prop = value[key]
    return prop !== undefined && typeof prop !== 'function' && typeof prop !== 'symbol'
  }).map(key => JSON.stringify(key) + ':' + canonicalStringify(value[key])).join(',') + '}'
  return 'null'
}
const contentHash = value => value === null || value === undefined ? null : 'sha256:' + createHash('sha256').update(canonicalStringify(value)).digest('hex')
const sanitizeErrorText = value => String(value ?? '')
  .replace(/file:\/\/\/[^\s"'<>|]+/gi, '<path>')
  .replace(/\b[A-Za-z]:[\\/][^\s"'<>|]+/g, '<path>')
  .replace(/(^|[\s(])\/[^\s"'<>|]+/g, '$1<path>')
const messageOf = error => sanitizeErrorText((error && error.message) || error).slice(0, 400)
export const safeErrorMessage = messageOf
const under = (pointer, base) => pointer === base || pointer.startsWith(base + '/')
// 总数：降级条目来自落盘时的完整枚举；老格式条目带自身的 truncated，两者都算进去，不虚报也不缩水。
const totalOf = entry => (entry.degraded
  ? entry.degraded.total
  : Number.isFinite(Number(entry.changesCount))
    ? Number(entry.changesCount)
    : (entry.changes || []).length + (Number(entry.truncated) > 0 ? Number(entry.truncated) : 0))

/**
 * 一条记录的固定展示顺序：结构补丁在前，其余保持自然序。
 * 内联页、续页、路径前缀过滤必须共用这一个顺序——否则客户端 offset=内联条数
 * 落到自然序的错位处，会漏掉一条标量改动并把结构补丁重复一次。
 */
function stableOrder(list) {
  const structural = []
  const rest = []
  for (const item of list) (item.structural ? structural : rest).push(item)
  return structural.concat(rest)
}

/**
 * 一条 unstable 记录在缺口里怎么写：重启采集 / 重新启用记 resume，其余（窗口内另有变化等）记 unstable。
 * 落盘时与重放时必须用同一处判断，否则「活进程 gaps=[]、重启才有」会让面板前后不一致。
 */
const gapReasonOf = entry => (entry?.origin === 'resume' ? 'resume' : 'unstable')

/** 过大的一侧只留长度标记；值本身仍在 entry 里，可经 changeValue 完整读回。 */
export function foldSide(side, foldBytes = FOLD_BYTES) {
  if (!side?.present) return side
  const text = textOfValue(side.value)
  if (text.length <= foldBytes) return side
  return { present: true, omitted: text.length, json: typeof side.value !== 'string' }
}

function viewOfChange(change, foldBytes) {
  const items = change.items || []
  const itemsTotal = Number.isFinite(change.itemsTotal) ? change.itemsTotal : items.length
  return {
    ...change,
    from: foldSide(change.from, foldBytes),
    to: foldSide(change.to, foldBytes),
    itemsTotal,
    itemsOmitted: Math.max(0, itemsTotal - items.length),
  }
}

function changeSummary(changes, from, to) {
  const labels = { description: '角色描述', personality: '性格', scenario: '场景', first_mes: '首条开场白',
    name: '卡名', alternate_greetings: '备选开场白', mes_example: '示例对话' }
  const groups = groupsOf(changes)
  const entries = new Map()
  let unknown = false
  const remember = (book, a, b, before, after) => {
    const data = after ?? before
    const title = [data?.comment, data?.name].find(s => typeof s === 'string' && s.trim())?.trim().slice(0, 48)
    const identity = data?.uid ?? data?.id ?? b ?? a
    entries.set(JSON.stringify([book, identity]), title || '')
  }
  for (const change of changes) {
    if (change.group !== 'worldbook') continue
    const [book, list, key] = tokensOf(change.path)
    if (list !== 'entries') { unknown = true; continue }
    if (key != null) {
      const old = from?.[book]?.entries?.[key], next = to?.[book]?.entries?.[key]
      if (!old && !next) unknown = true
      else remember(book, key, key, old, next)
    } else if (change.structural && change.items?.length && change.itemsTotal <= change.items.length) {
      for (const item of change.items) remember(book, item.indexFrom, item.indexTo,
        change.from?.value?.[item.indexFrom], change.to?.value?.[item.indexTo])
    } else unknown = true
  }
  const core = [...new Set(changes.filter(change => change.group === 'core').map(change => labels[tokensOf(change.path)[0]] || '其他核心字段'))]
  return groups.map(group => {
    if (group.id === 'core' && core.length <= 3) return core.join('、')
    if (group.id === 'worldbook' && !unknown && entries.size && entries.size <= 3 && [...entries.values()].every(Boolean))
      return '世界书：' + [...entries.values()].join('、')
    if (group.id === 'worldbook' && !unknown && entries.size) return '世界书 ' + entries.size + ' 条'
    return group.label + ' ' + group.count + ' 项'
  }).join('；')
}

function viewOfEntry(entry, foldBytes, context = {}, cardFoldBytes = foldBytes) {
  const rawChanges = entry.changes || []
  const changes = rawChanges.map(change => viewOfChange(change, foldBytes))
  const total = totalOf(entry)
  // 完整前态/终态只用于宿主侧重算（changePage / itemPage），不进任何返回。
  const { degraded, ...rest } = entry
  const entryCards = cardFoldBytes !== null && cardFoldBytes !== false
    ? projectEntryCards(rawChanges, {
      fromBody: degraded?.from ?? context.fromBody ?? null,
      toBody: degraded?.to ?? context.toBody ?? null,
    }).map(card => foldEntryCard(card, foldSide, cardFoldBytes))
    : undefined
  return {
    ...rest,
    degradedTotal: degraded ? degraded.total : null,
    changesTotal: total,
    summary: entry.summary || (total === changes.length ? changeSummary(changes) : ''),
    // 只有「完整前态与终态都在同一条记录里」时才可逐条重算；旧格式的 truncated 条目只能给总数。
    changesReadable: degraded ? true : !(Number(entry.truncated) > 0),
    truncated: Math.max(0, total - changes.length),
    // 分组只在展示层：核心组展开、其余折叠，客户端据此折叠不糊屏。
    groups: groupsOf(changes),
    changes,
    ...(entryCards !== undefined ? { entryCards } : {}),
  }
}

/**
 * 从最新一条往回按字节攒一页；游标是此页最旧一条的序号，下一页取更小的序号。
 * 单条自身超预算时整条二次折叠（只留路径与长度标记），所以任何记录都至少能出现在某一页里，
 * 值本身仍可由 changeValue 分块读回——不隐藏、不丢弃。
 */
function pageBack(entries, { before, maxBytes, foldBytes = FOLD_BYTES, contextOf } = {}) {
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.min(maxBytes, PAGE_BYTES) : PAGE_BYTES
  const at = before === undefined || before === null || before === ''
    ? entries.length
    : entries.findIndex(entry => String(entry.seq) === String(before))
  const stop = at < 0 ? entries.length : at
  const items = []
  let bytes = 0
  for (let index = stop - 1; index >= 0; index -= 1) {
    const raw = entries[index]
    const ctx = typeof contextOf === 'function' ? contextOf(raw, index) : {}
    let view = viewOfEntry(raw, foldBytes, ctx, foldBytes)
    if (JSON.stringify(view).length > limit) view = viewOfEntry(raw, foldBytes, ctx, 0)
    if (JSON.stringify(view).length > limit) view = viewOfEntry(raw, foldBytes, ctx, null)
    if (JSON.stringify(view).length > limit) view = viewOfEntry(raw, 0, ctx, null)
    const size = JSON.stringify(view).length
    if (items.length && bytes + size > limit) break
    items.unshift(view)
    bytes += size
  }
  const cursor = items.length && stop - items.length > 0 ? items[0].seq : null
  return { items, cursor }
}

/** 卡 id → 分片目录名：保留可读前缀，后缀用 id 摘要保证唯一。 */
export function shardOf(card) {
  const text = String(card ?? '')
  const readable = text.replace(/[^\w.-]+/g, '_').replace(/^[._-]+|_+$/g, '').slice(0, 60) || 'card'
  return readable + '-' + createHash('sha1').update(text).digest('hex').slice(0, 8)
}

/** 只允许删除自动建立、尚未产生任何增量或元数据的首采基线。 */
export function isEmptyFirstCaptureState(state) {
  if (!state || state.baseline?.origin !== 'first-capture' || state.seq !== 0
    || state.lines !== 1 || state.entries?.length !== 0 || state.anchors?.length !== 1) return false
  if (state.badLines || state.damaged || state.legacyIncomplete || state.trimmedThrough || state.discard) return false
  if (state.gaps?.length || state.breaks?.length || state.orphan || state.inheritedFrom || state.sourceSeq !== null && state.sourceSeq !== undefined) return false
  if (state.annotations && Object.keys(state.annotations).length) return false
  if (state.hiddenSeqs?.size || state.txIds?.size) return false
  return true
}

/**
 * 改名续链的安全目标：没有可回放分片、正文、增量或元数据的目标可以被原子迁移覆盖。
 * 索引里残留的 inheritedFrom 不足以证明目标已有历史，必须由实际分片验证。
 */
export function isRecoverableMoveTargetState(state) {
  if (!state) return true
  if (state.lines || state.entries?.length || state.baseline || state.anchors?.length || state.seq) return isEmptyFirstCaptureState(state)
  if (state.pending?.length || state.badLines || state.damaged || state.gaps?.length
    || state.annotations && Object.keys(state.annotations).length || state.hiddenSeqs?.size || state.txIds?.size
    || state.orphan || state.sourceSeq !== null && state.sourceSeq !== undefined || state.discard || state.trimmedThrough) return false
  if (state.inheritedFrom && !state.recoverableMoveTarget) return false
  if (state.recoverableMoveTarget) return true
  if (state.indexHistory) return false
  return true
}

/**
 * @param {object} options
 * @param {string} options.dir 插件自有数据区
 * @param {{saveIndex: Function, readIndex: Function}} options.host 宿主侧索引存取
 */
export function createStore({
  dir, host, now = () => new Date().toISOString(), checkpointEvery = 20, keepPerCard = 200,
  recentInIndex = 5, pageBytes = PAGE_BYTES, foldBytes = FOLD_BYTES, inlineChanges = INLINE_CHANGES,
  pendingLimit = PENDING_LIMIT,
  // 启动只建分片元数据，选中卡片或写入时再同步重放正文。
  deferBodies = false,
  // 全局预算按分片实际字节算；测试可调小，生产默认不缩。
  budgetBytes = GLOBAL_BUDGET_BYTES,
} = {}) {
  const cards = new Map()
  let lastError = ''
  // 写不进磁盘的快照：全局一条 FIFO，超限淘汰最早项。它只是待写，不是历史——查询里必须分开说。
  const pending = []
  const discardedByCard = new Map()
  // 淘汰过增量的卡：链上缺了一段，下次能写时必须先补一条完整状态重新锚定，不拿旧链的当前态做增量。
  const gapsOpen = new Set()
  let lastFailure = null
  let recoveredAt = null
  let indexTail = Promise.resolve()
  const drainChains = new Map()
  // 提交效果无法核对（写了一半又读不回来，或有别人同时在写这一片）时，这张卡不许再盲写：
  // 重启重放磁盘才是唯一能给出真相的动作。在此之前只如实挂着待写，不赌一把重复落盘。
  const unknownCards = new Set()
  // 索引里已成功保存过的丢弃累计值（镜像之一）：与分片行取较大值，绝不把两处相加。
  const indexDiscard = new Map()
  // 全局开关：只控制「记不记新的」，历史一条不删。persisted 说的是磁盘，不是内存。
  let settings = { recording: true }
  let settingsSaved = true
  let settingsError = ''
  // 开关的已知性：索引读不出来时我们并不知道磁盘上存的是开还是关。
  // 这时既不采集，也一份索引都不写——savePluginData 是整份替换，写一次就把磁盘上的 false 冲成默认值。
  let settingsKnown = true
  // 这个开关值从哪来：index（索引）/ mirror（自有镜像推断）/ default（初装或旧索引缺字段）。
  let settingsSource = 'index'

  let loaded = false
  // 遇到更高的 schemaVersion 就整体只读：不覆盖、不追加，面板只展示能解释的元信息。
  let frozen = false
  // 只读时能解释的元信息（卡片名、最近序号、条数）；正文一律不给。
  let formatView = null
  // 本次启动做过的迁移：{status:'done'|'failed', from, to, backup, at, message}；没迁移就是 null。
  let migration = null
  // 索引里的迁移出处 {from, backup, at}：这是常驻事实，不是「本次启动的迁移状态」。
  // 只在迁移当次产生、之后每次读索引都要读回来，否则重启后第一次 saveIndex 就把它抹掉。
  let migratedFrom = null
  // 写索引时用的版本号：迁移备份没成功时如实继续写旧版本，不假装已经升级。
  let writeVersion = SCHEMA_VERSION
  // 降级条目没有内联的改动，按需重算一次并留一个槽，避免同一页里翻来覆去重算大卡。

  let memo = null
  // 预算维护放到首屏之后执行，写入和压缩仍共用同一条生命周期队列。
  let budgetTask = Promise.resolve()

  const shardDir = card => path.join(dir, 'history', shardOf(card))
  const logFile = card => path.join(shardDir(card), 'log.jsonl')
  const pendingOf = card => pending.filter(item => item.card === card).length
  // 丢弃数的三份证据：分片里那一行、索引里保存过的值、本进程内存里的累计。
  // 三者都是「这张卡丢了 N 条」的全量，所以取最大值——相加会在重写/重放时把同一处丢弃算两次。
  const persistedDiscardOf = card => Math.max(Number(cards.get(card)?.discard) || 0, Number(indexDiscard.get(card)) || 0)
  const discardedOf = card => Math.max(persistedDiscardOf(card), Number(discardedByCard.get(card)) || 0)

  const newCardState = card => ({
    card, name: '', baseline: null, entries: [], anchors: [], state: null, seq: 0, gaps: [], badLines: 0,
    damaged: false, trimmedThrough: 0, discard: 0,
    // 分片的实际磁盘字节与行数（预算与压缩依据），不是内存对象的估算。
    bytes: 0, lines: 0, lastWrite: 0,
    // 每卡留存条数的上限：全局超预算时会被压得更低，不会被重新抬高。
    keep: keepPerCard,
    // 孤立：卡已不在卡库，历史保留至用户操作。{since}
    orphan: null,
    // 用户确认过的副本继承出处：{card, at}。继承过的链从此与源卡互不依赖。
    inheritedFrom: null, indexHistory: false, recoverableMoveTarget: false,
    annotations: Object.create(null), hiddenSeqs: new Set(), txIds: new Set(), sourceSeq: null, lazy: false, lazyPath: null,
  })

  function record(card) {
    if (!cards.has(card)) cards.set(card, newCardState(card))
    return cards.get(card)
  }

  /**
   * 一次 appendFile = 一行 = 一次提交。但 appendFile 抛错不等于没写进去：
   * 字节可能已经整行落盘，只是调用方拿到了错误（效果未知）。盲目重试就会写出第二个同序号版本。
   * 所以提交前算好这次要写的精确字节与写入前的文件长度，异常后先核对磁盘：
   * - committed：整行已在磁盘上 → 当作提交成功，调用方推进一次内存；
   * - none：一个字节都没写进去 → 重试是安全的；
   * - partial：只写进了这一行的一个前缀，看着像是「我们的」——但读到前缀之后、动手截断之前，
   *   别人可能已经追加了一整行，按旧长度截断就会吞掉别人已提交的记录。公开 API 没有跨实例 CAS，
   *   这个窗口关不掉，所以 partial 一律当 unknown 处理：不自动截断，挂起等重启核对磁盘；
   * - unknown：核不了（读不到、或尾巴不是我们的前缀）→ 不盲写，把错误交给上层如实报「无法确认」。
   * 上一次写在半行处断掉（撕裂）时先补一个换行：新记录必须自成一整行，
   * 不能与撕裂的残行拼在一起被 JSON.parse 吞掉——那是「半提交污染后续链」的另一种形态。
   */
  async function appendLine(card, line) {
    if (!await verifyBeforeWrite()) throw new Error(lastError)
    // 每个写入口都先问格式：状态未知时重读一次索引（同一条闸门），未来格式立刻冻结。
    // 少了这一步，读失败后的第一次写入会把未来格式的原文件整份覆盖、或把旧版不备份就升版。
    if (await settleFormat()) throw new Error('历史处于只读状态（索引是未来或不可解释的格式），不写入')
    if (unknownCards.has(card)) {
      throw new Error('上次提交是否落盘无法核对：重启核对磁盘前不再追加，避免写出重复版本')
    }
    await mkdir(shardDir(card), { recursive: true })
    const file = logFile(card)
    let repaired = ''
    let sizeBefore = 0
    try {
      const handle = await open(file, 'r')
      try {
        const { size } = await handle.stat()
        sizeBefore = size
        if (size > 0) {
          const tail = Buffer.alloc(1)
          await handle.read(tail, 0, 1, size - 1)
          if (tail[0] !== 0x0a) repaired = '\n'
        }
      } finally { await handle.close() }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    const payload = Buffer.from(repaired + JSON.stringify(line) + '\n', 'utf8')
    // 分片的实际磁盘字节与行数：预算与压缩都按它算，不按内存里的对象估。
    const grown = () => {
      const state = record(card)
      state.bytes = Math.max(sizeBefore, 0) + payload.length
      state.lines += 1
      state.lastWrite = Date.now()
    }
    let last = null
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await appendFile(file, payload)
        grown()
        return
      } catch (error) {
        last = error
        const state = await committedState(file, sizeBefore, payload)
        // 已经完整提交：照常返回，调用方只推进一次内存，不重复追加。
        if (state === 'committed') { grown(); return }
        // 核对也失败，或只写进了我们这一行的前缀：不重试、不盲写、也不截断。
        // 半行是我们造成的，但「此刻文件尾还只有我们的半行」这句在截断前就可能失效——截断是不安全的
        // 自动修复，宁可留一行坏行（重启后计为 badLines），也不吞别人已提交的记录。这张卡挂起，
        // 等重启重放磁盘给出真相。
        if (state === 'unknown' || state === 'partial') {
          unknownCards.add(card)
          throw error
        }
      }
    }
    // 三次都没写进去：这就是失败，如实抛出去。绝不因为「重试过」就把没落盘的提交当成功。
    throw last
  }

  /** 核对一次失败提交的实际效果：committed / none / partial / unknown。 */
  async function committedState(file, sizeBefore, payload) {
    try {
      const handle = await open(file, 'r')
      try {
        const { size } = await handle.stat()
        if (size === sizeBefore) return 'none'
        const extra = size - sizeBefore
        if (extra < 0 || extra > payload.length) return 'unknown'
        const tail = Buffer.alloc(extra)
        if (extra > 0) await handle.read(tail, 0, extra, sizeBefore)
        // 多出来的字节必须正是这次要写的那行的一个前缀：别的内容说明有别人在写。
        if (!tail.equals(payload.subarray(0, extra))) return 'unknown'
        return extra === payload.length ? 'committed' : 'partial'
      } finally { await handle.close() }
    } catch { return 'unknown' }
  }

  /**
   * 逐行重放。状态从最近一次 baseline/checkpoint 的完整正文起算，
   * 降级条目自带完整终态；其后的条目按 to 值推进。
   * 撕裂行与坏行计入 badLines 与 gaps（缺口可见），并且不推进状态、不信任后续增量。
   */
  function replay(card, text, state = record(card)) {
    state.baseline = null
    state.entries = []
    state.anchors = []
    state.txIds = new Set()
    state.sourceSeq = null
    state.state = null
    state.seq = 0
    state.gaps = []
    // badLines 是历史累计的损坏证据，重放不清零也不因恢复而消失；
    // damaged 只表示「当前这条链的前态不可信、需要重新锚定」，遇到完整状态行就归零。
    state.badLines = 0
    state.damaged = false
    state.legacyIncomplete = 0
    state.trimmedThrough = 0
    // 链断在这里：这个地方之前与之后的正文接不上，跨过它做对比就会少算改动。
    state.breaks = []
    state.discard = 0
    let body = null
    let revision = null
    // 最近一条完整状态行的序号：压缩重写后它后面的同序号增量已经包含在正文里。
    let anchorSeq = -1
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let parsed
      try { parsed = JSON.parse(line) } catch {
        // 撕裂行（写到一半）：整行作废，缺口必须可见，后续增量不再建在被污染的前态上。
        state.badLines += 1
        state.damaged = true
        body = null
        state.breaks.push(state.seq + 1)
        state.gaps.push({ seq: state.seq + 1, at: null, reason: 'damaged' })
        continue
      }
      if (parsed.type === 'baseline' || parsed.type === 'checkpoint') {
        body = parsed.body ? clone(parsed.body) : null
        revision = parsed.revision ?? null
        // 完整状态行之后的同序号增量是重复的：压缩会把「留存起点状态」写成锚，
        // 起点那一版的 entry 行仍在文件里（版本元信息要留着），它的改动不能再叠一次。
        anchorSeq = Number(parsed.seq) || 0
        // 丢弃是内存里的瞬时事实，落盘时挂在重新锚定的那一行上：重启后缺口照样可见。
        // 这个字段是「该卡到这一行为止的累计丢弃数」，所以取最大值而不是相加：
        // 同一行因为效果未知被重写过两次时，相加会把 5 条说成 10 条。
        // 压缩重写会把历史累积的坏行数搬到锚行上：坏行本身被重写掉了，证据不能跟着消失。
        const bad = Number(parsed.bad) || 0
        if (bad > 0) state.badLines += bad
        const lost = Number(parsed.discard) || 0
        if (lost > 0) {
          if (lost > state.discard) state.discard = lost
          // 同一处丢弃只留一个缺口标记：重复行不是第二处缺口。
          if (!state.gaps.some(gap => gap.reason === 'discard')) {
            state.gaps.push({ seq: Number(parsed.seq) || state.seq, at: parsed.at || null, reason: 'discard' })
          }
        }
        // 完整状态行自成一个新锚点：此前的坏行已成历史证据，后续增量建在完整正文上。
        state.damaged = false
        state.seq = Math.max(state.seq, Number(parsed.seq) || 0)
        // 锚就是「从最近检查点回放」的起点；任意留存版本都由它往前后推得出来。
        if (body) state.anchors.push({ seq: state.seq, kind: parsed.type, reason: parsed.reason || null, body, revision, at: parsed.at || null })
        if (parsed.type === 'baseline') {
          state.baseline = { revision, origin: parsed.origin || 'first-capture', at: parsed.at, seq: Number(parsed.seq) || 0 }
        }
        continue
      }
      if (parsed.type !== 'entry') continue
      // 序号照样前进：坏行不算记录，但它占用的序号不能被后续追加复用。
      state.seq = Math.max(state.seq, Number(parsed.seq) || 0)
      if (parsed.txId) state.txIds.add(String(parsed.txId))
      if (parsed.sourceSeq !== undefined && Number.isInteger(Number(parsed.sourceSeq)) && Number(parsed.sourceSeq) >= 0) {
        state.sourceSeq = state.sourceSeq === null ? Number(parsed.sourceSeq) : Math.max(state.sourceSeq, Number(parsed.sourceSeq))
      }
      if (parsed.degraded?.to) {
        // 降级条目：完整终态就在同一行里，不依赖任何独立检查点行，所以它也是锚点。
        body = clone(parsed.degraded.to)
        revision = parsed.revision ?? revision
        state.damaged = false
        state.anchors.push({ seq: state.seq, kind: 'entry', reason: 'degraded', body, revision, at: parsed.at || null })
        state.entries.push(parsed)
        if (parsed.unstable) state.gaps.push({ seq: parsed.seq, at: parsed.at, reason: gapReasonOf(parsed) })
        continue
      }
      // 坏行不推进状态：applyChanges 失败时这一条整条不生效，后续记录的旧值不会建在半个状态上。
      // 已经在锚里的版本（seq <= anchorSeq）不重复应用：锚就是那一版的完整正文。
      if (body && Number(parsed.seq) > anchorSeq) {
        try { body = applyChanges(body, parsed.changes || []) } catch {
          // 旧版本写的降级行（truncated > 0，缺的改动配独立 checkpoint 行）已知不完整，
          // 不是数据损坏：状态交给紧随的检查点，只记「这条只有部分改动」。
          if (Number(parsed.truncated) > 0) {
            state.entries.push(parsed)
            state.legacyIncomplete = (state.legacyIncomplete || 0) + 1
            continue
          }
          state.badLines += 1
          state.damaged = true
          state.breaks.push(Number(parsed.seq) || state.seq + 1)
          state.gaps.push({ seq: parsed.seq, at: parsed.at, reason: 'damaged' })
          continue
        }
      }
      state.entries.push(parsed)
      if (parsed.unstable) state.gaps.push({ seq: parsed.seq, at: parsed.at, reason: gapReasonOf(parsed) })
      revision = parsed.revision ?? revision
    }
    if (body) state.state = { body, revision }
    // 磁盘事实：预算与压缩按实际字节算，不按内存对象估。
    state.bytes = Buffer.byteLength(text, 'utf8')
    state.lines = text.split('\n').filter(line => line.trim()).length
    state.lastWrite = state.lastWrite || 0
    retain(state)
    return state
  }

  function indexShard(card, text) {
    const state = newCardState(card)
    state.lazy = true
    state.lazyPath = logFile(card)
    state.bytes = Buffer.byteLength(text, 'utf8')
    state.lines = text.split('\n').filter(line => line.trim()).length
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let parsed
      try { parsed = JSON.parse(line) } catch {
        state.badLines += 1
        state.damaged = true
        state.gaps.push({ seq: state.seq + 1, at: null, reason: 'damaged' })
        continue
      }
      if (parsed.type === 'baseline' || parsed.type === 'checkpoint') {
        const seq = Number(parsed.seq) || 0
        state.seq = Math.max(state.seq, seq)
        if (parsed.type === 'baseline') state.baseline = { revision: parsed.revision ?? null, origin: parsed.origin || 'first-capture', at: parsed.at || null, seq }
        if (parsed.discard > state.discard) {
          state.discard = Number(parsed.discard) || 0
          if (!state.gaps.some(gap => gap.reason === 'discard')) state.gaps.push({ seq, at: parsed.at || null, reason: 'discard' })
        }
        if (parsed.type === 'baseline' && state.entries.length === 0) state.anchors = [{ seq, kind: parsed.type, reason: null, body: null, revision: parsed.revision ?? null, at: parsed.at || null }]
        continue
      }
      if (parsed.type !== 'entry') continue
      const entry = {
        type: 'entry', card, seq: Number(parsed.seq) || state.seq, at: parsed.at || null,
        revision: parsed.revision ?? null, notifications: parsed.notifications,
        unstable: Boolean(parsed.unstable), origin: parsed.origin || 'observe',
        summary: parsed.summary || '', changesCount: totalOf(parsed),
        ...(parsed.txId ? { txId: parsed.txId } : {}),
        ...(parsed.sourceSeq !== undefined ? { sourceSeq: parsed.sourceSeq } : {}),
        ...(parsed.truncated ? { truncated: parsed.truncated } : {}),
        ...(parsed.large ? { large: true } : {}),
        ...(parsed.degraded ? { degraded: { total: Number(parsed.degraded.total) || 0 } } : {}),
      }
      state.seq = Math.max(state.seq, entry.seq)
      if (entry.txId) state.txIds.add(String(entry.txId))
      if (Number.isInteger(Number(entry.sourceSeq)) && Number(entry.sourceSeq) >= 0) {
        state.sourceSeq = state.sourceSeq === null ? Number(entry.sourceSeq) : Math.max(state.sourceSeq, Number(entry.sourceSeq))
      }
      state.entries.push(entry)
      if (entry.unstable) state.gaps.push({ seq: entry.seq, at: entry.at, reason: gapReasonOf(entry) })
    }
    return state
  }

  function ensureReplay(card) {
    const state = cards.get(card)
    if (!state?.lazy) return state
    try {
      replay(card, readFileSync(state.lazyPath, 'utf8'), state)
      state.lazy = false
      state.lazyPath = null
    } catch (error) {
      state.lazy = false
      state.lazyPath = null
      state.damaged = true
      state.gaps.push({ seq: state.seq + 1, at: null, reason: 'read-failed' })
      fail('capture', error)
    }
    return state
  }
  /**
   * 从「不晚于 seq」的最近锚回放到 seq（含），得到这一版的完整正文。
   * 缺锚返回 null：宁可说这一版不可读，也不拿更早的前态冒充（那正是幻影差异的来源）。
   * complete=false 表示途经旧格式残缺条目（只有部分改动），正文不是完整状态。
   */
  function stateAt(state, seq) {
    const trimmed = Number(state.trimmedThrough) || 0
    let start = null
    // 只用「前置增量没被裁掉」的锚：其余锚的前态与这条留存链之间有缺口，接不上。
    for (const item of state.anchors) {
      if (item.seq < trimmed || item.seq > seq) continue
      if (!start || item.seq > start.seq) start = item
    }
    if (!start) return null
    let body = clone(start.body)
    let complete = true
    for (const entry of state.entries) {
      if (entry.seq <= start.seq || entry.seq > seq) continue
      if (entry.degraded?.to) { body = clone(entry.degraded.to); continue }
      if (Number(entry.truncated) > 0) complete = false
      body = applyChanges(body, entry.changes || [])
    }
    return { body, complete, anchorSeq: start.seq }
  }

  /**
   * 裁剪的根因修复：先算出「最早留存版本」的完整状态并提升成锚，再丢掉它之前的增量。
   * 少了这一步，bodyAt(最早留存) 只能从更早的前态起算，被裁掉的那些改动就变成
   * 幻影差异，而 complete 还是 true。提升必须发生在切片之前——被丢的增量正是它要的那几步；
   * 稳态下上一个边界锚就在 floor-1，所以每次只有一步推导，不是 O(n²) 回放。
   */
  function retain(state) {
    const keep = Math.max(1, Math.floor(Number(state.keep) || keepPerCard))
    if (state.entries.length <= keep) return
    const floor = state.entries[state.entries.length - keep].seq
    let body = null
    try { body = stateAt(state, floor)?.body || null } catch { body = null }
    const dropped = state.entries.slice(0, state.entries.length - keep)
    state.entries = state.entries.slice(-keep)
    const cut = dropped[dropped.length - 1].seq
    state.trimmedThrough = Math.max(Number(state.trimmedThrough) || 0, cut)
    // 被裁掉的锚与「现在会误导」的边界锚一起清掉：边界锚随后用算出来的完整状态重建。
    state.anchors = state.anchors.filter(anchor => anchor.seq >= floor)
    // 推不出完整状态就不立锚：这些版本如实算「不可回放」，不给一个半截状态冒充完整版本。
    if (!body) return
    if (state.anchors.some(anchor => anchor.seq === floor)) return
    pushAnchor(state, { seq: floor, kind: 'checkpoint', reason: 'retain', body, revision: null, at: state.entries[0]?.at || null })
  }

  /** 同一序号只留一个锚：重放、降级条目与检查点可能在同一版本给两次。 */
  function pushAnchor(state, anchor) {
    state.anchors = state.anchors.filter(item => item.seq !== anchor.seq)
    state.anchors.push({ ...anchor, body: clone(anchor.body) })
    state.anchors.sort((left, right) => left.seq - right.seq)
  }

  /**
   * 压缩：把分片文件按「留住的那部分」重写一遍，让磁盘字节真的变小。
   * 保留的东西一条不少：
   * - 最早留存版本的**完整状态锚**（裁剪时算出来的那一份），它上面挂着这一支链的坏行数与丢弃数；
   * - 基线元信息（去掉正文，锚已由边界检查点承担）；
   * - 留存条目行的**原始字节**——正文一个字符都不重写，历史记录不被「顺手改正」；
   * - 其余检查点行整行丢掉：它们只是回放加速，边界锚之后照样能推。
   * 写临时文件再 rename：rename 失败时原文件一个字节没动，旧史不丢。
   */
  async function compact(card, state) {
    ensureReplay(card)
    state = cards.get(card) || state
    const before = state.bytes || 0
    const kept = state.entries
    if (!kept.length) return { ok: false, error: '没有可留存的条目，不压缩', before, after: before }
    const floor = kept[0].seq
    const keepSeqs = new Set(kept.map(entry => String(entry.seq)))
    let text = ''
    try { text = await readFile(logFile(card), 'utf8') } catch (error) {
      if (error.code === 'ENOENT') return { ok: false, error: '分片文件不在了', before, after: before }
      throw error
    }
    const head = []
    const body = []
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let parsed
      try { parsed = JSON.parse(line) } catch { continue }
      if (parsed.type === 'baseline') {
        // 基线元信息留着（面板要显示 r0/首次采集），正文去掉：边界锚已经承担回放起点。
        head.push(JSON.stringify({ type: 'baseline', card, seq: Number(parsed.seq) || 0, at: parsed.at || null, revision: parsed.revision ?? null, origin: parsed.origin || 'first-capture' }))
        continue
      }
      if (parsed.type === 'entry') {
        // 原始行照抄：不留存的不写，留存的字节不动。
        if (keepSeqs.has(String(parsed.seq))) body.push(line)
        continue
      }
      // 检查点行一律不搬：边界锚会重新写一条。
    }
    const start = stateAt(state, floor)
    // 推不出边界状态就不许压：删掉检查点行会让这条链再也回放不出来。
    // 宁可文件大一点，也不把「留存版本可重建」这条前提换掉。
    if (!start?.body) {
      state.compactError = '留存的起点推不出完整状态：不压缩，历史保持原样'
      return { ok: false, error: state.compactError, before, after: before }
    }
    const anchor = start?.body
      ? JSON.stringify({
        type: 'checkpoint', card, seq: floor, at: kept[0].at || null,
        revision: null, reason: 'retain', body: start.body,
        // 压缩把坏行与丢弃的**证据**搬到边界锚上：行没了，事实不能跟着消失。
        ...(state.badLines > 0 ? { bad: state.badLines } : {}),
        ...(state.discard > 0 ? { discard: state.discard } : {}),
        // 迁移出处随分片留档：压缩不抹掉「这份历史是从哪一版迁来的」。
        ...(migratedFrom ? { migratedFrom: clone(migratedFrom) } : {}),
      })
      : ''
    const next = [...head, ...(anchor ? [anchor] : []), ...body].join('\n') + '\n'
    const temp = logFile(card) + '.compact'
    try {
      await writeFile(temp, next, 'utf8')
      await rename(temp, logFile(card))
    } catch (error) {
      // 原文件没动：旧史一条不少。临时文件尽力清掉，清不掉也只是垃圾。
      try { await unlink(temp) } catch { /* 留个垃圾文件不影响读 */ }
      state.compactError = messageOf(error)
      fail('compact', error)
      return { ok: false, error: messageOf(error), before, after: before }
    }
    state.compactError = ''
    state.bytes = Buffer.byteLength(next, 'utf8')
    state.lines = next.split('\n').filter(line => line.trim()).length
    state.lastWrite = Date.now()
    state.compacted = { at: now(), before, after: state.bytes, floor }
    // 文件里现在只剩边界锚：内存里的锚也收到同一处，否则进程内比重启后多几个「回放加速点」，
    // 两边算出来的可读起点就可能不一致。边界锚之后照样能推，只是每次多走几步。
    state.anchors = state.anchors.filter(item => item.seq === floor)
    if (!state.anchors.length) pushAnchor(state, { seq: floor, kind: 'checkpoint', reason: 'retain', body: start.body, revision: null, at: kept[0].at || null })
    return { ok: true, before, after: state.bytes, floor }
  }

  /**
   * 全局预算按**分片实际磁盘字节**算。超了就压最胖的那张卡：先降它的留存条数，
   * 再真写一次文件。压到只剩一条还超，就如实报「超出」，不假装预算生效。
   */
  async function enforceBudget() {
    if (frozen) {
      const bytes = totalBytes()
      return { bytes, limit: budgetBytes, exceeded: bytes > budgetBytes, trimmed: [], blocked: 'read-only' }
    }
    const trimmed = []
    // 自动首采没有正文增量、标注、隐藏、缺口或迁移出处，删除它不会丢失任何历史事实。
    // 这条清理不触碰孤立链或任何包含增量的分片，预算压力只能由安全空基线先承担。
    for (const state of [...cards.values()]) {
      if (!isEmptyFirstCaptureState(state) || !state.bytes || pendingOf(state.card) || unknownCards.has(state.card)) continue
      try {
        const before = state.bytes
        await commitLifecycle(state.card, null, null)
        await pruneEmptyCardDirs(state.card)
        trimmed.push({ card: state.card, before, after: 0, reason: 'empty-first-capture' })
      } catch (error) {
        fail('compact', error)
      }
    }
    for (let guard = 0; guard < 50; guard += 1) {
      const bytes = totalBytes()
      if (bytes <= budgetBytes) return { bytes, limit: budgetBytes, exceeded: false, trimmed }
      // 只剩一版的卡没得压：再压就把它唯一的可回放状态也丢了。
      const candidate = [...cards.values()]
        .filter(state => state.entries.length > 1)
        .sort((left, right) => (right.bytes || 0) - (left.bytes || 0))[0]
      if (!candidate) return { bytes, limit: budgetBytes, exceeded: true, trimmed }
      // ponytail: keep 只降不升——删掉别的卡腾出预算后，这张卡的上限仍停在压到的那一档
      // （已删的版本本来也回不来，抬高只会影响以后的留存）。真需要「预算宽松时回到 200 条」再谈。
      const want = Math.max(1, Math.floor(candidate.entries.length * 0.7))
      candidate.keep = Math.min(Math.floor(Number(candidate.keep) || keepPerCard), want)
      retain(candidate)
      const done = await compact(candidate.card, candidate)
      if (done.ok) {
        trimmed.push({ card: candidate.card, before: done.before, after: done.after, floor: done.floor })
        continue
      }
      // 压缩没成功也要往下走一步，否则同一个候选会被反复挑中死循环。
      candidate.keep = Math.max(1, Math.floor(Number(candidate.keep) || keepPerCard) - 1)
      retain(candidate)
    }
    return { bytes: totalBytes(), limit: budgetBytes, exceeded: true, trimmed }
  }

  function scheduleBudgetMaintenance() {
    const next = budgetTask.catch(() => {}).then(() => lifecycle(() => enforceBudget()))
    budgetTask = next.catch(() => {})
    return next
  }

  function totalBytes() {
    let sum = 0
    for (const state of cards.values()) sum += Number(state.bytes) || 0
    return sum
  }

  function libraryIds(list) {
    if (!Array.isArray(list) || list.some(item => typeof item?.id !== 'string' || !item.id)) {
      throw new Error('未能确认卡库列表')
    }
    return new Set(list.map(item => item.id))
  }

  async function syncLibrary(list) {
    const present = libraryIds(list)
    let changed = false
    for (const state of cards.values()) {
      if (state.card.startsWith('wb:')) continue
      if (present.has(state.card)) {
        if (state.orphan) { state.orphan = null; changed = true }
      } else if (!state.orphan && (state.lines || state.baseline || state.entries.length)) {
        state.orphan = { since: now() }
        changed = true
      }
    }
    if (changed) await saveIndex()
    return { orphaned: [...cards.values()].filter(state => !state.card.startsWith('wb:') && state.orphan).map(state => state.card), present: [...present] }
  }

  function clearCardAux(card) {
    for (let i = pending.length - 1; i >= 0; i -= 1) if (pending[i].card === card) pending.splice(i, 1)
    discardedByCard.delete(card)
    indexDiscard.delete(card)
    gapsOpen.delete(card)
    unknownCards.delete(card)
    memo = null
  }

  async function requireWritable() {
    if (await settleFormat() || !settingsKnown) throw new Error('历史处于只读或索引状态未知，不改动')
  }

  function orphanOf(card, present) {
    const state = cards.get(card)
    if (card.startsWith('wb:') || present.has(card) || !state || !(state.baseline || state.entries.length || state.orphan || state.lines)) {
      throw new Error('不是可操作的孤立历史：' + card)
    }
    return state
  }

  async function stageLog(card, text, temp = logFile(card) + '.replace') {
    await mkdir(shardDir(card), { recursive: true })
    try {
      await writeFile(temp, text, { encoding: 'utf8', flag: 'wx' })
      return temp
    } catch (error) {
      if (error.code !== 'EEXIST') await unlink(temp).catch(() => {})
      throw error
    }
  }

  // ponytail: 单进程全局写队列，跨卡预算裁剪也走这把锁；写吞吐不足再拆分。
  // 调用方另锁相关卡的采集；一笔迁移完成或恢复前，不启动其他写操作。
  let lifecycleTail = Promise.resolve()
  async function verifyBeforeWrite() {
    if (frozen) return false
    if (typeof host.verifyWrite !== 'function') return true
    try {
      await host.verifyWrite()
      return !frozen
    } catch (error) {
      const message = '检测到历史索引异写，已冻结为只读：' + messageOf(error)
      freeze(null, message)
      settingsError = '索引异写冲突：历史只读，设置未写盘'
      lastFailure = { stage: 'verify', message: messageOf(error), at: now() }
      return false
    }
  }
  function lifecycle(fn) {
    const next = lifecycleTail.then(async () => {
      if (moveRecoveryBlocked) throw new Error(lastError)
      if (!await verifyBeforeWrite()) throw new Error(lastError)
      return fn()
    })
    lifecycleTail = next.catch(() => {})
    return next
  }

  let moveRecoveryBlocked = false
  function blockMoveRecovery(index, error) {
    moveRecoveryBlocked = true
    freeze(index, '历史迁移需要重启恢复：' + messageOf(error))
  }

  const moveMarker = path.join(dir, 'history', 'move.json')
  const moveStage = (card, id) => logFile(card) + '.move-' + id
  const parkedLog = (source, id) => logFile(source) + '.parked-' + id
  const digest = data => createHash('sha256').update(data).digest('hex')
  const missing = error => { if (error.code !== 'ENOENT') throw error; return null }

  async function logDigest(file) {
    const stat = await lstat(file).catch(missing)
    if (!stat) return null
    if (!stat.isFile()) throw new Error('迁移文件不是普通文件')
    return digest(await readFile(file))
  }

  async function finishMove(artifact) {
    await unlink(artifact).catch(missing)
    await unlink(moveMarker)
  }

  async function recoverMove() {
    const exists = await lstat(moveMarker).catch(missing)
    if (!exists) return
    if (!exists.isFile()) throw new Error('迁移标记不是普通文件')
    const { source, card, id, sourceHash, targetHash, nextHash, inheritedFrom, keep, name, metadata = null } = JSON.parse(await readFile(moveMarker, 'utf8'))
    const validMetadata = metadata === null || (metadata && typeof metadata === 'object' && !Array.isArray(metadata)
      && metadata.annotations && typeof metadata.annotations === 'object' && !Array.isArray(metadata.annotations)
      && Object.entries(metadata.annotations).every(([seq, text]) => /^\d+$/.test(seq) && typeof text === 'string')
      && Array.isArray(metadata.hiddenSeqs) && metadata.hiddenSeqs.every(seq => Number.isInteger(seq) && seq >= 0)
      && Array.isArray(metadata.txIds) && metadata.txIds.every(txId => typeof txId === 'string' && txId)
      && (metadata.sourceSeq === null || Number.isInteger(metadata.sourceSeq) && metadata.sourceSeq >= 0))
    if (typeof source !== 'string' || !source || typeof card !== 'string' || !card || shardOf(source) === shardOf(card)
      || typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)
      || inheritedFrom?.card !== source || inheritedFrom.kind !== 'move'
      || !Number.isInteger(keep) || keep < 1 || typeof name !== 'string' || !validMetadata
      || ![sourceHash, nextHash, ...(targetHash === null ? [] : [targetHash])].every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))) throw new Error('迁移标记无效')
    const stage = moveStage(card, id), parked = parkedLog(source, id)
    const held = await logDigest(parked), original = await logDigest(logFile(source))
    const prepared = await logDigest(stage), target = await logDigest(logFile(card))
    // 清理可能已完成、但标记删除失败。用权威日志区分提交与回滚，不复活已退役的源。
    if (!original && !prepared && target === nextHash && (!held || held === sourceHash)) {
      return { source, card, inheritedFrom, keep, name, metadata, parked }
    }
    if ((prepared && prepared !== nextHash) || (held ? held !== sourceHash || original || !prepared : original !== sourceHash) || target !== targetHash) {
      throw new Error('迁移恢复材料不一致')
    }
    if (held) await rename(parked, logFile(source))
    await finishMove(stage)
  }

  async function persistMove(parked) {
    const saved = await saveIndex()
    if (!saved.ok) throw new Error(saved.error)
    await finishMove(parked)
  }

  async function commitMove(card, nextText, configure, source, validate, sourceHash) {
    const candidate = replay(card, nextText, newCardState(card))
    const result = configure(candidate)
    const { inheritedFrom, keep, name } = candidate
    const metadata = { annotations: clone(candidate.annotations), hiddenSeqs: [...candidate.hiddenSeqs], txIds: [...candidate.txIds], sourceSeq: candidate.sourceSeq }
    const id = randomUUID()
    const targetHash = await logDigest(logFile(card))
    const stage = await stageLog(card, nextText, moveStage(card, id))
    const parked = parkedLog(source, id)
    const stagedMarker = moveMarker + '.' + id
    let marked = false, parkedSource = false
    try {
      if (await lstat(moveMarker).catch(missing)) throw new Error('已有历史迁移标记，不覆盖')
      await writeFile(stagedMarker, JSON.stringify({ source, card, id, sourceHash, targetHash, nextHash: digest(nextText), inheritedFrom, keep, name, metadata }), { flag: 'wx' })
      await rename(stagedMarker, moveMarker)
      marked = true
      if (await logDigest(logFile(source)) !== sourceHash || await logDigest(logFile(card)) !== targetHash) {
        throw new Error('源或目标历史已变化，不迁移')
      }
      await rename(logFile(source), parked)
      parkedSource = true
      await validate()
      // 目标换名是提交点；此之前公共卡表和索引都没有迁移暂态。
      await rename(stage, logFile(card))
    } catch (error) {
      try {
        if (parkedSource) await rename(parked, logFile(source))
        if (marked) await finishMove(stage)
        else {
          await unlink(stagedMarker).catch(() => {})
          await unlink(stage).catch(() => {})
          if (await lstat(moveMarker).catch(missing)) throw error
        }
      } catch (again) { blockMoveRecovery(null, again) }
      throw error
    }
    cards.set(card, candidate)
    cards.delete(source)
    clearCardAux(card)
    clearCardAux(source)
    try { await persistMove(parked) }
    catch (error) { blockMoveRecovery(null, error) }
    return result
  }

  async function commitLifecycle(card, nextText, configure, validate) {
    const old = cards.get(card)
    const oldDiscard = indexDiscard.get(card)
    const oldVolatileDiscard = discardedByCard.get(card)
    const temp = nextText === null ? null : await stageLog(card, nextText)
    cards.delete(card)
    indexDiscard.delete(card)
    discardedByCard.delete(card)
    let result
    try {
      if (nextText !== null) result = configure(replay(card, nextText))
      const saved = await saveIndex()
      if (!saved.ok) throw new Error(saved.error)
      if (validate) await validate()
      if (temp) await rename(temp, logFile(card))
      else await unlink(logFile(card)).catch(missing)
    } catch (error) {
      if (old) cards.set(card, old)
      else cards.delete(card)
      indexDiscard.delete(card)
      if (oldDiscard !== undefined) indexDiscard.set(card, oldDiscard)
      if (oldVolatileDiscard !== undefined) discardedByCard.set(card, oldVolatileDiscard)
      if (temp) await unlink(temp).catch(() => {})
      if (!frozen) await saveIndex()
      throw error
    }
    clearCardAux(card)
    return result
  }

  async function pruneEmptyCardDirs(card) {
    // 目录回收只是清理优化。日志已安全删除时，权限/占用问题不能把成功报告成失败。
    let pruned = true
    for (const target of [shardDir(card), path.join(dir, 'history')]) {
      await rmdir(target).catch(error => {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error?.code)) pruned = false
      })
    }
    return pruned
  }

  const deleteEmptyHistory = (card, readLibrary, verifyRevision) => lifecycle(async () => {
    await requireWritable()
    if (typeof card !== 'string' || !card.trim()) throw new Error('需要卡片 id')
    const present = libraryIds(await readLibrary())
    if (!present.has(card)) throw new Error('人物卡已不在卡库中')
    if (pendingOf(card) || unknownCards.has(card) || !isEmptyFirstCaptureState(cards.get(card))) {
      throw new Error('只有自动创建且没有任何增量或元数据的空历史可删除')
    }
    await verifyRevision?.()
    await commitLifecycle(card, null, null, async () => {
      if (libraryIds(await readLibrary()).has(card) !== true) throw new Error('人物卡已不在卡库中')
    })
    await pruneEmptyCardDirs(card)
    return { ok: true, card, removed: true }
  })

  const deleteOrphan = (card, readLibrary) => lifecycle(async () => {
    await requireWritable()
    orphanOf(card, libraryIds(await readLibrary()))
    await commitLifecycle(card, null, null, async () => {
      if (libraryIds(await readLibrary()).has(card)) throw new Error('原卡已在卡库中，不是孤立历史')
    })
    await pruneEmptyCardDirs(card)
    return { ok: true, card }
  })

  function checkShot(shot) {
    if (!shot?.body || typeof shot.body !== 'object' || Array.isArray(shot.body)) throw new Error('需要已保存的卡片快照')
  }

  const resetHistory = (card, shot) => lifecycle(async () => {
    await requireWritable()
    if (typeof card !== 'string' || !card.trim()) throw new Error('需要卡片 id')
    checkShot(shot)
    const name = shot.name || cards.get(card)?.name || ''
    const baseline = { seq: 0, at: now(), revision: shot.revision ?? null, origin: 'reset' }
    const text = JSON.stringify({ type: 'baseline', card, ...baseline, body: shot.body }) + '\n'
    return commitLifecycle(card, text, state => {
      state.name = name
      return { ok: true, card, baseline }
    })
  })

  const moveOrphan = (card, source, readLibrary, shot, verifyRevision) => lifecycle(async () => {
    await requireWritable()
    const validate = async () => {
      const present = libraryIds(await readLibrary())
      const origin = orphanOf(source, present)
      if (!present.has(card) || card === source) throw new Error('目标必须是另一张现存卡')
      await verifyRevision?.()
      return origin
    }
    const origin = await validate()
    checkShot(shot)
    const target = cards.get(card)
    if (pendingOf(card) || pendingOf(source) || unknownCards.has(card) || unknownCards.has(source)) {
      throw new Error('存在待写或待核对历史，不能迁移')
    }
    let targetShardPresent = false
    try {
      await lstat(logFile(card))
      targetShardPresent = true
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    if (targetShardPresent && !target) {
      throw new Error('目标分片存在但无法确认其内容，不覆盖也不合并')
    }
    if (target && !isRecoverableMoveTargetState(target)) {
      throw new Error('目标已有独立历史，不覆盖也不合并')
    }
    const raw = await readFile(logFile(source))
    const text = raw.toString('utf8')
    if (!text.trim()) throw new Error('源卡分片没有可迁移的历史')
    const lines = text.split('\n').filter(line => line.trim()).map(line => {
      try {
        const row = JSON.parse(line)
        return JSON.stringify({ ...row, card })
      } catch { return line }
    })
    const at = now()
    const inheritedFrom = { card: source, at, entries: origin.entries.length, kind: 'move' }
    const from = origin.state?.body
    const seq = origin.seq + 1
    const changes = from ? diffBodies(from, shot.body).changes : []
    // 不伪造未知前态；已满额时只写衔接检查点，不为迁移挤掉一条源历史。
    if (changes.length && origin.entries.length < origin.keep) {
      const degraded = changes.length > inlineChanges
      lines.push(JSON.stringify({ type: 'entry', card, seq, at, revision: shot.revision, origin: 'migration',
        summary: changeSummary(changes, from, shot.body), changes: degraded ? stableOrder(changes).slice(0, inlineChanges) : changes,
        ...(degraded ? { degraded: { total: changes.length, from, to: shot.body } } : {}) }))
    }
    lines.push(JSON.stringify({ type: 'checkpoint', card, seq: changes.length || !from ? seq : origin.seq,
      at, reason: 'migration', revision: shot.revision, body: shot.body, discard: discardedOf(source) }))
    return commitMove(card, lines.join('\n') + '\n', state => {
      state.name = shot.name || target?.name || ''
      state.inheritedFrom = inheritedFrom
      state.keep = origin.keep
      state.annotations = Object.assign(Object.create(null), origin.annotations)
      state.hiddenSeqs = new Set(origin.hiddenSeqs)
      state.txIds = new Set(origin.txIds)
      state.sourceSeq = origin.sourceSeq
      retain(state)
      return { ok: true, card, source, entries: inheritedFrom.entries, inheritedFrom }
    }, source, validate, digest(raw))
  })

  /**
   * 副本继承：只在用户确认来源后执行，把源卡这一支链**复制**到副本自己的分片里。
   * 复制而不是共用：源卡之后被清理、过期、删掉，副本的历史仍然完整可重放。
   * 不读任何未公开的 meta.id——来源是用户指认的，证据如实记在索引里。
   */
  async function inheritFrom(target, source) {
    if (!target || !source) throw new Error('需要 target 与 source 两个历史 id')
    if (target === source) throw new Error('源与目标是同一条历史，没有可继承的内容')
    if (target.startsWith('wb:') !== source.startsWith('wb:')) throw new Error('人物卡与独立世界书历史不能跨命名空间继承')
    if (frozen) throw new Error('历史处于只读状态（索引是未来或不可解释的格式），不写回')
    if (await settleFormat()) throw new Error('历史处于只读状态（索引是未来或不可解释的格式），不写回')
    const origin = cards.get(source)
    if (!origin || !origin.entries.length) throw new Error('源卡没有可继承的历史：' + source)
    const existing = cards.get(target)
    if (existing && existing.entries.length) throw new Error('副本已有自己的历史，不覆盖也不拼接：' + target)
    let text = ''
    try { text = await readFile(logFile(source), 'utf8') } catch (error) {
      throw new Error('源卡分片读不出来（' + messageOf(error) + '），不继承')
    }
    // 逐行改写 card 字段：副本拿到的是自己的一份完整链，行里没有指向源卡的引用。
    const lines = []
    let kept = 0
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let parsed
      try { parsed = JSON.parse(line) } catch { continue }
      parsed.card = target
      if (parsed.type === 'entry') kept += 1
      lines.push(JSON.stringify(parsed))
    }
    if (!kept) throw new Error('源卡分片里没有可继承的记录：' + source)
    await mkdir(shardDir(target), { recursive: true })
    const temp = logFile(target) + '.inherit'
    try {
      await writeFile(temp, lines.join('\n') + '\n', 'utf8')
      await rename(temp, logFile(target))
    } catch (error) {
      try { await unlink(temp) } catch { /* 垃圾文件不影响读 */ }
      throw new Error('副本分片写不进去（' + messageOf(error) + '），源卡历史未改动')
    }
    // 副本自己重放一遍：内存里的条目、锚、序号全部来自它自己的文件。
    replay(target, lines.join('\n') + '\n')
    const state = record(target)
    state.inheritedFrom = { card: source, at: now(), entries: kept }
    // 继承来的历史归副本所有：源卡的孤立标记不跟着过来。
    state.orphan = null
    await saveIndex()
    return { card: target, source, entries: kept, inheritedFrom: { ...state.inheritedFrom } }
  }

  /**
   * 可读版本的起点：某一版能被完整回放，条件是「存在一个不晚于它的锚，且从该锚到它之间的
   * 每一条增量都还在」。裁剪线 trimmedThrough 之前的锚推不出留存链——它缺了被裁掉的增量，
   * 只有裁剪线之后的锚算数，它自己与其后的版本都可读。
   * 没有这样的锚就返回 null：哪些版本可读就如实说不可读，不拿别的前态凑一个「看起来完整」。
   */
  function readableFromOf(state) {
    const trimmed = Number(state.trimmedThrough) || 0
    let from = null
    for (const anchor of state.anchors) {
      if (anchor.seq < trimmed) continue
      if (from === null || anchor.seq < from) from = anchor.seq
    }
    return from
  }

  /**
   * 只读时能如实说的部分：版本号、卡片名、最近序号与条数。
   * 未来/不可解释格式的正文一律不解释——宁可少说，也不猜别人的字段含义。
   */
  function explainable(index) {
    const cards = []
    const view = index && typeof index.cards === 'object' && index.cards ? index.cards : {}
    for (const card of Object.keys(view)) {
      const item = view[card] || {}
      cards.push({
        card,
        name: typeof item.name === 'string' ? item.name : '',
        lastSeq: Number.isFinite(Number(item.lastSeq)) ? Number(item.lastSeq) : null,
        entries: Array.isArray(item.entries) ? item.entries.length : null,
        baselineAt: item.baseline?.at || null,
      })
    }
    return { schemaVersion: index?.schemaVersion ?? null, supported: SCHEMA_VERSION, updatedAt: index?.updatedAt || null, cards }
  }

  /**
   * 旧版索引 → 当前版本：先落一份完整备份，再改写索引；两步顺序不能反。
   * 备份是「我们读到的那份索引」的完整 JSON（宿主只给解析后的对象，不给原始字节），
   * 回滚时把它写回 plugin-data 即可。备份失败就不升级：索引继续按旧版本写，
   * 下次启动重试——不留下「升了一半又没得回滚」的中间态。
   * 重做是幂等的：同一份备份文件名会被真实旧索引覆盖，不会堆出第二份。
   */
  async function migrate(index) {
    const from = Number(index.schemaVersion)
    const at = now()
    // 索引里记的出处用 / 分隔：跨平台读得懂，不随本机分隔符变化。
    const backup = 'backups/index-v' + from + '.json'
    try {
      await mkdir(path.join(dir, 'backups'), { recursive: true })
      await writeFile(path.join(dir, backup), JSON.stringify(index), 'utf8')
    } catch (error) {
      migration = { status: 'failed', from, to: SCHEMA_VERSION, backup: null, at, message: messageOf(error) }
      writeVersion = from
      // 文案不能以「索引」开头：成功写一次索引会清掉以「索引」开头的错误，而这句得留着。
      lastError = '迁移备份没写成（' + messageOf(error) + '）：索引保持 ' + from + ' 版不覆盖，下次启动重试'
      return
    }
    writeVersion = SCHEMA_VERSION
    migration = { status: 'done', from, to: SCHEMA_VERSION, backup, at, message: '' }
    migratedFrom = { from, backup, at }
  }

  /**
   * 自有镜像：只记「上一次确认落盘的开关值」。它不是权威，只是宿主把索引读成 null 时
   * 唯一能对照的线索——读回来只当推断，界面上要标出来源。
   */
  let mirrorWritten = null
  async function writeMirror(recording) {
    const value = Boolean(recording)
    // 每次成功写索引都跟着写一遍文件太浪费：值没变就不再落盘。
    if (mirrorWritten === value) return
    try {
      await writeFile(path.join(dir, 'settings.json'), JSON.stringify({ v: 1, recording: value, at: now() }), 'utf8')
      mirrorWritten = value
    } catch { /* 镜像写不成不改变事实：索引才是主存 */ }
  }

  async function readMirror() {
    try {
      const parsed = JSON.parse(await readFile(path.join(dir, 'settings.json'), 'utf8'))
      return typeof parsed?.recording === 'boolean' ? parsed : null
    } catch { return null }
  }

  /** 一次读索引（含一次瞬时失败重读）：首次启动、未知状态下的面板刷新、写前重读共用同一份。 */
  async function readIndexOnce() {
    let index = null
    try { index = await host.readIndex() } catch (error) {
      // 读失败多半是瞬时的（换盘、别处正在写）：立刻重读一次，成功就当没发生。
      let failure = messageOf(error)
      try { index = await host.readIndex(); failure = '' } catch (again) { failure = messageOf(again) }
      return { index: index ?? null, readFailure: failure }
    }
    return { index: index ?? null, readFailure: '' }
  }

  /**
   * 格式闸门：一份刚读到的索引 → 冻结 / 迁移 / 正常。
   * 首次 load、未知状态下的面板刷新（retrySettings）、写前重读（resolveUnknownSettings）全部走这里。
   * 只看 settings 就放行是错的：那会把未来格式整份覆盖成当前版本，也会把旧版不备份就升版。
   * 迁移只做「备份 + 记账」，真正的改写交给调用方的 saveIndex——它知道此刻内存里的卡是否已经重放好。
   */
  async function acceptIndex(index) {
    if (frozen) return 'frozen'
    if (!index) return 'ok'
    const version = index.schemaVersion
    // 解释不了的版本号：不猜它是什么，也绝不覆盖——只展示能解释的元信息。
    if (!Number.isInteger(version) || version < 1) {
      freeze(index, '索引的 schemaVersion ' + JSON.stringify(version) + ' 无法解释（需要 ≥1 的整数）：已按只读处理，不覆盖原文件')
      return 'frozen'
    }
    if (version > SCHEMA_VERSION) {
      freeze(index, '索引格式版本 ' + version + ' 高于本插件支持的 ' + SCHEMA_VERSION + '，已停止读写历史')
      return 'frozen'
    }
    if (version < SCHEMA_VERSION) {
      await migrate(index)
      return migration?.status === 'done' ? 'migrated' : 'ok'
    }
    // 当前版本：出处是索引里的既有事实，读回来原样留着，后续每次写入照旧带回去。
    if (index.migratedFrom && typeof index.migratedFrom === 'object') migratedFrom = clone(index.migratedFrom)
    return 'ok'
  }

  /**
   * 冻结：未来的/不可解释的索引一个字节都不写。设置也随之回到「未确认」——
   * 我们并不知道那份索引里存的是什么开关，说它「已保存」是撒谎。
   */
  function freeze(index, message) {
    frozen = true
    formatView = explainable(index)
    lastError = message
    settingsKnown = false
    settingsSaved = false
    settingsSource = 'unknown'
    settingsError = '索引是未来或不可解释的格式：历史只读，开关既读不出也写不进'
  }

  /** 索引里的开关：只认明确写下的布尔值；缺失按「从没设置过」算默认开启，但不冒充索引里写着 true。 */
  function adoptSettings(index) {
    settings = typeof index.settings?.recording === 'boolean'
      ? { recording: index.settings.recording }
      : { recording: true }
    settingsSource = typeof index.settings?.recording === 'boolean' ? 'index' : 'default'
    settingsError = ''
    if (lastError.startsWith('索引读取失败')) lastError = ''
  }

  /** 索引里的卡片元信息：名字与丢弃累计的第二份镜像。 */
  function applyIndexMeta(index, recoveredMove) {
    if (recoveredMove) {
      const untouched = { ...index.cards }
      delete untouched[recoveredMove.source]
      delete untouched[recoveredMove.card]
      index = { ...index, cards: untouched }
    }
    // 已迁移的源分片若不存在，不从旧摘要复活空链；分片仍在则保留源。
    const moved = new Set(Object.entries(index.cards || {}).flatMap(([card, item]) => {
      const state = cards.get(card)
      const from = item?.inheritedFrom
      return from?.kind === 'move' && state?.lines && state.seq === item.lastSeq ? [from.card] : []
    }))
    for (const card of Object.keys(index.cards || {})) {
      if (!moved.has(card) || cards.has(card)) record(card)
    }
    for (const [card, state] of cards) {
      state.name = index.cards?.[card]?.name || state.name
      const meta = index.cards?.[card] || {}
      state.indexHistory = Boolean(meta.baseline || Number(meta.lastSeq) > 0
        || Array.isArray(meta.entries) && meta.entries.length || Number(meta.entries) > 0)
      for (const gap of Array.isArray(meta.gaps) ? meta.gaps : []) {
        if (gap && typeof gap === 'object' && typeof gap.reason === 'string') {
          const candidate = { seq: Number.isInteger(gap.seq) ? gap.seq : state.seq, at: gap.at || null, reason: gap.reason }
          if (!state.gaps.some(item => item.seq === candidate.seq && item.reason === candidate.reason)) state.gaps.push(candidate)
        }
      }
      for (const txId of Array.isArray(meta.txIds) ? meta.txIds : []) if (typeof txId === 'string' && txId) state.txIds.add(txId)
      if (Number.isInteger(meta.sourceSeq) && meta.sourceSeq >= 0) {
        state.sourceSeq = state.sourceSeq === null ? meta.sourceSeq : Math.max(state.sourceSeq, meta.sourceSeq)
      }
      if (meta.annotations && typeof meta.annotations === 'object' && !Array.isArray(meta.annotations)) {
        for (const [seq, text] of Object.entries(meta.annotations)) {
          if (/^\d+$/.test(seq) && typeof text === 'string') state.annotations[seq] = text
        }
      }
      for (const seq of Array.isArray(meta.hiddenSeqs) ? meta.hiddenSeqs : []) {
        if (Number.isInteger(seq) && seq >= 0) state.hiddenSeqs.add(seq)
      }
      // 孤立发现时间与继承出处从索引恢复；忽略旧索引里的到期字段。
      const orphan = index.cards?.[card]?.orphan
      if (orphan && typeof orphan === 'object' && !state.orphan) state.orphan = { since: orphan.since || null }
      const inherited = index.cards?.[card]?.inheritedFrom
      state.recoverableMoveTarget = Boolean(inherited?.kind === 'move' && !state.lines && !state.entries.length && !state.baseline
        && !(Number(meta.badLines) > 0 || meta.damaged === true))
      if (inherited && typeof inherited === 'object' && !state.inheritedFrom
        && ((state.lines && state.seq === index.cards[card].lastSeq && JSON.stringify(state.baseline) === JSON.stringify(index.cards[card].baseline))
          || (!state.lines && !state.entries.length && !state.baseline))) state.inheritedFrom = clone(inherited)
      // 留存上限只往小里收：索引里存的是这张卡已被压到多少，重启不许悄悄抬回默认。
      const keep = Number(index.cards?.[card]?.keep)
      if (Number.isFinite(keep) && keep >= 1) state.keep = Math.min(keep, Math.floor(Number(state.keep) || keepPerCard))
      const saved = Number(index.cards?.[card]?.discarded) || 0
      if (saved > 0) {
        indexDiscard.set(card, saved)
        // 这张卡从没被补写过，分片里没有带 discard 的行：缺口证据只有索引这一份，
        // 但它在面板上必须和分片里的那条一样可见。同一处丢弃只留一个缺口标记。
        if (saved > (Number(state.discard) || 0)) {
          state.discard = saved
          if (!state.gaps.some(gap => gap.reason === 'discard')) state.gaps.push({ seq: state.seq, at: null, reason: 'discard' })
        }
      }
    }
    if (index.lastError && !lastError) lastError = index.lastError
  }

  /**
   * 未知状态下重读一次索引，顺序固定：读 → 格式闸门（冻结/迁移）→ 采纳设置与卡片元信息。
   * 任何一步都不许跳过闸门。返回 'frozen' | 'unread' | 'unknown' | 'adopted'。
   * 读成 null 时不当依据：宿主对「初装」和「坏索引」都回 null，分不开就维持未知。
   */
  async function reacquire(moved) {
    if (frozen) return 'frozen'
    const { index, readFailure } = await readIndexOnce()
    if (readFailure) return 'unread'
    if (await acceptIndex(index) === 'frozen') return 'frozen'
    // 读成 null：初装与坏索引分不开，不拿它当依据（与启动时同一条判断）。
    if (!index) return 'unknown'
    adoptSettings(index)
    applyIndexMeta(index, moved)
    settingsKnown = true
    settingsSaved = true
    // 迁移只做到「备份已留 + writeVersion 推进」：此刻内存里还没重放分片，
    // 立刻写索引会用空 entries 冲掉旧摘要。改写给后续的正常写入。
    return 'adopted'
  }

  /**
   * 任何写入口（设基线、恢复、用户设置）动手前先问一次格式：状态未知时重读一次索引，
   * 走的是与启动同一条闸门。返回 true 表示「已冻结，不许写」。
   */
  async function settleFormat() {
    if (frozen) return true
    if (!await verifyBeforeWrite()) return true
    if (settingsKnown) return false
    return (await reacquire()) === 'frozen'
  }

  /** 写前重读：不再自己判断格式，只问同一条闸门路径。 */
  async function resolveUnknownSettings() {
    return (await reacquire()) === 'adopted'
  }

  function saveIndex(verified = false) {
    if (!verified) return verifyBeforeWrite().then(ok => ok ? saveIndex(true) : { ok: false, error: lastError })
    // 只读格式：一次都不写（savePluginData 是整份替换，写一次就把未来格式的原文件覆盖掉）。
    if (frozen) return Promise.resolve({ ok: false, error: '历史处于只读状态（索引是未来或不可解释的格式），不写索引' })
    // 设置未知（索引读不出来，且没有可靠推断）：一次 savePluginData 就是整份替换，
    // 写下去会把磁盘上的 recording:false 冲成默认值。宁可不写，也不替用户改设置。
    if (!settingsKnown) {
      return resolveUnknownSettings().then(known => {
        if (!known) return { ok: false, error: settingsError || '开关状态未知，暂不写索引' }
        return saveIndex()
      })
    }
    const view = Object.create(null)
    for (const [card, state] of cards) {
      view[card] = {
        name: state.name,
        annotations: clone(state.annotations),
        hiddenSeqs: [...state.hiddenSeqs].sort((a, b) => a - b),
        txIds: [...state.txIds],
        sourceSeq: state.sourceSeq,
        baseline: state.baseline,
        lastSeq: state.seq,
        badLines: state.badLines,
        // 丢弃累计的第二份镜像：从来没被补写过的卡只有这里能留下证据。
        // 索引也写不进时，health.discarded.unsaved 会如实把这些条数标成「本次没保存」。
        discarded: discardedOf(card),
        entries: state.entries.slice(-recentInIndex).map(entry => ({
          seq: entry.seq, at: entry.at, txId: entry.txId || null, sourceSeq: entry.sourceSeq ?? null, notifications: entry.notifications,
          changes: totalOf(entry), unstable: Boolean(entry.unstable), degraded: Boolean(entry.degraded),
        })),
        // 每卡留存上限（全局超预算时会被压低）与孤立标记都要跨重启。
        keep: Math.floor(Number(state.keep) || keepPerCard),
        ...(state.orphan ? { orphan: clone(state.orphan) } : {}),
        ...(state.inheritedFrom ? { inheritedFrom: clone(state.inheritedFrom) } : {}),
        ...(state.gaps?.length ? { gaps: clone(state.gaps.slice(-50)) } : {}),
      }
    }
    const index = { schemaVersion: writeVersion, updatedAt: now(), lastError, settings: { recording: settings.recording }, cards: view }
    // 迁移出处随索引留档：备份在哪、从哪一版来，回滚时不用猜。
    // 来源是 migratedFrom（迁移当次或上次启动从索引读回的），不是本次启动的 migration——
    // 后者在重启后恒为 null，拿它写会把磁盘上已有的出处抹掉。
    if (migratedFrom) index.migratedFrom = clone(migratedFrom)
    indexTail = indexTail.catch(() => {}).then(async () => {
      try {
        await host.saveIndex(index)
        settingsSaved = true
        settingsError = ''
        // 这次写成功：磁盘与内存一致，来源不再是推断。
        settingsKnown = true
        if (settingsSource !== 'index') settingsSource = 'index'
        // 索引成功落盘后再留一份自有镜像：宿主对坏 JSON 与「没有索引」都回 null，
        // 出了那种事只有这份镜像能说明上一次真的存了个什么。写不成就算了，不假装有。
        await writeMirror(settings.recording)
        for (const card of cards.keys()) indexDiscard.set(card, discardedOf(card))
        if (lastError.startsWith('索引')) lastError = ''
        return { ok: true, error: '' }
      } catch (error) {
        // 索引写不进：indexDiscard 停留在上一次成功保存的值，多出来的丢弃数没地方存。
        // health.discarded.unsaved 会按这个差值如实报出来。
        return { ok: false, error: fail('index', error) }
      }
    })
    return indexTail
  }

  async function load() {
    if (loaded) return
    loaded = true
    const { index, readFailure } = await readIndexOnce()
    // 镜像只在「索引读不出来」或「索引不在了」时才有用，正常启动不白读一次。
    const mirror = readFailure || !index ? await readMirror() : null
    // 未来/不可解释格式：连 settings 都不采纳，直接冻结。
    if (await acceptIndex(index) === 'frozen') return
    let moved
    try { moved = await recoverMove() } catch (error) { blockMoveRecovery(index, error); return }
    if (index) adoptSettings(index)
    else if (readFailure) {
      // 读不到就不许猜：默认的「开启」是「从没设置过」的意思，拿它写盘等于替用户把开关打开。
      // 镜像只是推断（它记的是上一次确认落盘的开关），未确认不采集、不写索引。
      settingsKnown = false
      settingsSaved = false
      settingsSource = mirror ? 'mirror' : 'unknown'
      // 没有镜像时按关闭处理：采集会写盘，未知状态下宁可少记，也不赌一个可能被推翻的「开启」。
      settings = { recording: mirror ? mirror.recording : false }
      settingsError = '索引读取失败：' + readFailure + '；开关状态未知'
        + (mirror ? '，按自有镜像推断为「' + (mirror.recording ? '开启' : '关闭') + '」（推断不是已保存）' : '')
        + '——先不采集，也不写索引，以免覆盖磁盘上的设置'
      lastError = '索引读取失败：' + readFailure
    } else if (mirror) {
      // 宿主对「坏 JSON」与「根本没有索引」都回 null，两者分不开：镜像只是推断。
      // 推断为开也不许开始采集——那会整份替换写盘，把磁盘上的开关冲成默认值。
      settingsKnown = false
      settingsSaved = false
      settingsSource = 'mirror'
      settings = { recording: mirror.recording }
      settingsError = '索引读不回来（损坏或缺失，宿主对两者都回空）：按自有镜像推断为「'
        + (mirror.recording ? '开启' : '关闭') + '」，未确认前不采集、也不写索引'
      lastError = '索引读不回来（损坏或缺失，宿主对两者都回空）：开关按自有镜像推断为「'
        + (mirror.recording ? '开启' : '关闭') + '」，历史从分片重建'
    } else {
      // 初装：没有任何索引也没有镜像，这就是「从没设置过」。
      settings = { recording: true }
      settingsSource = 'default'
      settingsError = ''
    }
    // 索引缺失或过期都能从分片重建：分片首行的 card 字段是权威来源。
    let folders = []
    try { folders = (await readdir(path.join(dir, 'history'), { withFileTypes: true })).filter(item => item.isDirectory()).map(item => item.name) }
    catch (error) { if (error.code !== 'ENOENT') lastError = '历史目录读取失败：' + messageOf(error) }
    for (const folder of folders) {
      let text = ''
      try { text = await readFile(path.join(dir, 'history', folder, 'log.jsonl'), 'utf8') } catch { continue }
      // 分片首行的 card 是权威来源；首行本身被撕裂时继续向后找，不能因为一行坏就把整片历史丢掉。
      let card = ''
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        try { card = JSON.parse(line).card || '' } catch { card = '' }
        if (card) break
      }
      if (card) cards.set(card, deferBodies ? indexShard(card, text) : replay(card, text))
    }
    if (moved) {
      const { source, card, inheritedFrom, keep, name, metadata, parked } = moved
      const state = cards.get(card)
      if (!state?.lines || cards.has(source)) {
        blockMoveRecovery(index, new Error('迁移日志无法重放'))
        return
      }
      Object.assign(state, { inheritedFrom, keep, name })
      if (metadata) {
        state.annotations = Object.assign(Object.create(null), metadata.annotations || {})
        state.hiddenSeqs = new Set(metadata.hiddenSeqs || [])
        state.txIds = new Set([...state.txIds, ...(metadata.txIds || [])])
        if (Number.isInteger(metadata.sourceSeq)) state.sourceSeq = Math.max(state.sourceSeq ?? metadata.sourceSeq, metadata.sourceSeq)
      }
      retain(state)
      try {
        if (index) applyIndexMeta(index, moved)
        else if (await reacquire(moved) !== 'adopted') {
          if (frozen) return // 保留格式闸门的错误及迁移标记。
          throw new Error('索引不可读，无法安全完成已提交迁移')
        }
        await persistMove(parked)
      } catch (error) { blockMoveRecovery(index, error); return }
    } else if (index) applyIndexMeta(index)
    // 迁移成功的落点：备份已留，现在才把索引改写成当前版本（摘要按分片重算，不信旧索引的计数）。
    if (migration?.status === 'done') await saveIndex()
    // 启动时就把磁盘拉回预算内：上一次运行可能留下超预算的历史（预算被调小、或上次压到一半失败）。
    // 只读格式下一字节都不动；失败也算失败，由 health.budget 如实报出来。
    if (!frozen && totalBytes() > budgetBytes) void scheduleBudgetMaintenance()
  }

  /**
   * 基线是一条正常的版本行：手动重设时占一个**新**序号，绝不覆盖留存旧版的序号与正文。
   * 首采基线只在还没有任何记录时发生，所以仍然落在 0（没有旧版本可覆盖）。
   */
  async function setBaseline(card, shot, origin) {
    ensureReplay(card)
    if (!await verifyBeforeWrite()) throw new Error(lastError)
    const state = record(card)
    const at = now()
    const seq = state.baseline || state.entries.length ? state.seq + 1 : state.seq
    await appendLine(card, { type: 'baseline', card, seq, at, revision: shot.revision, origin, body: shot.body })
    state.seq = Math.max(state.seq, seq)
    state.baseline = { revision: shot.revision, origin, at, seq }
    pushAnchor(state, { seq, kind: 'baseline', reason: null, body: clone(shot.body), revision: shot.revision, at })
    state.state = { body: clone(shot.body), revision: shot.revision }
    state.damaged = false
    await saveIndex()
    return state.baseline
  }

  /** 撕裂后重新锚定：只补一条完整状态检查点，历史与基线元信息都保留，缺口照旧可见。 */
  async function recover(card, shot, extra = {}) {
    ensureReplay(card)
    const state = record(card)
    const at = now()
    await appendLine(card, { type: 'checkpoint', card, seq: state.seq, at, revision: shot.revision, body: shot.body, origin: 'recover', ...extra })
    state.state = { body: clone(shot.body), revision: shot.revision }
    state.damaged = false
    // 完整状态已经补上：这条链重新锚定完毕，不再需要「先补锚点」。
    gapsOpen.delete(card)
    state.anchors.push({ seq: state.seq, kind: 'checkpoint', reason: 'recover', body: clone(shot.body), revision: shot.revision, at })
    state.gaps.push({ seq: state.seq, at, reason: 'recover' })
    await saveIndex()
    return { seq: state.seq, at, reason: 'recover' }
  }

  function adopt(card, shot) {
    const state = record(card)
    state.state = { body: clone(shot.body), revision: shot.revision }
    return state
  }

  /**
   * 写不进磁盘的观察先留内存（不是历史，查询里分开说）。
   * 队列是全局一条 FIFO：超限淘汰最早项，丢弃数与缺口都记在卡上，绝不假装写成功。
   */
  function queue(card, shot, meta = {}) {
    // 同一张卡、同一个正文已经排着：合并通知次数，不再排一条。
    // 插件自己的恢复写入会触发 onCardChanged，排队期间那两次观察是同一版内容。
    const same = pending.filter(entry => entry.card === card)
    // ponytail: 正文逐字节比较，最坏 O(队列长度 × 卡大小)；先按 revision 排除大多数，
    // 真遇到大卡再加摘要缓存。
    const twin = same.find(entry => entry.revision === (shot.revision ?? null)
      && JSON.stringify(entry.body) === JSON.stringify(shot.body))
    if (twin) {
      twin.notifications = Math.max(twin.notifications, Math.max(0, Number(meta.notifications) || 0))
      // 同一条内容先以观察排进来、恢复的记账随后才失败：恢复那次的出处不能被并成普通观察。
      if (meta.restore && !twin.restore) {
        twin.restore = clone(meta.restore)
        twin.origin = meta.origin
      }
      return pending.length
    }
    const item = {
      card, body: clone(shot.body), revision: shot.revision ?? null,
      notifications: Math.max(0, Number(meta.notifications) || 0),
      unstable: Boolean(meta.unstable), origin: meta.origin || 'observe', at: now(),
      // 恢复的记账也走同一条队列：补写时它仍然是那条恢复记录，不降级成普通观察。
      restore: meta.restore ? clone(meta.restore) : null,
    }
    pending.push(item)
    let discarded = false
    while (pending.length > Math.max(1, pendingLimit)) {
      discarded = true
      const dropped = pending.shift()
      // 每卡一个累计总数：与分片里那一行的 discard 字段、索引里保存的值是同一个量纲，
      // 所以三者可以取最大值，不会把同一处丢弃重复计。
      discardedByCard.set(dropped.card, Math.max(discardedByCard.get(dropped.card) || 0, persistedDiscardOf(dropped.card)) + 1)
      // 丢弃后这条链缺了一段：此卡下次能写时必须先补完整状态，不能接在已失记录后面做增量。
      gapsOpen.add(dropped.card)
      addGap(dropped.card, { seq: record(dropped.card).seq + 1, at: dropped.at, reason: 'discard' })
    }
    // 丢弃是落在内存里的事实：立刻写进索引（第二份镜像），否则从没被补写过的卡
    // 重启后就把「丢过 5 条」这件事整个忘掉。索引写不进时 health.discarded.unsaved 会如实标出来。
    if (discarded) void saveIndex()
    return pending.length
  }

  /**
   * 补写一张卡的待写项（队列本身是全局 FIFO，这里只取走属于这张卡的，顺序不变）。
   * 只按卡补写：同一张卡的追加已经由调用方的按卡串行队列保护，跨卡交错写入没有意义。
   * 每一项都是完整快照，所以：
   * - 该卡丢弃过增量（gapsOpen）→ 先补一条完整检查点重新锚定，绝不引用已丢记录；
   * - 否则按当前链前态重算差异——重试因此是幂等的（内容已经在链上就跳过，不重复追加）；
   * - 任何一步失败就停下，后面的顺序不能越过它。
   * 返回 {written, left}：调用方据此判断这张卡是否还有未落盘的观察要排在后面。
   */
  function drain(card) {
    const next = (drainChains.get(card) || Promise.resolve()).catch(() => {}).then(() => runDrain(card))
    drainChains.set(card, next.catch(() => {}))
    return next
  }

  async function runDrain(card) {
    const mine = () => pending.filter(item => item.card === card)
    if (frozen) return { written: 0, left: mine().length }
    let written = 0
    let failed = false
    let item = mine()[0]
    while (item) {
      const state = record(item.card)
      try {
        const known = Boolean(state.baseline || state.entries.length)
        if (gapsOpen.has(item.card)) {
          // 重新锚定用的是这一项自己的完整正文：真实的观察状态，不是拼出来的。
          // 丢弃数附着在这一行上：内存事实落成历史证据，重启后缺口还在。
          const lost = discardedOf(item.card)
          await recover(item.card, { body: item.body, revision: item.revision }, lost ? { discard: lost } : {})
          if (lost) {
            // 这一行落盘成功：累计总数从此在分片里。内存那份对齐它，不叠加。
            state.discard = lost
            addGap(item.card, { seq: state.seq, at: now(), reason: 'discard' })
          }
          recoveredAt = now()
        } else if (!state.state) {
          if (known) await recover(item.card, { body: item.body, revision: item.revision })
          else await setBaseline(item.card, { body: item.body, revision: item.revision }, 'first-capture')
        } else if (JSON.stringify(state.state.body) === JSON.stringify(item.body)) {
          // 幂等：这一版其实已经落盘了（上次写在半途失败、但内容已在链上），不重复追加。
          pending.splice(pending.indexOf(item), 1)
          written += 1
          item = mine()[0]
          continue
        } else {
          const from = state.state.body
          const { changes } = diffBodies(from, item.body)
          if (changes.length || item.unstable || item.notifications) {
            await append(item.card, {
              changes, revision: item.revision, notifications: item.notifications,
              unstable: item.unstable, body: item.body, from, origin: item.origin, restore: item.restore,
            })
          } else adopt(item.card, { body: item.body, revision: item.revision })
        }
        pending.splice(pending.indexOf(item), 1)
        written += 1
        item = mine()[0]
      } catch (error) {
        failed = true
        fail('append', error)
        break
      }
    }
    // 这张卡补齐了就把「写不进去」这个错误撤掉；最近失败仍留着给面板看。
    const left = mine().length
    if (!failed && !left && !pending.length && lastError.startsWith('记录失败')) lastError = ''
    return { written, left }
  }

  /** 一次失败：写进可查的最近失败（带阶段），同时更新面板首屏的错误文案。 */
  function fail(stage, error) {
    const message = messageOf(error)
    lastFailure = { stage, message, at: now() }
    lastError = (stage === 'index' ? '索引写入失败：' : stage === 'capture' ? '采集失败：' : '记录失败：') + message
    return message
  }

  /** 面板要的状态：待写、丢弃、最近失败、是否还有卡等重新锚定。 */
  function health() {
    const perCard = new Map()
    for (const item of pending) perCard.set(item.card, (perCard.get(item.card) || 0) + 1)
    return {
      pending: {
        count: pending.length, limit: pendingLimit,
        cards: [...perCard].map(([card, count]) => ({ card, count })),
      },
      discarded: (() => {
        // 总数按卡累加，不另存一个计数器：重启后内存计数归零，但落盘的丢弃证据还在，
        // 两个数字必须永远对得上。
        const lost = [...cards.keys()].map(card => ({ card, count: discardedOf(card) })).filter(item => item.count > 0)
        const total = lost.reduce((sum, item) => sum + item.count, 0)
        // unsaved：累计数里有多少条既不在分片、也不在上一次成功的索引里，只活在内存中。
        // 这个差值不为零就说明「本次没保存」：面板要说清楚，不许当成可靠证据。
        const unsaved = [...cards.keys()].reduce((sum, card) => sum + Math.max(0, discardedOf(card) - persistedDiscardOf(card)), 0)
        return { total, cards: lost, unsaved }
      })(),
      lastFailure: lastFailure ? { ...lastFailure } : null,
      recoveredAt,
      // 预算按分片实际磁盘字节：bytes 是当前总量，limit 是配置上限，exceeded 是真的压不下去了。
      budget: (() => {
        const bytes = totalBytes()
        const orphans = [...cards.values()].filter(state => state.orphan)
        return {
          bytes, limit: budgetBytes, exceeded: bytes > budgetBytes,
          // 孤立历史占用的磁盘字节。
          orphanBytes: orphans.reduce((sum, state) => sum + (Number(state.bytes) || 0), 0),
          orphans: orphans.map(state => ({
            card: state.card,
            since: state.orphan.since || null,
          })),
          compacted: [...cards.values()].filter(state => state.compacted).map(state => ({ card: state.card, ...state.compacted })),
          compactError: [...cards.values()].filter(state => state.compactError).map(state => ({ card: state.card, error: state.compactError })),
        }
      })(),
      reanchor: [...gapsOpen],
      // 提交效果核对不了的卡：重启核对磁盘前不再追加，面板要如实说。
      unverified: [...unknownCards.keys()],
    }
  }

  /**
   * 追加一条记录：一次 appendFile 就是一次提交（单行），没有需要配对补全的第二行。
   * 改动超过 inlineChanges 时降级：内联 structural 优先的一页改动 + 同一行里的完整前态与终态。
   * 总数如实写在这条记录里，其余改动经 changePage 重算分页读；重放直接取终态，不依赖独立检查点行。
   */
  async function append(card, { changes, revision, notifications, unstable, body, from, origin = 'observe', restore, txId, sourceSeq, at = now() }) {
    ensureReplay(card)
    if (!await verifyBeforeWrite()) throw new Error(lastError)
    const state = record(card)
    const seq = state.seq + 1
    const list = changes || []
    const total = list.length
    const degraded = total > inlineChanges
    // 比例只用于决定检查点策略：不隐藏差异、不改来源标注。
    const { ratio } = changeRatio(from, body)
    const large = ratio >= LARGE_CHANGE_RATIO
    const entry = {
      type: 'entry', card, seq, at, revision, notifications,
      unstable: Boolean(unstable), origin, changes: [],
      ...(typeof txId === 'string' && txId ? { txId } : {}),
      ...(Number.isInteger(sourceSeq) && sourceSeq >= 0 ? { sourceSeq } : {}),
    }
    // 恢复记录带上它自己那次写入的目标（旧记录的序号与路径），不靠时间相邻去猜是哪一次恢复。
    if (restore) entry.restore = restore
    entry.summary = changeSummary(list, from, body)
    if (degraded) {
      // 结构补丁先占位：晚出现的数组增删重排不会被前面几千个字段改动挤出记录。
      // 内联的就是 stableOrder 的前 inlineChanges 条，续页从同一顺序的同一位置接着读。
      entry.changes = stableOrder(list).slice(0, inlineChanges)
      entry.degraded = { total, from: clone(from), to: clone(body) }
    } else {
      entry.changes = list
    }
    entry.ratio = ratio
    entry.large = large
    await appendLine(card, entry)
    if (entry.txId) state.txIds.add(entry.txId)
    if (entry.sourceSeq !== undefined) state.sourceSeq = state.sourceSeq === null ? entry.sourceSeq : Math.max(state.sourceSeq, entry.sourceSeq)
    state.seq = seq
    state.entries.push(entry)
    // 缺口与重放共用一处规则：带 unstable 的记录本身就是「一段没看全的观察」。
    if (entry.unstable) addGap(card, { seq, at: entry.at, reason: gapReasonOf(entry) })
    // 降级条目自带完整终态：它与重放时一样是本进程内的锚，否则进程内与重启后的可读范围会不一致。
    if (degraded) pushAnchor(state, { seq, kind: 'entry', reason: 'degraded', body, revision, at: entry.at })
    // 先提升边界锚再裁：进程内、重放、重启必须给出同一份正文与同一个可读起点。
    const before = state.entries.length
    retain(state)
    state.state = { body: clone(body), revision }
    // 裁剪只在内存里发生的话，文件一点都没变小——预算就是假的。
    // 真重写文件的条件：这次真的裁掉了条目，或行数比留存条目多出太多（检查点堆出来的）。
    if (state.entries.length < before || state.lines > state.entries.length + COMPACT_SLACK_LINES) {
      await compact(card, state).catch(error => { fail('compact', error) })
    }
    // 全局超预算：压最胖的那张卡，压力按实际磁盘字节算。
    if (totalBytes() > budgetBytes) void scheduleBudgetMaintenance()
    // 间隔检查点 + 大改检查点：大改后从最近检查点回放，旧版本照旧可读，差异一条不少。
    if (!degraded && checkpointEvery > 0 && (seq % checkpointEvery === 0 || large)) {
      const reason = large ? 'large' : 'interval'
      await appendLine(card, { type: 'checkpoint', card, seq, at: entry.at, revision, body, reason })
      pushAnchor(state, { seq, kind: 'checkpoint', reason, body, revision, at: entry.at })
    }
    await saveIndex()
    return entry
  }

  async function ingest(envelope) {
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return { status: 'incomplete' }
    if (!settingsKnown || !settings.recording) return { status: 'ignored' }
    if (envelope.phase !== 'published' || envelope.replayed || envelope.replay || envelope.rebuild || envelope.rebuilding) return { status: 'ignored' }
    const origins = new Set(['user-manual', 'agent', 'restore', 'external', 'system', 'migration'])
    if (typeof envelope.opId !== 'string' || !envelope.opId || typeof envelope.txId !== 'string' || !envelope.txId
      || !Number.isInteger(envelope.seq) || envelope.seq < 0 || typeof envelope.resourceKey !== 'string' || !envelope.resourceKey
      || !origins.has(envelope.origin) || typeof envelope.actor !== 'string' || !envelope.actor
      || !(typeof envelope.timestamp === 'number' && Number.isFinite(envelope.timestamp)
        || typeof envelope.timestamp === 'string' && Number.isFinite(Date.parse(envelope.timestamp)))) return { status: 'incomplete' }
    let card
    try {
      card = historyKey(envelope.target)
      if (historyKey(envelope.resourceKey) !== card) return { status: 'incomplete' }
      const validSnapshot = value => value !== null && typeof value === 'object' && (card.startsWith('wb:') || !Array.isArray(value))
      if (!validSnapshot(envelope.beforeSnapshot) || !validSnapshot(envelope.afterSnapshot)) return { status: 'incomplete' }
      if (contentHash(envelope.beforeSnapshot) !== envelope.beforeHash || contentHash(envelope.afterSnapshot) !== envelope.afterHash) return { status: 'incomplete' }
    } catch { return { status: 'incomplete' }
    }
    const time = typeof envelope.timestamp === 'number' ? new Date(envelope.timestamp) : new Date(Date.parse(envelope.timestamp))
    if (!Number.isFinite(time.getTime())) return { status: 'incomplete' }
    const isWorldbook = card.startsWith('wb:')
    const before = clone(isWorldbook ? envelope.beforeSnapshot : bodyOf(envelope.beforeSnapshot))
    const body = clone(isWorldbook ? envelope.afterSnapshot : bodyOf(envelope.afterSnapshot))
    const changes = diffBodies(before, body).changes
    if (!changes.length || isDeepStrictEqual(before, body)) return { status: 'noop', card, txId: envelope.txId }
    const state = ensureReplay(card)
    if (state?.txIds.has(envelope.txId)) return { status: 'duplicate', card, txId: envelope.txId }
    if (state?.sourceSeq !== null && state?.sourceSeq !== undefined && envelope.seq <= state.sourceSeq) {
      return { status: 'out-of-order', card, txId: envelope.txId, sourceSeq: state.sourceSeq }
    }
    if (state?.state?.body && !isDeepStrictEqual(state.state.body, before)) {
      return { status: 'conflict', card, txId: envelope.txId, sourceSeq: state.sourceSeq ?? null }
    }
    if (!state?.state?.body) {
      if (state?.baseline || state?.entries.length) return { status: 'conflict', card, txId: envelope.txId }
      const revision = envelope.beforeRevision ?? envelope.revision ?? null
      await setBaseline(card, { body: before, revision }, 'first-capture')
    }
    const origin = envelope.origin === 'user-manual' ? 'manual' : envelope.origin
    const revision = envelope.afterRevision ?? envelope.revision ?? null
    const entry = await append(card, { changes, revision, body, from: before, origin, txId: envelope.txId, sourceSeq: envelope.seq, at: time.toISOString() })
    return { status: 'accepted', card, txId: envelope.txId, sourceSeq: envelope.seq, seq: entry.seq }
  }

  async function updateMetadata(card, seq, field, value) {
    const state = cards.get(String(card))
    if (!state || !Number.isInteger(seq) || !state.entries.some(entry => entry.seq === seq)) throw new Error('没有这条历史记录')
    const previous = state[field]
    if (field === 'annotations') {
      if (typeof value !== 'string') throw new TypeError('注释必须是文本')
      state.annotations = Object.assign(Object.create(null), previous)
      if (value) state.annotations[seq] = value
      else delete state.annotations[seq]
    } else {
      if (typeof value !== 'boolean') throw new TypeError('隐藏状态必须是布尔值')
      state.hiddenSeqs = new Set(previous)
      if (value) state.hiddenSeqs.add(seq)
      else state.hiddenSeqs.delete(seq)
    }
    try {
      const saved = await saveIndex()
      if (!saved.ok) throw new Error(saved.error)
    } catch (error) {
      state[field] = previous
      throw error
    }
    return value === '' ? null : value
  }
  const annotate = (card, seq, text) => updateMetadata(card, seq, 'annotations', text)
  const setHidden = (card, seq, hidden) => updateMetadata(card, seq, 'hiddenSeqs', hidden)

  function addGap(card, gap) {
    const state = record(card)
    // 同一张卡的丢弃是一段连续事件：只留一个缺口标记，不按每次淘汰各记一条。
    if (gap.reason === 'discard') {
      state.gaps = state.gaps.filter(item => item.reason !== 'discard')
    }
    state.gaps.push(gap)
    if (state.gaps.length > 50) state.gaps = state.gaps.slice(-50)
  }

  async function persistGap(card, gap) {
    if (!await verifyBeforeWrite()) throw new Error(lastError)
    if (typeof card !== 'string' || !card) throw new Error('缺口需要资源标识')
    const state = record(card)
    const previous = state.gaps.slice()
    const item = { seq: Number.isInteger(gap?.seq) ? gap.seq : state.seq + 1, at: gap?.at || null, reason: String(gap?.reason || 'unknown') }
    try {
      addGap(card, item)
      const saved = await saveIndex()
      if (!saved.ok) throw new Error(saved.error)
    } catch (error) {
      state.gaps = previous
      throw error
    }
    return clone(item)
  }
  /**
   * 只读闸门：未来/不可解释的格式连正文都不许解释。
   * 那不是「没有历史」，也不是「不许写」——是「我们不知道这些字段是什么意思」。
   */
  function readable() {
    if (frozen) throw new Error('历史处于只读状态（索引是未来或不可解释的格式），不读正文')
  }

  /**
   * 复制用：一条记录的**完整**改动（不折叠、不分页内联）。
   * 面板视图为了传输会把大值折成长度标记，复制不能沿用那份视图，否则粘出去的是省略号。
   */
  function entryContextOf(state, entry) {
    if (!state || entry.degraded) return { fromBody: entry.degraded?.from ?? null, toBody: entry.degraded?.to ?? null }
    let toBody = null
    let fromBody = null
    try { toBody = stateAt(state, entry.seq)?.body ?? null } catch { toBody = null }
    const idx = state.entries.indexOf(entry)
    const prevSeq = idx > 0 ? state.entries[idx - 1].seq : (state.baseline?.seq ?? null)
    if (prevSeq !== null && prevSeq < entry.seq) {
      try { fromBody = stateAt(state, prevSeq)?.body ?? null } catch { fromBody = null }
    }
    return { fromBody, toBody }
  }

  function projectedEntryCardsOf(card, entry) {
    const state = cards.get(card)
    const ctx = entryContextOf(state, entry)
    return projectEntryCards(changesOf(card, entry), ctx)
  }

  function recordOf(card, seq) {
    const entry = entryOf(card, seq)
    const changes = changesOf(card, entry)
    const ctx = entryContextOf(cards.get(card), entry)
    return {
      card, seq: entry.seq, at: entry.at, origin: entry.origin || 'observe',
      txId: entry.txId || null, sourceSeq: entry.sourceSeq ?? null,
      hidden: cards.get(card)?.hiddenSeqs.has(entry.seq) || false,
      annotation: cards.get(card)?.annotations[String(entry.seq)] ?? null,
      notifications: entry.notifications ?? 0, changes,
      entryCards: projectEntryCards(changes, ctx),
    }
  }

  /** 复制用：同卡两版的完整改动，带上两版元信息与是否完整。 */
  function compareAll(card, from, to) {
    if (String(from) === String(to)) throw new Error('两版相同，没有可比较的改动')
    const meta = { from: versionOf(card, from), to: versionOf(card, to) }
    const { changes, entryCards, complete } = compareList(card, meta.from.seq, meta.to.seq)
    return { card, from: meta.from, to: meta.to, changes, entryCards, complete }
  }

  /** 面板查询：按序列化字节分页，从最新一页往回翻；单条再大也至少回一条，不隐藏。 */
  function timeline(card, { before, maxBytes = pageBytes } = {}) {
    readable()
    const state = ensureReplay(card)
    if (!state) return { card, baseline: null, entries: [], gaps: [], badLines: 0, damaged: false, needsAnchor: false, cursor: null, total: 0, readableFrom: null, retainedFrom: null, baselineSeq: null, baselineReadable: false, replayable: false, pending: pendingOf(card), discarded: discardedOf(card) }
    const page = pageBack(state.entries, { before, maxBytes, foldBytes, contextOf: entry => entryContextOf(state, entry) })
    for (const entry of page.items) {
      entry.hidden = state.hiddenSeqs.has(entry.seq)
      entry.annotation = state.annotations[String(entry.seq)] ?? null
    }
    // 时间线的两端分开说：baselineSeq 是历史元信息（可能早已裁掉、不可回放）；
    // readableFrom 才是「从哪一版起能被完整回放」，客户端只许列 >= 它的版本。
    const retainedFrom = state.entries.length ? state.entries[0].seq : (state.baseline?.seq ?? null)
    const readableFrom = readableFromOf(state)
    const baselineSeq = state.baseline?.seq ?? null
    return {
      card, baseline: state.baseline,
      entries: page.items, gaps: state.gaps.slice(), badLines: state.badLines,
      legacyIncomplete: state.legacyIncomplete || 0,
      // damaged 是历史累计证据（坏行存在过，就一直可见）；needsAnchor 才是「当前这条链
      // 的前态不可信、下次采集要先补完整状态」。两者分开，恢复后不会再假装需要重锚。
      damaged: Boolean(state.damaged || state.badLines > 0), needsAnchor: Boolean(state.damaged),
      cursor: page.cursor, total: state.entries.length,
      baselineSeq, retainedFrom, readableFrom,
      // 基线能不能点，靠锚说话，不靠「有 baseline 元信息」：可读起点到基线之间不能有被裁掉的增量。
      baselineReadable: baselineSeq !== null && readableFrom !== null && baselineSeq >= readableFrom,
      replayable: readableFrom !== null,
      // 未落盘与已丢弃分开说：它们不是历史，面板不许把它们算进改动条数。
      pending: pendingOf(card), discarded: discardedOf(card),
      // 留存边界的证据：字节预算下的每卡上限、孤立标记、继承出处。
      keep: Math.floor(Number(state.keep) || keepPerCard),
      bytes: Number(state.bytes) || 0,
      orphan: state.orphan ? clone(state.orphan) : null,
      inheritedFrom: state.inheritedFrom ? clone(state.inheritedFrom) : null,
    }
  }

  function entryOf(card, seq) {
    readable()
    const state = ensureReplay(card)
    const entry = state?.entries.find(item => String(item.seq) === String(seq))
    if (!entry) throw new Error('没有序号 ' + seq + ' 的历史记录（可能已超出每卡保留条数）')
    return entry
  }

  /**
   * 降级条目按需重算一次完整改动；同一 (card, seq) 命中即复用。
   * 旧格式的 truncated 条目没有可重算的完整正文：明确报缺口，不返回一个「只有 4000 条」的假全量。
   */
  function changesOf(card, entry) {
    if (!entry.degraded) {
      if (Number(entry.truncated) > 0) {
        throw new Error('记录 #' + entry.seq + ' 是旧格式的降级条目（另有 ' + entry.truncated + ' 项未保存），无法逐条读取')
      }
      return entry.changes || []
    }
    const key = card + '\u0000' + entry.seq
    if (memo && memo.key === key) return memo.list
    // 与落盘内联同一顺序：内联是这条列表的前缀，续页的 offset 才对得上。
    const list = stableOrder(diffBodies(entry.degraded.from, entry.degraded.to).changes)
    memo = { key, list }
    return list
  }

  function changeOf(card, { seq, path: pointer } = {}) {
    const entry = entryOf(card, seq)
    const change = changesOf(card, entry).find(item => item.path === pointer)
    if (!change) throw new Error('记录 #' + seq + ' 里没有路径 ' + pointer)
    return { entry, change }
  }

  function resolvePairFromList(changes, getEntryCards, { path: pointer, cardId, fieldPath, raw = false } = {}) {
    if (cardId || fieldPath) {
      const resolved = resolveProjectedPair(getEntryCards(), { cardId, path: pointer, fieldPath, raw })
      if (resolved) return { change: resolved, from: resolved.from, to: resolved.to }
    }
    const direct = changes.find(item => item.path === pointer)
    if (direct) return { change: direct, from: direct.from, to: direct.to }
    const fallback = resolveProjectedPair(getEntryCards(), { path: pointer, raw })
    if (fallback) return { change: fallback, from: fallback.from, to: fallback.to }
    return null
  }

  function indexCardsByFirstChange(allChanges, allCards) {
    const pathIndex = new Map()
    allChanges.forEach((ch, idx) => { if (!pathIndex.has(ch.path)) pathIndex.set(ch.path, idx) })
    const byFirst = new Map()
    for (const card of allCards) {
      let idx = pathIndex.get(card.path)
      if (idx === undefined && card.containerPath) idx = pathIndex.get(card.containerPath)
      if (idx === undefined && Array.isArray(card.fields)) {
        for (const f of card.fields) {
          const hit = pathIndex.get(f.path)
          if (hit !== undefined && (idx === undefined || hit < idx)) idx = hit
        }
      }
      if (idx === undefined && card.containerPath) {
        const prefix = card.containerPath + '/'
        for (let i = 0; i < allChanges.length; i += 1) {
          if (allChanges[i].path.startsWith(prefix)) { idx = i; break }
        }
      }
      const key = idx ?? 0
      if (!byFirst.has(key)) byFirst.set(key, [])
      byFirst.get(key).push(card)
    }
    return byFirst
  }

  function paginateChangesWithCards(allChanges, allCards, { start, limit, fold }) {
    const cardsByIndex = indexCardsByFirstChange(allChanges, allCards)
    const rows = []
    const pageCards = []
    let bytes = 0
    for (let index = start; index < allChanges.length; index += 1) {
      const row = viewOfChange(allChanges[index], fold)
      let stepCards = (cardsByIndex.get(index) || []).map(c => foldEntryCard(c, foldSide, fold))
      let cardBytes = stepCards.reduce((sum, c) => sum + JSON.stringify(c).length + 1, 0)
      const rowBytes = JSON.stringify(row).length + 1
      if (!rows.length && rowBytes + cardBytes > PAGE_BUDGET && stepCards.length) {
        stepCards = (cardsByIndex.get(index) || []).map(c => foldEntryCard(c, foldSide, 0))
        cardBytes = stepCards.reduce((sum, c) => sum + JSON.stringify(c).length + 1, 0)
        if (rowBytes + cardBytes > PAGE_BYTES * 3) {
          const trimmed = []
          let acc = rowBytes
          for (const sc of stepCards) {
            const len = JSON.stringify(sc).length + 1
            if (trimmed.length && acc + len > PAGE_BUDGET) break
            trimmed.push(sc)
            acc += len
          }
          stepCards = trimmed
          cardBytes = acc - rowBytes
        }
      }
      const room = rowBytes + cardBytes
      if (rows.length && (rows.length >= limit || bytes + room > PAGE_BUDGET)) break
      rows.push(row)
      pageCards.push(...stepCards)
      bytes += room
      if (rows.length >= limit) break
    }
    const next = start + rows.length < allChanges.length ? start + rows.length : null
    return { rows, pageCards, next }
  }

  /** 单条改动的两侧原值：给可读差异用；若带 cardId/fieldPath 则从条目变更卡片投影中精准取回。 */
  function changePair(card, { seq, path: pointer, cardId, fieldPath, raw = false } = {}) {
    const entry = entryOf(card, seq)
    const found = resolvePairFromList(changesOf(card, entry), () => projectedEntryCardsOf(card, entry), { path: pointer, cardId, fieldPath, raw })
    if (found) return found
    throw new Error('记录 #' + seq + ' 里没有路径 ' + pointer)
  }

  /** 单条改动里的旧值/新值，按键查询分块读回；timeline 里只放折叠标记。 */
  function changeValue(card, { seq, path: pointer, cardId, fieldPath, side, offset } = {}) {
    const pair = changePair(card, { seq, path: pointer, cardId, fieldPath })
    const target = pair[side === 'from' ? 'from' : 'to']
    if (!target?.present) return { present: false, text: '', next: null, total: 0, json: false }
    const text = textOfValue(target.value)
    const start = Math.min(text.length, Math.max(0, Math.floor(Number(offset) || 0)))
    const end = Math.min(text.length, start + VALUE_CHUNK)
    return { present: true, text: text.slice(start, end), next: end < text.length ? end : null, total: text.length, json: typeof target.value !== 'string' }
  }

  /**
   * 降级条目的逐条改动分页：path 是子树前缀（'' 表示整条记录）。
   * 每次只回一页，total 是这条记录（或子树）的真实条数，不拿内联条数冒充。
   */
  function changePage(card, { seq, path: pointer = '', offset = 0, maxChanges = 500 } = {}) {
    const entry = entryOf(card, seq)
    const all = changesOf(card, entry)
    const base = typeof pointer === 'string' ? pointer : ''
    // 顺序已由 changesOf 统一；前缀过滤只是从同一序列里取子集，不重排。
    const list = base ? all.filter(item => under(item.path, base)) : all
    const limit = Math.min(MAX_PAGE_ITEMS, Math.max(1, Math.floor(Number(maxChanges) || 500)))
    const start = Math.min(list.length, Math.max(0, Math.floor(Number(offset) || 0)))
    const ctx = entryContextOf(cards.get(card), entry)
    const allCards = projectEntryCards(list, ctx)
    const { rows, pageCards, next } = paginateChangesWithCards(list, allCards, { start, limit, fold: foldBytes })
    return { card, seq: entry.seq, path: base, changes: rows, entryCards: pageCards, total: list.length, next, offset: start }
  }

  /**
   * 结构条目的逐条分页：条目本身按语义身份重算（alignArray 只看这一对数组），
   * 内联的那 200 条只是首屏，不是全部。
   */
  function itemPage(card, { seq, path: pointer = '', offset = 0, limit = 200 } = {}) {
    const { change } = changeOf(card, { seq, path: pointer })
    if (!change.structural) throw new Error('记录 #' + seq + ' 的 ' + pointer + ' 不是结构改动')
    const aligned = alignArray(change.path, change.from?.present ? change.from.value : [], change.to?.present ? change.to.value : [])
    const items = aligned ? aligned.items : (change.items || [])
    const page = Math.min(MAX_PAGE_ITEMS, Math.max(1, Math.floor(Number(limit) || 200)))
    const start = Math.min(items.length, Math.max(0, Math.floor(Number(offset) || 0)))
    const rows = items.slice(start, start + page)
    const next = start + rows.length < items.length ? start + rows.length : null
    return { card, seq: Number(seq), path: change.path, items: rows, total: items.length, next, offset: start }
  }

  /**
   * 某一留存版本的正文：从「不晚于该版本」的最近锚起，按序重放其后的记录。
   * 没有可用锚就明确报错——不拿别的版本冒充，也不返回半截状态当完整版本。
   * complete=false 表示回放途经旧格式的残缺条目：差异照常给，但该版本不是完整状态。
   */
  function bodyAt(card, seq) {
    readable()
    const state = ensureReplay(card)
    if (!state) throw new Error('没有这张卡的历史')
    const target = Math.floor(Number(seq))
    if (!Number.isFinite(target) || target < 0) throw new Error('版本号无效：' + seq)
    const from = readableFromOf(state)
    if (from === null || target < from) {
      throw new Error('版本 #' + target + ' 已不在留存范围：没有可回放的检查点'
        + (from === null ? '（这条链当前没有可用起点）' : '（可读起点 #' + from + '）'))
    }
    const found = stateAt(state, target)
    if (!found) throw new Error('版本 #' + target + ' 已不在留存范围：没有可回放的检查点（可读起点 #' + from + '）')
    // 中间有坏行：这一版的正文少算了断点前的改动，不能拿它当「完整状态」去对比或恢复。
    const cut = (state.breaks || []).filter(broke => broke > found.anchorSeq && broke <= target)
    if (cut.length) {
      throw new Error('版本 #' + target + ' 之前有 #' + cut[0] + ' 处历史损坏：这一段改动没记全，不做跨损坏行的对比（可读前缀不受影响）')
    }
    return found
  }

  function versionOf(card, seq) {
    readable()
    const state = ensureReplay(card)
    if (!state) throw new Error('没有这张卡的历史')
    const target = Math.floor(Number(seq))
    const baseline = state.baseline
    if (baseline && baseline.seq === target) {
      return { seq: target, at: baseline.at, origin: baseline.origin, revision: baseline.revision, kind: 'baseline' }
    }
    const entry = state.entries.find(item => item.seq === target)
    if (!entry) throw new Error('版本 #' + target + ' 不在这张卡的留存历史里')
    return {
      seq: target, at: entry.at, origin: entry.origin || 'observe', revision: entry.revision ?? null,
      kind: 'entry', changes: totalOf(entry), large: entry.large === true, notifications: entry.notifications,
    }
  }

  /** 两版之间的完整改动；同一对 (card, from, to) 只重算一次。 */
  function compareList(card, from, to) {
    const key = card + '\u0000' + from + '\u0000' + to
    if (memo && memo.key === key) return memo.list
    const left = bodyAt(card, from)
    const right = bodyAt(card, to)
    const { changes } = diffBodies(left.body, right.body)
    const { ratio } = changeRatio(left.body, right.body)
    const ordered = stableOrder(changes)
    const entryCards = projectEntryCards(ordered, { fromBody: left.body, toBody: right.body })
    const list = { changes: ordered, entryCards, fromBody: left.body, toBody: right.body, ratio, complete: left.complete && right.complete }
    memo = { key, list }
    return list
  }

  /**
   * 同卡任意两版的改动分页：形状与 changePage 一致，客户端可以用同一套行渲染。
   * 只做同卡：两张卡的历史链没有共同前态，跨卡对比会给人虚假的「同一份内容」感。
   */
  function comparePage(card, { from, to, offset = 0, maxChanges = 200, foldBytes: fold = foldBytes } = {}) {
    if (String(from) === String(to)) throw new Error('两版相同，没有可比较的改动')
    const meta = { from: versionOf(card, from), to: versionOf(card, to) }
    const { changes, entryCards: allCards, ratio, complete } = compareList(card, meta.from.seq, meta.to.seq)
    const limit = Math.min(MAX_PAGE_ITEMS, Math.max(1, Math.floor(Number(maxChanges) || 200)))
    const start = Math.min(changes.length, Math.max(0, Math.floor(Number(offset) || 0)))
    const { rows, pageCards, next } = paginateChangesWithCards(changes, allCards, { start, limit, fold })
    return {
      card, from: meta.from, to: meta.to,
      changes: rows, entryCards: pageCards, total: changes.length, next, offset: start,
      ratio, large: ratio >= LARGE_CHANGE_RATIO, complete,
      groups: groupsOf(changes),
    }
  }

  /** 两版里某一条改动的两侧原值：给全屏并排的可读差异用。 */
  function comparePair(card, { from, to, path: pointer, cardId, fieldPath, raw = false } = {}) {
    if (!pointer && !cardId) throw new Error('需要 path')
    const { changes, entryCards } = compareList(card, Math.floor(Number(from)), Math.floor(Number(to)))
    const found = resolvePairFromList(changes, () => entryCards, { path: pointer, cardId, fieldPath, raw })
    if (found) return found
    throw new Error('两版之间没有路径 ' + pointer)
  }

  /**
   * 查询侧的重读：状态未知时趁一次面板刷新再试读索引。读得回来就采纳磁盘上的值，
   * 用户不必等下一次写入才知道开关到底是什么。只读，不写任何东西。
   */
  async function retrySettings() {
    if (settingsKnown || frozen) return false
    const adopted = (await reacquire()) === 'adopted'
    // 读失败恢复后才发现旧版索引时，load() 已经结束，迁移没有启动时的落点可写。
    // 立即保存一次，确保「备份已完成」和「当前 schema 已落盘」保持同一条恢复路径。
    if (adopted && migration?.status === 'done') await saveIndex()
    return adopted
  }

  /**
   * 开关的生效状态与落盘状态分开：写不进索引也必须先说「现在到底记不记」。
   * source 说这个值从哪来：index（索引里明确写着）/ user（用户刚设的）/ mirror（按自有镜像推断）/
   * default（初装或旧索引没写过这个字段）/ unknown（读不到也推不出）。推断就是推断，不冒充「已保存」。
   */
  function settingsOf() {
    // confirmed 说「我们确实知道磁盘上的开关是什么」：推断（mirror）与读不到（unknown）都是 false。
    // 采集与索引写入都以它为准——推断不是授权，未经确认就开始采集等于替用户打开记录。
    return { recording: settings.recording, persisted: settingsSaved, confirmed: settingsKnown, error: settingsError, source: settingsSource }
  }

  /**
   * 关/开记录：内存立刻生效，再尽力写索引；返回的是「生效值 + 是否真的存住了」。
   * 格式判定必须排在「用户明确设过」前面：显式设置能解决「开关未知」，但绝不短路 schema 闸门。
   * 少了这一步，启动读失败后磁盘上的 v99 会被整份替换覆写成当前版本、旧版 v1 会不备份就升版——
   * 因为先把 settingsKnown 置真，saveIndex 就不再走 resolveUnknownSettings 那条重读闸门的路径。
   */
  async function setRecording(recording) {
    const settled = await settleFormat()
    settings = { recording: Boolean(recording) }
    settingsSaved = false
    settingsSource = 'user'
    settingsError = ''
    if (settled) {
      // 用户明确设置也不绕过格式冻结：未来格式的索引一个字节都不写，只说清「本进程生效」。
      // 这时连 settingsKnown 都不置真：我们仍然不知道磁盘上存的是开还是关。
      settingsError = '索引是未来或不可解释的格式（只读）：设置没写盘，只在本进程生效'
      return settingsOf()
    }
    // 用户明确设过，这个值就不再是「未知」：写盘成不成另说，至少我们知道该写什么。
    settingsKnown = true
    const outcome = await saveIndex()
    if (!outcome?.ok) {
      settingsSaved = false
      settingsError = outcome?.error || lastError || '设置没写进索引'
    }
    return settingsOf()
  }

  function summary() {
    return {
      schemaVersion: SCHEMA_VERSION,
      // 未来/不可解释格式：readOnly 为真时 cards 只含元信息，正文一律不解释。
      readOnly: frozen,
      format: frozen ? formatView : null,
      migration: migration ? { ...migration } : null,
      lastError,
      settings: settingsOf(),
      health: health(),
      cards: [...cards.values()].map(state => ({
        card: state.card, name: state.name, baseline: state.baseline,
        entries: state.entries.length, lastSeq: state.seq, badLines: state.badLines,
        damaged: Boolean(state.damaged || state.badLines > 0), needsAnchor: Boolean(state.damaged),
        pending: pendingOf(state.card), discarded: discardedOf(state.card),
        // 留存边界与生命周期：每卡上限、实际字节、孤立标记、继承出处。
        keep: Math.floor(Number(state.keep) || keepPerCard),
        bytes: Number(state.bytes) || 0,
        orphan: state.orphan ? clone(state.orphan) : null,
        inheritedFrom: state.inheritedFrom ? clone(state.inheritedFrom) : null,
        recent: state.entries.slice(-recentInIndex).map(entry => ({
          seq: entry.seq, at: entry.at, txId: entry.txId || null, sourceSeq: entry.sourceSeq ?? null, notifications: entry.notifications,
          changes: totalOf(entry), unstable: Boolean(entry.unstable), degraded: Boolean(entry.degraded),
          summary: entry.summary || (totalOf(entry) === entry.changes?.length ? changeSummary(entry.changes) : ''),
        })),
      })),
    }
  }

  const serialize = fn => (...args) => lifecycle(() => fn(...args))
  return {
    load, setBaseline: serialize(setBaseline), recover: serialize(recover), adopt, append: serialize(append), ingest: serialize(ingest),
    annotate: serialize(annotate), setHidden: serialize(setHidden), addGap, markGap: serialize(persistGap), timeline, changeValue, changePair, changePage, itemPage, summary, saveIndex,
    settings: settingsOf, setRecording, retrySettings, settleFormat,
    queue, drain: serialize(drain), health, fail, pendingOf, discardedOf,
    hasPendingShot(card, shot) {
      return pending.some(item => item.card === card && item.revision === shot.revision
        && JSON.stringify(item.body) === JSON.stringify(shot.body))
    },
    bodyAt, versionOf, comparePage, comparePair, recordOf, compareAll,
    compact: serialize(compact), enforceBudget: serialize(enforceBudget), budgetIdle: () => budgetTask, syncLibrary: serialize(syncLibrary),
    deleteOrphan, deleteEmptyHistory, moveOrphan, resetHistory, inheritFrom: serialize(inheritFrom),
    isEmptyFirstCapture(card) { return isEmptyFirstCaptureState(cards.get(card)) },
    isRecoverableMoveTarget(card) { return isRecoverableMoveTargetState(cards.get(card)) },
    // 这张卡最近观察到的完整正文摘要（不读卡、不落盘）：弱匹配候选的唯一内部证据。
    digestOf(card) {
      const body = cards.get(card)?.state?.body
      if (!body) return null
      return createHash('sha1').update(JSON.stringify(body)).digest('hex')
    },
    get frozen() { return frozen },
    state(card) { return ensureReplay(card)?.state || null },
    known(card) { return Boolean(cards.get(card)?.baseline || cards.get(card)?.entries.length) },
    // 采集链路的门：只看当前链是否需要重新锚定，不看历史坏行证据。
    needsAnchor(card) { return Boolean(cards.get(card)?.damaged) },
    setName(card, name) { if (name) record(card).name = String(name) },
    setError(message) { lastError = String(message || '').slice(0, 400) },
    /**
     * 只撤掉「这一次读到东西了」的那一类错误：卡库列表读回来不该顺手抹掉采集/写入的失败，
     * 否则面板会把两类互不相干的问题混成一句「都已恢复」。
     */
    clearError(prefix) {
      const head = String(prefix || '')
      if (head && lastError.startsWith(head)) lastError = ''
    },
    get lastError() { return lastError },
  }
}

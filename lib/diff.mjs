// 卡片正文的结构差异：JSON Pointer 寻址，区分「不存在」「null」「空文本」。
// 数组按语义身份对齐（uid / id / name），纯字符串数组用 LCS；结构改动整体可重放。
import { pointerOf, tokensOf } from './pointer.mjs'

const CORE = new Set([
  'name', 'description', 'personality', 'scenario', 'first_mes', 'mes_example', 'creator_notes',
  'system_prompt', 'post_history_instructions', 'tags', 'creator', 'character_version', 'nickname',
  'creatorcomment', 'avatar', 'talkativeness', 'fav', 'create_date', 'spec', 'spec_version',
])

export const GROUP_LABELS = Object.freeze({
  core: '核心字段', greetings: '开场白', worldbook: '内置世界书', regex: '正则', scripts: '脚本',
  extensions: '扩展数据', other: '其他字段',
})

// 分组顺序即界面顺序；只有核心组默认展开。
export const GROUP_ORDER = Object.freeze(['core', 'greetings', 'worldbook', 'regex', 'scripts', 'extensions', 'other'])

// 对齐预算：单侧超过这个字符数就不做语义对齐，退回按位置比较（值仍然正确）。
const ALIGN_BUDGET = 256 * 1024
// 字符串 LCS 的格子预算。
const LCS_BUDGET = 250_000
// 结构条目内联的 items 上限：超出的只留 itemsTotal，经 card-diff:items 分页重算读回。
const ITEMS_INLINE = 200
// 标识候选：世界书用 uid，正则用 id，脚本用 name。
const IDENTITY_KEYS = Object.freeze(['uid', 'id', 'name'])

export function groupOf(pointer) {
  const [first, second] = tokensOf(pointer)
  if (first === 'alternate_greetings' || first === 'greetings') return 'greetings'
  if (BOOK_KEYS.includes(first)) return 'worldbook'
  if (first === 'extensions') {
    if (second === 'regex_scripts') return 'regex'
    if (second === 'tavern_helper' || second === 'scripts') return 'scripts'
    return 'extensions'
  }
  return CORE.has(first) ? 'core' : 'other'
}

/** 常见卡片包裹层：v2/v3 卡把正文放在 data 里，裸卡就是正文本身。 */
export function bodyOf(card) {
  const data = card?.data
  if (data && typeof data === 'object' && !Array.isArray(data)
    && ('name' in data || 'description' in data || 'first_mes' in data || 'mes_example' in data)) return data
  return card && typeof card === 'object' && !Array.isArray(card) ? card : {}
}

const isBranch = value => value !== null && typeof value === 'object'
const has = (node, key) => Object.prototype.hasOwnProperty.call(node, key)
const MISSING = Object.freeze({ present: false })
const valueOf = value => ({ present: true, value })
const sizeOf = value => { try { return JSON.stringify(value)?.length ?? 0 } catch { return 0 } }

function change(path, kind, from, to) {
  return { path, kind, group: groupOf(path), from, to }
}

/** 按分组统计改动；核心组展开，其余折叠。 */
export function groupsOf(changes) {
  const counts = new Map()
  for (const item of changes || []) counts.set(item.group || 'other', (counts.get(item.group || 'other') || 0) + 1)
  return GROUP_ORDER.filter(id => counts.has(id)).map(id => ({
    id, label: GROUP_LABELS[id], count: counts.get(id), open: id === 'core',
  }))
}

const preview = value => {
  const text = typeof value === 'string' ? value : (() => { try { return JSON.stringify(value) ?? String(value) } catch { return String(value) } })()
  return text.length > 120 ? text.slice(0, 120) + '…' : text
}

/** 数组里能当稳定标识的键：每项都有、值唯一、非空。否则返回 null（不强配）。恢复也靠它重定位。 */
export function identityKeyOf(array) {
  if (!array.length || !array.every(item => isBranch(item) && !Array.isArray(item))) return null
  for (const key of IDENTITY_KEYS) {
    const seen = new Set()
    let ok = true
    for (const item of array) {
      if (!has(item, key)) { ok = false; break }
      const raw = item[key]
      if (raw === null || raw === undefined || raw === '') { ok = false; break }
      if (typeof raw === 'object') { ok = false; break }
      const token = String(raw)
      if (seen.has(token)) { ok = false; break }
      seen.add(token)
    }
    if (ok) return key
  }
  return null
}

/** 按标识配对：返回同标识的 [fromIndex, toIndex] 对，以及新增/删除。 */
function pairByIdentity(from, to, key) {
  const index = new Map(to.map((item, position) => [String(item[key]), position]))
  const paired = []
  const added = []
  const removed = []
  from.forEach((item, position) => {
    const target = index.get(String(item[key]))
    if (target === undefined) removed.push(position)
    else { paired.push([position, target]); index.delete(String(item[key])) }
  })
  for (const position of index.values()) added.push(position)
  return { paired, added, removed }
}

/** 多重集相等：逐值计数，不靠分隔符拼接（拼接会把 ['a\0b','c'] 与 ['a','b\0c'] 判成同一多重集）。 */
function multisetEqual(from, to) {
  if (from.length !== to.length) return false
  const counts = new Map()
  for (const item of from) {
    const token = String(item)
    counts.set(token, (counts.get(token) || 0) + 1)
  }
  for (const item of to) {
    const token = String(item)
    const count = counts.get(token)
    if (!count) return false
    if (count === 1) counts.delete(token)
    else counts.set(token, count - 1)
  }
  return true
}

/** 纯字符串数组的 LCS 配对；两侧是同一多重集时直接按值配对（重排不显示成增删）。 */
function pairByValue(from, to) {
  if (multisetEqual(from, to)) {
    const positions = new Map()
    to.forEach((item, index) => {
      const token = String(item)
      if (!positions.has(token)) positions.set(token, [])
      positions.get(token).push(index)
    })
    const paired = from.map((item, index) => [index, positions.get(String(item)).shift()])
    return { paired, added: [], removed: [] }
  }
  const table = Array.from({ length: from.length + 1 }, () => new Uint32Array(to.length + 1))
  for (let i = from.length - 1; i >= 0; i -= 1) {
    for (let j = to.length - 1; j >= 0; j -= 1) {
      table[i][j] = from[i] === to[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1])
    }
  }
  // 先取 LCS 锚点，再在两个锚点之间配「数量相等的增删」——那是同一槽位的值替换，不是移动。
  // 只有内容相同的项才算同一身份；移动与否另由 movedOf 按目标顺序判定，不靠下标冒充身份。
  const anchors = []
  const gaps = []
  let i = 0
  let j = 0
  let lastFrom = 0
  let lastTo = 0
  while (i < from.length && j < to.length) {
    if (from[i] === to[j]) {
      gaps.push([lastFrom, i, lastTo, j])
      anchors.push([i, j])
      i += 1
      j += 1
      lastFrom = i
      lastTo = j
      continue
    }
    if (table[i + 1][j] >= table[i][j + 1]) i += 1
    else j += 1
  }
  gaps.push([lastFrom, from.length, lastTo, to.length])
  const paired = []
  const removed = []
  const added = []
  for (const [fromStart, fromEnd, toStart, toEnd] of gaps) {
    const leftRun = fromEnd - fromStart
    const rightRun = toEnd - toStart
    if (leftRun && leftRun === rightRun) {
      for (let offset = 0; offset < leftRun; offset += 1) paired.push([fromStart + offset, toStart + offset])
      continue
    }
    for (let index = fromStart; index < fromEnd; index += 1) removed.push(index)
    for (let index = toStart; index < toEnd; index += 1) added.push(index)
  }
  paired.push(...anchors)
  paired.sort((a, b) => a[0] - b[0])
  return { paired, added, removed }
}

/**
 * 真正被移动的配对：按目标下标的 LIS 判定。
 * 插入/删除会把后面的条目整体顶后一位，那不是移动；只有相对顺序被打乱的才是。
 * ponytail: O(n log n) 的 LIS，不追求最小编辑脚本；面板只需要「哪些条目真被挪了」。
 */
function movedOf(paired) {
  const sequence = paired.map(pair => pair[1])
  const tails = []
  const previous = new Array(sequence.length).fill(-1)
  for (let index = 0; index < sequence.length; index += 1) {
    let low = 0
    let high = tails.length
    while (low < high) {
      const mid = (low + high) >> 1
      if (sequence[tails[mid]] < sequence[index]) low = mid + 1
      else high = mid
    }
    if (low > 0) previous[index] = tails[low - 1]
    tails[low] = index
  }
  const kept = new Set()
  for (let cursor = tails.length ? tails[tails.length - 1] : -1; cursor >= 0; cursor = previous[cursor]) kept.add(cursor)
  return paired.filter((_, position) => !kept.has(position))
}

/**
 * 结构改动：整段数组存旧新值，重放时一次性设回该路径，索引只用于展示。
 * items 只内联前 maxItems 条：整段旧新值本身就是完整状态，其余条目按需重算分页读，
 * 不把 24000 条移动原样塞进 RPC 返回。itemsTotal 如实给出总数，不冒充「只有这么多」。
 */
function structuralOf(path, from, to, items, maxItems) {
  const total = items.length
  const inline = total > maxItems ? items.slice(0, maxItems) : items
  return {
    ...change(path, 'changed', valueOf(from), valueOf(to)),
    structural: true,
    items: inline,
    itemsTotal: total,
  }
}

const itemOf = (op, kind, identity, indexFrom, indexTo, value) => {
  const item = { op, kind }
  if (identity !== undefined) item.identity = identity
  if (indexFrom !== undefined) item.indexFrom = indexFrom
  if (indexTo !== undefined) item.indexTo = indexTo
  item.preview = preview(value)
  return item
}

/**
 * 对齐一组数组。返回结构条目的 items 与可递归的配对；对齐失败返回 null。
 * ponytail: 单侧超预算就退回按位置比较，值仍然正确，只是不再合并成一条。
 */
export function alignArray(path, from, to) {
  if (sizeOf(from) > ALIGN_BUDGET || sizeOf(to) > ALIGN_BUDGET) return null
  const key = identityKeyOf(from) && identityKeyOf(from) === identityKeyOf(to) ? identityKeyOf(from) : null
  if (key) {
    const { paired, added, removed } = pairByIdentity(from, to, key)
    const items = []
    for (const index of removed) items.push(itemOf('removed', key, { kind: key, value: from[index][key] }, index, undefined, from[index]))
    for (const index of added) items.push(itemOf('added', key, { kind: key, value: to[index][key] }, undefined, index, to[index]))
    for (const [left, right] of movedOf(paired)) {
      items.push(itemOf('moved', key, { kind: key, value: to[right][key] }, left, right, to[right]))
    }
    items.sort((a, b) => (a.indexTo ?? a.indexFrom) - (b.indexTo ?? b.indexFrom))
    return { key, paired, items }
  }
  if (from.every(item => typeof item === 'string') && to.every(item => typeof item === 'string')) {
    // 身份是真实内容，不是下标：下标会随重排变化，冒充身份会把「删一条 + 增一条」说成同一条移动。
    const valueItem = (op, content, indexFrom, indexTo) => itemOf(op, 'value', { kind: 'value', value: content }, indexFrom, indexTo, content)
    if (from.length * to.length > LCS_BUDGET && from.length + to.length > 64) {
      return { key: null, paired: [], items: [
        ...from.map((value, index) => valueItem('removed', value, index, undefined)),
        ...to.map((value, index) => valueItem('added', value, undefined, index)),
      ] }
    }
    const { paired, added, removed } = pairByValue(from, to)
    const items = [
      ...removed.map(index => valueItem('removed', from[index], index, undefined)),
      ...added.map(index => valueItem('added', to[index], undefined, index)),
      ...movedOf(paired).map(([left, right]) => valueItem('moved', to[right], left, right)),
    ]
    items.sort((a, b) => (a.indexTo ?? a.indexFrom) - (b.indexTo ?? b.indexFrom))
    return { key: null, paired, items }
  }
  return null
}

/**
 * 完整结构对比：返回全部改动，一条不省。
 * 数组：有稳定标识就按标识配对，纯字符串数组用 LCS；配对项仍在当前索引下逐字段比较。
 *
 * 计算层不再有「候选上限」：静默停走会让「另有 N 项未展开」变成假精确，也会让晚出现的
 * 结构补丁随字段顺序消失。展示预算留在传输层（store 视图内联前 N 条 + card-diff:changes 分页）。
 * ponytail: 遍历是 O(节点数) 的线性扫描；数组对齐与 LCS 另有预算，超了退回按位置比较（值仍正确）。
 */
export function diffBodies(from, to) {
  const all = []
  walk('', isBranch(from) ? from : {}, isBranch(to) ? to : {}, all)
  return { changes: all }
}

export const BOOK_KEYS = Object.freeze(['character_book', 'worldbook', 'world_book'])
const titleOf = entry => [entry?.comment, entry?.name].find(value => typeof value === 'string' && value.trim())?.trim() ?? ''
const contentOf = entry => typeof entry?.content === 'string' ? entry.content : ''

function byKey(rows, keyOf) {
  const groups = new Map()
  for (const row of rows) {
    const key = keyOf(row.value)
    if (!key) continue
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }
  return groups
}

function uniquePairs(left, right, keyOf, accept) {
  const targets = byKey(right, keyOf)
  for (const [key, rows] of byKey(left, keyOf)) {
    const matches = targets.get(key)
    if (rows.length === 1 && matches?.length === 1) accept(rows[0], matches[0])
  }
}

// 归一化编辑距离。剥掉公共首尾后才消耗格子预算；超预算不猜，不采样长正文来凑对。
function bodyDistance(left, right, budget) {
  const a = contentOf(left.value)
  const b = contentOf(right.value)
  const length = Math.max(a.length, b.length)
  if (!a.trim() || !b.trim() || Math.abs(a.length - b.length) > length / 3) return Infinity
  let start = 0
  let tail = 0
  while (start < Math.min(a.length, b.length) && a[start] === b[start]) start += 1
  while (start + tail < Math.min(a.length, b.length) && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1
  const n = a.length - start - tail
  const m = b.length - start - tail
  budget.left -= (n + 1) * (m + 1) + start + tail
  if (budget.left < 0) return Infinity
  if (!n || !m) return (n + m) / length
  const row = Uint32Array.from({ length: m + 1 }, (_, i) => i)
  for (let i = 1; i <= n; i += 1) {
    let diagonal = row[0]
    row[0] = i
    for (let j = 1; j <= m; j += 1) {
      const up = row[j]
      row[j] = Math.min(row[j - 1] + 1, up + 1, diagonal + Number(a[start + i - 1] !== b[start + j - 1]))
      diagonal = up
    }
  }
  return row[m] / length
}

// 数组下标和对象容器键都不是条目 ID。两侧各自核对整本书的唯一性。
function uniqueBookIds(rows) {
  const ids = new Map()
  for (const row of rows) {
    const id = row.value?.id ?? row.value?.uid
    if (!Number.isSafeInteger(id) && !(typeof id === 'string' && id.trim())) continue
    const key = String(id).trim()
    ids.set(key, ids.has(key) ? null : row)
  }
  return new Map([...ids].filter(([, row]) => row).map(([id, row]) => [row, id]))
}

const bookIdOrder = new Intl.Collator('en', { numeric: true })

function matchBookEntries(from, to) {
  const left = new Set(from)
  const right = new Set(to)
  const pairs = []
  const budget = { left: 4_000_000 }
  function accept(a, b, match) {
    left.delete(a)
    right.delete(b)
    pairs.push({ a, b, match })
  }
  function byContent(aList, bList, match) {
    uniquePairs(aList, bList, value => contentOf(value).trim() ? contentOf(value) : '', (a, b) => accept(a, b, match))
    aList = aList.filter(a => left.has(a))
    bList = bList.filter(b => right.has(b))
    // ponytail: 保守地只接收双方唯一、明显更近的候选，不用顺序破同分，也不从次优候选强行补齐。
    // 规模过大时保留精确匹配、其余报增删；若实际大卡需要更高召回再引入索引。
    if (aList.length * bList.length > 20_000 || budget.left < 0) return
    const scoresA = new Map()
    const scoresB = new Map()
    function score(scores, own, other, distance) {
      const old = scores.get(own)
      if (!old || distance < old.best) scores.set(own, { other, best: distance, second: old?.best ?? Infinity })
      else old.second = Math.min(old.second, distance)
    }
    for (const a of aList) for (const b of bList) {
      const distance = bodyDistance(a, b, budget)
      if (budget.left < 0) return // 整组评分不全时不从局部搜索结果猜对手。
      if (!Number.isFinite(distance)) continue
      score(scoresA, a, b, distance)
      score(scoresB, b, a, distance)
    }
    for (const [a, x] of scoresA) {
      const y = scoresB.get(x.other)
      if (y.other === a && x.best <= 1 / 3 && Math.min(x.second, y.second) - x.best >= 0.05) accept(a, x.other, match)
    }
  }
  uniquePairs(left, right, titleOf, (a, b) => accept(a, b, 'title'))
  const leftIds = uniqueBookIds(from)
  const rightIds = uniqueBookIds(to)
  const ambiguous = new Set()
  const bodyKey = value => JSON.stringify(contentOf(value)) // 空正文也是同名重复组的有效分桶键。
  const ordered = (rows, ids) => rows.filter(row => ids.has(row)).sort((a, b) => {
    const x = ids.get(a), y = ids.get(b)
    return bookIdOrder.compare(x, y) || (x < y ? -1 : 1)
  })
  const targets = byKey(right, titleOf)
  for (const [title, group] of byKey(left, titleOf)) {
    const same = targets.get(title)
    if (!same) continue
    const rightBodies = byKey(same, bodyKey)
    for (const [body, aRows] of byKey(group, bodyKey)) {
      const bRows = rightBodies.get(body)
      if (!bRows) continue
      if (aRows.length === 1 && bRows.length === 1) {
        accept(aRows[0], bRows[0], 'title')
        continue
      }
      const a = ordered(aRows, leftIds)
      const b = ordered(bRows, rightIds)
      for (let i = 0; i < Math.min(a.length, b.length); i += 1) accept(a[i], b[i], 'title')
      // 未配上的同名同正文重复项不再拿其他正文或标题来猜。
      for (const row of [...aRows, ...bRows]) ambiguous.add(row)
    }
    byContent(group.filter(row => left.has(row) && !ambiguous.has(row)),
      same.filter(row => right.has(row) && !ambiguous.has(row)), 'title')
  }
  byContent([...left].filter(row => !ambiguous.has(row)), [...right].filter(row => !ambiguous.has(row)), 'content')
  for (const a of left) pairs.push({ a, match: null })
  for (const b of right) pairs.push({ b, match: null })
  return pairs
}

const entriesOf = book => isBranch(book?.entries) ? Object.entries(book.entries).map(([key, value], index) => ({ key, value, index })) : []

/** 两卡对比的条目身份独立于历史重放；不进入通用数组对齐，也不产生可恢复的补丁。 */
export function diffWorkingCards(from, to) {
  const left = { ...from }
  const right = { ...to }
  const books = []
  const valid = (body, key) => isBranch(body[key]) && !Array.isArray(body[key]) && isBranch(body[key].entries)
  function take(keyFrom, keyTo) {
    books.push([keyTo ?? keyFrom, left[keyFrom ?? keyTo], right[keyTo ?? keyFrom]])
    if (keyFrom) delete left[keyFrom]
    if (keyTo) delete right[keyTo]
  }
  for (const key of BOOK_KEYS) if (valid(left, key) && valid(right, key)) take(key, key)
  const leftKeys = BOOK_KEYS.filter(key => valid(left, key))
  const rightKeys = BOOK_KEYS.filter(key => valid(right, key))
  if (leftKeys.length === 1 && rightKeys.length === 1) take(leftKeys.pop(), rightKeys.pop())
  for (const key of leftKeys) if (!has(right, key)) take(key, null)
  for (const key of rightKeys) if (!has(left, key)) take(null, key)
  const { changes } = diffBodies(left, right)
  for (const [key, aBook, bBook] of books) {
    const base = pointerOf('', key)
    const { entries: aEntries, ...aMeta } = aBook ?? {}
    const { entries: bEntries, ...bMeta } = bBook ?? {}
    const rows = []
    walk(base, aMeta, bMeta, rows)
    for (const { a, b, match } of matchBookEntries(entriesOf(aBook), entriesOf(bBook))) {
      const path = pointerOf(pointerOf(base, 'entries'), (b ?? a).key)
      const start = rows.length
      if (!a || !b) rows.push(change(path, a ? 'removed' : 'added', a ? valueOf(a.value) : MISSING, b ? valueOf(b.value) : MISSING))
      else walk(path, a.value, b.value, rows)
      const entry = { titleFrom: titleOf(a?.value), titleTo: titleOf(b?.value), indexFrom: a?.index ?? null, indexTo: b?.index ?? null, match }
      for (let i = start; i < rows.length; i += 1) rows[i].entry = entry
    }
    // 保留「空书 vs 不存在」；没有条目或参数可供展开时，仍有一条明确增删。
    if (!rows.length && (!aBook || !bBook)) rows.push(change(base, aBook ? 'removed' : 'added', aBook ? valueOf(aBook) : MISSING, bBook ? valueOf(bBook) : MISSING))
    for (const row of rows) changes.push({ ...row, group: 'worldbook' })
  }
  return changes
}

function walk(base, from, to, out) {
  if (!isBranch(from) || !isBranch(to)) {
    if (!Object.is(from, to)) out.push(change(base, 'changed', valueOf(from), valueOf(to)))
    return
  }
  const fromArray = Array.isArray(from)
  if (fromArray !== Array.isArray(to)) {
    out.push(change(base, 'changed', valueOf(from), valueOf(to)))
    return
  }
  if (fromArray) { walkArray(base, from, to, out); return }
  for (const key of new Set([...Object.keys(from), ...Object.keys(to)])) {
    const path = pointerOf(base, key)
    const inFrom = has(from, key)
    const inTo = has(to, key)
    if (inFrom && !inTo) out.push(change(path, 'removed', valueOf(from[key]), MISSING))
    else if (!inFrom && inTo) out.push(change(path, 'added', MISSING, valueOf(to[key])))
    else walk(path, from[key], to[key], out)
  }
}

function walkArray(base, from, to, out) {
  const aligned = alignArray(base, from, to)
  if (!aligned) { walkPositional(base, from, to, out); return }
  // 增删与重排合成一条结构改动：整段旧新值可重放，items 只描述语义身份与位置，不冒充补丁。
  // items 超过内联上限时只留前 N 条 + itemsTotal，其余经 card-diff:items 重算分页读。
  const items = aligned.items
  if (items.length) out.push(structuralOf(base, from, to, items, ITEMS_INLINE))
  // 已配对（同标识 / LCS 命中）的条目仍按当前索引逐字段比较。
  for (const [left, right] of aligned.paired) walk(pointerOf(base, right), from[left], to[right], out)
}

function walkPositional(base, from, to, out) {
  const length = Math.max(from.length, to.length)
  for (let index = 0; index < length; index += 1) {
    const path = pointerOf(base, index)
    if (index >= to.length) out.push(change(path, 'removed', valueOf(from[index]), MISSING))
    else if (index >= from.length) out.push(change(path, 'added', MISSING, valueOf(to[index])))
    else walk(path, from[index], to[index], out)
  }
}
// 大规模变化阈值：对齐后变化叶位置占前后并集的比例。空并集视为零，不把空卡判成大改。
export const LARGE_CHANGE_RATIO = 0.6

/** 子树里的叶值位置数：非分支算 1，空容器也算一个位置（存在但为空也是一种状态）。 */
function leafCount(value) {
  if (!isBranch(value)) return 1
  if (Array.isArray(value)) return value.length ? value.reduce((sum, item) => sum + leafCount(item), 0) : 1
  const keys = Object.keys(value)
  return keys.length ? keys.reduce((sum, key) => sum + leafCount(value[key]), 0) : 1
}

/**
 * 按与 diffBodies 同一套对齐规则数叶位置：配对项递归比较，增删条目按条目自己的叶位置计数。
 * 这样「插入一条开场白」只算 1 处新增，不会因下标整体位移把后面每一条都算成变化。
 * ponytail: 数组超对齐预算时退回按位置比较（值仍正确），比例会偏高；真要精确再谈对齐预算。
 */
function ratioWalk(from, to, stat) {
  if (!isBranch(from) || !isBranch(to)) {
    stat.union += 1
    if (!Object.is(from, to)) stat.changed += 1
    return
  }
  const fromArray = Array.isArray(from)
  if (fromArray !== Array.isArray(to)) {
    const left = leafCount(from)
    const right = leafCount(to)
    stat.union += left + right
    stat.changed += left + right
    return
  }
  if (fromArray) { ratioArray(from, to, stat); return }
  for (const key of new Set([...Object.keys(from), ...Object.keys(to)])) {
    const inFrom = has(from, key)
    const inTo = has(to, key)
    if (inFrom && inTo) { ratioWalk(from[key], to[key], stat); continue }
    // 整棵子树出现或消失：它自己的每个叶位置都是一处变化。
    const leaves = leafCount(inFrom ? from[key] : to[key])
    stat.union += leaves
    stat.changed += leaves
  }
}

function ratioArray(from, to, stat) {
  const aligned = alignArray('', from, to)
  if (!aligned) {
    const length = Math.max(from.length, to.length)
    for (let index = 0; index < length; index += 1) {
      if (index >= to.length || index >= from.length) {
        const leaves = leafCount(index >= to.length ? from[index] : to[index])
        stat.union += leaves
        stat.changed += leaves
        continue
      }
      ratioWalk(from[index], to[index], stat)
    }
    return
  }
  for (const [left, right] of aligned.paired) ratioWalk(from[left], to[right], stat)
  for (const item of aligned.items) {
    if (item.op !== 'added' && item.op !== 'removed') continue
    const value = item.op === 'added' ? to[item.indexTo] : from[item.indexFrom]
    const leaves = leafCount(value)
    stat.union += leaves
    stat.changed += leaves
  }
}

/** 大改判定只用它：changed / union，空并集 ratio 为 0。不隐藏差异、不推断来源。 */
export function changeRatio(from, to) {
  const stat = { changed: 0, union: 0 }
  ratioWalk(isBranch(from) ? from : {}, isBranch(to) ? to : {}, stat)
  return { changed: stat.changed, union: stat.union, ratio: stat.union > 0 ? stat.changed / stat.union : 0 }
}
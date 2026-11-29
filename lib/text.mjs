// 单字段可读差异：行级切块 + 块内字符高亮。
// 纯文本：输入一律按字符串处理，输出只含文本与标记位，调用方不得把它当 HTML 注入。

// 未展开时每个变化块两侧保留的上下文字符数。
const CONTEXT = 200
// 超过这个字符数的字段先按窗口展示，展开才给全文。
const WINDOW_CHARS = 8000
// 行 LCS 的格子预算；超了就把变化区整段当一对变化行，值仍然完整。
const LINE_BUDGET = 200_000
const CHAR_BUDGET = 300_000
// 单次返回的字符预算：超了按 offset 分页，next 为下一次的 offset。
const RETURN_BUDGET = 1024 * 1024
// 单行可见文本上限：超了中间省略并如实计数，全文仍可经 card-diff:value 分块读回。
const ROW_BUDGET = 64 * 1024

/** 改动某一侧的文本形态：字符串原样，其余走 JSON。差异、折叠与分块都按它算。 */
export function textOfValue(value) {
  return typeof value === 'string' ? value : JSON.stringify(value)
}

const splitLines = text => String(text ?? '').split('\n')
const joinLines = lines => lines.join('\n')
const visible = parts => parts.map(part => part.text).join('')

function commonHead(left, right) {
  let head = 0
  while (head < left.length && head < right.length && left[head] === right[head]) head += 1
  return head
}

function commonTail(left, right, head) {
  let tail = 0
  while (tail < left.length - head && tail < right.length - head
    && left[left.length - 1 - tail] === right[right.length - 1 - tail]) tail += 1
  return tail
}

/**
 * 一对变化行的字符高亮：切公共前后缀，中间一段标 mark。
 * context 为两侧各保留的长度；被裁掉的部分如实计入 omitted（不冒充完整值）。
 */
function partsOfPair(from, to, context = CONTEXT) {
  const a = String(from ?? '')
  const b = String(to ?? '')
  const head = commonHead(a, b)
  const tail = commonTail(a, b, head)
  const side = (text, mid) => {
    const prefix = text.slice(0, head)
    const suffix = text.slice(text.length - tail)
    const keepPrefix = prefix.length > context ? prefix.slice(prefix.length - context) : prefix
    const keepSuffix = suffix.length > context ? suffix.slice(0, context) : suffix
    const keepMid = mid.length > context * 2 + 1 ? mid.slice(0, context * 2 + 1) : mid
    const parts = []
    if (prefix.length > keepPrefix.length) parts.push({ text: '', mark: false, omitted: prefix.length - keepPrefix.length })
    if (keepPrefix) parts.push({ text: keepPrefix, mark: false })
    if (mid) parts.push(keepMid.length < mid.length ? { text: keepMid, mark: true, omitted: mid.length - keepMid.length } : { text: mid, mark: true })
    if (keepSuffix) parts.push({ text: keepSuffix, mark: false })
    if (suffix.length > keepSuffix.length) parts.push({ text: '', mark: false, omitted: suffix.length - keepSuffix.length })
    return parts
  }
  const oldMid = a.slice(head, a.length - tail)
  const newMid = b.slice(head, b.length - tail)
  const fromParts = side(a, oldMid)
  const toParts = side(b, newMid)
  // 有界字符 LCS：同一行多处修改时，不把中间没改的文字染色。
  if (oldMid.length && newMid.length && (oldMid.length + 1) * (newMid.length + 1) <= CHAR_BUDGET) {
    const left = Array.from(oldMid), right = Array.from(newMid)
    const dp = Array.from({ length: left.length + 1 }, () => new Uint32Array(right.length + 1))
    for (let i = left.length - 1; i >= 0; i--) for (let j = right.length - 1; j >= 0; j--)
      dp[i][j] = left[i] === right[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1])
    const inline = []
    const push = (text, kind) => {
      const last = inline.at(-1)
      if (last?.kind === kind) last.text += text
      else inline.push({ text, kind })
    }
    let i = 0, j = 0
    while (i < left.length || j < right.length) {
      if (i < left.length && j < right.length && left[i] === right[j]) { push(left[i++], 'same'); j++ }
      else if (i < left.length && (j === right.length || dp[i + 1][j] >= dp[i][j + 1])) push(left[i++], 'del')
      else push(right[j++], 'add')
    }
    for (const [parts, kind, mid] of [[fromParts, 'del', oldMid], [toParts, 'add', newMid]]) {
      const marked = parts.findIndex(part => part.mark)
      if (marked >= 0 && parts[marked].text === mid) parts.splice(marked, 1,
        ...inline.filter(part => part.kind === kind || part.kind === 'same').map(part => ({ text: part.text, mark: part.kind === kind })))
    }
  }
  return { from: fromParts, to: toParts }
}

const pairRows = (from, to, context) => {
  const parts = partsOfPair(from, to, context)
  return [
    { kind: 'del', text: visible(parts.from), parts: parts.from },
    { kind: 'add', text: visible(parts.to), parts: parts.to },
  ]
}

/** 省略块：只给前 200 字与后 200 字，省略量如实标注。 */
function gapRow(text) {
  const body = String(text ?? '')
  return {
    kind: 'gap',
    head: body.slice(0, CONTEXT),
    tail: body.length > CONTEXT * 2 ? body.slice(-CONTEXT) : '',
    omitted: Math.max(0, body.length - CONTEXT * 2),
  }
}

const LINE_PAIR_MIN_SIM = 0.34
const LINE_PAIR_MAX_CELLS = 2500
const LINE_PAIR_CHAR_BUDGET = 250_000

function lineSimilarity(a, b, budget, profA, profB) {
  if (!a.trim() || !b.trim()) return 0
  const fullLen = Math.max(a.length, b.length)
  if (!fullLen) return 0
  const maxEdits = Math.floor(fullLen * (1 - LINE_PAIR_MIN_SIM))
  if (Math.abs(a.length - b.length) > maxEdits) return 0
  if (fullLen >= 64) {
    budget.left -= 64
    if (budget.left < 0) return 0
    if (profA && profB && exceedsHistogramBound(profA, profB, fullLen, maxEdits)) return 0
  }
  const head = commonHead(a, b)
  const tail = commonTail(a, b, head)
  const aMidLen = a.length - head - tail
  const bMidLen = b.length - head - tail
  if (!aMidLen || !bMidLen) {
    const sim = 1 - (aMidLen + bMidLen) / fullLen
    return sim >= LINE_PAIR_MIN_SIM ? sim : 0
  }
  const midMaxLen = Math.max(aMidLen, bMidLen)
  const aMid = head === 0 && tail === 0 ? a : a.slice(head, a.length - tail)
  const bMid = head === 0 && tail === 0 ? b : b.slice(head, b.length - tail)
  const midMaxRatio = Math.min(1, maxEdits / midMaxLen)
  const stepBudget = { left: Math.min(budget.left, 50_000) }
  const startBudget = stepBudget.left
  const midDist = normalizedEditDistance(aMid, bMid, stepBudget, midMaxRatio)
  budget.left -= (startBudget - stepBudget.left)
  if (!Number.isFinite(midDist)) return 0
  const sim = 1 - (midDist * midMaxLen) / fullLen
  return sim >= LINE_PAIR_MIN_SIM ? sim : 0
}

/** 连续 del+add 块内按行间相似度做保序最佳配对，前插或无关行独立标为纯增/纯删。 */
function emitBlock(dels, adds, context, rows, requireSimilarity = true) {
  const pushDel = text => rows.push({ kind: 'del', text, parts: [{ text, mark: true }] })
  const pushAdd = text => rows.push({ kind: 'add', text, parts: [{ text, mark: true }] })
  if (!dels.length) { for (const text of adds) pushAdd(text); return }
  if (!adds.length) { for (const text of dels) pushDel(text); return }
  const m = dels.length
  const n = adds.length
  if (m === 1 && n === 1) {
    if (requireSimilarity) {
      const dLine = dels[0]
      const aLine = adds[0]
      const profA = dLine.length >= 64 ? buildTextProfile(dLine) : null
      const profB = aLine.length >= 64 ? buildTextProfile(aLine) : null
      const sim = lineSimilarity(dLine, aLine, { left: LINE_PAIR_CHAR_BUDGET }, profA, profB)
      if (sim < LINE_PAIR_MIN_SIM) {
        pushDel(dLine)
        pushAdd(aLine)
        return
      }
    }
    const parts = partsOfPair(dels[0], adds[0], context)
    rows.push({ kind: 'del', text: visible(parts.from), parts: parts.from })
    rows.push({ kind: 'add', text: visible(parts.to), parts: parts.to })
    return
  }
  if (m * n > LINE_PAIR_MAX_CELLS) {
    for (const text of dels) pushDel(text)
    for (const text of adds) pushAdd(text)
    return
  }

  const profsA = dels.map(s => (s.length >= 64 ? buildTextProfile(s) : null))
  const profsB = adds.map(s => (s.length >= 64 ? buildTextProfile(s) : null))
  const budget = { left: LINE_PAIR_CHAR_BUDGET }
  const stride = n + 1
  const dp = new Float64Array((m + 1) * stride)
  const pick = new Uint8Array((m + 1) * stride)

  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      const idx = i * stride + j
      const down = dp[(i + 1) * stride + j]
      const rightVal = dp[i * stride + (j + 1)]
      const sim = budget.left > 0 ? lineSimilarity(dels[i], adds[j], budget, profsA[i], profsB[j]) : 0
      const matchVal = sim > 0 ? sim + dp[(i + 1) * stride + (j + 1)] : -1
      if (matchVal > 0 && matchVal >= down && matchVal >= rightVal) {
        dp[idx] = matchVal
        pick[idx] = 2
      } else if (down >= rightVal) {
        dp[idx] = down
        pick[idx] = 0
      } else {
        dp[idx] = rightVal
        pick[idx] = 1
      }
    }
  }

  const matches = []
  let i = 0
  let j = 0
  while (i < m && j < n) {
    const step = pick[i * stride + j]
    if (step === 2) { matches.push([i, j]); i += 1; j += 1 }
    else if (step === 0) i += 1
    else j += 1
  }

  let prevI = 0
  let prevJ = 0
  for (const [mi, mj] of matches) {
    for (let k = prevI; k < mi; k += 1) pushDel(dels[k])
    for (let k = prevJ; k < mj; k += 1) pushAdd(adds[k])
    const parts = partsOfPair(dels[mi], adds[mj], context)
    rows.push({ kind: 'del', text: visible(parts.from), parts: parts.from })
    rows.push({ kind: 'add', text: visible(parts.to), parts: parts.to })
    prevI = mi + 1
    prevJ = mj + 1
  }
  for (let k = prevI; k < m; k += 1) pushDel(dels[k])
  for (let k = prevJ; k < n; k += 1) pushAdd(adds[k])
}

/** 行级 LCS：切块成 same / del / add；连续变化块按相似度保序配对再做字符高亮。 */
function lineRows(left, right, context, isSingleLine = left.length === 1 && right.length === 1) {
  const rows = []
  if (left.length * right.length > LINE_BUDGET) {
    const head = commonHead(left, right)
    const tail = commonTail(left, right, head)
    for (let index = 0; index < head; index += 1) rows.push({ kind: 'same', text: left[index] })
    const midLeft = left.slice(head, left.length - tail)
    const midRight = right.slice(head, right.length - tail)
    if (midLeft.length || midRight.length) rows.push(...pairRows(joinLines(midLeft), joinLines(midRight), context))
    for (let index = left.length - tail; index < left.length; index += 1) rows.push({ kind: 'same', text: left[index] })
    return rows
  }
  const dp = Array.from({ length: left.length + 1 }, () => new Uint32Array(right.length + 1))
  for (let i = left.length - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) {
      dp[i][j] = left[i] === right[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  let i = 0
  let j = 0
  let dels = []
  let adds = []
  const flushBlock = () => {
    if (!dels.length && !adds.length) return
    emitBlock(dels, adds, context, rows, !isSingleLine)
    dels = []
    adds = []
  }
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) {
      flushBlock()
      rows.push({ kind: 'same', text: left[i] })
      i += 1
      j += 1
      continue
    }
    if (dp[i + 1][j] >= dp[i][j + 1]) { dels.push(left[i]); i += 1 }
    else { adds.push(right[j]); j += 1 }
  }
  for (; i < left.length; i += 1) dels.push(left[i])
  for (; j < right.length; j += 1) adds.push(right[j])
  flushBlock()
  return rows
}

/** 窗口模式：变化块之间未改动的行折成 gap，只留变化行与两侧 200 字上下文。 */
function windowRows(fromText, toText) {
  const left = splitLines(fromText)
  const right = splitLines(toText)
  const isSingleLine = left.length === 1 && right.length === 1
  const head = commonHead(left, right)
  const tail = commonTail(left, right, head)
  const midLeft = left.slice(head, left.length - tail)
  const midRight = right.slice(head, right.length - tail)
  const rows = []
  if (head > 0) rows.push(gapRow(joinLines(left.slice(0, head))))
  if (midLeft.length || midRight.length) {
    // 变化区很小就逐行给，否则整段一对变化行（值仍然完整，仍带字符高亮）。
    const small = midLeft.length + midRight.length <= 8
    rows.push(...(small ? lineRows(midLeft, midRight, CONTEXT, isSingleLine) : pairRows(joinLines(midLeft), joinLines(midRight), CONTEXT)))
  }
  if (tail > 0) rows.push(gapRow(joinLines(left.slice(left.length - tail))))
  return rows
}

/**
 * 单行超过 ROW_BUDGET 时中间省略：保留首尾，omitted 如实计数，绝不冒充完整值。
 * ponytail: 只看首尾各 32 KB；要中段全文用 card-diff:value 分块读。
 */
function clampRow(row) {
  const text = String(row.text ?? '')
  if (text.length <= ROW_BUDGET) return row
  const half = Math.floor(ROW_BUDGET / 2)
  const markText = (row.parts || []).filter(part => part.mark).map(part => part.text).join('')
  return {
    ...row,
    text: text.slice(0, half) + text.slice(text.length - half),
    parts: [
      { text: text.slice(0, half), mark: false },
      { text: '', mark: true, omitted: Math.max(0, text.length - ROW_BUDGET), markPreview: markText.slice(0, 200) },
      { text: text.slice(text.length - half), mark: false },
    ],
  }
}

/**
 * 单字段展示视图。windowed 表示当前只给了窗口，expand 才返回全文（单行超 ROW_BUDGET 时首尾各半并标省略）。
 */
function* fullRows(rows) {
  for (const row of rows) {
    if (row.text.length <= ROW_BUDGET) { yield row; continue }
    const parts = row.parts ?? [{ text: row.text, mark: false }]
    let partIndex = 0, partOffset = 0
    for (let start = 0; start < row.text.length;) {
      let end = Math.min(start + ROW_BUDGET, row.text.length)
      const last = row.text.charCodeAt(end - 1)
      if (end < row.text.length && last >= 0xd800 && last <= 0xdbff) end--
      const chunk = []
      for (let room = end - start; room > 0;) {
        const part = parts[partIndex]
        const text = part.text.slice(partOffset, partOffset + room)
        if (text) chunk.push({ text, mark: part.mark })
        room -= text.length
        partOffset += text.length
        if (partOffset === part.text.length) { partOffset = 0; partIndex++ }
      }
      yield { kind: row.kind, text: row.text.slice(start, end), parts: chunk, ...(start ? { continued: true } : {}) }
      start = end
    }
  }
}

export function textDiffOf(fromText, toText, { expand = false, offset = 0, full = false } = {}) {
  const from = String(fromText ?? '')
  const to = String(toText ?? '')
  const windowed = !expand && (from.length > WINDOW_CHARS || to.length > WINDOW_CHARS)
  const rows = windowed ? windowRows(from, to) : lineRows(splitLines(from), splitLines(to), Number.POSITIVE_INFINITY)
  const start = Math.max(0, Math.floor(Number(offset) || 0))
  const page = []
  let size = 0, index = 0, next = null
  for (const row of full && expand ? fullRows(rows) : rows) {
    if (index++ < start) continue
    const item = full && expand ? row : clampRow(row)
    const room = Buffer.byteLength(JSON.stringify(item)) + 1
    if (page.length && size + room > RETURN_BUDGET) { next = index - 1; break }
    page.push(item)
    size += room
  }
  return { rows: page, windowed, next, totalFrom: from.length, totalTo: to.length }
}

// --- 三层长文模糊配对加速：1-gram/2-gram 严格下界预筛 + 带状阈值字符 DP + 内容锚定词块带状精算 ---

const FAST_CHAR_DP_LIMIT = 1800

export function buildTextProfile(str) {
  const len = str.length
  const charHist = new Uint32Array(256)
  const bigramHist = new Uint32Array(512)
  for (let i = 0; i < len; i += 1) {
    const c = str.charCodeAt(i)
    charHist[(c ^ (c >>> 8)) & 255] += 1
  }
  for (let i = 0; i + 1 < len; i += 1) {
    const c0 = str.charCodeAt(i)
    const c1 = str.charCodeAt(i + 1)
    const h = (Math.imul(c0, 31) + c1) >>> 0
    bigramHist[(h ^ (h >>> 9)) & 511] += 1
  }
  return { len, charHist, bigramHist }
}

function exceedsHistogramBound(profA, profB, maxLen, maxEdits) {
  let inter1 = 0
  const ca = profA.charHist
  const cb = profB.charHist
  for (let i = 0; i < 256; i += 1) {
    const u = ca[i]
    const v = cb[i]
    inter1 += u < v ? u : v
  }
  if (maxLen - inter1 > maxEdits) return true

  if (profA.len >= 2 && profB.len >= 2) {
    let inter2 = 0
    const ba = profA.bigramHist
    const bb = profB.bigramHist
    for (let i = 0; i < 512; i += 1) {
      const u = ba[i]
      const v = bb[i]
      inter2 += u < v ? u : v
    }
    const maxBigram = Math.max(profA.len - 1, profB.len - 1)
    if (maxBigram - inter2 > maxEdits * 2) return true
  }
  return false
}

function bandedCharEditDistance(s, sStart, sLen, l, lStart, lLen, fullLength, maxEdits, budget) {
  const delta = lLen - sLen
  if (delta > maxEdits) return Infinity
  const pad = Math.floor((maxEdits - delta) / 2)
  const inf = maxEdits + 1
  let prev = new Uint32Array(lLen + 1)
  let curr = new Uint32Array(lLen + 1)
  const initMax = Math.min(lLen, delta + pad)
  for (let j = 0; j <= initMax; j += 1) prev[j] = j
  if (initMax + 1 <= lLen) prev[initMax + 1] = inf

  for (let i = 1; i <= sLen; i += 1) {
    const jMin = Math.max(1, i - pad)
    const jMax = Math.min(lLen, i + delta + pad)
    budget.left -= (jMax - jMin + 2)
    if (budget.left < 0) return Infinity

    if (jMin === 1) curr[0] = i <= pad ? i : inf
    else curr[jMin - 1] = inf
    if (jMax > (i - 1) + delta + pad) prev[jMax] = inf

    const sc = s.charCodeAt(sStart + i - 1)
    let rowMin = jMin === 1 && curr[0] < inf ? curr[0] : inf
    for (let j = jMin; j <= jMax; j += 1) {
      const sub = prev[j - 1] + (sc === l.charCodeAt(lStart + j - 1) ? 0 : 1)
      const del = prev[j] + 1
      const ins = curr[j - 1] + 1
      const val = sub < del ? (sub < ins ? sub : ins) : (del < ins ? del : ins)
      curr[j] = val
      if (val < rowMin) rowMin = val
    }
    const tmp = prev
    prev = curr
    curr = tmp
    if (rowMin > maxEdits) return Infinity
  }
  return prev[lLen] <= maxEdits ? prev[lLen] / fullLength : Infinity
}

const isPrimaryBreakCode = c => (c === 10 || c === 13 || c === 12290 || c === 65281 || c === 65311 || c === 65307 || c === 59 || c === 125)
const isSecondaryBreakCode = c => (c === 65292 || c === 12289 || c === 58 || c === 65306 || c === 44 || c === 41 || c === 12301 || c === 12305)

function splitChunks(str, start, len, fullLength) {
  const end = start + len
  const scaleMask = fullLength >= 24_000 ? 63 : fullLength >= 10_000 ? 31 : 15
  const minPrimary = fullLength >= 10_000 ? 12 : 6
  const minSecondary = fullLength >= 10_000 ? 24 : 12
  const maxHard = fullLength >= 24_000 ? 128 : 64
  const chunks = []
  let chunkStart = start
  let hash = 2166136261
  let prevCode = 0
  for (let i = start; i < end; i += 1) {
    const c = str.charCodeAt(i)
    hash = Math.imul(hash ^ c, 16777619) >>> 0
    const curLen = i - chunkStart + 1
    const cdcHit = curLen >= minSecondary && (((Math.imul(prevCode, 31) + c) >>> 0) & scaleMask) === 7
    if (
      i === end - 1
      || curLen >= maxHard
      || (curLen >= minPrimary && isPrimaryBreakCode(c))
      || (curLen >= minSecondary && isSecondaryBreakCode(c))
      || cdcHit
    ) {
      chunks.push({ start: chunkStart, len: curLen, hash })
      chunkStart = i + 1
      hash = 2166136261
    }
    prevCode = c
  }
  return chunks
}

function chunkSubstCost(a, ca, b, cb) {
  if (ca.len === cb.len && ca.hash === cb.hash) {
    let same = true
    for (let k = 0; k < ca.len; k += 1) {
      if (a.charCodeAt(ca.start + k) !== b.charCodeAt(cb.start + k)) { same = false; break }
    }
    if (same) return 0
  }
  const minL = Math.min(ca.len, cb.len)
  let p = 0
  while (p < minL && a.charCodeAt(ca.start + p) === b.charCodeAt(cb.start + p)) p += 1
  let q = 0
  while (p + q < minL && a.charCodeAt(ca.start + ca.len - 1 - q) === b.charCodeAt(cb.start + cb.len - 1 - q)) q += 1
  return Math.max(ca.len, cb.len) - p - q
}

function chunkedEditDistance(a, aStart, aLen, b, bStart, bLen, fullLength, maxRatio, budget) {
  const finite = Number.isFinite(maxRatio)
  const maxEdits = finite ? Math.floor(fullLength * maxRatio) : Infinity
  const lenDelta = Math.abs(bLen - aLen)
  if (finite && lenDelta > maxEdits) return Infinity

  const chunksA = splitChunks(a, aStart, aLen, fullLength)
  const chunksB = splitChunks(b, bStart, bLen, fullLength)
  const cN = chunksA.length
  const cM = chunksB.length

  if (!finite) {
    const dp = new Uint32Array(cM + 1)
    for (let j = 1; j <= cM; j += 1) dp[j] = dp[j - 1] + chunksB[j - 1].len
    for (let i = 1; i <= cN; i += 1) {
      budget.left -= (cM + 1)
      if (budget.left < 0) return null
      const ca = chunksA[i - 1]
      const lenA = ca.len
      let diag = dp[0]
      dp[0] += lenA
      for (let j = 1; j <= cM; j += 1) {
        const cb = chunksB[j - 1]
        const up = dp[j]
        const sub = diag + chunkSubstCost(a, ca, b, cb)
        const del = up + lenA
        const ins = dp[j - 1] + cb.len
        dp[j] = sub < del ? (sub < ins ? sub : ins) : (del < ins ? del : ins)
        diag = up
      }
    }
    return dp[cM] / fullLength
  }

  const prefB = new Uint32Array(cM + 1)
  for (let j = 1; j <= cM; j += 1) prefB[j] = prefB[j - 1] + chunksB[j - 1].len

  const inf = maxEdits + 1
  const pad = Math.floor((maxEdits - lenDelta) / 2)
  const shift = bLen - aLen
  let prev = new Uint32Array(cM + 1)
  let curr = new Uint32Array(cM + 1)
  prev.fill(inf)
  prev[0] = 0
  const initHigh = Math.max(0, shift) + pad
  let prevJMax = 0
  for (let j = 1; j <= cM; j += 1) {
    prev[j] = prefB[j]
    prevJMax = j
    if (prefB[j] > initHigh) break
  }

  let pa = 0
  let lowPtr = 1
  let highPtr = prevJMax
  for (let i = 1; i <= cN; i += 1) {
    const ca = chunksA[i - 1]
    const lenA = ca.len
    pa += lenA
    const lowChar = Math.max(0, Math.min(pa, pa + shift) - pad)
    const highChar = Math.min(bLen, Math.max(pa, pa + shift) + pad)
    while (lowPtr < cM && prefB[lowPtr] < lowChar) lowPtr += 1
    while (highPtr < cM && prefB[highPtr] < highChar) highPtr += 1
    const jMin = Math.max(1, lowPtr - 1)
    const jMax = Math.min(cM, highPtr + 1)

    budget.left -= (jMax - jMin + 2)
    if (budget.left < 0) return Infinity

    if (jMin === 1) curr[0] = pa <= maxEdits ? pa : inf
    else curr[jMin - 1] = inf
    for (let k = prevJMax + 1; k <= jMax; k += 1) prev[k] = inf

    let rowMin = jMin === 1 && curr[0] < inf ? curr[0] : inf
    for (let j = jMin; j <= jMax; j += 1) {
      const cb = chunksB[j - 1]
      const sub = prev[j - 1] + chunkSubstCost(a, ca, b, cb)
      const del = prev[j] + lenA
      const ins = curr[j - 1] + cb.len
      const val = sub < del ? (sub < ins ? sub : ins) : (del < ins ? del : ins)
      curr[j] = val
      if (val < rowMin) rowMin = val
    }
    prevJMax = jMax
    const tmp = prev
    prev = curr
    curr = tmp
    if (rowMin > maxEdits) return Infinity
  }
  return prev[cM] <= maxEdits ? prev[cM] / fullLength : Infinity
}

export function normalizedEditDistance(a, b, budget, maxRatio = Infinity, profA = null, profB = null) {
  const length = Math.max(a.length, b.length)
  if (!length) return 0
  const finite = Number.isFinite(maxRatio)
  const maxEdits = finite ? Math.floor(length * maxRatio) : Infinity
  if (finite) {
    if (!a.trim() || !b.trim() || Math.abs(a.length - b.length) > maxEdits) return Infinity
    if (length >= 64) {
      budget.left -= 64
      if (budget.left < 0) return Infinity
      const pa = profA || buildTextProfile(a)
      const pb = profB || buildTextProfile(b)
      if (exceedsHistogramBound(pa, pb, length, maxEdits)) return Infinity
    }
  } else {
    if (a === b || (!a.trim() && !b.trim())) return 0
    if (!a.trim() || !b.trim()) return 1
  }
  let start = 0
  let tail = 0
  const minLen = Math.min(a.length, b.length)
  while (start < minLen && a.charCodeAt(start) === b.charCodeAt(start)) start += 1
  while (start + tail < minLen && a.charCodeAt(a.length - 1 - tail) === b.charCodeAt(b.length - 1 - tail)) tail += 1
  const n = a.length - start - tail
  const m = b.length - start - tail
  budget.left -= start + tail
  if (budget.left < 0) return finite ? Infinity : null
  if (!n || !m) return (n + m) / length

  if (n > FAST_CHAR_DP_LIMIT || m > FAST_CHAR_DP_LIMIT) {
    return chunkedEditDistance(a, start, n, b, start, m, length, maxRatio, budget)
  }
  if (finite) {
    return n <= m
      ? bandedCharEditDistance(a, start, n, b, start, m, length, maxEdits, budget)
      : bandedCharEditDistance(b, start, m, a, start, n, length, maxEdits, budget)
  }

  budget.left -= (n + 1) * (m + 1)
  if (budget.left < 0) return null
  const row = Uint32Array.from({ length: m + 1 }, (_, i) => i)
  for (let i = 1; i <= n; i += 1) {
    let diagonal = row[0]
    row[0] = i
    const ac = a.charCodeAt(start + i - 1)
    for (let j = 1; j <= m; j += 1) {
      const up = row[j]
      row[j] = Math.min(row[j - 1] + 1, up + 1, diagonal + (ac === b.charCodeAt(start + j - 1) ? 0 : 1))
      diagonal = up
    }
  }
  return row[m] / length
}

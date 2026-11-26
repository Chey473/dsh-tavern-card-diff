// 两卡工作版对比：世界书、正则、脚本三类条目的快速/智能配对与单条目聚合。
import { BOOK_KEYS, diffBodies, walkDiff } from './diff.mjs'
import { pointerOf, tokensOf } from './pointer.mjs'

const isBranch = value => value !== null && typeof value === 'object'
const has = (node, key) => Object.prototype.hasOwnProperty.call(node, key)
const MISSING = Object.freeze({ present: false })
const valueOf = value => ({ present: true, value })

const PAIRED_GROUPS = Object.freeze(['worldbook', 'regex', 'scripts'])
const PAIRED_GROUP_SET = new Set(PAIRED_GROUPS)
const isValidKey = value => typeof value === 'string' && value.length > 0 && value.length <= 1024
export const MAX_OVERRIDES_BYTES = 200 * 1024

export function normalizeOverrides(overrides) {
  if (overrides === undefined || overrides === null) return []
  if (!Array.isArray(overrides)) throw new Error('手动改绑列表格式无效')
  if (overrides.length > 2000) throw new Error('手动改绑操作数量过多')
  const normalized = overrides.map(ov => {
    if (!ov || typeof ov !== 'object' || Array.isArray(ov)) throw new Error('手动改绑条目格式无效')
    if (!PAIRED_GROUP_SET.has(ov.group)) throw new Error('手动改绑分类无效')
    if (ov.action !== 'pair' && ov.action !== 'split') throw new Error('手动改绑操作无效')
    if (ov.action === 'pair') {
      if (!isValidKey(ov.leftKey) || !isValidKey(ov.rightKey)) throw new Error('手动改绑缺少有效的条目标识')
      return { group: ov.group, action: 'pair', leftKey: ov.leftKey, rightKey: ov.rightKey }
    }
    const leftKey = ov.leftKey === undefined || ov.leftKey === null ? '' : ov.leftKey
    const rightKey = ov.rightKey === undefined || ov.rightKey === null ? '' : ov.rightKey
    if ((leftKey !== '' && !isValidKey(leftKey)) || (rightKey !== '' && !isValidKey(rightKey)) || (!leftKey && !rightKey)) {
      throw new Error('手动拆开缺少有效的条目标识')
    }
    return {
      group: ov.group,
      action: 'split',
      ...(leftKey ? { leftKey } : {}),
      ...(rightKey ? { rightKey } : {}),
    }
  })
  if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') > MAX_OVERRIDES_BYTES) {
    throw new Error('手动改绑操作数据过大（超过 200 KB 限额），请先重置手动改绑后再试')
  }
  return normalized
}

function firstText(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

function validIdOf(raw) {
  if (Number.isSafeInteger(raw)) return String(raw)
  if (typeof raw === 'string' && raw.trim()) return raw.trim()
  return ''
}

const isPureNumericId = id => id !== '' && /^\d+$/.test(id)

function annotateIds(entries) {
  const counts = new Map()
  for (const entry of entries) {
    if (!entry.rawId) continue
    counts.set(entry.rawId, (counts.get(entry.rawId) || 0) + 1)
  }
  return entries.map(entry => {
    const uniqueId = entry.rawId && counts.get(entry.rawId) === 1 ? entry.rawId : ''
    return {
      ...entry,
      uniqueId,
      isNonNumericUniqueId: uniqueId !== '' && !isPureNumericId(uniqueId),
    }
  })
}

function worldbookCoreOf(entry) {
  return typeof entry?.content === 'string' ? entry.content : ''
}

function regexCoreOf(entry) {
  const find = typeof entry?.findRegex === 'string' ? entry.findRegex : (typeof entry?.find === 'string' ? entry.find : '')
  const replace = typeof entry?.replaceString === 'string' ? entry.replaceString : ''
  if (!find.trim() && !replace.trim()) return ''
  return find + '\n\u0000' + replace
}

function scriptCoreOf(entry) {
  if (typeof entry?.content === 'string') return entry.content
  if (typeof entry?.code === 'string') return entry.code
  return ''
}

function makeEntryRecord({ key, path, index, value, title, fallbackLabel = '', rawId, coreText }) {
  return { key, path, index, value, title, fallbackLabel, rawId, coreText }
}

function firstKeyHintOf(entry) {
  const keys = Array.isArray(entry?.keys) ? entry.keys : (Array.isArray(entry?.key) ? entry.key : [])
  for (const item of keys) {
    if (typeof item === 'string' && item.trim()) return '触发词: ' + item.trim().slice(0, 80)
    if (typeof item === 'number' && Number.isFinite(item)) return '触发词: ' + String(item)
  }
  return ''
}

function bookEntriesOf(book, base) {
  if (!isBranch(book?.entries)) return []
  const list = Object.entries(book.entries).map(([propKey, value], index) => {
    const path = pointerOf(pointerOf(base, 'entries'), propKey)
    const title = firstText(value?.comment, value?.name)
    return makeEntryRecord({
      key: path,
      path,
      index,
      value,
      title,
      fallbackLabel: title ? '' : firstKeyHintOf(value),
      rawId: validIdOf(value?.id ?? value?.uid),
      coreText: worldbookCoreOf(value),
    })
  })
  return annotateIds(list)
}

function extractRegexEntries(body, side, state) {
  const ext = body.extensions
  if (!isBranch(ext) || Array.isArray(ext) || !Array.isArray(ext.regex_scripts)) return []
  const list = ext.regex_scripts.map((item, index) => {
    const path = pointerOf('/extensions/regex_scripts', index)
    const title = firstText(item?.scriptName, item?.name)
    const rawPattern = firstText(item?.findRegex, item?.find)
    return makeEntryRecord({
      key: path,
      path,
      index,
      value: item,
      title,
      fallbackLabel: title || !rawPattern ? '' : '规则: ' + rawPattern.slice(0, 60),
      rawId: validIdOf(item?.id),
      coreText: regexCoreOf(item),
    })
  })
  delete ext.regex_scripts
  state.touchedExt[side] = true
  return annotateIds(list)
}

function extractScriptEntries(body, side, state) {
  const ext = body.extensions
  if (!isBranch(ext) || Array.isArray(ext)) return []
  if (isBranch(ext.tavern_helper) && !Array.isArray(ext.tavern_helper) && Array.isArray(ext.tavern_helper.scripts)) {
    const list = ext.tavern_helper.scripts.map((item, index) => {
      const path = pointerOf('/extensions/tavern_helper/scripts', index)
      return makeEntryRecord({
        key: path,
        path,
        index,
        value: item,
        title: firstText(item?.name),
        rawId: validIdOf(item?.id),
        coreText: scriptCoreOf(item),
      })
    })
    delete ext.tavern_helper.scripts
    state.touchedHelper[side] = true
    return annotateIds(list)
  }
  if (Array.isArray(ext.TavernHelper_scripts)) {
    const list = []
    const remaining = []
    ext.TavernHelper_scripts.forEach((item, index) => {
      if (item?.type !== 'script' || !isBranch(item?.value) || Array.isArray(item.value)) {
        remaining.push(item)
        return
      }
      const path = pointerOf('/extensions/TavernHelper_scripts', index)
      list.push(makeEntryRecord({
        key: path,
        path,
        index,
        value: item.value,
        title: firstText(item.value?.name),
        rawId: validIdOf(item.value?.id),
        coreText: scriptCoreOf(item.value),
      }))
    })
    if (remaining.length) {
      ext.TavernHelper_scripts = remaining
    } else {
      delete ext.TavernHelper_scripts
      state.touchedExt[side] = true
    }
    return annotateIds(list)
  }
  if (Array.isArray(ext.scripts)) {
    const list = ext.scripts.map((item, index) => {
      const path = pointerOf('/extensions/scripts', index)
      return makeEntryRecord({
        key: path,
        path,
        index,
        value: item,
        title: firstText(item?.name),
        rawId: validIdOf(item?.id),
        coreText: scriptCoreOf(item),
      })
    })
    delete ext.scripts
    state.touchedExt[side] = true
    return annotateIds(list)
  }
  return []
}

function cleanupEmptyContainers(left, right, state) {
  const bodies = { left, right }
  const bothHelperEmptied = state.touchedHelper.left && state.touchedHelper.right
    && isBranch(left.extensions?.tavern_helper) && Object.keys(left.extensions.tavern_helper).length === 0
    && isBranch(right.extensions?.tavern_helper) && Object.keys(right.extensions.tavern_helper).length === 0
  for (const [side, other] of [['left', 'right'], ['right', 'left']]) {
    const ext = bodies[side].extensions
    if (!isBranch(ext) || Array.isArray(ext)) continue
    if (state.touchedHelper[side] && isBranch(ext.tavern_helper) && Object.keys(ext.tavern_helper).length === 0) {
      if (!state.hadHelper[other] || bothHelperEmptied) {
        delete ext.tavern_helper
        state.touchedExt[side] = true
      }
    }
  }
  const bothExtEmptied = state.touchedExt.left && state.touchedExt.right
    && isBranch(left.extensions) && Object.keys(left.extensions).length === 0
    && isBranch(right.extensions) && Object.keys(right.extensions).length === 0
  for (const [side, other] of [['left', 'right'], ['right', 'left']]) {
    const ext = bodies[side].extensions
    if (state.touchedExt[side] && isBranch(ext) && Object.keys(ext).length === 0) {
      if (!state.hadExt[other] || bothExtEmptied) {
        delete bodies[side].extensions
      }
    }
  }
}

function byKey(rows, keyOf) {
  const groups = new Map()
  for (const row of rows) {
    const key = keyOf(row)
    if (!key) continue
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }
  return groups
}

const entryIdOrder = new Intl.Collator('en', { numeric: true })

const CHAR_DP_LIMIT = 1800
const profileCache = new WeakMap()

function buildTextProfile(str) {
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

function profileOfEntry(entry) {
  if (!entry || typeof entry !== 'object') return null
  let prof = profileCache.get(entry)
  if (!prof) {
    prof = buildTextProfile(entry.coreText || '')
    profileCache.set(entry, prof)
  }
  return prof
}

/**
 * 利用 1-gram 与 2-gram 哈希频次直方图计算严格数学编辑距离下界（100% 无假阴性）：
 * - ed(A, B) >= max(|A|, |B|) - sum min(charHistA, charHistB)
 * - ed(A, B) >= ceil((max(|A|-1, |B|-1) - sum min(bigramHistA, bigramHistB)) / 2)
 */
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

function isPrimaryBreakCode(c) {
  return c === 10 || c === 13 || c === 12290 || c === 65281 || c === 65311 || c === 65307 || c === 59 || c === 125
}

function isSecondaryBreakCode(c) {
  return c === 65292 || c === 12289 || c === 58 || c === 65306 || c === 44 || c === 41 || c === 12301 || c === 12305
}

/**
 * 内容锚定切块（自然句读断点 + 双字符 CDC 滚动锚点）：
 * 切点仅取决于局部字符与两侧共享的规模档位 scaleMask，彻底避免定长切块因前文增删产生的全局相位错位。
 */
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
      if (a.charCodeAt(ca.start + k) !== b.charCodeAt(cb.start + k)) {
        same = false
        break
      }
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

function normalizedEditDistance(a, b, budget, maxRatio = Infinity, profA = null, profB = null) {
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

  if (n > CHAR_DP_LIMIT || m > CHAR_DP_LIMIT) {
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

function uniquePairs(left, right, keyOf, accept) {
  const targets = byKey(right, keyOf)
  for (const [key, rows] of byKey(left, keyOf)) {
    const matches = targets.get(key)
    if (rows.length === 1 && matches?.length === 1) accept(rows[0], matches[0])
  }
}

function pairByContent(aList, bList, leftPool, rightPool, match, budget, stats, accept) {
  uniquePairs(
    aList,
    bList,
    row => (row.coreText.trim() ? row.coreText : ''),
    (a, b) => accept(a, b, match, 0, match === 'title-content' ? '同名且核心内容一致' : '核心内容一致'),
  )
  const remA = aList.filter(a => leftPool.has(a))
  const remB = bList.filter(b => rightPool.has(b))
  if (!remA.length || !remB.length) return
  if (remA.length * remB.length > 20_000) {
    stats.budgetSkipped = true
    stats.reasons.add('候选条目规模超过 20,000 对，已跳过模糊内容比对')
    return
  }
  if (budget.left < 0) {
    stats.budgetSkipped = true
    stats.reasons.add('超出内容比对计算预算，已跳过部分内容比对')
    return
  }
  const scoresA = new Map()
  const scoresB = new Map()
  const score = (scores, own, other, distance) => {
    const old = scores.get(own)
    if (!old || distance < old.best) scores.set(own, { other, best: distance, second: old?.best ?? Infinity })
    else old.second = Math.min(old.second, distance)
  }
  for (const a of remA) {
    const profA = profileOfEntry(a)
    for (const b of remB) {
      const distance = normalizedEditDistance(a.coreText, b.coreText, budget, 1 / 3, profA, profileOfEntry(b))
      if (budget.left < 0) {
        stats.budgetSkipped = true
        stats.reasons.add('超出内容比对计算预算，已跳过部分内容比对')
        return
      }
      if (!Number.isFinite(distance)) continue
      score(scoresA, a, b, distance)
      score(scoresB, b, a, distance)
    }
  }
  for (const [a, x] of scoresA) {
    const y = scoresB.get(x.other)
    if (y?.other === a && x.best <= 1 / 3 && Math.min(x.second, y.second) - x.best >= 0.05) {
      accept(a, x.other, match, x.best, match === 'title-content' ? '同名且内容近似' : '核心内容近似')
    }
  }
}

/** 智能模式配对：唯一非空名称 → 同名同正文（1:1 或按唯一有效 ID 排序） → 同名剩余内容近似 → 跨名剩余内容近似。 */
function pairSmart(leftEntries, rightEntries, budget) {
  const left = new Set(leftEntries)
  const right = new Set(rightEntries)
  const pairs = []
  const stats = { budgetSkipped: false, reasons: new Set() }
  const accept = (a, b, match, diffRatio, reason) => {
    left.delete(a)
    right.delete(b)
    pairs.push({ a, b, match, diffRatio, reason })
  }

  // ① 唯一非空名称配对
  uniquePairs(left, right, row => row.title, (a, b) => accept(a, b, 'title', null, '同名唯一条目'))

  // ② 同名同核心内容组：1:1 直接配对；多对多按各自卡内有效唯一 ID 排序配对，未配上的标歧义不猜
  const ambiguous = new Set()
  const bodyKey = row => JSON.stringify(row.coreText)
  const orderedByUniqueId = rows => rows.filter(row => row.uniqueId).sort((a, b) => (
    entryIdOrder.compare(a.uniqueId, b.uniqueId) || (a.uniqueId < b.uniqueId ? -1 : 1)
  ))

  const rightByTitle = byKey(right, row => row.title)
  for (const [title, leftGroup] of byKey(left, row => row.title)) {
    const rightGroup = rightByTitle.get(title)
    if (!rightGroup) continue
    const rightBodies = byKey(rightGroup, bodyKey)
    for (const [body, aRows] of byKey(leftGroup, bodyKey)) {
      const bRows = rightBodies.get(body)
      if (!bRows) continue
      if (aRows.length === 1 && bRows.length === 1) {
        accept(aRows[0], bRows[0], 'title', 0, '同名且核心内容一致')
        continue
      }
      const sortedA = orderedByUniqueId(aRows)
      const sortedB = orderedByUniqueId(bRows)
      for (let i = 0; i < Math.min(sortedA.length, sortedB.length); i += 1) {
        accept(sortedA[i], sortedB[i], 'title-id', 0, '同名同正文按唯一 ID 排序配对')
      }
      for (const row of [...aRows, ...bRows]) ambiguous.add(row)
    }
  }

  // ③ 同名剩余项按核心内容归一化差异量保守一对一配对
  const remRightByTitle = byKey([...right].filter(row => !ambiguous.has(row)), row => row.title)
  for (const [title, aGroup] of byKey([...left].filter(row => !ambiguous.has(row)), row => row.title)) {
    const bGroup = remRightByTitle.get(title)
    if (bGroup) pairByContent(aGroup, bGroup, left, right, 'title-content', budget, stats, accept)
  }

  // ④ 跨名称剩余项按核心内容归一化差异量保守一对一配对
  pairByContent(
    [...left].filter(row => !ambiguous.has(row)),
    [...right].filter(row => !ambiguous.has(row)),
    left,
    right,
    'content',
    budget,
    stats,
    accept,
  )

  const refBudget = { left: 4_000_000 }
  for (const pair of pairs) {
    if (pair.diffRatio !== null) continue
    const ratio = normalizedEditDistance(pair.a.coreText, pair.b.coreText, refBudget, Infinity)
    pair.diffRatio = ratio === null ? null : ratio
  }

  return { pairs, leftRest: [...left], rightRest: [...right], stats }
}

/** 快速模式配对：不比正文；同名组先配唯一相同 ID 再按出现顺序，跨名/空名仅配非纯数字唯一相同 ID。 */
function pairFast(leftEntries, rightEntries) {
  const left = new Set(leftEntries)
  const right = new Set(rightEntries)
  const pairs = []
  const stats = { budgetSkipped: false, reasons: new Set() }
  const accept = (a, b, match, diffRatio = null, reason = '') => {
    left.delete(a)
    right.delete(b)
    pairs.push({ a, b, match, diffRatio, reason })
  }

  const rightByTitle = byKey(rightEntries, row => row.title)
  for (const [title, leftGroup] of byKey(leftEntries, row => row.title)) {
    const rightGroup = rightByTitle.get(title)
    if (!rightGroup) continue
    const uniqueSingle = leftGroup.length === 1 && rightGroup.length === 1
    const rightById = new Map()
    for (const b of rightGroup) {
      if (b.uniqueId && right.has(b)) rightById.set(b.uniqueId, b)
    }
    for (const a of leftGroup) {
      if (!a.uniqueId || !left.has(a)) continue
      const b = rightById.get(a.uniqueId)
      if (b && right.has(b)) accept(a, b, 'title-id', null, '同名且条目 ID 一致')
    }
    const remA = leftGroup.filter(a => left.has(a))
    const remB = rightGroup.filter(b => right.has(b))
    for (let i = 0; i < Math.min(remA.length, remB.length); i += 1) {
      accept(remA[i], remB[i], uniqueSingle ? 'title' : 'title-order', null, uniqueSingle ? '同名唯一条目' : '同名按顺序配对')
    }
  }

  const rightByNonNumericId = new Map()
  for (const b of right) {
    if (b.isNonNumericUniqueId) rightByNonNumericId.set(b.uniqueId, b)
  }
  for (const a of [...left]) {
    if (!a.isNonNumericUniqueId) continue
    const b = rightByNonNumericId.get(a.uniqueId)
    if (b && right.has(b)) accept(a, b, 'id', null, '跨名非纯数字唯一 ID 一致')
  }

  return { pairs, leftRest: [...left], rightRest: [...right], stats }
}

function candidateMatchBasis(anchor, cand) {
  const titleSame = Boolean(anchor.title && cand.title && anchor.title === cand.title)
  const idSame = Boolean(anchor.rawId && cand.rawId && anchor.rawId === cand.rawId)
  if (titleSame && idSame) return 'title-id'
  if (titleSame) return 'title'
  if (idSame) return isPureNumericId(anchor.rawId) ? 'id-num' : 'id'
  return null
}

function attachCandidateHints(rows, leftEntries, rightEntries, pairs, { mode, fillRemaining, budgetSkipped, hintBudget }) {
  if ((mode !== 'smart' && !fillRemaining) || !rows.length) return
  const leftByKey = new Map(leftEntries.map(e => [e.key, e]))
  const rightByKey = new Map(rightEntries.map(e => [e.key, e]))
  const knownRatio = new Map()
  for (const pair of pairs) {
    if (pair.a && pair.b && Number.isFinite(pair.diffRatio)) {
      knownRatio.set(pair.a.key + '\u0000' + pair.b.key, Math.round(pair.diffRatio * 10000) / 10000)
    }
  }
  const allowDiff = !budgetSkipped && hintBudget.left > 0
  let totalHintOps = 0
  const MAX_HINT_PAIRS = 4000
  for (const row of rows) {
    const isAdded = row.kind === 'added'
    const anchor = isAdded ? rightByKey.get(row.entry?.rightKey) : leftByKey.get(row.entry?.leftKey)
    const opposite = isAdded ? leftEntries : rightEntries
    if (!anchor || !opposite.length) continue
    const hints = {}
    const computeDiff = allowDiff && rows.length * opposite.length <= 20_000 && totalHintOps < MAX_HINT_PAIRS
    let count = 0
    for (const cand of opposite) {
      const basis = candidateMatchBasis(anchor, cand)
      let ratio = null
      if (computeDiff && count < 200) {
        const pairKey = isAdded ? cand.key + '\u0000' + anchor.key : anchor.key + '\u0000' + cand.key
        if (knownRatio.has(pairKey)) {
          ratio = knownRatio.get(pairKey)
        } else if (hintBudget.left > 0) {
          const raw = normalizedEditDistance(anchor.coreText, cand.coreText, hintBudget, Infinity)
          if (raw !== null) {
            ratio = Math.round(raw * 10000) / 10000
            knownRatio.set(pairKey, ratio)
          }
          totalHintOps += 1
        }
      }
      if (basis || Number.isFinite(ratio)) {
        if (count >= 200) {
          row.entry.candidateHintsTruncated = true
          break
        }
        hints[cand.key] = {
          ...(basis ? { match: basis } : {}),
          ...(Number.isFinite(ratio) ? { diffRatio: ratio } : {}),
        }
        count += 1
      }
    }
    if (count > 0) row.entry.candidateHints = hints
  }
}

function buildEntryRows(group, pairs) {
  const rows = []
  let pairedCount = 0
  let addedCount = 0
  let removedCount = 0
  let freeUnpairedCount = 0
  for (const pair of pairs) {
    const { a, b, match, diffRatio, reason, manual, splitLocked } = pair
    if (!a || !b) {
      if (a) removedCount += 1
      else addedCount += 1
      if (!splitLocked) freeUnpairedCount += 1
      rows.push({
        aggregated: true,
        group,
        kind: a ? 'removed' : 'added',
        path: (b ?? a).path,
        from: a ? valueOf(a.value) : MISSING,
        to: b ? valueOf(b.value) : MISSING,
        entry: {
          leftKey: a?.key ?? null,
          rightKey: b?.key ?? null,
          titleFrom: a?.title ?? '',
          titleTo: b?.title ?? '',
          hintFrom: String(a?.fallbackLabel || '').slice(0, 120),
          hintTo: String(b?.fallbackLabel || '').slice(0, 120),
          idFrom: a?.rawId ?? '',
          idTo: b?.rawId ?? '',
          indexFrom: a?.index ?? null,
          indexTo: b?.index ?? null,
          match: null,
          manual: false,
          splitLocked: Boolean(splitLocked),
          diffRatio: null,
          reason: reason || (a ? '仅左侧存在' : '仅右侧存在'),
        },
        fields: [],
      })
      continue
    }
    pairedCount += 1
    const entryBase = b.path
    const subRows = []
    walkDiff(entryBase, a.value, b.value, subRows)
    if (!subRows.length && !manual) continue
    rows.push({
      aggregated: true,
      group,
      kind: subRows.length ? 'changed' : 'unchanged',
      path: entryBase,
      from: valueOf(a.value),
      to: valueOf(b.value),
      entry: {
        leftKey: a.key,
        rightKey: b.key,
        titleFrom: a.title,
        titleTo: b.title,
        hintFrom: String(a.fallbackLabel || '').slice(0, 120),
        hintTo: String(b.fallbackLabel || '').slice(0, 120),
        idFrom: a.rawId,
        idTo: b.rawId,
        indexFrom: a.index,
        indexTo: b.index,
        match,
        manual: Boolean(manual),
        diffRatio: subRows.length ? (diffRatio ?? null) : (diffRatio ?? 0),
        reason: subRows.length ? reason : '已手动配对 · 无差异',
      },
      fields: subRows.map(sub => ({
        ...sub,
        relPath: sub.path.slice(entryBase.length) || '/',
      })),
    })
  }
  return {
    rows,
    stats: {
      paired: pairedCount,
      added: addedCount,
      removed: removedCount,
      freeUnpaired: freeUnpairedCount,
      budgetSkipped: false,
    },
  }
}

function reconcileGroupPairs(leftEntries, rightEntries, basePairs, groupOverrides, { mode, fillRemaining, budget, stats }) {
  const leftByKey = new Map(leftEntries.map(entry => [entry.key, entry]))
  const rightByKey = new Map(rightEntries.map(entry => [entry.key, entry]))
  const pairByLeft = new Map()
  const pairByRight = new Map()
  const splitLeft = new Set()
  const splitRight = new Set()

  const attachPair = pair => {
    pairByLeft.set(pair.a.key, pair)
    pairByRight.set(pair.b.key, pair)
  }
  const breakLeft = leftKey => {
    const existing = pairByLeft.get(leftKey)
    if (!existing) return null
    pairByLeft.delete(existing.a.key)
    pairByRight.delete(existing.b.key)
    return existing
  }
  const breakRight = rightKey => {
    const existing = pairByRight.get(rightKey)
    if (!existing) return null
    pairByLeft.delete(existing.a.key)
    pairByRight.delete(existing.b.key)
    return existing
  }

  for (const pair of basePairs) {
    if (pair.a && pair.b) attachPair({ ...pair, manual: false })
  }

  for (const ov of groupOverrides) {
    if (ov.action === 'pair') {
      breakLeft(ov.leftKey)
      breakRight(ov.rightKey)
      splitLeft.delete(ov.leftKey)
      splitRight.delete(ov.rightKey)
      const a = leftByKey.get(ov.leftKey)
      const b = rightByKey.get(ov.rightKey)
      let diffRatio = null
      if (mode === 'smart' || fillRemaining) {
        const ref = normalizedEditDistance(a.coreText, b.coreText, { left: 4_000_000 }, Infinity)
        diffRatio = ref === null ? null : ref
      }
      attachPair({ a, b, match: 'manual', diffRatio, reason: '手动配对', manual: true })
      continue
    }
    if (ov.leftKey) {
      const removed = breakLeft(ov.leftKey)
      splitLeft.add(ov.leftKey)
      if (removed?.b) splitRight.add(removed.b.key)
    }
    if (ov.rightKey) {
      const removed = breakRight(ov.rightKey)
      splitRight.add(ov.rightKey)
      if (removed?.a) splitLeft.add(removed.a.key)
    }
  }

  if (mode === 'fast' && fillRemaining) {
    const freeLeft = leftEntries.filter(entry => !pairByLeft.has(entry.key) && !splitLeft.has(entry.key))
    const freeRight = rightEntries.filter(entry => !pairByRight.has(entry.key) && !splitRight.has(entry.key))
    if (freeLeft.length && freeRight.length) {
      const filled = pairSmart(freeLeft, freeRight, budget)
      for (const pair of filled.pairs) {
        attachPair({ ...pair, manual: false })
      }
      if (filled.stats.budgetSkipped) {
        stats.budgetSkipped = true
        for (const reason of filled.stats.reasons) stats.reasons.add(reason)
      }
    }
  }

  const pairs = []
  // 排序优先级：① 用户手动配对项置顶（防止刚手动配好就跳到列表末尾或次页）；② 未配对项目次之（首屏直接可见）；③ 自动配对项居后。
  for (const a of leftEntries) {
    const paired = pairByLeft.get(a.key)
    if (paired && paired.manual) pairs.push(paired)
  }
  for (const a of leftEntries) {
    if (!pairByLeft.has(a.key)) {
      pairs.push({
        a,
        b: null,
        match: null,
        diffRatio: null,
        reason: splitLeft.has(a.key) ? '已手动拆开' : '仅左侧存在',
        splitLocked: splitLeft.has(a.key),
      })
    }
  }
  for (const b of rightEntries) {
    if (!pairByRight.has(b.key)) {
      pairs.push({
        a: null,
        b,
        match: null,
        diffRatio: null,
        reason: splitRight.has(b.key) ? '已手动拆开' : '仅右侧存在',
        splitLocked: splitRight.has(b.key),
      })
    }
  }
  for (const a of leftEntries) {
    const paired = pairByLeft.get(a.key)
    if (paired && !paired.manual) pairs.push(paired)
  }
  return pairs
}

export function resolveFieldPointer(row, fieldPath) {
  if (!row.aggregated) return null
  if (Array.isArray(row.fields) && row.fields.length) {
    const found = row.fields.find(f => f.path === fieldPath || f.relPath === fieldPath)
    if (found) return { from: found.from, to: found.to, path: found.path }
    return null
  }
  if (row.kind !== 'added' && row.kind !== 'removed') return null
  const rel = fieldPath.startsWith(row.path) ? fieldPath.slice(row.path.length) : fieldPath
  const side = row.kind === 'removed' ? row.from : row.to
  if (!side?.present) return null
  let cur = side.value
  for (const token of tokensOf(rel || '/')) {
    if (!isBranch(cur) || !has(cur, token)) return null
    cur = cur[token]
  }
  const resolved = valueOf(cur)
  return {
    from: row.kind === 'removed' ? resolved : MISSING,
    to: row.kind === 'added' ? resolved : MISSING,
    path: rel.startsWith('/') ? row.path + rel : pointerOf(row.path, rel),
  }
}

export function compareWorkingCards(from, to, options = {}) {
  const mode = options.mode === 'smart' ? 'smart' : 'fast'
  const fillRemaining = Boolean(options.fillRemaining)
  const overrides = normalizeOverrides(options.overrides)
  const left = { ...from }
  const right = { ...to }
  if (isBranch(left.extensions) && !Array.isArray(left.extensions)) {
    left.extensions = { ...left.extensions }
    if (isBranch(left.extensions.tavern_helper) && !Array.isArray(left.extensions.tavern_helper)) {
      left.extensions.tavern_helper = { ...left.extensions.tavern_helper }
    }
  }
  if (isBranch(right.extensions) && !Array.isArray(right.extensions)) {
    right.extensions = { ...right.extensions }
    if (isBranch(right.extensions.tavern_helper) && !Array.isArray(right.extensions.tavern_helper)) {
      right.extensions.tavern_helper = { ...right.extensions.tavern_helper }
    }
  }

  const books = []
  const validBook = (body, key) => isBranch(body[key]) && !Array.isArray(body[key]) && isBranch(body[key].entries)
  function takeBook(keyFrom, keyTo) {
    books.push([keyFrom, keyTo, left[keyFrom ?? keyTo], right[keyTo ?? keyFrom]])
    if (keyFrom) delete left[keyFrom]
    if (keyTo) delete right[keyTo]
  }
  for (const key of BOOK_KEYS) if (validBook(left, key) && validBook(right, key)) takeBook(key, key)
  const leftKeys = BOOK_KEYS.filter(key => validBook(left, key))
  const rightKeys = BOOK_KEYS.filter(key => validBook(right, key))
  if (leftKeys.length === 1 && rightKeys.length === 1) takeBook(leftKeys.pop(), rightKeys.pop())
  for (const key of leftKeys) if (!has(right, key)) takeBook(key, null)
  for (const key of rightKeys) if (!has(left, key)) takeBook(null, key)

  const extState = {
    hadExt: { left: isBranch(left.extensions), right: isBranch(right.extensions) },
    hadHelper: { left: isBranch(left.extensions?.tavern_helper), right: isBranch(right.extensions?.tavern_helper) },
    touchedExt: { left: false, right: false },
    touchedHelper: { left: false, right: false },
  }
  const regexLeft = extractRegexEntries(left, 'left', extState)
  const regexRight = extractRegexEntries(right, 'right', extState)
  const scriptsLeft = extractScriptEntries(left, 'left', extState)
  const scriptsRight = extractScriptEntries(right, 'right', extState)
  cleanupEmptyContainers(left, right, extState)

  const bookRecords = books.map(([keyFrom, keyTo, aBook, bBook]) => {
    const baseLeft = pointerOf('', keyFrom ?? keyTo)
    const baseRight = pointerOf('', keyTo ?? keyFrom)
    return {
      keyFrom,
      keyTo,
      aBook,
      bBook,
      baseLeft,
      baseRight,
      leftEntries: bookEntriesOf(aBook, baseLeft),
      rightEntries: bookEntriesOf(bBook, baseRight),
    }
  })

  const poolByGroup = {
    worldbook: {
      left: bookRecords.flatMap(b => b.leftEntries),
      right: bookRecords.flatMap(b => b.rightEntries),
    },
    regex: { left: regexLeft, right: regexRight },
    scripts: { left: scriptsLeft, right: scriptsRight },
  }
  const keyMaps = {
    worldbook: {
      left: new Map(poolByGroup.worldbook.left.map(e => [e.key, e])),
      right: new Map(poolByGroup.worldbook.right.map(e => [e.key, e])),
    },
    regex: {
      left: new Map(regexLeft.map(e => [e.key, e])),
      right: new Map(regexRight.map(e => [e.key, e])),
    },
    scripts: {
      left: new Map(scriptsLeft.map(e => [e.key, e])),
      right: new Map(scriptsRight.map(e => [e.key, e])),
    },
  }
  const overridesByGroup = { worldbook: [], regex: [], scripts: [] }
  for (const ov of overrides) {
    const maps = keyMaps[ov.group]
    if (ov.leftKey && !maps.left.has(ov.leftKey)) throw new Error('手动改绑条目不存在或不属于同一分类')
    if (ov.rightKey && !maps.right.has(ov.rightKey)) throw new Error('手动改绑条目不存在或不属于同一分类')
    overridesByGroup[ov.group].push(ov)
  }

  const bodyChanges = diffBodies(left, right).changes.map(row => (
    row.path === '/extensions/tavern_helper' || row.path.startsWith('/extensions/tavern_helper/')
      ? { ...row, group: 'extensions' }
      : row
  ))

  const changes = [...bodyChanges]
  const groupStats = {
    worldbook: { paired: 0, added: 0, removed: 0, freeUnpaired: 0, budgetSkipped: false },
    regex: { paired: 0, added: 0, removed: 0, freeUnpaired: 0, budgetSkipped: false },
    scripts: { paired: 0, added: 0, removed: 0, freeUnpaired: 0, budgetSkipped: false },
  }
  const catalog = {
    worldbook: { left: [], right: [] },
    regex: { left: [], right: [] },
    scripts: { left: [], right: [] },
  }
  const pairedPairsByGroup = { worldbook: [], regex: [], scripts: [] }

  const GROUP_NAMES = { worldbook: '内置世界书', regex: '正则', scripts: '脚本' }
  const budgetReasons = new Set()
  let anyBudgetSkipped = false

  function finishGroup(group, leftEntries, rightEntries, basePairs, stats, groupBudget) {
    const groupHintBudget = { left: 2_000_000 }
    const pairs = reconcileGroupPairs(leftEntries, rightEntries, basePairs, overridesByGroup[group], {
      mode,
      fillRemaining,
      budget: groupBudget,
      stats,
    })
    pairedPairsByGroup[group] = pairs
    const built = buildEntryRows(group, pairs)
    attachCandidateHints(built.rows, leftEntries, rightEntries, pairs, {
      mode,
      fillRemaining,
      budgetSkipped: Boolean(stats.budgetSkipped),
      hintBudget: groupHintBudget,
    })
    groupStats[group].paired += built.stats.paired
    groupStats[group].added += built.stats.added
    groupStats[group].removed += built.stats.removed
    groupStats[group].freeUnpaired += built.stats.freeUnpaired
    if (stats.budgetSkipped) {
      groupStats[group].budgetSkipped = true
      anyBudgetSkipped = true
      const prefix = GROUP_NAMES[group] ? GROUP_NAMES[group] + '：' : ''
      for (const reason of stats.reasons) budgetReasons.add(prefix + reason)
    }
    return built.rows
  }

  function runPair(group, leftEntries, rightEntries) {
    const groupBudget = { left: 4_000_000 }
    const { pairs, stats } = mode === 'smart'
      ? pairSmart(leftEntries, rightEntries, groupBudget)
      : pairFast(leftEntries, rightEntries)
    return finishGroup(group, leftEntries, rightEntries, pairs, stats, groupBudget)
  }

  const wbBudget = { left: 4_000_000 }
  const wbBasePairs = []
  const wbStats = { budgetSkipped: false, reasons: new Set() }
  const wbMetaRows = []
  for (const { aBook, bBook, baseRight, leftEntries, rightEntries } of bookRecords) {
    const { entries: _aEntries, ...aMeta } = aBook ?? {}
    const { entries: _bEntries, ...bMeta } = bBook ?? {}
    const metaRows = []
    walkDiff(baseRight, aMeta, bMeta, metaRows)
    const base = mode === 'smart'
      ? pairSmart(leftEntries, rightEntries, wbBudget)
      : pairFast(leftEntries, rightEntries)
    wbBasePairs.push(...base.pairs)
    if (base.stats.budgetSkipped) {
      wbStats.budgetSkipped = true
      for (const reason of base.stats.reasons) wbStats.reasons.add(reason)
    }
    if (!metaRows.length && !leftEntries.length && !rightEntries.length && (!aBook || !bBook)) {
      metaRows.push({
        path: baseRight,
        kind: aBook ? 'removed' : 'added',
        group: 'worldbook',
        from: aBook ? valueOf(aBook) : MISSING,
        to: bBook ? valueOf(bBook) : MISSING,
      })
    }
    for (const row of metaRows) wbMetaRows.push({ ...row, group: 'worldbook' })
  }
  changes.push(...wbMetaRows, ...finishGroup('worldbook', poolByGroup.worldbook.left, poolByGroup.worldbook.right, wbBasePairs, wbStats, wbBudget))

  changes.push(...runPair('regex', regexLeft, regexRight))
  changes.push(...runPair('scripts', scriptsLeft, scriptsRight))

  for (const group of PAIRED_GROUPS) {
    const leftInfo = new Map()
    const rightInfo = new Map()
    for (const pair of pairedPairsByGroup[group]) {
      if (pair.a && pair.b) {
        const diffRatio = Number.isFinite(pair.diffRatio) ? Math.round(pair.diffRatio * 10000) / 10000 : null
        leftInfo.set(pair.a.key, {
          pairedKey: pair.b.key,
          match: pair.match ?? null,
          diffRatio,
          manual: Boolean(pair.manual),
        })
        rightInfo.set(pair.b.key, {
          pairedKey: pair.a.key,
          match: pair.match ?? null,
          diffRatio,
          manual: Boolean(pair.manual),
        })
      }
    }
    const toCatalogItem = (entry, infoMap) => {
      const info = infoMap.get(entry.key)
      return {
        key: entry.key,
        id: entry.rawId,
        title: String(entry.title || '').slice(0, 256),
        ...(entry.fallbackLabel ? { hint: String(entry.fallbackLabel).slice(0, 120) } : {}),
        index: entry.index,
        pairedKey: info?.pairedKey ?? null,
        match: info?.match ?? null,
        diffRatio: info?.diffRatio ?? null,
        manual: info?.manual ?? false,
      }
    }
    catalog[group] = {
      left: poolByGroup[group].left.map(entry => toCatalogItem(entry, leftInfo)),
      right: poolByGroup[group].right.map(entry => toCatalogItem(entry, rightInfo)),
    }
  }

  const pairedTotal = PAIRED_GROUPS.reduce((sum, id) => sum + groupStats[id].paired, 0)
  const unpairedTotal = PAIRED_GROUPS.reduce((sum, id) => sum + groupStats[id].added + groupStats[id].removed, 0)
  const freeUnpairedTotal = PAIRED_GROUPS.reduce((sum, id) => sum + groupStats[id].freeUnpaired, 0)
  const hasUnpaired = freeUnpairedTotal > 0
  return {
    changes,
    catalog,
    mode,
    fillRemaining,
    pairingMeta: {
      mode,
      fillRemaining,
      budgetSkipped: anyBudgetSkipped,
      budgetReasons: [...budgetReasons],
      hasUnpaired,
      pairedTotal,
      unpairedTotal,
      freeUnpairedTotal,
      groups: groupStats,
    },
  }
}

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

/** 行级 LCS：切块成 same / del / add；成对的 del+add 再做字符高亮。 */
function lineRows(left, right, context) {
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
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) { rows.push({ kind: 'same', text: left[i] }); i += 1; j += 1; continue }
    if (dp[i + 1][j] >= dp[i][j + 1]) { rows.push({ kind: 'del', text: left[i], parts: [{ text: left[i], mark: true }] }); i += 1 }
    else { rows.push({ kind: 'add', text: right[j], parts: [{ text: right[j], mark: true }] }); j += 1 }
  }
  for (; i < left.length; i += 1) rows.push({ kind: 'del', text: left[i], parts: [{ text: left[i], mark: true }] })
  for (; j < right.length; j += 1) rows.push({ kind: 'add', text: right[j], parts: [{ text: right[j], mark: true }] })
  for (let index = 0; index < rows.length - 1; index += 1) {
    if (rows[index].kind !== 'del' || rows[index + 1].kind !== 'add') continue
    const parts = partsOfPair(rows[index].text, rows[index + 1].text, context)
    rows[index] = { kind: 'del', text: visible(parts.from), parts: parts.from }
    rows[index + 1] = { kind: 'add', text: visible(parts.to), parts: parts.to }
  }
  return rows
}

/** 窗口模式：变化块之间未改动的行折成 gap，只留变化行与两侧 200 字上下文。 */
function windowRows(fromText, toText) {
  const left = splitLines(fromText)
  const right = splitLines(toText)
  const head = commonHead(left, right)
  const tail = commonTail(left, right, head)
  const midLeft = left.slice(head, left.length - tail)
  const midRight = right.slice(head, right.length - tail)
  const rows = []
  if (head > 0) rows.push(gapRow(joinLines(left.slice(0, head))))
  if (midLeft.length || midRight.length) {
    // 变化区很小就逐行给，否则整段一对变化行（值仍然完整，仍带字符高亮）。
    const small = midLeft.length + midRight.length <= 8
    rows.push(...(small ? lineRows(midLeft, midRight, CONTEXT) : pairRows(joinLines(midLeft), joinLines(midRight), CONTEXT)))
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
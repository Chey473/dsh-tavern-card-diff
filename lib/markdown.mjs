// 复制用的可读 Markdown：与面板所见一致（分组、可读条目变更卡片、旧新值），且**值一律完整**——
// 面板为省传输会折叠大值，复制不能沿用那份折叠视图，否则粘进对话的是一段「…省略 N 字」。
// 只产出文本，不发消息、不下载、不碰模型。
import { GROUP_LABELS, GROUP_ORDER } from './diff.mjs'
import { projectEntryCards } from './entry-cards.mjs'
import { textOfValue } from './text.mjs'

export const MARKDOWN_CHUNK = 64 * 1024

function valueBlock(value, present) {
  if (!present) return '（不存在）'
  if (value === null) return 'null'
  if (value === '') return '（空文本）'
  if (Array.isArray(value) && value.length === 0) return '（空数组）'
  const text = textOfValue(value)
  const longest = (text.match(/`+/g) || []).reduce((max, run) => Math.max(max, run.length), 0)
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return fence + 'text\n' + text + '\n' + fence
}

const symbolOf = op => (op === 'added' ? '+' : op === 'removed' ? '−' : op === 'moved' ? '→' : '±')
const kindText = kind => (kind === 'removed' ? '删除' : kind === 'added' ? '新增' : kind === 'moved' ? '顺序调整' : '修改')

function cardTitleOf(card) {
  const e = card.entry || {}
  if (card.group === 'greetings') {
    const posFrom = e.indexFrom !== null && e.indexFrom !== undefined ? '#' + (e.indexFrom + 1) : ''
    const posTo = e.indexTo !== null && e.indexTo !== undefined ? '#' + (e.indexTo + 1) : ''
    const pos = posFrom && posTo && posFrom !== posTo ? posFrom + ' → ' + posTo : (posTo || posFrom)
    const summary = e.titleTo || e.titleFrom || ''
    return '开场白 ' + pos + (summary ? ' · ' + summary : '')
  }
  const fromName = e.titleFrom || (e.hintFrom ? '（无名称 · ' + e.hintFrom + '）' : '')
  const toName = e.titleTo || (e.hintTo ? '（无名称 · ' + e.hintTo + '）' : '')
  const name = fromName && toName && fromName !== toName ? fromName + ' → ' + toName : (toName || fromName || '（无名称）')
  const id = e.idTo || e.idFrom
  return name + (id ? ' [ID:' + id + ']' : '')
}

function cardLines(card) {
  if (card.aggregated) {
    const title = cardTitleOf(card)
    const e = card.entry || {}
    const lines = ['### ' + title + ' · `' + card.path + '`  （' + kindText(card.kind) + '）', '']
    if (card.kind === 'moved') {
      lines.push('- 顺序变化：#' + ((e.indexFrom ?? 0) + 1) + ' → #' + ((e.indexTo ?? 0) + 1) + '（内容未变）', '')
      return lines
    }
    if (card.group === 'greetings') {
      const summary = e.titleTo || e.titleFrom || ''
      lines.push('- ' + symbolOf(card.kind) + ' 内容 ' + summary, '')
      if (card.kind === 'added') {
        lines.push('- 新增正文：', valueBlock(card.to?.value, Boolean(card.to?.present)), '')
      } else if (card.kind === 'removed') {
        lines.push('- 删除正文：', valueBlock(card.from?.value, Boolean(card.from?.present)), '')
      } else {
        if (e.moved) lines.push('- 位置移动：#' + ((e.indexFrom ?? 0) + 1) + ' → #' + ((e.indexTo ?? 0) + 1), '')
        lines.push('- 旧值：', valueBlock(card.from?.value, Boolean(card.from?.present)), '')
        lines.push('- 新值：', valueBlock(card.to?.value, Boolean(card.to?.present)), '')
      }
      return lines
    }
    if (e.moved && e.indexFrom !== null && e.indexTo !== null) {
      lines.push('- 位置移动：#' + (e.indexFrom + 1) + ' → #' + (e.indexTo + 1), '')
    }
    for (const f of card.fields || []) {
      const head = f.label ? f.label + '（`' + (f.relPath || f.path) + '`）' : '`' + (f.relPath || f.path) + '`'
      if (f.kind === 'added') {
        lines.push('- ' + head + '：', valueBlock(f.to?.value, Boolean(f.to?.present)), '')
      } else if (f.kind === 'removed') {
        lines.push('- ' + head + '（删除）：', valueBlock(f.from?.value, Boolean(f.from?.present)), '')
      } else {
        lines.push('- ' + head + ' 旧值：', valueBlock(f.from?.value, Boolean(f.from?.present)), '')
        lines.push('- ' + head + ' 新值：', valueBlock(f.to?.value, Boolean(f.to?.present)), '')
      }
    }
    return lines
  }
  if (card.listKind === 'array') {
    const lines = ['### `' + card.path + '`  （' + kindText(card.kind) + '）', '']
    const items = card.arrayItems || []
    const total = Number.isFinite(card.itemsTotal) ? card.itemsTotal : items.length
    lines.push('列表变更：' + total + ' 处', '')
    for (const it of items) {
      const moveNote = it.op === 'moved' && it.indexFrom !== null && it.indexTo !== null
        ? ' （#' + (it.indexFrom + 1) + ' → #' + (it.indexTo + 1) + '）'
        : ''
      if (Array.isArray(it.fields) && it.fields.length) {
        lines.push('- ' + symbolOf(it.op) + ' ' + (it.rawText ?? it.label) + moveNote)
        for (const f of it.fields) {
          const side = f.kind === 'removed' ? f.from : f.to
          lines.push('  - `' + (f.relPath || f.path) + '`：', valueBlock(side?.value, Boolean(side?.present)))
        }
      } else {
        const fullText = it.rawText !== undefined ? it.rawText : it.label
        lines.push('- ' + symbolOf(it.op) + ' ' + fullText + moveNote)
      }
    }
    if (card.itemsOmitted > 0) lines.push('', '（另有 ' + card.itemsOmitted + ' 条未内联，可在侧栏逐页读取）')
    lines.push('')
    return lines
  }
  if (card.listKind === 'object') {
    const lines = ['### `' + card.path + '`  （' + kindText(card.kind) + '）', '']
    for (const f of card.fields || []) {
      const side = f.kind === 'removed' ? f.from : f.to
      lines.push('- `' + (f.relPath || f.path) + '`：', valueBlock(side?.value, Boolean(side?.present)), '')
    }
    return lines
  }
  const lines = ['### `' + card.path + '`  （' + kindText(card.kind) + '）', '']
  lines.push('- 旧值：', valueBlock(card.from?.value, Boolean(card.from?.present)), '')
  lines.push('- 新值：', valueBlock(card.to?.value, Boolean(card.to?.present)), '')
  return lines
}

function grouped(cards) {
  const byGroup = new Map()
  for (const card of cards) {
    const id = card.group || 'other'
    if (!byGroup.has(id)) byGroup.set(id, [])
    byGroup.get(id).push(card)
  }
  const ids = GROUP_ORDER.filter(id => byGroup.has(id))
  for (const id of byGroup.keys()) if (!ids.includes(id)) ids.push(id)
  return ids.map(id => ({ id, label: GROUP_LABELS[id] || id, list: byGroup.get(id) }))
}

const stamp = at => String(at || '').replace('T', ' ').slice(0, 19)
const ORIGINS = {
  'first-capture': '首次采集基线', manual: '手动基线', observe: '观察采集',
  resume: '重启后采集', recover: '重新锚定', duplicate: '另存副本', restore: '单条恢复',
}
const originText = origin => ORIGINS[origin] || (origin ? String(origin) : '来源未知')

function body(sections) {
  return sections.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n'
}

function renderGroups(cards, rawChanges, sections) {
  const structByGroup = new Map()
  for (const ch of rawChanges || []) {
    if (ch.structural && ch.group === 'greetings') structByGroup.set('greetings', ch)
  }
  for (const group of grouped(cards)) {
    sections.push('## ' + group.label + '（' + group.list.length + ' 项）', '')
    const grStruct = group.id === 'greetings' ? structByGroup.get('greetings') : null
    if (grStruct) {
      sections.push('条目结构（`' + grStruct.path + '`）：' + group.list.length + ' 处', '')
    }
    for (const card of group.list) sections.push(...cardLines(card))
  }
}

export function recordMarkdown({ card, seq, at, origin, notifications, changes, entryCards }) {
  const list = changes || []
  const cards = Array.isArray(entryCards) ? entryCards : projectEntryCards(list)
  const sections = [
    '# 改卡记录 · ' + card,
    '',
    '- 记录：#' + seq + (at ? ' · ' + stamp(at) : ''),
    '- 来源：' + originText(origin) + '（观察推断，未经验证）',
    '- 改动：' + list.length + ' 项' + (Number(notifications) > 1 ? ' · 本条含 ' + notifications + ' 次写入' : ''),
    '',
  ]
  renderGroups(cards, list, sections)
  return body(sections)
}

export function pairMarkdown({ card, from, to, changes, entryCards, complete }) {
  const list = changes || []
  const cards = Array.isArray(entryCards) ? entryCards : projectEntryCards(list)
  const sections = [
    '# 改卡对比 · ' + card,
    '',
    '- 旧版：#' + from.seq + (from.at ? ' · ' + stamp(from.at) : '') + ' · ' + originText(from.origin),
    '- 新版：#' + to.seq + (to.at ? ' · ' + stamp(to.at) : '') + ' · ' + originText(to.origin),
    '- 改动：' + list.length + ' 项' + (complete === false ? ' · 途经残缺记录，状态不完整' : ''),
    '- 来源为观察推断，未经验证',
    '',
  ]
  renderGroups(cards, list, sections)
  return body(sections)
}

export function pageOf(text, offset = 0, chunk = MARKDOWN_CHUNK) {
  const start = Math.min(text.length, Math.max(0, Math.floor(Number(offset) || 0)))
  const end = Math.min(text.length, start + chunk)
  return { text: text.slice(start, end), total: text.length, next: end < text.length ? end : null, offset: start }
}

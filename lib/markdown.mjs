// 复制用的可读 Markdown：与面板所见一致（分组、路径、旧新值、结构条目），但**值一律完整**——
// 面板为省传输会折叠大值，复制不能沿用那份折叠视图，否则粘进对话的是一段「…省略 N 字」。
// 只产出文本，不发消息、不下载、不碰模型。
import { GROUP_LABELS, GROUP_ORDER } from './diff.mjs'
import { textOfValue } from './text.mjs'

// 单次返回的字符预算：调用方按 next 继续取，拼回来必须逐字等于整份文本。
export const MARKDOWN_CHUNK = 64 * 1024

/**
 * 值块：用比正文里最长反引号串更长的围栏包住，内部字符一个不改。
 * 空文本 / 空数组 / null / 不存在分开写，别让读者把「没有」当成「空」。
 */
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

const identityText = item => {
  const kind = item.identity?.kind
  if (!kind) return ''
  const name = kind === 'uid' ? 'uid' : kind === 'id' ? 'id' : kind === 'name' ? 'name' : '内容'
  return name + ' ' + String(item.identity.value)
}

const kindText = change => (change.kind === 'removed' ? '删除' : change.kind === 'added' ? '新增' : '修改')

/** 一条改动：路径 + 类型 + 旧值/新值；结构条目改列语义条目（整段旧新值在历史里，不在这里重复铺）。 */
function changeLines(change) {
  const lines = ['### `' + change.path + '`  （' + kindText(change) + '）', '']
  if (change.structural) {
    const items = change.items || []
    const total = Number.isFinite(change.itemsTotal) ? change.itemsTotal : items.length
    lines.push('条目结构：' + total + ' 处（按语义身份对齐；未列出的条目就是这一侧不存在）', '')
    for (const item of items) lines.push('- ' + symbolOf(item.op) + ' ' + identityText(item) + ' ' + (item.preview || ''))
    if (total > items.length) lines.push('', '（另有 ' + (total - items.length) + ' 条未内联，可在侧栏逐页读取）')
    lines.push('')
    return lines
  }
  lines.push('- 旧值：', valueBlock(change.from?.value, Boolean(change.from?.present)), '')
  lines.push('- 新值：', valueBlock(change.to?.value, Boolean(change.to?.present)), '')
  return lines
}

/** 按分组排：与面板同一套组名与顺序，读起来和看到的是一回事。 */
function grouped(changes) {
  // 组名与顺序与面板同一份来源（diff.mjs），复制一份常量迟早会漂移成两套说法。
  const order = GROUP_ORDER
  const byGroup = new Map()
  for (const change of changes) {
    const id = change.group || 'other'
    if (!byGroup.has(id)) byGroup.set(id, [])
    byGroup.get(id).push(change)
  }
  const ids = order.filter(id => byGroup.has(id))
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

/** 单条记录：标题写明卡与记录号，来源标注一律说明是推断。 */
export function recordMarkdown({ card, seq, at, origin, notifications, changes }) {
  const list = changes || []
  const head = [
    '# 改卡记录 · ' + card,
    '',
    '- 记录：#' + seq + (at ? ' · ' + stamp(at) : ''),
    '- 来源：' + originText(origin) + '（观察推断，未经验证）',
    '- 改动：' + list.length + ' 项' + (Number(notifications) > 1 ? ' · 本条含 ' + notifications + ' 次写入' : ''),
    '',
  ]
  const groups = grouped(list)
  const sections = head
  for (const group of groups) {
    sections.push('## ' + group.label + '（' + group.list.length + ' 项）', '')
    for (const change of group.list) sections.push(...changeLines(change))
  }
  return body(sections)
}

/** 同卡两版：不做跨卡，两侧版本号与时间都写清。 */
export function pairMarkdown({ card, from, to, changes, complete }) {
  const list = changes || []
  const head = [
    '# 改卡对比 · ' + card,
    '',
    '- 旧版：#' + from.seq + (from.at ? ' · ' + stamp(from.at) : '') + ' · ' + originText(from.origin),
    '- 新版：#' + to.seq + (to.at ? ' · ' + stamp(to.at) : '') + ' · ' + originText(to.origin),
    '- 改动：' + list.length + ' 项' + (complete === false ? ' · 途经残缺记录，状态不完整' : ''),
    '- 来源为观察推断，未经验证',
    '',
  ]
  const sections = head
  for (const group of grouped(list)) {
    sections.push('## ' + group.label + '（' + group.list.length + ' 项）', '')
    for (const change of group.list) sections.push(...changeLines(change))
  }
  return body(sections)
}

/** 分页：整份文本一次算好，按字符切；next 为 null 表示读完。 */
export function pageOf(text, offset = 0, chunk = MARKDOWN_CHUNK) {
  const start = Math.min(text.length, Math.max(0, Math.floor(Number(offset) || 0)))
  const end = Math.min(text.length, start + chunk)
  return { text: text.slice(start, end), total: text.length, next: end < text.length ? end : null, offset: start }
}

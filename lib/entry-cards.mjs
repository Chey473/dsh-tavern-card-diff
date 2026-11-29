// 集合条目可读卡片投影与去裸 JSON 辅助：供单卡历史、同卡对比、两卡对比与 Markdown 复制共用。
import { alignArray, BOOK_KEYS, identityKeyOf, readIdentityField } from './diff.mjs'
import { pointerOf, tokensOf } from './pointer.mjs'
import { buildTextProfile, normalizedEditDistance } from './text.mjs'

const isBranch = value => value !== null && typeof value === 'object'
const has = (node, key) => Object.prototype.hasOwnProperty.call(node, key)
const MISSING = Object.freeze({ present: false })
const valueOf = value => ({ present: true, value })

export function firstText(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

export function validIdOf(raw) {
  if (Number.isSafeInteger(raw)) return String(raw)
  if (typeof raw === 'string' && raw.trim()) return raw.trim()
  return ''
}

export function firstNonEmptyLine(text, maxLen = 80) {
  const lines = String(text ?? '').split(/\r?\n/)
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed) return trimmed.length > maxLen ? trimmed.slice(0, maxLen) + '…' : trimmed
  }
  return ''
}

export function firstKeyHintOf(entry) {
  const keys = Array.isArray(entry?.keys) ? entry.keys : (Array.isArray(entry?.key) ? entry.key : [])
  for (const item of keys) {
    if (typeof item === 'string' && item.trim()) return '触发词: ' + item.trim().slice(0, 80)
    if (typeof item === 'number' && Number.isFinite(item)) return '触发词: ' + String(item)
  }
  return ''
}

export function entryMetaOf(group, item, index) {
  if (group === 'greetings') {
    const text = typeof item === 'string' ? item : String(item ?? '')
    return {
      title: firstNonEmptyLine(text, 72),
      hint: '',
      id: index !== null && index !== undefined ? String(Number(index) + 1) : '',
    }
  }
  if (!isBranch(item)) return { title: String(item ?? '').slice(0, 80), hint: '', id: '' }
  if (group === 'worldbook') {
    const title = firstText(item.comment, item.name)
    return { title, hint: title ? '' : firstKeyHintOf(item), id: validIdOf(item.id ?? item.uid) }
  }
  if (group === 'regex') {
    const title = firstText(item.scriptName, item.name)
    const pat = firstText(item.findRegex, item.find)
    return { title, hint: title || !pat ? '' : '规则: ' + pat.slice(0, 60), id: validIdOf(item.id) }
  }
  if (group === 'scripts') {
    const inner = item.type === 'script' && isBranch(item.value) ? item.value : item
    return { title: firstText(inner.name), hint: '', id: validIdOf(inner.id) }
  }
  return { title: firstText(item.name, item.comment, item.title), hint: '', id: validIdOf(item.id ?? item.uid) }
}

export function formatReadableScalar(value) {
  if (value === undefined) return '（不存在）'
  if (value === null) return 'null'
  if (typeof value === 'boolean') return value ? '是' : '否'
  if (typeof value === 'number') return String(value)
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    if (!value.length) return '（无）'
    if (value.every(v => !isBranch(v))) return value.map(v => String(v ?? '')).join('、')
    return value.map((v, i) => {
      if (!isBranch(v)) return String(v)
      const label = firstText(v.name, v.label, v.comment, v.id)
      const rest = Object.entries(v)
        .filter(([k, sub]) => k !== 'name' && k !== 'label' && k !== 'comment' && k !== 'id' && sub !== undefined && sub !== null && sub !== '')
        .slice(0, 8)
        .map(([k, sub]) => k + ': ' + (typeof sub === 'boolean' ? (sub ? '是' : '否') : isBranch(sub) ? JSON.stringify(sub) : String(sub)))
      if (label && rest.length) return label + '（' + rest.join('，') + '）'
      if (label) return label
      return rest.length ? ('项 #' + (i + 1) + '（' + rest.join('，') + '）') : ('项 #' + (i + 1))
    }).join('；')
  }
  const pairs = Object.entries(value).slice(0, 12).map(([k, v]) => k + ': ' + (isBranch(v) ? '[…]' : String(v)))
  return pairs.join('；') || '（空对象）'
}

export const CORE_FIELD_LABELS = Object.freeze({
  name: '卡名',
  description: '角色描述',
  personality: '性格',
  scenario: '场景',
  first_mes: '首条开场白',
  firstMes: '首条开场白',
  mes_example: '示例对话',
  mesExample: '示例对话',
  creator_notes: '作者备注',
  creatorNotes: '作者备注',
  creatorcomment: '作者备注',
  system_prompt: '系统提示词',
  systemPrompt: '系统提示词',
  post_history_instructions: '历史后指令',
  postHistoryInstructions: '历史后指令',
  tags: '标签',
  alternate_greetings: '备选开场白',
  alternateGreetings: '备选开场白',
  greetings: '备选开场白',
  creator: '作者',
  character_version: '角色版本',
  characterVersion: '角色版本',
  nickname: '昵称',
  avatar: '头像',
  talkativeness: '健谈度',
  fav: '收藏',
  create_date: '创建日期',
  createDate: '创建日期',
  spec: '卡格式',
  spec_version: '格式版本',
  specVersion: '格式版本',
  character_book: '内置世界书',
  characterBook: '内置世界书',
  worldbook: '内置世界书',
  world_book: '内置世界书',
})

export const FIELD_LABELS = Object.freeze({
  comment: '名称/备注', name: '名称', scriptName: '名称',
  keys: '主触发词', key: '主触发词', secondary_keys: '次触发词', keysecondary: '次触发词',
  content: '正文', code: '脚本代码', findRegex: '查找表达式', find: '查找表达式', replaceString: '替换内容',
  enabled: '启用', disable: '禁用', disabled: '禁用', constant: '常驻激活', selective: '选择性激活',
  insertion_order: '插入顺序', order: '顺序', position: '插入位置', depth: '深度',
  placement: '作用范围', minDepth: '最小深度', maxDepth: '最大深度',
  markdownOnly: '仅显示生效', promptOnly: '仅提示词生效', runOnEdit: '编辑时运行',
  info: '说明', button: '脚本按钮', buttons: '按钮列表', visible: '可见',
  useProbability: '启用概率', use_probability: '启用概率', probability: '触发概率',
  selectiveLogic: '次级逻辑', selective_logic: '次级逻辑',
  scanDepth: '扫描深度', scan_depth: '扫描深度',
  caseSensitive: '区分大小写', case_sensitive: '区分大小写',
  matchWholeWords: '全词匹配', match_whole_words: '全词匹配',
  group: '收纳组',
  groupOverride: '组覆盖', group_override: '组覆盖',
  groupWeight: '组权重', group_weight: '组权重',
  useGroupScoring: '组评分', use_group_scoring: '组评分',
  preventRecursion: '防递归', prevent_recursion: '防递归',
  excludeRecursion: '排除递归', exclude_recursion: '排除递归',
  delayUntilRecursion: '延迟递归', delay_until_recursion: '延迟递归',
  sticky: '粘性', cooldown: '冷却', delay: '延迟', role: '角色',
  displayIndex: '显示序号', display_index: '显示序号',
  automationId: '自动化 ID', automation_id: '自动化 ID',
  vectorized: '向量化',
  ignoreBudget: '忽略预算', ignore_budget: '忽略预算',
  addMemo: '备注', add_memo: '备注',
  characterFilter: '角色过滤', character_filter: '角色过滤',
  substituteRegex: '正则替换', substitute_regex: '正则替换',
  trimStrings: '裁剪串', trim_strings: '裁剪串',
  matchPersonaDescription: '匹配人设描述', match_persona_description: '匹配人设描述',
  matchCharacterDescription: '匹配角色描述', match_character_description: '匹配角色描述',
  matchCharacterPersonality: '匹配角色性格', match_character_personality: '匹配角色性格',
  matchCharacterDepthPrompt: '匹配深度提示词', match_character_depth_prompt: '匹配深度提示词',
  matchScenario: '匹配场景', match_scenario: '匹配场景',
  matchCreatorNotes: '匹配作者备注', match_creator_notes: '匹配作者备注',
  outletName: '输出口名称', outlet_name: '输出口名称',
  triggers: '触发时机', data: '附加数据', type: '类型', value: '内容值',
  extensions: '扩展设置', entries: '条目列表',
  regex_scripts: '正则脚本', tavern_helper: '酒馆助手', TavernHelper_scripts: '酒馆助手脚本', scripts: '脚本列表',
})

const camelKey = key => String(key || '').replace(/_([a-zA-Z])/g, (_, ch) => ch.toUpperCase())
const snakeKey = key => String(key || '').replace(/([a-z0-9])([A-Z])/g, (_, a, b) => a + '_' + b.toLowerCase())
const lookupIn = (map, key) => map[key] || map[camelKey(key)] || map[snakeKey(key)] || ''

export function fieldLabelOf(relPath, group = '') {
  const tokens = tokensOf(relPath || '/')
  const last = tokens.at(-1) || relPath
  if (/^\d+$/.test(last) && tokens.length >= 2) {
    const parent = tokens[tokens.length - 2]
    const parentLabel = (group === 'core' && lookupIn(CORE_FIELD_LABELS, parent))
      || lookupIn(FIELD_LABELS, parent)
      || lookupIn(CORE_FIELD_LABELS, parent)
    if (parentLabel) return parentLabel + ' #' + (Number(last) + 1)
  }
  if (group === 'core') {
    const coreHit = lookupIn(CORE_FIELD_LABELS, last)
    if (coreHit) return coreHit
  }
  return lookupIn(FIELD_LABELS, last)
    || (tokens.length === 1 && lookupIn(CORE_FIELD_LABELS, last))
    || String(relPath || '').replace(/^\//, '')
}

export function changedFieldsSummaryOf(fields, group = '', kind = 'changed', { moved = false } = {}) {
  if (kind !== 'changed') return ''
  if (group === 'greetings') return moved ? '改了 顺序、正文' : '改了 正文'
  const labels = []
  const seen = new Set()
  for (const f of fields || []) {
    const lbl = firstText(f?.label, fieldLabelOf(f?.relPath || f?.path, group))
    if (!lbl || seen.has(lbl)) continue
    seen.add(lbl)
    labels.push(lbl)
  }
  if (!labels.length) return ''
  const MAX_ITEMS = 5
  return labels.length > MAX_ITEMS
    ? '改了 ' + labels.slice(0, MAX_ITEMS).join('、') + ' 等 ' + labels.length + ' 项'
    : '改了 ' + labels.join('、')
}

const MAX_NESTED_DEPTH = 8

function pushReadableLeafField(entryBase, fullPath, key, val, kind, group, out) {
  const isCodeOrBody = key === 'content' || key === 'code' || key === 'findRegex' || key === 'find' || key === 'replaceString'
  const displayVal = typeof val === 'string' ? val : formatReadableScalar(val)
  const side = valueOf(displayVal)
  const relPath = fullPath.slice(entryBase.length) || ('/' + key)
  out.push({
    path: fullPath,
    relPath,
    label: fieldLabelOf(relPath, group),
    kind,
    multiline: isCodeOrBody || String(displayVal).includes('\n'),
    rawString: typeof val === 'string',
    from: kind === 'removed' ? side : MISSING,
    to: kind === 'added' ? side : MISSING,
  })
}

function appendNestedReadableFields(entryBase, curBase, key, val, kind, group, out, visited, depth) {
  if (val === undefined || val === null || val === '') return
  if (Array.isArray(val) && val.length === 0) return
  if (isBranch(val) && !Array.isArray(val)) {
    const subKeys = Object.keys(val)
    if (subKeys.length === 0) return
    if (visited.has(val) || depth >= MAX_NESTED_DEPTH) {
      pushReadableLeafField(entryBase, curBase, key, val, kind, group, out)
      return
    }
    visited.add(val)
    try {
      for (const subKey of subKeys) {
        appendNestedReadableFields(entryBase, pointerOf(curBase, subKey), subKey, val[subKey], kind, group, out, visited, depth + 1)
      }
    } finally {
      visited.delete(val)
    }
    return
  }
  pushReadableLeafField(entryBase, curBase, key, val, kind, group, out)
}

/** 将单侧（新增或删除）集合条目对象拆解为可读子字段列表，避免渲染整段对象裸 JSON。 */
export function readableFieldsOfEntry(group, entryBase, rawObj, kind) {
  if (group === 'greetings') {
    const side = valueOf(typeof rawObj === 'string' ? rawObj : String(rawObj ?? ''))
    return [{
      path: entryBase, relPath: '/', label: '开场白正文', kind, multiline: true,
      from: kind === 'removed' ? side : MISSING, to: kind === 'added' ? side : MISSING,
    }]
  }
  if (!isBranch(rawObj) || Array.isArray(rawObj)) return []
  const wrapped = group === 'scripts' && rawObj.type === 'script' && isBranch(rawObj.value)
  const obj = wrapped ? rawObj.value : rawObj
  const base = wrapped ? pointerOf(entryBase, 'value') : entryBase
  const preferred = group === 'worldbook'
    ? ['comment', 'name', 'keys', 'key', 'secondary_keys', 'keysecondary', 'enabled', 'disable', 'constant', 'position', 'depth', 'insertion_order', 'order', 'content']
    : group === 'regex'
      ? ['scriptName', 'name', 'findRegex', 'find', 'replaceString', 'disabled', 'placement', 'minDepth', 'maxDepth', 'markdownOnly', 'promptOnly', 'runOnEdit']
      : ['name', 'enabled', 'info', 'button', 'content', 'code']
  const seen = new Set()
  const visited = new Set([rawObj, obj])
  const out = []
  const pushField = key => {
    if (!has(obj, key) || seen.has(key)) return
    seen.add(key)
    appendNestedReadableFields(entryBase, pointerOf(base, key), key, obj[key], kind, group, out, visited, 0)
  }
  for (const k of preferred) pushField(k)
  for (const k of Object.keys(obj)) {
    if (k === 'uid' || k === 'id') continue
    pushField(k)
  }
  return out
}

function movedPairsOf(paired) {
  if (paired.length <= 1) return []
  const seq = paired.map(p => p[1])
  const tails = []
  const prev = new Array(seq.length).fill(-1)
  for (let i = 0; i < seq.length; i += 1) {
    let lo = 0, hi = tails.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (seq[tails[mid]] < seq[i]) lo = mid + 1
      else hi = mid
    }
    if (lo > 0) prev[i] = tails[lo - 1]
    tails[lo] = i
  }
  const kept = new Set()
  for (let c = tails.length ? tails[tails.length - 1] : -1; c >= 0; c = prev[c]) kept.add(c)
  return paired.filter((_, idx) => !kept.has(idx))
}

/** 备选开场白配对：先全文完全一致跨位置对齐（LIS 外判纯移动），再对剩余项跑三层模糊配对加速。 */
export function pairGreetingArrays(fromArr, toArr) {
  const left = Array.isArray(fromArr) ? fromArr.map(v => String(v ?? '')) : []
  const right = Array.isArray(toArr) ? toArr.map(v => String(v ?? '')) : []
  const usedL = new Set()
  const usedR = new Set()
  const exactPairs = []

  // 1a. 同位置且全文一致优先对齐
  const minLen = Math.min(left.length, right.length)
  for (let i = 0; i < minLen; i += 1) {
    if (left[i] === right[i]) {
      usedL.add(i); usedR.add(i)
      exactPairs.push([i, i])
    }
  }
  // 1b. 跨位置全文一致按顺序配对
  const rightBuckets = new Map()
  for (let j = 0; j < right.length; j += 1) {
    if (usedR.has(j)) continue
    const text = right[j]
    if (!rightBuckets.has(text)) rightBuckets.set(text, [])
    rightBuckets.get(text).push(j)
  }
  for (let i = 0; i < left.length; i += 1) {
    if (usedL.has(i)) continue
    const bucket = rightBuckets.get(left[i])
    if (bucket && bucket.length) {
      const j = bucket.shift()
      usedL.add(i); usedR.add(j)
      exactPairs.push([i, j])
    }
  }
  exactPairs.sort((a, b) => a[0] - b[0])

  // 2. 剩余项三层长文模糊配对加速
  const remL = []
  const remR = []
  for (let i = 0; i < left.length; i += 1) if (!usedL.has(i)) remL.push(i)
  for (let j = 0; j < right.length; j += 1) if (!usedR.has(j)) remR.push(j)

  const changedPairs = []
  if (remL.length && remR.length && remL.length * remR.length <= 20_000) {
    const budget = { left: 4_000_000 }
    const profL = new Map(remL.map(i => [i, buildTextProfile(left[i])]))
    const profR = new Map(remR.map(j => [j, buildTextProfile(right[j])]))
    const scoresL = new Map()
    const scoresR = new Map()
    const recordScore = (map, own, other, dist) => {
      const cur = map.get(own)
      if (!cur || dist < cur.best) map.set(own, { other, best: dist, second: cur?.best ?? Infinity })
      else cur.second = Math.min(cur.second, dist)
    }
    let exhausted = false
    for (const i of remL) {
      for (const j of remR) {
        const d = normalizedEditDistance(left[i], right[j], budget, 0.45, profL.get(i), profR.get(j))
        if (budget.left < 0) { exhausted = true; break }
        if (!Number.isFinite(d)) continue
        recordScore(scoresL, i, j, d)
        recordScore(scoresR, j, i, d)
      }
      if (exhausted) break
    }
    if (!exhausted) {
      for (const [i, x] of scoresL) {
        const y = scoresR.get(x.other)
        if (y?.other === i && x.best <= 0.45 && Math.min(x.second, y.second) - x.best >= 0.05) {
          usedL.add(i); usedR.add(x.other)
          changedPairs.push({ fromIndex: i, toIndex: x.other, diffRatio: x.best })
        }
      }
    }
  }
  // 2b. 若两数组等长且同下标两侧均未配出（原地重写单条开场白），保持原地修改卡片
  if (left.length === right.length) {
    for (let i = 0; i < left.length; i += 1) {
      if (!usedL.has(i) && !usedR.has(i)) {
        usedL.add(i); usedR.add(i)
        changedPairs.push({ fromIndex: i, toIndex: i, diffRatio: null })
      }
    }
  }

  const allPaired = [
    ...exactPairs,
    ...changedPairs.map(p => [p.fromIndex, p.toIndex]),
  ].sort((a, b) => a[0] - b[0])
  const lisMoved = new Set(movedPairsOf(allPaired).map(([i, j]) => i + ':' + j))
  const movedExact = exactPairs.filter(([i, j]) => {
    if (i === j) return false
    if (lisMoved.has(i + ':' + j)) return true
    return allPaired.some(([i2, j2]) => (i < i2 && j > j2) || (i > i2 && j < j2))
  })

  const removed = []
  const added = []
  for (let i = 0; i < left.length; i += 1) if (!usedL.has(i)) removed.push(i)
  for (let j = 0; j < right.length; j += 1) if (!usedR.has(j)) added.push(j)
  return { movedExact, changedPairs, removed, added }
}

/** 识别指针所属的四类集合条目容器：{ group, containerPath, entryKey, subTokens, wrappedScript } 或 null */
export function collectionInfoOf(pointer) {
  const tokens = tokensOf(pointer)
  if (!tokens.length) return null
  const [t0, t1, t2] = tokens
  if (t0 === 'alternate_greetings' || t0 === 'greetings') {
    return {
      group: 'greetings',
      containerPath: pointerOf('', t0),
      entryKey: tokens.length >= 2 ? t1 : null,
      subTokens: tokens.slice(2),
      wrappedScript: false,
    }
  }
  if (BOOK_KEYS.includes(t0)) {
    if (tokens.length === 1) return { group: 'worldbook', containerPath: pointerOf(pointerOf('', t0), 'entries'), wholeBookPath: pointer, entryKey: null, subTokens: [], wrappedScript: false }
    if (t1 === 'entries') {
      return {
        group: 'worldbook',
        containerPath: pointerOf(pointerOf('', t0), 'entries'),
        entryKey: tokens.length >= 3 ? t2 : null,
        subTokens: tokens.slice(3),
        wrappedScript: false,
      }
    }
    return null
  }
  if (t0 === 'extensions') {
    if (t1 === 'regex_scripts') {
      return {
        group: 'regex',
        containerPath: '/extensions/regex_scripts',
        entryKey: tokens.length >= 3 ? t2 : null,
        subTokens: tokens.slice(3),
        wrappedScript: false,
      }
    }
    if (t1 === 'tavern_helper' && t2 === 'scripts') {
      return {
        group: 'scripts',
        containerPath: '/extensions/tavern_helper/scripts',
        entryKey: tokens.length >= 4 ? tokens[3] : null,
        subTokens: tokens.slice(4),
        wrappedScript: false,
      }
    }
    if (t1 === 'TavernHelper_scripts') {
      return {
        group: 'scripts',
        containerPath: '/extensions/TavernHelper_scripts',
        entryKey: tokens.length >= 3 ? t2 : null,
        subTokens: tokens.slice(3),
        wrappedScript: true,
      }
    }
    if (t1 === 'scripts') {
      return {
        group: 'scripts',
        containerPath: '/extensions/scripts',
        entryKey: tokens.length >= 3 ? t2 : null,
        subTokens: tokens.slice(3),
        wrappedScript: false,
      }
    }
  }
  return null
}

function nodeAt(root, pointer) {
  if (!isBranch(root)) return undefined
  let cur = root
  for (const token of tokensOf(pointer)) {
    if (!isBranch(cur)) return undefined
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(token)) return undefined
      cur = cur[Number(token)]
    } else {
      if (!has(cur, token)) return undefined
      cur = cur[token]
    }
  }
  return cur
}

function compactRestoreItem(item) {
  if (!item) return undefined
  return {
    op: item.op,
    kind: item.kind,
    ...(item.indexFrom !== undefined ? { indexFrom: item.indexFrom } : {}),
    ...(item.indexTo !== undefined ? { indexTo: item.indexTo } : {}),
  }
}

function flattenObjectFields(basePath, obj, kind, out = [], relPrefix = '', group = '', visited = new Set(), depth = 0) {
  if (!isBranch(obj) || Array.isArray(obj)) {
    const side = valueOf(formatReadableScalar(obj))
    out.push({
      path: basePath, relPath: relPrefix || '/', label: fieldLabelOf(relPrefix || basePath, group), kind,
      multiline: typeof obj === 'string' && obj.includes('\n'),
      from: kind === 'removed' ? side : MISSING, to: kind === 'added' ? side : MISSING,
    })
    return out
  }
  const keys = Object.keys(obj)
  if (!keys.length) return out
  if (visited.has(obj) || depth >= MAX_NESTED_DEPTH) {
    const side = valueOf(formatReadableScalar(obj))
    out.push({
      path: basePath, relPath: relPrefix || '/', label: fieldLabelOf(relPrefix || basePath, group), kind,
      multiline: false,
      from: kind === 'removed' ? side : MISSING, to: kind === 'added' ? side : MISSING,
    })
    return out
  }
  visited.add(obj)
  try {
    for (const k of keys) {
      const val = obj[k]
      const subPath = pointerOf(basePath, k)
      const subRel = relPrefix + '/' + k
      if (isBranch(val) && !Array.isArray(val) && Object.keys(val).length > 0) {
        flattenObjectFields(subPath, val, kind, out, subRel, group, visited, depth + 1)
      } else {
        const displayVal = typeof val === 'string' ? val : formatReadableScalar(val)
        const side = valueOf(displayVal)
        out.push({
          path: subPath, relPath: subRel, label: fieldLabelOf(subRel, group), kind,
          multiline: typeof val === 'string' && val.includes('\n'),
          from: kind === 'removed' ? side : MISSING, to: kind === 'added' ? side : MISSING,
        })
      }
    }
  } finally {
    visited.delete(obj)
  }
  return out
}

function buildArrayItemRow(op, val, indexFrom, indexTo, restoreItem, group = '') {
  const isObj = isBranch(val) && !Array.isArray(val)
  const fullText = isObj ? formatReadableScalar(val) : String(val ?? '')
  return {
    op,
    label: fullText.length > 240 ? fullText.slice(0, 240) + '…' : fullText,
    rawText: fullText,
    indexFrom: indexFrom ?? null,
    indexTo: indexTo ?? null,
    ...(isObj ? { fields: flattenObjectFields('', val, op === 'removed' ? 'removed' : 'added', [], '', group) } : {}),
    ...(restoreItem ? { item: compactRestoreItem(restoreItem) } : {}),
  }
}

function buildPlainArrayCard(ch) {
  const fromArr = ch.from?.present && Array.isArray(ch.from.value) ? ch.from.value : []
  const toArr = ch.to?.present && Array.isArray(ch.to.value) ? ch.to.value : []
  const aligned = ch.structural && Array.isArray(ch.items)
    ? { items: ch.items, total: Number.isFinite(ch.itemsTotal) ? ch.itemsTotal : ch.items.length }
    : (() => {
      const a = alignArray(ch.path, fromArr, toArr)
      return a ? { items: a.items, total: a.items.length } : null
    })()
  let arrayItems = []
  if (aligned) {
    arrayItems = aligned.items.map(it => {
      const val = it.op === 'removed' ? fromArr[it.indexFrom] : toArr[it.indexTo]
      return buildArrayItemRow(it.op, val, it.indexFrom, it.indexTo, ch.structural ? it : null, ch.group)
    })
  } else {
    const maxLen = Math.max(fromArr.length, toArr.length)
    for (let i = 0; i < maxLen; i += 1) {
      if (i >= toArr.length) arrayItems.push(buildArrayItemRow('removed', fromArr[i], i, null, null, ch.group))
      else if (i >= fromArr.length) arrayItems.push(buildArrayItemRow('added', toArr[i], null, i, null, ch.group))
      else if (JSON.stringify(fromArr[i]) !== JSON.stringify(toArr[i])) {
        arrayItems.push(buildArrayItemRow('removed', fromArr[i], i, null, null, ch.group))
        arrayItems.push(buildArrayItemRow('added', toArr[i], null, i, null, ch.group))
      }
    }
  }
  const itemsTotal = aligned ? aligned.total : arrayItems.length
  return {
    cardId: ch.path + '#array',
    listKind: 'array',
    group: ch.group,
    kind: ch.kind,
    path: ch.path,
    label: fieldLabelOf(ch.path, ch.group),
    structural: Boolean(ch.structural),
    itemsTotal,
    itemsOmitted: Math.max(0, itemsTotal - arrayItems.length),
    arrayItems,
    ...(ch.structural || ch.group === 'worldbook' ? {} : { restoreTarget: { path: ch.path } }),
  }
}

function greetingPreviewFields(text) {
  const str = String(text ?? '')
  return {
    identityPreview: str.length > 400 ? str.slice(0, 400) + ' …' : str,
    identityLength: str.length,
  }
}

function makeGreetingCard({ containerPath, kind, fromIndex, toIndex, fromText, toText, diffRatio = null, restoreTarget = null }) {
  const path = pointerOf(containerPath, toIndex ?? fromIndex ?? 0)
  const metaFrom = fromText !== null ? entryMetaOf('greetings', fromText, fromIndex) : null
  const metaTo = toText !== null ? entryMetaOf('greetings', toText, toIndex) : null
  const cardKey = kind === 'added' ? ('+' + toIndex) : kind === 'removed' ? ('-' + fromIndex) : (fromIndex + '>' + toIndex)
  const previewText = kind === 'removed' ? fromText : toText
  const moved = fromIndex !== null && toIndex !== null && fromIndex !== toIndex
  return {
    cardId: containerPath + '#@' + cardKey,
    aggregated: true,
    group: 'greetings',
    kind,
    path,
    containerPath,
    ...(kind === 'changed' ? { changedSummary: changedFieldsSummaryOf([], 'greetings', 'changed', { moved }) } : {}),
    from: fromText !== null && kind !== 'moved' ? valueOf(fromText) : MISSING,
    to: toText !== null && kind !== 'moved' ? valueOf(toText) : MISSING,
    entry: {
      titleFrom: metaFrom?.title ?? '',
      titleTo: metaTo?.title ?? '',
      hintFrom: '',
      hintTo: '',
      idFrom: metaFrom?.id ?? '',
      idTo: metaTo?.id ?? '',
      indexFrom: fromIndex ?? null,
      indexTo: toIndex ?? null,
      moved,
      diffRatio,
    },
    ...(kind === 'added' || kind === 'removed' ? greetingPreviewFields(previewText) : {}),
    ...(restoreTarget ? { restoreTarget } : {}),
    fields: [],
  }
}

function collapseArrayPropLeaves(entryBase, leafList, oldObj, newObj, wrapped = false) {
  if (!leafList.length) return []
  const propBase = wrapped && (oldObj?.type === 'script' || newObj?.type === 'script')
    ? pointerOf(entryBase, 'value')
    : entryBase
  const innerOld = wrapped && isBranch(oldObj?.value) ? oldObj.value : oldObj
  const innerNew = wrapped && isBranch(newObj?.value) ? newObj.value : newObj
  if (!isBranch(innerOld) && !isBranch(innerNew)) return leafList
  const grouped = new Map()
  const out = []
  for (const sub of leafList) {
    if (!sub.path.startsWith(propBase + '/')) { out.push(sub); continue }
    const relTokens = tokensOf(sub.path.slice(propBase.length))
    const propKey = relTokens[0]
    const oldVal = isBranch(innerOld) && has(innerOld, propKey) ? innerOld[propKey] : undefined
    const newVal = isBranch(innerNew) && has(innerNew, propKey) ? innerNew[propKey] : undefined
    if (Array.isArray(oldVal) || Array.isArray(newVal)) {
      if (!grouped.has(propKey)) {
        const pPath = pointerOf(propBase, propKey)
        const pFrom = oldVal !== undefined ? valueOf(oldVal) : MISSING
        const pTo = newVal !== undefined ? valueOf(newVal) : MISSING
        const pKind = !pFrom.present ? 'added' : !pTo.present ? 'removed' : 'changed'
        grouped.set(propKey, { path: pPath, kind: pKind, group: sub.group, from: pFrom, to: pTo })
        out.push(grouped.get(propKey))
      }
      continue
    }
    out.push(sub)
  }
  return out
}

function formatSubFieldChange(entryBase, sub, group) {
  const relPath = sub.path.slice(entryBase.length) || '/'
  const formatSide = side => {
    if (!side?.present) return MISSING
    if (typeof side.value === 'string') return side
    return valueOf(formatReadableScalar(side.value))
  }
  const fFrom = formatSide(sub.from)
  const fTo = formatSide(sub.to)
  return {
    path: sub.path,
    relPath,
    label: fieldLabelOf(relPath),
    kind: sub.kind,
    multiline: Boolean((typeof sub.from?.value === 'string' && sub.from.value.includes('\n')) || (typeof sub.to?.value === 'string' && sub.to.value.includes('\n'))),
    from: fFrom,
    to: fTo,
    rawFrom: sub.from || MISSING,
    rawTo: sub.to || MISSING,
    restoreTarget: group === 'worldbook' ? null : { path: sub.path },
  }
}

function buildNamedCollectionCards(group, containerPath, bucket, { fromBody, toBody }) {
  const cards = []
  const struct = bucket.containerChange
  const leafByEntryKey = bucket.leafByEntryKey

  if (struct) {
    const fromVal = struct.from?.present ? struct.from.value : null
    const toVal = struct.to?.present ? struct.to.value : null
    if (Array.isArray(fromVal) || Array.isArray(toVal)) {
      const fromArr = Array.isArray(fromVal) ? fromVal : []
      const toArr = Array.isArray(toVal) ? toVal : []
      const aligned = struct.structural ? alignArray(containerPath, fromArr, toArr) : null
      const pairedByRight = new Map()
      const movedRight = new Set()
      if (aligned) {
        for (const [l, r] of aligned.paired) pairedByRight.set(String(r), l)
        for (const it of aligned.items) {
          if (it.op === 'moved' && it.indexTo !== undefined) movedRight.add(String(it.indexTo))
        }
        for (const it of aligned.items) {
          if (it.op !== 'removed' && it.op !== 'added') continue
          const isRemoved = it.op === 'removed'
          const idx = isRemoved ? it.indexFrom : it.indexTo
          const obj = isRemoved ? fromArr[idx] : toArr[idx]
          if (group === 'scripts' && containerPath === '/extensions/TavernHelper_scripts' && (obj?.type !== 'script' || !isBranch(obj?.value))) continue
          const entryBase = pointerOf(containerPath, idx)
          const meta = entryMetaOf(group, obj, idx)
          cards.push({
            cardId: containerPath + '#@' + (isRemoved ? '-' : '+') + idx,
            aggregated: true,
            group,
            kind: isRemoved ? 'removed' : 'added',
            path: entryBase,
            containerPath,
            entry: {
              titleFrom: isRemoved ? meta.title : '', titleTo: isRemoved ? '' : meta.title,
              hintFrom: isRemoved ? meta.hint : '', hintTo: isRemoved ? '' : meta.hint,
              idFrom: isRemoved ? meta.id : '', idTo: isRemoved ? '' : meta.id,
              indexFrom: isRemoved ? idx : null, indexTo: isRemoved ? null : idx,
              moved: false,
            },
            ...(struct.structural && group !== 'worldbook' ? { restoreTarget: { path: containerPath, item: compactRestoreItem(it) } } : {}),
            fields: readableFieldsOfEntry(group, entryBase, obj, isRemoved ? 'removed' : 'added'),
          })
        }
      } else {
        // 整块新增/删除集合容器（非 structural）或超 256 KB 对齐预算
        const isRemoved = struct.kind === 'removed'
        const arr = isRemoved ? fromArr : toArr
        const idKind = identityKeyOf(arr)
        arr.forEach((obj, idx) => {
          if (group === 'scripts' && containerPath === '/extensions/TavernHelper_scripts' && (obj?.type !== 'script' || !isBranch(obj?.value))) return
          const entryBase = pointerOf(containerPath, idx)
          const meta = entryMetaOf(group, obj, idx)
          const canRestoreItem = group !== 'worldbook' && Boolean(idKind) && (struct.kind === 'added' || struct.kind === 'removed')
          cards.push({
            cardId: containerPath + '#@' + (isRemoved ? '-' : '+') + idx,
            aggregated: true,
            group,
            kind: isRemoved ? 'removed' : 'added',
            path: entryBase,
            containerPath,
            entry: {
              titleFrom: isRemoved ? meta.title : '', titleTo: isRemoved ? '' : meta.title,
              hintFrom: isRemoved ? meta.hint : '', hintTo: isRemoved ? '' : meta.hint,
              idFrom: isRemoved ? meta.id : '', idTo: isRemoved ? '' : meta.id,
              indexFrom: isRemoved ? idx : null, indexTo: isRemoved ? null : idx,
              moved: false,
            },
            ...(canRestoreItem ? {
              restoreTarget: {
                path: containerPath,
                item: { op: isRemoved ? 'removed' : 'added', kind: idKind, ...(isRemoved ? { indexFrom: idx } : { indexTo: idx }) },
              },
            } : {}),
            fields: readableFieldsOfEntry(group, entryBase, obj, isRemoved ? 'removed' : 'added'),
          })
        })
        return cards
      }

      // 处理已配对项中的纯移动或内部叶修改
      const touchedRight = new Set([...movedRight, ...leafByEntryKey.keys()])
      for (const rKey of touchedRight) {
        if (!pairedByRight.has(rKey)) continue
        const lIdx = pairedByRight.get(rKey)
        const rIdx = Number(rKey)
        const oldObj = fromArr[lIdx]
        const newObj = toArr[rIdx]
        const entryBase = pointerOf(containerPath, rIdx)
        const leafList = leafByEntryKey.get(rKey) || []
        const metaFrom = entryMetaOf(group, oldObj, lIdx)
        const metaTo = entryMetaOf(group, newObj, rIdx)
        const moved = movedRight.has(rKey) || lIdx !== rIdx
        const wrapped = group === 'scripts' && containerPath === '/extensions/TavernHelper_scripts'
        const normalizedLeaves = collapseArrayPropLeaves(entryBase, leafList, oldObj, newObj, wrapped)
        const fields = normalizedLeaves.map(sub => formatSubFieldChange(entryBase, sub, group))
        const cardKind = fields.length ? 'changed' : 'moved'
        cards.push({
          cardId: containerPath + '#@' + lIdx + '>' + rIdx,
          aggregated: true,
          group,
          kind: cardKind,
          path: entryBase,
          containerPath,
          ...(cardKind === 'changed' ? { changedSummary: changedFieldsSummaryOf(fields, group, 'changed', { moved }) } : {}),
          entry: {
            titleFrom: metaFrom.title, titleTo: metaTo.title,
            hintFrom: metaFrom.hint, hintTo: metaTo.hint,
            idFrom: metaFrom.id, idTo: metaTo.id,
            indexFrom: lIdx, indexTo: rIdx,
            moved,
          },
          fields,
        })
        leafByEntryKey.delete(rKey)
      }
    } else if (isBranch(fromVal) || isBranch(toVal)) {
      // 对象映射形态的世界书 entries
      const isRemoved = struct.kind === 'removed'
      const mapObj = isRemoved ? (fromVal || {}) : (toVal || {})
      Object.entries(mapObj).forEach(([propKey, obj], idx) => {
        const entryBase = pointerOf(containerPath, propKey)
        const meta = entryMetaOf(group, obj, idx)
        cards.push({
          cardId: entryBase + '#@' + (isRemoved ? '-' : '+'),
          aggregated: true,
          group,
          kind: isRemoved ? 'removed' : 'added',
          path: entryBase,
          containerPath,
          entry: {
            titleFrom: isRemoved ? meta.title : '', titleTo: isRemoved ? '' : meta.title,
            hintFrom: isRemoved ? meta.hint : '', hintTo: isRemoved ? '' : meta.hint,
            idFrom: isRemoved ? meta.id : '', idTo: isRemoved ? '' : meta.id,
            indexFrom: isRemoved ? idx : null, indexTo: isRemoved ? null : idx,
            moved: false,
          },
          fields: readableFieldsOfEntry(group, entryBase, obj, isRemoved ? 'removed' : 'added'),
        })
      })
      return cards
    }
  }

  // 处理无容器 structural（或非对齐退回按位置比较）的按条目键叶改动 / 整条目增删
  for (const [entryKey, list] of leafByEntryKey.entries()) {
    const entryBase = pointerOf(containerPath, entryKey)
    const idx = /^\d+$/.test(entryKey) ? Number(entryKey) : null
    const direct = list.length === 1 && list[0].path === entryBase && (list[0].kind === 'added' || list[0].kind === 'removed') ? list[0] : null
    if (direct) {
      const isRemoved = direct.kind === 'removed'
      const obj = isRemoved ? direct.from?.value : direct.to?.value
      const meta = entryMetaOf(group, obj, idx)
      cards.push({
        cardId: entryBase + '#@' + (isRemoved ? '-' : '+'),
        aggregated: true,
        group,
        kind: direct.kind,
        path: entryBase,
        containerPath,
        entry: {
          titleFrom: isRemoved ? meta.title : '', titleTo: isRemoved ? '' : meta.title,
          hintFrom: isRemoved ? meta.hint : '', hintTo: isRemoved ? '' : meta.hint,
          idFrom: isRemoved ? meta.id : '', idTo: isRemoved ? '' : meta.id,
          indexFrom: isRemoved ? idx : null, indexTo: isRemoved ? null : idx,
          moved: false,
        },
        ...(group === 'worldbook' ? {} : { restoreTarget: { path: entryBase } }),
        fields: readableFieldsOfEntry(group, entryBase, obj, direct.kind),
      })
      continue
    }
    const ctxFrom = nodeAt(fromBody, entryBase)
    const ctxTo = nodeAt(toBody, entryBase)
    const synthObj = side => {
      const base = {}
      for (const sub of list) {
        const rel = tokensOf(sub.path.slice(entryBase.length))
        if (rel.length === 1 && sub[side]?.present) base[rel[0]] = sub[side].value
      }
      return base
    }
    const metaFrom = entryMetaOf(group, ctxFrom ?? synthObj('from'), idx)
    const metaTo = entryMetaOf(group, ctxTo ?? synthObj('to'), idx)
    const wrapped = group === 'scripts' && containerPath === '/extensions/TavernHelper_scripts'
    const normalizedLeaves = collapseArrayPropLeaves(entryBase, list, ctxFrom, ctxTo, wrapped)
    const fields = normalizedLeaves.map(sub => formatSubFieldChange(entryBase, sub, group))
    cards.push({
      cardId: entryBase + '#@changed',
      aggregated: true,
      group,
      kind: 'changed',
      path: entryBase,
      containerPath,
      changedSummary: changedFieldsSummaryOf(fields, group, 'changed'),
      entry: {
        titleFrom: metaFrom.title || metaTo.title,
        titleTo: metaTo.title || metaFrom.title,
        hintFrom: metaFrom.hint || metaTo.hint,
        hintTo: metaTo.hint || metaFrom.hint,
        idFrom: metaFrom.id || metaTo.id,
        idTo: metaTo.id || metaFrom.id,
        indexFrom: idx,
        indexTo: idx,
        moved: false,
      },
      fields,
    })
  }
  return cards
}

function buildGreetingCollectionCards(containerPath, bucket, { fromBody, toBody }) {
  const cards = []
  const struct = bucket.containerChange
  const leafByEntryKey = bucket.leafByEntryKey
  const ctxFromArr = nodeAt(fromBody, containerPath)
  const ctxToArr = nodeAt(toBody, containerPath)
  if (struct || (Array.isArray(ctxFromArr) && Array.isArray(ctxToArr))) {
    const fromArr = struct
      ? (struct.from?.present && Array.isArray(struct.from.value) ? struct.from.value : [])
      : ctxFromArr
    const toArr = struct
      ? (struct.to?.present && Array.isArray(struct.to.value) ? struct.to.value : [])
      : ctxToArr
    const canItemRestore = Boolean(struct)
    const { movedExact, changedPairs, removed, added } = pairGreetingArrays(fromArr, toArr)
    for (const [fIdx, tIdx] of movedExact) {
      cards.push(makeGreetingCard({ containerPath, kind: 'moved', fromIndex: fIdx, toIndex: tIdx, fromText: fromArr[fIdx], toText: toArr[tIdx] }))
    }
    for (const { fromIndex, toIndex, diffRatio } of changedPairs) {
      const directLeaf = fromIndex === toIndex ? leafByEntryKey.get(String(toIndex))?.[0] : null
      const restoreTarget = directLeaf
        ? { path: directLeaf.path }
        : canItemRestore
          ? { path: containerPath, item: { op: 'changed', kind: 'value', indexFrom: fromIndex, indexTo: toIndex } }
          : (Array.isArray(ctxFromArr) && Array.isArray(ctxToArr) && fromIndex === toIndex ? { path: pointerOf(containerPath, toIndex) } : null)
      cards.push(makeGreetingCard({
        containerPath, kind: 'changed', fromIndex, toIndex,
        fromText: fromArr[fromIndex], toText: toArr[toIndex], diffRatio, restoreTarget,
      }))
    }
    for (const fIdx of removed) {
      const directRem = leafByEntryKey.get(String(fIdx))?.find(c => c.kind === 'removed')
      const restoreTarget = canItemRestore
        ? { path: containerPath, item: { op: 'removed', kind: 'value', indexFrom: fIdx } }
        : directRem ? { path: directRem.path } : null
      cards.push(makeGreetingCard({ containerPath, kind: 'removed', fromIndex: fIdx, toIndex: null, fromText: fromArr[fIdx], toText: null, restoreTarget }))
    }
    for (const tIdx of added) {
      const directAdd = leafByEntryKey.get(String(tIdx))?.find(c => c.kind === 'added')
      const restoreTarget = canItemRestore
        ? { path: containerPath, item: { op: 'added', kind: 'value', indexTo: tIdx } }
        : directAdd ? { path: directAdd.path } : null
      cards.push(makeGreetingCard({ containerPath, kind: 'added', fromIndex: null, toIndex: tIdx, fromText: null, toText: toArr[tIdx], restoreTarget }))
    }
    cards.sort((a, b) => (a.entry.indexTo ?? a.entry.indexFrom ?? 0) - (b.entry.indexTo ?? b.entry.indexFrom ?? 0))
    return cards
  }

  for (const [entryKey, list] of leafByEntryKey.entries()) {
    const idx = /^\d+$/.test(entryKey) ? Number(entryKey) : 0
    const ch = list[0]
    if (!ch) continue
    const fText = ch.from?.present ? String(ch.from.value ?? '') : null
    const tText = ch.to?.present ? String(ch.to.value ?? '') : null
    cards.push(makeGreetingCard({
      containerPath, kind: ch.kind,
      fromIndex: fText !== null ? idx : null,
      toIndex: tText !== null ? idx : null,
      fromText: fText, toText: tText,
      restoreTarget: { path: ch.path },
    }))
  }
  return cards
}

export function projectEntryCards(changes, { fromBody = null, toBody = null } = {}) {
  const buckets = new Map()
  const out = []
  const ensureBucket = (group, containerPath) => {
    if (!buckets.has(containerPath)) {
      buckets.set(containerPath, { group, containerPath, containerChange: null, leafByEntryKey: new Map(), orderIndex: out.length })
      out.push({ __bucketRef: containerPath })
    }
    return buckets.get(containerPath)
  }

  for (const ch of changes || []) {
    const info = collectionInfoOf(ch.path)
    if (info) {
      if (info.wholeBookPath) {
        const isRemoved = ch.kind === 'removed'
        const bookObj = isRemoved ? ch.from?.value : ch.to?.value
        if (isBranch(bookObj) && isBranch(bookObj.entries)) {
          const b = ensureBucket('worldbook', info.containerPath)
          b.containerChange = {
            path: info.containerPath, kind: ch.kind, group: 'worldbook',
            from: isRemoved ? valueOf(bookObj.entries) : MISSING,
            to: isRemoved ? MISSING : valueOf(bookObj.entries),
          }
          const { entries: _e, ...restMeta } = bookObj
          if (Object.keys(restMeta).length) {
            out.push({
              cardId: ch.path + '#meta', listKind: 'object', group: 'worldbook', kind: ch.kind, path: ch.path,
              label: fieldLabelOf(ch.path, 'worldbook'),
              fields: flattenObjectFields(ch.path, restMeta, ch.kind, [], '', 'worldbook'),
            })
          }
          continue
        }
      } else if (info.entryKey === null) {
        const b = ensureBucket(info.group, info.containerPath)
        b.containerChange = ch
        continue
      } else {
        if (info.wrappedScript) {
          const entryBase = pointerOf(info.containerPath, info.entryKey)
          const rawItem = nodeAt(toBody, entryBase) ?? nodeAt(fromBody, entryBase) ?? (ch.to?.present ? ch.to.value : ch.from?.value)
          if (isBranch(rawItem) && rawItem.type && rawItem.type !== 'script') {
            // 非脚本项退回普通扩展处理
          } else {
            const b = ensureBucket(info.group, info.containerPath)
            if (!b.leafByEntryKey.has(info.entryKey)) b.leafByEntryKey.set(info.entryKey, [])
            b.leafByEntryKey.get(info.entryKey).push(ch)
            continue
          }
        } else {
          const b = ensureBucket(info.group, info.containerPath)
          if (!b.leafByEntryKey.has(info.entryKey)) b.leafByEntryKey.set(info.entryKey, [])
          b.leafByEntryKey.get(info.entryKey).push(ch)
          continue
        }
      }
    }

    // 普通数组（如 /tags 或未知扩展数组）
    const fromIsArr = ch.from?.present && Array.isArray(ch.from.value)
    const toIsArr = ch.to?.present && Array.isArray(ch.to.value)
    if (ch.structural || (fromIsArr && toIsArr) || (fromIsArr && !ch.to?.present) || (!ch.from?.present && toIsArr)) {
      out.push(buildPlainArrayCard(ch))
      continue
    }

    // 整块新增/删除（或类型变为对象）的非集合嵌套对象
    const fromIsObj = ch.from?.present && isBranch(ch.from.value) && !Array.isArray(ch.from.value)
    const toIsObj = ch.to?.present && isBranch(ch.to.value) && !Array.isArray(ch.to.value)
    if ((ch.kind === 'added' && toIsObj) || (ch.kind === 'removed' && fromIsObj)) {
      const targetObj = ch.kind === 'removed' ? ch.from.value : ch.to.value
      const isRemoved = ch.kind === 'removed'
      if (ch.path === '/extensions' || ch.path === '/extensions/tavern_helper') {
        const restObj = { ...targetObj }
        if (ch.path === '/extensions') {
          if (Array.isArray(restObj.regex_scripts)) {
            const b = ensureBucket('regex', '/extensions/regex_scripts')
            b.containerChange = { path: '/extensions/regex_scripts', kind: ch.kind, group: 'regex', from: isRemoved ? valueOf(restObj.regex_scripts) : MISSING, to: isRemoved ? MISSING : valueOf(restObj.regex_scripts) }
            delete restObj.regex_scripts
          }
          if (isBranch(restObj.tavern_helper) && Array.isArray(restObj.tavern_helper.scripts)) {
            const b = ensureBucket('scripts', '/extensions/tavern_helper/scripts')
            b.containerChange = { path: '/extensions/tavern_helper/scripts', kind: ch.kind, group: 'scripts', from: isRemoved ? valueOf(restObj.tavern_helper.scripts) : MISSING, to: isRemoved ? MISSING : valueOf(restObj.tavern_helper.scripts) }
            const { scripts: _sc, ...restTh } = restObj.tavern_helper
            if (Object.keys(restTh).length) restObj.tavern_helper = restTh
            else delete restObj.tavern_helper
          }
          if (Array.isArray(restObj.TavernHelper_scripts)) {
            const scriptItems = restObj.TavernHelper_scripts.filter(x => x?.type === 'script' && isBranch(x?.value))
            const nonScriptItems = restObj.TavernHelper_scripts.filter(x => !(x?.type === 'script' && isBranch(x?.value)))
            if (scriptItems.length) {
              const b = ensureBucket('scripts', '/extensions/TavernHelper_scripts')
              b.containerChange = { path: '/extensions/TavernHelper_scripts', kind: ch.kind, group: 'scripts', from: isRemoved ? valueOf(restObj.TavernHelper_scripts) : MISSING, to: isRemoved ? MISSING : valueOf(restObj.TavernHelper_scripts) }
            }
            if (nonScriptItems.length) restObj.TavernHelper_scripts = nonScriptItems
            else delete restObj.TavernHelper_scripts
          }
          if (Array.isArray(restObj.scripts)) {
            const b = ensureBucket('scripts', '/extensions/scripts')
            b.containerChange = { path: '/extensions/scripts', kind: ch.kind, group: 'scripts', from: isRemoved ? valueOf(restObj.scripts) : MISSING, to: isRemoved ? MISSING : valueOf(restObj.scripts) }
            delete restObj.scripts
          }
        } else if (ch.path === '/extensions/tavern_helper' && Array.isArray(restObj.scripts)) {
          const b = ensureBucket('scripts', '/extensions/tavern_helper/scripts')
          b.containerChange = { path: '/extensions/tavern_helper/scripts', kind: ch.kind, group: 'scripts', from: isRemoved ? valueOf(restObj.scripts) : MISSING, to: isRemoved ? MISSING : valueOf(restObj.scripts) }
          delete restObj.scripts
        }
        if (!Object.keys(restObj).length) continue
        out.push({
          cardId: ch.path + '#object',
          listKind: 'object',
          group: ch.group,
          kind: ch.kind,
          path: ch.path,
          label: fieldLabelOf(ch.path, ch.group),
          restoreTarget: { path: ch.path },
          fields: flattenObjectFields(ch.path, restObj, ch.kind, [], '', ch.group),
        })
        continue
      }
      out.push({
        cardId: ch.path + '#object',
        listKind: 'object',
        group: ch.group,
        kind: ch.kind,
        path: ch.path,
        label: fieldLabelOf(ch.path, ch.group),
        ...(ch.group === 'worldbook' ? {} : { restoreTarget: { path: ch.path } }),
        fields: flattenObjectFields(ch.path, targetObj, ch.kind, [], '', ch.group),
      })
      continue
    }

    // 常规标量改动
    out.push({
      ...ch,
      cardId: ch.path,
      label: fieldLabelOf(ch.path, ch.group),
      ...(ch.group === 'worldbook' ? {} : { restoreTarget: { path: ch.path } }),
    })
  }

  const finalCards = []
  for (const item of out) {
    if (item.__bucketRef) {
      const b = buckets.get(item.__bucketRef)
      const built = b.group === 'greetings'
        ? buildGreetingCollectionCards(b.containerPath, b, { fromBody, toBody })
        : buildNamedCollectionCards(b.group, b.containerPath, b, { fromBody, toBody })
      finalCards.push(...built)
    } else {
      finalCards.push(item)
    }
  }
  return finalCards
}

export function foldEntryCard(card, foldSideFn, foldBytes) {
  if (card.aggregated) {
    const { from, to, fields, ...rest } = card
    return {
      ...rest,
      ...(card.group === 'greetings' ? { from: foldSideFn(from, foldBytes), to: foldSideFn(to, foldBytes) } : {}),
      fields: (fields || []).map(({ rawFrom: _rf, rawTo: _rt, ...f }) => ({
        ...f,
        from: foldSideFn(f.from, foldBytes),
        to: foldSideFn(f.to, foldBytes),
      })),
    }
  }
  if (card.listKind === 'object') {
    return {
      ...card,
      fields: (card.fields || []).map(f => ({
        ...f,
        from: foldSideFn(f.from, foldBytes),
        to: foldSideFn(f.to, foldBytes),
      })),
    }
  }
  if (card.listKind === 'array') {
    const allItems = card.arrayItems || []
    const itemsTotal = Number.isFinite(card.itemsTotal) ? card.itemsTotal : allItems.length
    const inlineItems = allItems.slice(0, 200).map(({ rawText: _rt, fields: itemFields, ...it }) => ({
      ...it,
      ...(itemFields ? {
        fields: itemFields.map(f => ({
          ...f,
          from: foldSideFn(f.from, foldBytes),
          to: foldSideFn(f.to, foldBytes),
        })),
      } : {}),
    }))
    return {
      ...card,
      itemsTotal,
      itemsOmitted: Math.max(0, itemsTotal - inlineItems.length),
      arrayItems: inlineItems,
    }
  }
  return {
    passThrough: true,
    cardId: card.cardId || card.path,
    group: card.group,
    kind: card.kind,
    path: card.path,
  }
}

export function resolveProjectedPair(entryCards, { cardId, path: pointer, fieldPath, raw = false } = {}) {
  const card = cardId
    ? entryCards.find(c => c.cardId === cardId)
    : entryCards.find(c => c.path === pointer || (c.fields || []).some(f => f.path === pointer))
  if (!card) return null
  if (fieldPath || (pointer && card.path !== pointer && (card.fields || []).length)) {
    const f = (card.fields || []).find(item => item.relPath === fieldPath || item.path === fieldPath || item.path === pointer)
    if (f) {
      const from = raw && f.rawFrom ? f.rawFrom : f.from
      const to = raw && f.rawTo ? f.rawTo : f.to
      return { from, to, path: f.path }
    }
  }
  if (card.group === 'greetings' || (!card.aggregated && !card.listKind)) {
    return { from: card.from || MISSING, to: card.to || MISSING, path: card.path }
  }
  if ((card.fields || []).length === 1) {
    const f = card.fields[0]
    const from = raw && f.rawFrom ? f.rawFrom : f.from
    const to = raw && f.rawTo ? f.rawTo : f.to
    return { from, to, path: f.path }
  }
  return null
}

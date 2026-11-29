// 单条目恢复：预览「目标版本 / 当前值 / 目标值 / 覆盖范围」→ expectedRevision 条件写一条 → 追加新记录。
//
// 目标值取自历史记录本身（这条改动的前态），不是重读某个版本再猜索引：记录的 from 就是用户
// 在面板上看到的旧值。定位（数组按语义身份重定位）另用一个原始正文——就是这条记录所在的版本，
// 因为记录的路径下标在那个版本里才有效。
//
// 公开 API 的硬边界（.tmp/tavern-card-diff/api-evidence.md §4.5）：
// - updateCardRaw 底层只接受 20 个 JSON Pointer（card-preparation.js:349）；单条目恒为 1 条，超限不拆批；
// - 单项 value 序列化后上限 2 MB（plugin-api.js MAX_CARD_VALUE），超了整笔拒绝 —— 预览就先说清；
// - data.character_book / data.world_book 一律拒绝写（card-preparation.js:358-360），公开 API 没有
//   世界书写入口 —— 世界书条目恢复明确回 unsupported，不绕 Tavern 内部数据写入。
//
// 并发边界（不夸大）：宿主只提供「同一张卡的写队列内比较 revision」，没有对外部直接写盘的绝对 CAS。
// cardRevision 不随磁盘外部写盘 / 导入 / 另存副本变化（api-evidence §4.3），所以版本令牌相等
// 不等于内容没变。这里在每次写前重读，并无条件核对用户已审阅的值（expect）与语义定位：
// 读与写之间仍有一个无法消除的窗口，插件不声称能做掉它。
import { createHash } from 'node:crypto'

import { bodyOf, diffBodies, identityKeyOf, readIdentityField } from './diff.mjs'
import { collectionInfoOf } from './entry-cards.mjs'
import { applyChanges, deleteAt, pointerOf, setAt, tokensOf } from './pointer.mjs'
import { FOLD_BYTES, PENDING_LIMIT, VALUE_CHUNK, foldSide } from './store.mjs'
import { textDiffOf, textOfValue } from './text.mjs'

// 与 plugin-api.js MAX_CARD_VALUE 同值：宿主按 JSON 序列化字符数判定，这里按同一把尺子提前说。
const MAX_CARD_VALUE = 2 * 1024 * 1024
// 与 plugin-api.js MAX_HANDLER_ARGS 同值：callHost 单次入参的 JSON 序列化字符数上限。
// 预览要保证「确认时把预览原样回传」这件事本身就装得进这条尺子，否则用户点确认只会撞宿主原始报错。
const GROUP_ARG_LIMIT = 256 * 1024
const messageOf = error => String((error && error.message) || error).slice(0, 400)
const has = (node, key) => Object.prototype.hasOwnProperty.call(node, key)
const isBranch = value => value !== null && typeof value === 'object'

const jsonOf = value => {
  try {
    const text = JSON.stringify(value)
    return text === undefined ? String(value) : text
  } catch { return String(value) }
}
/** 大值不塞进 RPC：expect 用内容指纹证明「用户审阅的就是现在这个」。 */
const digestOf = value => createHash('sha1').update(jsonOf(value)).digest('hex')
const sizeOf = value => jsonOf(value).length

/** 覆盖范围 = 这条路径上真正会变的叶位置数；两侧都缺就为零。 */
function coveredOf(here, want) {
  const wrap = side => (side.present ? { v: side.value } : {})
  return diffBodies(wrap(here), wrap(want)).changes.length
}
const same = (left, right) => left.present === right.present
  && (!left.present || JSON.stringify(left.value) === JSON.stringify(right.value))
// 世界书三条兼容路径在底层整类拒绝：这里先给出明确原因，不把宿主的报错当能力。
const WORLD_BOOK = new Set(['character_book', 'world_book', 'worldbook'])
// 整段数组的结构改动不再「一律推给另一票」：单个条目的增删有 1 个指针的写法，本票做；
// 整段覆盖与多条目成组提交仍然不做。
const STRUCTURAL_MESSAGE = '整段数组的结构改动不做整段覆盖：请选中具体条目做单条恢复（重排与整组多条目恢复属于多条目恢复（另一票））'
const MOVED_MESSAGE = '这条只是位置被重排：把位置改回去要整段重排，单条目这里不做'
const WHOLE_ARRAY_MESSAGE = '数组结构改动不支持整段覆盖：只做单条目增删'

/** 正文里的路径当前值；「不存在」与「值是 null」分开说。 */
export function atPointer(root, pointer) {
  let node = root
  for (const token of tokensOf(pointer)) {
    if (Array.isArray(node)) {
      if (!/^\d+$/.test(token) || Number(token) >= node.length) return { present: false }
      node = node[Number(token)]
      continue
    }
    if (!isBranch(node) || !has(node, token)) return { present: false }
    node = node[token]
  }
  return { present: true, value: node }
}

/** 正文路径 → 卡片 raw 路径：v2/v3 包裹层补 /data，裸卡原样。 */
export function rawPointerOf(raw, pointer) {
  return bodyOf(raw) === raw ? pointer : '/data' + pointer
}

const token = value => (value === null || value === undefined ? '' : String(value))

/**
 * 一个数组段按语义身份定位：对象用唯一 uid / id / name，纯字符串数组用内容本身；
 * 没有唯一身份就报歧义，绝不复用旧索引。
 */
function relocate(history, current, index) {
  let key = identityKeyOf(history)
  let seen
  if (key && identityKeyOf(current) === key) {
    seen = item => token(readIdentityField(item, key))
  } else if (history.every(item => typeof item === 'string') && current.every(item => typeof item === 'string')) {
    key = 'value'
    seen = item => item
  } else return { ok: false, code: 'ambiguous' }
  const value = key === 'value' ? history[index] : token(readIdentityField(history[index], key))
  const hits = []
  current.forEach((item, at) => { if (seen(item) === value) hits.push(at) })
  if (hits.length === 1) return { ok: true, to: hits[0], key, value }
  if (!hits.length) return { ok: false, code: 'missing', key, value }
  return { ok: false, code: 'ambiguous', key, value, candidates: hits }
}

/**
 * 把「记录所在版本里的路径」定位到当前卡：数组段逐个按身份重定位，对象段按 key 直走。
 * 返回 { ok:true, path, via } 或 { ok:false, code, at, candidates }。
 * ponytail: 只处理路径上真实出现的数组段；整段数组被替换成对象那种形态变化直接报 moved-shape。
 */
export function locate(historyBody, currentBody, pointer) {
  let history = historyBody
  let current = currentBody
  const via = []
  let out = ''
  for (const name of tokensOf(pointer)) {
    const here = pointerOf(out, name)
    if (Array.isArray(history) !== Array.isArray(current)) return { ok: false, code: 'moved-shape', at: here }
    if (Array.isArray(history)) {
      const from = Number(name)
      if (!/^\d+$/.test(name) || from >= history.length) return { ok: false, code: 'missing', at: here }
      const hit = relocate(history, current, from)
      if (!hit.ok) return { ...hit, at: here, candidates: hit.candidates || null }
      if (hit.to !== from) via.push({ path: here, key: hit.key, value: hit.value, from, to: hit.to })
      out = pointerOf(out, hit.to)
      history = history[from]
      current = current[hit.to]
      continue
    }
    out = here
    history = isBranch(history) && has(history, name) ? history[name] : undefined
    current = isBranch(current) && has(current, name) ? current[name] : undefined
  }
  return { ok: true, path: out, via }
}

function locatedMessage(located) {
  if (located.code === 'ambiguous') {
    return located.candidates?.length
      ? '同一身份在当前数组里出现多次，定位歧义：不按旧索引猜，先手工整理重复标识'
      : '这段数组没有唯一稳定标识（uid / id / name），无法按身份重定位：不按旧索引写'
  }
  if (located.code === 'missing') return '目标条目已经不在当前数组里（要加回来属于新增，本票不做）'
  if (located.code === 'moved-shape') return '路径中途的结构变了（整段被删或换成别的形态），这一条无法定位'
  return '定位失败'
}

/** 这条路径能不能写：先看格式与公开接口边界，再谈值。 */
export function blockOf(pointer) {
  if (pointer === '' || pointer === '/') return { code: 'root', message: '不支持整卡根节点' }
  const tokens = tokensOf(pointer)
  // 裸卡形态下指针自带 /data 前缀；世界书判定看 data 之后的第一段。
  if (WORLD_BOOK.has((tokens[0] === 'data' ? tokens[1] : tokens[0]))) {
    return {
      code: 'unsupported',
      message: '公开接口不支持写回内置世界书条目（updateCardRaw 对 character_book / world_book 一律拒绝），'
        + 'Tavern 没有暴露世界书写入口，本插件也不绕内部数据写',
    }
  }
  return null
}

const arrayAt = (body, pointer) => {
  const found = atPointer(body, pointer)
  return found.present && Array.isArray(found.value) ? found.value : null
}

/** 结构条目里的一条记录（diff.mjs 的 items）带语义身份：对象数组是那个键，纯字符串数组是内容。 */
function identityOf(item) {
  const identity = item?.identity
  if (!identity || typeof identity.kind !== 'string' || !('value' in identity)) return null
  return identity
}

function hitsOf(array, identity) {
  const hits = []
  array.forEach((value, index) => {
    if (identity.kind === 'value') { if (jsonOf(value) === jsonOf(identity.value)) hits.push(index); return }
    const fieldVal = readIdentityField(value, identity.kind)
    if (fieldVal !== undefined && fieldVal !== null && token(fieldVal) === String(identity.value)) hits.push(index)
  })
  return hits
}

/** 这组数组能用哪个键当身份：与 diff.mjs 的 identityKeyOf 同一规则（这里只判「有没有」）。 */
function identityKindOf(array) {
  const key = identityKeyOf(array)
  if (key) return key
  return array.every(item => typeof item === 'string') ? 'value' : null
}

/** 同一条记录里第 index 条的语义身份；纯字符串数组用内容本身。 */
function identityAt(array, index, identity) {
  if (!identity?.kind) return null
  const value = array[index]
  if (identity.kind === 'value') return { kind: 'value', value }
  const fieldVal = readIdentityField(value, identity.kind)
  if (fieldVal !== undefined && fieldVal !== null && fieldVal !== '') return { kind: identity.kind, value: token(fieldVal) }
  return null
}

const arrayOf = side => (side?.present && Array.isArray(side.value) ? side.value : null)

function parentObjectExists(body, pointer) {
  const tokens = tokensOf(pointer)
  if (tokens.length <= 1) return isBranch(body) && !Array.isArray(body)
  const parentPath = tokens.slice(0, -1).reduce((acc, seg) => pointerOf(acc, seg), '')
  const found = atPointer(body, parentPath)
  return found.present && isBranch(found.value) && !Array.isArray(found.value)
}

/**
 * 结构条目里被选中的「单个条目」：1 个指针能做的只有两种。
 * - 恢复新增：按身份在当前数组里找到它，删掉；
 * - 恢复删除：把它追加回当前数组末尾（set /数组/-）；原位不是末尾时如实说明只补到末尾——
 *   中间插入要整段重排，那是多条目恢复。
 * 旧下标只用来在记录自己的数组里取回那一条，绝不拿去写当前卡；身份歧义一律零写。
 */
function structuralPlan(change, now, pointer, item) {
  if (!item || typeof item !== 'object') return { ok: false, code: 'structural', message: STRUCTURAL_MESSAGE }
  const currentNode = atPointer(now.body, pointer)
  const current = currentNode.present && Array.isArray(currentNode.value) ? currentNode.value : null
  if (!current) {
    if (!currentNode.present && item.op === 'added') {
      return { ok: true, action: 'none', message: '目标数组已经不在当前卡里（已恢复或被删掉），没有写入' }
    }
    if (!currentNode.present && item.op === 'removed' && parentObjectExists(now.body, pointer)) {
      const record = arrayOf(change.from)
      const index = item.indexFrom
      if (!record || !Number.isInteger(index) || index < 0 || index >= record.length) {
        return { ok: false, code: 'unknown-target', message: '这条结构记录的条目下标对不上记录里的数组' }
      }
      const value = record[index]
      const rawPath = rawPointerOf(now.raw, pointer)
      return {
        ok: true, action: 'set', initContainer: true,
        bodyPath: pointerOf(pointer, 0), rawPath,
        expectedPath: pointer, expectSide: { present: false },
        ops: [{ op: 'set', path: rawPath, value: [value], initArray: true }],
        intended: applyChanges(now.body, [{ path: pointer, to: { present: true, value: [value] } }]),
        current: { present: false }, target: { present: true, value },
        covered: 1,
        via: index === 0 ? [] : [{ path: pointer, key: identityKindOf(record) || 'index', value: '', from: index, to: 0 }],
      }
    }
    return { ok: false, code: 'missing', message: '目标数组已经不在当前卡里（整段被删或换了形态）' }
  }
  if (item.op === 'changed') {
    const recFrom = arrayOf(change.from)
    const recTo = arrayOf(change.to)
    const idxFrom = item.indexFrom
    const idxTo = item.indexTo
    if (!recFrom || !recTo || !Number.isInteger(idxFrom) || idxFrom < 0 || idxFrom >= recFrom.length || !Number.isInteger(idxTo) || idxTo < 0 || idxTo >= recTo.length) {
      return { ok: false, code: 'unknown-target', message: '这条结构修改记录的条目下标对不上记录里的数组' }
    }
    const kind = identityKindOf(recTo) || identityKindOf(recFrom)
    const idTo = kind ? identityAt(recTo, idxTo, { kind }) : null
    const idFrom = kind ? identityAt(recFrom, idxFrom, { kind }) : null
    if (!idTo) return { ok: false, code: 'ambiguous', message: '这段数组没有唯一稳定标识，无法按身份定位：不按旧索引写' }
    const wantVal = recFrom[idxFrom]
    const hits = hitsOf(current, idTo)
    if (!hits.length) {
      if (idFrom && hitsOf(current, idFrom).length === 1) {
        return { ok: true, action: 'none', current: { present: true, value: wantVal }, target: { present: true, value: wantVal }, covered: 0, message: '当前值已经是这条改动的旧值，没有可写的改动' }
      }
      return { ok: false, code: 'missing', message: '目标条目已经不在当前数组里，无法按原身份定位写回' }
    }
    if (hits.length > 1) return { ok: false, code: 'ambiguous', message: '同一身份在当前数组里出现多次，定位歧义：先手工整理重复标识再恢复' }
    const at = hits[0]
    const curVal = current[at]
    if (jsonOf(curVal) === jsonOf(wantVal)) {
      return { ok: true, action: 'none', current: { present: true, value: curVal }, target: { present: true, value: wantVal }, covered: 0, message: '当前值已经是这条改动的旧值，没有可写的改动' }
    }
    const bodyPath = pointerOf(pointer, at)
    const rawPath = rawPointerOf(now.raw, bodyPath)
    const nextArray = current.slice()
    nextArray[at] = wantVal
    return {
      ok: true, action: 'set',
      bodyPath, rawPath,
      expectedPath: bodyPath, expectSide: { present: true, value: curVal },
      ops: [{ op: 'set', path: rawPath, value: wantVal }],
      intended: applyChanges(now.body, [{ path: pointer, to: { present: true, value: nextArray } }]),
      current: { present: true, value: curVal }, target: { present: true, value: wantVal },
      covered: 1,
      via: at === idxTo ? [] : [{ path: pointer, key: idTo.kind, value: idTo.value, from: idxTo, to: at }],
    }
  }
  if (item.op !== 'added' && item.op !== 'removed') {
    return { ok: false, code: 'structural', message: item.op === 'moved' ? MOVED_MESSAGE : WHOLE_ARRAY_MESSAGE }
  }
  // 记录自己的两侧数组：added 的下标属于 to，removed 的下标属于 from。
  const record = arrayOf(item.op === 'added' ? change.to : change.from)
  const index = item.op === 'added' ? item.indexTo : item.indexFrom
  if (!record || !Number.isInteger(index) || index < 0 || index >= record.length) {
    return { ok: false, code: 'unknown-target', message: '这条结构记录的条目下标对不上记录里的数组' }
  }
  // 身份值可以从记录自己的数组里取回：客户端回传的条目是紧凑形态（只带 kind 与下标），
  // 不把整段条目内容（可能几十万字符）再塞进 callHost 的 256 KB 入参里。
  const identity = identityOf(item) || identityAt(record, index, { kind: identityKindOf(record) })
  if (!identity) {
    return { ok: false, code: 'ambiguous', message: '这段数组没有唯一稳定标识（uid / id / name），无法按身份定位：不按旧索引写' }
  }
  const reviewed = current.slice()
  const expectSide = { present: true, value: reviewed }

  if (item.op === 'added') {
    const hits = hitsOf(current, identity)
    if (!hits.length) return { ok: true, action: 'none', message: '这条新增条目已经不在当前数组里（已恢复或被人删掉），没有写入' }
    if (hits.length > 1) {
      return { ok: false, code: 'ambiguous', message: '同一身份在当前数组里出现多次，定位歧义：先手工整理重复标识再恢复' }
    }
    const at = hits[0]
    const value = current[at]
    const nextArray = current.slice()
    nextArray.splice(at, 1)
    return {
      ok: true, action: 'delete',
      bodyPath: pointerOf(pointer, at), rawPath: rawPointerOf(now.raw, pointerOf(pointer, at)),
      expectedPath: pointer, expectSide,
      ops: [{ op: 'delete', path: rawPointerOf(now.raw, pointerOf(pointer, at)) }],
      intended: applyChanges(now.body, [{ path: pointer, to: { present: true, value: nextArray } }]),
      current: { present: true, value }, target: { present: false },
      covered: 1,
      via: at === item.indexTo ? [] : [{ path: pointer, key: identity.kind, value: identity.value, from: item.indexTo, to: at }],
    }
  }

  const value = record[index]
  // 当前数组里已经有同一身份：分不清要补的是哪一条，直接拒绝（那可能就是同一个条目）。
  if (hitsOf(current, identity).length) {
    return { ok: false, code: 'ambiguous', message: '同一身份在当前数组里已经存在：分不清哪一条是这次要补回的，先手工整理重复标识' }
  }
  // 左邻还在当前末尾的后面一位，追加才算原位。
  let appendExact = current.length === 0
  for (let left = index - 1; left >= 0; left -= 1) {
    const neighbour = identityAt(record, left, identity)
    if (!neighbour) continue
    const hits = hitsOf(current, neighbour)
    if (hits.length > 1) return { ok: false, code: 'ambiguous', message: '左邻条目在当前数组里有多个同身份项，定位歧义：不按旧索引猜' }
    if (hits.length === 1) { appendExact = hits[0] + 1 === current.length; break }
  }
  const at = current.length
  const nextArray = current.concat([value])
  return {
    ok: true, action: 'set',
    bodyPath: pointerOf(pointer, at), rawPath: rawPointerOf(now.raw, pointerOf(pointer, '-')),
    expectedPath: pointer, expectSide,
    ops: [{ op: 'set', path: rawPointerOf(now.raw, pointerOf(pointer, '-')), value }],
    intended: applyChanges(now.body, [{ path: pointer, to: { present: true, value: nextArray } }]),
    current: { present: false }, target: { present: true, value },
    covered: 1,
    // 追加位置如实报出来：不是原位时，用户看到的是「补到末尾」而不是「原位复位」。
    via: appendExact ? [] : [{ path: pointer, key: identity.kind, value: identity.value, from: index, to: at }],
    note: appendExact ? '' : '补回数组末尾：1 个指针只能追加，原位顺序需要整段重排（多条目恢复）',
  }
}

/** 单条目（非结构）的写入计划：定位 → 当前值 → 动作。 */
function leafPlan(originBody, now, pointer, want) {
  const located = locate(originBody, now.body, pointer)
  if (!located.ok) {
    return { ok: false, code: located.code, message: locatedMessage(located), candidates: located.candidates || null, at: located.at || null }
  }
  const here = atPointer(now.body, located.path)
  const action = same(want, here) ? 'none' : want.present ? 'set' : 'delete'
  // 终态是我们自己算的：路径上层的容器被别人整段删掉时，硬算会试图重建结构（真实 API 会自动补对象），
  // 那是替用户改结构，不是恢复一个值 —— 直接说清这条无法写回。
  let intended = null
  if (action !== 'none') {
    try { intended = applyChanges(now.body, [{ path: located.path, to: want }] ) } catch {
      return {
        ok: false, code: 'missing',
        message: '路径上层的容器已经不在当前卡里（整段被删或换了形态）：这一条无法按原位置写回，也不自动重建结构',
      }
    }
  }
  return {
    ok: true, action, current: here, target: want, covered: coveredOf(here, want),
    bodyPath: located.path, rawPath: rawPointerOf(now.raw, located.path), via: located.via,
    expectedPath: located.path,
    expectSide: here,
    ops: [want.present
      ? { op: 'set', path: rawPointerOf(now.raw, located.path), value: want.value }
      : { op: 'delete', path: rawPointerOf(now.raw, located.path) }],
    // noop 不需要终态：那条路径现在本来就不存在，硬算反而会撞「删除不存在的键」。
    intended,
  }
}

/**
 * @param {object} options
 * @param {object} options.tavern Tavern 公开卡库能力
 * @param {object} options.store 历史存储
 * @param {object} options.collector 采集器（提供 flushCard / run）
 */
export function createRestore({ tavern, store, collector }) {
  async function shot(card) {
    const revision = await tavern.cardRevision({ card })
    const raw = await tavern.readCardRaw({ card })
    return { revision, raw, body: bodyOf(raw) }
  }

  function pickOriginForPointer(fromShot, toShot, pointer) {
    if (!fromShot) return toShot
    if (!toShot) return fromShot
    if (!atPointer(toShot.body, pointer).present && atPointer(fromShot.body, pointer).present) return fromShot
    return toShot
  }

  const isEntrySubProp = pointer => {
    const info = collectionInfoOf(pointer)
    return Boolean(info && info.entryKey !== null && info.subTokens.length >= 1)
  }
  const hasArraySide = change => Array.isArray(change?.from?.value) || Array.isArray(change?.to?.value)
  const useStructural = (change, pointer, item) => Boolean((change?.structural && (item || !isEntrySubProp(pointer))) || (item && hasArraySide(change)))

  /** 目标值与定位基准：支持单条历史记录 seq 或同卡版本对 versions。 */
  function targetOf(card, seq, pointer, versions = null) {
    if (versions && typeof versions === 'object') {
      const from = Math.trunc(Number(versions.from))
      const to = Math.trunc(Number(versions.to))
      if (!Number.isInteger(from) || !Number.isInteger(to)) throw new Error('versions 需要 from 与 to 两个版本号')
      if (from === to) throw new Error('两个版本相同，没有可恢复的差异')
      const { change } = store.comparePair(card, { from, to, path: pointer, raw: true })
      const fromShot = store.bodyAt(card, from)
      const toShot = store.bodyAt(card, to)
      const chosen = pickOriginForPointer(fromShot, toShot, pointer)
      return { change, want: change.from || { present: false }, origin: { ...chosen, complete: fromShot.complete !== false && toShot.complete !== false } }
    }
    const { change } = store.changePair(card, { seq, path: pointer, raw: true })
    const origin = store.bodyAt(card, seq)
    return { change, want: change.from || { present: false }, origin }
  }

  /** 用户审阅的那一侧怎么证明没变：小值带原值，大值带指纹，两侧都不冒充「我知道全文」。 */
  const expectOf = (path, side) => {
    if (!side?.present) return { path, present: false }
    const size = sizeOf(side.value)
    return size > FOLD_BYTES
      ? { path, present: true, digest: digestOf(side.value) }
      : { path, present: true, value: side.value }
  }

  function tooLarge(want) {
    if (!want.present || sizeOf(want.value) <= MAX_CARD_VALUE) return null
    return {
      code: 'too-large',
      message: '目标值序列化后 ' + sizeOf(want.value) + ' 字符，超过宿主单项上限 2 MB（' + MAX_CARD_VALUE
        + ' 字符，plugin-api.js MAX_CARD_VALUE）：这条不能通过 updateCardRaw 写回，卡一个字节也没动',
    }
  }

  async function preview(card, { seq, versions, path: pointer, item, offset, settled } = {}) {
    if (!card) throw new Error('需要 card')
    if (!pointer) throw new Error('需要 path')
    if (!settled) await collector.flushCard(card)
    const normVersions = versions && typeof versions === 'object'
      ? { from: Math.trunc(Number(versions.from)), to: Math.trunc(Number(versions.to)) }
      : null
    const blank = {
      card, seq: normVersions ? null : seq, ...(normVersions ? { versions: normVersions } : {}), path: pointer, action: 'none', expectedRevision: null,
      located: null, via: [], candidates: null, at: null, expect: null,
      current: { present: false }, target: { present: false },
      covered: { changes: 0 }, diff: { rows: [], windowed: false, next: null },
      writable: { ok: false, code: 'unknown', message: '' },
    }
    // 只读状态是全局能力边界，先判：未来格式的索引根本没加载，谈不上「这条记录是什么」。
    if (await store.settleFormat()) return { ...blank, writable: { ok: false, code: 'frozen', message: '索引是未来格式，历史只读，不写回' } }
    // 再读目标值：能不能写另说，用户至少要先看到「这条记录当时是什么」。
    let picked
    try { picked = targetOf(card, seq, pointer, versions) } catch (error) {
      return { ...blank, writable: { ok: false, code: 'unknown-target', message: messageOf(error) } }
    }
    const want = picked.want
    const view = { ...blank, target: foldSide(want) }
    const blocked = blockOf(pointer)
    if (blocked) return { ...view, writable: { ok: false, ...blocked } }
    if (picked.origin.complete === false) {
      return { ...view, writable: { ok: false, code: 'incomplete', message: '这条记录途经旧格式残缺条目，正文不可确定' } }
    }
    let now
    try { now = await shot(card) } catch (error) {
      return { ...view, writable: { ok: false, code: 'missing-card', message: '读不到当前卡：' + messageOf(error) } }
    }
    const structural = useStructural(picked.change, pointer, item)
    const plan = structural
      ? structuralPlan(picked.change, now, pointer, item)
      : leafPlan(picked.origin.body, now, pointer, want)
    if (!plan.ok) {
      return {
        ...view,
        action: 'none',
        expectedRevision: now.revision,
        candidates: plan.candidates || null,
        at: plan.at || null,
        writable: { ok: false, code: plan.code, message: plan.message },
      }
    }
    const diff = textDiffOf(plan.current.present ? textOfValue(plan.current.value) : '',
      plan.target.present ? textOfValue(plan.target.value) : '', { offset })
    const large = plan.action === 'set' ? tooLarge(plan.target) : null
    const writable = plan.action === 'none'
      ? { ok: false, code: 'noop', message: plan.message || '当前值已经是这条改动的旧值，没有可写的改动' }
      : large
        ? { ok: false, ...large }
        : { ok: true, code: 'ok', message: '' }
    return {
      ...view,
      action: plan.action,
      expectedRevision: now.revision,
      located: { path: plan.bodyPath, rawPath: plan.rawPath },
      via: plan.via || [],
      note: plan.note || '',
      expect: expectOf(plan.expectedPath, plan.expectSide),
      current: foldSide(plan.current),
      target: foldSide(plan.target),
      covered: { changes: plan.covered },
      diff: { rows: diff.rows, windowed: diff.windowed, next: diff.next },
      writable,
    }
  }

  /** 预览里被折叠的大值按块读回：与 card-diff:value 同一套形状。 */
  async function value(card, { seq, versions, path: pointer, item, side, offset } = {}) {
    if (!card) throw new Error('需要 card')
    if (!pointer) throw new Error('需要 path')
    const picked = targetOf(card, seq, pointer, versions)
    let found
    if (useStructural(picked.change, pointer, item)) {
      const now = await shot(card)
      const plan = structuralPlan(picked.change, now, pointer, item)
      if (!plan.ok) return { present: false, text: '', next: null, total: 0, json: false }
      found = side === 'target' ? plan.target : plan.current
    } else if (side === 'target') found = picked.want
    else {
      const now = await shot(card)
      const located = locate(picked.origin.body, now.body, pointer)
      found = atPointer(now.body, located.ok ? located.path : pointer)
    }
    if (!found?.present) return { present: false, text: '', next: null, total: 0, json: false }
    const text = textOfValue(found.value)
    const start = Math.min(text.length, Math.max(0, Math.floor(Number(offset) || 0)))
    const end = Math.min(text.length, start + VALUE_CHUNK)
    return { present: true, text: text.slice(start, end), next: end < text.length ? end : null, total: text.length, json: typeof found.value !== 'string' }
  }

  /** 预览之后、写回之前别人改过的内容先补一条观察记录：恢复记录只描述自己那次写入。 */
  async function settlePrior(card, before) {
    const prior = store.state(card)
    if (!prior?.body) return null
    const { changes } = diffBodies(prior.body, before.body)
    if (!changes.length) return null
    const entry = await store.append(card, {
      changes, revision: before.revision, notifications: 0, unstable: true,
      body: before.body, from: prior.body, origin: 'observe',
    })
    return entry.seq
  }

  /** 冲突不该静默吞掉：回一份当前状态的预览，让用户看着新差异再决定。 */
  async function conflict(card, seq, pointer, item, code, message, versions = null) {
    let fresh = null
    try { fresh = await preview(card, { seq, versions, path: pointer, item, settled: true }) } catch (error) { fresh = null }
    return { ok: false, changed: false, code, message, preview: fresh }
  }

  /**
   * 已审阅状态是否还在：路径、存在性、值三者都相同才允许静默重试。
   * 大值折叠后拿不到原值就带指纹；两样都没有就是证明不了，一律不放行。
   */
  function matches(expect, path, current) {
    if (!expect || typeof expect !== 'object') return false
    if (expect.path !== path) return false
    if (Boolean(expect.present) !== Boolean(current.present)) return false
    if (!expect.present) return true
    if (!current.present) return false
    if (typeof expect.digest === 'string') return digestOf(current.value) === expect.digest
    if (!('value' in expect)) return false
    return jsonOf(expect.value) === jsonOf(current.value)
  }

  async function apply(card, { seq, versions, path: pointer, item, expectedRevision, expect } = {}) {
    if (!card) throw new Error('需要 card')
    if (!pointer) throw new Error('需要 path')
    // 写卡之前先确认格式：状态未知时重读一次索引，未来格式一律不写回（写卡也是写，卡一个字节都不许动）。
    if (await store.settleFormat()) return { ok: false, changed: false, code: 'frozen', message: '索引是未来格式，历史只读，不写回' }
    const blocked = blockOf(pointer)
    if (blocked) return { ok: false, changed: false, ...blocked }
    if (!Number.isInteger(expectedRevision)) throw new Error('需要 expectedRevision：恢复只做条件写，不做无条件覆盖')
    // 没有「已审阅的值」就没法核对；条件令牌只覆盖 Tavern 内的保存，不能当内容指纹用。
    if (!expect || typeof expect !== 'object') throw new Error('需要 expect：恢复必须带上预览给出的已审阅值（或指纹）')
    await collector.flushCard(card)
    // 写入与追加记录进同一条按卡串行的队列：并发的读前冲刷不会插到两者之间去重复记账。
    return await collector.run(card, async () => {
      let picked
      try { picked = targetOf(card, seq, pointer, versions) } catch (error) {
        return { ok: false, changed: false, code: 'unknown-target', message: messageOf(error) }
      }
      const normVersions = versions && typeof versions === 'object'
        ? { from: Math.trunc(Number(versions.from)), to: Math.trunc(Number(versions.to)) }
        : null
      // 结构改动不选具体条目：说清「不做整段覆盖」，这不是「忘了带参数」。
      const isStruct = useStructural(picked.change, pointer, item)
      if (isStruct && !item) {
        return { ok: false, changed: false, code: 'structural', message: STRUCTURAL_MESSAGE }
      }
      if (picked.origin.complete === false) {
        return { ok: false, changed: false, code: 'incomplete', message: '这条记录途经旧格式残缺条目，正文不可确定' }
      }
      let expected = expectedRevision
      let attempts = 0
      for (let guard = 0; guard < 4; guard += 1) {
        let now
        try { now = await shot(card) } catch (error) {
          return { ok: false, changed: false, code: 'missing-card', message: '读不到当前卡：' + messageOf(error) }
        }
        const plan = isStruct
          ? structuralPlan(picked.change, now, pointer, item)
          : leafPlan(picked.origin.body, now, pointer, picked.want)
        if (!plan.ok) {
          return { ok: false, changed: false, code: plan.code, message: plan.message, candidates: plan.candidates || null }
        }
        if (plan.action === 'none') {
          return { ok: true, changed: false, action: 'none', revision: now.revision, message: plan.message || '当前值已经是这条改动的旧值，没有写入' }
        }
        // 一个指针的单项上限按真实 API 的序列化字节先算：写下去才失败是把错误推给用户。
        const tooBig = plan.action === 'set' ? tooLarge(plan.target) : null
        if (tooBig) return { ok: false, changed: false, ...tooBig }
        // 写前无条件核对：版本令牌相等不代表内容没变（外部直接写盘、导入、副本都不 bump）。
        if (!matches(expect, plan.expectedPath, plan.expectSide)) {
          if (now.revision === expected) {
            return await conflict(card, seq, pointer, item, 'unreviewed',
              '所选条目在预览之后被改过（版本令牌没变，内容变了，例如外部直接写盘）：请按下面的新差异确认', normVersions)
          }
          return await conflict(card, seq, pointer, item, 'same-entry', '所选条目被并发改动：请按下面的新差异确认后再写', normVersions)
        }
        // 首次冲突只有在「所选条目值与定位都还等于已审阅状态」时才静默重试一次。
        if (now.revision !== expected) {
          if (attempts > 0) return await conflict(card, seq, pointer, item, 'again', '再次冲突：请按下面的新差异确认后再写', normVersions)
          attempts += 1
          expected = now.revision
        }
        try {
          const result = await tavern.updateCardRaw({ card, operations: plan.ops, expectedRevision: now.revision })
          if (!result?.changed) {
            return { ok: true, changed: false, action: 'none', revision: result?.revision ?? now.revision, message: '宿主判定内容未变，没有写入' }
          }
          const after = await shot(card)
          // 写后到再读之间别人的写入不能算进这次恢复：先按「我们自己那一步会造成什么」定出终态，
          // 剩下的差异单独记一条观察。公开 API 没有事务边界与写入回执，所以这里只说「窗口内另有变化」，
          // 不声称那是谁写的——预测不到的变化也可能来自宿主自己的规范化。
          const own = plan.intended ? diffBodies(now.body, plan.intended).changes : diffBodies(now.body, after.body).changes
          const extra = diffBodies(plan.intended, after.body).changes
          const settled = { body: extra.length ? plan.intended : after.body, revision: result.revision }
          const restoreMeta = {
            seq: normVersions ? normVersions.from : seq,
            ...(normVersions ? { versions: normVersions } : {}),
            path: pointer, action: plan.action, revision: result.revision,
            item: isStruct ? { op: item.op, index: item.indexTo ?? item.indexFrom } : null,
            observed: extra.length ? 'mixed' : 'exact', observedChanges: extra.length,
          }
          // 卡已经改了，记账是另一件事：记账失败不能倒回去把这次写入报成失败。
          try {
            const prior = await settlePrior(card, now)
            restoreMeta.prior = prior
            const entry = await store.append(card, {
              changes: own.length ? own : diffBodies(now.body, after.body).changes,
              revision: result.revision, notifications: 0, unstable: false,
              body: settled.body, from: now.body, origin: 'restore', restore: restoreMeta,
            })
            // 窗口内别人的改动不丢：单列一条观察记录，来源不冒充恢复。
            let observedSeq = null
            if (extra.length) {
              const observe = await store.append(card, {
                changes: extra, revision: after.revision, notifications: 0, unstable: true,
                body: after.body, from: plan.intended, origin: 'observe',
              })
              observedSeq = observe.seq
            }
            return {
              ok: true, changed: true, action: plan.action,
              revision: after.revision,
              entry: { seq: entry.seq, at: entry.at, changes: entry.changes.length },
              observed: extra.length ? 'mixed' : 'exact',
              observedSeq,
            }
          } catch (bookError) {
            // 写回成功但记账没落盘：这次改动进待写队列，等磁盘恢复后按序补写。
            // 不给假序号，也不把「卡已改」说成「写回失败」。
            store.fail('append', bookError)
            store.queue(card, settled, { notifications: 0, unstable: false, origin: 'restore', restore: restoreMeta })
            return {
              ok: true, changed: true, action: plan.action,
              revision: after.revision, entry: null, observed: restoreMeta.observed,
              pendingNotice: '卡已写回，但这条记录还没落盘（已进待写队列，上限 ' + PENDING_LIMIT + ' 条）'
                + '：磁盘恢复后按序补写，补写前它不算历史。原因：' + messageOf(bookError),
            }
          }
        } catch (error) {
          if (error?.code === 'TAVERN_PLUGIN_NOT_FOUND') {
            return { ok: false, changed: false, code: 'missing-card', message: '卡片已不在卡库里：' + messageOf(error) }
          }
          if (error?.code !== 'REVISION_CONFLICT' && error?.code !== 'TAVERN_PLUGIN_REVISION_CONFLICT') {
            return { ok: false, changed: false, code: 'write-failed', message: '写回失败：' + messageOf(error) }
          }
          if (attempts > 0) return await conflict(card, seq, pointer, item, 'again', '再次冲突：请按下面的新差异确认后再写', normVersions)
          attempts += 1
          let reread
          try { reread = await shot(card) } catch (problem) {
            return { ok: false, changed: false, code: 'missing-card', message: '读不到当前卡：' + messageOf(problem) }
          }
          const again = isStruct
            ? structuralPlan(picked.change, reread, pointer, item)
            : leafPlan(picked.origin.body, reread, pointer, picked.want)
          // 重读后连定位都不成立了（数组被改成重复标识等）：说真实原因，不当成「同条目被改」。
          if (!again.ok) return await conflict(card, seq, pointer, item, again.code, again.message, normVersions)
          if (!matches(expect, again.expectedPath, again.expectSide)) {
            return await conflict(card, seq, pointer, item, 'same-entry', '所选条目被并发改动：请按下面的新差异确认后再写', normVersions)
          }
          expected = reread.revision
        }
      }
      return { ok: false, changed: false, code: 'unstable', message: '恢复没有收敛：这张卡一直在被并发改动' }
    })
  }

  // ---------------------------------------------------------------- 成组恢复（票 05）
  //
  // 一次 updateCardRaw 提交整组：真实底层只接受 20 个 JSON Pointer（card-preparation.js
  // applyRawOperations），单项值 ≤ 2 MB（plugin-api.js MAX_CARD_VALUE）。超限整组停下、不拆批——
  // 拆成多批就变成「可能部分成功」，那不是原子恢复。
  const GROUP_LIMIT = 20
  // 成组预览单侧内联上限：20 条一起回，不让一份返回值顶到 4 MB；更大的值经 restore-value 分块读。
  const GROUP_FOLD = 4 * 1024

  /** 成组时「已审阅值」按更小的内联上限走：20 条的 expect 也必须装进 callHost 的 256 KB。 */
  const groupExpectOf = (path, side) => {
    if (!side?.present) return { path, present: false }
    const size = sizeOf(side.value)
    return size > GROUP_FOLD
      ? { path, present: true, digest: digestOf(side.value) }
      : { path, present: true, value: side.value }
  }

  /**
   * 选中项的目标从哪来：
   * - 历史记录（侧栏）：这条记录自己的前态；
   * - 一对版本（全屏两版对比）：这个路径在「旧版本」里的值。
   * 两者都只读宿主自己算出的正文，客户端送来的只有「哪条记录 / 哪一对版本 + 哪个路径」。
   */
  function targetOfEntry(card, entry) {
    return targetOf(card, entry.seq, entry.path, entry.versions || null)
  }

  /** 一条选中项在当前卡上的计划：定位、动作、单项上限都在这里判完。 */
  function planOfEntry(card, entry, now) {
    const picked = targetOfEntry(card, entry)
    if (picked.origin.complete === false) {
      return { ok: false, code: 'incomplete', message: '这条记录途经旧格式残缺条目，正文不可确定' }
    }
    const plan = useStructural(picked.change, entry.path, entry.item)
      ? structuralPlan(picked.change, now, entry.path, entry.item)
      : leafPlan(picked.origin.body, now, entry.path, picked.want)
    if (!plan.ok) {
      return { ok: false, code: plan.code, message: plan.message, candidates: plan.candidates || null }
    }
    const large = plan.action === 'set' ? tooLarge(plan.target) : null
    if (large) return { ok: false, ...large }
    return { ok: true, entry, picked, plan }
  }

  /**
   * 组装整组：重叠判定看**真正要写的指针**（不是记录路径），上限与顺序也在这一层定。
   *
   * 重叠按 JSON Pointer **段**判，不做字符串前缀：/x 与 /xy 是两回事，/flags 才是 /flags/level 的父。
   * 两条记录各写一次同一位置时只有三种结局：
   * - 完全同一指针、同 op 同值（或都是 delete）→ 去重成一次写；
   * - 完全同一指针、目标不同 → 明确报冲突：一次写得只有一个值，先取消其中一条；
   * - 父子（一个指针是另一个的严格祖先）→ 谁先谁后都不安全：
   *     子在前时父的 set/delete 会把子那次写入整个盖掉（真实宿主 child-set→parent-set 只留父值、
   *     parent-delete 会替用户重建外层对象），父在前时子写入会撞「路径父级不是对象」。
   *     所以整组拒绝，并说清是哪两条、为什么顺序都救不了——不静默吞写，也不替用户造结构。
   *   （父 delete + 子 delete 例外：父已经删掉整棵子树，子的删除是空操作，安全去重。）
   * 数组追加（set /数组/-）永远是独立追加：同数组两条追加互不覆盖，同内容也不许并成一条。
   * 顺序：先 set（下标都按当前数组算），再按数字倒序 delete——同一数组里先删会把后面的下标顶掉。
   */
  const tokensOfOp = op => tokensOf(op.path)
  const isAppendOp = op => op.op === 'set' && op.path.endsWith('/-')
  const isStrictPrefix = (short, long) => {
    const left = tokensOfOp(short)
    const right = tokensOfOp(long)
    if (!left.length || left.length >= right.length) return false
    return left.every((token, index) => token === right[index])
  }

  function assemble(nodes) {
    const writes = nodes.filter(node => node.plan.action !== 'none')
    const flat = []
    for (const node of writes) {
      for (const op of node.plan.ops) flat.push({ op, node })
    }
    const unique = []
    for (const item of flat) {
      const twin = unique.find(other => other.op.path === item.op.path)
      if (twin) {
        // 同一位置的两条追加不是覆盖：两条都留着，各自 push 一次。
        if (isAppendOp(item.op) && isAppendOp(twin.op)) { unique.push(item); continue }
        // 同一缺失容器初始化补回多条被删项：合并成单次数组创建。
        if (item.op.initArray && twin.op.initArray && Array.isArray(twin.op.value) && Array.isArray(item.op.value)) {
          twin.op = { ...twin.op, value: [...twin.op.value, ...item.op.value] }
          twin.extraNodes = [...(twin.extraNodes || []), item.node]
          continue
        }
        const sameOp = twin.op.op === item.op.op
        const sameValue = sameOp && (item.op.op === 'delete' || jsonOf(twin.op.value) === jsonOf(item.op.value))
        if (!sameValue) {
          return {
            ok: false, code: 'overlap',
            message: '同一个位置 ' + item.op.path + ' 被选中两次且目标不同（' + labelOfEntry(twin.node.entry) + ' '
              + twin.op.op + ' 与 ' + labelOfEntry(item.node.entry) + ' ' + item.op.op + '）：'
              + '一次写得只有一个值，请先取消其中一条',
          }
        }
        // 同值去重：留下先出现的那条，另一条只算「同一条目的重复勾选」，不再多写一次。
        continue
      }
      // 父子判定必须在这里做：写下去之后被盖掉是静默丢写，宿主要么吞掉子写入，要么替用户重建结构。
      const parent = unique.find(other => isStrictPrefix(other.op, item.op))
        || unique.find(other => isStrictPrefix(item.op, other.op))
      if (parent) {
        const parentIsNew = isStrictPrefix(parent.op, item.op)
        const outer = parentIsNew ? parent : item
        const inner = parentIsNew ? item : parent
        if (outer.op.op === 'delete' && inner.op.op === 'delete') {
          // 父删掉整棵子树，子删除是空操作：安全去重，不写这一条，也不报冲突。
          continue
        }
        return {
          ok: false, code: 'overlap',
          message: '选了父子重叠的两条：' + outer.op.path + '（' + outer.op.op + '，来自 ' + labelOfEntry(outer.node.entry)
            + '）包含 ' + inner.op.path + '（' + inner.op.op + '，来自 ' + labelOfEntry(inner.node.entry) + '）。'
            + '无论谁先谁后都不安全：子写入会被父的整段写入盖掉，或父删除会把子那一步变成替用户重建结构。'
            + '一次写只有一个结果，请先取消其中一条（通常只保留父级那条）。',
        }
      }
      unique.push(item)
    }
    const ops = orderedOps(unique.map(item => item.op))
    if (ops.length > GROUP_LIMIT) {
      return {
        ok: false, code: 'too-many',
        message: '所选 ' + writes.length + ' 条要写 ' + ops.length + ' 个 JSON Pointer，超过宿主底层单次上限 '
          + GROUP_LIMIT + ' 项（card-preparation.js 的 applyRawOperations；公开层 200 项的上限在这层之下不起作用）：'
          + '整组停下，不拆成可能部分成功的多批——请取消 ' + (ops.length - GROUP_LIMIT) + ' 条后重试',
      }
    }
    // kept 只留「真的会写东西」的条目：被同值去重掉的那条不再是实际写入，界面上的条数才对得上。
    const keptNodes = []
    for (const item of unique) {
      for (const n of [item.node, ...(item.extraNodes || [])]) {
        if (!keptNodes.includes(n)) keptNodes.push(n)
      }
    }
    return { ok: true, kept: keptNodes.map(n => n), writes, ops: ops.map(({ initArray: _ia, ...op }) => op) }
  }

  /** 先 set 后 delete，delete 按数字感知倒序：同一数组里先删会把后面的下标顶掉。 */
  function orderedOps(ops) {
    const sets = []
    const deletes = []
    for (const op of ops) (op.op === 'delete' ? deletes : sets).push(op)
    deletes.sort((left, right) => right.path.localeCompare(left.path, 'en', { numeric: true }))
    return sets.concat(deletes)
  }

  /**
   * 终态按「宿主会怎么执行这串操作」自己推一遍：set 到 '-' 是追加（与 setAt 同一份语义），
   * 越界删除是静默 no-op。不用 applyChanges 推是因为这里要逐条吞掉宿主会当 no-op 的失败。
   */
  function intendOf(raw, ops) {
    const next = structuredClone(raw)
    for (const op of ops) {
      try {
        if (op.op === 'set') setAt(next, op.path, op.value)
        else deleteAt(next, op.path)
      } catch { /* 宿主对越界/不存在的删除是 no-op：这里同样跳过 */ }
    }
    return next
  }

  /**
   * 结构条目回传的**紧凑**形态：只留定位真正需要的字段（op / 身份键 / 两侧下标）。
   * 纯字符串数组的身份是整段内容，原样回传等于把每条内容再塞一遍进 callHost 的 256 KB 入参；
   * 身份值在宿主侧从记录自己的数组里按下标取回，与客户端传来的是同一个值。
   */
  const compactItem = item => {
    if (!item || typeof item !== 'object') return null
    const out = { op: item.op }
    if (typeof item.identity?.kind === 'string') out.identity = { kind: item.identity.kind }
    if (Number.isInteger(item.indexFrom)) out.indexFrom = item.indexFrom
    if (Number.isInteger(item.indexTo)) out.indexTo = item.indexTo
    return out
  }

  const rowOfNode = node => ({
    seq: node.entry.versions ? null : node.entry.seq,
    versions: node.entry.versions || null,
    path: node.entry.path, item: compactItem(node.entry.item),
    action: node.plan.action,
    located: { path: node.plan.bodyPath, rawPath: node.plan.rawPath },
    via: node.plan.via || [], note: node.plan.note || '',
    // noop 行没有要写的值，也就不该被要求出示「已审阅值」：给 null 是如实说明，不是省略校验。
    expect: node.plan.action === 'none' ? null : groupExpectOf(node.plan.expectedPath, node.plan.expectSide),
    current: foldSide(node.plan.current, GROUP_FOLD),
    target: foldSide(node.plan.target, GROUP_FOLD),
    covered: { changes: node.plan.covered },
    writable: node.plan.action === 'none'
      ? { ok: false, code: 'noop', message: '当前值已经是这条改动的旧值，没有可写的改动' }
      : { ok: true, code: 'ok', message: '' },
  })

  /**
   * 客户端确认时原样回传的那一份入参：按真实序列化字符数量一遍，与宿主同一把尺子。
   * 必须与 lib/client.js 的 BatchRestore.confirm 逐字节同形：noop 行不发，versions 行不带 seq。
   * （旧版这里一律写 seq，versions 来源 20 条就差 360 字节，临界带会放进一个必然被宿主拒的确认。）
   */
  const confirmPayload = (card, revision, rows) => ({
    card,
    expectedRevision: revision,
    items: rows.filter(row => row.action !== 'none').map(row => ({
      ...(row.versions ? { versions: row.versions } : { seq: row.seq }),
      path: row.path, item: row.item, expect: row.expect,
    })),
  })

  /** 选中的若干条一起预览：目标版本、当前值、目标值、覆盖范围；一条都不写。 */
  async function previewGroup(card, { items, settled } = {}) {
    if (!card) throw new Error('需要 card')
    const list = Array.isArray(items) ? items : []
    const blank = {
      card, expectedRevision: null, limit: GROUP_LIMIT, count: 0, ops: 0,
      items: [], writable: { ok: false, code: 'empty', message: '没有选中任何条目：先勾选要一起恢复的改动' },
    }
    if (await store.settleFormat()) {
      return { ...blank, writable: { ok: false, code: 'frozen', message: '索引是未来格式，历史只读，不写回' } }
    }
    if (!list.length) return blank
    let entries
    try { entries = list.map(entryOfRaw) } catch (error) {
      return { ...blank, count: list.length, writable: { ok: false, code: 'unknown-target', message: messageOf(error) } }
    }
    for (const entry of entries) {
      const blocked = blockOf(entry.path)
      if (blocked) return { ...blank, count: entries.length, writable: { ok: false, ...blocked } }
    }
    if (!settled) await collector.flushCard(card)
    let now
    try { now = await shot(card) } catch (error) {
      return { ...blank, count: entries.length, writable: { ok: false, code: 'missing-card', message: '读不到当前卡：' + messageOf(error) } }
    }
    const planned = []
    for (const entry of entries) {
      let node
      try { node = planOfEntry(card, entry, now) } catch (error) {
        return { ...blank, count: entries.length, expectedRevision: now.revision, writable: { ok: false, code: 'unknown-target', message: messageOf(error) } }
      }
      if (!node.ok) {
        return { ...blank, count: entries.length, expectedRevision: now.revision, writable: { ok: false, code: node.code || 'unknown-target', message: node.message } }
      }
      planned.push(node)
    }
    const assembled = assemble(planned)
    if (!assembled.ok) {
      return { ...blank, count: entries.length, expectedRevision: now.revision, writable: { ok: false, code: assembled.code, message: assembled.message } }
    }
    // 行全部列出来（含 noop）：勾了 3 条就要看到 3 条，哪怕其中一条已经相同。
    // count/ops 只算**实际写入**，noop 不占条数，也不要求「已审阅值」。
    const rows = planned.map(rowOfNode)
    const writeCount = assembled.ops.length
    // 预检确认入参：客户端点确认时原样回传的就是这一份，先按宿主的 256 KB 量一遍。
    const budget = JSON.stringify(confirmPayload(card, now.revision, rows)).length
    if (budget > GROUP_ARG_LIMIT) {
      return {
        card, expectedRevision: now.revision, limit: GROUP_LIMIT,
        count: assembled.kept.length, ops: writeCount, items: rows, confirmBytes: budget, argLimit: GROUP_ARG_LIMIT,
        writable: {
          ok: false, code: 'too-large',
          message: '整组确认入参序列化后 ' + budget + ' 字符，超过宿主 callHost 单次上限 256 KB（' + GROUP_ARG_LIMIT
            + ' 字符，plugin-api.js MAX_HANDLER_ARGS）：确认这一步必然被宿主拒绝，所以不提供确认入口。'
            + '不拆成多批（拆开就不是原子恢复了）——请减少选中条数或先单独恢复其中几条大的。',
        },
      }
    }
    return {
      card,
      expectedRevision: now.revision,
      limit: GROUP_LIMIT,
      count: assembled.kept.length,
      ops: writeCount,
      items: rows,
      confirmBytes: budget,
      writable: writeCount === 0
        ? { ok: true, code: 'noop', message: '所选条目都已经是目标值：确认不会写任何东西，卡一个字节都不动' }
        : { ok: true, code: 'ok', message: '' },
    }
  }

  /** 冲突：整组一起回一份新预览，让用户看着新差异再决定；不静默吞、不自动再写。 */
  async function conflictGroup(card, items, code, message) {
    let fresh = null
    try { fresh = await previewGroup(card, { items, settled: true }) } catch (error) { fresh = null }
    return { ok: false, changed: false, code, message, preview: fresh }
  }

  /**
   * 一条选中项的唯一标识：历史记录用 (卡内序号, 路径)，全屏两版对比用 (旧版, 新版, 路径)。
   * 两种来源都可能同时存在，所以都在键里，不允许互相顶替。
   */
  /** 给人看的条目标识：历史记录是 #序号，两版对比是 #旧→#新。 */
  const labelOfEntry = entry => (entry.versions ? '#' + entry.versions.from + '→#' + entry.versions.to : '#' + entry.seq)

  const itemSigOf = item => (item && typeof item === 'object'
    ? (item.op || '') + ':' + (item.indexFrom ?? '') + ':' + (item.indexTo ?? '')
    : '')
  const expectKeyOf = (entry, path) => (entry.versions
    ? 'v' + entry.versions.from + '-' + entry.versions.to
    : '#' + Math.trunc(Number(entry.seq))) + '\u0000' + path + '\u0000' + itemSigOf(entry.item)

  /** 外部入参 → 规范条目。两种来源二选一，缺哪个都不猜。 */
  function entryOfRaw(raw) {
    const path = String(raw?.path || '')
    if (raw?.versions && typeof raw.versions === 'object') {
      const from = Math.trunc(Number(raw.versions.from))
      const to = Math.trunc(Number(raw.versions.to))
      if (!Number.isInteger(from) || !Number.isInteger(to)) throw new Error('versions 需要 from 与 to 两个版本号')
      if (from === to) throw new Error('两个版本相同，没有可恢复的差异')
      return { versions: { from, to }, path, item: raw?.item }
    }
    return { seq: Math.trunc(Number(raw?.seq)), path, item: raw?.item }
  }

  function prepareGroup(card, items, now) {
    const planned = []
    for (const raw of items) {
      const entry = entryOfRaw(raw)
      const node = planOfEntry(card, entry, now)
      if (!node.ok) return { ok: false, code: node.code || 'unknown-target', message: node.message }
      planned.push(node)
    }
    const assembled = assemble(planned)
    if (!assembled.ok) return assembled
    return { ok: true, ...assembled, intent: intendOf(now.raw, assembled.ops) }
  }

  /**
   * 整组一次条件提交：共享 expectedRevision，全部落一条新记录。
   * 任一已审阅项与预览时不同就整组停下重审；只有「所有选中项都还等于已审阅状态」时才静默重试一次。
   */
  async function applyGroup(card, { items, expectedRevision } = {}) {
    if (!card) throw new Error('需要 card')
    if (!Array.isArray(items) || !items.length) throw new Error('需要 items：成组恢复至少要选中一条')
    if (await store.settleFormat()) return { ok: false, changed: false, code: 'frozen', message: '索引是未来格式，历史只读，不写回' }
    if (!Number.isInteger(expectedRevision)) throw new Error('需要 expectedRevision：恢复只做条件写，不做无条件覆盖')
    for (const raw of items) {
      if (!raw?.path) throw new Error('每个选中项都需要 path')
      if (!raw?.versions && !Number.isInteger(Math.trunc(Number(raw?.seq)))) throw new Error('每个选中项都需要 seq（或 versions）')
      const blocked = blockOf(String(raw.path))
      if (blocked) return { ok: false, changed: false, ...blocked }
      // expect 允许缺省或为 null：那表示客户端把预览里标成「已相同」的行原样带了回来。
      // 这一条不写任何东西，所以没有「已审阅值」可证明；真正要写的每一条仍然必须带 expect（下面按节点核对）。
      if (raw.expect !== undefined && raw.expect !== null && typeof raw.expect !== 'object') {
        throw new Error('expect 必须是预览给出的 object（或 null 表示这一条已相同）')
      }
    }
    // 一个 expect 字段都没带 = 协议错误（调用方没按预览回传），整组直接拒绝。
    // 显式带 null 是另一回事：那是预览里标成「已相同」的行，它不写东西，也就没有可出示的已审阅值。
    if (!items.some(raw => raw && typeof raw === 'object' && 'expect' in raw)) {
      throw new Error('需要 expect：成组恢复的每一条都要带上预览给出的已审阅值（或指纹）')
    }
    const expects = new Map()
    for (const raw of items) {
      if (!raw.expect) continue
      expects.set(expectKeyOf(entryOfRaw(raw), String(raw.path)), raw.expect)
    }
    await collector.flushCard(card)
    // 写入与追加记录在同一条按卡串行的队列里：并发的读前冲刷不会插到两者之间重复记账。
    return await collector.run(card, async () => {
      let expected = expectedRevision
      let attempts = 0
      for (let guard = 0; guard < 4; guard += 1) {
        let now
        try { now = await shot(card) } catch (error) {
          return { ok: false, changed: false, code: 'missing-card', message: '读不到当前卡：' + messageOf(error) }
        }
        let prepared
        try { prepared = prepareGroup(card, items, now) } catch (error) {
          return { ok: false, changed: false, code: 'unknown-target', message: messageOf(error) }
        }
        if (!prepared.ok) return { ok: false, changed: false, code: prepared.code, message: prepared.message }
        if (!prepared.ops.length) {
          // 勾中的每一条都已经等于目标值：这不是失败，也不会写任何东西。条数如实给 0，不冒充满足了 N 条。
          return {
            ok: true, changed: false, action: 'none', revision: now.revision, count: 0, ops: 0,
            noop: items.length,
            message: '所选 ' + items.length + ' 条都已经等于目标值，无需写入：卡一个字节没动',
          }
        }
        // 写前无条件核对每一条：版本令牌相等不代表内容没变（外部直接写盘 / 导入 / 副本都不 bump）。
        // 「这一条到底要不要写东西」由宿主自己算（node.plan.action），客户端说了不算：
        // 只要它要写，就必须带上一份能对上的已审阅值，否则一律挡下——不因为客户端漏传就跳过核对。
        for (const node of prepared.writes) {
          const expect = expects.get(expectKeyOf(node.entry, node.entry.path))
          if (!expect) {
            return {
              ok: false, changed: false, code: 'unreviewed',
              message: '条目 ' + labelOfEntry(node.entry) + ' ' + node.entry.path + ' 需要写回，但没有带上已审阅值（expect）：'
                + '整组没有写入。请重新预览后再确认。',
            }
          }
          if (!matches(expect, node.plan.expectedPath, node.plan.expectSide)) {
            const where = labelOfEntry(node.entry) + ' ' + node.entry.path
            if (now.revision === expected) {
              return await conflictGroup(card, items, 'unreviewed',
                '所选条目在预览之后被改过（版本令牌没变，内容变了，例如外部直接写盘）：' + where + ' 请按下面的新差异确认')
            }
            return await conflictGroup(card, items, 'same-entry',
              '所选条目里有并发改动：' + where + ' 整组没有写入，请按下面的新差异确认')
          }
        }
        // 首次冲突只在「整组都还等于已审阅状态」时静默重试一次。
        if (now.revision !== expected) {
          if (attempts > 0) return await conflictGroup(card, items, 'again', '再次冲突：整组没有写入，请按下面的新差异确认后再写')
          attempts += 1
          expected = now.revision
        }
        try {
          const result = await tavern.updateCardRaw({ card, operations: prepared.ops, expectedRevision: now.revision })
          if (!result?.changed) {
            return { ok: true, changed: false, action: 'none', revision: result?.revision ?? now.revision, message: '宿主判定内容未变，没有写入' }
          }
          const after = await shot(card)
          const intended = bodyOf(prepared.intent)
          // 自己的那一步会造成什么，与「写后看到的」分开：窗口内别人的写入不算这次恢复。
          const own = diffBodies(now.body, intended).changes
          const extra = diffBodies(intended, after.body).changes
          const settled = { body: extra.length ? intended : after.body, revision: result.revision }
          // 条数只认「真的写下去的那几条」（kept）：父 delete + 子 delete 去重后子那条没有写，
          // 记进历史就是虚报。writes 仍用于逐条核对 expect，两者分工不同。
          const meta = {
            action: 'group', revision: result.revision, count: prepared.kept.length,
            items: prepared.kept.map(node => ({
              seq: node.entry.versions ? null : node.entry.seq,
              versions: node.entry.versions || null,
              path: node.entry.path, item: compactItem(node.entry.item), action: node.plan.action,
            })),
            observed: extra.length ? 'mixed' : 'exact', observedChanges: extra.length,
          }
          try {
            const prior = await settlePrior(card, now)
            meta.prior = prior
            const entry = await store.append(card, {
              changes: own.length ? own : diffBodies(now.body, after.body).changes,
              revision: result.revision, notifications: 0, unstable: false,
              body: settled.body, from: now.body, origin: 'restore', restore: meta,
            })
            // 窗口内别人的改动单独记一条观察，来源不冒充恢复。
            let observedSeq = null
            if (extra.length) {
              const observe = await store.append(card, {
                changes: extra, revision: after.revision, notifications: 0, unstable: true,
                body: after.body, from: intended, origin: 'observe',
              })
              observedSeq = observe.seq
            }
            return {
              ok: true, changed: true, action: 'group', revision: after.revision,
              count: meta.count, ops: prepared.ops.length,
              entry: { seq: entry.seq, at: entry.at, changes: entry.changes.length },
              observed: meta.observed, observedSeq,
            }
          } catch (bookError) {
            store.fail('append', bookError)
            store.queue(card, settled, { notifications: 0, unstable: false, origin: 'restore', restore: meta })
            return {
              ok: true, changed: true, action: 'group', revision: after.revision,
              count: meta.count, entry: null, observed: meta.observed,
              pendingNotice: '卡已整组写回，但这条记录还没落盘（已进待写队列，上限 ' + PENDING_LIMIT + ' 条）'
                + '：磁盘恢复后按序补写，补写前它不算历史。原因：' + messageOf(bookError),
            }
          }
        } catch (error) {
          if (error?.code === 'TAVERN_PLUGIN_NOT_FOUND') {
            return { ok: false, changed: false, code: 'missing-card', message: '卡片已不在卡库里：' + messageOf(error) }
          }
          if (error?.code !== 'REVISION_CONFLICT' && error?.code !== 'TAVERN_PLUGIN_REVISION_CONFLICT') {
            return { ok: false, changed: false, code: 'write-failed', message: '整组写回失败：' + messageOf(error) }
          }
          if (attempts > 0) return await conflictGroup(card, items, 'again', '再次冲突：整组没有写入，请按下面的新差异确认后再写')
          attempts += 1
          let reread
          try { reread = await shot(card) } catch (problem) {
            return { ok: false, changed: false, code: 'missing-card', message: '读不到当前卡：' + messageOf(problem) }
          }
          let again
          try { again = prepareGroup(card, items, reread) } catch (problem) {
            return { ok: false, changed: false, code: 'unknown-target', message: messageOf(problem) }
          }
          // 重读后连定位/上限都不成立了（数组被改成重复标识、条目变多等）：说真实原因，不当成「同条目被改」。
          if (!again.ok) return await conflictGroup(card, items, again.code, again.message)
          for (const node of again.writes) {
            const expect = expects.get(expectKeyOf(node.entry, node.entry.path))
            if (!expect || !matches(expect, node.plan.expectedPath, node.plan.expectSide)) {
              return await conflictGroup(card, items, 'same-entry',
                '所选条目里有并发改动：' + labelOfEntry(node.entry) + ' ' + node.entry.path + ' 整组没有写入，请按下面的新差异确认')
            }
          }
          expected = reread.revision
        }
      }
      return { ok: false, changed: false, code: 'unstable', message: '整组恢复没有收敛：这张卡一直在被并发改动' }
    })
  }

  return { preview, value, apply, previewGroup, applyGroup }
}

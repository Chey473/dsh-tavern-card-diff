import { diffBodies, identityKeyOf, readIdentityField } from './diff.mjs'
import { pointerOf, tokensOf } from './pointer.mjs'

export const HISTORY_PROTOCOL_VERSION = 1

export function historyKey(target) {
  if (typeof target === 'string') {
    if (target.startsWith('card:')) return target.slice(5)
    if (target.startsWith('worldbook:')) return 'wb:' + target.slice(10)
    if (target.startsWith('wb:')) return target
  }
  if (target && typeof target === 'object') {
    if (typeof target.resourceKey === 'string') return historyKey(target.resourceKey)
    const kind = String(target.kind || '')
    if ((kind === 'worldbook' || kind === 'standalone-worldbook') && (target.scope === 'standalone' || kind === 'standalone-worldbook')) {
      if (typeof target.worldbookPath !== 'string' || !target.worldbookPath) throw new TypeError('独立世界书目标缺少 worldbookPath')
      return 'wb:' + target.worldbookPath
    }
    if (kind === 'card' || kind === 'embedded-worldbook' || kind === 'mixed' || !kind) {
      if (typeof target.cardPath !== 'string' || !target.cardPath) throw new TypeError('人物卡目标缺少 cardPath')
      return target.cardPath
    }
  }
  throw new TypeError('无效的历史目标')
}

const isObject = value => value !== null && typeof value === 'object'
const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key)
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right)
const sideAt = (root, pointer) => {
  let value = root
  for (const token of tokensOf(pointer)) {
    if (!isObject(value) || !has(value, token)) return { present: false }
    value = value[token]
  }
  return { present: true, value }
}
const sameSide = (left, right) => left.present === right.present && (!left.present || same(left.value, right.value))

function relocate(history, current, pointer) {
  let from = history
  let to = current
  let out = ''
  const via = []
  for (const token of tokensOf(pointer)) {
    const here = pointerOf(out, token)
    if (Array.isArray(from) !== Array.isArray(to)) return { ok: false, code: 'moved-shape', path: here }
    if (Array.isArray(from)) {
      if (!/^\d+$/.test(token) || Number(token) >= from.length) return { ok: false, code: 'missing', path: here }
      const index = Number(token)
      const key = identityKeyOf(from)
      let value
      let hits
      if (key && identityKeyOf(to) === key) {
        value = String(readIdentityField(from[index], key))
        hits = to.map((item, at) => String(readIdentityField(item, key)) === value ? at : -1).filter(at => at >= 0)
      } else if (from.every(item => typeof item === 'string') && to.every(item => typeof item === 'string')) {
        value = from[index]
        if (from.filter(item => item === value).length !== 1) return { ok: false, code: 'ambiguous', path: here }
        hits = to.map((item, at) => item === value ? at : -1).filter(at => at >= 0)
      } else return { ok: false, code: 'ambiguous', path: here }
      if (hits.length !== 1) return { ok: false, code: hits.length ? 'ambiguous' : 'missing', path: here, candidates: hits }
      if (hits[0] !== index) via.push({ path: here, key: key || 'value', value, from: index, to: hits[0] })
      out = pointerOf(out, hits[0])
      from = from[index]
      to = to[hits[0]]
    } else {
      out = here
      from = isObject(from) && has(from, token) ? from[token] : undefined
      to = isObject(to) && has(to, token) ? to[token] : undefined
    }
  }
  return { ok: true, path: out, via }
}

export { relocate as relocateHistoryPath }

const failed = (code, message, extra = {}) => ({ ok: false, code, message, ...extra })

/** Build an identity-aware patch from a selected history snapshot to a reviewed working version. */
export function planHistoryRestore({ target, historySnapshot, targetSnapshot, reviewedSnapshot, currentSnapshot }) {
  const key = historyKey(target)
  for (const [name, value] of Object.entries({ historySnapshot, targetSnapshot, reviewedSnapshot, currentSnapshot })) {
    if (!isObject(value)) return failed('invalid-snapshot', name + ' 必须是对象或数组')
  }
  const changes = diffBodies(historySnapshot, targetSnapshot).changes
  if (!changes.length) return { ok: true, status: 'noop', key, operations: [], reviewedSnapshot, currentSnapshot }
  const structuralPaths = changes.filter(change => change.structural).map(change => change.path)
  const operations = []
  for (const change of changes) {
    if (structuralPaths.some(base => change.path !== base && (base === '' || change.path.startsWith(base + '/')))) continue
    const current = relocate(historySnapshot, currentSnapshot, change.path)
    if (!current.ok) return failed(current.code, '当前版本无法按稳定身份定位恢复目标', { path: change.path, candidates: current.candidates || null })
    const reviewed = relocate(historySnapshot, reviewedSnapshot, change.path)
    if (!reviewed.ok) return failed('review-mismatch', '用户审阅版本无法按稳定身份定位恢复目标', { path: change.path })
    const expected = sideAt(reviewedSnapshot, reviewed.path)
    const actual = sideAt(currentSnapshot, current.path)
    if (!sameSide(expected, actual)) return failed('concurrent-change', '待恢复字段已在审阅后变化', { path: current.path, expected, actual })
    operations.push({
      path: current.path,
      expected,
      value: change.to,
      structural: Boolean(change.structural),
      kind: change.kind,
      via: current.via,
    })
  }
  return { ok: true, status: 'ready', key, operations, reviewedSnapshot, currentSnapshot }
}

/** Invoke the host-specific writer only for a valid, reviewed plan. */
export async function writeHistoryRestore(plan, writer) {
  if (!plan?.ok || plan.status !== 'ready') throw new Error('恢复计划未通过并发核对')
  if (typeof writer !== 'function') throw new TypeError('恢复计划需要注入写入器')
  return writer(plan)
}

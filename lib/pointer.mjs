// JSON Pointer（RFC 6901）：差异寻址与状态重放共用这一份。
const clone = value => (value === undefined ? undefined : structuredClone(value))

export function tokensOf(pointer) {
  const text = String(pointer ?? '')
  if (text === '') return []
  if (!text.startsWith('/')) throw new Error('JSON Pointer 必须以 / 开头：' + text)
  return text.slice(1).split('/').map(token => token.replace(/~1/g, '/').replace(/~0/g, '~'))
}

export function escapeToken(token) {
  return String(token).replace(/~/g, '~0').replace(/\//g, '~1')
}

export function pointerOf(base, token) {
  return String(base ?? '') + '/' + escapeToken(token)
}

function parentOf(root, pointer) {
  const tokens = tokensOf(pointer)
  if (!tokens.length) throw new Error('不支持替换或删除整卡根节点')
  const last = tokens.pop()
  let node = root
  for (const token of tokens) {
    node = node === null || typeof node !== 'object' ? undefined : node[token]
    if (node === undefined || node === null || typeof node !== 'object') throw new Error('路径不存在：' + pointer)
  }
  return { node, last }
}

export function setAt(root, pointer, value) {
  const { node, last } = parentOf(root, pointer)
  // '-' 是 RFC 6901 的「数组末尾追加」：真实宿主（card-preparation.js applyRawOperations）这么执行，
  // 这里必须同语义——否则整组恢复的终态会算成「多出一个叫 '-' 的键」，正文等于没追加。
  if (Array.isArray(node) && last === '-') return node.push(clone(value))
  if (Array.isArray(node)) {
    const index = Number(last)
    if (!Number.isInteger(index) || index < 0 || index > node.length) throw new Error('数组下标无效：' + pointer)
    if (index === node.length) return node.push(clone(value))
    return void (node[index] = clone(value))
  }
  node[last] = clone(value)
}

export function deleteAt(root, pointer) {
  const { node, last } = parentOf(root, pointer)
  if (Array.isArray(node)) {
    const index = Number(last)
    if (!Number.isInteger(index) || index < 0 || index >= node.length) throw new Error('数组下标无效：' + pointer)
    return node.splice(index, 1)
  }
  if (!(last in node)) throw new Error('路径不存在：' + pointer)
  delete node[last]
}

const under = (path, base) => path === base || path.startsWith(base + '/')

/**
 * 按记录顺序把一组改动推进到改完之后，返回推进后的新正文；入参不被修改。
 * 删除最后统一执行、路径按数字感知倒序，避免同一父级里的数组下标因先前的删除而错位。
 *
 * 删除失败只在「能被同批结构补丁覆盖」时当 no-op：那种情况下目标子树已被整体替换过，
 * 幂等删除无害。其余失败一律抛出——重放方据此保留坏行可见，绝不把状态推进一半。
 * 全程在副本上做：任何一步失败（set 路径不存在、delete 越界）原正文都一动不动，
 * 重放方据此把整条坏行丢掉，状态不会被推进一半。
 * ponytail: 每条记录克隆一次正文换原子性；重放只在加载时跑一遍，真有超大卡热点再改写时复制。
 */
export function applyChanges(body, changes) {
  const list = changes || []
  const next = clone(body)
  const structural = []
  const removals = []
  for (const change of list) {
    if (change?.to?.present) {
      setAt(next, change.path, change.to.value)
      if (change.structural) structural.push(change.path)
    } else removals.push(change.path)
  }
  removals.sort((left, right) => right.localeCompare(left, 'en', { numeric: true }))
  for (const path of removals) {
    try { deleteAt(next, path) } catch (error) {
      if (structural.some(base => under(path, base))) continue
      throw error
    }
  }
  return next
}

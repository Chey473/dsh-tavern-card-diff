// 假宿主：只实现本票用到的 Tavern 公开能力（plugin-api.js v7 的卡库、插件数据、处理器三组）。
// 它是唯一宿主测试接缝的另一半：真实 apply + 这个假 ctx.tavern + 注册的 handle 处理器。
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))

// 真实宿主的 callHost 限额常量（与 plugin-api.js 同值）。
const MAX_HANDLER_ARGS = 256 * 1024
const MAX_HANDLER_RESULT = 4 * 1024 * 1024

// JSON Pointer（RFC 6901）读写，仅在假宿主里执行插件交回的 set/delete。
function tokensOf(pointer) {
  return String(pointer).split('/').slice(1).map(token => token.replace(/~1/g, '/').replace(/~0/g, '~'))
}

function parentOf(root, pointer) {
  const tokens = tokensOf(pointer)
  const last = tokens.pop()
  let node = root
  for (const token of tokens) {
    node = node?.[token]
    if (node === undefined || node === null || typeof node !== 'object') throw new Error('路径不存在：' + pointer)
  }
  return { node, last, tokens }
}

function setPointer(root, pointer, value) {
  const { node, last } = parentOf(root, pointer)
  if (Array.isArray(node) && last === '-') return node.push(clone(value))
  if (Array.isArray(node)) {
    const index = Number(last)
    if (!Number.isInteger(index) || index < 0 || index > node.length) throw new Error('数组下标无效：' + pointer)
    if (index === node.length) return node.push(clone(value))
    return void (node[index] = clone(value))
  }
  node[last] = clone(value)
}

function deletePointer(root, pointer) {
  const { node, last } = parentOf(root, pointer)
  if (Array.isArray(node)) {
    const index = Number(last)
    if (!Number.isInteger(index) || index < 0 || index >= node.length) throw new Error('数组下标无效：' + pointer)
    return node.splice(index, 1)
  }
  if (!(last in node)) throw new Error('路径不存在：' + pointer)
  delete node[last]
}

/**
 * @param {object} options
 * @param {string} options.dir 隔离数据目录（插件索引与历史分片都写到这里）
 */
export function createFakeHost({ dir }) {
  const cards = new Map()
  const changeHandlers = new Set()
  const handlers = new Map()
  const accessed = new Set()
  // failIndexRead：0 = 正常；数字 = 接下来这么多次读取抛错；true = 一直抛错。
  const record = { indexPath: path.join(dir, 'plugin-data.json'), failIndexSave: false, failIndexRead: 0, hooks: {}, calls: [], maxResult: 0 }

  function cardOf(id) {
    const card = cards.get(id)
    if (!card) throw Object.assign(new Error('人物卡不存在：' + id), { code: 'TAVERN_PLUGIN_NOT_FOUND' })
    return card
  }

  async function notify(id) {
    for (const handler of [...changeHandlers]) handler({ card: id, revision: cardOf(id).revision })
    await new Promise(resolve => setImmediate(resolve))
  }

  const api = {
    apiVersion: 7,
    async listCards() {
      record.calls.push('listCards')
      return [...cards.entries()].map(([id, card]) => ({
        id, name: card.json?.name || id, fileName: String(id).split('/').pop(),
        imageUrl: '', script: null, group: '', starred: false, error: '',
      }))
    },
    async readCardRaw({ card } = {}) {
      record.calls.push('readCardRaw')
      const value = clone(cardOf(card).json)
      const hook = record.hooks.afterRead
      if (typeof hook === 'function') await hook(card)
      return value
    },
    async cardRevision({ card } = {}) {
      record.calls.push('cardRevision')
      return cardOf(card).revision
    },
    async updateCardRaw({ card, operations, expectedRevision } = {}) {
      record.calls.push('updateCardRaw')
      // 并发写入注入点：在真实的 revision 比较之前动手，等价于「同一把卡锁外有人先写了一步」。
      const beforeWrite = record.hooks.beforeWrite
      if (typeof beforeWrite === 'function') await beforeWrite(card)
      const target = cardOf(card)
      if (expectedRevision !== undefined && expectedRevision !== target.revision) {
        throw Object.assign(new Error('Revision 冲突'), { code: 'REVISION_CONFLICT' })
      }
      const next = clone(target.json)
      for (const operation of operations) {
        if (operation.op === 'delete') deletePointer(next, operation.path)
        else setPointer(next, operation.path, clone(operation.value))
      }
      target.json = next
      target.revision += 1
      // 写回成功之后的注入点：等价于「这次写入已落地、插件还没读回」时别人又写了一笔。
      const afterWrite = record.hooks.afterWrite
      if (typeof afterWrite === 'function') await afterWrite(card)
      await notify(card)
      return { changed: true, revision: target.revision }
    },
    onCardChanged(handler) {
      changeHandlers.add(handler)
      return () => changeHandlers.delete(handler)
    },
    // 插件自有数据：索引走宿主存储（savePluginData 整体替换）。
    async savePluginData({ data } = {}) {
      if (record.failIndexSave) throw new Error('磁盘写入失败：索引')
      await mkdir(path.dirname(record.indexPath), { recursive: true })
      await writeFile(record.indexPath, JSON.stringify(data), 'utf8')
    },
    // 读异常与「没有索引」必须能被分别注入：宿主真实实现对两者都回 null，
    // 所以这里保留一条会抛错的路径，用来验证插件不把读失败当成初始安装。
    async readPluginData() {
      if (record.failIndexRead === true) throw new Error('磁盘读取失败：索引')
      if (record.failIndexRead > 0) {
        record.failIndexRead -= 1
        throw new Error('磁盘读取失败：索引')
      }
      try { return JSON.parse(await readFile(record.indexPath, 'utf8')) } catch { return null }
    },
    // 浏览器半边调用宿主处理器。
    handle(name, handler) {
      if (handlers.has(name)) throw new Error('处理函数 ' + name + ' 已被注册')
      handlers.set(name, handler)
      let active = true
      return () => { if (!active) return; active = false; handlers.delete(name) }
    },
  }

  // 未约定的能力被记录而不是静默通过：用来断言插件没有去碰工具/提示词注册面。
  const tavern = new Proxy(api, {
    get(target, key) {
      if (typeof key !== 'string') return undefined
      if (key in target) return target[key]
      accessed.add(key)
      return undefined
    },
  })
  tavern.ctx = { fiber: { name: 'dsh-tavern-card-diff' } }

  return {
    tavern,
    dir,
    accessed,
    calls: record.calls,
    hooks: record.hooks,
    indexPath: () => record.indexPath,
    get failIndexSave() { return record.failIndexSave },
    set failIndexSave(value) { record.failIndexSave = value },
    get failIndexRead() { return record.failIndexRead },
    set failIndexRead(value) { record.failIndexRead = value },
    addCard(id, json) {
      cards.set(id, { json: clone(json), revision: 0 })
      return this
    },
    snapshot(id) { return clone(cardOf(id).json) },
    removeCard(id) { cards.delete(id) },
    hasCard(id) { return cards.has(id) },
    revision(id) { return cardOf(id).revision },
    // 一次可见写入：加版本并发通知。
    setField(id, pointer, value) {
      setPointer(cardOf(id).json, pointer, clone(value))
      cardOf(id).revision += 1
      return notify(id)
    },
    mutate(id, mutate) {
      mutate(cardOf(id).json)
      cardOf(id).revision += 1
      return notify(id)
    },
    /**
     * 宿主之外的直接写盘：内容变了，但 revision 不动、也不发通知
     * （api-evidence §4.3：磁盘改动 / import / duplicate 都不 bump）。
     * 必须真的不推进 revision——否则这个替身会把要复现的缺陷替掉。
     */
    diskField(id, pointer, value) {
      setPointer(cardOf(id).json, pointer, clone(value))
      return Promise.resolve()
    },
    // 只改版本、不发通知：模拟回调没保证每次中间状态都被读到。
    async silentField(id, pointer, value) {
      setPointer(cardOf(id).json, pointer, clone(value))
      cardOf(id).revision += 1
    },
    // 与真实宿主同一套 RPC 限额（plugin-api.js:26-27,1375,1382）：越限即抛，不静默降级。
    async call(name, args) {
      const handler = handlers.get(name)
      if (!handler) throw new Error('没有注册 ' + name)
      const input = args === undefined ? {} : args
      if (JSON.stringify(input).length > MAX_HANDLER_ARGS) throw new Error('callHost 的参数不能超过 256 KB')
      const result = await handler(clone(input))
      const text = result === undefined ? undefined : JSON.stringify(result)
      if (text !== undefined && text.length > MAX_HANDLER_RESULT) throw new Error('插件处理函数的返回值不能超过 4 MB')
      record.maxResult = Math.max(record.maxResult, text === undefined ? 0 : text.length)
      return text === undefined ? null : JSON.parse(text)
    },
    has(name) { return handlers.has(name) },
    get maxResult() { return record.maxResult },
    handlerCount() { return handlers.size },
    handlerNames() { return [...handlers.keys()] },
    notifyCount() { return changeHandlers.size },
    repeatNotification: notify,
    async settle() { await new Promise(resolve => setTimeout(resolve, 0)) },
  }
}
// 票 03 历史版本浏览与全屏对比（宿主侧）。
// 唯一宿主接缝：真实 apply + 假 ctx.tavern + 注册的 handle 处理器；浏览器侧真 lib/client.js + 假 React。
// 失败以非零退出码结束；不为内部算法另加测试导出。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createFakeHost } from './fake-tavern.mjs'
import { apply as pluginApply } from '../lib/index.mjs'
import { textDiffOf } from '../lib/text.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MAX_RESULT = 4 * 1024 * 1024
const results = []
let failures = 0

async function check(label, fn) {
  try {
    await fn()
    results.push('  ok   ' + label)
  } catch (error) {
    failures += 1
    results.push('  FAIL ' + label + '\n       ' + String((error && error.stack) || error).split('\n').slice(0, 6).join('\n       '))
  }
}

function createCtx(host) {
  const disposers = []
  return {
    tavern: host.tavern,
    get: name => (name === 'tavern' ? host.tavern : undefined),
    logger: { info() {}, warn() {}, error() {} },
    effect(fn) {
      const result = fn()
      disposers.push(typeof result === 'function' ? result : () => {})
      return () => {}
    },
    disposeAll() { for (const fn of disposers.splice(0)) fn() },
  }
}

async function startPlugin(host, config = {}) {
  const ctx = createCtx(host)
  await pluginApply(ctx, { dataDir: host.dir, notifyWindowMs: 20, ...config })
  return ctx
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

function scenario(body) {
  return async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-03-'))
    try { await body(dir) } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

const CARD = '/cards/a.json'
const OTHER = '/cards/b.json'
// 侧栏渲染用例只验本票的界面行为，不验选卡：给一条真实来源「上次有效选择」，
// 免得靠卡库首卡兜底（票 06 已删除该兜底：没有真实选择就是没有当前卡）。
globalThis.localStorage = { getItem: key => (key === 'dsh-tavern-card-diff:last-card' ? CARD : null), setItem() {}, removeItem() {} }

const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })
const baseCard = () => wrap({ name: '卡', description: '旧说明', first_mes: '旧开场', personality: '旧性格' })

async function logLines(dir, card = CARD) {
  const folders = (await readdir(path.join(dir, 'history'), { withFileTypes: true })).filter(item => item.isDirectory())
  for (const folder of folders) {
    const text = await readFile(path.join(dir, 'history', folder.name, 'log.jsonl'), 'utf8')
    const parsed = text.split('\n').filter(line => line.trim()).map(line => {
      try { return JSON.parse(line) } catch { return null }
    }).filter(Boolean)
    if (parsed.some(line => line.card === card)) return parsed
  }
  return []
}

/** 逐页读完两版之间的改动；每页都必须过假宿主的 4 MB 判定。 */
async function comparePages(host, card, from, to, page = 200) {
  const rows = []
  let offset = 0
  let first = null
  for (let guard = 0; guard < 500; guard += 1) {
    const reply = await host.call('card-diff:compare', { card, from, to, offset, maxChanges: page })
    if (!first) first = reply
    rows.push(...reply.changes)
    if (reply.next === null) return { rows, total: reply.total, meta: first }
    assert.ok(reply.next > offset, 'next 必须前进')
    offset = reply.next
  }
  throw new Error('分页没有收敛')
}

// ------------------------------------------------ 1（初始基线 + 每 20 条检查点 + 大改检查点）
//
// 验收：初始基线与每 20 条记录都有检查点；从最近检查点回放，全部留存版本仍可重建。

await check('基线 + 每 20 条检查点：重启从最近检查点回放，所有留存版本仍可重建', scenario(async dir => {
  let host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  let ctx = await startPlugin(host, { checkpointEvery: 20 })

  for (let index = 1; index <= 30; index += 1) {
    await host.setField(CARD, '/data/description', '第' + index + '版')
    await wait(60)
  }
  const timeline = await host.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 })
  assert.equal(timeline.entries.length, 30, '30 次改动 30 条记录：' + timeline.entries.length)
  assert.equal(timeline.baselineSeq, 0, '基线就是第一个可选版本')

  const lines = await logLines(dir)
  const anchors = lines.filter(line => line.type === 'baseline' || line.type === 'checkpoint')
  assert.equal(anchors.filter(line => line.type === 'baseline').length, 1, '初始基线只有一条')
  const interval = anchors.filter(line => line.type === 'checkpoint' && line.reason === 'interval').map(line => line.seq)
  assert.deepEqual(interval, [20], '每 20 条一个间隔检查点：' + JSON.stringify(interval))

  // 从最近检查点回放：两版的对比是「状态差异」，不是记录条数——20 与 30 只差最终说明一条。
  const span = await comparePages(host, CARD, 20, 30)
  assert.equal(span.total, 1, '20→30 的累积改动只有一条：' + span.total)
  assert.deepEqual(span.rows.map(row => row.path), ['/description'])
  assert.equal(span.rows[0].from.value, '第20版', '回放起点是检查点里的完整正文：' + JSON.stringify(span.rows[0].from))
  assert.equal(span.rows[0].to.value, '第30版')

  // 重启：索引 + 分片重放后，任意两版仍可比，且基线版本仍可重建。
  const snapshot = host.snapshot(CARD)
  ctx.disposeAll()
  host = createFakeHost({ dir })
  host.addCard(CARD, snapshot)
  ctx = await startPlugin(host, { checkpointEvery: 20 })

  const after = await host.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 })
  assert.equal(after.entries.length, 30, '重启后记录数不变：' + after.entries.length)
  assert.equal(after.replayable, true, '留存范围必须能被最近的锚完整回放')
  const fromBaseline = await comparePages(host, CARD, 0, 30, 500)
  assert.equal(fromBaseline.total, 1, '基线 → 最新 的累积改动：' + fromBaseline.total)
  assert.equal(fromBaseline.rows[0].from.value, '旧说明', '基线正文来自初始检查点')
  assert.equal(fromBaseline.rows[0].to.value, '第30版')
  const mid = await comparePages(host, CARD, 3, 7)
  assert.equal(mid.total, 1, '任意两版可比（3→7）：' + mid.total)
  assert.equal(mid.rows[0].from.value, '第3版')
  assert.equal(mid.rows[0].to.value, '第7版')
  ctx.disposeAll()
}))

// --------------------------------------------- 2（任意两留存版本；同版/跨卡/无历史都明确拒绝）

await check('任意两留存版本可比；同一版、跨卡版本、无历史卡都明确拒绝，不假装成功', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  host.addCard(OTHER, wrap({ name: '另一张', description: '无关' }))
  const ctx = await startPlugin(host, { checkpointEvery: 999 })

  await host.setField(CARD, '/data/description', '改一')
  await wait(60)
  await host.setField(CARD, '/data/first_mes', '改二')
  await wait(60)

  const adjacent = await comparePages(host, CARD, 1, 2)
  assert.deepEqual(adjacent.rows.map(row => row.path), ['/first_mes'], '相邻两版只差这一条：' + JSON.stringify(adjacent.rows.map(row => row.path)))
  assert.equal(adjacent.rows[0].from.value, '旧开场')
  assert.equal(adjacent.rows[0].to.value, '改二')

  const same = await host.call('card-diff:compare', { card: CARD, from: 2, to: 2 }).then(() => '', error => String(error.message))
  assert.match(same, /两版相同/, '同一版必须明确拒绝：' + same)

  const otherOnly = await host.call('card-diff:timeline', { card: OTHER })
  assert.equal(otherOnly.entries.length, 0, '另一张卡没有记录')
  const cross = await host.call('card-diff:compare', { card: OTHER, from: 1, to: 2 }).then(() => '', error => String(error.message))
  assert.match(cross, /不在这张卡的留存历史|没有这张卡的历史/, '不存在的版本必须拒绝，不能跨卡拼历史：' + cross)

  // 另一张卡自己产生历史后，用它的版本号查本卡不成立（版本属于各卡自己的链）。
  await host.setField(OTHER, '/data/description', '另一张改')
  await wait(60)
  const mismatch = await host.call('card-diff:compare', { card: CARD, from: 1, to: 9 }).then(() => '', error => String(error.message))
  assert.match(mismatch, /不在这张卡的留存历史/, '超出本卡留存范围必须拒绝：' + mismatch)
  ctx.disposeAll()
}))

// ------------------------------------ 3（大改比例：语义对齐后的叶位置并集，阈值 60%，空并集为零）

await check('大改比例按对齐后叶位置并集：插入一条不判大改，全字段改动判大改，空并集为零', scenario(async dir => {
  const host = createFakeHost({ dir })
  const greetings = Array.from({ length: 100 }, (_, index) => '开场' + index)
  host.addCard(CARD, wrap({ name: '卡', description: 'D1', alternate_greetings: greetings }))
  const ctx = await startPlugin(host, { checkpointEvery: 999 })

  // 只插入一条：语义对齐后 100 条全部配对，只有 1 处新增 → 1/101，远低于 60%。
  await host.mutate(CARD, json => { json.data.alternate_greetings.splice(50, 0, '插一条') })
  await wait(200)
  let entry = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1)
  assert.equal(entry.large, false, '插入一条不得判成大改：ratio=' + entry.ratio)
  assert.ok(entry.ratio < 0.05, '按位置比较会算出 50/101，按语义对齐应接近 1/101：' + entry.ratio)

  // 只有 4 个叶字段的卡全改：并集 4，变化 4 → 100%，超过阈值。
  const small = '/cards/small.json'
  host.addCard(small, wrap({ name: '小卡', description: 'a', first_mes: 'b', personality: 'c' }))
  await host.setField(small, '/data/description', 'A')
  await wait(80)
  await wait(200)
  const smallCtx = await host.call('card-diff:overview')
  assert.ok(smallCtx.cards.some(item => item.card === small), '小卡也要建基线')
  await host.mutate(small, json => { json.data.name = 'X名'; json.data.description = 'X'; json.data.first_mes = 'Y'; json.data.personality = 'Z' })
  await wait(200)
  const smallEntry = (await host.call('card-diff:timeline', { card: small })).entries.at(-1)
  assert.equal(smallEntry.large, true, '全部叶值都变必须判大改：ratio=' + smallEntry.ratio)
  assert.ok(smallEntry.ratio >= 0.6 && smallEntry.ratio <= 1, 'ratio 落在 [0.6, 1]：' + smallEntry.ratio)

  // 空并集视为零：让采集读到与被采集前完全相同的内容（hook 每次都把值改回去），
  // 于是得到一条 0 处改动、但带采集间隔标记的记录；它前一版内容与之相同，并集为空。
  await host.setField(CARD, '/data/description', 'D2')
  await wait(150)
  const before = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1)
  host.hooks.afterRead = async () => { await host.silentField(CARD, '/data/description', 'D2') }
  await host.setField(CARD, '/data/description', 'D3')
  await wait(250)
  host.hooks.afterRead = undefined
  const unstableEntry = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1)
  assert.equal(unstableEntry.changesTotal, 0, '内容没变的间隔记录有 0 处改动：' + unstableEntry.changesTotal)
  assert.equal(unstableEntry.unstable, true, '这条记录带采集间隔标记')
  const empty = await host.call('card-diff:compare', { card: CARD, from: before.seq, to: unstableEntry.seq })
  assert.equal(empty.total, 0, '两版内容相同，没有改动：' + empty.total)
  assert.equal(empty.ratio, 0, '空并集的比例必须是 0：' + empty.ratio)
  assert.equal(empty.large, false, '空并集不得判成大改')
  ctx.disposeAll()
}))

// ------------------------------- 4（大改补检查点，但差异照旧、来源不虚构）

await check('大改补一条检查点但差异全在、来源仍是观察采集，不标成原版恢复', scenario(async dir => {
  let host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  let ctx = await startPlugin(host, { checkpointEvery: 999 })

  await host.mutate(CARD, json => {
    json.data.name = '换名'
    json.data.description = '换说明'
    json.data.first_mes = '换开场'
    json.data.personality = '换性格'
  })
  await wait(200)

  const entry = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1)
  assert.equal(entry.large, true, '这是大改')
  assert.equal(entry.origin, 'observe', '来源是观察采集，不是被推断成的原版恢复：' + entry.origin)
  assert.equal(entry.changes.length, 4, '大改不隐藏差异：' + entry.changes.length)

  const lines = await logLines(dir)
  const large = lines.filter(line => line.type === 'checkpoint' && line.reason === 'large')
  assert.equal(large.length, 1, '大改额外写一条检查点：' + large.length)
  assert.equal(large[0].seq, entry.seq, '检查点与这条记录同一版本号')
  assert.ok(lines.filter(line => line.type === 'entry').length === 1, '不额外生成第二条记录')
  assert.ok(!lines.some(line => /原版恢复|restore/.test(String(line.origin))), '不得凭空写入原版恢复来源')

  // 大改后继续改：前态来自检查点，旧值正确。
  await host.setField(CARD, '/data/description', '再改')
  await wait(200)
  const next = (await host.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 })).entries.at(-1)
  assert.equal(next.changes[0].from.value, '换说明', '大改检查点之后的前态必须正确：' + JSON.stringify(next.changes[0].from))
  assert.equal(next.changes[0].to.value, '再改')
  assert.equal(next.large, false, '单字段改动不是大改：' + next.ratio)

  // 重启：大改检查点参与回放，两版差异仍然完整。
  const snapshot = host.snapshot(CARD)
  ctx.disposeAll()
  host = createFakeHost({ dir })
  host.addCard(CARD, snapshot)
  ctx = await startPlugin(host, { checkpointEvery: 999 })
  const span = await comparePages(host, CARD, 0, next.seq, 500)
  assert.equal(span.total, 4, '基线 → 最新 是按路径的净差异（description 只留最终值）：' + span.total)
  assert.equal(span.rows.find(row => row.path === '/description').to.value, '再改')
  assert.equal(span.meta.large, true, '跨大改的对比也标出大改比例')
  ctx.disposeAll()
}))

// --------------------------------- 5（读前冲刷与新增检查点不破坏旧版本可读性 + RPC 限额）

await check('读前冲刷把窗口合并进新版本，不给旧版本换 id，也不破坏旧版本可读性', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host, { checkpointEvery: 2 })

  await host.setField(CARD, '/data/description', '改一')
  await wait(80)
  await host.setField(CARD, '/data/first_mes', '改二')
  await wait(80)
  const before = await host.call('card-diff:timeline', { card: CARD })
  const seqsBefore = before.entries.map(entry => entry.seq)
  const compareBefore = await comparePages(host, CARD, seqsBefore[0], seqsBefore.at(-1))

  // 窗口没过就查：必须先把这次写入合并成一条新记录，而不是把它并进旧的那条。
  await host.setField(CARD, '/data/personality', '未等窗口')
  const flushed = await comparePages(host, CARD, seqsBefore.at(-1), seqsBefore.at(-1) + 1)
  assert.deepEqual(flushed.rows.map(row => row.path), ['/personality'], '读前冲刷出的新版本只含这次改动：' + JSON.stringify(flushed.rows.map(row => row.path)))

  const after = await host.call('card-diff:timeline', { card: CARD })
  assert.deepEqual(after.entries.map(entry => entry.seq), [...seqsBefore, seqsBefore.at(-1) + 1], '旧版本序号原样保留：' + JSON.stringify(after.entries.map(entry => entry.seq)))
  assert.equal(after.baselineSeq, 0, '基线版本不受冲刷影响')

  // 新旧检查点交替写入后，早先那两版的差异必须一字不变。
  const compareAfter = await comparePages(host, CARD, seqsBefore[0], seqsBefore.at(-1))
  assert.deepEqual(compareAfter.rows.map(row => [row.path, row.to.value]), compareBefore.rows.map(row => [row.path, row.to.value]), '追加检查点不得改变旧版本的对比结果')
  const lines = await logLines(dir)
  assert.ok(lines.filter(line => line.type === 'checkpoint' && line.reason === 'interval').length >= 1, '间隔检查点照常写')
  ctx.disposeAll()
}))

await check('大改动对比在 4 MB 限额内分页：每页都不超限，逐页拼回完整差异', scenario(async dir => {
  const host = createFakeHost({ dir })
  const many = {}
  for (let index = 0; index < 30_000; index += 1) many['f' + index] = 'v' + index
  host.addCard(CARD, wrap({ name: '大卡', many }))
  const ctx = await startPlugin(host, { checkpointEvery: 999 })

  await host.mutate(CARD, json => { for (const key of Object.keys(json.data.many)) json.data.many[key] = 'w' + key })
  await wait(3000)

  const entry = (await host.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 })).entries.at(-1)
  assert.equal(entry.large, true, '整卡全改必须判大改')
  const pages = await comparePages(host, CARD, 0, entry.seq, 500)
  assert.equal(pages.total, 30_000, '基线 → 大改 的改动总数：' + pages.total)
  assert.equal(pages.rows.length, 30_000, '逐页拼回全部改动：' + pages.rows.length)
  assert.equal(new Set(pages.rows.map(row => row.path)).size, 30_000, '不重不漏')
  assert.ok(host.maxResult <= MAX_RESULT, '任何一次返回都不能超过 4 MB：' + host.maxResult)

  const text = await host.call('card-diff:compare-text', { card: CARD, from: 0, to: entry.seq, path: '/many/f29999' })
  assert.equal(text.present.from, true)
  assert.match(String(text.rows.map(row => row.text).join('\n')), /v29999/, '未内联的改动也能并排读可读差异')
  assert.ok(host.maxResult <= MAX_RESULT)
  ctx.disposeAll()
}))

// --------------------------------------------- 6（浏览器侧：真 client.js + 假 React）

/**
 * 极简 hooks 渲染器：按树路径记住每个组件实例的 state / effect，
 * 让 lib/client.js 在假 React 下也能走完「点击 → setState → 重渲染」。
 * 只够本票断言用，不模拟真实 React 的调度。
 */
function createReact() {
  const instances = new Map()
  let cursor = null
  let dirty = false
  const effects = []

  const slotOf = key => {
    let slot = instances.get(key)
    if (!slot) { slot = { values: [], deps: [], cleanups: [] }; instances.set(key, slot) }
    return slot
  }
  const memo = (kind, fn, deps) => {
    const slot = slotOf(cursor.key)
    const index = cursor.index++
    const prev = slot.deps[index]
    const changed = !prev || !Array.isArray(deps) || deps.length !== prev.length || deps.some((item, at) => !Object.is(item, prev[at]))
    if (changed) {
      slot.values[index] = fn
      slot.deps[index] = deps ? [...deps] : []
    }
    if (kind === 'effect' && changed) effects.push({ key: cursor.key, index })
    return slot.values[index]
  }

  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState(initial) {
      const slot = slotOf(cursor.key)
      const index = cursor.index++
      if (!(index in slot.values)) slot.values[index] = typeof initial === 'function' ? initial() : initial
      const set = next => {
        const value = typeof next === 'function' ? next(slot.values[index]) : next
        if (Object.is(value, slot.values[index])) return
        slot.values[index] = value
        dirty = true
      }
      return [slot.values[index], set]
    },
    useCallback: (fn, deps) => memo('callback', fn, deps),
    useEffect: (fn, deps) => { memo('effect', fn, deps) },
    useRef(initial) {
      const slot = slotOf(cursor.key)
      const index = cursor.index++
      if (!(index in slot.values)) slot.values[index] = { current: initial }
      return slot.values[index]
    },
  }

  function expand(node, trail) {
    if (node === null || node === undefined || node === false || node === true) return null
    if (Array.isArray(node)) return node.map((child, index) => expand(child, trail.concat(index))).filter(Boolean)
    if (typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      const key = trail.join('.')
      const outer = cursor
      cursor = { key, index: 0 }
      let rendered
      try { rendered = node.type(node.props) } finally { cursor = outer }
      return expand(rendered, trail.concat('t'))
    }
    return { type: node.type, props: node.props, children: node.children.map((child, index) => expand(child, trail.concat(index))).filter(Boolean) }
  }

  function runEffects() {
    for (const effect of effects.splice(0)) {
      const slot = slotOf(effect.key)
      if (typeof slot.cleanups[effect.index] === 'function') {
        try { slot.cleanups[effect.index]() } catch (_) {}
      }
      const cleanup = slot.values[effect.index](...[])
      slot.cleanups[effect.index] = typeof cleanup === 'function' ? cleanup : null
    }
  }

  const tick = () => new Promise(resolve => setTimeout(resolve, 0))

  return {
    React,
    async render(node, id = 'root') {
      let tree = null
      for (let pass = 0; pass < 40; pass += 1) {
        dirty = false
        cursor = { key: id, index: 0 }
        tree = expand(node, [id])
        runEffects()
        for (let round = 0; round < 6; round += 1) await tick()
        if (!dirty) return tree
      }
      return tree
    },
    unmount() {
      for (const slot of instances.values()) {
        for (const cleanup of slot.cleanups) if (typeof cleanup === 'function') { try { cleanup() } catch (_) {} }
      }
    },
  }
}

const flatten = tree => {
  if (tree === null || tree === undefined || tree === false || tree === true) return []
  if (Array.isArray(tree)) return tree.flatMap(flatten)
  if (typeof tree !== 'object') return [tree]
  return [tree, ...flatten(tree.children || [])]
}
const textOfTree = tree => flatten(tree).filter(item => typeof item === 'string').join(' ')
const buttonsOf = tree => flatten(tree).filter(item => item && typeof item === 'object' && item.type === 'button' && typeof item.props?.onClick === 'function')
const labelOf = node => textOfTree(node.children ?? node.props?.children ?? [])

async function loadClient(tag) {
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?ticket03=' + tag) } finally { delete globalThis.window }
  return loaded[0].factory(() => createReact().React).__test
}

await check('侧栏：版本时间线列出留存版本，可指定旧/新并用真 openOverlay 打开并排层', async () => {
  const fake = createReact()
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?ticket03=ui') } finally { delete globalThis.window }
  const client = loaded[0].factory(() => fake.React).__test

  const calls = []
  const overlays = []
  let closed = 0
  const entries = [1, 2, 3].map(seq => ({
    seq, at: '2026-11-15T10:00:0' + seq + '.000Z', notifications: 1, unstable: false, origin: 'observe',
    changesTotal: 1, groups: [{ id: 'core', label: '核心字段', count: 1, open: true }],
    changes: [{ path: '/description', kind: 'changed', group: 'core', from: { present: true, value: '第' + (seq - 1) + '版' }, to: { present: true, value: '第' + seq + '版' } }],
  }))
  const ui = {
    apiVersion: 8,
    async callHost(name, args) {
      calls.push([name, args])
      if (name === 'card-diff:overview') {
        return { schemaVersion: 1, lastError: '', cards: [{ card: CARD, name: '卡', baseline: { revision: 0, origin: 'first-capture', at: '2026-11-15T09:00:00.000Z', seq: 0 }, entries: 3 }] }
      }
      if (name === 'card-diff:timeline') {
        return { card: args.card, baseline: { revision: 0, origin: 'first-capture', at: '2026-11-15T09:00:00.000Z', seq: 0 }, baselineSeq: 0, entries, gaps: [], badLines: 0, cursor: null, total: 3, retainedFrom: 0, replayable: true }
      }
      if (name === 'card-diff:compare') {
        return {
          card: args.card, from: { seq: args.from, origin: 'first-capture' }, to: { seq: args.to, origin: 'observe', at: '2026-11-15T10:00:03.000Z' },
          changes: [{ path: '/description', kind: 'changed', group: 'core', from: { present: true, value: '旧' }, to: { present: true, value: '新' } }],
          total: 1, next: null, offset: 0, ratio: 1, large: true, complete: true,
          ...(args.from === 2 || args.from === 0 ? {
            changes: [
              { path: '/description', kind: 'changed', group: 'core' },
              { path: '/character_book/entries/0/content', kind: 'changed', group: 'worldbook' },
              { path: '/character_book/entries/1/content', kind: 'changed', group: 'worldbook' },
            ], total: 3,
          } : {}),
          groups: [{ id: 'core', label: '核心字段', count: 1, open: true }],
        }
      }
      if (name === 'card-diff:compare-text') {
        if (args.path.endsWith('/0/content')) return textDiffOf('甲保留文字乙', '丙保留文字丁')
        if (args.path.endsWith('/1/content')) return args.offset
          ? { rows: [{ kind: 'same', text: '合成末页' }], next: null }
          : { ...textDiffOf('甲' + '保'.repeat(9000), '乙' + '保'.repeat(9000), args), next: 7 }
        return {
          card: args.card, from: args.from, to: args.to, path: args.path, present: { from: true, to: true },
          rows: [
            { kind: 'del', text: '旧的一行', parts: [{ text: '旧的一行', mark: false }] },
            { kind: 'add', text: '新的一行', parts: [{ text: '新的一行', mark: false }] },
          ],
          windowed: false, next: null, totalFrom: 4, totalTo: 4,
        }
      }
      throw new Error('未预期的处理器：' + name)
    },
    openOverlay(options) { overlays.push(options); return { close() { closed += 1 } } },
  }

  const tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'session-1' }), 'panel')
  const text = textOfTree(tree)
  assert.match(text, /版本时间线|改卡历史/, '侧栏必须渲染面板：' + text.slice(0, 120))
  for (const seq of [0, 1, 2, 3]) assert.match(text, new RegExp('#' + seq + '(\\D|$)'), '版本 #' + seq + ' 必须在时间线里可选')

  const disclosure = flatten(tree).find(node => node.type === 'details' && node.props['data-version-timeline'])
  assert.ok(disclosure?.props.open, '版本时间线默认展开并可原生折叠')
  assert.deepEqual(flatten(disclosure).filter(node => node.props?.['data-version'] !== undefined).map(node => node.props['data-version']), [3, 2, 1, 0])
  const buttons = buttonsOf(tree)
  const older = buttons.find(node => labelOf(node) === '设为旧' && String(flatten(node).length) !== '')
  const setNew = buttons.filter(node => labelOf(node) === '设为新')
  assert.ok(setNew.length >= 3, '每个留存版本都能被设为并排的新侧')
  assert.ok(buttons.some(node => /放大查看/.test(labelOf(node))), '必须有放大查看入口')

  // 默认旧侧 #2、新侧 #3；从 #1 那一行切换旧侧。
  const setFromList = buttons.filter(node => labelOf(node) === '设为旧')
  assert.equal(setFromList.length, 3, '仍可改选的旧侧版本：' + setFromList.length)
  assert.equal(buttons.filter(node => labelOf(node) === '旧 ✓').length, 1, '当前旧侧只有一个')
  const versionOne = flatten(disclosure).find(node => node.props?.['data-version'] === 1)
  await buttonsOf(versionOne).find(node => labelOf(node) === '设为旧').props.onClick({ preventDefault() {} })
  const afterFrom = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'session-1' }), 'panel')
  assert.match(textOfTree(afterFrom), /对比 #1 → #3/, '设为旧必须选中 #1：' + textOfTree(afterFrom).slice(0, 300))

  const overlayButton = buttonsOf(afterFrom).find(node => /放大查看（全屏并排）/.test(labelOf(node)))
  assert.ok(overlayButton, '找不到全屏并排按钮')
  assert.equal(overlayButton.props.disabled, false, '有两个版本时必须可点')
  await overlayButton.props.onClick({ preventDefault() {} })
  await new Promise(resolve => setTimeout(resolve, 0))

  assert.equal(overlays.length, 1, '必须真的调用宿主公开的 openOverlay')
  const opened = overlays[0]
  assert.equal(opened.gameId, 'session-1', '全屏层要带会话 id')
  assert.equal(opened.dismissible, true, '可被 Escape 关闭')
  assert.equal(typeof opened.render, 'function', 'render 由插件提供')
  assert.equal(typeof opened.onClose, 'function', '关闭回调要接上')
  assert.ok(calls.every(([name, args]) => name.startsWith('card-diff:')), '只调本插件的处理器')
  assert.ok(calls.filter(([name]) => name === 'card-diff:compare').every(([, args]) => args.card === CARD), '对比只针对同一张卡')

  // 全屏层的内容：并排两列 + 来源说明写清是推断。
  // 真宿主在 render 里给 close：调用它就会关掉这一层（面板退出时也用同一个 handle）。
  const hostClose = () => { closed += 1; opened.onClose?.() }
  let overlayTree = await fake.render(opened.render({ close: hostClose }), 'overlay')
  // 工单 #15 起手选两版对比（focusEntry=false）默认收起全部分类卡片，点击卡片标题或全部展开后阅读详情
  const descCardSummary = flatten(overlayTree).find(node => node?.type === 'summary' && /角色描述/.test(textOfTree(node)))
  if (descCardSummary) {
    await descCardSummary.props.onClick({ preventDefault() {} })
    overlayTree = await fake.render(opened.render({ close: hostClose }), 'overlay')
  }
  let overlayText = textOfTree(overlayTree)
  assert.match(overlayText, /旧值/, '并排左侧必须是旧值：' + overlayText.slice(0, 200))
  assert.match(overlayText, /新值/, '并排右侧必须是新值')
  // 单条改动点开才读可读差异：与侧栏一致，不在打开全屏层时对每条改动都发一次 RPC。
  // 工单 #14 起全分类统一复用行内/并排 DiffMode，取消「并排读取差异」旧文案，统一使用「读取全文差异」。
  const readDiff = buttonsOf(overlayTree).find(node => /读取全文差异/.test(labelOf(node)))
  assert.ok(readDiff, '每条改动都要有差异读取入口：' + JSON.stringify(buttonsOf(overlayTree).map(labelOf)))
  await readDiff.props.onClick({})
  overlayTree = await fake.render(opened.render({ close: hostClose }), 'overlay')
  overlayText = textOfTree(overlayTree)
  assert.match(overlayText, /旧的一行/, '旧侧要读到行块：' + overlayText.slice(0, 300))
  assert.match(overlayText, /新的一行/, '新侧要读到行块')
  assert.match(overlayText, /来源为观察推断/, '来源必须明说是推断')
  assert.match(overlayText, /1 处改动/, '必须显示改动总数：' + overlayText.slice(0, 200))
  // 票 12 起标签改名并写明判定口径：这里只加断言，不放宽原来那条。
  assert.match(overlayText, /大规模变更 100%/, 'large 必须标「大规模变更」并带比例：' + overlayText.slice(0, 300))
  assert.doesNotMatch(overlayText, /· 大改/, '不许再出现旧的「大改」措辞：' + overlayText.slice(0, 300))
  assert.match(overlayText, /不据此标「从原版恢复」/, '比例判定不得被读成原版恢复：' + overlayText.slice(0, 400))
  const compareCalls = calls.filter(([name]) => name === 'card-diff:compare')
  assert.ok(compareCalls.length >= 1)
  assert.ok(compareCalls.every(([, args]) => args.card === CARD && args.from === 1 && args.to === 3), '全屏层对比 #1 → #3：' + JSON.stringify(compareCalls.map(([, args]) => args)))

  const baselineRow = flatten(disclosure).find(node => node.props?.['data-version'] === 0)
  await buttonsOf(baselineRow).find(node => labelOf(node) === '设为旧').props.onClick({ preventDefault() {} })
  const manualPanel = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'session-1' }), 'panel')
  const manualButton = buttonsOf(manualPanel).find(node => /放大查看（全屏并排）/.test(labelOf(node)))
  manualButton.props.onClick()
  let manual = await fake.render(overlays.at(-1).render({ close: hostClose }), 'manual-compare')
  assert.match(textOfTree(manual), /同卡两版并排对比/)
  assert.equal(flatten(manual).find(node => node?.props?.['data-view'] === 'compare').props.style.background, 'var(--dsw-specific-sidebar-fill)', '弹层沿用 Tavern 底色')
  assert.equal(buttonsOf(manual).find(node => /内置世界书/.test(labelOf(node)) && node.props['aria-expanded'] !== undefined)?.props['aria-expanded'], true, '手选 #0 → #3：内置世界书分组默认展开')
  await buttonsOf(manual).find(node => labelOf(node).trim() === '全部展开').props.onClick()
  manual = await fake.render(overlays.at(-1).render({ close: hostClose }), 'manual-compare')
  assert.equal(flatten(manual).filter(node => node?.props?.['data-diff-mode'] === 'inline').length, 2, '手选 #0 → #3：世界书正文无需先展开组')

  const enlarge = buttonsOf(afterFrom).find(node => labelOf(node) === '放大查看')
  await enlarge.props.onClick({})
  const detail = await fake.render(overlays.at(-1).render({ close: hostClose }), 'single-entry')
  assert.match(textOfTree(detail), /新的一行/, '单条放大无需再点读取正文')
  const sections = tree => flatten(tree).filter(node => node?.props?.['data-compare-path']?.includes('character_book'))
  assert.equal(sections(detail).length, 2, '世界书组内不止首条自动打开')
  const modes = tree => flatten(tree).flatMap(node => node?.props?.['data-diff-mode'] || [])
  const [short, long] = sections(detail)
  assert.deepEqual(modes(short), ['inline'])
  assert.equal(flatten(short).find(node => node?.props?.['data-diff-mode'] === 'inline').props.style?.maxWidth, undefined, '行内正文由可用列宽决定，不设字符宽度上限')
  const marked = flatten(short).filter(node => node?.props?.style?.borderRadius === '2px').map(labelOf)
  assert.deepEqual(marked, ['甲', '乙', '丙', '丁'])
  assert.ok(flatten(short).some(node => node?.props?.['aria-label'] === '删除'))
  assert.ok(flatten(short).some(node => node?.props?.style?.overflowWrap === 'anywhere'))
  assert.equal(buttonsOf(detail).find(node => labelOf(node) === '关闭').props.autoFocus, true)
  assert.match(textOfTree(detail), /:focus-visible/)
  await buttonsOf(short).find(node => labelOf(node) === '并排').props.onClick()
  const renderDetail = () => fake.render(overlays.at(-1).render({ close: hostClose }), 'single-entry')
  const [split] = sections(await renderDetail())
  assert.deepEqual(modes(split), ['split'])
  assert.ok(flatten(split).some(node => node?.props?.style?.gridTemplateColumns === 'repeat(2, minmax(0, 1fr))'))
  assert.match(textOfTree(long), /省略/)
  assert.doesNotMatch(textOfTree(long), /全文/)
  await buttonsOf(long).find(node => labelOf(node) === '下一页文字').props.onClick()
  assert.match(textOfTree(await renderDetail()), /合成末页/)

  const closeButton = buttonsOf(overlayTree).find(node => labelOf(node) === '关闭')
  assert.ok(closeButton, '全屏层必须有可点的关闭入口')
  await closeButton.props.onClick({})
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(closed, 1, '关闭按钮必须走宿主给的 close（面板不会自己偷偷关层）')
  fake.unmount()
})

await check('全屏层分页：改动超过一页时有可见的「读取更多改动」，点开接着读', async () => {
  const fake = createReact()
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?ticket03=overlay') } finally { delete globalThis.window }
  const client = loaded[0].factory(() => fake.React).__test

  const calls = []
  const ui = {
    apiVersion: 8,
    async callHost(name, args) {
      calls.push([name, args])
      if (name === 'card-diff:compare') {
        const offset = args.offset || 0
        return {
          card: args.card, from: { seq: args.from, origin: 'observe' }, to: { seq: args.to, origin: 'observe' },
          changes: Array.from({ length: 2 }, (_, index) => ({
            path: '/f' + (offset + index), kind: 'changed', group: 'other',
            from: { present: true, value: 'v' + (offset + index) }, to: { present: true, value: 'w' + (offset + index) },
          })),
          total: 5, next: offset + 2 < 5 ? offset + 2 : null, offset, ratio: 0.2, large: false, complete: true,
          groups: [{ id: 'other', label: '其他字段', count: 5, open: true }],
        }
      }
      if (name === 'card-diff:compare-text') {
        return { card: args.card, from: args.from, to: args.to, path: args.path, present: { from: true, to: true }, rows: [{ kind: 'same', text: '行' }], windowed: false, next: null }
      }
      throw new Error('未预期的处理器：' + name)
    },
    openOverlay() { return { close() {} } },
  }

  const tree = await fake.render(fake.React.createElement(client.CompareOverlay, { ui, card: CARD, from: 1, to: 4, close: () => {} }), 'ov1')
  assert.match(textOfTree(tree), /已读 2 \/ 5/, '首屏只读一页并如实报进度：' + textOfTree(tree).slice(0, 200))
  const more = buttonsOf(tree).find(node => /读取更多改动/.test(labelOf(node)))
  assert.ok(more, '必须有「读取更多改动」入口')
  await more.props.onClick({})
  const next = await fake.render(fake.React.createElement(client.CompareOverlay, { ui, card: CARD, from: 1, to: 4, close: () => {} }), 'ov1')
  assert.match(textOfTree(next), /已读 4 \/ 5/, '点开后接着读下一页：' + textOfTree(next).slice(0, 240))
  assert.ok(calls.filter(([name]) => name === 'card-diff:compare').length >= 2)
  assert.ok(calls.every(([, args]) => args.card === CARD), '分页也不跨卡')
  fake.unmount()
})

await check('浏览器侧并排：同一份行块只按 kind 分列，不把旧行放进新列', async () => {
  const client = await loadClient('split')
  const { splitRows } = client
  const rows = [
    { kind: 'same', text: '共同行' },
    { kind: 'del', text: '删掉的' },
    { kind: 'add', text: '新增的' },
    { kind: 'gap', text: '', head: '头', omitted: 100 },
  ]
  const split = splitRows(rows)
  assert.deepEqual(split.left.map(row => row.kind), ['same', 'del', 'gap'])
  assert.deepEqual(split.right.map(row => row.kind), ['same', 'add', 'gap'])
  assert.equal(client.originText('first-capture'), '首次采集基线')
  assert.equal(client.originText('weird-origin'), 'weird-origin')
})

await check('票 04：乱序重复条目在智能模式下只按各卡有效唯一 ID 配对；不确定的项显示增删（单条目聚合）', scenario(async dir => {
  const row = (name, id, depth, content = '同一段正文') => ({ name, id, depth, content })
  const left = [row('甲', 10, 1), row('乙', 'z', 3), row('甲', 2, 2), row('乙', 'a', 4),
    row('坏', true, 5), row('坏', ' ', 6), row('坏', 9, 7), row('不同组', 9, 8, '唯一正文'),
    row('异正文', 20, 1, '完全无关左侧'), row('异正文', 21, 2, '不相似的条目'), row('空正文', 50, 1, ''), row('空正文', 51, 1)]
  const right = [row('乙', 'm', 3), row('甲', 30, 2), row('乙', 'b', 4), row('甲', 40, 1),
    row('坏', 5, 5), row('坏', 6, 6), row('坏', 7, 7), row('不同组', 11, 8, '唯一正文'),
    row('异正文', 40_000, 1, '雪山瀑布'), row('异正文', 40_001, 2, '沙漠夕阳'), row('空正文', 50, 2, ''), row('空正文', 51, 1)]
  const card = entries => wrap({ name: '卡', character_book: { entries } })
  const host = createFakeHost({ dir }).addCard(CARD, card(left)).addCard(OTHER, card(right))
  const ctx = await startPlugin(host)
  try {
    for (const reordered of [false, true]) {
      if (reordered) {
        await host.diskField(CARD, '/data/character_book/entries', [...left].reverse())
        await host.diskField(OTHER, '/data/character_book/entries', [...right].reverse())
      }
      const fast = await host.call('card-diff:compare-cards', { left: CARD, right: OTHER })
      assert.equal(fast.mode, 'fast')
      assert.ok(fast.changes.every(item => item.aggregated))
      assert.equal(fast.changes.filter(item => item.entry?.titleFrom === '异正文' && item.kind === 'changed').length, 2,
        '快速模式不比正文，同名条目按顺序配对')

      const { changes, mode } = await host.call('card-diff:compare-cards', { left: CARD, right: OTHER, mode: 'smart' })
      assert.equal(mode, 'smart')
      const jiaYi = changes.filter(item => item.aggregated && ['甲', '乙'].includes(item.entry?.titleFrom))
      assert.equal(jiaYi.length, 4)
      assert.deepEqual(
        jiaYi.flatMap(item => item.fields).filter(f => f.relPath === '/id')
          .map(f => [f.from.value, f.to.value]).sort(),
        [[10, 40], [2, 30], ['a', 'b'], ['z', 'm']],
      )
      assert.ok(!jiaYi.flatMap(item => item.fields).some(f => f.relPath === '/depth'))
      const empty = changes.filter(item => item.entry?.titleFrom === '空正文' || item.entry?.titleTo === '空正文')
      assert.equal(empty.length, 1)
      assert.deepEqual(
        empty[0].fields.map(f => [f.kind, f.relPath === '/depth', f.from.value, f.to.value]),
        [['changed', true, 1, 2]],
      )
      for (const [title, count] of [['坏', 3], ['异正文', 2]]) {
        const rows = changes.filter(item => item.entry?.titleFrom === title || item.entry?.titleTo === title)
        assert.deepEqual(rows.map(item => item.kind).sort(), [...Array(count).fill('added'), ...Array(count).fill('removed')])
      }
    }
  } finally { ctx.disposeAll() }
}))

await check('两卡差异：同一行变化之间的 500 个字符不高亮', scenario(async dir => {
  const middle = 'x'.repeat(500)
  const host = createFakeHost({ dir }).addCard(CARD, wrap({ name: '卡', description: 'A' + middle + 'B' }))
    .addCard(OTHER, wrap({ name: '卡', description: 'C' + middle + 'D' }))
  const ctx = await startPlugin(host)
  try {
    const sides = { left: CARD, right: OTHER }
    const { snapshot, changes } = await host.call('card-diff:compare-cards', sides)
    const view = await host.call('card-diff:compare-cards-text', { ...sides, snapshot, index: changes[0].index })
    for (const [row, ends] of [[view.rows[0], 'AB'], [view.rows[1], 'CD']]) {
      assert.equal(row.parts.filter(part => part.mark).map(part => part.text).join(''), ends)
      assert.equal(row.parts.filter(part => !part.mark).map(part => part.text).join(''), middle)
    }
  } finally { ctx.disposeAll() }
}))

await check('票 04：侧栏选两卡 → 真 RPC → 展开差异；不碰卡、历史或采集窗口', scenario(async dir => {
  const fake = createReact()
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?ticket04=ui') } finally { delete globalThis.window }
  const client = loaded[0].factory(() => fake.React).__test
  const host = createFakeHost({ dir }).addCard(CARD, baseCard()).addCard(OTHER, wrap({ name: '卡', description: '另一张卡正文' }))
  const ctx = await startPlugin(host, { notifyWindowMs: 60_000 })
  try {
    await host.call('card-diff:baseline', { card: CARD })
    let overlay
    const calls = []
    const ui = {
      callHost(name, args) { calls.push([name, args]); return host.call(name, args) },
      openOverlay(options) { overlay = options.render({ close() {} }); return { close() {} } },
    }
    // 不设当前卡，避免侧栏自己的时间线读取先冲刷采集窗口。
    const storage = globalThis.localStorage
    globalThis.localStorage = { getItem: () => null, setItem() {} }
    let panel
    try { panel = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true })) }
    finally { globalThis.localStorage = storage }
    const longValue = '刚保存的工作版' + '旧'.repeat(350_000) + '不可丢弃的中段' + '旧'.repeat(350_000)
    await host.setField(CARD, '/data/description', longValue)
    const historyBefore = await logLines(dir)
    const indexBefore = await readFile(host.indexPath(), 'utf8')
    const before = [CARD, OTHER].map(card => [host.snapshot(card), host.revision(card)])
    calls.length = 0
    host.calls.length = 0
    buttonsOf(panel).find(button => labelOf(button) === '两卡对比').props.onClick()
    // 停止侧栏轮询，只测已打开的对比层发出的请求。
    fake.unmount()
    const render = () => fake.render(overlay, 'working-overlay')
    const selects = tree => flatten(tree).filter(node => node?.type === 'select')
    const compare = tree => buttonsOf(tree).find(button => labelOf(button) === '比较工作版')
    let tree = await render()
    assert.equal(compare(tree).props.disabled, true)
    selects(tree)[0].props.onChange({ target: { value: CARD } })
    tree = await render()
    assert.equal(flatten(selects(tree)[1]).find(node => node?.props?.value === CARD).props.disabled, true)
    selects(tree)[1].props.onChange({ target: { value: OTHER } })
    tree = await render()
    assert.equal(compare(tree).props.disabled, false)
    assert.deepEqual(calls, [])
    compare(tree).props.onClick()
    tree = await render()
    const row = flatten(tree).find(node => node?.type === 'details' && textOfTree(node).includes('/description'))
    assert.ok(row)
    row.props.onToggle({ currentTarget: { open: true } })
    tree = await render()
    assert.match(textOfTree(tree), /刚保存的工作版/)
    assert.match(textOfTree(tree), /另一张卡正文/)
    const expand = buttonsOf(tree).find(button => labelOf(button) === '展开全文')
    assert.ok(expand)
    expand.props.onClick()
    tree = await render()
    const more = tree => buttonsOf(tree).find(button => labelOf(button) === '继续读取')
    assert.ok(more(tree), '超过 RPC 上限的全文必须分页')
    for (let page = 0; page < 10 && more(tree); page++) {
      more(tree).props.onClick()
      tree = await render()
    }
    assert.ok(!more(tree))
    const rendered = flatten(tree).filter(node => typeof node === 'string').join('')
    assert.ok(rendered.includes(longValue), '分块读完后应逐字显示整个旧值')
    buttonsOf(tree).find(button => labelOf(button) === '并排').props.onClick()
    tree = await render()
    assert.ok(flatten(tree).some(node => node?.props?.['data-diff-mode'] === 'split'))
    assert.equal(calls[0][0], 'card-diff:compare-cards')
    assert.ok(calls.slice(1).every(([name, args]) => name === 'card-diff:compare-cards-text' && args.snapshot === calls[1][1].snapshot))
    assert.deepEqual(new Set(host.calls), new Set(['listCards', 'cardRevision', 'readCardRaw']))
    assert.deepEqual([CARD, OTHER].map(card => [host.snapshot(card), host.revision(card)]), before)
    assert.deepEqual(await logLines(dir), historyBefore)
    assert.equal(await readFile(host.indexPath(), 'utf8'), indexBefore)
    // 正控：之后真正读时间线仍能结算刚才那一笔，说明不是没进入窗口。
    const timeline = await host.call('card-diff:timeline', { card: CARD })
    assert.equal(timeline.entries.length, 1)
    assert.notDeepEqual(await logLines(dir), historyBefore)
  } finally { fake.unmount(); ctx.disposeAll() }
}))

console.log('\n票 03 历史版本浏览与全屏对比')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)
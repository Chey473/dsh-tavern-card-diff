// 票 03 修复回归：留存边界。
// 已证实的反例：210 条记录、每卡留 200 条后，早期「被裁掉的改动」被当成不存在，
// bodyAt(最早留存版本) 从更早的前态起算，凭空长出幻影改动且 complete=true；
// 密集检查点下 baseline 锚被 prune，而浏览器仍无条件把 baselineSeq 列成可选版本，一点就报错。
// 唯一宿主接缝：真实 apply + 假 ctx.tavern + 注册的 handle 处理器；浏览器真 lib/client.js + 假 React。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createFakeHost } from './fake-tavern.mjs'
import { apply as pluginApply } from '../lib/index.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const results = []
let failures = 0

async function check(label, fn) {
  try {
    await fn()
    results.push('  ok   ' + label)
  } catch (error) {
    failures += 1
    results.push('  FAIL ' + label + '\n       ' + String((error && error.stack) || error).split('\n').slice(0, 7).join('\n       '))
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
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-03-repair-'))
    try { await body(dir) } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

const CARD = '/cards/a.json'
// 侧栏渲染用例只验本票的界面行为，不验选卡：给一条真实来源「上次有效选择」，
// 免得靠卡库首卡兜底（票 06 已删除该兜底：没有真实选择就是没有当前卡）。
globalThis.localStorage = { getItem: key => (key === 'dsh-tavern-card-diff:last-card' ? CARD : null), setItem() {}, removeItem() {} }

const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })

/** 读前冲刷：timeline 处理器会先把该卡的窗口合并落盘，用它代替 sleep 更确定。 */
const flush = (host, card = CARD) => host.call('card-diff:timeline', { card, maxBytes: 2000 })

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

/** 拿到这张卡的分片日志（整份原文），供人工裁剪用。 */
async function shardOf(dir, card = CARD) {
  const folders = (await readdir(path.join(dir, 'history'), { withFileTypes: true })).filter(item => item.isDirectory())
  for (const folder of folders) {
    const file = path.join(dir, 'history', folder.name, 'log.jsonl')
    const lines = (await readFile(file, 'utf8')).split('\n').filter(line => line.trim())
    if (lines.some(line => { try { return JSON.parse(line).card === card } catch { return false } })) return { file, lines }
  }
  throw new Error('找不到分片：' + card)
}

// --------------------------------------------------------------- 浏览器侧装载

/**
 * 极简 hooks 渲染器：按树路径记住每个组件实例的 state / effect，让 lib/client.js 走完
 * 「点击 → setState → 重渲染」。只够本票断言用，不模拟真实 React 的调度。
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
/** 版本时间线里实际列出的版本号：只认带 data-version 的版本行，不靠文本猜。 */
const versionRows = tree => flatten(tree)
  .filter(node => node && typeof node === 'object' && node.props && node.props['data-version'] !== undefined)
  .map(node => Number(node.props['data-version']))

async function loadClient(tag) {
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?repair03=' + tag) } finally { delete globalThis.window }
  return loaded[0]
}

/** 侧栏用的宿主替身：callHost 直连真实注册的处理器。 */
function uiOf(host, overlays) {
  return {
    apiVersion: 8,
    callHost: (name, args) => host.call(name, args || {}),
    openOverlay(options) { overlays.push(options); return { close() {} } },
  }
}

// ------------------------------------------------- 1（稀疏：每 20 条间隔检查点 + 裁到 200）
//
// 反例：1..10 改 extensions.tag（E0→E10），11..210 改 description。留 200 条后只剩 11..210，
// bodyAt(11) 从 baseline(0) 起算却缺了被裁掉的 1..10，于是 11→210 长出 10 条幻影 extra 改动，
// 而且 complete 还是 true。这里断言：最早留存版本可完整回放，幻影不存在，重启得到同一份正文。

await check('稀疏 20 间隔 + 裁到 200：最早留存版本仍可完整回放，不出现幻影改动，重启同结果', scenario(async dir => {
  let host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: 'D0', extensions: { tag: 'E0' } }))
  let ctx = await startPlugin(host, { checkpointEvery: 20 })
  await flush(host) // 首次采集建立基线

  for (let index = 1; index <= 10; index += 1) {
    await host.setField(CARD, '/data/extensions/tag', 'E' + index)
    await flush(host)
  }
  for (let index = 1; index <= 200; index += 1) {
    await host.setField(CARD, '/data/description', '第' + index + '版')
    await flush(host)
  }

  // 进程内的最早留存版本也必须完整：修复前它同样缺 1..10，只是根因在另一条路径上。
  const live = await comparePages(host, CARD, 11, 210, 500)
  assert.deepEqual(live.rows.map(row => [row.path, row.from.value, row.to.value]), [['/description', '第1版', '第200版']],
    '进程内 11→210 也只有 description：' + JSON.stringify(live.rows.map(row => row.path)))

  // 重启：分片整份仍在，重放时检查点（20/40/…/200）都成了锚。
  const snapshot = host.snapshot(CARD)
  ctx.disposeAll()
  host = createFakeHost({ dir })
  host.addCard(CARD, snapshot)
  ctx = await startPlugin(host, { checkpointEvery: 20 })

  // 根因证据：重放后 #11 的前态若从被裁掉的链头起算，就缺了 1..10 的 tag 改动，
  // 于是 11→210 凭空多出 /extensions/tag 这条幻影改动，而 complete 仍然是 true。
  const replaySpan = await comparePages(host, CARD, 11, 210, 500)
  assert.equal(replaySpan.total, 1, '重启后 11→210 只有 description 一条，不能有幻影 extra：' + JSON.stringify(replaySpan.rows.map(row => row.path)))
  assert.deepEqual(replaySpan.rows.map(row => row.path), ['/description'])
  assert.ok(!replaySpan.rows.some(row => String(row.path).startsWith('/extensions')), '被裁掉的 1..10 改动不许凭空冒出来')
  assert.equal(replaySpan.rows[0].from.value, '第1版', '最早留存版本的前态来自被保住的完整状态：' + JSON.stringify(replaySpan.rows[0].from))
  assert.equal(replaySpan.rows[0].to.value, '第200版')
  assert.equal(replaySpan.meta.complete, true, '链完整时才是 complete，这里确实完整')
  assert.deepEqual(replaySpan.rows.map(row => [row.path, row.from.value, row.to.value]), live.rows.map(row => [row.path, row.from.value, row.to.value]),
    '进程内与重放必须给出同一份正文：' + JSON.stringify({ live: live.rows.map(row => row.path), replay: replaySpan.rows.map(row => row.path) }))

  const after = await host.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 })
  assert.equal(after.total, 200, '重启后条数不变：' + after.total)
  assert.equal(after.retainedFrom, 11)
  assert.equal(after.readableFrom, 11, '重启后从最早留存版本起算：' + after.readableFrom)
  assert.equal(after.baselineReadable, false)

  const near = await comparePages(host, CARD, 11, 12, 500)
  assert.deepEqual(near.rows.map(row => row.path), ['/description'])
  assert.equal(near.rows[0].from.value, '第1版')
  assert.equal(near.rows[0].to.value, '第2版')

  // 每卡保住的是「200 个留存版本」，不是「200 条记录里只有第一条能读」：
  // 逐个版本回放一遍，全部可读，且都只差 description 一条。
  for (let seq = 13; seq <= 210; seq += 1) {
    const one = await host.call('card-diff:compare', { card: CARD, from: 11, to: seq, maxChanges: 5 })
    assert.equal(one.total, 1, '留存版本 #' + seq + ' 必须可回放：' + JSON.stringify(one.changes.map(row => row.path)))
    assert.equal(one.changes[0].path, '/description', '留存版本 #' + seq + ' 的差异必须只是 description')
  }

  const gone = await host.call('card-diff:compare', { card: CARD, from: 0, to: 210 }).then(() => '', error => String(error.message))
  assert.match(gone, /留存范围/, '已裁剪的基线版本必须明确拒绝，不拿别的版本冒充：' + gone)

  // 重启后继续改 tag：旧侧必须带着「被裁掉的 1..10」的结果 E10，不是退回基线里的 E0。
  // 这一条把「进程内 / 重放 / 重启同义」钉在同一个可观察值上。
  await host.setField(CARD, '/data/extensions/tag', 'E11')
  await flush(host)
  const moved = await comparePages(host, CARD, 12, 211, 500)
  const tag = moved.rows.find(row => row.path === '/extensions/tag')
  assert.ok(tag, '12→211 必须含 tag 改动：' + JSON.stringify(moved.rows.map(row => row.path)))
  assert.equal(tag.from.value, 'E10', '重放后的前态必须带着已裁掉的 1..10 改动：' + JSON.stringify(tag.from))
  assert.equal(tag.to.value, 'E11')
  const goneAfter = await host.call('card-diff:compare', { card: CARD, from: 0, to: 210 }).then(() => '', error => String(error.message))
  assert.match(goneAfter, /留存范围/, '重启后基线版本仍不可读，且要明确说：' + goneAfter)
  ctx.disposeAll()
}))

// ------------------------------------- 2（密集 large 锚 + 浏览器只列可回放版本）
//
// 反例：每条都是大改 → 每条同序号写检查点，锚非常密。裁剪后 baseline 锚被 prune，
// 但浏览器照旧把 baselineSeq=0 列成可选版本，点一下 compare(0, n) 直接报错。

await check('密集 large 锚：起点锚被重建，浏览器不列不可回放版本，点开的并排对比不报错', scenario(async dir => {
  let host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: 'N0', description: 'D0', first_mes: 'F0', personality: 'P0' }))
  let ctx = await startPlugin(host, { checkpointEvery: 999 })
  await flush(host)

  for (let index = 1; index <= 210; index += 1) {
    await host.mutate(CARD, json => {
      json.data.name = 'N' + index
      json.data.description = 'D' + index
      json.data.first_mes = 'F' + index
      json.data.personality = 'P' + index
    })
    await flush(host)
  }

  // 进程内先确认起点正确：密集锚下最早留存版本的前态来自它自己的大改检查点。
  const span = await comparePages(host, CARD, 11, 210, 500)
  assert.equal(span.total, 4, '四个叶字段各一条：' + span.total)
  assert.deepEqual(span.rows.map(row => row.path).sort(), ['/description', '/first_mes', '/name', '/personality'])
  assert.equal(span.rows.find(row => row.path === '/description').from.value, 'D11', '最早留存版本的前态正确：' + JSON.stringify(span.rows.find(row => row.path === '/description').from))

  // 重启：baseline 锚在重放时被 prune，正好复现「浏览器列出来但点开报错」的现场。
  const snapshot = host.snapshot(CARD)
  ctx.disposeAll()
  host = createFakeHost({ dir })
  host.addCard(CARD, snapshot)
  ctx = await startPlugin(host, { checkpointEvery: 999 })

  // 真 client.js + 假 React：可选版本只列实际能回放的。修复前这里会把 #0 列成可选，
  // 点一下就 compare(0, n) 报错——先钉这一条，它是这条缺陷在界面上的可观察形态。
  const fake = createReact()
  const entry = await loadClient('dense')
  const client = entry.factory(() => fake.React).__test
  const overlays = []
  const ui = uiOf(host, overlays)
  const tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'session-1' }), 'panel')

  const listed = versionRows(tree).sort((left, right) => left - right)
  assert.equal(listed.length, 200, '留存版本 11..210 全部可选：' + listed.length)
  assert.equal(listed[0], 11, '第一个可选版本是可读起点 #11，不是不可回放的 #0：' + listed[0])
  assert.ok(!listed.includes(0), '不可回放的基线版本不许列进时间线')
  assert.match(textOfTree(tree), /可读起点 #11/, '界面要明确说出留存边界：' + textOfTree(tree).slice(0, 400))

  const after = await host.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 })
  assert.equal(after.readableFrom, 11, '重启后可读起点仍是 #11：' + after.readableFrom)
  assert.equal(after.baselineReadable, false, 'baseline 锚已被裁剪，不能再声称可读')
  const dead = await host.call('card-diff:compare', { card: CARD, from: 0, to: 210 }).then(() => '', error => String(error.message))
  assert.match(dead, /留存范围/, '重启后 #0 已不可回放（这就是「点即报错」的根因）：' + dead)

  const overlayButton = buttonsOf(tree).find(node => /放大查看（全屏并排）/.test(labelOf(node)))
  assert.ok(overlayButton, '必须有全屏并排入口')
  await overlayButton.props.onClick({ preventDefault() {} })
  assert.equal(overlays.length, 1, '默认选中的两版都必须是可回放版本，点开不报错')
  let overlayTree = await fake.render(overlays[0].render({ close: () => {} }), 'overlay-dense')
  let overlayText = textOfTree(overlayTree)
  assert.ok(!/读取失败|留存范围/.test(overlayText), '并排层不许出现回放失败：' + overlayText.slice(0, 300))
  assert.match(overlayText, /4 处改动|已读全部 4 处/, '并排层要读到真实改动：' + overlayText.slice(0, 300))
  // 工单 #15 起手选两版对比（focusEntry=false）默认收起全部分类卡片，点击「全部展开」查看详情
  await buttonsOf(overlayTree).find(b => labelOf(b).trim() === '全部展开').props.onClick()
  overlayTree = await fake.render(overlays[0].render({ close: () => {} }), 'overlay-dense')
  overlayText = textOfTree(overlayTree)
  assert.match(overlayText, /D209/, '旧侧取 #209 的值')
  assert.match(overlayText, /D210/, '新侧取 #210 的值')
  fake.unmount()
  ctx.disposeAll()
}))

// -------------------------------------------- 3（链真的缺起点：明确拒绝，不幻影 complete）
//
// 用人工裁剪过的分片模拟「头部已被压缩掉」的历史：11..19 的记录还在，但没有任何不晚于 #11 的锚。
// 这些版本不许被列成可选，也不许拿别的版本冒充成 complete 的对比结果。

await check('缺失回放起点：明确拒绝并暴露可读起点，浏览器只列真正能回放的版本', scenario(async dir => {
  let host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: 'D0' }))
  let ctx = await startPlugin(host, { checkpointEvery: 20 })
  await flush(host)
  for (let index = 1; index <= 40; index += 1) {
    await host.setField(CARD, '/data/description', '第' + index + '版')
    await flush(host)
  }
  const snapshot = host.snapshot(CARD)
  ctx.disposeAll()

  // 头部裁剪：扔掉 baseline 行与 seq<=10 的记录行，检查点行（20/40）保留。
  const shard = await shardOf(dir)
  const kept = shard.lines.filter(line => {
    const parsed = JSON.parse(line)
    if (parsed.type === 'baseline') return false
    if (parsed.type === 'entry') return Number(parsed.seq) > 10
    return true
  })
  await writeFile(shard.file, kept.join('\n') + '\n', 'utf8')

  host = createFakeHost({ dir })
  host.addCard(CARD, snapshot)
  ctx = await startPlugin(host, { checkpointEvery: 20 })

  const timeline = await host.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 })
  assert.equal(timeline.total, 30, '11..40 这 30 条记录仍在：' + timeline.total)
  assert.equal(timeline.retainedFrom, 11)
  assert.equal(timeline.readableFrom, 20, '可读起点只能是最近的可用锚 #20：' + timeline.readableFrom)
  assert.equal(timeline.baselineReadable, false)
  assert.equal(timeline.replayable, true, '部分可读不等于整条链不可读')

  const orphan = await host.call('card-diff:compare', { card: CARD, from: 11, to: 40 }).then(() => '', error => String(error.message))
  assert.match(orphan, /留存范围/, '缺起点的版本必须明确拒绝，不许拿 #20 的前态冒充：' + orphan)

  const ok = await comparePages(host, CARD, 20, 40, 500)
  assert.equal(ok.total, 1, '#20→#40 只有 description：' + ok.total)
  assert.equal(ok.rows[0].from.value, '第20版')
  assert.equal(ok.meta.complete, true)

  const fake = createReact()
  const entry = await loadClient('orphan')
  const client = entry.factory(() => fake.React).__test
  const tree = await fake.render(fake.React.createElement(client.Panel, { ui: uiOf(host, []), visible: true, gameId: 'session-1' }), 'panel')
  const listed = versionRows(tree).sort((left, right) => left - right)
  assert.equal(listed.length, 21, '只列 #20..#40 这 21 个可回放版本：' + listed)
  assert.equal(listed[0], 20, '第一个可选版本是 #20：' + listed[0])
  assert.ok(!listed.includes(11), '#11 没有回放起点，不许列出来')
  assert.match(textOfTree(tree), /可读起点 #20/, '界面要说清边界')
  fake.unmount()
  ctx.disposeAll()
}))

// ---------------------------------- 4（完全没有检查点也要保住边界：只有基线的链）
//
// 这是「边界锚靠裁剪时现算」的那一半：checkpointEvery 很大时链上只有 baseline 一个锚，
// 裁剪后 baseline 早已离留存范围太远，边界状态只能由被裁掉那一刻的完整前态推出来。

await check('只有基线没有检查点：裁剪时现算的边界状态让最早留存版本仍可完整回放', scenario(async dir => {
  let host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: 'D0', extensions: { tag: 'E0' } }))
  let ctx = await startPlugin(host, { checkpointEvery: 999 })
  await flush(host)

  for (let index = 1; index <= 10; index += 1) {
    await host.setField(CARD, '/data/extensions/tag', 'E' + index)
    await flush(host)
  }
  for (let index = 1; index <= 200; index += 1) {
    await host.setField(CARD, '/data/description', '第' + index + '版')
    await flush(host)
  }

  // 根因：只有 baseline 一个锚时，裁剪后 #11 的前态只能从 baseline 推，
  // 缺了被裁掉的 1..10 → 11→210 多出幻影 /extensions/tag。
  const liveSpan = await comparePages(host, CARD, 11, 210, 500)
  assert.deepEqual(liveSpan.rows.map(row => row.path), ['/description'], '进程内不许有幻影 extra：' + JSON.stringify(liveSpan.rows.map(row => row.path)))
  assert.equal(liveSpan.rows[0].from.value, '第1版')

  const live = await host.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 })
  assert.equal(live.total, 200)
  assert.equal(live.readableFrom, 11, '只有基线时同样从最早留存版本起算：' + live.readableFrom)
  assert.equal(live.baselineReadable, false)

  const snapshot = host.snapshot(CARD)
  ctx.disposeAll()
  host = createFakeHost({ dir })
  host.addCard(CARD, snapshot)
  ctx = await startPlugin(host, { checkpointEvery: 999 })

  const replaySpan = await comparePages(host, CARD, 11, 210, 500)
  assert.deepEqual(replaySpan.rows.map(row => row.path), ['/description'], '重放同样不许有幻影 extra：' + JSON.stringify(replaySpan.rows.map(row => row.path)))
  assert.equal(replaySpan.rows[0].from.value, '第1版')
  assert.equal(replaySpan.meta.complete, true)
  const after = await host.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 })
  assert.equal(after.readableFrom, 11, '重放后可读起点不变：' + after.readableFrom)
  ctx.disposeAll()
}))

console.log('\n票 03 修复：留存边界')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)

// 评审修复回归：D1/D2 成组追加的终态正文、D3 幻影改动、规范轴重启比对与 lastError 作用域、
// D4 历史起点文案、D5 value/restore-value 读前冲刷、D6 活进程与重启的缺口一致。
// 唯一接缝照旧：真实 apply + 假 ctx.tavern + 注册的 handle 处理器；浏览器侧真 lib/client.js + 假 React。
// 失败以非零退出码结束；不为内部算法另加测试导出。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createFakeHost } from './fake-tavern.mjs'
import { createReact, textOfTree } from './fake-react.mjs'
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
  await pluginApply(ctx, { dataDir: host.dir, notifyWindowMs: 20, checkpointEvery: 999, ...config })
  return ctx
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

function scenario(body) {
  return async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-review-'))
    try { await body(dir) } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

const CARD = '/cards/a.json'

async function logLines(dir, card = CARD) {
  const folders = await readdir(path.join(dir, 'history'), { withFileTypes: true }).catch(() => [])
  for (const folder of folders) {
    if (!folder.isDirectory()) continue
    const text = await readFile(path.join(dir, 'history', folder.name, 'log.jsonl'), 'utf8').catch(() => '')
    const parsed = text.split('\n').filter(line => line.trim()).map(line => {
      try { return JSON.parse(line) } catch { return null }
    }).filter(Boolean)
    if (parsed.some(line => line.card === card)) return parsed
  }
  return []
}

/** 同一个数据区重启：新宿主 + 同一份卡正文快照。 */
async function reboot(dir, snapshot, config = {}) {
  const host = createFakeHost({ dir })
  host.addCard(CARD, snapshot)
  const ctx = await startPlugin(host, config)
  await wait(120)
  return { host, ctx }
}

// ------------------------------- 1（D1/D2：成组追加的终态正文就是真实卡）

await check('成组恢复补回被删条目：卡 / bodyAt / 对比 / 检查点 / 重启都是真实正文，且只有一条记录', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, { data: { name: 'Hero', alternate_greetings: ['a'] } })
  let ctx = await startPlugin(host, { checkpointEvery: 2 })

  await host.mutate(CARD, json => { json.data.alternate_greetings = [] })
  await wait(150)
  const seq = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1).seq
  const structural = (await host.call('card-diff:changes', { card: CARD, seq, offset: 0, maxChanges: 20 }))
    .changes.find(change => change.structural === true)
  assert.ok(structural, '删除唯一一条开场白必须是结构改动')
  const removed = structural.items.find(item => item.op === 'removed')
  assert.ok(removed, '结构条目里要有一条 removed：' + JSON.stringify(structural.items))

  const items = [{ seq, path: '/alternate_greetings', item: { op: 'removed', identity: { kind: 'value' }, indexFrom: removed.indexFrom } }]
  const preview = await host.call('card-diff:preview-group', { card: CARD, items })
  assert.equal(preview.writable.ok, true, JSON.stringify(preview.writable))
  const written = await host.call('card-diff:restore-group', {
    card: CARD, expectedRevision: preview.expectedRevision,
    items: preview.items.map(row => ({ seq: row.seq, path: row.path, item: row.item, expect: row.expect })),
  })
  assert.equal(written.ok, true, JSON.stringify(written))
  assert.equal(written.observed, 'exact', '自己那一次追加不是「窗口内别人也改了」：' + JSON.stringify(written))
  assert.equal(written.observedSeq, null, '纯追加不许额外来一条 observe 记录：' + JSON.stringify(written))

  await wait(80)
  await host.call('card-diff:timeline', { card: CARD })
  const restoredSeq = written.entry.seq
  const real = host.snapshot(CARD).data.alternate_greetings
  assert.deepEqual(real, ['a'], '卡上真实值要是补回来的那一条')

  const timeline = await host.call('card-diff:timeline', { card: CARD })
  assert.equal(timeline.entries.filter(entry => entry.origin === 'restore').length, 1, '一次整组恢复只留一条记录：' + JSON.stringify(timeline.entries.map(entry => entry.origin)))
  assert.equal(timeline.entries.length, 2, '基线之后只有「删除」与「恢复」两条：' + JSON.stringify(timeline.entries.map(entry => entry.seq)))

  // #删除（正文 []）→ #恢复 唯一的那条差异就是「补回 a」，终态必须等于卡上真实值。
  const compare = await host.call('card-diff:compare', { card: CARD, from: seq, to: restoredSeq, offset: 0, maxChanges: 50 })
  assert.deepEqual(compare.changes.map(change => change.path), ['/alternate_greetings'], '#删除 → #恢复 只该差这一段：' + JSON.stringify(compare.changes.map(change => change.path)))
  assert.deepEqual(compare.changes[0].from.value, [], '#恢复 的前态是真实删除后的空数组：' + JSON.stringify(compare.changes[0].from))
  assert.deepEqual(compare.changes[0].to.value, ['a'], '#恢复 的终态要等于卡上真实值（少一元素就是这里露馅）：' + JSON.stringify(compare.changes[0].to))

  const lines = await logLines(dir)
  const checkpoint = lines.filter(line => line.type === 'checkpoint' && Number(line.seq) === restoredSeq).at(-1)
  assert.ok(checkpoint, 'seq=' + restoredSeq + ' 应该有间隔检查点：' + JSON.stringify(lines.map(line => [line.type, line.seq])))
  assert.deepEqual(checkpoint.body.alternate_greetings, ['a'], '检查点存的是真实终态：' + JSON.stringify(checkpoint.body.alternate_greetings))

  ctx.disposeAll()
  const second = await reboot(dir, host.snapshot(CARD), { checkpointEvery: 2 })
  const body = (await second.host.call('card-diff:preview', { card: CARD, seq: restoredSeq, path: '/alternate_greetings' })).expectedRevision !== undefined
  assert.equal(body, true)
  const reborn = await second.host.call('card-diff:compare', { card: CARD, from: seq, to: restoredSeq, offset: 0, maxChanges: 50 })
  assert.deepEqual(reborn.changes.map(change => change.path), ['/alternate_greetings'], '重启后仍然是同一段差异：' + JSON.stringify(reborn.changes.map(change => change.path)))
  assert.deepEqual(reborn.changes[0].to.value, ['a'], '重启后终态仍等于卡上真实值：' + JSON.stringify(reborn.changes[0].to))
  second.ctx.disposeAll()
}))

// ------------------------------- 2（D3 根因：错检查点不再放大成重启后的幻影改动）

await check('整组恢复之后重启再改别的字段：新记录只报那一个字段，不出现幻影改动', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, { data: { name: 'Hero', description: 'v1', alternate_greetings: ['a'] } })
  let ctx = await startPlugin(host, { checkpointEvery: 2 })

  await host.mutate(CARD, json => { json.data.alternate_greetings = [] })
  await wait(150)
  const seq = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1).seq
  const structural = (await host.call('card-diff:changes', { card: CARD, seq, offset: 0, maxChanges: 20 }))
    .changes.find(change => change.structural === true)
  const removed = structural.items.find(item => item.op === 'removed')
  const items = [{ seq, path: '/alternate_greetings', item: { op: 'removed', identity: { kind: 'value' }, indexFrom: removed.indexFrom } }]
  const preview = await host.call('card-diff:preview-group', { card: CARD, items })
  await host.call('card-diff:restore-group', {
    card: CARD, expectedRevision: preview.expectedRevision,
    items: preview.items.map(row => ({ seq: row.seq, path: row.path, item: row.item, expect: row.expect })),
  })
  await wait(80)
  await host.call('card-diff:timeline', { card: CARD })
  ctx.disposeAll()

  const second = await reboot(dir, host.snapshot(CARD), { checkpointEvery: 2 })
  await second.host.setField(CARD, '/data/description', 'v2')
  await wait(150)
  const last = (await second.host.call('card-diff:timeline', { card: CARD })).entries.at(-1)
  const page = await second.host.call('card-diff:changes', { card: CARD, seq: last.seq, offset: 0, maxChanges: 50 })
  assert.deepEqual(page.changes.map(change => change.path), ['/description'], '只改说明就只报说明：' + JSON.stringify(page.changes.map(change => [change.path, change.from, change.to])))
  second.ctx.disposeAll()
}))

// ------------------------------- 3（规范轴：重启比对按内容，不把 revision 相等当没变）

await check('停用期间外部写盘（revision 不变）：重启记一条带间隔的观察，正文与卡一致', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, { data: { name: 'A', description: '原值', first_mes: '开场' } })
  let ctx = await startPlugin(host)
  await host.call('card-diff:baseline', { card: CARD })
  await wait(120)
  ctx.disposeAll()

  // 停用期间的外部写盘：内容变了，revision 不动、也不发通知。
  await host.diskField(CARD, '/data/description', '外部改的说明')
  const revisionBefore = host.revision(CARD)

  const second = await reboot(dir, host.snapshot(CARD))
  const timeline = await second.host.call('card-diff:timeline', { card: CARD })
  assert.equal(second.host.revision(CARD), revisionBefore, '这个场景的前提是 revision 没变')
  assert.equal(timeline.entries.length, 1, '内容变了就必须记一条：' + JSON.stringify(timeline.entries.map(entry => [entry.seq, entry.origin])))
  const entry = timeline.entries[0]
  assert.equal(entry.origin, 'resume', '重启后的第一眼看不出是谁改的，来源标 resume：' + entry.origin)
  assert.ok(timeline.gaps.some(gap => gap.reason === 'resume'), '观察间隔必须可见：' + JSON.stringify(timeline.gaps))
  const page = await second.host.call('card-diff:changes', { card: CARD, seq: entry.seq, offset: 0, maxChanges: 20 })
  assert.deepEqual(page.changes.map(change => [change.path, change.from.value, change.to.value]), [['/description', '原值', '外部改的说明']])

  // 重启一次仍然只有这一条：不因为「内容已经追平」再补一条。
  second.ctx.disposeAll()
  const third = await reboot(dir, second.host.snapshot(CARD))
  const again = await third.host.call('card-diff:timeline', { card: CARD })
  assert.equal(again.entries.length, 1, '追平之后重启不再重复记：' + JSON.stringify(again.entries.map(item => item.seq)))
  third.ctx.disposeAll()
}))

// ------------------------------- 4（规范轴：lastError 按来源清，不抹别的失败）

await check('卡库列表读取恢复后只清那一条错误，别的失败照旧可见', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, { data: { name: 'A', description: '原值' } })
  const ctx = await startPlugin(host)
  await wait(120)

  const realList = host.tavern.listCards
  host.tavern.listCards = async () => { throw new Error('临时读失败') }
  let overview = await host.call('card-diff:overview')
  assert.match(String(overview.lastError || ''), /卡库/, '读取失败本身要可见：' + overview.lastError)

  host.tavern.listCards = realList
  overview = await host.call('card-diff:overview')
  assert.equal(overview.lastError, '', '读回来之后那一条要撤掉：' + overview.lastError)

  // 另一类失败：采集中途抛错 → 采集失败。它不许被「卡库列表读取成功」顺手抹掉。
  host.hooks.afterRead = () => { throw new Error('读卡正文失败') }
  await host.setField(CARD, '/data/description', '改一')
  await wait(150)
  host.hooks.afterRead = null
  const withCapture = await host.call('card-diff:overview')
  assert.match(String(withCapture.lastError || ''), /采集失败/, '采集失败要可见：' + withCapture.lastError)
  overview = await host.call('card-diff:overview')
  assert.match(String(overview.lastError || ''), /采集失败/, '清卡库错误不许把采集失败一起抹掉：' + overview.lastError)
  ctx.disposeAll()
}))

// ------------------------------- 5（D5：value / restore-value 也读前冲刷）

await check('窗口还没合并时 card-diff:value 与 restore-value 也能读到那条记录', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, { data: { name: 'A', description: '原值' } })
  const ctx = await startPlugin(host, { notifyWindowMs: 1500 })
  await wait(120)

  // 只发通知、不等窗口结束：此刻那条记录还没落盘（基线是 0，下一条就是 1）。
  await host.setField(CARD, '/data/description', '新值')
  const value = await host.call('card-diff:value', { card: CARD, seq: 1, path: '/description', side: 'to', offset: 0 })
  assert.equal(value.present, true, 'value 要先冲刷该卡窗口：' + JSON.stringify(value))
  assert.equal(value.text, '新值')

  await host.setField(CARD, '/data/description', '再新值')
  const restoreValue = await host.call('card-diff:restore-value', { card: CARD, seq: 2, path: '/description', side: 'target', offset: 0 })
  assert.equal(restoreValue.present, true, 'restore-value 也要先冲刷：' + JSON.stringify(restoreValue))
  assert.equal(restoreValue.text, '新值')
  ctx.disposeAll()
}))

// ------------------------------- 6（D6：活进程与重启的缺口一致）

await check('窗口内另有变化：活进程的缺口与重启后的缺口一致', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, { data: { name: 'A', description: '原值' } })
  const ctx = await startPlugin(host, { checkpointEvery: 999 })
  await host.setField(CARD, '/data/description', '新值')
  await wait(150)

  // 写回成功之后、插件再读之前别人又写了一笔：恢复记一条 exact，另补一条 unstable 观察。
  host.hooks.afterWrite = () => { void host.setField(CARD, '/data/personality', '并发性格') }
  const seq = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1).seq
  const preview = await host.call('card-diff:preview', { card: CARD, seq, path: '/description' })
  const written = await host.call('card-diff:restore', {
    card: CARD, seq, path: '/description', expectedRevision: preview.expectedRevision, expect: preview.expect,
  })
  host.hooks.afterWrite = null
  assert.equal(written.ok, true, JSON.stringify(written))
  await wait(120)

  const live = await host.call('card-diff:timeline', { card: CARD })
  const unstable = live.entries.filter(entry => entry.unstable).map(entry => entry.seq)
  assert.ok(unstable.length, '要有那条窗口内观察：' + JSON.stringify(live.entries.map(entry => [entry.seq, entry.origin, entry.unstable])))
  for (const seqNo of unstable) {
    assert.ok(live.gaps.some(gap => Number(gap.seq) === Number(seqNo)), '活进程也要给 unstable 记缺口（' + seqNo + '）：' + JSON.stringify(live.gaps))
  }
  ctx.disposeAll()

  const second = await reboot(dir, host.snapshot(CARD), { checkpointEvery: 999 })
  const after = await second.host.call('card-diff:timeline', { card: CARD })
  const norm = list => list.map(gap => gap.reason + '@' + gap.seq).sort()
  assert.deepEqual(norm(after.gaps), norm(live.gaps), '重启后的缺口必须与活进程一致：' + JSON.stringify({ live: live.gaps, after: after.gaps }))
  second.ctx.disposeAll()
}))

// ------------------------------- 6b（D6 补：同一条 unstable 记录的缺口只记一次）

await check('窗口冲刷时采集不稳：该序号只有一个缺口，重启重放也不重复', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, { data: { name: 'A', description: '原值' } })
  const ctx = await startPlugin(host, { checkpointEvery: 999 })
  await wait(120)

  // 每次读卡后立刻静默推进 revision（内容也变）：capture 前后两次比对都不一致 → 这条记录带采集间隔。
  // 它走的是窗口冲刷（flush）这条路径，也就是采集与 append 各写一次缺口的那条。
  const readCardRaw = host.tavern.readCardRaw
  let reads = 0
  host.tavern.readCardRaw = async args => {
    const raw = await readCardRaw(args)
    reads += 1
    await host.silentField(CARD, '/data/personality', 'p' + reads)
    return raw
  }
  await host.setField(CARD, '/data/description', '新值')
  await wait(300)
  host.tavern.readCardRaw = readCardRaw

  const live = await host.call('card-diff:timeline', { card: CARD })
  const unstable = live.entries.filter(entry => entry.unstable).map(entry => Number(entry.seq))
  assert.ok(unstable.length, '要有那条带采集间隔的记录：' + JSON.stringify(live.entries.map(entry => [entry.seq, entry.origin, entry.unstable])))
  for (const seqNo of unstable) {
    const hits = live.gaps.filter(gap => Number(gap.seq) === seqNo)
    assert.equal(hits.length, 1, '该序号只许一个缺口（' + seqNo + '）：' + JSON.stringify(live.gaps))
  }
  ctx.disposeAll()

  // 重启重放同一条记录，缺口仍只有一条（reason 仍是 unstable）；
  // 重启若另记 resume，那是它自己新的一条观察，算在别的序号上，这里不并计。
  const second = await reboot(dir, host.snapshot(CARD), { checkpointEvery: 999 })
  const after = await second.host.call('card-diff:timeline', { card: CARD })
  for (const seqNo of unstable) {
    const hits = after.gaps.filter(gap => Number(gap.seq) === seqNo && gap.reason === 'unstable')
    assert.equal(hits.length, 1, '重启后该序号的缺口也不许重复（' + seqNo + '）：' + JSON.stringify(after.gaps))
  }
  second.ctx.disposeAll()
}))

// ------------------------------- 7（D4：首次基线的起点文案）

const overviewOf = cards => ({
  schemaVersion: 2, readOnly: false, format: null, migration: null, lastError: '', health: null,
  settings: { recording: true, persisted: true, error: '', source: 'index', confirmed: true },
  cards,
})

async function loadClient(tag) {
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?review=' + tag) } finally { delete globalThis.window }
  return loaded[0]
}

await check('面板写明「历史从首次成功采集基线时开始」', async () => {
  const fake = createReact()
  const entry = await loadClient('baseline-copy')
  const client = entry.factory(() => fake.React).__test
  globalThis.localStorage = { getItem: () => CARD, setItem() {}, removeItem() {} }
  const card = {
    card: CARD, name: '卡A', hasImage: false, entries: 2, lastSeq: 2, damaged: false, needsAnchor: false,
    baseline: { revision: 0, origin: 'first-capture', at: '2026-11-16T09:00:00.000Z', seq: 0 },
    recent: [],
  }
  const ui = {
    apiVersion: 8,
    async callHost(name) {
      if (name === 'card-diff:overview') return overviewOf([card])
      if (name === 'card-diff:timeline') {
        return {
          card: CARD, baseline: card.baseline, baselineSeq: 0, baselineReadable: true,
          entries: [], gaps: [], badLines: 0, cursor: null, total: 0, readableFrom: 0, retainedFrom: 0, replayable: true,
        }
      }
      throw new Error('未预期的处理器：' + name)
    },
    watchReply() { return () => {} },
    registerPanel() { return () => {} },
    openOverlay() { return { close() {} } },
  }
  const tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 's1' }), 'panel-baseline')
  await wait(60)
  const text = textOfTree(tree)
  assert.match(text, /历史从首次成功采集基线时开始/, '规格第 39 条要的面板文案：' + text.slice(0, 500))
  fake.unmount()
  delete globalThis.localStorage
})

// ------------------------------- 8（第十一票真实验收发现：成组恢复的「恢复自」标签不许拼出不存在的字段）

await check('成组恢复的记录在面板上写「整组恢复 N 条」，不出现 #undefined', async () => {
  const fake = createReact()
  const entry = await loadClient('group-label')
  const client = entry.factory(() => fake.React).__test
  globalThis.localStorage = { getItem: () => CARD, setItem() {}, removeItem() {} }
  const groupEntry = {
    seq: 2, at: '2026-11-16T10:00:00.000Z', notifications: 0, unstable: false, origin: 'restore',
    changesTotal: 1, groups: [{ id: 'greetings', label: '开场白', count: 1, open: false }],
    changes: [{
      path: '/alternate_greetings', kind: 'changed', group: 'greetings',
      from: { present: true, value: [] }, to: { present: true, value: ['a'] }, structural: true,
      items: [{ op: 'added', kind: 'value', identity: { kind: 'value', value: 'a' }, indexTo: 0, preview: 'a' }],
      itemsTotal: 1, itemsOmitted: 0,
    }],
    restore: { action: 'group', revision: 2, count: 1, items: [{ seq: 1, path: '/alternate_greetings', action: 'set' }], observed: 'exact' },
    source: { kind: 'unknown', inference: false },
  }
  const card = {
    card: CARD, name: '卡A', hasImage: false, entries: 2, lastSeq: 2, damaged: false, needsAnchor: false,
    baseline: { revision: 0, origin: 'first-capture', at: '2026-11-16T09:00:00.000Z', seq: 0 },
    recent: [],
  }
  const ui = {
    apiVersion: 8,
    async callHost(name, args) {
      if (name === 'card-diff:overview') return overviewOf([card])
      if (name === 'card-diff:timeline') {
        return {
          card: CARD, baseline: card.baseline, baselineSeq: 0, baselineReadable: true,
          entries: [groupEntry], gaps: [], badLines: 0, cursor: null, total: 1, readableFrom: 0, retainedFrom: 0, replayable: true,
        }
      }
      if (name === 'card-diff:changes') return { card: CARD, seq: args.seq, path: '', changes: groupEntry.changes, total: 1, next: null, offset: 0 }
      throw new Error('未预期的处理器：' + name)
    },
    watchReply() { return () => {} },
    registerPanel() { return () => {} },
    openOverlay() { return { close() {} } },
  }
  const tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 's1' }), 'panel-group-label')
  await wait(60)
  const text = textOfTree(tree)
  assert.doesNotMatch(text, /undefined/, '不许把不存在的字段拼进文案：' + text.slice(0, 600))
  assert.match(text, /整组恢复 1 条/, '成组恢复要按条数说：' + text.slice(0, 600))
  fake.unmount()
  delete globalThis.localStorage
})

console.log(results.join('\n'))
console.log(failures ? '\n' + failures + ' 项失败' : '\n全部通过（' + results.length + ' 项）')
process.exit(failures ? 1 : 0)

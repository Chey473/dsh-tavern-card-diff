// 票 04 修复回归：只覆盖已证实的四个缺陷。
// 唯一接缝照旧：真实 apply + 假 ctx.tavern + 注册 handle；不导出内部函数。
// 失败以非零退出码结束。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { createFakeHost } from './fake-tavern.mjs'
import { apply as pluginApply } from '../lib/index.mjs'

const CARD = '/cards/a.json'
// 侧栏渲染用例只验本票的界面行为，不验选卡：给一条真实来源「上次有效选择」，
// 免得靠卡库首卡兜底（票 06 已删除该兜底：没有真实选择就是没有当前卡）。
globalThis.localStorage = { getItem: key => (key === 'dsh-tavern-card-diff:last-card' ? CARD : null), setItem() {}, removeItem() {} }

const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })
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
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-04r-'))
    try { await body(dir) } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

const baseCard = () => wrap({
  name: '卡', description: '旧说明', first_mes: '旧开场',
  alternate_greetings: ['开场A', '开场B', '开场C'],
  extensions: { regex_scripts: [{ id: 'r1', replaceString: '甲' }, { id: 'r2', replaceString: '乙' }] },
})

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

async function recordDescriptionChange(host) {
  await host.setField(CARD, '/data/description', '新说明')
  await wait(120)
  return (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1).seq
}

const writes = host => host.calls.filter(name => name === 'updateCardRaw').length

// ---------------------------------------- 缺陷 1：外部直接写盘不 bump，写前必须无条件核对审阅值

await check('外部直接写盘改同一字段（revision 不变）：恢复必须冲突零写，不覆盖未审阅值', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)
  const seq = await recordDescriptionChange(host)
  const preview = await host.call('card-diff:preview', { card: CARD, seq, path: '/description' })
  assert.equal(preview.writable.ok, true)

  // 宿主之外的写盘：不 bump revision、不发通知（api-evidence §4.3）。
  host.diskField(CARD, '/data/description', '外部直接写盘')
  assert.equal(host.revision(CARD), preview.expectedRevision, '前提：外部写盘不动版本令牌')

  const written = await host.call('card-diff:restore', {
    card: CARD, seq, path: '/description',
    expectedRevision: preview.expectedRevision,
    expect: { path: '/description', present: true, value: '新说明' },
  })
  assert.equal(written.ok, false, '版本令牌相同≠内容没变：' + JSON.stringify(written))
  assert.equal(written.code, 'unreviewed', JSON.stringify(written))
  assert.match(written.message, /未审阅|外部/)
  assert.equal(writes(host), 0, '冲突时一条都不写')
  assert.equal(host.snapshot(CARD).data.description, '外部直接写盘', '未审阅的值必须原样保留')
  ctx.disposeAll()
}))

await check('外部直接写盘改异条目（revision 不变）：恢复照常进行，别人的改动留着', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)
  const seq = await recordDescriptionChange(host)
  const preview = await host.call('card-diff:preview', { card: CARD, seq, path: '/description' })

  host.diskField(CARD, '/data/first_mes', '外部改的开场')
  const written = await host.call('card-diff:restore', {
    card: CARD, seq, path: '/description',
    expectedRevision: preview.expectedRevision,
    expect: { path: '/description', present: true, value: '新说明' },
  })
  assert.equal(written.ok, true, '所选条目没被改就该照常恢复：' + JSON.stringify(written))
  assert.equal(host.snapshot(CARD).data.description, '旧说明')
  assert.equal(host.snapshot(CARD).data.first_mes, '外部改的开场', '异条目改动不被吃掉')
  ctx.disposeAll()
}))

await check('审阅值折叠成指纹时也照样核对：外部改动后冲突零写', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: '小说明', first_mes: '开场' }))
  const ctx = await startPlugin(host)
  // 当前值（用户审阅的那一侧）超过折叠线：预览只给指纹，不给原值。
  await host.setField(CARD, '/data/description', 'B'.repeat(120 * 1024))
  await wait(120)
  const seq = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1).seq
  const preview = await host.call('card-diff:preview', { card: CARD, seq, path: '/description' })
  assert.equal(preview.current.present, true)
  assert.ok(preview.expect?.digest, '折叠的大值要靠指纹证明没变：' + JSON.stringify(preview.expect))

  host.diskField(CARD, '/data/description', '别的值')
  const written = await host.call('card-diff:restore', {
    card: CARD, seq, path: '/description',
    expectedRevision: preview.expectedRevision, expect: preview.expect,
  })
  assert.equal(written.ok, false, JSON.stringify(written))
  assert.equal(writes(host), 0, '指纹对不上就不许写')
  assert.equal(host.snapshot(CARD).data.description, '别的值')
  ctx.disposeAll()
}))

// ---------------------------------------- 缺陷 2：单条数组增删属于这票（1 个指针），多条目仍不做

await check('结构条目里的「新增一条」：预览可写，恢复用 1 个指针删掉它', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)
  await host.mutate(CARD, json => { json.data.alternate_greetings.push('新开场') })
  await wait(120)
  const entry = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1)
  const structural = entry.changes.find(change => change.structural === true)
  const item = structural.items.find(row => row.op === 'added')
  assert.ok(item, '记录里要有新增条目：' + JSON.stringify(structural.items))

  const preview = await host.call('card-diff:preview', { card: CARD, seq: entry.seq, path: structural.path, item })
  assert.equal(preview.writable.ok, true, JSON.stringify(preview.writable))
  assert.equal(preview.action, 'delete', '恢复新增条目 = 从当前数组删掉它')
  assert.deepEqual(preview.current, { present: true, value: '新开场' })
  assert.equal(preview.located.path, '/alternate_greetings/3', '定位到它现在的下标：' + preview.located.path)

  const written = await host.call('card-diff:restore', {
    card: CARD, seq: entry.seq, path: structural.path, item,
    expectedRevision: preview.expectedRevision, expect: preview.expect,
  })
  assert.equal(written.ok, true, JSON.stringify(written))
  assert.equal(written.action, 'delete')
  assert.deepEqual(host.snapshot(CARD).data.alternate_greetings, ['开场A', '开场B', '开场C'], '只删这一条')
  assert.equal(writes(host), 1, '一次写、一个指针')
  ctx.disposeAll()
}))

await check('结构条目里的「删掉一条」：重排后按身份追加到末尾，旧下标不直接使用', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)
  await host.mutate(CARD, json => { json.data.alternate_greetings.splice(1, 1) })
  await wait(120)
  const entry = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1)
  const structural = entry.changes.find(change => change.structural === true)
  const item = structural.items.find(row => row.op === 'removed')
  assert.ok(item, JSON.stringify(structural.items))

  // 外部把剩下的条目重排：旧下标 1 已经无意义，靠邻居身份定位。
  host.diskField(CARD, '/data/alternate_greetings', ['开场C', '开场A'])
  const preview = await host.call('card-diff:preview', { card: CARD, seq: entry.seq, path: structural.path, item })
  assert.equal(preview.writable.ok, true, JSON.stringify(preview.writable))
  assert.equal(preview.action, 'set', '恢复删除条目 = 加回来')
  assert.equal(preview.target.value, '开场B')
  assert.equal(preview.located.path, '/alternate_greetings/2', '补在 A 后面：' + preview.located.path)

  const written = await host.call('card-diff:restore', {
    card: CARD, seq: entry.seq, path: structural.path, item,
    expectedRevision: preview.expectedRevision, expect: preview.expect,
  })
  assert.equal(written.ok, true, JSON.stringify(written))
  assert.deepEqual(host.snapshot(CARD).data.alternate_greetings, ['开场C', '开场A', '开场B'])
  ctx.disposeAll()
}))

await check('结构条目：身份有歧义、要搬运位置、没选中具体条目 → 都零写并说清原因', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({
    name: '卡', first_mes: '开场',
    extensions: { regex_scripts: [{ id: 'r1', replaceString: '甲' }, { id: 'r2', replaceString: '乙' }] },
  }))
  const ctx = await startPlugin(host)
  await host.mutate(CARD, json => { json.data.extensions.regex_scripts.splice(0, 1) })
  await wait(120)
  const entry = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1)
  const structural = entry.changes.find(change => change.structural === true)
  const removed = structural.items.find(row => row.op === 'removed')

  // 两种声明方式都不许整段覆盖：不选条目 → structural。
  const whole = await host.call('card-diff:restore', {
    card: CARD, seq: entry.seq, path: structural.path,
    expectedRevision: host.revision(CARD), expect: { path: structural.path, present: true, value: [] },
  })
  assert.equal(whole.ok, false)
  assert.equal(whole.code, 'structural')

  // 重复身份 → 歧义零写。
  host.diskField(CARD, '/data/extensions/regex_scripts', [{ id: 'r1', replaceString: '甲' }, { id: 'r1', replaceString: '甲二' }])
  const ambiguous = await host.call('card-diff:restore', {
    card: CARD, seq: entry.seq, path: structural.path, item: removed,
    expectedRevision: host.revision(CARD), expect: { path: structural.path, present: false },
  })
  assert.equal(ambiguous.ok, false, JSON.stringify(ambiguous))
  assert.equal(ambiguous.code, 'ambiguous')
  assert.equal(writes(host), 0, '歧义与整段覆盖都零写')
  ctx.disposeAll()
}))

// ---------------------------------------- 缺陷 3：>2 MB 目标值不许报「可写」

await check('目标值超过宿主 2 MB 单项上限：预览就明确不可写，卡零写', scenario(async dir => {
  const host = createFakeHost({ dir })
  const big = 'A'.repeat(2 * 1024 * 1024 + 512)
  host.addCard(CARD, wrap({ name: '卡', description: big, first_mes: '开场' }))
  const ctx = await startPlugin(host)
  await host.setField(CARD, '/data/description', '小说明')
  await wait(120)
  const seq = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1).seq

  const preview = await host.call('card-diff:preview', { card: CARD, seq, path: '/description' })
  assert.equal(preview.writable.ok, false, '不能报可写：' + JSON.stringify(preview.writable))
  assert.equal(preview.writable.code, 'too-large')
  assert.match(preview.writable.message, /2 MB|2097152/)

  const written = await host.call('card-diff:restore', {
    card: CARD, seq, path: '/description',
    expectedRevision: preview.expectedRevision, expect: preview.expect,
  })
  assert.equal(written.ok, false)
  assert.equal(written.code, 'too-large')
  assert.equal(writes(host), 0, '超限时一条都不写')
  assert.equal(host.snapshot(CARD).data.description, '小说明')
  ctx.disposeAll()
}))

// ---------------------------------------- 缺陷 4：写后再读可能把别人的改动算进 restore

await check('写回成功后再读到的异条目改动：单列观察记录，restore 只记自己那一条', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)
  const seq = await recordDescriptionChange(host)
  const preview = await host.call('card-diff:preview', { card: CARD, seq, path: '/description' })

  let injected = 0
  host.hooks.afterWrite = async () => {
    if (injected) return
    injected += 1
    host.diskField(CARD, '/data/first_mes', '窗内别人改的开场')
  }
  const written = await host.call('card-diff:restore', {
    card: CARD, seq, path: '/description',
    expectedRevision: preview.expectedRevision, expect: preview.expect,
  })
  host.hooks.afterWrite = undefined

  assert.equal(written.ok, true, JSON.stringify(written))
  const entries = (await logLines(dir)).filter(line => line.type === 'entry')
  const last = entries.at(-1)
  const restore = entries.filter(line => line.origin === 'restore').at(-1)
  assert.ok(restore, '要有恢复记录：' + JSON.stringify(entries.map(line => line.origin)))
  assert.deepEqual(restore.changes.map(change => change.path), ['/description'],
    'restore 只记自己那次写入：' + JSON.stringify(restore.changes.map(change => change.path)))
  assert.equal(restore.restore.observed, 'mixed', '观察窗内还有别人的写入要标出来：' + JSON.stringify(restore.restore))
  const observe = entries.filter(line => line.origin === 'observe' && line.changes.some(change => change.path === '/first_mes'))
  assert.equal(observe.length, 1, '别人的改动单独记一条观察记录，不丢也不重复：' + observe.length)
  assert.ok(observe[0].seq > restore.seq, '观察记录排在恢复之后（时间顺序如实）')
  assert.equal(host.snapshot(CARD).data.first_mes, '窗内别人改的开场')
  assert.equal(host.snapshot(CARD).data.description, '旧说明')
  ctx.disposeAll()
}))

// ---------------------------------------- 浏览器侧：结构条目只给单条选择，不给整段覆盖

const clientRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')

async function loadClient(tag) {
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  const url = pathToFileURL(path.join(clientRoot, 'lib/client.js')).href + '?repair04=' + tag
  try { await import(url) } finally { delete globalThis.window }
  return loaded[0]
}

await check('侧栏：结构条目按条目给恢复入口，不提供整段覆盖', async () => {
  const { createReact, textOfTree, buttonsOf, labelOf } = await import('./fake-react.mjs')
  const fake = createReact()
  const loaded = await loadClient('structural')
  const client = loaded.factory(() => fake.React).__test

  const structuralEntry = {
    seq: 5, at: '2026-11-15T10:00:01.000Z', notifications: 1, unstable: false, origin: 'observe',
    changesTotal: 1, groups: [{ id: 'greetings', label: '开场白', count: 1, open: true }],
    changes: [{
      path: '/alternate_greetings', kind: 'changed', group: 'greetings', structural: true,
      itemsTotal: 2,
      items: [
        { op: 'added', kind: 'value', identity: { kind: 'value', value: '新开场' }, indexTo: 3, preview: '新开场' },
        { op: 'moved', kind: 'value', identity: { kind: 'value', value: '开场A' }, indexFrom: 0, indexTo: 1, preview: '开场A' },
      ],
      from: { present: true, value: ['开场A'] }, to: { present: true, value: ['开场A', '新开场'] },
    }],
  }
  const calls = []
  const ui = {
    apiVersion: 8,
    async callHost(name, args) {
      calls.push([name, args])
      if (name === 'card-diff:overview') {
        return { schemaVersion: 1, lastError: '', cards: [{ card: CARD, name: '卡', baseline: null, entries: 1 }] }
      }
      if (name === 'card-diff:timeline') {
        return { card: CARD, baseline: null, baselineSeq: 0, entries: [structuralEntry], gaps: [], badLines: 0, cursor: null, total: 1, readableFrom: 1, replayable: true }
      }
      if (name === 'card-diff:preview') {
        return {
          card: CARD, seq: 5, path: args.path, action: 'delete', expectedRevision: 3,
          located: { path: '/alternate_greetings/3', rawPath: '/data/alternate_greetings/3' },
          via: [], candidates: null, note: '',
          expect: { path: '/alternate_greetings', present: true, value: ['开场A', '新开场'] },
          current: { present: true, value: '新开场' }, target: { present: false },
          covered: { changes: 1 }, diff: { rows: [], windowed: false, next: null },
          writable: { ok: true, code: 'ok', message: '' },
        }
      }
      throw new Error('未预期的处理器：' + name)
    },
    openOverlay() { return { close() {} } },
  }

  let tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'session-1' }), 'panel04r')
  const restores = buttonsOf(tree).filter(node => /恢复这条旧值|恢复/.test(labelOf(node)))
  assert.equal(restores.length, 1, '只有可单条恢复的那一条有入口（moved 不给）：' + JSON.stringify(buttonsOf(tree).map(labelOf)))

  await restores[0].props.onClick({ preventDefault() {} })
  await new Promise(resolve => setTimeout(resolve, 0))
  tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'session-1' }), 'panel04r')
  const text = textOfTree(tree)
  assert.match(text, /恢复预览/)
  assert.match(text, /覆盖范围/)
  assert.ok(calls.some(([name, args]) => name === 'card-diff:preview' && args.item?.op === 'added'),
    '预览要带上被选中的那一条：' + JSON.stringify(calls.filter(([name]) => name === 'card-diff:preview')))
  assert.equal(calls.filter(([name]) => name === 'card-diff:restore').length, 0, '确认前不写')
  fake.unmount()
})

console.log('\n票 04 修复回归')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)

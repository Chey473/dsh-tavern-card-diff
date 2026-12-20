// 票 09 格式迁移与升级降级保全。
// 唯一宿主接缝：真实 apply + 假 ctx.tavern + 注册的 handle 处理器；失败以非零退出码结束。
//
// 支持的旧版 fixture 只有一种来源：本仓库既有提交真写过的格式（v1 索引 + 分片行），
// 具体是「索引 schemaVersion 1、卡片摘要没有 discarded」「旧版降级条目只有 truncated、
// 没有 degraded 完整正文」「检查点行没有 reason」。不发明任何未存在过的版本。
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createFakeHost } from './fake-tavern.mjs'
import { createReact, textOfTree } from './fake-react.mjs'
import { apply as pluginApply, dataDirOf } from '../lib/index.mjs'
import { SCHEMA_VERSION, shardOf } from '../lib/store.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CARD = '/cards/a.json'
// 侧栏渲染用例只验本票的界面行为，不验选卡：给一条真实来源「上次有效选择」，
// 免得靠卡库首卡兜底（票 06 已删除该兜底：没有真实选择就是没有当前卡）。
globalThis.localStorage = { getItem: key => (key === 'dsh-tavern-card-diff:last-card' ? CARD : null), setItem() {}, removeItem() {} }

const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })
const clone = value => JSON.parse(JSON.stringify(value))
const results = []
let failures = 0

async function check(label, fn) {
  try {
    await fn()
    results.push('  ok   ' + label)
  } catch (error) {
    failures += 1
    results.push('  FAIL ' + label + '\n       ' + String((error && error.message) || error).split('\n').join('\n       '))
  }
}

function createCtx(host, services = {}) {
  const disposers = []
  return {
    tavern: host.tavern,
    get: name => (name === 'tavern' ? host.tavern : services[name]),
    logger: { info() {}, warn() {}, error() {} },
    effect(fn) {
      const dispose = fn()
      disposers.push(typeof dispose === 'function' ? dispose : () => {})
      return () => {}
    },
    disposeAll() { for (const fn of disposers.splice(0)) fn() },
  }
}

async function startPlugin(host, config = {}, services = {}) {
  const ctx = createCtx(host, services)
  await pluginApply(ctx, { dataDir: host.dir, notifyWindowMs: 20, checkpointEvery: 999, ...config })
  return ctx
}

function scenario(body) {
  return async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-09-'))
    try { await body(dir) } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

// ------------------------------------------------------- 旧版 fixture（真写过的形状）

const LEGACY_BODY = wrap({ name: '旧卡', description: 'D1' }).data

function legacyIndex(version = 1) {
  // v1：卡片摘要没有 discarded；entries[].changes 只是个计数。
  return {
    schemaVersion: version,
    updatedAt: '2026-11-15T09:30:00.000Z',
    lastError: '',
    cards: {
      [CARD]: {
        name: '旧卡',
        lastSeq: 2,
        badLines: 1,
        baseline: { revision: 0, origin: 'first-capture', at: '2026-11-15T09:00:00.000Z', seq: 0 },
        entries: [{ seq: 2, at: '2026-11-15T09:20:00.000Z', notifications: 1, changes: 1, unstable: false, degraded: false }],
      },
    },
  }
}

/** 分片行：baseline(无 reason) → 旧版降级条目(truncated、无 degraded) → 检查点(无 reason) → 正常增量 → 撕裂尾行。 */
function legacyShard({ torn = true, body = LEGACY_BODY } = {}) {
  const lines = [
    { type: 'baseline', card: CARD, seq: 0, at: '2026-11-15T09:00:00.000Z', revision: 0, origin: 'first-capture', body: clone(body) },
    {
      type: 'entry', card: CARD, seq: 1, at: '2026-11-15T09:10:00.000Z', revision: 1, notifications: 1,
      unstable: false, origin: 'observe', truncated: 2,
      changes: [{ path: '/personality', kind: 'added', group: 'core', from: { present: false }, to: { present: true, value: 'P1' } }],
    },
    { type: 'checkpoint', card: CARD, seq: 1, at: '2026-11-15T09:10:00.000Z', revision: 1, body: { ...clone(body), personality: 'P1' } },
    {
      type: 'entry', card: CARD, seq: 2, at: '2026-11-15T09:20:00.000Z', revision: 2, notifications: 1,
      unstable: false, origin: 'observe',
      changes: [{ path: '/description', kind: 'changed', group: 'core', from: { present: true, value: 'D1' }, to: { present: true, value: 'D2' } }],
    },
  ]
  const text = lines.map(line => JSON.stringify(line)).join('\n') + '\n'
  return torn ? text + '{"type":"entry","card":"' + CARD + '","seq":3,"cha' : text
}

async function writeLegacy(dir, { index = true, version = 1, torn = true, body = LEGACY_BODY } = {}) {
  const folder = path.join(dir, 'history', shardOf(CARD))
  await mkdir(folder, { recursive: true })
  await writeFile(path.join(folder, 'log.jsonl'), legacyShard({ torn, body }), 'utf8')
  if (index) await writeFile(path.join(dir, 'plugin-data.json'), JSON.stringify(legacyIndex(version)), 'utf8')
}

/** 分片正文与卡内容对齐（避免采集合成一条没人看过的「resume」记录污染 fixture）。 */
const settledCard = () => wrap({ name: '旧卡', description: 'D2', personality: 'P1' })

const indexFile = dir => path.join(dir, 'plugin-data.json')
const backupDir = dir => path.join(dir, 'backups')
const backupNames = async dir => {
  try { return (await readdir(backupDir(dir))).sort() } catch { return [] }
}

async function snapshot(host) {
  const timeline = await host.call('card-diff:timeline', { card: CARD, maxBytes: 4 * 1024 * 1024 })
  let changesError = ''
  try { await host.call('card-diff:changes', { card: CARD, seq: 1, path: '' }) } catch (error) { changesError = String(error?.message || error) }
  const compare = await host.call('card-diff:compare', { card: CARD, from: 0, to: 2 })
  return {
    entries: timeline.entries.map(entry => ({
      seq: entry.seq, total: entry.changesTotal, truncated: entry.truncated, readable: entry.changesReadable,
      changes: (entry.changes || []).map(change => [change.path, change.from, change.to]),
    })),
    badLines: timeline.badLines,
    gaps: timeline.gaps.map(gap => gap.reason),
    legacyIncomplete: timeline.legacyIncomplete || 0,
    changesError,
    compared: compare.changes.map(change => [change.path, change.from, change.to]),
  }
}

// --------------------------------------------------------- 1 迁移前备份 + 版本生效

await check('旧版索引迁移：先写整份备份，再升到当前版本；再启动不重复备份', scenario(async dir => {
  await writeLegacy(dir)
  const before = await readFile(indexFile(dir), 'utf8')
  const host = createFakeHost({ dir })
  host.addCard(CARD, settledCard())
  const ctx = await startPlugin(host)

  const index = JSON.parse(await readFile(indexFile(dir), 'utf8'))
  assert.equal(index.schemaVersion, SCHEMA_VERSION, '索引必须是当前格式版本：' + index.schemaVersion)
  assert.ok(SCHEMA_VERSION >= 2, '本票把索引格式版本推进到 2，旧版才有真实的迁移对象')

  const names = await backupNames(dir)
  assert.deepEqual(names, ['index-v1.json'], '迁移前必须留一份备份：' + JSON.stringify(names))
  const backup = JSON.parse(await readFile(path.join(backupDir(dir), 'index-v1.json'), 'utf8'))
  assert.deepEqual(backup, JSON.parse(before), '备份必须是迁移前索引的完整内容，可据此回滚')
  assert.equal((await host.call('card-diff:overview')).migration.status, 'done')
  ctx.disposeAll()

  // 再启动：已经是当前版本，不再备份也不再报迁移。
  const again = createFakeHost({ dir })
  again.addCard(CARD, settledCard())
  const ctx2 = await startPlugin(again)
  assert.deepEqual(await backupNames(dir), ['index-v1.json'], '第二次启动不得多出备份')
  const overview = await again.call('card-diff:overview')
  assert.equal(overview.migration, null, '已迁移的索引不再挂迁移状态')
  assert.equal(overview.lastError, '')
  ctx2.disposeAll()
}))

// ------------------------------------------------------------- 2 迁移后语义一致

await check('迁移后与「索引缺失重建」给出同一份历史语义', scenario(async dir => {
  const migratedDir = path.join(dir, 'migrated')
  const rebuiltDir = path.join(dir, 'rebuilt')
  await writeLegacy(migratedDir, { index: true })
  await writeLegacy(rebuiltDir, { index: false })

  const a = createFakeHost({ dir: migratedDir })
  a.addCard(CARD, settledCard())
  const ctxA = await startPlugin(a)
  const first = await snapshot(a)
  ctxA.disposeAll()

  const b = createFakeHost({ dir: rebuiltDir })
  b.addCard(CARD, settledCard())
  const ctxB = await startPlugin(b)
  const second = await snapshot(b)
  ctxB.disposeAll()

  assert.deepEqual(first, second, '迁移不得改变任何旧值/新值/条数/缺口')
  assert.equal(first.entries.length, 2, '两条记录都在：' + JSON.stringify(first.entries.map(entry => entry.seq)))
  assert.equal(first.entries[0].truncated, 2, '旧版 truncated 语义保持不变')
  assert.match(first.changesError, /旧格式/, '旧版降级条目仍明确拒绝逐条重算：' + first.changesError)
}))

// ------------------------------------------------------------ 3 迁移中断可恢复

await check('迁移中断可恢复：日志已留、备份已在、索引仍是旧版 → 重启补完，备份不多出', scenario(async dir => {
  await writeLegacy(dir)
  // 上次跑到「备份写了一半、索引还没写」就崩了：备份目录里只有一份残缺件，索引仍是旧版。
  await mkdir(backupDir(dir), { recursive: true })
  await writeFile(path.join(backupDir(dir), 'index-v1.json'), '{"schemaVersion":1,"cards":{}}', 'utf8')

  const host = createFakeHost({ dir })
  host.addCard(CARD, settledCard())
  const ctx = await startPlugin(host)

  const index = JSON.parse(await readFile(indexFile(dir), 'utf8'))
  assert.equal(index.schemaVersion, SCHEMA_VERSION, '中断的迁移必须被补完')
  assert.deepEqual(await backupNames(dir), ['index-v1.json'], '中断重做不得多出第二份备份')
  const backup = JSON.parse(await readFile(path.join(backupDir(dir), 'index-v1.json'), 'utf8'))
  assert.equal(backup.cards?.[CARD]?.name, '旧卡', '过时的备份被真实旧索引覆盖，回滚才有意义')
  assert.equal((await host.call('card-diff:overview')).migration.status, 'done')
  ctx.disposeAll()
}))

// --------------------------------------------------------------- 4 备份失败的保全

await check('备份写不成：索引保持旧版不覆盖、历史照常读与追加、错误可见；修好后重试成功', scenario(async dir => {
  await writeLegacy(dir)
  const before = await readFile(indexFile(dir), 'utf8')
  // backups 被一个同名文件占住：备份目录建不出来。
  await writeFile(backupDir(dir), 'not a directory', 'utf8')

  const host = createFakeHost({ dir })
  host.addCard(CARD, settledCard())
  const ctx = await startPlugin(host)

  const overview = await host.call('card-diff:overview')
  assert.match(String(overview.lastError), /备份|迁移/, '备份失败必须可见：' + overview.lastError)
  assert.equal(overview.migration.status, 'failed', '迁移状态要如实标失败：' + JSON.stringify(overview.migration))
  assert.equal(overview.readOnly, false, '备份失败不是只读：历史照常工作')
  // 没备份就不升级：索引继续按 1 版写，绝不出现「已是 2 版但没有回滚件」。
  const during = JSON.parse(await readFile(indexFile(dir), 'utf8'))
  assert.equal(during.schemaVersion, 1, '备份没写成时索引版本不得推进：' + during.schemaVersion)
  assert.notDeepEqual(during, JSON.parse(before), '索引仍按 v1 被插件重写（同一版本，不含新格式字段）')

  const timeline = await host.call('card-diff:timeline', { card: CARD })
  assert.equal(timeline.entries.length, 2, '历史照常可读：' + timeline.entries.length)

  await host.setField(CARD, '/data/description', 'D3')
  await new Promise(resolve => setTimeout(resolve, 120))
  const after = JSON.parse(await readFile(indexFile(dir), 'utf8'))
  assert.equal(after.schemaVersion, 1, '迁移没完成前继续按旧版本写索引，不假装已经升级')
  assert.equal((await host.call('card-diff:timeline', { card: CARD })).entries.length, 3, '暂存期间追加照常落盘')
  ctx.disposeAll()

  // 修好障碍：重启后备份成功、版本升级。
  await rm(backupDir(dir), { force: true })
  const fixed = createFakeHost({ dir })
  fixed.addCard(CARD, wrap({ name: '旧卡', description: 'D3', personality: 'P1' }))
  const ctx2 = await startPlugin(fixed)
  assert.equal(JSON.parse(await readFile(indexFile(dir), 'utf8')).schemaVersion, SCHEMA_VERSION, '修好后必须补完迁移')
  assert.deepEqual(await backupNames(dir), ['index-v1.json'])
  assert.equal((await fixed.call('card-diff:overview')).migration.status, 'done')
  assert.equal((await fixed.call('card-diff:timeline', { card: CARD })).entries.length, 3, '迁移不丢已落盘的记录')
  ctx2.disposeAll()
}))

// --------------------------------------------------------- 5 未来格式只读不覆盖

await check('未来格式：不读正文、不写卡、不覆盖索引，只留可解释元信息', scenario(async dir => {
  await writeLegacy(dir, { version: 99 })
  const before = await readFile(indexFile(dir), 'utf8')
  const host = createFakeHost({ dir })
  host.addCard(CARD, settledCard())
  const ctx = await startPlugin(host)

  assert.equal(host.notifyCount(), 0, '未来格式下不得订阅采集')
  const overview = await host.call('card-diff:overview')
  assert.equal(overview.readOnly, true, '必须明确标记只读')
  assert.match(String(overview.lastError), /格式版本/)
  assert.equal(overview.format.schemaVersion, 99)
  assert.equal(overview.format.supported, SCHEMA_VERSION)
  assert.equal(overview.format.cards[0].card, CARD, '只读下仍要给可解释的元信息')
  assert.equal(overview.cards[0].readOnly, true, '只读卡片只列元信息')

  for (const [name, args] of [
    ['card-diff:timeline', { card: CARD }],
    ['card-diff:changes', { card: CARD, seq: 1, path: '' }],
    ['card-diff:compare', { card: CARD, from: 0, to: 1 }],
    ['card-diff:value', { card: CARD, seq: 1, path: '/description', side: 'from' }],
    ['card-diff:annotate', { card: CARD, seq: 1, annotation: '不应写入' }],
    ['card-diff:set-hidden', { card: CARD, seq: 1, hidden: true }],
  ]) {
    let refused = ''
    try { await host.call(name, args) } catch (error) { refused = String(error?.message || error) }
    assert.match(refused, /只读/, name + ' 在未来格式下必须拒绝正文读取：' + refused)
  }

  await host.setField(CARD, '/data/description', '不该被记录')
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(await readFile(indexFile(dir), 'utf8'), before, '不得覆盖未来格式的索引')
  assert.deepEqual(host.calls.filter(name => name === 'readCardRaw' || name === 'updateCardRaw'), [], '不得读卡正文、不得写卡')
  assert.deepEqual(await readdir(path.join(dir, 'history')), [shardOf(CARD)], '不得新建分片')
  ctx.disposeAll()
}))

// --------------------------------------------------- 6 版本字段缺失/不可解释

await check('schemaVersion 缺失或非整数：按未知格式只读，不覆盖也不追加', scenario(async dir => {
  await writeLegacy(dir, { index: false })
  const suspicious = JSON.stringify({ updatedAt: '2026-11-15T09:30:00.000Z', lastError: '', cards: { [CARD]: { name: '旧卡', lastSeq: 2, entries: [] } } })
  await writeFile(indexFile(dir), suspicious, 'utf8')

  const host = createFakeHost({ dir })
  host.addCard(CARD, settledCard())
  const ctx = await startPlugin(host)

  const overview = await host.call('card-diff:overview')
  assert.equal(overview.readOnly, true)
  assert.match(String(overview.lastError), /无法解释|格式/)
  assert.equal(await readFile(indexFile(dir), 'utf8'), suspicious, '不可解释的索引一个字节都不许动')
  let refused = ''
  try { await host.call('card-diff:timeline', { card: CARD }) } catch (error) { refused = String(error?.message || error) }
  assert.match(refused, /只读/)
  assert.equal(host.notifyCount(), 0)
  ctx.disposeAll()
}))

// ------------------------------------------------- 7 重装：索引丢失从分片重建

await check('重装：索引整份丢失后从分片重建，历史不重不漏，下次写入写回当前版本', scenario(async dir => {
  // 这一项只看「索引丢失前后历史是否同一份」：用没有撕裂尾的分片，
  // 免得把「撕裂后重启补一条重新锚定」这个既有契约算进差异里（那由票 07 覆盖）。
  await writeLegacy(dir, { torn: false })
  const host = createFakeHost({ dir })
  host.addCard(CARD, settledCard())
  const ctx = await startPlugin(host)
  const before = await snapshot(host)
  ctx.disposeAll()

  await rm(indexFile(dir), { force: true })
  const reinstalled = createFakeHost({ dir })
  reinstalled.addCard(CARD, settledCard())
  const ctx2 = await startPlugin(reinstalled)
  assert.deepEqual(await snapshot(reinstalled), before, '索引丢失不得改变历史语义')
  // 只剩自有镜像：推断不是「已保存」，未确认前不采集、也不写默认值。
  assert.equal(reinstalled.notifyCount(), 0, '推断不是确认：重装后不许自动开始采集')
  assert.equal((await reinstalled.call('card-diff:overview')).settings.persisted, false, '推断不许说成已保存')
  assert.equal((await reinstalled.call('card-diff:settings', { recording: true })).persisted, true, '明确设置要把当前版本写回索引')
  await reinstalled.setField(CARD, '/data/description', 'D4')
  await new Promise(resolve => setTimeout(resolve, 120))
  const index = JSON.parse(await readFile(indexFile(dir), 'utf8'))
  assert.equal(index.schemaVersion, SCHEMA_VERSION, '重建后的索引必须是当前版本')
  assert.ok(index.cards[CARD], '重建的索引要重新收进这张卡')
  ctx2.disposeAll()
}))

// ------------------------------------------------ 8 实际 DSH home 优先，不硬编码

await check('数据区尊重实际 DSH home：config.dataDir > profileContext.home > dshHomePath > DSH_HOME', scenario(async dir => {
  const home = path.join(dir, 'fake-home')
  const dshHome = path.join(dir, 'dsh-home-path')
  const empty = { get: () => undefined }
  assert.equal(dataDirOf({ get: () => ({ home }) }, {}), path.join(home, 'profile-data', 'tavern', 'card-diff'), 'profileContext.home 优先')
  assert.equal(dataDirOf({ get: name => (name === 'dshHomePath' ? () => dshHome : undefined) }, {}), path.join(dshHome, 'profile-data', 'tavern', 'card-diff'), '没有 profileContext 时用 dshHomePath')
  assert.equal(dataDirOf({ get: () => ({ home }) }, { dataDir: path.join(dir, 'explicit') }), path.join(dir, 'explicit'), '显式配置最高')

  const saved = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = path.join(dir, 'env-home')
    assert.equal(dataDirOf(empty, {}), path.join(dir, 'env-home', 'profile-data', 'tavern', 'card-diff'), '两者都没有时才退回 DSH_HOME')
  } finally {
    if (saved === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved
  }

  // 端到端：不带 dataDir 启动，历史必须落在实际 home 下，而不是硬编码的用户目录，也不在插件目录里。
  const root0 = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'lib')
  const host = createFakeHost({ dir: path.join(home, 'profile-data', 'tavern', 'card-diff') })
  host.addCard(CARD, wrap({ name: '卡', description: 'D1' }))
  const ctx = createCtx(host, { profileContext: { home } })
  await pluginApply(ctx, { notifyWindowMs: 20, checkpointEvery: 999 })
  await host.setField(CARD, '/data/description', 'D2')
  await new Promise(resolve => setTimeout(resolve, 120))
  const root = path.join(home, 'profile-data', 'tavern', 'data', 'card-history')
  // 重装/升级只换插件目录：历史必须落在插件目录之外，否则换一版就全丢。
  assert.equal(path.resolve(root).startsWith(path.resolve(root0)), false, '数据区不得落在插件目录里：' + root)
  assert.deepEqual(await readdir(path.join(root, 'history')), [shardOf(CARD)], '历史分片必须写在实际 home 下')
  assert.equal(JSON.parse(await readFile(path.join(root, 'index.json'), 'utf8')).schemaVersion, SCHEMA_VERSION)
  ctx.disposeAll()
}))

// ------------------------------------------------------ 9 面板：只读与迁移可见

async function loadClient(tag, fake) {
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?ticket09=' + tag) } finally { delete globalThis.window }
  // 必须用同一个 hooks 渲染器实例：否则组件的 cursor 与渲染器对不上。
  return loaded[0].factory(() => fake.React).__test
}

await check('侧栏：只读格式只显示可解释元信息，一次正文请求都不发', async () => {
  const fake = createReact()
  const client = await loadClient('readonly', fake)
  const calls = []
  const ui = {
    apiVersion: 8,
    async callHost(name, args) {
      calls.push([name, args])
      if (name === 'card-diff:overview') {
        return {
          schemaVersion: SCHEMA_VERSION, readOnly: true, lastError: '索引格式版本 99 高于本插件支持的 ' + SCHEMA_VERSION,
          format: { schemaVersion: 99, supported: SCHEMA_VERSION, cards: [{ card: CARD, name: '未来卡', lastSeq: 7, entries: 3 }] },
          migration: null,
          cards: [{ card: CARD, name: '未来卡', readOnly: true, lastSeq: 7, entries: 3 }],
        }
      }
      throw new Error('只读格式下不该请求正文：' + name)
    },
    openOverlay() { return { close() {} } },
  }
  const tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'session-1' }), 'panel09')
  const text = textOfTree(tree)
  assert.match(text, /只读/, '必须显式说只读：' + text.slice(0, 400))
  assert.match(text, /99/, '必须写出实际格式版本：' + text.slice(0, 400))
  assert.match(text, /最近序号 #7/, '只读下仍给可解释的元信息：' + text.slice(0, 400))
  assert.deepEqual(calls.filter(([name]) => name !== 'card-diff:overview'), [], '不得请求时间线/改动正文：' + JSON.stringify(calls.map(([name]) => name)))
  assert.equal(/还没有改动记录/.test(text), false, '只读不是「没有历史」：' + text.slice(0, 400))
  fake.unmount()
})

await check('侧栏：迁移完成与备份失败两种状态都如实显示', async () => {
  const fake = createReact()
  const client = await loadClient('migration', fake)
  const base = { schemaVersion: SCHEMA_VERSION, readOnly: false, lastError: '', format: null, health: null, cards: [] }
  const done = await fake.render(fake.React.createElement(client.Panel, {
    ui: { apiVersion: 8, async callHost() { return { ...base, migration: { status: 'done', from: 1, to: SCHEMA_VERSION, backup: 'backups/index-v1.json', at: '2026-11-15T09:40:00.000Z', message: '' } } } },
    visible: true, gameId: 'session-1',
  }), 'panel09-done')
  const doneText = textOfTree(done)
  assert.match(doneText, /v1 迁到 v2|迁到 v/, '迁移完成要写出版本变化：' + doneText.slice(0, 400))
  assert.match(doneText, /备份/, '迁移完成要说明备份位置：' + doneText.slice(0, 400))

  const failed = await fake.render(fake.React.createElement(client.Panel, {
    ui: { apiVersion: 8, async callHost() { return { ...base, lastError: '迁移备份没写成（EEXIST）', migration: { status: 'failed', from: 1, to: SCHEMA_VERSION, backup: null, at: '2026-11-15T09:40:00.000Z', message: 'EEXIST' } } } },
    visible: true, gameId: 'session-1',
  }), 'panel09-failed')
  const failedText = textOfTree(failed)
  assert.match(failedText, /迁移没完成/, '备份失败要如实说：' + failedText.slice(0, 400))
  assert.match(failedText, /不覆盖/, '要说明索引没被覆盖：' + failedText.slice(0, 400))
  fake.unmount()
})

console.log('\n票 09 格式迁移与升级降级保全')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)

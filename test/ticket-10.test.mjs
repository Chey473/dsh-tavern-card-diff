// 票 10 记录控制、基线重设与复制。
// 唯一宿主接缝：真实 apply + 假 ctx.tavern + 注册的 handle 处理器；浏览器侧真 lib/client.js + 假 React。
// 失败以非零退出码结束；不为内部算法另加测试导出。
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createFakeHost } from './fake-tavern.mjs'
import { createReact, textOfTree, buttonsOf, labelOf } from './fake-react.mjs'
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
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-10-'))
    try { await body(dir) } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

const CARD = '/cards/a.json'
const OTHER = '/cards/b.json'
// 侧栏渲染用例只验本票的界面行为，不验选卡：给一条真实来源「上次有效选择」，
// 免得靠卡库首卡兜底（票 06 已删除该兜底：没有真实选择就是没有当前卡）。
globalThis.localStorage = { getItem: key => (key === 'dsh-tavern-card-diff:last-card' ? CARD : null), setItem() {}, removeItem() {} }

const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })

const baseCard = (overrides = {}) => wrap({
  name: '卡', description: '旧说明', first_mes: '旧开场', personality: '旧性格',
  alternate_greetings: ['开场A', '开场B', '开场C'],
  ...overrides,
})

async function logLines(dir, card = CARD) {
  let folders = []
  try { folders = (await readdir(path.join(dir, 'history'), { withFileTypes: true })).filter(item => item.isDirectory()) } catch { return [] }
  for (const folder of folders) {
    let text = ''
    try { text = await readFile(path.join(dir, 'history', folder.name, 'log.jsonl'), 'utf8') } catch { continue }
    const parsed = text.split('\n').filter(line => line.trim()).map(line => {
      try { return JSON.parse(line) } catch { return null }
    }).filter(Boolean)
    if (parsed.some(line => line.card === card)) return parsed
  }
  return []
}

// ------------------------------------------------ 关闭记录：停采集、不建基线、旧史可查

await check('关闭记录：停止采集、不为新卡建基线、不冲刷新观察，旧史可查且重启保持关闭', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  let ctx = await startPlugin(host)

  await host.setField(CARD, '/data/description', '改一')
  await wait(120)
  assert.equal((await host.call('card-diff:timeline', { card: CARD })).entries.length, 1, '关闭前先有一条历史')

  const off = await host.call('card-diff:settings', { recording: false })
  assert.equal(off.recording, false)
  assert.equal(off.persisted, true, '设置要写进索引：' + JSON.stringify(off))
  assert.equal(host.notifyCount(), 0, '关闭后必须取消卡变更订阅')

  // 关闭期间：一张新卡 + 对老卡的改动，都不许产生新历史或基线。
  host.addCard(OTHER, baseCard({ name: '另一张' }))
  await host.setField(CARD, '/data/description', '关闭期的改动')
  await host.setField(OTHER, '/data/description', '关闭期的新卡')
  await wait(150)

  const timeline = await host.call('card-diff:timeline', { card: CARD })
  assert.equal(timeline.entries.length, 1, '关闭期间不冲刷新观察：' + JSON.stringify(timeline.entries.map(entry => entry.seq)))
  assert.equal(timeline.entries[0].changes[0].to.value, '改一', '旧史照旧可查')

  const overview = await host.call('card-diff:overview')
  assert.equal(overview.settings.recording, false, '面板要看到开关状态')
  const fresh = overview.cards.find(item => item.card === OTHER)
  assert.ok(fresh, '卡库里的新卡也要列出来')
  assert.equal(fresh.baseline, null, '关闭期间不得为新卡创建基线')
  assert.equal(fresh.entries, 0)
  ctx.disposeAll()

  // 重启：开关状态从索引恢复，重启后仍不采集、仍不补基线。
  const restarted = createFakeHost({ dir })
  restarted.addCard(CARD, host.snapshot(CARD))
  restarted.addCard(OTHER, host.snapshot(OTHER))
  ctx = await startPlugin(restarted)
  const after = await restarted.call('card-diff:overview')
  assert.equal(after.settings.recording, false, '重启保持关闭')
  assert.equal(after.settings.persisted, true)
  assert.equal(restarted.notifyCount(), 0, '重启后不得重新订阅')
  assert.equal((await restarted.call('card-diff:timeline', { card: CARD })).entries.length, 1, '重启也不许补写关闭期的观察')
  assert.equal((await restarted.call('card-diff:timeline', { card: OTHER })).baseline, null, '重启也不得为关闭期间的新卡补基线')
  ctx.disposeAll()
}))

// ---------------------------------------- 重新启用：校验基线、标观察间隔、不虚构中间版本

await check('重新启用：校验基线并标观察间隔，关闭期多次写入只留一条带间隔的观察', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  await host.setField(CARD, '/data/description', '改一')
  await wait(120)
  assert.equal((await host.call('card-diff:timeline', { card: CARD })).entries.length, 1)

  await host.call('card-diff:settings', { recording: false })
  await host.setField(CARD, '/data/description', '关闭期第一次')
  await wait(60)
  await host.setField(CARD, '/data/description', '关闭期第二次')
  await host.setField(CARD, '/data/first_mes', '关闭期也改了开场')
  await wait(150)
  assert.equal((await host.call('card-diff:timeline', { card: CARD })).entries.length, 1, '关闭期间一条都不记')

  const on = await host.call('card-diff:settings', { recording: true })
  assert.equal(on.recording, true)
  assert.equal(on.persisted, true)
  assert.equal(host.notifyCount(), 1, '重新启用要重新订阅')

  const timeline = await host.call('card-diff:timeline', { card: CARD })
  assert.equal(timeline.entries.length, 2, '关闭期只留一条观察，不虚构中间版本：' + JSON.stringify(timeline.entries.map(entry => entry.seq)))
  const resume = timeline.entries[1]
  assert.equal(resume.origin, 'resume', '重新启用的记录来源必须标明：' + resume.origin)
  assert.equal(resume.unstable, true, '必须标出这是观察间隔')
  assert.deepEqual(resume.changes.map(change => change.path).sort(), ['/description', '/first_mes'], '前态来自上次成功采集，不是关闭期的中间态')
  assert.equal(resume.changes.find(change => change.path === '/description').to.value, '关闭期第二次', '只记终态')
  assert.ok(timeline.gaps.some(gap => gap.reason === 'resume'), '缺口要可见：' + JSON.stringify(timeline.gaps))

  // 开启后恢复正常采集：新一轮改动是一条新的观察记录。
  await host.setField(CARD, '/data/personality', '开启后改的')
  await wait(120)
  const later = await host.call('card-diff:timeline', { card: CARD })
  assert.equal(later.entries.length, 3)
  assert.equal(later.entries[2].origin, 'observe')
  assert.equal(later.entries[2].unstable, false)
  ctx.disposeAll()
}))

// ------------------------------------------ 手动基线：标记、不覆盖留存旧版与序号

await check('手动设基线：标 manual，占新版本号，旧版本与序号一条不改', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  await host.setField(CARD, '/data/description', '改一')
  await wait(120)
  const before = await host.call('card-diff:timeline', { card: CARD })
  assert.equal(before.entries.length, 1)
  const oldSeq = before.entries[0].seq
  const hadBaselineSeq = before.baselineSeq

  const manual = await host.call('card-diff:baseline', { card: CARD })
  assert.equal(manual.origin, 'manual', '手动基线要有明确标记')

  const timeline = await host.call('card-diff:timeline', { card: CARD })
  assert.equal(timeline.entries.length, 1, '留存的旧版本一条不少')
  assert.equal(timeline.entries[0].seq, oldSeq, '旧版本序号不变')
  assert.equal(timeline.entries[0].changes[0].to.value, '改一', '旧版本的旧值/新值原样保留')
  assert.equal(timeline.baseline.origin, 'manual')
  assert.equal(timeline.baselineSeq, oldSeq + 1, '手动基线占一个新版本号，不覆盖旧序号：' + timeline.baselineSeq)
  assert.ok(timeline.baselineSeq > hadBaselineSeq)

  // 分片里旧基线行、旧记录行都还在：这是「不覆盖」的落盘证据。
  const lines = await logLines(dir)
  assert.ok(lines.some(line => line.type === 'baseline' && line.origin === 'first-capture' && line.seq === hadBaselineSeq), '首采基线行不许被改写')
  assert.ok(lines.some(line => line.type === 'entry' && line.seq === oldSeq), '旧记录行不许被改写')
  assert.ok(lines.some(line => line.type === 'baseline' && line.origin === 'manual' && line.seq === oldSeq + 1), '手动基线写在新序号上')

  // 后续改动继续用新序号，不重用、不回退。
  await host.setField(CARD, '/data/personality', '新性格')
  await wait(120)
  const after = await host.call('card-diff:timeline', { card: CARD })
  assert.equal(after.entries.at(-1).seq, oldSeq + 2, '序号继续前进：' + JSON.stringify(after.entries.map(entry => entry.seq)))
  // 手动基线那一版仍可回放：能拿它和最新一版对比。
  const compare = await host.call('card-diff:compare', { card: CARD, from: oldSeq + 1, to: oldSeq + 2 })
  assert.equal(compare.total, 1, '手动基线可作为对比的旧侧：' + JSON.stringify(compare.changes))
  ctx.disposeAll()
}))

// ---------------------------------- 复制 Markdown：缺失/null/旧新/结构条目/分块

await check('复制 Markdown：正确表示缺失与 null、旧值新值、结构条目，分块拼回逐字一致', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  await host.setField(CARD, '/data/description', '新说明')
  await host.setField(CARD, '/data/first_mes', null)
  await host.mutate(CARD, json => { delete json.data.name })
  await host.setField(CARD, '/data/alternate_greetings', ['开场B', '开场A', '开场C', '开场D'])
  await wait(120)
  const entry = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1)

  const page = await host.call('card-diff:markdown', { card: CARD, seq: entry.seq })
  const text = page.text
  assert.match(text, /^# /m, '要有标题行')
  assert.match(text, new RegExp('#' + entry.seq + '.*'), '标题里要有记录号')
  assert.match(text, /卡/, '要写清是哪张卡')

  assert.match(text, /\/description/, '要按字段路径列出改动')
  assert.match(text, /旧说明/)
  assert.match(text, /新说明/)

  assert.match(text, /\/first_mes/)
  assert.match(text, /null/, 'null 是值，必须原样写成 null')

  assert.match(text, /\/name/)
  assert.match(text, /（不存在）/, '删除要写成「不存在」，不能写成 null')

  assert.match(text, /\/alternate_greetings/)
  assert.match(text, /条目结构/)
  assert.match(text, /内容 开场D/, '结构条目要列出新增的条目身份：' + text.slice(0, 800))

  // 分块协议：first page 的 next 为 null 时表示一次读完；否则拼回去必须逐字一致。
  let offset = 0
  let joined = ''
  for (let guard = 0; guard < 200; guard += 1) {
    const chunk = await host.call('card-diff:markdown', { card: CARD, seq: entry.seq, offset })
    joined += chunk.text
    assert.equal(chunk.total, page.total, 'total 是整份文本长度，分块间不变')
    if (chunk.next === null || chunk.next === undefined) break
    offset = chunk.next
  }
  assert.equal(joined, text, '分块拼回来必须与整份一致')
  ctx.disposeAll()
}))

// ------------------------------------ 复制 Markdown：大值完整（不沿用折叠视图）

await check('复制 Markdown：超过 64 KB 的值必须是完整原文，不沿用面板的折叠视图', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  const big = 'x'.repeat(70000) + '尾部标记'
  await host.setField(CARD, '/data/description', big)
  await wait(120)
  const timeline = await host.call('card-diff:timeline', { card: CARD })
  const entry = timeline.entries.at(-1)
  const change = entry.changes.find(item => item.path === '/description')
  assert.equal(change.to.omitted, big.length, '面板视图是折叠的（只给长度标记）：' + JSON.stringify(change.to))

  const page = await host.call('card-diff:markdown', { card: CARD, seq: entry.seq })
  assert.ok(page.total > big.length, '整份文本要比值本身长：' + page.total)
  let offset = 0
  let text = ''
  for (let guard = 0; guard < 4096; guard += 1) {
    const chunk = await host.call('card-diff:markdown', { card: CARD, seq: entry.seq, offset })
    text += chunk.text
    if (chunk.next === null || chunk.next === undefined) break
    offset = chunk.next
  }
  assert.ok(text.includes('尾部标记'), '大值必须完整读到尾部，不能只给前 200 字上下文')
  assert.equal(text.split('x'.repeat(70000)).length, 2, '完整值只能出现一次且一字不少')
  ctx.disposeAll()
}))

// -------------------------------------------- 复制 Markdown：同卡任意两版 + 只读边界

await check('复制 Markdown：同卡任意两版对比，不跨卡；处理函数只有 card-diff: 前缀、不碰其他宿主能力', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  await host.setField(CARD, '/data/description', '第二版')
  await wait(120)
  await host.setField(CARD, '/data/description', '第三版')
  await wait(120)
  const timeline = await host.call('card-diff:timeline', { card: CARD })
  const seqs = timeline.entries.map(entry => entry.seq)
  assert.equal(seqs.length, 2)

  const pair = await host.call('card-diff:markdown', { card: CARD, from: seqs[0], to: seqs[1] })
  assert.match(pair.text, /- 旧版：#/, '要写明旧版')
  assert.match(pair.text, /- 新版：#/, '要写明新版')
  assert.match(pair.text, new RegExp('#' + seqs[0]))
  assert.match(pair.text, new RegExp('#' + seqs[1]))
  assert.match(pair.text, /第二版/)
  assert.match(pair.text, /第三版/)

  // 缺 card / 缺版本号要直接报错，不凭空给一份空文档。
  let refused = ''
  try { await host.call('card-diff:markdown', {}) } catch (error) { refused = String(error.message) }
  assert.match(refused, /card/)

  const names = host.handlerNames()
  assert.ok(names.every(name => name.startsWith('card-diff:')), '不得注册其他名字空间的处理器：' + names.join(','))
  assert.deepEqual([...host.accessed], [], '不应访问未约定的宿主能力：' + [...host.accessed].join(','))
  ctx.disposeAll()
}))

// ------------------------------------ 设置写盘失败：可见 + 生效状态诚实（重启不撒谎）

await check('设置写盘失败：关闭仍立即生效，但如实报「没保存」，重启回到上一次保存的状态', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  let ctx = await startPlugin(host)
  await host.setField(CARD, '/data/description', '改一')
  await wait(120)

  host.failIndexSave = true
  const off = await host.call('card-diff:settings', { recording: false })
  assert.equal(off.recording, false, '关闭立即生效')
  assert.equal(off.persisted, false, '写不进索引就必须说没保存：' + JSON.stringify(off))
  assert.ok(off.error, '失败原因要能读到')
  assert.equal(host.notifyCount(), 0, '生效状态不受写盘失败影响：确实停了采集')

  await host.setField(CARD, '/data/description', '关闭期的改动')
  await wait(150)
  assert.equal((await host.call('card-diff:timeline', { card: CARD })).entries.length, 1, '待写/追加不得越过关闭状态')

  const overview = await host.call('card-diff:overview')
  assert.equal(overview.settings.recording, false)
  assert.equal(overview.settings.persisted, false, '面板要能看到「设置没保存」')
  assert.ok(overview.lastError, '索引写失败的错误要可见')
  ctx.disposeAll()

  // 没保存过 → 重启后回到上一次保存的状态（开启），不能假装关闭生效过。
  host.failIndexSave = false
  const restarted = createFakeHost({ dir })
  restarted.addCard(CARD, host.snapshot(CARD))
  ctx = await startPlugin(restarted)
  const after = await restarted.call('card-diff:overview')
  assert.equal(after.settings.recording, true, '没保存的开关不许在重启后假装生效')
  ctx.disposeAll()
}))

// ------------------------------------------------------- 浏览器侧：开关 / 基线 / 复制

async function loadClient(tag) {
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?ticket10=' + tag) } finally { delete globalThis.window }
  return loaded[0]
}

const ENTRY = {
  seq: 1, at: '2026-11-15T10:00:01.000Z', notifications: 1, unstable: false, origin: 'observe',
  changesTotal: 1, groups: [{ id: 'core', label: '核心字段', count: 1, open: true }],
  changes: [{ path: '/description', kind: 'changed', group: 'core', from: { present: true, value: '旧说明' }, to: { present: true, value: '新说明' } }],
}

await check('侧栏：开关关闭后提示未保存、复制走剪贴板、手动基线有反馈，且不下载不发消息', async () => {
  const fake = createReact()
  const loaded = await loadClient('ui')
  const client = loaded.factory(() => fake.React).__test

  const calls = []
  const copied = []
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText: async text => { copied.push(text) } } },
  })
  const settings = { recording: true, persisted: true, error: '' }
  const ui = {
    apiVersion: 8,
    async callHost(name, args) {
      calls.push([name, args])
      if (name === 'card-diff:overview') {
        return {
          schemaVersion: 2, lastError: settings.error, readOnly: false, format: null, migration: null, health: null,
          settings: { ...settings },
          cards: [{ card: CARD, name: '卡', baseline: { revision: 0, origin: 'first-capture', at: '2026-11-15T09:00:00.000Z', seq: 0 }, entries: 1 }],
        }
      }
      if (name === 'card-diff:timeline') {
        return {
          card: args.card, baseline: { revision: 0, origin: 'first-capture', at: '2026-11-15T09:00:00.000Z', seq: 0 },
          baselineSeq: 0, entries: [ENTRY], gaps: [], badLines: 0, cursor: null, total: 1, readableFrom: 1, replayable: true,
        }
      }
      if (name === 'card-diff:markdown') {
        return { card: args.card, seq: args.seq, text: '# 改卡记录\n\n**/description**\n- 旧值：\n    旧说明\n- 新值：\n    新说明\n', next: null, total: 60 }
      }
      if (name === 'card-diff:settings') {
        settings.recording = Boolean(args.recording)
        // 写盘失败：开关生效但如实报没保存。
        settings.persisted = false
        settings.error = '磁盘写入失败：索引'
        return { ...settings }
      }
      if (name === 'card-diff:baseline') {
        return { card: CARD, baseline: { seq: 2, origin: 'manual', at: '2026-11-15T10:00:09.000Z', revision: 3 }, origin: 'manual' }
      }
      throw new Error('未预期的处理器：' + name)
    },
    openOverlay() { return { close() {} } },
  }

  const render = async () => fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'session-1' }), 'panel10')
  try {
    let tree = await render()
    const copy = buttonsOf(tree).find(node => /复制/.test(labelOf(node)))
    assert.ok(copy, '每条记录都要有复制入口：' + JSON.stringify(buttonsOf(tree).map(labelOf)))
    await copy.props.onClick({ preventDefault() {} })
    await wait(30)
    tree = await render()
    assert.equal(copied.length, 1, '复制只调用一次剪贴板')
    assert.match(copied[0], /\/description/, '剪贴板里是宿主给的 Markdown：' + copied[0])
    assert.match(copied[0], /旧说明/)
    assert.match(copied[0], /新说明/)
    assert.match(textOfTree(tree), /已复制/, '要给出复制结果反馈：' + textOfTree(tree).slice(-300))

    const offButton = buttonsOf(tree).find(node => /关闭记录/.test(labelOf(node)))
    assert.ok(offButton, '要有全局开关入口：' + JSON.stringify(buttonsOf(tree).map(labelOf)))
    await offButton.props.onClick({ preventDefault() {} })
    await wait(30)
    tree = await render()
    const text = textOfTree(tree)
    assert.equal(calls.filter(([name]) => name === 'card-diff:settings')[0][1].recording, false, '关闭要真的发出去')
    assert.match(text, /记录已关闭|关闭记录后|已关闭/, '要显示关闭状态：' + text.slice(0, 400))
    assert.match(text, /没保存|未保存/, '写盘失败必须可见，不能只说已关闭：' + text.slice(0, 600))

    const baseline = buttonsOf(tree).find(node => /设为.*基线/.test(labelOf(node)))
    assert.ok(baseline, '要能手动设基线：' + JSON.stringify(buttonsOf(tree).map(labelOf)))
    await baseline.props.onClick({ preventDefault() {} })
    await wait(30)
    tree = await render()
    assert.ok(calls.some(([name, args]) => name === 'card-diff:baseline' && args.card === CARD), '基线要针对当前卡')
    assert.match(textOfTree(tree), /基线/, '要有基线结果反馈')

    // 不下载、不发消息、不注册工具：只经 callHost；
    assert.ok(calls.every(([name]) => name.startsWith('card-diff:')), '浏览器侧只许调自己的处理器：' + calls.map(([name]) => name).join(','))
    const source = await readFile(path.join(root, 'lib/client.js'), 'utf8')
    assert.ok(!/createObjectURL|\.download\s*=|download=/.test(source), '不做报告下载')
    assert.equal((source.match(/await clipboard\.writeText/g) || []).length, 1, '只在一个地方真正写剪贴板')
    assert.ok(!/sendMessage|appendMessage|submitMessage/.test(source), '不自动把 diff 发给模型：' + '复制只留在剪贴板')
  } finally {
    fake.unmount()
    if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor)
  }
})

console.log('\n票 10 记录控制、基线重设与复制')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)

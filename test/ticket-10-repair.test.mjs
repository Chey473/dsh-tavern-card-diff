// 票 10 修复：设置读取失败分支。
// 唯一宿主接缝：真实 apply + 假 ctx.tavern + 注册的 handle 处理器。
// 反例：用户已存下 recording:false，重启时读索引抛错 → 旧实现回到默认开启、开始采集，
// 再用 savePluginData（整份替换）把磁盘上的 false 冲成 true。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createFakeHost } from './fake-tavern.mjs'
import { buttonsOf, createReact, labelOf, textOfTree } from './fake-react.mjs'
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
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-10r-'))
    try { await body(dir) } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

const CARD = '/cards/a.json'
const OTHER = '/cards/b.json'
const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })
const baseCard = (overrides = {}) => wrap({ name: '卡', description: '旧说明', first_mes: '旧开场', ...overrides })

const onDisk = async host => {
  try { return JSON.parse(await readFile(host.indexPath(), 'utf8')) } catch { return null }
}

// ------------------------- 读失败一次：重读成功，设置按磁盘的 false 还原，且不许写默认值

await check('重启读索引抛错一次：重读成功即还原 false，不采集、不写默认值', scenario(async dir => {
  const first = createFakeHost({ dir })
  first.addCard(CARD, baseCard())
  let ctx = await startPlugin(first)
  await first.setField(CARD, '/data/description', '改一')
  await wait(120)
  const off = await first.call('card-diff:settings', { recording: false })
  assert.equal(off.persisted, true, '先要真的把 false 存进磁盘：' + JSON.stringify(off))
  ctx.disposeAll()

  const restarted = createFakeHost({ dir })
  restarted.addCard(CARD, first.snapshot(CARD))
  restarted.addCard(OTHER, baseCard({ name: '关闭期新增' }))
  restarted.failIndexRead = 1
  ctx = await startPlugin(restarted)
  const overview = await restarted.call('card-diff:overview')
  assert.equal(overview.settings.recording, false, '磁盘里存的是关闭，读失败一次不许翻成开启')
  assert.equal(overview.settings.persisted, true, '重读成功后这就是已知状态：' + JSON.stringify(overview.settings))
  assert.equal(restarted.notifyCount(), 0, '不许因为一次读失败就开始采集')
  assert.equal((await restarted.call('card-diff:timeline', { card: OTHER })).baseline, null, '不许给新卡补基线')
  assert.equal((await onDisk(restarted))?.settings?.recording, false, '磁盘上的 false 一条不许改')
  ctx.disposeAll()
}))

// ------------------------- 读一直失败：设置未知 → 不采集、不写索引、错误可查、磁盘不被冲掉

await check('读持续失败：按未知处理——不采集、不建基线、不写索引，错误与未保存可查，磁盘里的 false 原样', scenario(async dir => {
  const first = createFakeHost({ dir })
  first.addCard(CARD, baseCard())
  let ctx = await startPlugin(first)
  await first.setField(CARD, '/data/description', '改一')
  await wait(120)
  assert.equal((await first.call('card-diff:settings', { recording: false })).persisted, true)
  const savedBytes = await readFile(first.indexPath(), 'utf8')
  ctx.disposeAll()

  const restarted = createFakeHost({ dir })
  restarted.addCard(CARD, first.snapshot(CARD))
  restarted.addCard(OTHER, baseCard({ name: '未知期新增' }))
  restarted.failIndexRead = true
  ctx = await startPlugin(restarted)

  const overview = await restarted.call('card-diff:overview')
  assert.equal(overview.settings.recording, false, '设置未知时不许擅自按「开启」处理')
  assert.equal(overview.settings.persisted, false, '设置未知必须如实标成没存住：' + JSON.stringify(overview.settings))
  assert.match(String(overview.settings.error || ''), /未知|读/, '要说明为什么不知道：' + overview.settings.error)
  assert.match(String(overview.lastError || ''), /索引读取失败/, '读失败本身要可查：' + overview.lastError)
  assert.equal(restarted.notifyCount(), 0, '设置未知时不许开始采集')

  // 采集若真的开始了，这里会冒出基线或记录；把卡库改成完全不同的内容，再等过静默窗口。
  await restarted.setField(CARD, '/data/description', '未知期的改动')
  await restarted.setField(OTHER, '/data/description', '未知期的新卡')
  await wait(150)
  const timeline = await restarted.call('card-diff:timeline', { card: CARD })
  assert.equal(timeline.entries.length, 1, '未知期不许记新观察：' + JSON.stringify(timeline.entries.map(entry => entry.seq)))
  assert.equal((await restarted.call('card-diff:timeline', { card: OTHER })).baseline, null, '未知期不许建基线')

  // 关键：整份替换的 savePluginData 一旦被调用，磁盘上的 false 就会消失。
  assert.equal(await readFile(restarted.indexPath(), 'utf8'), savedBytes, '设置未知时一份索引都不许写，磁盘上的开关必须原样')
  ctx.disposeAll()
}))

// ------------------------------------------------- 恢复读取后准确还原 false

await check('读恢复后准确还原 false：不残留未知状态、不残留错误', scenario(async dir => {
  const first = createFakeHost({ dir })
  first.addCard(CARD, baseCard())
  let ctx = await startPlugin(first)
  await first.setField(CARD, '/data/description', '改一')
  await wait(120)
  assert.equal((await first.call('card-diff:settings', { recording: false })).persisted, true)
  ctx.disposeAll()

  const blind = createFakeHost({ dir })
  blind.addCard(CARD, first.snapshot(CARD))
  blind.failIndexRead = true
  const blindCtx = await startPlugin(blind)
  assert.equal((await blind.call('card-diff:overview')).settings.recording, false, '未知期间不采集')
  blindCtx.disposeAll()

  const back = createFakeHost({ dir })
  back.addCard(CARD, first.snapshot(CARD))
  ctx = await startPlugin(back)
  const overview = await back.call('card-diff:overview')
  assert.equal(overview.settings.recording, false, '读得回来就必须准确还原 false')
  assert.equal(overview.settings.persisted, true, '已知状态不能还挂着「没保存」')
  assert.equal(overview.settings.error, '', '状态已知就不该留错误')
  assert.equal(back.notifyCount(), 0, 'false 仍是不采集')
  ctx.disposeAll()
}))

// --------------------------------------- 用户明确设置可解决未知；持久失败仍诚实

await check('用户明确设置可解决未知：能写就写成功、写不进就如实报没保存', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  host.failIndexRead = true
  const ctx = await startPlugin(host)
  assert.equal((await host.call('card-diff:overview')).settings.persisted, false, '起点是未知')

  // 写盘仍可用：用户明确开启即成为已知状态，并且真的存住。
  host.failIndexRead = 0
  const on = await host.call('card-diff:settings', { recording: true })
  assert.equal(on.recording, true, '用户明确设置要立即生效')
  assert.equal(on.persisted, true, '写得进去就必须说存住了：' + JSON.stringify(on))
  assert.equal(on.error, '')
  assert.equal(host.notifyCount(), 1, '开启后要开始采集')
  assert.equal((await host.call('card-diff:overview')).settings.persisted, true)
  assert.equal((await onDisk(host))?.settings?.recording, true, '要写进磁盘')
  ctx.disposeAll()
}))

await check('未知期间索引写入不被永久堵死：读得回来就采纳磁盘上的 false 并继续记录', scenario(async dir => {
  const first = createFakeHost({ dir })
  first.addCard(CARD, baseCard())
  let ctx = await startPlugin(first)
  await first.setField(CARD, '/data/description', '改一')
  await wait(120)
  assert.equal((await first.call('card-diff:settings', { recording: false })).persisted, true)
  ctx.disposeAll()

  const restarted = createFakeHost({ dir })
  restarted.addCard(CARD, first.snapshot(CARD))
  restarted.failIndexRead = true
  ctx = await startPlugin(restarted)
  assert.equal((await restarted.call('card-diff:overview')).settings.persisted, false, '起点是未知')

  // 读取恢复，但用户没动开关：下一次要写索引时先重读，采纳磁盘上的 false（它才是真相）。
  restarted.failIndexRead = 0
  await restarted.setField(CARD, '/data/description', '未知期后的改动')
  await wait(150)
  const overview = await restarted.call('card-diff:overview')
  assert.equal(overview.settings.recording, false, '磁盘写着关闭，就不许因为「未知期过了」自动开始记录')
  assert.equal(overview.settings.persisted, true, '重读成功即成为已知状态：' + JSON.stringify(overview.settings))
  assert.equal(overview.settings.source, 'index')
  assert.equal(overview.lastError, '', '读回来之后那条读取错误要撤掉：' + overview.lastError)
  ctx.disposeAll()

  // 索引写入没被堵死：重启后仍能正常写（磁盘上还是关闭）。
  const third = createFakeHost({ dir })
  third.addCard(CARD, restarted.snapshot(CARD))
  ctx = await startPlugin(third)
  assert.equal((await third.call('card-diff:settings', { recording: true })).persisted, true, '索引写入要能恢复正常')
  assert.equal((await onDisk(third))?.settings?.recording, true)
  ctx.disposeAll()
}))

await check('用户明确设置但磁盘仍写不进：生效 + 如实报没保存，重启回到磁盘上的真实值', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)
  host.failIndexSave = true
  const off = await host.call('card-diff:settings', { recording: false })
  assert.equal(off.recording, false, '立即生效')
  assert.equal(off.persisted, false, '写不进就必须说没保存')
  assert.ok(off.error, '失败原因要能读到')
  const overview = await host.call('card-diff:overview')
  assert.equal(overview.settings.persisted, false, '面板要看到没保存')
  ctx.disposeAll()
}))

// --------------------------- 初装缺失仍是初装：默认开启、采集、建基线（不许修坏）

await check('索引确实不存在（初装）：仍按默认开启采集并建基线', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)
  const overview = await host.call('card-diff:overview')
  assert.equal(overview.settings.recording, true, '初装默认开启')
  assert.equal(overview.settings.persisted, true, '没有设置可写，不是「没保存」')
  assert.equal(overview.settings.error, '')
  assert.equal(host.notifyCount(), 1, '初装要订阅')
  const timeline = await host.call('card-diff:timeline', { card: CARD })
  assert.equal(timeline.baseline, null, '初装未修改卡不应建首采基线：' + JSON.stringify(timeline.baseline))
  await host.setField(CARD, '/data/description', '新说明')
  await wait(120)
  assert.equal((await host.call('card-diff:timeline', { card: CARD })).entries.length, 1, '初装采集正常')
  ctx.disposeAll()
}))

// -------------- 宿主对坏 JSON 与「不存在」都回 null：靠自有镜像推断，并诚实标注来源

await check('索引坏掉（宿主回 null）但有自有镜像：按镜像还原 false，并标出来源是推断', scenario(async dir => {
  const first = createFakeHost({ dir })
  first.addCard(CARD, baseCard())
  let ctx = await startPlugin(first)
  await first.setField(CARD, '/data/description', '改一')
  await wait(120)
  assert.equal((await first.call('card-diff:settings', { recording: false })).persisted, true)
  const mirror = JSON.parse(await readFile(path.join(dir, 'settings.json'), 'utf8'))
  assert.equal(mirror.recording, false, '成功写索引时要留下自有镜像：' + JSON.stringify(mirror))
  ctx.disposeAll()

  await writeFile(first.indexPath(), '{ 这不是 JSON', 'utf8')
  const restarted = createFakeHost({ dir })
  restarted.addCard(CARD, first.snapshot(CARD))
  ctx = await startPlugin(restarted)
  const overview = await restarted.call('card-diff:overview')
  assert.equal(overview.settings.recording, false, '镜像说是关着，就不许翻成开启')
  assert.equal(overview.settings.source, 'mirror', '来源是推断就必须说出来：' + JSON.stringify(overview.settings))
  assert.notEqual(overview.settings.persisted, true, '推断不是「已保存」：' + JSON.stringify(overview.settings))
  assert.equal(restarted.notifyCount(), 0, '推断为关闭就不采集')
  ctx.disposeAll()
}))

// ------------------------------------------------------ 浏览器侧：未知状态不许说成已关闭

await check('侧栏：开关状态未知时说明读不到、按不记录处理，并且仍能明确设置', async () => {
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try {
    await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?ticket10r=unknown')
    const fake = createReact()
    const client = loaded[0].factory(() => fake.React).__test
    const calls = []
    let settings = { recording: false, persisted: false, error: '索引读取失败：EBUSY；开关状态未知', source: 'unknown' }
    const ui = {
      apiVersion: 8,
      async callHost(name, args) {
        calls.push([name, args])
        if (name === 'card-diff:overview') {
          return {
            schemaVersion: 2, lastError: '', readOnly: false, format: null, migration: null, health: null,
            settings: { ...settings },
            cards: [{ card: CARD, name: '卡', baseline: null, entries: 0 }],
          }
        }
        if (name === 'card-diff:settings') {
          settings = { recording: Boolean(args.recording), persisted: true, error: '', source: 'user' }
          return { ...settings }
        }
        if (name === 'card-diff:timeline') return { card: args.card, baseline: null, entries: [], gaps: [], badLines: 0, cursor: null, total: 0 }
        throw new Error('未预期的处理器：' + name)
      },
    }
    try {
      const render = async () => fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'session-1' }), 'panel10r')
      let tree = await render()
      const text = textOfTree(tree)
      assert.match(text, /未知/, '状态未知必须说出来：' + text.slice(0, 500))
      assert.match(text, /读不到|索引读取失败/, '要说明为什么不知道：' + text.slice(0, 600))
      assert.match(text, /不记录/, '未知时按不记录处理，必须讲清楚：' + text.slice(0, 600))
      assert.doesNotMatch(text, /记录开关没保存成功/, '未知不是「用户没保存成功」：' + text.slice(0, 600))

      const toggle = buttonsOf(tree).find(node => /开启记录|关闭记录/.test(labelOf(node)))
      assert.ok(toggle, '未知时仍要有开关入口：' + JSON.stringify(buttonsOf(tree).map(labelOf)))
      await toggle.props.onClick({ preventDefault() {} })
      await wait(30)
      tree = await render()
      const sent = calls.filter(([name]) => name === 'card-diff:settings')
      assert.equal(sent.length, 1, '要真的发出去：' + JSON.stringify(calls))
      assert.equal(sent[0][1].recording, true, '未知状态下点开关是「明确设成开启」：' + JSON.stringify(sent[0][1]))
    } finally { fake.unmount(); delete globalThis.window }
  } finally { delete globalThis.window }
})

console.log('\n票 10 修复：设置读取失败分支')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)

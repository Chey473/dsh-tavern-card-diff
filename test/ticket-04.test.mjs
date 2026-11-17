// 票 04 单条目条件恢复（宿主侧 + 浏览器侧恢复界面）。
// 唯一宿主接缝：真实 apply + 假 ctx.tavern + 注册的 handle 处理器；浏览器侧真 lib/client.js + 假 React。
// 失败以非零退出码结束；不为内部算法另加测试导出。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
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
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-04-'))
    try { await body(dir) } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

const CARD = '/cards/a.json'
// 侧栏渲染用例只验本票的界面行为，不验选卡：给一条真实来源「上次有效选择」，
// 免得靠卡库首卡兜底（票 06 已删除该兜底：没有真实选择就是没有当前卡）。
globalThis.localStorage = { getItem: key => (key === 'dsh-tavern-card-diff:last-card' ? CARD : null), setItem() {}, removeItem() {} }

const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })

function entriesOf(book) {
  return book.map((text, index) => ({ uid: index + 1, name: '条目' + (index + 1), content: text }))
}

const baseCard = () => wrap({
  name: '卡', description: '旧说明', first_mes: '旧开场', personality: '旧性格',
  alternate_greetings: ['开场A', '开场B', '开场C'],
  character_book: { entries: entriesOf(['设定一', '设定二']) },
  extensions: { regex_scripts: [{ id: 'r1', scriptName: '正则一', replaceString: '甲' }, { id: 'r2', scriptName: '正则二', replaceString: '乙' }] },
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

/** 造一条「说明字段改过」的记录，返回它的序号。 */
async function recordDescriptionChange(host) {
  await host.setField(CARD, '/data/description', '新说明')
  await wait(120)
  const timeline = await host.call('card-diff:timeline', { card: CARD })
  const entry = timeline.entries.at(-1)
  return entry.seq
}

// ------------------------------------ 1（预览：目标 / 当前 / 目标值 / 覆盖范围，先看不写）

await check('预览给出目标版本、当前值、目标值与覆盖范围，且一条都不写', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)
  const seq = await recordDescriptionChange(host)
  const before = host.snapshot(CARD)
  const revision = host.revision(CARD)
  const entriesBefore = (await logLines(dir)).length

  const preview = await host.call('card-diff:preview', { card: CARD, seq, path: '/description' })
  assert.equal(preview.card, CARD)
  assert.equal(preview.seq, seq, '目标版本就是这条记录的序号')
  assert.equal(preview.path, '/description')
  assert.equal(preview.action, 'set')
  assert.equal(preview.current.present, true)
  assert.equal(preview.current.value, '新说明', '当前值：' + JSON.stringify(preview.current))
  assert.equal(preview.target.present, true)
  assert.equal(preview.target.value, '旧说明', '目标值来自这条记录的前态：' + JSON.stringify(preview.target))
  assert.equal(preview.covered.changes, 1, '覆盖范围：这一条改动的叶位置数')
  assert.equal(preview.writable.ok, true)
  assert.equal(preview.expectedRevision, revision, '条件写要带上预览时的版本令牌')
  assert.equal(preview.located.path, '/description')
  assert.equal(preview.located.rawPath, '/data/description', 'v2 包裹层要补 /data')
  assert.ok(preview.diff.rows.length > 0, '预览要带可读差异')

  assert.deepEqual(host.snapshot(CARD), before, '预览不得写卡')
  assert.equal(host.revision(CARD), revision, '预览不得推进版本')
  assert.equal((await logLines(dir)).length, entriesBefore, '预览不得追加历史')
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 0, '预览不得调用写回')
  ctx.disposeAll()
}))

await check('预览区分 set / delete / 已相同；不存在的字段写 delete 而不是 null', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  // 加一个字段 → 记录里是 added（from 不存在）→ 恢复就是把整个字段删掉。
  await host.setField(CARD, '/data/nickname', '小名')
  await wait(120)
  const added = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1)
  const del = await host.call('card-diff:preview', { card: CARD, seq: added.seq, path: '/nickname' })
  assert.equal(del.action, 'delete', '前态不存在就是要删除：' + del.action)
  assert.equal(del.target.present, false, '目标侧是「不存在」，不是 null')
  assert.equal(del.current.present, true)
  assert.equal(del.writable.ok, true)

  const written = await host.call('card-diff:restore', {
    card: CARD, seq: added.seq, path: '/nickname',
    expectedRevision: del.expectedRevision,
    expect: { path: '/nickname', present: del.current.present, value: del.current.value },
  })
  assert.equal(written.ok, true, JSON.stringify(written))
  assert.equal(written.action, 'delete')
  assert.equal('nickname' in host.snapshot(CARD).data, false, '必须真的删掉这个键，而不是设成 null')

  // 再预览同一条：当前值已经等于目标（都不存在）→ noop，不允许再写。
  const again = await host.call('card-diff:preview', { card: CARD, seq: added.seq, path: '/nickname' })
  assert.equal(again.action, 'none')
  assert.equal(again.writable.ok, false)
  assert.match(again.writable.code, /noop/)
  ctx.disposeAll()
}))

await check('历史里被删掉的字段：恢复就是重新加回旧值（新增），不是留着不存在', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { delete json.data.personality })
  await wait(120)
  const entry = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1)
  assert.equal(entry.changes[0].kind, 'removed')
  assert.equal(entry.changes[0].path, '/personality')

  const preview = await host.call('card-diff:preview', { card: CARD, seq: entry.seq, path: '/personality' })
  assert.equal(preview.action, 'set', '历史有值、当前不存在 → 写回旧值')
  assert.equal(preview.target.value, '旧性格')
  assert.equal(preview.current.present, false)
  assert.equal(preview.writable.ok, true, JSON.stringify(preview.writable))

  const written = await host.call('card-diff:restore', {
    card: CARD, seq: entry.seq, path: '/personality',
    expectedRevision: preview.expectedRevision,
    expect: { path: '/personality', present: false },
  })
  assert.equal(written.ok, true, JSON.stringify(written))
  assert.equal(written.action, 'set')
  assert.equal(host.snapshot(CARD).data.personality, '旧性格', '字段被加回来了')

  // 再恢复同一条：已经等于目标值 → noop。
  const again = await host.call('card-diff:preview', { card: CARD, seq: entry.seq, path: '/personality' })
  assert.equal(again.action, 'none')
  assert.equal(again.writable.code, 'noop')
  ctx.disposeAll()
}))

// ------------------------------------ 2（数组重排：按语义身份重定位，不沿用旧索引）

await check('数组重排后按身份重定位：写回落在当前下标，旧索引不会被直接使用', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  // 先改第 1 条开场白（记录路径 /alternate_greetings/0）。
  await host.setField(CARD, '/data/alternate_greetings/0', '开场A改')
  await wait(120)
  const entry = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1)
  assert.equal(entry.changes[0].path, '/alternate_greetings/0')

  // 在前面插一条：同一个「开场A改」整体位移到 1 号位。
  await host.mutate(CARD, json => { json.data.alternate_greetings.unshift('新开场') })
  await wait(120)

  const preview = await host.call('card-diff:preview', { card: CARD, seq: entry.seq, path: '/alternate_greetings/0' })
  assert.equal(preview.writable.ok, true, JSON.stringify(preview.writable))
  assert.equal(preview.located.path, '/alternate_greetings/1', '必须重定位到当前下标：' + preview.located.path)
  assert.equal(preview.current.value, '开场A改')
  assert.equal(preview.target.value, '开场A')
  assert.equal(preview.via.length, 1, '重定位要如实报告移动：' + JSON.stringify(preview.via))
  assert.equal(preview.via[0].from, 0)
  assert.equal(preview.via[0].to, 1)

  const written = await host.call('card-diff:restore', {
    card: CARD, seq: entry.seq, path: '/alternate_greetings/0',
    expectedRevision: preview.expectedRevision,
    expect: { path: preview.located.path, present: preview.current.present, value: preview.current.value },
  })
  assert.equal(written.ok, true, JSON.stringify(written))
  const array = host.snapshot(CARD).data.alternate_greetings
  assert.deepEqual(array, ['新开场', '开场A', '开场B', '开场C'], '覆盖范围就是那一条，别的条目不动：' + JSON.stringify(array))
  ctx.disposeAll()
}))

await check('重复标识 / 标识缺失：定位歧义明确拒绝，不按旧索引猜', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  await host.setField(CARD, '/data/extensions/regex_scripts/1/replaceString', '乙改')
  await wait(120)
  const entry = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1)
  const pointer = entry.changes[0].path
  assert.equal(pointer, '/extensions/regex_scripts/1/replaceString')

  // 同一 id 出现两次：身份不再唯一。
  await host.mutate(CARD, json => { json.data.extensions.regex_scripts[0].id = 'r2' })
  await wait(120)
  const preview = await host.call('card-diff:preview', { card: CARD, seq: entry.seq, path: pointer })
  assert.equal(preview.writable.ok, false)
  assert.equal(preview.writable.code, 'ambiguous', JSON.stringify(preview.writable))
  assert.match(preview.writable.message, /定位歧义|唯一稳定标识/)
  const written = await host.call('card-diff:restore', {
    card: CARD, seq: entry.seq, path: pointer, expectedRevision: preview.expectedRevision,
    expect: { path: pointer, present: true, value: '乙改' },
  })
  assert.equal(written.ok, false)
  assert.equal(written.code, 'ambiguous')
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 0, '歧义时一条都不写')
  ctx.disposeAll()
}))

// ------------------------------- 3（expectedRevision 条件写 + 首次冲突静默重试一次）

await check('异条目并发改动：首次冲突静默重试一次并成功，只写一条、只追加一条新记录', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)
  const seq = await recordDescriptionChange(host)
  const preview = await host.call('card-diff:preview', { card: CARD, seq, path: '/description' })

  // 预览之后别人只改了另一个字段：所选条目与定位都没变。
  let injected = 0
  host.hooks.beforeWrite = async () => {
    if (injected) return
    injected += 1
    await host.silentField(CARD, '/data/first_mes', '别人改的开场')
  }
  const linesBefore = (await logLines(dir)).length
  const written = await host.call('card-diff:restore', {
    card: CARD, seq, path: '/description',
    expectedRevision: preview.expectedRevision,
    expect: { path: '/description', present: true, value: '新说明' },
  })
  host.hooks.beforeWrite = undefined

  assert.equal(written.ok, true, '异条目冲突必须静默重试：' + JSON.stringify(written))
  assert.equal(written.action, 'set')
  const data = host.snapshot(CARD).data
  assert.equal(data.description, '旧说明', '目标值写回去了')
  assert.equal(data.first_mes, '别人改的开场', '不覆盖别人的改动')
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 2, '一次冲突 = 两次尝试')
  // 别人那次写入补一条观察记录，恢复本身再一条：两条，不重复记。
  const lines = await logLines(dir)
  assert.equal(lines.length, linesBefore + 2, '追加两条（先补别人的观察，再记恢复）：' + (lines.length - linesBefore))
  const entries = lines.filter(line => line.type === 'entry')
  const last = entries.at(-1)
  assert.equal(last.origin, 'restore')
  assert.equal(last.changes.length, 1)
  assert.equal(last.changes[0].path, '/description')
  assert.equal(last.changes[0].from.value, '新说明')
  assert.equal(last.changes[0].to.value, '旧说明')
  assert.equal(last.restore.seq, seq, '新记录标明它恢复的是哪一条旧记录：' + JSON.stringify(last.restore))
  assert.equal(last.restore.path, '/description')
  assert.equal(last.restore.action, 'set')
  assert.ok(Number.isInteger(last.restore.revision), '记录里带上这次条件写得到的新版本令牌')
  const priorSeq = last.restore.prior
  assert.ok(Number.isInteger(priorSeq), '别人那次写入被单独记成一条观察记录：' + priorSeq)
  const priorLine = entries.find(line => line.seq === priorSeq)
  assert.equal(priorLine.origin, 'observe', '那条是观察采集，不冒充恢复')
  assert.deepEqual(priorLine.changes.map(change => change.path), ['/first_mes'])
  ctx.disposeAll()
}))

await check('同条目并发改动：不静默覆盖，回新差异要求确认', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)
  const seq = await recordDescriptionChange(host)
  const preview = await host.call('card-diff:preview', { card: CARD, seq, path: '/description' })

  let injected = 0
  host.hooks.beforeWrite = async () => {
    if (injected) return
    injected += 1
    await host.silentField(CARD, '/data/description', '别人又改了')
  }
  const written = await host.call('card-diff:restore', {
    card: CARD, seq, path: '/description',
    expectedRevision: preview.expectedRevision,
    expect: { path: '/description', present: true, value: '新说明' },
  })
  host.hooks.beforeWrite = undefined

  assert.equal(written.ok, false, '同条目被改不能静默写')
  assert.equal(written.code, 'same-entry')
  assert.match(written.message, /并发改动|确认/)
  assert.equal(written.preview.current.value, '别人又改了', '必须回新差异：' + JSON.stringify(written.preview?.current))
  assert.equal(written.preview.target.value, '旧说明')
  assert.equal(written.preview.writable.ok, true, '新差异仍是可写状态，但等用户再确认')
  assert.equal(host.snapshot(CARD).data.description, '别人又改了', '卡上一字未动')
  ctx.disposeAll()
}))

await check('二次冲突：连续两次被异条目改动也要求确认，不无限重试', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)
  const seq = await recordDescriptionChange(host)
  const preview = await host.call('card-diff:preview', { card: CARD, seq, path: '/description' })

  let injected = 0
  host.hooks.beforeWrite = async () => {
    injected += 1
    await host.silentField(CARD, '/data/first_mes', '第' + injected + '次并发')
  }
  const written = await host.call('card-diff:restore', {
    card: CARD, seq, path: '/description',
    expectedRevision: preview.expectedRevision,
    expect: { path: '/description', present: true, value: '新说明' },
  })
  host.hooks.beforeWrite = undefined

  assert.equal(written.ok, false, '二次冲突必须要求确认')
  assert.equal(written.code, 'again', JSON.stringify(written))
  assert.match(written.message, /再次冲突/)
  assert.equal(host.snapshot(CARD).data.description, '新说明', '两次都没写进去，卡上是别人的值')
  ctx.disposeAll()
}))

await check('定位歧义（预览后数组被重排成重复标识）不在条件写里静默通过', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  await host.setField(CARD, '/data/extensions/regex_scripts/1/replaceString', '乙改')
  await wait(120)
  const entry = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1)
  const pointer = entry.changes[0].path
  const preview = await host.call('card-diff:preview', { card: CARD, seq: entry.seq, path: pointer })
  assert.equal(preview.writable.ok, true)

  let injected = 0
  host.hooks.beforeWrite = async () => {
    if (injected) return
    injected += 1
    await host.silentField(CARD, '/data/extensions/regex_scripts/0/id', 'r2')
  }
  const written = await host.call('card-diff:restore', {
    card: CARD, seq: entry.seq, path: pointer,
    expectedRevision: preview.expectedRevision,
    expect: { path: preview.located.path, present: preview.current.present, value: preview.current.value },
  })
  host.hooks.beforeWrite = undefined

  assert.equal(written.ok, false, '定位歧义必须拒绝：' + JSON.stringify(written))
  assert.equal(written.code, 'ambiguous')
  // 条件写被冲突挡下后才重定位；重定位成了歧义就绝不再写第二次，因此卡上一字未变。
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 1, '歧义之后不得再尝试写：' + host.calls.join(','))
  assert.equal(host.snapshot(CARD).data.extensions.regex_scripts[1].replaceString, '乙改', '歧义时卡上一字未写')
  ctx.disposeAll()
}))

// ------------------------------- 4（成功恢复 = 新历史；孤立 / 未来格式 / 不明目标关闭写回）

await check('成功恢复形成新历史版本，旧记录一字不改', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)
  const seq = await recordDescriptionChange(host)
  const linesBefore = await logLines(dir)
  const oldLine = JSON.stringify(linesBefore.find(line => line.type === 'entry' && line.seq === seq))

  const preview = await host.call('card-diff:preview', { card: CARD, seq, path: '/description' })
  const written = await host.call('card-diff:restore', {
    card: CARD, seq, path: '/description',
    expectedRevision: preview.expectedRevision,
    expect: { path: '/description', present: true, value: '新说明' },
  })
  assert.equal(written.ok, true, JSON.stringify(written))

  const lines = await logLines(dir)
  const oldLineAfter = JSON.stringify(lines.find(line => line.type === 'entry' && line.seq === seq))
  assert.equal(oldLineAfter, oldLine, '旧记录必须原样保留（新历史而不是改旧记录）')
  const newest = lines.filter(line => line.type === 'entry').at(-1)
  assert.ok(newest.seq > seq, '恢复是新版本：' + newest.seq)

  const timeline = await host.call('card-diff:timeline', { card: CARD, maxBytes: 1024 * 1024 })
  assert.equal(timeline.entries.at(-1).seq, newest.seq)
  assert.equal(timeline.entries.at(-1).origin, 'restore')
  // 面板要能直接说出「这条是从哪一次恢复来的」，不靠时间相邻去猜。
  assert.equal(timeline.entries.at(-1).restore?.seq, seq, '时间线里也要带着恢复目标：' + JSON.stringify(timeline.entries.at(-1).restore))
  assert.equal(timeline.entries.at(-1).restore?.path, '/description')
  // 恢复之后基线 → 最新的净差异回到原值：整条链仍然自洽可回放。
  const compare = await host.call('card-diff:compare', { card: CARD, from: timeline.baselineSeq, to: newest.seq })
  assert.equal(compare.total, 0, '把说明改回旧值后，与基线的净差异为空：' + JSON.stringify(compare.changes?.map(row => row.path)))
  ctx.disposeAll()
}))

await check('孤立卡（卡库已没有这张卡）关闭写回并如实说明', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)
  const seq = await recordDescriptionChange(host)
  const preview = await host.call('card-diff:preview', { card: CARD, seq, path: '/description' })
  assert.equal(preview.writable.ok, true)

  host.removeCard(CARD)
  const previewAfter = await host.call('card-diff:preview', { card: CARD, seq, path: '/description' })
  assert.equal(previewAfter.writable.ok, false)
  assert.equal(previewAfter.writable.code, 'missing-card', JSON.stringify(previewAfter.writable))
  assert.match(previewAfter.writable.message, /读不到当前卡|不在卡库/)

  const written = await host.call('card-diff:restore', {
    card: CARD, seq, path: '/description',
    expectedRevision: preview.expectedRevision,
    expect: { path: '/description', present: true, value: '新说明' },
  })
  assert.equal(written.ok, false)
  assert.equal(written.code, 'missing-card')
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 0)
  ctx.disposeAll()
}))

await check('未来格式索引：预览与恢复都关闭写回，索引不被覆盖', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  let ctx = await startPlugin(host)
  const seq = await recordDescriptionChange(host)
  ctx.disposeAll()

  const { writeFile } = await import('node:fs/promises')
  await writeFile(host.indexPath(), JSON.stringify({ schemaVersion: 99, updatedAt: 'x', lastError: '', cards: {} }), 'utf8')
  const before = await readFile(host.indexPath(), 'utf8')
  ctx = await startPlugin(host)

  const preview = await host.call('card-diff:preview', { card: CARD, seq, path: '/description' })
  assert.equal(preview.writable.ok, false)
  assert.equal(preview.writable.code, 'frozen')
  assert.match(preview.writable.message, /只读/)

  const written = await host.call('card-diff:restore', {
    card: CARD, seq, path: '/description', expectedRevision: preview.expectedRevision,
    expect: { path: '/description', present: true, value: '新说明' },
  })
  assert.equal(written.ok, false)
  assert.equal(written.code, 'frozen')
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 0)
  assert.equal(await readFile(host.indexPath(), 'utf8'), before, '不得覆盖未来格式索引')
  ctx.disposeAll()
}))

await check('不明目标：不存在的序号 / 另一张卡的序号 / 缺 expectedRevision 都明确拒绝', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const OTHER = '/cards/b.json'
  host.addCard(OTHER, wrap({ name: '另一张', description: '无关' }))
  const ctx = await startPlugin(host)
  const seq = await recordDescriptionChange(host)
  await host.setField(OTHER, '/data/description', '另一张改了')
  await wait(120)

  const unknown = await host.call('card-diff:preview', { card: CARD, seq: 77, path: '/description' })
  assert.equal(unknown.writable.ok, false)
  assert.equal(unknown.writable.code, 'unknown-target', JSON.stringify(unknown.writable))

  const missingPath = await host.call('card-diff:preview', { card: CARD, seq, path: '/not_there' })
  assert.equal(missingPath.writable.ok, false)
  assert.equal(missingPath.writable.code, 'unknown-target')

  const noRevision = await host.call('card-diff:restore', {
    card: CARD, seq, path: '/description', expect: { path: '/description', present: true, value: '新说明' },
  }).then(() => '', error => String(error.message))
  assert.match(noRevision, /expectedRevision/, '没有条件令牌不许写：' + noRevision)
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 0)
  ctx.disposeAll()
}))

await check('路径中途结构消失 / 目标条目被删：明确拒绝，不当成新增硬写', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  await host.setField(CARD, '/data/extensions/regex_scripts/1/replaceString', '乙改')
  await wait(120)
  const entry = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1)
  const pointer = entry.changes[0].path
  const preview = await host.call('card-diff:preview', { card: CARD, seq: entry.seq, path: pointer })
  assert.equal(preview.writable.ok, true)

  // 目标条目被整条删掉：要加回来属于新增，本票不做。
  await host.mutate(CARD, json => { json.data.extensions.regex_scripts.splice(1, 1) })
  await wait(120)
  const gone = await host.call('card-diff:preview', { card: CARD, seq: entry.seq, path: pointer })
  assert.equal(gone.writable.ok, false, JSON.stringify(gone.writable))
  assert.equal(gone.writable.code, 'missing')
  assert.match(gone.writable.message, /已经不在当前数组/)

  // 整段结构换个形态（数组 → 对象）：连路径都解释不了。
  await host.mutate(CARD, json => { json.data.extensions.regex_scripts = { r1: { id: 'r1' } } })
  await wait(120)
  const shape = await host.call('card-diff:preview', { card: CARD, seq: entry.seq, path: pointer })
  assert.equal(shape.writable.ok, false)
  assert.equal(shape.writable.code, 'moved-shape', JSON.stringify(shape.writable))
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 0, '一条都不写')
  ctx.disposeAll()
}))

await check('整段数组的结构改动不归这票：明确回 structural，不当成单条目写', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  // 插入一条开场白 → 记录里是整段数组的结构改动。
  await host.mutate(CARD, json => { json.data.alternate_greetings.push('插一条') })
  await wait(120)
  const entry = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1)
  const structural = entry.changes.find(change => change.structural === true)
  assert.ok(structural, '插入一条必须记成结构改动：' + JSON.stringify(entry.changes.map(change => change.path)))

  const preview = await host.call('card-diff:preview', { card: CARD, seq: entry.seq, path: structural.path })
  assert.equal(preview.writable.ok, false)
  assert.equal(preview.writable.code, 'structural', JSON.stringify(preview.writable))
  assert.match(preview.writable.message, /多条目恢复/)

  const written = await host.call('card-diff:restore', {
    card: CARD, seq: entry.seq, path: structural.path, expectedRevision: preview.expectedRevision,
    expect: { path: structural.path, present: true, value: [] },
  })
  assert.equal(written.ok, false)
  assert.equal(written.code, 'structural')
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 0)
  ctx.disposeAll()
}))

// ------------------------------------------ 5（世界书：公开 API 不支持，必须明确 unsupported）

await check('内置世界书条目：明确回 unsupported，不绕内部数据写、不声称已恢复', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  await host.setField(CARD, '/data/character_book/entries/0/content', '设定一改')
  await wait(120)
  const entry = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1)
  assert.equal(entry.changes[0].group, 'worldbook')

  const preview = await host.call('card-diff:preview', { card: CARD, seq: entry.seq, path: entry.changes[0].path })
  assert.equal(preview.writable.ok, false)
  assert.equal(preview.writable.code, 'unsupported', JSON.stringify(preview.writable))
  assert.match(preview.writable.message, /世界书/)
  assert.equal(preview.target.value, '设定一', '目标值照旧读得到，只是不能写')
  ctx.disposeAll()
}))

// ------------------------------------------------------- 6（浏览器侧：预览确认与冲突反馈）

async function loadClient(tag) {
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?ticket04=' + tag) } finally { delete globalThis.window }
  return loaded[0]
}

const ENTRY = {
  seq: 1, at: '2026-11-15T10:00:01.000Z', notifications: 1, unstable: false, origin: 'observe',
  changesTotal: 1, groups: [{ id: 'core', label: '核心字段', count: 1, open: true }],
  changes: [{ path: '/description', kind: 'changed', group: 'core', from: { present: true, value: '旧说明' }, to: { present: true, value: '新说明' } }],
}

async function renderPanel(ui, client, fake) {
  return await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'session-1' }), 'panel04')
}

function previewReply(overrides = {}) {
  return {
    card: CARD, seq: 1, path: '/description', action: 'set', expectedRevision: 7,
    located: { path: '/description', rawPath: '/data/description' }, via: [], candidates: null,
    current: { present: true, value: '新说明' }, target: { present: true, value: '旧说明' },
    covered: { changes: 1 },
    diff: { rows: [{ kind: 'del', text: '新说明', parts: [{ text: '新说明', mark: false }] }, { kind: 'add', text: '旧说明', parts: [{ text: '旧说明', mark: false }] }], windowed: false, next: null },
    writable: { ok: true, code: 'ok', message: '' },
    ...overrides,
  }
}

await check('侧栏：点恢复先看预览（目标 / 当前 / 覆盖范围），确认后才发一次条件写', async () => {
  const fake = createReact()
  const loaded = await loadClient('preview')
  const client = loaded.factory(() => fake.React).__test

  const calls = []
  const ui = {
    apiVersion: 8,
    async callHost(name, args) {
      calls.push([name, args])
      if (name === 'card-diff:overview') {
        return { schemaVersion: 1, lastError: '', cards: [{ card: CARD, name: '卡', baseline: { revision: 0, origin: 'first-capture', at: '2026-11-15T09:00:00.000Z', seq: 0 }, entries: 1 }] }
      }
      if (name === 'card-diff:timeline') {
        return { card: args.card, baseline: { revision: 0, origin: 'first-capture', at: '2026-11-15T09:00:00.000Z', seq: 0 }, baselineSeq: 0, entries: [ENTRY], gaps: [], badLines: 0, cursor: null, total: 1, readableFrom: 1, replayable: true }
      }
      if (name === 'card-diff:preview') return previewReply({ seq: args.seq })
      if (name === 'card-diff:restore') {
        return { ok: true, changed: true, action: 'set', revision: 8, entry: { seq: 2, at: '2026-11-15T10:00:09.000Z', changes: 1 } }
      }
      throw new Error('未预期的处理器：' + name)
    },
    openOverlay() { return { close() {} } },
  }

  let tree = await renderPanel(ui, client, fake)
  const restoreButtons = buttonsOf(tree).filter(node => /恢复这条旧值|恢复/.test(labelOf(node)))
  assert.ok(restoreButtons.length >= 1, '每条改动都要有恢复入口：' + JSON.stringify(buttonsOf(tree).map(labelOf)))
  // 预览前不许有写回调用。
  assert.equal(calls.filter(([name]) => name === 'card-diff:restore').length, 0)

  await restoreButtons[0].props.onClick({ preventDefault() {} })
  await new Promise(resolve => setTimeout(resolve, 0))
  tree = await renderPanel(ui, client, fake)
  const text = textOfTree(tree)
  assert.match(text, /恢复预览/, '必须先给预览：' + text.slice(0, 300))
  assert.match(text, /新说明/, '预览要显示当前值')
  assert.match(text, /旧说明/, '预览要显示目标值')
  assert.match(text, /覆盖范围/, '预览要说明覆盖范围')
  assert.equal(calls.filter(([name]) => name === 'card-diff:restore').length, 0, '确认前不得写回')

  const confirm = buttonsOf(tree).find(node => /确认恢复/.test(labelOf(node)))
  assert.ok(confirm, '预览必须给一个明确的确认按钮：' + JSON.stringify(buttonsOf(tree).map(labelOf)))
  await confirm.props.onClick({ preventDefault() {} })
  await new Promise(resolve => setTimeout(resolve, 0))
  tree = await renderPanel(ui, client, fake)

  const writes = calls.filter(([name]) => name === 'card-diff:restore')
  assert.equal(writes.length, 1, '确认后只发一次条件写：' + writes.length)
  assert.equal(writes[0][1].expectedRevision, 7, '条件令牌来自预览')
  assert.equal(writes[0][1].path, '/description')
  assert.deepEqual(writes[0][1].expect, { path: '/description', present: true, value: '新说明' }, '带上已审阅状态，宿主据此判断能否静默重试')
  assert.match(textOfTree(tree), /已恢复/, '成功后要有明确反馈：' + textOfTree(tree).slice(0, 300))
  // 新记录不能等下次轮询：成功后要重新拉一次这条卡的时间线。
  assert.ok(calls.filter(([name, args]) => name === 'card-diff:timeline' && args.card === CARD).length >= 2,
    '恢复成功后要重读时间线：' + JSON.stringify(calls.map(([name]) => name)))
  fake.unmount()
})

await check('侧栏：冲突时展示新差异并要求确认，不重复写', async () => {
  const fake = createReact()
  const loaded = await loadClient('conflict')
  const client = loaded.factory(() => fake.React).__test

  const calls = []
  let attempts = 0
  const ui = {
    apiVersion: 8,
    async callHost(name, args) {
      calls.push([name, args])
      if (name === 'card-diff:overview') {
        return { schemaVersion: 1, lastError: '', cards: [{ card: CARD, name: '卡', baseline: { revision: 0, origin: 'first-capture', at: '2026-11-15T09:00:00.000Z', seq: 0 }, entries: 1 }] }
      }
      if (name === 'card-diff:timeline') {
        return { card: args.card, baseline: { revision: 0, origin: 'first-capture', at: '2026-11-15T09:00:00.000Z', seq: 0 }, baselineSeq: 0, entries: [ENTRY], gaps: [], badLines: 0, cursor: null, total: 1, readableFrom: 1, replayable: true }
      }
      if (name === 'card-diff:preview') return previewReply({ seq: args.seq })
      if (name === 'card-diff:restore') {
        attempts += 1
        return {
          ok: false, changed: false, code: 'same-entry',
          message: '所选条目被并发改动：请按下面的新差异确认后再写',
          preview: previewReply({
            expectedRevision: 9, action: 'set',
            current: { present: true, value: '别人又改了' },
            diff: { rows: [{ kind: 'del', text: '别人又改了', parts: [{ text: '别人又改了', mark: false }] }, { kind: 'add', text: '旧说明', parts: [{ text: '旧说明', mark: false }] }], windowed: false, next: null },
          }),
        }
      }
      throw new Error('未预期的处理器：' + name)
    },
    openOverlay() { return { close() {} } },
  }

  let tree = await renderPanel(ui, client, fake)
  await buttonsOf(tree).find(node => /恢复这条旧值|恢复/.test(labelOf(node))).props.onClick({ preventDefault() {} })
  await new Promise(resolve => setTimeout(resolve, 0))
  tree = await renderPanel(ui, client, fake)
  await buttonsOf(tree).find(node => /确认恢复/.test(labelOf(node))).props.onClick({ preventDefault() {} })
  await new Promise(resolve => setTimeout(resolve, 0))
  tree = await renderPanel(ui, client, fake)

  const text = textOfTree(tree)
  assert.match(text, /冲突|并发/, '冲突必须可见：' + text.slice(0, 400))
  assert.match(text, /别人又改了/, '要展示冲突后的当前值')
  assert.equal(attempts, 1, '冲突后不得自动再写一次：' + attempts)
  assert.ok(buttonsOf(tree).some(node => /确认恢复/.test(labelOf(node))), '必须留下需要用户再确认的入口')
  fake.unmount()
})

await check('侧栏：世界书条目给出 unsupported 说明，不提供确认写回入口', async () => {
  const fake = createReact()
  const loaded = await loadClient('worldbook')
  const client = loaded.factory(() => fake.React).__test

  const worldbookEntry = {
    ...ENTRY,
    changes: [{ path: '/character_book/entries/0/content', kind: 'changed', group: 'worldbook', from: { present: true, value: '设定一' }, to: { present: true, value: '设定一改' } }],
    groups: [{ id: 'worldbook', label: '内置世界书', count: 1, open: true }],
  }
  const calls = []
  const ui = {
    apiVersion: 8,
    async callHost(name, args) {
      calls.push([name, args])
      if (name === 'card-diff:overview') {
        return { schemaVersion: 1, lastError: '', cards: [{ card: CARD, name: '卡', baseline: { revision: 0, origin: 'first-capture', at: '2026-11-15T09:00:00.000Z', seq: 0 }, entries: 1 }] }
      }
      if (name === 'card-diff:timeline') {
        return { card: args.card, baseline: { revision: 0, origin: 'first-capture', at: '2026-11-15T09:00:00.000Z', seq: 0 }, baselineSeq: 0, entries: [worldbookEntry], gaps: [], badLines: 0, cursor: null, total: 1, readableFrom: 1, replayable: true }
      }
      if (name === 'card-diff:preview') {
        return {
          card: CARD, seq: 1, path: args.path, action: 'set', expectedRevision: 7, located: null, via: [], candidates: null,
          current: { present: true, value: '设定一改' }, target: { present: true, value: '设定一' },
          covered: { changes: 1 }, diff: { rows: [], windowed: false, next: null },
          writable: { ok: false, code: 'unsupported', message: '公开接口不支持写回内置世界书条目（updateCardRaw 对 character_book / world_book 一律拒绝），Tavern 没有暴露世界书写入口，本插件也不绕内部数据写' },
        }
      }
      throw new Error('未预期的处理器：' + name)
    },
    openOverlay() { return { close() {} } },
  }

  let tree = await renderPanel(ui, client, fake)
  await buttonsOf(tree).find(node => /恢复这条旧值|恢复/.test(labelOf(node))).props.onClick({ preventDefault() {} })
  await new Promise(resolve => setTimeout(resolve, 0))
  tree = await renderPanel(ui, client, fake)

  const text = textOfTree(tree)
  assert.match(text, /不支持|公开接口/, '必须明确说明不支持：' + text.slice(0, 400))
  assert.ok(!buttonsOf(tree).some(node => /确认恢复/.test(labelOf(node))), '不支持时不得给确认写回入口')
  assert.equal(calls.filter(([name]) => name === 'card-diff:restore').length, 0)
  fake.unmount()
})

console.log('\n票 04 单条目条件恢复')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)
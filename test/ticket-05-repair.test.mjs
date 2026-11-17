// 票 05 修复回归：只覆盖已证实的五项缺口（父子重叠 / 多 append / noop / 全屏多选 / 256 KB 入参）。
// 唯一接缝照旧：真实 apply + 假 ctx.tavern + 注册 handle；浏览器侧真 lib/client.js + 假 React。
// 失败以非零退出码结束；不为内部算法另加测试导出。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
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
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-05r-'))
    try { await body(dir) } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

const CARD = '/cards/a.json'
globalThis.localStorage = { getItem: key => (key === 'dsh-tavern-card-diff:last-card' ? CARD : null), setItem() {}, removeItem() {} }

const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })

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

async function lastSeq(host) {
  const timeline = await host.call('card-diff:timeline', { card: CARD })
  return timeline.entries.at(-1).seq
}

/** 预览 → 原样回传（与真实客户端同一形状）。 */
async function previewAndWrite(host, items) {
  const preview = await host.call('card-diff:preview-group', { card: CARD, items })
  if (!preview.writable.ok) return { preview, written: null }
  const written = await host.call('card-diff:restore-group', {
    card: CARD,
    expectedRevision: preview.expectedRevision,
    items: (preview.items || []).filter(row => row.action !== 'none')
      .map(row => ({ ...(row.versions ? { versions: row.versions } : { seq: row.seq }), path: row.path, item: row.item, expect: row.expect })),
  })
  return { preview, written }
}

// --------------------- 缺口 1a：父子指针（对象内）两种顺序都零写、都给出明确冲突

for (const order of ['child-first', 'parent-first']) {
  await check('父子指针重叠（' + order + '）：整组拒绝并说清是哪两条，卡一个字节不动', scenario(async dir => {
    const host = createFakeHost({ dir })
    host.addCard(CARD, wrap({ name: '卡', flags: 'plain' }))
    const ctx = await startPlugin(host)

    // 记录 A：/flags 从字符串变成对象；记录 B：/flags/level 2 → 1。
    await host.mutate(CARD, json => { json.data.flags = { mode: 'a', level: 2 } })
    await wait(150)
    const seqA = await lastSeq(host)
    await host.mutate(CARD, json => { json.data.flags.level = 1 })
    await wait(150)
    const seqB = await lastSeq(host)
    assert.notEqual(seqA, seqB)

    const child = { seq: seqB, path: '/flags/level' }
    const parent = { seq: seqA, path: '/flags' }
    const items = order === 'child-first' ? [child, parent] : [parent, child]

    const before = host.snapshot(CARD)
    const preview = await host.call('card-diff:preview-group', { card: CARD, items })
    assert.equal(preview.writable.ok, false, '父子重叠必须整组拒绝：' + JSON.stringify(preview.writable))
    assert.equal(preview.writable.code, 'overlap')
    assert.match(preview.writable.message, /父子重叠/)
    assert.match(preview.writable.message, /\/flags/, '要说清是哪条父路径')
    assert.match(preview.writable.message, /无论谁先谁后/, '要说明顺序都救不了，不给出「换个顺序就好」的假承诺')

    // 强行照样提交：仍然零写，卡不动，不静默吞。
    const written = await host.call('card-diff:restore-group', {
      card: CARD, expectedRevision: preview.expectedRevision,
      items: [{ seq: seqB, path: '/flags/level', expect: { path: '/flags/level', present: true, value: 1 } },
        { seq: seqA, path: '/flags', expect: { path: '/flags', present: true, value: { mode: 'a', level: 2 } } }],
    })
    assert.equal(written.ok, false)
    assert.equal(written.code, 'overlap')
    assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 0, '父子重叠一条都不许写')
    assert.deepEqual(host.snapshot(CARD), before, '卡一个字节不动')
    ctx.disposeAll()
  }))
}

await check('父 delete + 子 set（两种顺序）：同样整组拒绝，不替用户重建结构', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', first_mes: '旧开场' }))
  const ctx = await startPlugin(host)

  // 记录 A：整块 extensions 被加进来（恢复 = 删掉它）；记录 B：块内子字段被改（恢复 = set 旧值）。
  await host.mutate(CARD, json => { json.data.extensions = { depth_prompt: { prompt: '旧提示', depth: 4 } } })
  await wait(150)
  const seqAdd = await lastSeq(host)
  await host.mutate(CARD, json => { json.data.extensions.depth_prompt.prompt = '新提示' })
  await wait(150)
  const seqChild = await lastSeq(host)

  const parent = { seq: seqAdd, path: '/extensions' }
  const child = { seq: seqChild, path: '/extensions/depth_prompt/prompt' }
  for (const items of [[child, parent], [parent, child]]) {
    const preview = await host.call('card-diff:preview-group', { card: CARD, items })
    assert.equal(preview.writable.ok, false, '父 delete 与子 set 必须整组拒绝：' + JSON.stringify(preview.writable))
    assert.equal(preview.writable.code, 'overlap')
    assert.match(preview.writable.message, /重建结构/, '要说清父删除会替用户造结构')
  }
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 0)
  assert.equal(host.snapshot(CARD).data.extensions.depth_prompt.prompt, '新提示', '拒绝就是拒绝，卡不动')
  ctx.disposeAll()
}))

await check('指针字符串前缀但不是父子（/x 与 /xy、/flags 与 /flags2）：不误判，两条都写', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', x: '旧x', xy: '旧xy', flags: '旧flags', flags2: '旧flags2' }))
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { json.data.x = '新x'; json.data.xy = '新xy'; json.data.flags = '新flags'; json.data.flags2 = '新flags2' })
  await wait(150)
  const seq = await lastSeq(host)

  const preview = await host.call('card-diff:preview-group', {
    card: CARD,
    items: [{ seq, path: '/x' }, { seq, path: '/xy' }, { seq, path: '/flags' }, { seq, path: '/flags2' }],
  })
  assert.equal(preview.writable.ok, true, '字符串前缀不是父子，不该被拒：' + JSON.stringify(preview.writable))
  assert.equal(preview.ops, 4)

  const written = await host.call('card-diff:restore-group', {
    card: CARD, expectedRevision: preview.expectedRevision,
    items: preview.items.filter(row => row.action !== 'none').map(row => ({ seq: row.seq, path: row.path, expect: row.expect })),
  })
  assert.equal(written.ok, true, JSON.stringify(written))
  const data = host.snapshot(CARD).data
  assert.deepEqual([data.x, data.xy, data.flags, data.flags2], ['旧x', '旧xy', '旧flags', '旧flags2'])
  ctx.disposeAll()
}))

await check('转义段按段比：/a~1b 与 /a~1b/c 是父子，/a~1b/c 与 /a~1b/cx 不是', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', 'a/b': { c: 1, cx: 1 }, a1b: 'plain' }))
  const ctx = await startPlugin(host)

  // 记录 A：两个兄弟叶各改一次（c 与 cx），外加一个与转义无关的 /a1b。
  await host.mutate(CARD, json => { json.data['a/b'] = { c: 2, cx: 9 }; json.data.a1b = 'changed' })
  await wait(150)
  const seqChild = await lastSeq(host)
  const childChanges = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1).changes.map(change => change.path)
  assert.deepEqual([...childChanges].sort(), ['/a1b', '/a~1b/c', '/a~1b/cx'])

  // 不同段：/a1b 与 /a~1b/c 互不相关。
  const fine1 = await host.call('card-diff:preview-group', { card: CARD, items: [{ seq: seqChild, path: '/a1b' }, { seq: seqChild, path: '/a~1b/c' }] })
  assert.equal(fine1.writable.ok, true, '不同段不该被判父子：' + JSON.stringify(fine1.writable))

  // 同层兄弟：/a~1b/c 是 /a~1b/cx 的字符串前缀，但不是段前缀。
  const fine2 = await host.call('card-diff:preview-group', { card: CARD, items: [{ seq: seqChild, path: '/a~1b/c' }, { seq: seqChild, path: '/a~1b/cx' }] })
  assert.equal(fine2.writable.ok, true, '同层兄弟（字符串前缀）不该被判父子：' + JSON.stringify(fine2.writable))
  assert.equal(fine2.ops, 2)

  // 记录 B：整段 a/b 先删后补 → added 记录，恢复 = delete /a~1b（父级整段删除）。
  await host.mutate(CARD, json => { delete json.data['a/b'] })
  await wait(150)
  await host.mutate(CARD, json => { json.data['a/b'] = { c: 2, cx: 9 } })
  await wait(150)
  const seqParent = await lastSeq(host)
  const parentChanges = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1).changes.map(change => change.path)
  assert.deepEqual(parentChanges, ['/a~1b'], '整段补回要记成单条 /a~1b：' + JSON.stringify(parentChanges))

  // 真父子：/a~1b（delete 整段）与 /a~1b/c（set 叶）。
  const clash = await host.call('card-diff:preview-group', { card: CARD, items: [{ seq: seqParent, path: '/a~1b' }, { seq: seqChild, path: '/a~1b/c' }] })
  assert.equal(clash.writable.code, 'overlap', '转义段也要按段判断父子：' + JSON.stringify(clash.writable))
  assert.match(clash.writable.message, /\/a~1b/, '报错里要保留真实转义写法')
  ctx.disposeAll()
}))

// --------------------- 缺口 2：同一数组多条 removed，各自独立追加

await check('同一数组恢复多条删除：各写一次 set /数组/-，两条同内容也不误并', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', alternate_greetings: ['A', 'B', 'C', 'D'] }))
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { json.data.alternate_greetings = ['A'] })
  await wait(150)
  const seq = await lastSeq(host)
  const entry = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1)
  const structural = entry.changes.find(change => change.structural === true)
  assert.ok(structural, '删多条必须是结构改动')
  const removed = (await host.call('card-diff:items', { card: CARD, seq, path: structural.path })).items.filter(item => item.op === 'removed')
  assert.equal(removed.length, 3)

  const items = removed.map(item => ({ seq, path: structural.path, item }))
  const preview = await host.call('card-diff:preview-group', { card: CARD, items })
  assert.equal(preview.writable.ok, true, '同数组多条删除是合法追加，不该被判 overlap：' + JSON.stringify(preview.writable))
  assert.equal(preview.ops, 3, '三条各自一个指针（同内容也不并成一条）')

  const written = await host.call('card-diff:restore-group', {
    card: CARD, expectedRevision: preview.expectedRevision,
    items: preview.items.map(row => ({ seq: row.seq, path: row.path, item: row.item, expect: row.expect })),
  })
  assert.equal(written.ok, true, JSON.stringify(written))
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 1, '整组仍只写一次')
  assert.deepEqual(host.snapshot(CARD).data.alternate_greetings, ['A', 'B', 'C', 'D'], '三条都补回，顺序按记录')
  ctx.disposeAll()
}))

await check('同内容的两条 removed（数组里重复值）：也要各追加一次，两条都回来', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', tags: ['同', '同', '同'] }))
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { json.data.tags = [] })
  await wait(150)
  const seq = await lastSeq(host)
  const entry = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1)
  const structural = entry.changes.find(change => change.structural === true)
  const removed = (await host.call('card-diff:items', { card: CARD, seq, path: structural.path })).items.filter(item => item.op === 'removed')
  assert.equal(removed.length, 3, '删光三条同值必须记三条')

  const items = removed.map(item => ({ seq, path: structural.path, item }))
  const preview = await host.call('card-diff:preview-group', { card: CARD, items })
  assert.equal(preview.writable.ok, true, '同内容的不同条目不是同一个位置覆盖：' + JSON.stringify(preview.writable))
  assert.equal(preview.ops, 3)

  const written = await host.call('card-diff:restore-group', {
    card: CARD, expectedRevision: preview.expectedRevision,
    items: preview.items.map(row => ({ seq: row.seq, path: row.path, item: row.item, expect: row.expect })),
  })
  assert.equal(written.ok, true, JSON.stringify(written))
  assert.deepEqual(host.snapshot(CARD).data.tags, ['同', '同', '同'], '三条都补回，不因为内容相同就少写一条')
  ctx.disposeAll()
}))

await check('多条追加后身份歧义（重复标识）：仍然零写，不按旧索引猜', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({
    name: '卡',
    extensions: { regex_scripts: [{ id: 'r1', replaceString: '甲' }, { id: 'r2', replaceString: '乙' }] },
  }))
  const ctx = await startPlugin(host)

  // 删掉 r2（留 r1）：这样对齐才有稳定身份可用，记录才是结构性改动。
  await host.mutate(CARD, json => { json.data.extensions.regex_scripts = [{ id: 'r1', replaceString: '甲' }] })
  await wait(150)
  const seq = await lastSeq(host)
  const entry = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1)
  const structural = entry.changes.find(change => change.structural === true)
  assert.ok(structural, '删掉一条对象条目必须是结构改动：' + JSON.stringify(entry.changes.map(change => change.path)))
  const removed = (await host.call('card-diff:items', { card: CARD, seq, path: structural.path })).items.filter(item => item.op === 'removed')
  assert.equal(removed.length, 1)

  // 现在数组里有两条同 id 的 r2：补回 r2 时身份不再唯一，不能猜。
  await host.mutate(CARD, json => {
    json.data.extensions.regex_scripts = [{ id: 'r1', replaceString: '甲' }, { id: 'r2', replaceString: 'x' }, { id: 'r2', replaceString: 'y' }]
  })
  await wait(150)

  const items = removed.map(item => ({ seq, path: structural.path, item }))
  const before = host.snapshot(CARD)
  const preview = await host.call('card-diff:preview-group', { card: CARD, items })
  assert.equal(preview.writable.ok, false, '同一身份已在当前数组里：不许猜要补哪条')
  assert.equal(preview.writable.code, 'ambiguous', JSON.stringify(preview.writable))
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 0)
  assert.deepEqual(host.snapshot(CARD), before)
  ctx.disposeAll()
}))

// --------------------- 缺口 3：整组里混一条 noop

await check('整组混一条已相同：预览如实标 noop、不计入实际写条数，其余正常写回', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: '旧说明', personality: '旧性格' }))
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { json.data.description = '新说明'; json.data.personality = '新性格' })
  await wait(150)
  const seq = await lastSeq(host)

  // 先把 description 单条恢复掉：它现在是 noop，personality 还要写。
  const one = await host.call('card-diff:preview', { card: CARD, seq, path: '/description' })
  const done = await host.call('card-diff:restore', {
    card: CARD, seq, path: '/description', expectedRevision: one.expectedRevision, expect: one.expect,
  })
  assert.equal(done.ok, true, JSON.stringify(done))

  const items = [{ seq, path: '/description' }, { seq, path: '/personality' }]
  const preview = await host.call('card-diff:preview-group', { card: CARD, items })
  assert.equal(preview.writable.ok, true, '混一条已相同不该让整组不可写：' + JSON.stringify(preview.writable))
  assert.equal(preview.count, 1, 'noop 不计入实际写条数：' + preview.count)
  assert.equal(preview.ops, 1)
  assert.equal(preview.items.length, 2, '两条都要列出来，勾了几条就看到几条')
  const byPath = new Map(preview.items.map(row => [row.path, row]))
  assert.equal(byPath.get('/description').action, 'none')
  assert.equal(byPath.get('/description').expect, null, 'noop 没有要写的值，也就不出示已审阅值')
  assert.equal(byPath.get('/personality').action, 'set')

  // 客户端原样回传（含 expect: null 的那条）：仍然成功，其余正常写回。
  const written = await host.call('card-diff:restore-group', {
    card: CARD, expectedRevision: preview.expectedRevision,
    items: preview.items.map(row => ({ seq: row.seq, path: row.path, item: row.item, expect: row.expect })),
  })
  assert.equal(written.ok, true, '把预览原样回传必须成功，不许冒「需要 expect」：' + JSON.stringify(written))
  assert.equal(written.changed, true)
  assert.equal(written.count, 1, '只写回真正需要写的那一条')
  const data = host.snapshot(CARD).data
  assert.equal(data.description, '旧说明')
  assert.equal(data.personality, '旧性格')
  ctx.disposeAll()
}))

await check('全 noop：零写、返回「已相同」，不追加历史、不动 revision', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: '旧说明', personality: '旧性格' }))
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { json.data.description = '新说明'; json.data.personality = '新性格' })
  await wait(150)
  const seq = await lastSeq(host)
  for (const pointer of ['/description', '/personality']) {
    const one = await host.call('card-diff:preview', { card: CARD, seq, path: pointer })
    const done = await host.call('card-diff:restore', {
      card: CARD, seq, path: pointer, expectedRevision: one.expectedRevision, expect: one.expect,
    })
    assert.equal(done.ok, true)
  }

  const before = host.snapshot(CARD)
  const revision = host.revision(CARD)
  const linesBefore = (await logLines(dir)).length
  const writesBefore = host.calls.filter(name => name === 'updateCardRaw').length

  const items = [{ seq, path: '/description' }, { seq, path: '/personality' }]
  const preview = await host.call('card-diff:preview-group', { card: CARD, items })
  assert.equal(preview.writable.ok, true, '全 noop 不是错误状态：' + JSON.stringify(preview.writable))
  assert.equal(preview.writable.code, 'noop')
  assert.equal(preview.count, 0)
  assert.equal(preview.ops, 0)

  const written = await host.call('card-diff:restore-group', {
    card: CARD, expectedRevision: preview.expectedRevision,
    items: preview.items.map(row => ({ seq: row.seq, path: row.path, item: row.item, expect: row.expect })),
  })
  assert.equal(written.ok, true, JSON.stringify(written))
  assert.equal(written.changed, false)
  assert.equal(written.count, 0)
  assert.match(written.message, /无需写入|已经等于目标值/)
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, writesBefore, '全 noop 不写卡')
  assert.equal(host.revision(CARD), revision)
  assert.deepEqual(host.snapshot(CARD), before)
  assert.equal((await logLines(dir)).length, linesBefore, '全 noop 不追加历史')
  ctx.disposeAll()
}))

await check('noop 行不能成为绕过已审阅值保护的口子：真要写的行缺 expect 仍然零写', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', description: '旧说明', personality: '旧性格' }))
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { json.data.description = '新说明'; json.data.personality = '新性格' })
  await wait(150)
  const seq = await lastSeq(host)
  const one = await host.call('card-diff:preview', { card: CARD, seq, path: '/description' })
  await host.call('card-diff:restore', { card: CARD, seq, path: '/description', expectedRevision: one.expectedRevision, expect: one.expect })

  const preview = await host.call('card-diff:preview-group', {
    card: CARD, items: [{ seq, path: '/description' }, { seq, path: '/personality' }],
  })
  const before = host.snapshot(CARD)
  const writesBefore = host.calls.filter(name => name === 'updateCardRaw').length

  // 攻击形态：noop 那条带 expect:null 蒙混，真正要写的 personality 不带 expect。
  const written = await host.call('card-diff:restore-group', {
    card: CARD, expectedRevision: preview.expectedRevision,
    items: [{ seq, path: '/description', expect: null }, { seq, path: '/personality' }],
  })
  assert.equal(written.ok, false, '要写的条目缺 expect 必须挡下：' + JSON.stringify(written))
  assert.equal(written.code, 'unreviewed')
  assert.match(written.message, /已审阅值/)
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, writesBefore, '整组零写')
  assert.deepEqual(host.snapshot(CARD), before, '整组零写')
  ctx.disposeAll()
}))

// --------------------- 缺口 5：256 KB 入参预检

await check('整组确认入参超过 256 KB：预览直接说超限、不提供确认入口，不拆批', scenario(async dir => {
  const host = createFakeHost({ dir })
  const wide = wrap({ name: '卡' })
  // 20 条：键名各 9 KB（真实卡片允许长键）+ 值 4000 字符（内联 expect 而不折叠）。
  // 预览请求只带路径（约 185 KB，宿主收得下），确认要再加 20 份 expect（约 265 KB）——正好越过 256 KB。
  const keys = Array.from({ length: 20 }, (_, index) => 'k' + index + 'x'.repeat(9 * 1024))
  for (const key of keys) wide.data[key] = 'o'.repeat(40) + key.slice(0, 1)
  host.addCard(CARD, wide)
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { for (const key of keys) json.data[key] = 'n'.repeat(4000) })
  await wait(500)
  const seq = await lastSeq(host)
  const items = keys.map(key => ({ seq, path: '/' + key }))

  const preview = await host.call('card-diff:preview-group', { card: CARD, items })
  assert.equal(preview.writable.ok, false, '入参必然超限就不该给确认入口：' + JSON.stringify(preview.writable))
  assert.equal(preview.writable.code, 'too-large')
  assert.match(preview.writable.message, /256 KB/)
  assert.match(preview.writable.message, /不拆成多批/)
  assert.ok(preview.confirmBytes > 256 * 1024, '如实报出预检字节数：' + preview.confirmBytes)
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 0, '超限一条都不写')
  ctx.disposeAll()
}))

await check('入参在临界内（20 × 12.5 KB）：预览放行，确认后一次提交成功', scenario(async dir => {
  const host = createFakeHost({ dir })
  const wide = wrap({ name: '卡' })
  for (let index = 0; index < 20; index += 1) wide.data['f' + index] = 'o'.repeat(12 * 1024) + index
  host.addCard(CARD, wide)
  const ctx = await startPlugin(host)
  await host.mutate(CARD, json => { for (let index = 0; index < 20; index += 1) json.data['f' + index] = 'n' + index })
  await wait(400)
  const seq = await lastSeq(host)
  const items = Array.from({ length: 20 }, (_, index) => ({ seq, path: '/f' + index }))
  const preview = await host.call('card-diff:preview-group', { card: CARD, items })
  assert.equal(preview.writable.ok, true, '临界内应当放行：' + JSON.stringify(preview.writable))
  assert.ok(preview.confirmBytes <= 256 * 1024)
  // 预算里的大值用指纹而不是全文，所以这才是「装得进」的真实原因。
  assert.ok(preview.items.every(row => !('value' in row.expect) || String(row.expect.value).length <= 4096),
    '大值的已审阅证明必须用指纹，不能把全文塞进 expect')

  const written = await host.call('card-diff:restore-group', {
    card: CARD, expectedRevision: preview.expectedRevision,
    items: preview.items.map(row => ({ seq: row.seq, path: row.path, item: row.item, expect: row.expect })),
  })
  assert.equal(written.ok, true, JSON.stringify(written))
  assert.equal(written.ops, 20)
  assert.equal(host.snapshot(CARD).data.f0, 'o'.repeat(12 * 1024) + '0')
  ctx.disposeAll()
}))

await check('结构条目回传用紧凑身份：大条目内容不进 callHost 入参', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', alternate_greetings: ['A'] }))
  const ctx = await startPlugin(host)

  const big = 'D'.repeat(60 * 1024)
  await host.mutate(CARD, json => { json.data.alternate_greetings.push(big) })
  await wait(400)
  const seq = await lastSeq(host)
  const entry = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1)
  const structural = entry.changes.find(change => change.structural === true)
  assert.ok(structural, '大条目必须是结构改动：' + JSON.stringify(entry.changes.map(change => change.path)))
  const added = (await host.call('card-diff:items', { card: CARD, seq, path: structural.path })).items.filter(item => item.op === 'added')
  assert.equal(added.length, 1)

  const preview = await host.call('card-diff:preview-group', { card: CARD, items: [{ seq, path: structural.path, item: added[0] }] })
  assert.equal(preview.writable.ok, true, JSON.stringify(preview.writable))
  const row = preview.items[0]
  assert.deepEqual(row.item, { op: 'added', identity: { kind: 'value' }, indexTo: 1 },
    '回传的条目只带定位字段，不带整段内容：' + JSON.stringify(row.item))
  assert.ok(preview.confirmBytes < 8192, '确认入参不该因为条目内容变大：' + preview.confirmBytes)

  const before = host.snapshot(CARD)
  const written = await host.call('card-diff:restore-group', {
    card: CARD, expectedRevision: preview.expectedRevision,
    items: [{ seq: row.seq, path: row.path, item: row.item, expect: row.expect }],
  })
  assert.equal(written.ok, true, JSON.stringify(written))
  assert.deepEqual(host.snapshot(CARD).data.alternate_greetings, ['A'], '按身份把那条大条目删掉')
  assert.notDeepEqual(host.snapshot(CARD), before)
  ctx.disposeAll()
}))

// --------------------- 缺口 4：全屏层多选 + 统一预览 + 提交（真 client + 假 React）

async function loadClient(tag) {
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?ticket05repair=' + tag) } finally { delete globalThis.window }
  return loaded[0]
}

const flattenTree = tree => {
  if (tree === null || tree === undefined || tree === false || tree === true) return []
  if (Array.isArray(tree)) return tree.flatMap(flattenTree)
  if (typeof tree !== 'object') return [tree]
  return [tree, ...flattenTree(tree.children || [])]
}
const boxesOf = tree => flattenTree(tree)
  .filter(item => item && typeof item === 'object' && item.type === 'input' && item.props?.type === 'checkbox')
  .map(item => item.props)

await check('全屏层：真的有勾选框，勾选后统一预览，确认才发一次条件写', async () => {
  const fake = createReact()
  const loaded = await loadClient('overlay-batch')
  const client = loaded.factory(() => fake.React).__test
  const calls = []
  const ui = {
    apiVersion: 8,
    async callHost(name, args) {
      calls.push([name, args])
      if (name === 'card-diff:compare') {
        return {
          card: args.card, from: { seq: args.from, origin: 'observe' }, to: { seq: args.to, origin: 'observe' },
          changes: [
            { path: '/description', kind: 'changed', group: 'core', from: { present: true, value: '旧说明' }, to: { present: true, value: '新说明' } },
            { path: '/first_mes', kind: 'changed', group: 'core', from: { present: true, value: '旧开场' }, to: { present: true, value: '新开场' } },
          ],
          total: 2, next: null, offset: 0, ratio: 0.1, large: false, complete: true,
          groups: [{ id: 'core', label: '核心字段', count: 2, open: true }],
        }
      }
      if (name === 'card-diff:preview-group') {
        return {
          card: CARD, expectedRevision: 7, limit: 20, count: 2, ops: 2, confirmBytes: 512,
          items: [
            { seq: null, versions: { from: 1, to: 4 }, path: '/description', item: null, action: 'set', located: { path: '/description' }, via: [], note: '', current: { present: true, value: '新说明' }, target: { present: true, value: '旧说明' }, covered: { changes: 1 }, expect: { path: '/description', present: true, value: '新说明' }, writable: { ok: true, code: 'ok', message: '' } },
            { seq: null, versions: { from: 1, to: 4 }, path: '/first_mes', item: null, action: 'set', located: { path: '/first_mes' }, via: [], note: '', current: { present: true, value: '新开场' }, target: { present: true, value: '旧开场' }, covered: { changes: 1 }, expect: { path: '/first_mes', present: true, value: '新开场' }, writable: { ok: true, code: 'ok', message: '' } },
          ],
          writable: { ok: true, code: 'ok', message: '' },
        }
      }
      if (name === 'card-diff:restore-group') {
        return { ok: true, changed: true, action: 'group', revision: 9, count: 2, ops: 2, entry: { seq: 5, at: '2026-11-16T10:00:09.000Z', changes: 2 } }
      }
      throw new Error('未预期的处理器：' + name)
    },
    openOverlay() { return { close() {} } },
  }

  const render = () => fake.render(fake.React.createElement(client.CompareOverlay, { ui, card: CARD, from: 1, to: 4, close: () => {} }), 'ov05r')
  let tree = await render()
  assert.match(textOfTree(tree), /同卡两版并排对比/)

  const boxes = boxesOf(tree)
  assert.equal(boxes.length, 2, '全屏层每一条改动都要有勾选框：' + JSON.stringify(buttonLabels(tree)))
  for (const box of boxes) box.onChange({ target: { checked: true } })
  tree = await render()
  assert.match(textOfTree(tree), /已勾选 2 条/, '全屏层要报勾选数：' + textOfTree(tree).slice(0, 400))

  const previewButton = buttonsOf(tree).find(node => /预览整组恢复/.test(labelOf(node)))
  assert.ok(previewButton, '全屏层必须有统一预览入口：' + JSON.stringify(buttonLabels(tree)))
  await previewButton.props.onClick({})
  tree = await render()
  const text = textOfTree(tree)
  assert.match(text, /实际写 2 条 \/ 2 个指针/)
  assert.match(text, /#1→#4/, '全屏层的条目要标出它来自哪一对版本')
  assert.equal(calls.filter(([name]) => name === 'card-diff:restore-group').length, 0, '确认前不得写')

  const confirm = buttonsOf(tree).find(node => /确认整组恢复/.test(labelOf(node)))
  assert.ok(confirm, '全屏层预览必须给确认入口')
  await confirm.props.onClick({})
  tree = await render()

  const writes = calls.filter(([name]) => name === 'card-diff:restore-group')
  assert.equal(writes.length, 1, '确认后只发一次整组写')
  assert.equal(writes[0][1].expectedRevision, 7)
  assert.deepEqual(writes[0][1].items.map(item => item.path), ['/description', '/first_mes'])
  assert.deepEqual(writes[0][1].items[0].versions, { from: 1, to: 4 }, '写回按同一对版本定位目标值')
  assert.equal(writes[0][1].items[0].seq, undefined, '版本来源的条目不该伪造一个记录序号')
  fake.unmount()
})

await check('侧栏：预览里混一条已相同，客户端原样回传也能成功（noop 行不进确认入参）', async () => {
  const fake = createReact()
  const loaded = await loadClient('panel-noop')
  const client = loaded.factory(() => fake.React).__test
  const calls = []
  const ENTRY = {
    seq: 1, at: '2026-11-16T10:00:01.000Z', notifications: 1, unstable: false, origin: 'observe',
    changesTotal: 2, groups: [{ id: 'core', label: '核心字段', count: 2, open: true }],
    changes: [
      { path: '/description', kind: 'changed', group: 'core', from: { present: true, value: '旧说明' }, to: { present: true, value: '新说明' } },
      { path: '/personality', kind: 'changed', group: 'core', from: { present: true, value: '旧性格' }, to: { present: true, value: '新性格' } },
    ],
  }
  const row = (path, action, extra) => ({
    seq: 1, versions: null, path, item: null, action,
    located: { path }, via: [], note: '',
    current: { present: true, value: '现在' }, target: { present: true, value: '目标' },
    covered: { changes: 1 }, ...extra,
  })
  const ui = {
    apiVersion: 8,
    async callHost(name, args) {
      calls.push([name, args])
      if (name === 'card-diff:overview') return { schemaVersion: 1, lastError: '', cards: [{ card: CARD, name: '卡', baseline: null, entries: 1 }] }
      if (name === 'card-diff:timeline') return { card: CARD, baseline: null, baselineSeq: 0, entries: [ENTRY], gaps: [], badLines: 0, cursor: null, total: 1, readableFrom: 1, replayable: true }
      if (name === 'card-diff:preview-group') {
        return {
          card: CARD, expectedRevision: 7, limit: 20, count: 1, ops: 1, confirmBytes: 300,
          items: [
            row('/description', 'none', { expect: null }),
            row('/personality', 'set', { expect: { path: '/personality', present: true, value: '新性格' } }),
          ],
          writable: { ok: true, code: 'ok', message: '' },
        }
      }
      if (name === 'card-diff:restore-group') {
        return { ok: true, changed: true, action: 'group', revision: 9, count: 1, ops: 1, entry: { seq: 2, at: '2026-11-16T10:00:09.000Z', changes: 1 } }
      }
      throw new Error('未预期的处理器：' + name)
    },
    openOverlay() { return { close() {} } },
  }

  const render = () => fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'session-1' }), 'panel05noop')
  let tree = await render()
  for (const box of boxesOf(tree)) box.onChange({ target: { checked: true } })
  tree = await render()
  await buttonsOf(tree).find(node => /预览整组恢复/.test(labelOf(node))).props.onClick({})
  tree = await render()

  const text = textOfTree(tree)
  assert.match(text, /实际写 1 条 \/ 1 个指针/, 'noop 不占实际写条数：' + text.slice(0, 500))
  assert.match(text, /另 1 条已相同，不写/, '要说清还有一条已相同：' + text.slice(0, 500))
  assert.match(text, /已相同（不写）/, 'noop 行在预览里要单独标注')

  await buttonsOf(tree).find(node => /确认整组恢复/.test(labelOf(node))).props.onClick({})
  tree = await render()

  const writes = calls.filter(([name]) => name === 'card-diff:restore-group')
  assert.equal(writes.length, 1, '确认后发一次整组写')
  assert.deepEqual(writes[0][1].items.map(item => item.path), ['/personality'],
    '确认入参里不能出现 noop 行（它没有已审阅值可出示）：' + JSON.stringify(writes[0][1].items))
  assert.deepEqual(writes[0][1].items[0].expect, { path: '/personality', present: true, value: '新性格' })
  assert.match(textOfTree(tree), /已整组恢复/, '成功后要有明确反馈')
  fake.unmount()
})

await check('侧栏：全部已相同时确认不发写请求，直接给出「没有写入」', async () => {
  const fake = createReact()
  const loaded = await loadClient('panel-allnoop')
  const client = loaded.factory(() => fake.React).__test
  const calls = []
  const ENTRY = {
    seq: 1, at: '2026-11-16T10:00:01.000Z', notifications: 1, unstable: false, origin: 'observe',
    changesTotal: 1, groups: [{ id: 'core', label: '核心字段', count: 1, open: true }],
    changes: [{ path: '/description', kind: 'changed', group: 'core', from: { present: true, value: '旧说明' }, to: { present: true, value: '新说明' } }],
  }
  const ui = {
    apiVersion: 8,
    async callHost(name, args) {
      calls.push([name, args])
      if (name === 'card-diff:overview') return { schemaVersion: 1, lastError: '', cards: [{ card: CARD, name: '卡', baseline: null, entries: 1 }] }
      if (name === 'card-diff:timeline') return { card: CARD, baseline: null, baselineSeq: 0, entries: [ENTRY], gaps: [], badLines: 0, cursor: null, total: 1, readableFrom: 1, replayable: true }
      if (name === 'card-diff:preview-group') {
        return {
          card: CARD, expectedRevision: 7, limit: 20, count: 0, ops: 0, confirmBytes: 200,
          items: [{ seq: 1, versions: null, path: '/description', item: null, action: 'none', located: { path: '/description' }, via: [], note: '', current: { present: true, value: '旧说明' }, target: { present: true, value: '旧说明' }, covered: { changes: 0 }, expect: null, writable: { ok: false, code: 'noop', message: '当前值已经是这条改动的旧值，没有可写的改动' } }],
          writable: { ok: true, code: 'noop', message: '所选条目都已经是目标值：确认不会写任何东西，卡一个字节都不动' },
        }
      }
      if (name === 'card-diff:restore-group') throw new Error('全 noop 不该走到写请求')
      throw new Error('未预期的处理器：' + name)
    },
    openOverlay() { return { close() {} } },
  }

  const render = () => fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'session-1' }), 'panel05allnoop')
  let tree = await render()
  for (const box of boxesOf(tree)) box.onChange({ target: { checked: true } })
  tree = await render()
  await buttonsOf(tree).find(node => /预览整组恢复/.test(labelOf(node))).props.onClick({})
  tree = await render()

  const confirm = buttonsOf(tree).find(node => /确认整组恢复/.test(labelOf(node)))
  assert.ok(confirm, '全 noop 也要有确认入口（确认的是「不需要写」）')
  await confirm.props.onClick({})
  tree = await render()

  assert.equal(calls.filter(([name]) => name === 'card-diff:restore-group').length, 0, '全 noop 不发写请求')
  assert.match(textOfTree(tree), /没有写入/, '要明确说没有写入：' + textOfTree(tree).slice(0, 400))
  fake.unmount()
})

await check('全屏层：超限（256 KB）时只显示清晰原因，不给确认入口', async () => {
  const fake = createReact()
  const loaded = await loadClient('overlay-toolarge')
  const client = loaded.factory(() => fake.React).__test
  const calls = []
  const ui = {
    apiVersion: 8,
    async callHost(name, args) {
      calls.push([name, args])
      if (name === 'card-diff:compare') {
        return {
          card: args.card, from: { seq: args.from, origin: 'observe' }, to: { seq: args.to, origin: 'observe' },
          changes: [{ path: '/description', kind: 'changed', group: 'core', from: { present: true, value: '旧' }, to: { present: true, value: '新' } }],
          total: 1, next: null, offset: 0, ratio: 0, large: false, complete: true,
          groups: [{ id: 'core', label: '核心字段', count: 1, open: true }],
        }
      }
      if (name === 'card-diff:preview-group') {
        return {
          card: CARD, expectedRevision: 7, limit: 20, count: 1, ops: 1, confirmBytes: 300000, argLimit: 262144,
          items: [{ seq: null, versions: { from: 1, to: 4 }, path: '/description', item: null, action: 'set', located: { path: '/description' }, via: [], note: '', current: { present: true, value: '新' }, target: { present: true, value: '旧' }, covered: { changes: 1 }, expect: { path: '/description', present: false }, writable: { ok: true, code: 'ok', message: '' } }],
          writable: { ok: false, code: 'too-large', message: '整组确认入参序列化后 300000 字符，超过宿主 callHost 单次上限 256 KB（262144 字符，plugin-api.js MAX_HANDLER_ARGS）：确认这一步必然被宿主拒绝，所以不提供确认入口。不拆成多批（拆开就不是原子恢复了）——请减少选中条数或先单独恢复其中几条大的。' },
        }
      }
      throw new Error('未预期的处理器：' + name)
    },
    openOverlay() { return { close() {} } },
  }

  const render = () => fake.render(fake.React.createElement(client.CompareOverlay, { ui, card: CARD, from: 1, to: 4, close: () => {} }), 'ov05t')
  let tree = await render()
  for (const box of boxesOf(tree)) box.onChange({ target: { checked: true } })
  tree = await render()
  await buttonsOf(tree).find(node => /预览整组恢复/.test(labelOf(node))).props.onClick({})
  tree = await render()
  const text = textOfTree(tree)
  assert.match(text, /超限/, '必须明确说超限：' + text.slice(0, 500))
  assert.match(text, /256 KB/)
  assert.match(text, /不拆成多批/)
  assert.ok(!buttonsOf(tree).some(node => /确认整组恢复/.test(labelOf(node))), '超限时不得给确认入口')
  assert.equal(calls.filter(([name]) => name === 'card-diff:restore-group').length, 0)
  fake.unmount()
})

// --------------------- 缺口 6：confirmBytes 按真实 BatchRestore 组包（versions 来源）+ 计数口径统一

/** 客户端 BatchRestore.confirm 的真实组包：noop 行不发，versions 行不带 seq。 */
const clientConfirmPayload = (preview, card = CARD) => ({
  card,
  expectedRevision: preview.expectedRevision,
  items: (preview.items || []).filter(row => row.action !== 'none')
    .map(row => ({ ...(row.versions ? { versions: row.versions } : { seq: row.seq }), path: row.path, item: row.item, expect: row.expect })),
})

/** 20 条 versions 来源：值长度 V、键名 6000 字符，把每行撑到接近 256 KB。 */
async function versionsScenario(dir, V) {
  const host = createFakeHost({ dir })
  const data = { name: '卡' }
  const keys = Array.from({ length: 20 }, (_, index) => 'k' + index + 'x'.repeat(6000))
  for (const key of keys) data[key] = 'o'.repeat(V - 1) + 'o'
  host.addCard(CARD, wrap(data))
  const ctx = await startPlugin(host)
  const base = (await host.call('card-diff:timeline', { card: CARD })).baselineSeq ?? 0
  await host.mutate(CARD, json => { for (const key of keys) json.data[key] = 'n'.repeat(V - 1) + 'n' })
  await wait(500)
  const seq = await lastSeq(host)
  return { host, ctx, keys, base, seq }
}

await check('versions 来源：confirmBytes 与客户端真实入参逐字节相同（临界内放行、真确认成功）', scenario(async dir => {
  const { host, ctx, keys, base, seq } = await versionsScenario(dir, 100)
  const items = keys.map(key => ({ versions: { from: base, to: seq }, path: '/' + key }))
  const preview = await host.call('card-diff:preview-group', { card: CARD, items })
  assert.equal(preview.writable.ok, true, JSON.stringify(preview.writable))
  const payload = clientConfirmPayload(preview)
  assert.equal(preview.confirmBytes, JSON.stringify(payload).length,
    'versions 行必须按 {versions,path,item,expect} 组包，不能拿 seq:null 冒充')

  const written = await host.call('card-diff:restore-group', payload)
  assert.equal(written.ok, true, JSON.stringify(written))
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 1)
  ctx.disposeAll()
}))

await check('versions 来源：262144 临界外不给确认入口（不再出现宿主原始 256 KB 报错）', scenario(async dir => {
  const { host, ctx, keys, base, seq } = await versionsScenario(dir, 1011)
  const items = keys.map(key => ({ versions: { from: base, to: seq }, path: '/' + key }))
  const preview = await host.call('card-diff:preview-group', { card: CARD, items })
  const payload = clientConfirmPayload(preview)
  assert.equal(preview.confirmBytes, JSON.stringify(payload).length, '预览尺子必须与真实入参同一把')
  assert.ok(preview.confirmBytes > 256 * 1024, '这条用例本身要落在超限一侧：' + preview.confirmBytes)
  assert.equal(preview.writable.ok, false, '超限就不该给确认入口：' + JSON.stringify(preview.writable))
  assert.equal(preview.writable.code, 'too-large')
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 0)
  ctx.disposeAll()
}))

await check('真客户端 + 真处理器：versions 超限时全屏层只报超限、零写请求', scenario(async dir => {
  const { host, ctx, keys, base, seq } = await versionsScenario(dir, 1011)
  const fake = createReact()
  const loaded = await loadClient('overlay-real-too-large')
  const client = loaded.factory(() => fake.React).__test
  const names = []
  const ui = {
    apiVersion: 8,
    async callHost(name, args) { names.push(name); return await host.call(name, args) },
    openOverlay() { return { close() {} } },
  }
  const render = () => fake.render(fake.React.createElement(client.CompareOverlay, { ui, card: CARD, from: base, to: seq, close: () => {} }), 'ov05realbig')
  let tree = await render()
  // 非核心组默认折叠，勾选框在折叠里；先按界面上的方式展开它。
  const groupHead = buttonsOf(tree).find(node => /其他字段/.test(labelOf(node)))
  assert.ok(groupHead, '要有可展开的分组：' + textOfTree(tree).slice(0, 300))
  await groupHead.props.onClick({})
  tree = await render()
  const boxes = boxesOf(tree)
  assert.equal(boxes.length, 20, '20 条改动 = 20 个勾选框：' + textOfTree(tree).slice(0, 300))
  for (const box of boxes) box.onChange({ target: { checked: true } })
  tree = await render()
  await buttonsOf(tree).find(node => /预览整组恢复/.test(labelOf(node))).props.onClick({})
  tree = await render()

  const text = textOfTree(tree)
  assert.match(text, /超限/, text.slice(0, 600))
  assert.match(text, /256 KB/)
  assert.ok(!buttonsOf(tree).some(node => /确认整组恢复/.test(labelOf(node))), '超限时全屏层不得给确认入口')
  assert.equal(names.filter(name => name === 'card-diff:restore-group').length, 0, '超限时一个写请求都不发')
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 0)
  assert.ok(keys.every(key => host.snapshot(CARD).data[key].startsWith('n')), '卡一个字节不动')
  fake.unmount()
  ctx.disposeAll()
}))

await check('父 delete + 子 delete 去重：preview/成功/历史三处 count 都按实际写条数', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', other: 'o' }))
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { json.data.ext = { deep: { leaf: 1 } } })
  await wait(250)
  const seqParent = await lastSeq(host)
  await host.mutate(CARD, json => { json.data.ext.deep.extra = 2 })
  await wait(250)
  const seqChild = await lastSeq(host)
  assert.notEqual(seqParent, seqChild)

  const items = [{ seq: seqParent, path: '/ext' }, { seq: seqChild, path: '/ext/deep/extra' }]
  const preview = await host.call('card-diff:preview-group', { card: CARD, items })
  assert.equal(preview.writable.ok, true, JSON.stringify(preview.writable))

  const written = await host.call('card-diff:restore-group', clientConfirmPayload(preview))
  assert.equal(written.ok, true, JSON.stringify(written))
  assert.equal(written.changed, true)
  assert.equal(preview.count, 1, '子删除被父删除吞掉，实际只写 1 条：' + preview.count)
  assert.equal(written.count, preview.count, '成功回执必须与预览同一口径：' + written.count + ' vs ' + preview.count)
  assert.equal(written.ops, 1, '一个指针一次写')
  assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 1)

  const entry = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1)
  assert.equal(entry.origin, 'restore')
  assert.equal(entry.restore.count, preview.count, '历史记录也只记实际写的那条：' + entry.restore.count)
  assert.deepEqual(entry.restore.items.map(item => item.path), ['/ext'])
  assert.equal(host.snapshot(CARD).data.ext, undefined, '整棵子树真的删掉了')
  ctx.disposeAll()
}))

function buttonLabels(tree) { return buttonsOf(tree).map(labelOf) }

console.log('\n票 05 修复回归')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)

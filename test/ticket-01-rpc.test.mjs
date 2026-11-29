// 票 01 传输层回归：历史查询必须能在真实 host RPC 限额下完整读出。
// 限额来自已安装源码 plugin-api.js:26-27,1375,1382：参数 ≤ 256 KB，返回值 ≤ 4 MB。
// 接缝不变：真实 apply + 假 ctx.tavern + 注册的 handle 处理器；断言全走外部返回与可读性。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createFakeHost } from './fake-tavern.mjs'
import { apply as pluginApply } from '../lib/index.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MAX_RESULT = 4 * 1024 * 1024
const MAX_ARGS = 256 * 1024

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
  await pluginApply(ctx, { dataDir: host.dir, notifyWindowMs: 20, checkpointEvery: 2, ...config })
  return ctx
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

function scenario(body) {
  return async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-rpc-'))
    try { await body(dir) } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

const CARD = '/cards/big.json'
const baseCard = (overrides = {}) => ({
  spec: 'chara_card_v2', spec_version: '2.0',
  data: { name: '大卡', description: '旧说明', first_mes: '旧开场', ...overrides },
})

// 宿主用 JSON.stringify(...).length 量体积，所以夹具按「字符数」说话。
const chars = (seed, count) => seed.repeat(Math.ceil(count / seed.length)).slice(0, count)

/** 翻完所有分页；每一页都必须能过 fake host 的 4 MB 判定。 */
async function readPages(host, card, extra = {}) {
  const pages = []
  let cursor = undefined
  for (let guard = 0; guard < 500; guard += 1) {
    const page = await host.call('card-diff:timeline', { card, cursor, ...extra })
    pages.push(page)
    if (!page.cursor) return pages
    cursor = page.cursor
  }
  throw new Error('分页没有收敛：可能 cursor 不前进')
}

/** 按需把被折叠的大值完整读回来（分块），不接受「读不到」。 */
async function readValue(host, card, change, side) {
  const sideInfo = change[side]
  assert.equal(sideInfo.present, true, side + ' 侧应存在')
  assert.ok(Number.isFinite(sideInfo.omitted), side + ' 侧应标注被折叠的字节数：' + JSON.stringify(sideInfo).slice(0, 120))
  let offset = 0
  let text = ''
  for (let guard = 0; guard < 500; guard += 1) {
    const chunk = await host.call('card-diff:value', { card, seq: change.seq, path: change.path, side, offset })
    assert.equal(chunk.present, true, '大值必须读得到')
    text += chunk.text
    if (chunk.next === null || chunk.next === undefined) {
      assert.equal(text.length, sideInfo.omitted, '分块拼回来必须与折叠时标注的长度一致')
      return text
    }
    assert.ok(chunk.next > offset, 'next 必须前进')
    offset = chunk.next
  }
  throw new Error('大值分块没有收敛')
}

// ------------------------------------------------- 单条 1.4 MB 字段可完整读回

await check('单条 1.4 MB 字段：查询不超 4 MB，且分块可完整读回', scenario(async dir => {
  const before = chars('旧', 1_400_000)
  const after = chars('新', 1_400_000)
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard({ description: before }))
  const ctx = await startPlugin(host)

  await host.setField(CARD, '/data/description', after)
  await wait(120)

  const pages = await readPages(host, CARD)
  const entries = pages.flatMap(page => page.entries)
  assert.equal(entries.length, 1, '必须能看到这一条记录，不能因为值大就消失')
  const change = { ...entries[0].changes.find(item => item.path === '/description'), seq: entries[0].seq }
  assert.ok(change, '必须出现 /description 改动行')
  assert.equal(change.kind, 'changed')

  assert.equal(await readValue(host, CARD, change, 'to'), after)
  assert.equal(await readValue(host, CARD, change, 'from'), before)
  assert.ok(host.maxResult <= MAX_RESULT, '任何一次返回都不能超过 4 MB')
  ctx.disposeAll()
}))

// ------------------------------------------- 一轮内 3 个 1.4 MB 字段（> 4 MB）

await check('一轮 3 个 1.4 MB 字段：单页仍在限额内，三个值都能读回', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host, { notifyWindowMs: 500 })

  const big = seed => chars(seed, 1_400_000)
  await host.setField(CARD, '/data/description', big('一'))
  await host.setField(CARD, '/data/first_mes', big('二'))
  await host.setField(CARD, '/data/personality', big('三'))
  await wait(650)

  const pages = await readPages(host, CARD)
  const entries = pages.flatMap(page => page.entries)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].changes.length, 3)
  const byPath = new Map(entries[0].changes.map(item => [item.path, { ...item, seq: entries[0].seq }]))
  for (const [pointer, seed] of [['/description', '一'], ['/first_mes', '二'], ['/personality', '三']]) {
    assert.equal(await readValue(host, CARD, byPath.get(pointer), 'to'), big(seed), pointer + ' 必须能完整读回')
  }
  assert.ok(host.maxResult <= MAX_RESULT)
  ctx.disposeAll()
}))

// ---------------------------------------------- 200 KB × 15 轮（累计 > 4 MB）

await check('200 KB 字段 15 轮：全部记录逐页可见且每个旧新值可完整读回', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  const rounds = 15
  const texts = []
  for (let index = 0; index < rounds; index += 1) {
    // 每轮换一个种子，避免相邻轮被当成同值 no-op。
    texts.push(String.fromCharCode(0x4e00 + index) + chars('轮', 200_000 - 1))
    await host.setField(CARD, '/data/description', texts[index])
    await wait(60)
  }

  const pages = await readPages(host, CARD, { maxBytes: 600 * 1024 })
  const entries = pages.flatMap(page => page.entries)
  assert.equal(entries.length, rounds, '15 条记录一条都不能丢：拿到 ' + entries.length)
  assert.deepEqual(entries.map(entry => entry.seq), [...entries.map(entry => entry.seq)].sort((a, b) => a - b))
  const seqs = new Set()
  for (const entry of entries) {
    assert.equal(entry.changes.length, 1, '#' + entry.seq + ' 只应有一条改动')
    seqs.add(entry.seq)
    const change = { ...entry.changes[0], seq: entry.seq }
    assert.equal(await readValue(host, CARD, change, 'to'), texts[entry.seq - 1], '#' + entry.seq + ' 的新值必须完整')
  }
  assert.equal(seqs.size, rounds)
  // 单侧超阈值后只回长度标记，条目本身很小，所以一页装下全部是对的；关键是内容还能读回。
  for (const page of pages) assert.ok(JSON.stringify(page).length <= MAX_RESULT)
  assert.ok(host.maxResult <= MAX_RESULT)
  ctx.disposeAll()
}))

// -------------------------------------------------- 分页完整性（小页预算）

await check('分页完整：小预算下逐页取回每条记录的每条改动，不重不漏', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  const rounds = 30
  const per = 20_000
  const texts = []
  for (let index = 0; index < rounds; index += 1) {
    texts.push(String.fromCharCode(0x4e00 + index) + chars('页', per - 1))
    await host.setField(CARD, '/data/description', texts[index])
    await wait(40)
  }

  const full = await readPages(host, CARD)
  const inline = full.flatMap(page => page.entries)
  assert.equal(inline.length, rounds)
  // 未超单侧折叠阈值的值必须原样可读，不能被无理由折叠。
  for (const entry of inline) {
    const change = entry.changes[0]
    assert.equal(change.to.present, true)
    assert.equal(change.to.omitted, undefined, '#' + entry.seq + ' 的小值不应被折叠')
    assert.equal(change.to.value, texts[entry.seq - 1])
  }

  const paged = await readPages(host, CARD, { maxBytes: 60 * 1024 })
  const seqs = paged.flatMap(page => page.entries).map(entry => entry.seq)
  const sorted = [...seqs].sort((a, b) => a - b)
  assert.deepEqual(sorted, [...Array(rounds)].map((_, index) => index + 1), '分页必须不重、不漏')
  // 分页从最新往回翻：页内递增，页与页之间接得上。
  for (const page of paged) {
    const own = page.entries.map(entry => entry.seq)
    assert.deepEqual(own, [...own].sort((a, b) => a - b), '页内必须递增')
  }
  for (let index = 0; index + 1 < paged.length; index += 1) {
    const older = paged[index + 1].entries.at(-1)?.seq
    assert.equal(older, paged[index].entries[0].seq - 1, '相邻页必须首尾相接')
  }
  assert.ok(paged.length > full.length, '更小的预算必须带来更多页数：' + paged.length + ' vs ' + full.length)
  assert.equal(paged[0].entries.at(-1).seq, rounds, '第一页从最新一条开始')
  for (const page of paged) assert.ok(JSON.stringify(page).length <= MAX_RESULT)
  assert.ok(host.maxResult <= MAX_RESULT)
  ctx.disposeAll()
}))

// ------------------------------------------------ 参数面：查询参数本身远小于 256 KB

await check('查询参数保持在 256 KB 内，且大值不随查询参数传递', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  for (let index = 0; index < 8; index += 1) {
    await host.setField(CARD, '/data/description', String.fromCharCode(0x4e00 + index) + chars('参', 150_000))
    await wait(40)
  }
  const pages = await readPages(host, CARD)
  for (const page of pages) {
    const args = { card: CARD, cursor: page.cursor }
    assert.ok(JSON.stringify(args).length < MAX_ARGS, '分页游标不得把正文带进参数')
    assert.ok(String(page.cursor ?? '').length < 64, '游标必须是不透明的短串')
  }
  ctx.disposeAll()
}))

// ------------------------------- 单条内改动极多：整条二次折叠，仍可逐值读回

await check('单条 300 处改动（约 19 MB）：整条折叠后仍能出现在页里并逐值读回', scenario(async dir => {
  const host = createFakeHost({ dir })
  const big = 'x'.repeat(64 * 1024)
  const entries = Array.from({ length: 300 }, (_, index) => ({ id: 'e' + index, content: big }))
  host.addCard(CARD, baseCard({ world: entries }))
  const ctx = await startPlugin(host)

  await host.mutate(CARD, json => { for (const item of json.data.world) item.content = 'y' + item.content.slice(1) })
  await wait(150)

  const pages = await readPages(host, CARD)
  const found = pages.flatMap(page => page.entries)
  assert.equal(found.length, 1, '超大单条记录不能因为体积被隐藏')
  assert.equal(found[0].changes.length, 300, '改动条数必须如实保留')
  assert.ok(host.maxResult <= MAX_RESULT)

  const probe = { ...found[0].changes[0], seq: found[0].seq }
  const text = await readValue(host, CARD, probe, 'to')
  assert.equal(text.length, 64 * 1024)
  assert.equal(text[0], 'y')
  ctx.disposeAll()
}))

// ------------------------------------------------------- overview 同类核对

await check('overview 不内联正文：多卡 + 大卡时仍在 4 MB 内', scenario(async dir => {
  const host = createFakeHost({ dir })
  const cards = []
  for (let index = 0; index < 40; index += 1) {
    const id = '/cards/c' + index + '.json'
    cards.push(id)
    host.addCard(id, baseCard({ name: '卡' + index, description: chars('基', 2_000) }))
  }
  host.addCard(CARD, baseCard({ description: chars('巨', 1_400_000) }))
  const ctx = await startPlugin(host)

  await host.setField(CARD, '/data/description', chars('改', 1_400_000))
  await wait(120)

  const overview = await host.call('card-diff:overview')
  assert.equal(overview.cards.length, 41)
  const own = overview.cards.find(item => item.card === CARD)
  assert.equal(own.entries, 1)
  assert.ok(host.maxResult <= MAX_RESULT, 'overview 返回不能超过 4 MB')
  // 摘要只带计数，不能把 1.4 MB 正文顺带返回。
  for (const card of overview.cards) {
    for (const recent of card.recent || []) {
      assert.equal(typeof recent.changes, 'number')
      assert.equal(recent.value, undefined)
    }
  }
  ctx.disposeAll()
}))

// ---------------------------------- 浏览器侧：折叠标记不得冒充完整值

await check('浏览器展示：折叠的一侧只报长度，不打印被截断值与伪造全文', async () => {
  const source = await readFile(path.join(root, 'lib/client.js'), 'utf8')
  const loaded = []
  const fakeRequire = name => {
    if (name !== 'react') throw new Error('未预期的依赖：' + name)
    return {
      createElement: (type, props, ...children) => ({ type, props, children }),
      useCallback: fn => fn, useEffect: () => {}, useState: value => [value, () => {}],
    }
  }
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try {
    await import(pathToFileURL(path.join(root, 'lib/client.js')).href)
  } finally {
    delete globalThis.window
  }
  assert.equal(loaded.length, 1)
  const exports = loaded[0].factory(fakeRequire)
  assert.equal(exports.name, 'dsh-tavern-card-diff')
  assert.equal(source.includes('omitted'), true, '浏览器侧必须认得折叠标记')
  const { describe } = exports.__test
  assert.equal(describe({ present: true, omitted: 1_400_000 }), '（1400000 字符，点开读取）')
  assert.equal(describe({ present: false }), '（不存在）')
  assert.equal(describe({ present: true, value: '短值' }), '短值')
  assert.equal(describe({ present: true, value: '' }), '（空文本）')
})

console.log('\n票 01 传输层回归（RPC 256 KB / 4 MB）')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)

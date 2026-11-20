// 票 01 自动化检查。唯一宿主接缝：真实 apply + 假 ctx.tavern + 注册的 handle 处理器。
// 失败以非零退出码结束；不引入测试框架。
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { mock } from 'node:test'

import { createFakeHost } from './fake-tavern.mjs'
import { apply as pluginApply, name as pluginName, inject as pluginInject } from '../lib/index.mjs'
import { buildZip, RUNTIME_FILES } from '../scripts/pack.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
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

// 每个场景一个隔离数据区。
function scenario(body) {
  return async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-'))
    try { await body(dir) } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

const baseCard = (overrides = {}) => ({
  spec: 'chara_card_v2', spec_version: '2.0',
  data: { name: '测试角色', description: '旧说明', first_mes: '旧开场', alternate_greetings: ['a', 'b'], ...overrides },
})

// 卡片包裹层要能兼容：路径按卡片正文（data）计算。
const CARD = '/cards/a.json'

async function readEntries(dir) {
  const entries = []
  let shards = []
  try { shards = await readdir(path.join(dir, 'history'), { withFileTypes: true }) } catch { return entries }
  for (const shard of shards) {
    if (!shard.isDirectory()) continue
    let text = ''
    try { text = await readFile(path.join(dir, 'history', shard.name, 'log.jsonl'), 'utf8') } catch { continue }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      const record = JSON.parse(line)
      if (record.type === 'entry') entries.push(record)
    }
  }
  return entries.sort((a, b) => a.seq - b.seq)
}

// -------------------------------------------------------------- 身份与 ZIP

await check('身份与双侧入口构成可识别 ZIP', async () => {
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'dsh-tavern-card-diff')
  assert.equal(pluginName, pkg.name)
  assert.match(String(pkg.version), /^\d+\.\d+\.\d+/, '需要有效版本号')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.exports['.'], './lib/index.mjs')
  assert.equal(pkg.exports['./client'], './lib/client.js')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.deepEqual(pluginInject, ['tavern'])
  assert.equal(Object.keys(pkg.dependencies || {}).length, 0, '不得有运行时外部依赖')
  assert.match(await readFile(path.join(root, 'cordis.patch.yml'), 'utf8'), /id: dsh-tavern-card-diff/)

  const client = await readFile(path.join(root, 'lib/client.js'), 'utf8')
  assert.match(client, /__ModuleLoader__\.load\(/, '浏览器半边必须自行向模块加载器注册')
  assert.match(client, /id: 'dsh-tavern-card-diff'/)
  assert.match(client, /exports\.name = 'dsh-tavern-card-diff'/)

  const bytes = await buildZip()
  const central = readCentralDirectory(bytes)
  const names = central.map(entry => entry.name)
  for (const file of RUNTIME_FILES) assert.ok(names.includes(file), 'ZIP 缺少运行文件 ' + file)
  assert.ok(!names.some(name => /^(test|scripts|node_modules)\//.test(name)), 'ZIP 混入了开发文件')
  assert.equal(names.filter(name => name === 'package.json').length, 1)
  for (const entry of central) {
    const disk = await readFile(path.join(root, entry.name))
    assert.equal(entry.size, disk.length, entry.name + ' 大小不一致')
    assert.equal(entry.crc, zlib.crc32(disk), entry.name + ' CRC 不一致')
  }
})

// ---------------------------------------------- 基线、字段路径与存在性区分

await check('先采集成功基线，再记录变更；旧新值与缺失/null 正确', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  const initial = await host.call('card-diff:overview')
  assert.equal(initial.cards.length, 1)
  assert.equal(initial.cards[0].baseline.origin, 'first-capture', '启动时应采集首份基线')
  assert.equal(initial.cards[0].baseline.revision, 0)
  assert.equal(initial.cards[0].entries, 0)

  await host.setField(CARD, '/data/description', '新说明')
  await host.setField(CARD, '/data/first_mes', null)
  await host.setField(CARD, '/data/alternate_greetings/1', 'B')
  await host.mutate(CARD, json => { delete json.data.name })
  await wait(120)

  const timeline = await host.call('card-diff:timeline', { card: CARD })
  assert.equal(timeline.entries.length, 1)
  const entry = timeline.entries[0]
  assert.equal(entry.notifications, 4, '窗口内 4 次写入合并为一条记录，次数如实记录')
  const byPath = new Map(entry.changes.map(change => [change.path, change]))

  const description = byPath.get('/description')
  assert.equal(description.kind, 'changed')
  assert.equal(description.group, 'core')
  assert.equal(description.from.value, '旧说明')
  assert.equal(description.to.value, '新说明')

  const firstMes = byPath.get('/first_mes')
  assert.equal(firstMes.to.present, true, 'null 是值，不是缺失')
  assert.equal(firstMes.to.value, null)

  const greeting = byPath.get('/alternate_greetings/1')
  assert.equal(greeting.from.value, 'b')
  assert.equal(greeting.to.value, 'B')

  const removed = byPath.get('/name')
  assert.equal(removed.kind, 'removed')
  assert.equal(removed.to.present, false, '删除必须与 null 区分')
  assert.equal(removed.from.value, '测试角色')
  assert.equal(byPath.size, 4, '不应多出无关路径：' + [...byPath.keys()].join(','))

  // 手动设基线：来源标注为 manual，且不清空历史。
  const manual = await host.call('card-diff:baseline', { card: CARD })
  assert.equal(manual.origin, 'manual')
  assert.equal((await host.call('card-diff:timeline', { card: CARD })).entries.length, 1)
  ctx.disposeAll()
}))

// ------------------------------------------- 合并窗口、通知次数、读前冲刷

await check('滑动窗口合并、通知次数、读前冲刷、连续采集不倒序不重复', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host, { notifyWindowMs: 300 })

  await host.setField(CARD, '/data/description', '第一改')
  await host.setField(CARD, '/data/first_mes', '第二改')
  await host.setField(CARD, '/data/alternate_greetings/0', '第三改')
  await wait(120)

  let timeline = await host.call('card-diff:timeline', { card: CARD })
  assert.equal(timeline.entries.length, 1)
  assert.equal(timeline.entries[0].notifications, 3)
  assert.equal(timeline.entries[0].changes.length, 3)

  // 读前冲刷：窗口没过就查，必须先落盘再返回。
  await host.setField(CARD, '/data/description', '未等窗口')
  timeline = await host.call('card-diff:timeline', { card: CARD })
  assert.equal(timeline.entries.length, 2, '读前冲刷必须提前合并边界')
  assert.equal(timeline.entries[1].notifications, 1)
  assert.equal(timeline.entries[1].changes[0].to.value, '未等窗口')

  await host.setField(CARD, '/data/description', '第四改')
  await wait(80)
  await host.setField(CARD, '/data/description', '第五改')
  await wait(120)
  timeline = await host.call('card-diff:timeline', { card: CARD })
  const seqs = timeline.entries.map(entry => entry.seq)
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), '序号必须递增')
  assert.equal(new Set(seqs).size, seqs.length, '不得重复追加')
  assert.equal(timeline.entries.length, 4)
  assert.deepEqual(timeline.entries.slice(2).map(e => [e.changes[0].from.value, e.changes[0].to.value]),
    [['未等窗口', '第四改'], ['第四改', '第五改']])
  ctx.disposeAll()
}))

// ---------------------------------------------------- 下一版保存与采集分组验收

const entry = (id, content, keys = ['旧词']) => ({ id, name: id, content, keys: keys })
const bookCard = () => baseCard({ character_book: { entries: ['甲', '乙', '丙'].map(id => entry(id, '旧正文')) } })
const history = async host => (await host.call('card-diff:timeline', { card: CARD })).entries

async function saveBook(host, index, patch) {
  const raw = await host.tavern.readCardRaw({ card: CARD })
  Object.assign(raw.data.character_book.entries[index], patch)
  // 公开保存接口允许整体保存 data，不允许写世界书的条目级指针。
  return host.tavern.updateCardRaw({ card: CARD, operations: [{ op: 'set', path: '/data', value: raw.data }] })
}

const values = change => [change.path, change.from.value, change.to.value]

await check('世界书不同条目增删同窗，新增条目再改必须分窗', scenario(async dir => {
  const host = createFakeHost({ dir }).addCard(CARD, bookCard())
  const ctx = await startPlugin(host, { notifyWindowMs: 30_000 })
  try {
    await host.mutate(CARD, raw => raw.data.character_book.entries.unshift(entry('丁', '初稿')))
    await host.mutate(CARD, raw => raw.data.character_book.entries.push(entry('戊', '初稿')))
    await host.mutate(CARD, raw => raw.data.character_book.entries.splice(1, 1))
    await saveBook(host, 0, { content: '定稿' })
    const records = await history(host)
    assert.deepEqual(records.map(row => row.notifications), [3, 1])
    assert.deepEqual(records[1].changes.map(values), [['/character_book/entries/0/content', '初稿', '定稿']])
  } finally { ctx.disposeAll() }
}))

await check('官方保存：同一条目的正文和触发词分别记录可靠的前后值', scenario(async dir => {
  const host = createFakeHost({ dir }).addCard(CARD, bookCard())
  const ctx = await startPlugin(host, { notifyWindowMs: 30_000 })
  try {
    await saveBook(host, 0, { content: '新正文' })
    await saveBook(host, 0, { keys: ['新词'] })
    const records = await history(host)
    assert.deepEqual(records.map(record => record.changes.map(values)), [
      [['/character_book/entries/0/content', '旧正文', '新正文']],
      [['/character_book/entries/0/keys/0', '旧词', '新词']],
    ])
    await saveBook(host, 0, { keys: ['再改词'] })
    const after = await history(host)
    assert.equal(after.length, 3)
    assert.deepEqual(after.slice(0, 2), records, '后续保存不得改写已落盘历史')
  } finally { ctx.disposeAll() }
}))

await check('官方保存：缺失中间快照时只记录实际观察到的前后值', scenario(async dir => {
  const host = createFakeHost({ dir }).addCard(CARD, bookCard())
  const ctx = await startPlugin(host, { notifyWindowMs: 30_000 })
  try {
    await host.silentField(CARD, '/data/character_book/entries/0/content', '未采到的正文')
    await saveBook(host, 0, { content: '最终正文', keys: ['最终词'] })
    assert.deepEqual((await history(host)).map(record => record.changes.map(values)), [[
      ['/character_book/entries/0/content', '旧正文', '最终正文'],
      ['/character_book/entries/0/keys/0', '旧词', '最终词'],
    ]])
  } finally { ctx.disposeAll() }
}))

await check('官方保存：0/25/50 秒合并，重复通知和同值保存不续窗', scenario(async dir => {
  const host = createFakeHost({ dir }).addCard(CARD, bookCard())
  const ctx = await startPlugin(host, { notifyWindowMs: 30_000 })
  const clock = mock.method(performance, 'now', () => elapsed)
  let elapsed = 0
  mock.timers.enable({ apis: ['setTimeout'] })
  const advance = ms => { elapsed += ms; mock.timers.tick(ms) }
  const count = async () => (await host.call('card-diff:overview')).cards[0].entries
  try {
    await saveBook(host, 0, { content: '甲正文' })
    advance(25_000)
    await saveBook(host, 1, { content: '乙正文' })
    advance(25_000)
    await saveBook(host, 2, { content: '丙正文' })
    advance(29_999)
    await host.repeatNotification(CARD)
    await saveBook(host, 2, { content: '丙正文' })
    assert.equal(await count(), 0, '静默期满前不能结算')
    advance(2)
    // 定时器已触发，等待异步历史写入；这里不能用会提前结算的 timeline。
    mock.timers.reset()
    for (let i = 0; i < 100 && await count() === 0; i++) await wait(10)
    assert.equal(await count(), 1, '重复通知和同值保存不得推迟原定结算')
    await saveBook(host, 0, { keys: ['到期后新词'] })
    assert.deepEqual((await history(host)).map(record => record.changes.map(values)), [
      [
        ['/character_book/entries/0/content', '旧正文', '甲正文'],
        ['/character_book/entries/1/content', '旧正文', '乙正文'],
        ['/character_book/entries/2/content', '旧正文', '丙正文'],
      ],
      [['/character_book/entries/0/keys/0', '旧词', '到期后新词']],
    ])
    await host.repeatNotification(CARD)
    await saveBook(host, 0, { keys: ['到期后新词'] })
    assert.equal((await history(host)).length, 2, '无变化不得产生独立历史')
  } finally {
    ctx.disposeAll()
    mock.timers.reset()
    clock.mock.restore()
  }
}))

// ---------------------------------------------------- 采集间隔 / 版本不一致

await check('采集前后版本令牌不一致时重读一次，仍不一致标缺口', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  // 读卡期间外部又在写：模拟两次都读不到稳定版本。
  let stolen = 0
  host.hooks.afterRead = async card => {
    if (card !== CARD) return
    stolen += 1
    await host.silentField(card, '/data/first_mes', '并发写' + stolen)
  }
  await host.setField(CARD, '/data/description', '改过')
  await wait(150)

  const timeline = await host.call('card-diff:timeline', { card: CARD })
  assert.equal(timeline.entries.length, 1)
  assert.equal(timeline.entries[0].unstable, true, '重读仍不一致必须标出采集间隔')
  assert.ok(timeline.gaps.length >= 1, '缺口要能在查询里看到')
  ctx.disposeAll()
}))

// ------------------------------------------------------ 分片持久化与重启

await check('分片历史与轻量索引落盘，重启读回并继续对比', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  let ctx = await startPlugin(host)
  for (const text of ['改一', '改二', '改三']) {
    await host.setField(CARD, '/data/description', text)
    await wait(80)
  }
  assert.equal((await host.call('card-diff:timeline', { card: CARD })).entries.length, 3)
  ctx.disposeAll()

  const index = JSON.parse(await readFile(host.indexPath(), 'utf8'))
  // 格式版本是外契约的一部分：改动它必须同时改这条断言（票 09 把它从 1 推到 2）。
  assert.equal(index.schemaVersion, 2, '索引必须声明当前格式版本')
  assert.ok(index.cards[CARD].entries.length >= 1, '索引要保留最近条目摘要')
  assert.ok(index.cards[CARD].entries.length <= 5, '索引只留最近 5 条摘要')

  // 同数据区、新实例：历史重建，检查点已写入。
  const restarted = createFakeHost({ dir })
  restarted.addCard(CARD, host.snapshot(CARD))
  ctx = await startPlugin(restarted)
  const after = await restarted.call('card-diff:timeline', { card: CARD })
  assert.deepEqual(after.entries.map(entry => entry.changes[0].to.value), ['改一', '改二', '改三'])
  const log = await readFile(path.join(dir, 'history', (await readdir(path.join(dir, 'history')))[0], 'log.jsonl'), 'utf8')
  assert.ok((await readEntries(dir)).length === 3)
  assert.match(log, /"type":"checkpoint"/, '每 checkpointEvery 条要写检查点')

  // 重启后基线从磁盘重放：下一次改动只对比新状态。
  await restarted.setField(CARD, '/data/first_mes', '重启后再改')
  await wait(120)
  const later = await restarted.call('card-diff:timeline', { card: CARD })
  assert.equal(later.entries.length, 4)
  assert.deepEqual(later.entries[3].changes.map(change => change.path), ['/first_mes'])
  ctx.disposeAll()
}))

// -------------------------------------------------------------- 错误可见

await check('索引写失败错误可见，不污染已落盘历史', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)
  host.failIndexSave = true
  await host.setField(CARD, '/data/description', '写索引会失败')
  await wait(120)

  const overview = await host.call('card-diff:overview')
  assert.ok(overview.lastError, '索引写失败必须能在查询里看到')
  assert.equal((await host.call('card-diff:timeline', { card: CARD })).entries.length, 1, '索引失败不应丢掉分片记录')

  host.failIndexSave = false
  await host.setField(CARD, '/data/description', '恢复后继续')
  await wait(120)
  assert.equal((await host.call('card-diff:timeline', { card: CARD })).entries.length, 2)
  assert.equal((await host.call('card-diff:overview')).lastError, '', '成功一次后错误清除')
  ctx.disposeAll()
}))

// ------------------------------------------------- 停用边界与零上下文成本

await check('停用释放回调与计时器，不注册模型工具或提示词', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  const ctx = await startPlugin(host)

  await host.setField(CARD, '/data/description', '停用前未落盘的改动')
  ctx.disposeAll()
  assert.equal(host.notifyCount(), 0, '停用后必须取消卡变更订阅')
  assert.equal(host.handlerCount(), 0, '停用后必须撤销处理器')
  await wait(120)
  assert.equal((await readEntries(dir)).length, 0, '停用后计时器不得再追加记录')

  const unexpected = [...host.accessed]
  assert.deepEqual(unexpected, [], '不应访问未约定的宿主能力：' + unexpected.join(','))
}))

// ------------------------------------------------------ 未来格式只读不覆盖

await check('未来格式只读：不追加、不覆盖索引，错误可见', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, baseCard())
  await writeFile(host.indexPath(), JSON.stringify({ schemaVersion: 99, updatedAt: 'x', lastError: '', cards: {} }), 'utf8')
  const before = await readFile(host.indexPath(), 'utf8')

  const ctx = await startPlugin(host)
  assert.equal(host.notifyCount(), 0, '未来格式下不得订阅采集')
  await host.setField(CARD, '/data/description', '不该被记录')
  await wait(80)

  const overview = await host.call('card-diff:overview')
  assert.match(overview.lastError, /格式版本/)
  assert.equal(await readFile(host.indexPath(), 'utf8'), before, '不得覆盖未来格式的索引')
  let refused = ''
  try { await host.call('card-diff:baseline', { card: CARD }) } catch (error) { refused = String(error.message) }
  assert.match(refused, /只读/, '写回必须被拒绝')
  ctx.disposeAll()
}))

console.log('\n票 01 自动化检查')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)

// ------------------------------------------------------------- ZIP 读取

function readCentralDirectory(bytes) {
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (end < 0) throw new Error('不是 ZIP：找不到 EOCD')
  const count = bytes.readUInt16LE(end + 10)
  let offset = bytes.readUInt32LE(end + 16)
  const entries = []
  for (let index = 0; index < count; index += 1) {
    if (bytes.readUInt32LE(offset) !== 0x02014b50) throw new Error('中央目录损坏')
    const nameLength = bytes.readUInt16LE(offset + 28)
    const extraLength = bytes.readUInt16LE(offset + 30)
    const commentLength = bytes.readUInt16LE(offset + 32)
    entries.push({
      name: bytes.toString('utf8', offset + 46, offset + 46 + nameLength),
      crc: bytes.readUInt32LE(offset + 16),
      size: bytes.readUInt32LE(offset + 24),
    })
    offset += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

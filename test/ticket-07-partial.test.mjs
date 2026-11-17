// 票 07 修复（F1）：部分写入的尾部不许被「自动截断」修复掉。
// 反例：committedState 判 partial 之后、truncateTo 打开 r+ 之前，另一写者追加了一整行，
// 按旧 sizeBefore 截断会把别人已提交的记录一起吞掉，还报成功。
// 接缝与票 07 相同：真实 apply + 假 ctx.tavern + 注册的 handle 处理器；故障注入只在外部改 fs。
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import module from 'node:module'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createFakeHost } from './fake-tavern.mjs'

// ---- 故障注入 1：只写进这一行的前半截，然后抛 EIO（真实的「部分 append 后异常」）----------
const fault = { match: '', left: 0 }
const arm = match => { fault.match = match; fault.left = 1 }
// ---- 故障注入 2：核对那次读返回之后、截断之前，另一个写者追加一整行 ---------------------
const inject = { readsLeft: 0, line: '', armed: false }

const originalAppend = fsp.appendFile
fsp.appendFile = async function (file, data, encoding) {
  if (fault.left > 0 && fault.match && String(data).includes(fault.match)) {
    fault.left -= 1
    const buffer = Buffer.from(String(data), 'utf8')
    await originalAppend.call(fsp, file, buffer.subarray(0, Math.max(1, Math.floor(buffer.length / 2))))
    throw Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' })
  }
  return originalAppend.call(fsp, file, data, encoding)
}

const originalOpen = fsp.open
fsp.open = async function (file, flags, mode) {
  const handle = await originalOpen.call(fsp, file, flags, mode)
  if (String(flags) !== 'r' || !inject.armed) return handle
  const read = handle.read.bind(handle)
  handle.read = async (...args) => {
    const result = await read(...args)
    // 提交前的尾字节检查先放过一次；下一次读就是失败后的核对，核对完立刻有人追加。
    if (inject.readsLeft > 0) { inject.readsLeft -= 1; return result }
    if (inject.armed) {
      inject.armed = false
      await originalAppend.call(fsp, file, inject.line, 'utf8')
    }
    return result
  }
  return handle
}
module.syncBuiltinESMExports()
const { apply: pluginApply } = await import('../lib/index.mjs')

const results = []
let failures = 0
async function check(label, fn) {
  try {
    fault.match = ''; fault.left = 0
    inject.armed = false; inject.readsLeft = 0; inject.line = ''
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
    effect(fn) { const result = fn(); disposers.push(typeof result === 'function' ? result : () => {}); return () => {} },
    disposeAll() { for (const fn of disposers.splice(0)) fn() },
  }
}
async function startPlugin(host) {
  const ctx = createCtx(host)
  await pluginApply(ctx, { dataDir: host.dir, notifyWindowMs: 20, checkpointEvery: 999 })
  return ctx
}

const A = '/cards/a.json'
const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

async function logFileOf(dir) {
  const folders = (await readdir(path.join(dir, 'history'), { withFileTypes: true })).filter(item => item.isDirectory())
  assert.equal(folders.length, 1, '本用例只应有一个分片')
  return path.join(dir, 'history', folders[0].name, 'log.jsonl')
}

function scenario(body) {
  return async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-07p-'))
    try { await body(dir) } finally { await rm(dir, { recursive: true, force: true }) }
  }
}

// 外来写者追加的一整行：合法、完整、属于别人（序号 777 与我们无关）。
// 它自己负责行边界（换行开头），本用例只追问我们会不会把这一整行按旧长度截掉。
const FOREIGN = '{"type":"entry","card":"/cards/a.json","seq":777,"at":"2026-11-16T00:00:00.000Z","revision":99,"unstable":false,"origin":"observe","changes":[]}'
const FOREIGN_BLOCK = '\n' + FOREIGN

await check('部分写入后另一写者追加整行：不截断、外来记录与字节原样保留、不谎报成功、不再自动追加', scenario(async dir => {
  const host = createFakeHost({ dir })
  host.addCard(A, wrap({ name: '卡', description: 'D1' }))
  const ctx = await startPlugin(host)

  await host.setField(A, '/data/description', 'D2')
  await wait(200)
  const file = await logFileOf(dir)
  const before = await readFile(file, 'utf8')
  assert.equal(before.split('\n').filter(Boolean).length, 2, '先是基线 + 一条正常记录：' + before)

  // 这一次：只写进半行就报 EIO；核对读到 partial 之后、截断之前，别人追加一整行。
  inject.readsLeft = 1
  inject.line = FOREIGN_BLOCK
  inject.armed = true
  arm('"type":"entry"')
  await host.setField(A, '/data/description', 'D3')
  await wait(400)

  const after = await readFile(file, 'utf8')
  assert.ok(after.includes(FOREIGN), '别人已提交的整行必须原样还在（不许被旧长度截断吞掉）：' + JSON.stringify(after.slice(-260)))
  assert.ok(after.length > before.length, '文件不许被截短：' + before.length + ' → ' + after.length)
  assert.ok(after.includes('"seq":1'), '已有历史一个字节都不许丢')

  const overview = await host.call('card-diff:overview')
  assert.match(String(overview.lastError || ''), /记录失败/, '失败要如实报出来：' + overview.lastError)
  assert.deepEqual(overview.health.unverified, [A], '效果不确定的卡要挂起等重启核对：' + JSON.stringify(overview.health.unverified))
  assert.equal(overview.health.pending.count, 1, '这次观察只能待写，不许当历史：' + JSON.stringify(overview.health.pending))

  const timeline = await host.call('card-diff:timeline', { card: A })
  assert.deepEqual(timeline.entries.map(entry => entry.seq), [1],
    '活进程只有真正提交过的那一条：' + JSON.stringify(timeline.entries.map(entry => entry.seq)))
  // 活进程的重放是启动时那份，半行发生在之后，这里只认「没被当历史」。
  assert.ok(after.includes('"type":"entry"'), '半行原样留在文件里，等重启核对：' + JSON.stringify(after.slice(-260)))

  // 挂起期间再观察一次：不许盲写第二遍，也不许再碰文件尾部。
  const beforeRetry = await readFile(file, 'utf8')
  await host.setField(A, '/data/description', 'D4')
  await wait(300)
  const afterRetry = await readFile(file, 'utf8')
  assert.equal(afterRetry, beforeRetry, '挂起期间磁盘一个字节都不许动：' + JSON.stringify(afterRetry.slice(-200)))
  const held = await host.call('card-diff:overview')
  assert.match(String(held.lastError || ''), /记录失败/, '仍然如实报失败：' + held.lastError)
  assert.deepEqual(held.health.unverified, [A], '仍然挂起：' + JSON.stringify(held.health.unverified))

  // 重启：磁盘是唯一真相。别人的整行照常可读、我们的半行只算坏行，没有谁去「修复」它。
  const snapshot = host.snapshot(A)
  ctx.disposeAll()
  const restarted = createFakeHost({ dir })
  restarted.addCard(A, snapshot)
  const ctx2 = await startPlugin(restarted)
  await wait(300)
  const rebooted = await restarted.call('card-diff:timeline', { card: A })
  assert.deepEqual(rebooted.entries.map(entry => entry.seq), [1, 777],
    '重启后别人的整行照常可读：' + JSON.stringify(rebooted.entries.map(entry => entry.seq)))
  assert.ok(rebooted.badLines >= 1, '坏行照实计数：' + rebooted.badLines)
  const finalBytes = await readFile(file, 'utf8')
  assert.ok(finalBytes.includes(FOREIGN), '重启也不许动别人那行：' + JSON.stringify(finalBytes.slice(-260)))
  ctx2.disposeAll()
}))

console.log('\n票 07 修复（F1）：部分写入不自动截断，外来尾部零破坏')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)

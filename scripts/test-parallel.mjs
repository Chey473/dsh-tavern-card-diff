// 受控并发运行 package.json 中的全量测试脚本，大幅缩短本地回归耗时。
// 用法：npm run test:fast（可用 TEST_CONCURRENCY=N 覆盖并发度，默认 min(CPU数, 4)）
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const raw = String(pkg.scripts?.test || '')

const commands = raw.split('&&').map(part => part.trim()).filter(Boolean)
const tasks = []
for (const cmd of commands) {
  const tokens = cmd.split(/\s+/)
  if (tokens[0] !== 'node') throw new Error('暂不支持非 node 测试项：' + cmd)
  if (tokens[1] === '--test') {
    for (const file of tokens.slice(2)) tasks.push({ label: file, args: ['--test', file] })
  } else {
    tasks.push({ label: tokens.slice(1).join(' '), args: tokens.slice(1) })
  }
}

const maxWorkers = Math.max(1, Number(process.env.TEST_CONCURRENCY) || Math.min(os.cpus().length, 4))
const started = Date.now()
let cursor = 0
let passed = 0
const failed = []

function runTask(task) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, task.args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.stderr.on('data', chunk => { err += chunk })
    child.on('close', code => {
      if (code === 0) {
        passed += 1
        resolve()
      } else {
        failed.push({ label: task.label, code, out, err })
        resolve()
      }
    })
  })
}

async function worker() {
  while (cursor < tasks.length) {
    const task = tasks[cursor++]
    await runTask(task)
  }
}

console.log(`[test:fast] 并发度 ${maxWorkers}，共 ${tasks.length} 个测试文件`)
await Promise.all(Array.from({ length: Math.min(maxWorkers, tasks.length) }, () => worker()))
const seconds = ((Date.now() - started) / 1000).toFixed(1)

if (failed.length) {
  for (const item of failed) {
    console.error(`\n[FAIL] ${item.label} (exit ${item.code})`)
    if (item.out) process.stderr.write(item.out)
    if (item.err) process.stderr.write(item.err)
  }
  console.error(`\n[test:fast] 失败 ${failed.length}/${tasks.length}，用时 ${seconds}s`)
  process.exit(1)
}

console.log(`[test:fast] 全部通过 ${passed}/${tasks.length}，用时 ${seconds}s`)

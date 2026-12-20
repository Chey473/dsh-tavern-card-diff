// 已批准接缝：真实 apply + fake ctx.tavern；兼容失败在任何数据访问前退出。
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { apply, HANDLERS } from '../lib/index.mjs'
import { createFakeHost } from './fake-tavern.mjs'

async function scenario(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'card-diff-compat-'))
  const host = createFakeHost({ dir })
  const warnings = [], effects = [], dataCalls = []
  for (const method of ['readPluginData', 'savePluginData']) {
    const original = host.tavern[method]
    host.tavern[method] = function (...args) {
      assert.equal(this, host.tavern, '保留 tavern.method() 接收者')
      dataCalls.push(method)
      return original.apply(this, args)
    }
  }
  const ctx = {
    tavern: host.tavern,
    logger: { warn: message => warnings.push(message) },
    effect(fn) { effects.push(fn()) },
  }
  try { await run({ dir, host, ctx, warnings, effects, dataCalls }) }
  finally { for (const dispose of effects.reverse()) dispose?.(); await rm(dir, { recursive: true, force: true }) }
}

test('API 3 缺少恢复写入能力也须在初始化前诊断退出', () => scenario(async state => {
  state.host.tavern.apiVersion = 3
  state.host.tavern.updateCardRaw = undefined
  await apply(state.ctx, { get dataDir() { assert.fail('缺方法仍触及数据区') } })
  inactive(state)
  assert.match(state.warnings[0], /updateCardRaw/)
  assert.deepEqual(await readdir(state.dir), [])
}))

test('缺 ctx.tavern 时不从 ctx.get 回退到另一服务', () => scenario(async state => {
  delete state.ctx.tavern
  state.host.tavern.apiVersion = 3
  state.ctx.get = () => assert.fail('不应调用 ctx.get fallback')
  await apply(state.ctx, { dataDir: state.dir })
  inactive(state)
  assert.deepEqual(await readdir(state.dir), [])
}))

test('有效 API 3 经正常公开方法启动并提供基线查询', () => scenario(async state => {
  state.host.tavern.apiVersion = 3
  const card = '/cards/compat.json'
  state.host.addCard(card, { data: { name: '兼容卡', description: '原文' } })
  await apply(state.ctx, { dataDir: state.dir, notifyWindowMs: 10 })
  assert.equal(state.warnings.length, 0)
  assert.equal(state.host.handlerCount(), Object.keys(HANDLERS).length)
  assert.equal(state.host.notifyCount(), 1)
  const overview = await state.host.call(HANDLERS.overview)
  assert.ok(overview.cards.some(row => row.card === card))
  assert.equal((await state.host.call(HANDLERS.timeline, { card })).baseline, null)
  assert.ok(state.dataCalls.includes('readPluginData'))
  assert.equal(state.dataCalls.includes('savePluginData'), false)
}))

test('manifest 声明官方 Tavern 客户端依赖', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.deepEqual(pkg.dsh.client.inject, ['dsh-tavern-plugin'])
})

test('逐个缺失的公开方法与无效版本均零读写订阅注册', async () => {
  for (const method of ['listCards', 'readCardRaw', 'cardRevision', 'updateCardRaw', 'onCardChanged', 'readPluginData', 'savePluginData', 'handle']) {
    await scenario(async state => {
      state.host.tavern.apiVersion = 3
      state.host.tavern[method] = null
      await apply(state.ctx, { dataDir: state.dir })
      inactive(state)
      assert.ok(state.warnings[0].includes(method))
      assert.deepEqual(await readdir(state.dir), [])
    })
  }
  for (const version of [undefined, null, '3', NaN, Infinity, 2.9]) {
    await scenario(async state => {
      state.host.tavern.apiVersion = version
      await apply(state.ctx, { dataDir: state.dir })
      inactive(state)
      assert.match(state.warnings[0], /API.*3/)
      assert.deepEqual(await readdir(state.dir), [])
    })
  }
})

function inactive({ host, warnings, effects, dataCalls }) {
  assert.deepEqual(dataCalls, [])
  assert.deepEqual(host.calls, [], '没有宿主读写')
  assert.equal(host.handlerCount(), 0)
  assert.equal(host.notifyCount(), 0)
  assert.equal(effects.length, 0)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /dsh-tavern-card-diff/)
}

test('API 2 即使方法齐全也诊断并零副作用退出', () => scenario(async state => {
  state.host.tavern.apiVersion = 2
  await apply(state.ctx, { get dataDir() { assert.fail('兼容失败不应读取数据区配置') } })
  inactive(state)
  assert.match(state.warnings[0], /API.*3/)
  assert.deepEqual(await readdir(state.dir), [])
}))

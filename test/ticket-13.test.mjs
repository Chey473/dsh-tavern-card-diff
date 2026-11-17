// 票 13 回归：纯字符串数组的长身份标签显示有界，完整 identity.value 仍用于匹配与恢复定位。
// 两部分接缝：
//   A) 真 client（lib/client.js 经 __ModuleLoader__）+ fakeReact：断言面板里的身份标签长度有界、有中文省略提示、不靠 title 藏全长。
//   B) 真 client + 真实 apply + 假 ctx.tavern 的 handle：单条与整组恢复都按完整内容匹配，两个共享截短前缀的长值不错配。
// 旧断言一条不放宽：这里只补新行为，不改既有验收。
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createFakeHost } from './fake-tavern.mjs'
import { createReact, textOfTree, buttonsOf, labelOf, flatten } from './fake-react.mjs'
import { apply as pluginApply } from '../lib/index.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CARD = '/cards/a.json'
const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })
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
      const wrapped = fn()
      disposers.push(typeof wrapped === 'function' ? wrapped : () => {})
      return () => {}
    },
    disposeAll() { for (const fn of disposers.splice(0)) fn() },
  }
}

async function startPlugin(host, config = {}) {
  const ctx = createCtx(host)
  await pluginApply(ctx, { dataDir: host.dir, notifyWindowMs: 30, checkpointEvery: 999, ...config })
  return ctx
}

const reactByTag = new Map()
function fakeReactOf(tag) {
  if (!reactByTag.has(tag)) reactByTag.set(tag, createReact())
  return reactByTag.get(tag)
}

async function loadClient(tag) {
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?ticket13=' + tag) } finally { delete globalThis.window }
  return loaded[0].factory(() => fakeReactOf(tag).React).__test
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

function scenario(body) {
  return async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tavern-card-diff-13-'))
    globalThis.localStorage = { getItem: () => CARD, setItem() {}, removeItem() {} }
    try { await body(dir) } finally { delete globalThis.localStorage; await rm(dir, { recursive: true, force: true }) }
  }
}

// 96 000 字的长身份：前 400 字完全相同、只在尾部区分——截短后两块标签的可见文字一模一样。
const PREFIX = '长身份前缀'.repeat(80)
const longA = PREFIX + 'A'.repeat(96_000 - PREFIX.length)
const longB = PREFIX + 'B'.repeat(96_000 - PREFIX.length)
assert.equal(longA.length, 96_000)
assert.equal(longB.length, 96_000)
assert.notEqual(longA, longB)

/** 面板渲染器：真 client + 假 React，所有 RPC 都打到真 handle。 */
async function panelOf(client, fake, host, tag) {
  const ui = {
    apiVersion: 8,
    async callHost(name, args) { return await host.call(name, args || {}) },
    watchReply() { return () => {} },
    openOverlay() { return { close() {} } },
  }
  const render = async () => fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 's13' }), 'panel-' + tag)
  return render
}

const openGreetings = async (fake, render, tree) => {
  const group = buttonsOf(tree).find(node => /开场白/.test(labelOf(node)) && node.props['aria-expanded'] === false)
  assert.ok(group, '开场白组默认折叠，先展开它：' + JSON.stringify(buttonsOf(tree).map(labelOf).slice(0, 12)))
  await group.props.onClick({ preventDefault() {} })
  return await render()
}

/** 两条长值共享前 400 字：界面文字一样，恢复若按可见文字定位就会错配。 */
const seedLong = async dir => {
  const host = createFakeHost({ dir })
  host.addCard(CARD, wrap({ name: '卡', alternate_greetings: ['旧A', '旧B'] }))
  const ctx = await startPlugin(host)
  await host.setField(CARD, '/data/alternate_greetings', ['旧A', '旧B', longA, longB])
  await wait(80)
  return { host, ctx }
}

// --------------------------- 1（身份标签显示有界；返回值里的 identity 完整）
//
// 缺陷：lib/diff.mjs 给纯字符串数组产出 identity:{kind:'value', value:<整段内容>}，
// lib/client.js 的条目行只对 preview 做 clip，identityText 原样输出身份值 → 96 KB 的身份整段进 DOM。

await check('真 handle + 真 client：96 000 字的身份标签显示有界、有中文省略提示，返回值里的 identity 仍完整', scenario(async dir => {
  const { host, ctx } = await seedLong(dir)
  try {
    const timeline = await host.call('card-diff:timeline', { card: CARD })
    const structural = timeline.entries.at(-1).changes.find(change => change.structural === true)
    assert.ok(structural, '追加两条长开场白必须是结构改动')
    const items = structural.items.filter(item => item.op === 'added')
    assert.equal(items.length, 2)
    assert.deepEqual(items.map(item => item.identity.value.length), [96_000, 96_000], '返回值里的身份值必须完整，不在 RPC 层截断')
    assert.deepEqual(items.map(item => item.identity.value), [longA, longB], '身份值逐字等于卡上的原值')

    const client = await loadClient('display')
    const fake = fakeReactOf('display')
    const render = await panelOf(client, fake, host, 'display')
    let tree = await openGreetings(fake, render, await render())

    const texts = flatten(tree).filter(item => typeof item === 'string')
    const labels = texts.filter(text => text.startsWith('+ 内容 '))
    assert.equal(labels.length, 2, '两条新增条目都要有身份标签：' + JSON.stringify(texts.slice(0, 12)))
    for (const label of labels) {
      assert.ok(label.length < 700, '身份标签必须有界，不能把 96 KB 内容搬进一行：' + label.length)
      assert.match(label, /身份已截短，共 96000 字/, '截短要给中文省略提示并如实报原长：' + label.slice(0, 240))
      assert.ok(label.startsWith('+ 内容 ' + PREFIX), '截短保留前缀，便于认出是哪一条：' + label.slice(0, 260))
    }
    // 两块标签的可见文字完全相同：这正是「同前缀」边界，恢复不能靠界面文字定位。
    assert.equal(labels[0].slice(0, 460), labels[1].slice(0, 460), '两条长身份截短后必须看起来一样')
    // 全长内容一处都不许再出现在 DOM 或属性里（title / aria 藏一份同样会撑大界面）。
    assert.ok(texts.every(text => !text.includes(longA) && !text.includes(longB)), 'DOM 文本里不得残留全长身份')
    for (const node of flatten(tree)) {
      if (!node || typeof node !== 'object') continue
      const props = JSON.stringify(node.props || {})
      assert.ok(props.length < 40_000, '元素属性里不得暗藏全长标签：' + props.slice(0, 120))
    }
    assert.ok(textOfTree(tree).length < 5_000, '整屏文本必须有界：' + textOfTree(tree).length)
    fake.unmount()
  } finally { ctx.disposeAll() }
}))

// --------------------------- 2（单条恢复：按完整内容匹配，不按截短前缀）

await check('真 handle + 真 client：同前缀长身份的单条恢复按完整内容匹配，删掉的是选中的那一条', scenario(async dir => {
  const { host, ctx } = await seedLong(dir)
  try {
    const client = await loadClient('single')
    const fake = fakeReactOf('single')
    const render = await panelOf(client, fake, host, 'single')
    let tree = await openGreetings(fake, render, await render())

    // 两条 added 条目的身份文字相同，只能靠顺序区分；第一条是 longA。
    const restores = buttonsOf(tree).filter(node => /恢复这条旧值/.test(labelOf(node)))
    assert.equal(restores.length, 2, '两条新增条目各有单条恢复入口：' + JSON.stringify(buttonsOf(tree).map(labelOf)))
    await restores[0].props.onClick({})
    tree = await render()

    const preview = textOfTree(tree)
    assert.match(preview, /覆盖范围 1 处/, '先给预览：' + preview.slice(0, 300))
    const confirm = buttonsOf(tree).find(node => /^确认恢复$/.test(labelOf(node)))
    assert.ok(confirm, '预览后要有确认入口：' + JSON.stringify(buttonsOf(tree).map(labelOf).slice(0, 20)))
    await confirm.props.onClick({})
    tree = await render()

    const array = host.snapshot(CARD).data.alternate_greetings
    assert.equal(array.length, 3, '只删一条')
    assert.equal(array[2], longB, '删掉的是被选中的 longA，另一条同前缀长值必须原样留着（完整值，不是截短值）')
    assert.deepEqual(array, ['旧A', '旧B', longB])
    fake.unmount()
  } finally { ctx.disposeAll() }
}))

// --------------------------- 3（整组恢复：一次提交两条，身份仍按完整内容核对）

await check('真 handle + 真 client：同前缀长身份的整组恢复按完整内容匹配，一次提交两条', scenario(async dir => {
  const { host, ctx } = await seedLong(dir)
  try {
    const client = await loadClient('group')
    const fake = fakeReactOf('group')
    const render = await panelOf(client, fake, host, 'group')
    let tree = await openGreetings(fake, render, await render())

    const itemChecks = flatten(tree).filter(node => node && typeof node === 'object' && node.type === 'label' && /加入整组恢复/.test(labelOf(node)))
    assert.equal(itemChecks.length, 2, '两条新增条目都要能加入整组：' + JSON.stringify(buttonsOf(tree).map(labelOf).slice(0, 20)))
    for (const label of itemChecks) {
      const input = flatten(label).find(node => node && typeof node === 'object' && node.type === 'input')
      await input.props.onChange({})
      tree = await render()
    }
    const previewButton = buttonsOf(tree).find(node => /预览整组恢复/.test(labelOf(node)))
    assert.ok(previewButton, '勾选后要有整组预览入口：' + JSON.stringify(buttonsOf(tree).map(labelOf).slice(0, 24)))
    await previewButton.props.onClick({})
    tree = await render()
    assert.match(textOfTree(tree), /实际写 2 条 \/ 2 个指针/, '整组预览要如实报条数与指针数：' + textOfTree(tree).slice(-400))

    const confirm = buttonsOf(tree).find(node => /^确认整组恢复$/.test(labelOf(node)))
    assert.ok(confirm, '整组预览后要有确认入口：' + JSON.stringify(buttonsOf(tree).map(labelOf).slice(0, 24)))
    await confirm.props.onClick({})
    tree = await render()

    assert.deepEqual(host.snapshot(CARD).data.alternate_greetings, ['旧A', '旧B'], '两条同前缀长值都被按完整内容找到并删掉')
    assert.equal(host.calls.filter(name => name === 'updateCardRaw').length, 1, '整组一次条件提交，不拆多批：' + host.calls.join(','))
    fake.unmount()
  } finally { ctx.disposeAll() }
}))

console.log('\n票 13 长身份标签显示与恢复定位证据')
for (const line of results) console.log(line)
if (failures > 0) {
  console.log('\n失败 ' + failures + ' 项')
  process.exit(1)
}
console.log('\n全部通过（' + results.length + ' 项）')
process.exit(0)

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buttonsOf, createReact, flatten, labelOf, textOfTree } from './fake-react.mjs'

const OLD = '/cards/old.json', LIVE = '/cards/live.json', OTHER = '/cards/other.json'
let factory
const priorWindow = globalThis.window
globalThis.window = { __ModuleLoader__: { load(entry) { factory = entry.factory } } }
try { await import('../lib/client.js') } finally { globalThis.window = priorWindow }

async function panel(t, { readOnly = false, respond = () => ({ ok: true }) } = {}) {
  const fake = createReact()
  t.after(() => fake.unmount())
  const { Panel } = factory(() => fake.React).__test
  const writes = []
  const reads = []
  const cards = [
    { card: OLD, name: '原卡', entries: 3, orphan: {} },
    { card: LIVE, name: '现存卡', entries: 8, pending: 2 },
    { card: OTHER, name: '另一张卡', entries: 5 },
  ]
  const ui = { async callHost(name, args) {
    if (name === 'card-diff:overview') return { cards: [...cards], readOnly }
    if (name === 'card-diff:timeline') { reads.push(name); return { entries: [], total: 42, pending: 0, cursor: 'older' } }
    writes.push([name, args])
    const result = await respond(name, args)
    if (result?.ok && name !== 'card-diff:clear-history') cards.shift()
    return result
  } }
  const render = () => fake.render(fake.React.createElement(Panel, { ui, visible: true }))
  const { setInterval } = globalThis
  let poll
  globalThis.setInterval = callback => { poll = callback }
  let tree
  try { tree = await render() } finally { globalThis.setInterval = setInterval }
  const button = name => buttonsOf(tree).find(node => labelOf(node) === name)
  return {
    writes, reads, button, tree: () => tree,
    async poll() {
      poll()
      tree = await render()
    },
    async click(name) {
      const node = button(name)
      assert.ok(node, '应显示「' + name + '」')
      assert.ok(!node.props.disabled, '按钮应可操作：' + name)
      await node.props.onClick()
      tree = await render()
    },
    async choose(path) {
      const select = flatten(tree).find(node => node?.type === 'select')
      assert.ok(select)
      select.props.onChange({ target: { value: path } })
      tree = await render()
    },
  }
}

test('孤立行删除必须确认；取消不调用宿主，成功后刷新列表', async t => {
  const view = await panel(t)
  assert.doesNotMatch(textOfTree(view.tree()), /30 天后惰性清理/)
  await view.click('删除孤立历史')
  assert.match(textOfTree(view.tree()), /原卡.*old\.json.*不可撤销/)
  assert.deepEqual(view.writes, [])
  await view.click('取消')
  assert.deepEqual(view.writes, [])
  await view.click('删除孤立历史')
  await view.click('确认删除')
  assert.deepEqual(view.writes, [['card-diff:delete-orphan', { charId: OLD }]])
  assert.equal(view.button('删除孤立历史'), undefined)
})

test('迁移须手选现存卡并核对两端路径，失败显示宿主原因', async t => {
  const view = await panel(t, { respond: () => ({ ok: false, message: '目标已有历史' }) })
  await view.click('迁移历史')
  assert.ok(view.button('确认迁移').props.disabled)
  const options = flatten(view.tree()).filter(node => node?.type === 'option')
  assert.deepEqual(options.map(node => node.props.value), ['', LIVE, OTHER])
  await view.choose(OTHER)
  assert.match(textOfTree(view.tree()), /来源.*old[.]json.*目标.*other[.]json/)
  assert.deepEqual(view.writes, [])
  await view.click('确认迁移')
  assert.deepEqual(view.writes, [['card-diff:rebind-orphan', { charId: OLD, targetCharId: OTHER }]])
  assert.match(textOfTree(view.tree()), /目标已有历史/)
})

test('清除单卡显示总数与待落盘，确认后仅调用本卡清除', async t => {
  const view = await panel(t)
  const card = buttonsOf(view.tree()).find(node => node.props['data-library-card'] === LIVE)
  await view.click(labelOf(card))
  const before = view.reads.length
  await view.click('清除本卡历史')
  assert.match(textOfTree(view.tree()), /现存卡.*live[.]json.*8 条历史记录.*2 条待落盘.*不可撤销/)
  assert.equal(view.button('读取更早记录')?.props.disabled, true)
  await view.poll()
  assert.equal(view.reads.length, before, '确认期间的摘要轮询不应结算当前卡')
  assert.deepEqual(view.writes, [])
  await view.click('取消')
  assert.ok(view.reads.length > before, '取消后恢复常规时间线刷新')
  await view.click('清除本卡历史')
  await view.click('确认清除')
  assert.deepEqual(view.writes, [['card-diff:clear-history', { charId: LIVE, confirm: true }]])
})

test('全库清理只发一次确认后的批量请求', async t => {
  const view = await panel(t)
  await view.click('清理空历史')
  assert.deepEqual(view.writes, [['card-diff:bulk-delete-empty', { confirm: true }]])
  assert.match(textOfTree(view.tree()), /清理空历史|跳过/)
})

import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buttonsOf, createReact, flatten, labelOf, textOfTree } from './fake-react.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CARD_A = '/cards/alpha.json'
const CARD_B = '/cards/beta.json'

async function loadClient(tag) {
  const loaded = []
  const previous = globalThis.window
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try {
    await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?ui=' + tag + '-' + Date.now() + '-' + Math.random())
  } finally {
    if (previous === undefined) delete globalThis.window
    else globalThis.window = previous
  }
  return loaded[0]
}

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial))
  return {
    getItem(key) { return values.has(key) ? values.get(key) : null },
    setItem(key, value) { values.set(key, String(value)) },
    removeItem(key) { values.delete(key) },
  }
}

function card(card, name, summary = name) {
  return {
    card,
    name,
    baseline: { revision: 0, origin: 'first-capture', at: '2026-12-10T09:00:00.000Z', seq: 0 },
    entries: 1,
    recent: [{ seq: 1, at: new Date().toISOString(), summary, origin: 'observe' }],
  }
}

function timeline(cardKey, entries) {
  return {
    card: cardKey,
    baseline: { revision: 0, origin: 'first-capture', at: '2026-12-10T09:00:00.000Z', seq: 0 },
    baselineSeq: 0,
    entries,
    gaps: [],
    badLines: 0,
    cursor: null,
    total: entries.length,
    readableFrom: 0,
  }
}

const entry = (seq, extra = {}) => ({
  seq,
  at: '2026-12-10T10:00:0' + seq + '.000Z',
  notifications: 1,
  unstable: false,
  origin: 'observe',
  changesTotal: 1,
  groups: [{ id: 'core', label: '核心字段', count: 1, open: true }],
  changes: [{ path: '/description', kind: 'changed', group: 'core', from: { present: true, value: '旧' }, to: { present: true, value: '新' } }],
  ...extra,
})

function installTimerStub() {
  const previousSet = globalThis.setInterval
  const previousClear = globalThis.clearInterval
  globalThis.setInterval = () => ({})
  globalThis.clearInterval = () => {}
  return () => {
    globalThis.setInterval = previousSet
    globalThis.clearInterval = previousClear
  }
}

function nodesWith(tree, prop, value) {
  return flatten(tree).filter(node => node?.props?.[prop] === value)
}

test('当前卡页签只渲染选中卡时间线，不铺开其他卡历史', async () => {
  const fake = createReact()
  const client = (await loadClient('card-isolation')).factory(() => fake.React).__test
  const previousStorage = globalThis.localStorage
  const restoreTimer = installTimerStub()
  globalThis.localStorage = memoryStorage({ 'dsh-tavern-card-diff:last-card': CARD_A })
  const calls = []
  const ui = {
    async callHost(name, args) {
      calls.push([name, args])
      if (name === 'card-diff:overview') return { schemaVersion: 2, lastError: '', cards: [card(CARD_A, '卡A', 'A历史摘要'), card(CARD_B, '卡B', 'B历史摘要')] }
      if (name === 'card-diff:timeline') return timeline(args.card, [entry(1, { summary: args.card === CARD_A ? 'A时间线' : 'B时间线' })])
      throw new Error('unexpected rpc: ' + name)
    },
  }
  try {
    const tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true }), 'card-isolation')
    const aRecords = flatten(tree).filter(node => node?.props?.['data-timeline-record'] === '1')
    assert.equal(aRecords.length, 1)
    assert.match(textOfTree(aRecords[0]), /A时间线/)
    assert.doesNotMatch(textOfTree(tree), /B时间线/)
    assert.deepEqual(calls.filter(([name]) => name === 'card-diff:timeline').map(([, args]) => args.card), [CARD_A])
  } finally {
    fake.unmount()
    globalThis.localStorage = previousStorage
    restoreTimer()
  }
})

test('全库流支持按卡名或摘要检索，并按 100 张渐进显示', async () => {
  const fake = createReact()
  const client = (await loadClient('library-search')).factory(() => fake.React).__test
  const previousStorage = globalThis.localStorage
  const restoreTimer = installTimerStub()
  globalThis.localStorage = memoryStorage()
  const cards = Array.from({ length: 105 }, (_, index) => card('/cards/card-' + index + '.json', '卡' + index, '摘要' + index))
  cards[104].recent[0] = { ...cards[104].recent[0], at: '2026-12-18T10:04:00.000Z', changes: 707, txId: 'tx-special-104', source: { kind: 'manual', turn: 42 } }
  const ui = {
    async callHost(name) {
      if (name === 'card-diff:overview') return { schemaVersion: 2, lastError: '', cards }
      throw new Error('unexpected rpc: ' + name)
    },
  }
  try {
    const render = () => fake.render(fake.React.createElement(client.Panel, { ui, visible: true }), 'library-search')
    let tree = await render()
    const rows = () => flatten(tree).filter(node => node?.props?.['data-library-card'])
    assert.equal(rows().length, 100)
    const more = buttonsOf(tree).find(button => /显示更多匹配卡/.test(labelOf(button)))
    assert.ok(more, '超过 100 张匹配卡时应显示渐进按钮')
    more.props.onClick()
    tree = await render()
    assert.equal(rows().length, 105)

    const search = flatten(tree).find(node => node?.type === 'input' && node.props?.name === 'card-diff-library-search')
    assert.ok(search)
    search.props.onChange({ target: { value: '摘要104' } })
    tree = await render()
    assert.equal(rows().length, 1)
    assert.equal(rows()[0].props['data-library-card'], '/cards/card-104.json')
    assert.match(textOfTree(tree), /卡104/)
    for (const needle of ['104', '2026-12-18T10:04', '707', 'tx-special-104', 'manual']) {
      search.props.onChange({ target: { value: needle } })
      tree = await render()
      assert.equal(rows().length, 1, '检索字段应支持：' + needle)
      assert.equal(rows()[0].props['data-library-card'], '/cards/card-104.json')
    }
  } finally {
    fake.unmount()
    globalThis.localStorage = previousStorage
    restoreTimer()
  }
})

test('当前卡时间线可隐藏、显示隐藏项并标注，调用 card-diff 元数据 RPC', async () => {
  const fake = createReact()
  const client = (await loadClient('timeline-metadata')).factory(() => fake.React).__test
  const previousStorage = globalThis.localStorage
  const previousPrompt = globalThis.prompt
  const restoreTimer = installTimerStub()
  globalThis.localStorage = memoryStorage({ 'dsh-tavern-card-diff:last-card': CARD_A })
  globalThis.prompt = () => '需要复核'
  const calls = []
  const ui = {
    async callHost(name, args) {
      calls.push([name, args])
      if (name === 'card-diff:overview') return { schemaVersion: 2, lastError: '', cards: [card(CARD_A, '卡A')] }
      if (name === 'card-diff:timeline') return timeline(CARD_A, [entry(1, { hidden: true }), entry(2)])
      if (name === 'card-diff:set-hidden') return { ok: true, hidden: args.hidden }
      if (name === 'card-diff:annotate') return { ok: true, annotation: args.annotation }
      throw new Error('unexpected rpc: ' + name)
    },
  }
  try {
    const render = () => fake.render(fake.React.createElement(client.Panel, { ui, visible: true }), 'timeline-metadata')
    let tree = await render()
    const records = () => flatten(tree).filter(node => node?.props?.['data-timeline-record'])
    assert.deepEqual(records().map(node => node.props['data-timeline-record']), ['2'], '隐藏项默认不出现在时间线')
    const showHidden = flatten(tree).find(node => node?.type === 'button' && node.props?.['aria-label'] === '显示已隐藏的历史')
    assert.ok(showHidden)
    assert.equal(showHidden.props['aria-pressed'], false)
    showHidden.props.onClick()
    tree = await render()
    assert.deepEqual(records().map(node => node.props['data-timeline-record']).sort(), ['1', '2'])
    assert.equal(records().find(node => node.props['data-timeline-record'] === '1').props['data-hidden'], 'true')

    const record2 = records().find(node => node.props['data-timeline-record'] === '2')
    buttonsOf(record2).find(button => labelOf(button).trim() === '隐藏').props.onClick()
    tree = await render()
    assert.deepEqual(calls.filter(([name]) => name === 'card-diff:set-hidden').map(([, args]) => args), [{ card: CARD_A, seq: 2, hidden: true }])
    assert.match(textOfTree(tree), /已隐藏此条历史/)

    const record2Again = records().find(node => node.props['data-timeline-record'] === '2')
    buttonsOf(record2Again).find(button => labelOf(button).trim() === '标注').props.onClick()
    tree = await render()
    assert.deepEqual(calls.filter(([name]) => name === 'card-diff:annotate').map(([, args]) => args), [{ card: CARD_A, seq: 2, annotation: '需要复核' }])
    assert.match(textOfTree(tree), /标注：需要复核/)
  } finally {
    fake.unmount()
    globalThis.localStorage = previousStorage
    if (previousPrompt === undefined) delete globalThis.prompt
    else globalThis.prompt = previousPrompt
    restoreTimer()
  }
})

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { apply } from '../lib/index.mjs'
import { buttonsOf, createReact, flatten, labelOf, textOfTree } from './fake-react.mjs'
import { createFakeHost } from './fake-tavern.mjs'

const CARD_A = '/cards/alpha.json'
const CARD_B = '/cards/beta.json'

const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })

function withHost(run) {
  return async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'card-rebind-'))
    const host = createFakeHost({ dir })
    const disposers = []
    const start = () => apply({ tavern: host.tavern, effect(fn) { disposers.push(fn()) } }, { dataDir: dir, notifyWindowMs: 60_000 })
    const stop = () => { for (const dispose of disposers.splice(0).reverse()) dispose?.() }
    try {
      await run(host, { start, stop, dir })
    } finally {
      stop()
      await rm(dir, { recursive: true, force: true })
    }
  }
}

test('切片1（目录与校验）：首屏返回全量同分类轻量 catalog（含无差异隐藏项）且严格校验 overrides 入参', withHost(async (host, { start }) => {
  const hugeContent = '超长正文不应该出现在catalog里' + '甲'.repeat(50_000)
  host.addCard(CARD_A, wrap({
    name: '卡A',
    character_book: {
      entries: [
        { id: 1, comment: '相同世界书', content: hugeContent, depth: 2 },
        { id: 2, comment: '修改世界书', content: '旧正文' },
      ],
    },
    extensions: {
      regex_scripts: [
        { id: 'rx-same', scriptName: '相同正则', findRegex: '/same/g', replaceString: 'S' },
        { id: 'rx-left', scriptName: '左独有正则', findRegex: '/left/', replaceString: 'L' },
      ],
      tavern_helper: {
        scripts: [
          { id: 'sc-same', name: '相同脚本', content: 'return 1' },
        ],
      },
    },
  }))
  host.addCard(CARD_B, wrap({
    name: '卡B',
    character_book: {
      entries: [
        { id: 1, comment: '相同世界书', content: hugeContent, depth: 2 },
        { id: 2, comment: '修改世界书', content: '新正文' },
        { id: 3, comment: '右新增世界书', content: '新增' },
      ],
    },
    extensions: {
      regex_scripts: [
        { id: 'rx-same', scriptName: '相同正则', findRegex: '/same/g', replaceString: 'S' },
      ],
      tavern_helper: {
        scripts: [
          { id: 'sc-same', name: '相同脚本', content: 'return 1' },
          { id: 'sc-right', name: '右新增脚本', content: 'return 2' },
        ],
      },
    },
  }))

  await start()
  const res = await host.call('card-diff:compare-cards', { left: CARD_A, right: CARD_B })
  assert.ok(res.catalog, '首屏应返回全量同分类目录 catalog')
  assert.equal(res.catalog.worldbook.left.length, 2)
  assert.equal(res.catalog.worldbook.right.length, 3)
  assert.equal(res.catalog.regex.left.length, 2)
  assert.equal(res.catalog.regex.right.length, 1)
  assert.equal(res.catalog.scripts.left.length, 1)
  assert.equal(res.catalog.scripts.right.length, 2)

  // 无差异隐藏项也必须在 catalog 中，且记录当前配对关系、不含大段正文
  const sameWbLeft = res.catalog.worldbook.left.find(item => item.title === '相同世界书')
  const sameWbRight = res.catalog.worldbook.right.find(item => item.title === '相同世界书')
  assert.ok(sameWbLeft && sameWbRight)
  assert.equal(sameWbLeft.id, '1')
  assert.equal(sameWbLeft.index, 0)
  assert.equal(sameWbLeft.pairedKey, sameWbRight.key)
  assert.equal(sameWbRight.pairedKey, sameWbLeft.key)
  assert.equal('content' in sameWbLeft, false)
  assert.ok(!JSON.stringify(res.catalog).includes('超长正文不应该出现在catalog里'))

  // 续页不重复附带 catalog
  const page2 = await host.call('card-diff:compare-cards', {
    left: CARD_A, right: CARD_B, snapshot: res.snapshot, offset: 1, maxChanges: 10,
  })
  assert.equal(page2.catalog, undefined)

  // 非法 overrides 结构应明确拒绝
  await assert.rejects(
    () => host.call('card-diff:compare-cards', { left: CARD_A, right: CARD_B, snapshot: res.snapshot, overrides: 'bad' }),
    /手动改绑/,
  )
  await assert.rejects(
    () => host.call('card-diff:compare-cards', {
      left: CARD_A, right: CARD_B, snapshot: res.snapshot,
      overrides: [{ group: 'core', action: 'pair', leftKey: sameWbLeft.key, rightKey: sameWbRight.key }],
    }),
    /分类/,
  )
  await assert.rejects(
    () => host.call('card-diff:compare-cards', {
      left: CARD_A, right: CARD_B, snapshot: res.snapshot,
      overrides: [{ group: 'regex', action: 'pair', leftKey: sameWbLeft.key, rightKey: res.catalog.regex.right[0].key }],
    }),
    /条目不存在|同一分类/,
  )
  await assert.rejects(
    () => host.call('card-diff:compare-cards', {
      left: CARD_A, right: CARD_B, snapshot: res.snapshot,
      overrides: [{ group: 'worldbook', action: 'hack', leftKey: sameWbLeft.key, rightKey: sameWbRight.key }],
    }),
    /操作/,
  )
}))

test('切片2（一对一改绑、抢占退回、无差异保留与文本分页一致性）：覆盖世界书、正则、脚本', withHost(async (host, { start }) => {
  const longLeft = '改绑长正文左' + '甲'.repeat(10_000) + '尾左'
  const longRight = '改绑长正文右' + '乙'.repeat(10_000) + '尾右'
  host.addCard(CARD_A, wrap({
    name: '卡A',
    character_book: {
      entries: [
        { id: 1, comment: '同名组', content: '一模一样的正文', depth: 2 },
        { id: 2, comment: '同名组', content: longLeft, depth: 3 },
      ],
    },
    extensions: {
      regex_scripts: [
        { id: 'rx-1', scriptName: '克隆正则', findRegex: '/same/', replaceString: 'S' },
        { id: 'rx-2', scriptName: '另一正则', findRegex: '/other/', replaceString: 'O' },
      ],
      tavern_helper: {
        scripts: [
          { id: 'sc-1', name: '脚本A', content: 'a()' },
          { id: 'sc-2', name: '脚本B', content: 'b()' },
        ],
      },
    },
  }))
  host.addCard(CARD_B, wrap({
    name: '卡B',
    character_book: {
      entries: [
        { id: 1, comment: '同名组', content: '一模一样的正文', depth: 2 },
        { id: 2, comment: '同名组', content: longRight, depth: 9 },
      ],
    },
    extensions: {
      regex_scripts: [
        { id: 'rx-1', scriptName: '克隆正则', findRegex: '/same/', replaceString: 'S' },
        { id: 'rx-1', scriptName: '克隆正则', findRegex: '/same/', replaceString: 'S' },
      ],
      tavern_helper: {
        scripts: [
          { id: 'sc-1', name: '脚本A', content: 'a2()' },
          { id: 'sc-2', name: '脚本B', content: 'b2()' },
        ],
      },
    },
  }))

  await start()
  const base = await host.call('card-diff:compare-cards', { left: CARD_A, right: CARD_B })
  const wbL = base.catalog.worldbook.left
  const wbR = base.catalog.worldbook.right
  const rxL = base.catalog.regex.left
  const rxR = base.catalog.regex.right
  const scL = base.catalog.scripts.left
  const scR = base.catalog.scripts.right

  // 1) 世界书：把 L2 抢占改绑到原本无差异自动配对隐藏的 R1（同在「同名组」，绝不自动把 L1-R2 互换配对）
  // 2) 正则：把 L0（克隆正则）改绑到 R1（第二个完全相同的克隆正则），手配无差异条目必须保留显示，R0 退回 added
  // 3) 脚本：把 L0（脚本A）改绑到 R1（脚本B），原搭档 R0（脚本A）与 L1（脚本B）均退回单侧
  const overrides = [
    { group: 'worldbook', action: 'pair', leftKey: wbL[1].key, rightKey: wbR[0].key },
    { group: 'regex', action: 'pair', leftKey: rxL[0].key, rightKey: rxR[1].key },
    { group: 'scripts', action: 'pair', leftKey: scL[0].key, rightKey: scR[1].key },
  ]
  const rebound = await host.call('card-diff:compare-cards', {
    left: CARD_A, right: CARD_B, snapshot: base.snapshot, overrides,
  })

  // 世界书验证
  const wbRows = rebound.changes.filter(c => c.group === 'worldbook' && c.aggregated)
  const wbManual = wbRows.find(c => c.entry.leftKey === wbL[1].key && c.entry.rightKey === wbR[0].key)
  assert.ok(wbManual && wbManual.kind === 'changed')
  assert.equal(wbManual.entry.manual, true)
  assert.equal(wbManual.entry.match, 'manual')
  assert.ok(wbRows.some(c => c.kind === 'removed' && c.entry.leftKey === wbL[0].key), '被抢占的原左搭档应退回单侧删除')
  assert.ok(wbRows.some(c => c.kind === 'added' && c.entry.rightKey === wbR[1].key), '释放的原右搭档应退回单侧新增，绝不互换配对')

  // 正则：无差异手动配对保留可见
  const rxRows = rebound.changes.filter(c => c.group === 'regex' && c.aggregated)
  const rxManualSame = rxRows.find(c => c.entry.leftKey === rxL[0].key && c.entry.rightKey === rxR[1].key)
  assert.ok(rxManualSame, '无差异手动配对条目不得消失')
  assert.equal(rxManualSame.kind, 'unchanged')
  assert.equal(rxManualSame.entry.manual, true)
  assert.equal(rxManualSame.entry.match, 'manual')
  assert.match(rxManualSame.entry.reason, /无差异/)
  assert.deepEqual(rxManualSame.fields, [])
  assert.ok(rxRows.some(c => c.kind === 'added' && c.entry.rightKey === rxR[0].key))
  assert.ok(rxRows.some(c => c.kind === 'removed' && c.entry.leftKey === rxL[1].key))

  // 脚本验证
  const scRows = rebound.changes.filter(c => c.group === 'scripts' && c.aggregated)
  const scManual = scRows.find(c => c.entry.leftKey === scL[0].key && c.entry.rightKey === scR[1].key)
  assert.ok(scManual && scManual.kind === 'changed' && scManual.entry.manual === true)
  assert.ok(scRows.some(c => c.kind === 'added' && c.entry.rightKey === scR[0].key))
  assert.ok(scRows.some(c => c.kind === 'removed' && c.entry.leftKey === scL[1].key))

  // catalog 反映最新的配对关系
  assert.equal(rebound.catalog.worldbook.left.find(i => i.key === wbL[1].key).pairedKey, wbR[0].key)
  assert.equal(rebound.catalog.worldbook.left.find(i => i.key === wbL[0].key).pairedKey, null)

  // 分页续读与 compare-cards-text 在 overrides 下结果一致
  const p1 = await host.call('card-diff:compare-cards', {
    left: CARD_A, right: CARD_B, snapshot: base.snapshot, overrides, offset: 0, maxChanges: 2,
  })
  const p2 = await host.call('card-diff:compare-cards', {
    left: CARD_A, right: CARD_B, snapshot: base.snapshot, overrides, offset: p1.nextOffset, maxChanges: 20,
  })
  assert.equal(p1.changes.length + p2.changes.length, rebound.total)

  const wbContentField = wbManual.fields.find(f => f.relPath === '/content')
  const full = await host.call('card-diff:compare-cards-text', {
    left: CARD_A, right: CARD_B, snapshot: base.snapshot, overrides,
    index: wbManual.index, fieldPath: wbContentField.path, expand: true,
  })
  assert.ok(full.rows.some(r => r.text.includes('改绑长正文左')))

  const wbAddedRow = wbRows.find(c => c.kind === 'added' && c.entry.rightKey === wbR[1].key)
  const addedFull = await host.call('card-diff:compare-cards-text', {
    left: CARD_A, right: CARD_B, snapshot: base.snapshot, overrides,
    index: wbAddedRow.index, expand: true,
  })
  assert.ok(addedFull.rows.some(r => r.text.includes('改绑长正文右')))
}))

test('切片3（手动拆开锁定、fillRemaining 不覆盖手工决定、一键重置保留补配）', withHost(async (host, { start }) => {
  const sameCore = '拆开后绝不允许被fillRemaining重新配对的完全相同长正文一二三四五六'
  const nearA = '自由未配对池待补配核心段落甲乙丙丁戊己庚辛壬癸一二三'
  const nearB = '自由未配对池待补配核心段落甲乙丙丁戊己庚辛壬癸一二四'
  host.addCard(CARD_A, wrap({
    name: '卡A',
    character_book: {
      entries: [
        { id: 1, comment: '待拆开条目', content: sameCore, depth: 1 },
        { id: 2, comment: '左自由改名', content: nearA },
        { id: 3, comment: '手配源左', content: '完全无关的手动配对左侧正文' },
      ],
    },
    extensions: {
      tavern_helper: {
        scripts: [
          { id: 'sc-1', name: '被抢占脚本左', content: nearA },
          { id: 'sc-2', name: '去抢占脚本左', content: 'unrelated()' },
        ],
      },
    },
  }))
  host.addCard(CARD_B, wrap({
    name: '卡B',
    character_book: {
      entries: [
        { id: 1, comment: '待拆开条目', content: sameCore, depth: 2 },
        { id: 9, comment: '右自由改名', content: nearB },
        { id: 8, comment: '手配目标右', content: '完全无关的手动配对右侧正文' },
      ],
    },
    extensions: {
      tavern_helper: {
        scripts: [
          { id: 'sc-1', name: '被抢占脚本左', content: 'target()' },
          { id: 'sc-9', name: '脚本自由右', content: nearB },
        ],
      },
    },
  }))

  await start()
  const fast = await host.call('card-diff:compare-cards', { left: CARD_A, right: CARD_B, mode: 'fast' })
  const wbL = fast.catalog.worldbook.left
  const wbR = fast.catalog.worldbook.right
  const scL = fast.catalog.scripts.left
  const scR = fast.catalog.scripts.right

  // 1) 手动拆开「待拆开条目」；2) 手动配对「手配源左 <-> 手配目标右」；3) 用 scL[1] 抢占 scR[0]，使 scL[0] 退回自由单侧
  const overrides = [
    { group: 'worldbook', action: 'split', leftKey: wbL[0].key, rightKey: wbR[0].key },
    { group: 'worldbook', action: 'pair', leftKey: wbL[2].key, rightKey: wbR[2].key },
    { group: 'scripts', action: 'pair', leftKey: scL[1].key, rightKey: scR[0].key },
  ]

  const filledWithOverrides = await host.call('card-diff:compare-cards', {
    left: CARD_A, right: CARD_B, snapshot: fast.snapshot, mode: 'fast', fillRemaining: true, overrides,
  })
  const wbRows = filledWithOverrides.changes.filter(c => c.group === 'worldbook' && c.aggregated)

  // 手动拆开的两条必须保持单侧（不被 fillRemaining 重配）
  const splitRemoved = wbRows.find(c => c.kind === 'removed' && c.entry.leftKey === wbL[0].key)
  const splitAdded = wbRows.find(c => c.kind === 'added' && c.entry.rightKey === wbR[0].key)
  assert.ok(splitRemoved && splitAdded, '手工拆开的条目在 fillRemaining 后仍应保持单侧未配对')
  assert.equal(splitRemoved.entry.splitLocked, true)
  assert.equal(splitAdded.entry.splitLocked, true)

  // 手动配对保持不变
  const manualPair = wbRows.find(c => c.entry.leftKey === wbL[2].key && c.entry.rightKey === wbR[2].key)
  assert.ok(manualPair && manualPair.kind === 'changed' && manualPair.entry.match === 'manual' && manualPair.entry.manual)

  // 自由未配对池正常补配
  const autoFilledWb = wbRows.find(c => c.entry.leftKey === wbL[1].key && c.entry.rightKey === wbR[1].key)
  assert.ok(autoFilledWb && autoFilledWb.kind === 'changed' && autoFilledWb.entry.match === 'content')

  // 被抢占退回的自由左脚本 scL[0] 与自由右脚本 scR[1] 正常参与剩余补配，而手工配对 (scL[1], scR[0]) 保持锁定
  const scRows = filledWithOverrides.changes.filter(c => c.group === 'scripts' && c.aggregated)
  assert.ok(scRows.some(c => c.entry.leftKey === scL[1].key && c.entry.rightKey === scR[0].key && c.entry.match === 'manual'))
  assert.ok(scRows.some(c => c.entry.leftKey === scL[0].key && c.entry.rightKey === scR[1].key && c.entry.match === 'content'))

  // 拆开后的单侧行可通过 compare-cards-text 展开正文
  const splitText = await host.call('card-diff:compare-cards-text', {
    left: CARD_A, right: CARD_B, snapshot: fast.snapshot, mode: 'fast', fillRemaining: true, overrides,
    index: splitRemoved.index, expand: true,
  })
  assert.ok(splitText.rows.some(r => r.text.includes(sameCore)))

  // 重置手动改绑（传 overrides: [] 且保留 mode + fillRemaining）
  const reset = await host.call('card-diff:compare-cards', {
    left: CARD_A, right: CARD_B, snapshot: fast.snapshot, mode: 'fast', fillRemaining: true, overrides: [],
  })
  const resetWb = reset.changes.filter(c => c.group === 'worldbook' && c.aggregated)
  assert.ok(resetWb.some(c => c.entry.leftKey === wbL[0].key && c.entry.rightKey === wbR[0].key && c.entry.match === 'title-id'))
  assert.ok(resetWb.some(c => c.entry.leftKey === wbL[1].key && c.entry.rightKey === wbR[1].key && c.entry.match === 'content'))
}))

test('切片4（UI 组件）：全量候选改绑、抢占、无差异显示、拆开、补配保留、一键重置、换卡/切模式清空且零写入', withHost(async (host, { start }) => {
  const longLeft = '手工改绑展开全文左' + '甲'.repeat(12_000) + '尾左'
  const nearA = '界面测试自由条目核心正文一二三四五六七八九十'
  const nearB = '界面测试自由条目核心正文一二三四五六七八九九'
  const splitSame = '拆开后禁止自动重配的一模一样正文内容一二三四五六'

  host.addCard(CARD_A, wrap({
    name: '卡A',
    character_book: {
      entries: [
        { id: 1, comment: '相同隐藏', content: '完全相同', depth: 1 },
        { id: 2, comment: '左改名长文', content: longLeft, depth: 2 },
        { id: 3, comment: '待拆开项', content: splitSame, depth: 1 },
        { id: 4, comment: '自由左', content: nearA },
      ],
    },
    extensions: {
      regex_scripts: [
        { id: 'rx-same', scriptName: '同正则', findRegex: '/x/', replaceString: 'y' },
      ],
      tavern_helper: {
        scripts: [
          { id: 'sc-1', name: '脚本源', content: 'a()' },
        ],
      },
    },
  }))
  host.addCard(CARD_B, wrap({
    name: '卡B',
    character_book: {
      entries: [
        { id: 1, comment: '相同隐藏', content: '完全相同', depth: 1 },
        { id: 9, comment: '右改名目标', content: '右侧', depth: 5 },
        { id: 3, comment: '待拆开项', content: splitSame, depth: 9 },
        { id: 8, comment: '自由右', content: nearB },
      ],
    },
    extensions: {
      regex_scripts: [
        { id: 'rx-same', scriptName: '同正则', findRegex: '/x/', replaceString: 'y' },
        { id: 'rx-same', scriptName: '同正则', findRegex: '/x/', replaceString: 'y' },
      ],
      tavern_helper: {
        scripts: [
          { id: 'sc-1', name: '脚本目标', content: 'b()' },
        ],
      },
    },
  }))
  await start()

  const fake = createReact()
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.resolve('lib/client.js')).href + '?rebind=' + Date.now()) }
  finally { delete globalThis.window }
  const client = loaded[0].factory(() => fake.React).__test

  let overlay
  const calls = []
  const ui = {
    callHost(name, args) { calls.push([name, args]); return host.call(name, args) },
    openOverlay(options) { overlay = options.render({ close() {} }); return { close() {} } },
  }
  const storage = globalThis.localStorage
  globalThis.localStorage = { getItem: () => null, setItem() {} }
  let panel
  try { panel = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true })) }
  finally { globalThis.localStorage = storage }

  try {
    host.calls.length = 0
    buttonsOf(panel).find(button => labelOf(button) === '两卡对比').props.onClick()
    fake.unmount()
    const render = () => fake.render(overlay, 'working-overlay')
    const selects = tree => flatten(tree).filter(node => node?.type === 'select')
    const btn = (tree, label) => buttonsOf(tree).find(b => labelOf(b) === label)
    const findRow = (tree, needle) => flatten(tree).find(n => n?.type === 'details' && textOfTree(n).includes(needle))

    let tree = await render()
    selects(tree)[0].props.onChange({ target: { value: CARD_A } })
    tree = await render()
    selects(tree)[1].props.onChange({ target: { value: CARD_B } })
    tree = await render()
    calls.length = 0

    // 1. 首屏只发一次 compare-cards
    btn(tree, '比较工作版').props.onClick()
    tree = await render()
    assert.equal(calls.length, 1)
    assert.equal(calls[0][0], 'card-diff:compare-cards')
    assert.ok(!btn(tree, '重置手动改绑'), '无手工调整时不显示重置按钮')

    // 2. 展开左单侧「左改名长文」，下拉应列出全部右侧世界书条目（含原本无差异隐藏的「相同隐藏」）
    const leftRow = findRow(tree, '左改名长文')
    assert.ok(leftRow)
    leftRow.props.onToggle({ currentTarget: { open: true } })
    tree = await render()
    const openedLeftRow = findRow(tree, '左改名长文')
    const rebindSelect = flatten(openedLeftRow).find(n => n?.type === 'select')
    assert.ok(rebindSelect, '展开聚合条目应显示同分类手动改绑下拉框')
    const options = flatten(rebindSelect).filter(n => n?.type === 'option')
    const sameHiddenOption = options.find(opt => textOfTree(opt).includes('相同隐藏'))
    assert.ok(sameHiddenOption, '候选下拉必须包含原本无差异隐藏的同分类条目')

    // 3. 改绑「左改名长文」到原本无差异自动配对的「相同隐藏」（触发抢占）
    rebindSelect.props.onChange({ target: { value: sameHiddenOption.props.value } })
    tree = await render()
    assert.ok(btn(tree, '重置手动改绑'), '存在手动改绑时应显示重置按钮')
    assert.ok(findRow(tree, '左改名长文 → 相同隐藏'), '新配对聚合行应出现')
    const preemptedRow = findRow(tree, '删除 · 相同隐藏')
    assert.ok(preemptedRow, '被抢占的原左搭档「相同隐藏」应退回单侧删除行')

    // 4. 改绑后展开子字段长文，验证 overrides 随 compare-cards-text 传递且全文一致
    const reboundPairRow = findRow(tree, '左改名长文 → 相同隐藏')
    reboundPairRow.props.onToggle({ currentTarget: { open: true } })
    tree = await render()
    const openedRebound = findRow(tree, '左改名长文 → 相同隐藏')
    const contentSub = flatten(openedRebound).find(n => n?.type === 'details' && textOfTree(n.children?.[0]).includes('/content'))
    assert.ok(contentSub)
    contentSub.props.onToggle({ currentTarget: { open: true } })
    tree = await render()
    const textCall = calls.findLast(([name]) => name === 'card-diff:compare-cards-text')
    assert.ok(Array.isArray(textCall[1].overrides) && textCall[1].overrides.length === 1)
    btn(tree, '展开全文').props.onClick()
    tree = await render()
    assert.ok(textOfTree(tree).includes('甲'.repeat(12_000)))

    // 5. 将被抢占退回的「删除 · 相同隐藏」手动配回到正则以外的世界书？不行；我们把正则里新增的「同正则」手动配回「同正则」或世界书测试「无差异手动配对」：
    // 先将正则新增行（rxR[1]）手动配对到左侧唯一「同正则」（抢占 rxR[0]，且两方所有字段完全一致！）
    const rxAddedRow = findRow(tree, '新增 · 同正则')
    assert.ok(rxAddedRow)
    rxAddedRow.props.onToggle({ currentTarget: { open: true } })
    tree = await render()
    const openedRxAdded = findRow(tree, '新增 · 同正则')
    const rxSelect = flatten(openedRxAdded).find(n => n?.type === 'select')
    const rxTargetOpt = flatten(rxSelect).filter(n => n?.type === 'option').find(opt => textOfTree(opt).includes('同正则'))
    rxSelect.props.onChange({ target: { value: rxTargetOpt.props.value } })
    tree = await render()
    const unchangedRow = findRow(tree, '已手动配对 · 无差异')
    assert.ok(unchangedRow, '手动配对的无差异聚合行不得消失，必须标明「已手动配对 · 无差异」')

    // 6. 对已配对的「待拆开项」点击「拆开」
    const splitTarget = findRow(tree, '待拆开项')
    assert.ok(splitTarget)
    splitTarget.props.onToggle({ currentTarget: { open: true } })
    tree = await render()
    const openedSplit = findRow(tree, '待拆开项')
    const splitBtn = buttonsOf(openedSplit).find(b => labelOf(b) === '拆开')
    assert.ok(splitBtn, '已配对聚合条目应提供「拆开」按钮')
    splitBtn.props.onClick()
    tree = await render()
    assert.ok(findRow(tree, '删除 · 待拆开项'))
    assert.ok(findRow(tree, '新增 · 待拆开项'))

    // 7. 点击「对剩余未配对条目智能配对」：手动配对与手动拆开决定保持不变，自由条目「自由左」和「自由右」补配成功
    const fillBtn = btn(tree, '对剩余未配对条目智能配对')
    assert.ok(fillBtn)
    fillBtn.props.onClick()
    tree = await render()
    assert.ok(findRow(tree, '左改名长文 → 相同隐藏'), '手动改绑在 fillRemaining 后应保留')
    assert.ok(findRow(tree, '已手动配对 · 无差异'), '无差异手动配对在 fillRemaining 后应保留')
    assert.ok(findRow(tree, '删除 · 待拆开项') && findRow(tree, '新增 · 待拆开项'), '手动拆开项在 fillRemaining 后不得被重配')
    assert.ok(findRow(tree, '自由左 → 自由右'), '剩余自由条目应获得智能补配')

    // 8. 点击「重置手动改绑」：仅清空 overrides，保留当前 fast 模式与 fillRemaining 状态
    btn(tree, '重置手动改绑').props.onClick()
    tree = await render()
    assert.ok(!btn(tree, '重置手动改绑'))
    assert.match(textOfTree(tree), /已对剩余未配对条目智能补配/)
    assert.ok(!findRow(tree, '左改名长文 → 相同隐藏'))
    assert.ok(findRow(tree, '自由左 → 自由右'), '重置手动改绑后应保留补配结果')

    // 9. 再次做一个手动拆开，然后切到智能模式并点「比较工作版」，应清空 overrides 与 fillRemaining
    const pairToSplit = findRow(tree, '待拆开项')
    pairToSplit.props.onToggle({ currentTarget: { open: true } })
    tree = await render()
    buttonsOf(findRow(tree, '待拆开项')).find(b => labelOf(b) === '拆开').props.onClick()
    tree = await render()
    assert.ok(btn(tree, '重置手动改绑'))

    btn(tree, '智能模式').props.onClick()
    tree = await render()
    assert.ok(!btn(tree, '重置手动改绑'), '切换模式应清空手动改绑')
    btn(tree, '比较工作版').props.onClick()
    tree = await render()
    const lastCmpCall = calls.findLast(([name]) => name === 'card-diff:compare-cards')
    assert.equal(lastCmpCall[1].mode, 'smart')
    assert.equal(lastCmpCall[1].fillRemaining, undefined)
    assert.equal(lastCmpCall[1].overrides, undefined)

    // 10. 验证切换左/右选卡同样清空
    selects(tree)[0].props.onChange({ target: { value: '' } })
    tree = await render()
    assert.ok(!btn(tree, '重置手动改绑'))

    assert.deepEqual(new Set(host.calls), new Set(['listCards', 'cardRevision', 'readCardRaw']))
  } finally {
    fake.unmount()
  }
}))

test('切片5（智能模式手配差异参考 + UI 分页续读携带 overrides）', withHost(async (host, { start }) => {
  // 创建超过 1 MiB 触发分页的世界书卡（约 25 条，每条约 50 KB 预览/属性）
  const leftEntries = Array.from({ length: 24 }, (_, i) => ({
    id: i + 1,
    comment: '大条目L-' + i,
    content: '正文L-' + i + '-' + '甲'.repeat(100),
    extra: '填充'.repeat(28_000),
  }))
  const rightEntries = Array.from({ length: 24 }, (_, i) => ({
    id: i + 100,
    comment: '大条目R-' + i,
    content: '正文R-' + i + '-' + '乙'.repeat(100),
    extra: '填充B'.repeat(28_000),
  }))
  host.addCard(CARD_A, wrap({ name: '分页卡A', character_book: { entries: leftEntries } }))
  host.addCard(CARD_B, wrap({ name: '分页卡B', character_book: { entries: rightEntries } }))
  await start()

  const fake = createReact()
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.resolve('lib/client.js')).href + '?rebind5=' + Date.now()) }
  finally { delete globalThis.window }
  const client = loaded[0].factory(() => fake.React).__test

  let overlay
  const calls = []
  const ui = {
    callHost(name, args) { calls.push([name, args]); return host.call(name, args) },
    openOverlay(options) { overlay = options.render({ close() {} }); return { close() {} } },
  }
  const storage = globalThis.localStorage
  globalThis.localStorage = { getItem: () => null, setItem() {} }
  let panel
  try { panel = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true })) }
  finally { globalThis.localStorage = storage }

  try {
    buttonsOf(panel).find(button => labelOf(button) === '两卡对比').props.onClick()
    fake.unmount()
    const render = () => fake.render(overlay, 'working-overlay')
    const selects = tree => flatten(tree).filter(node => node?.type === 'select')
    const btn = (tree, label) => buttonsOf(tree).find(b => labelOf(b) === label)
    const findRow = (tree, needle) => flatten(tree).find(n => n?.type === 'details' && textOfTree(n).includes(needle))

    let tree = await render()
    selects(tree)[0].props.onChange({ target: { value: CARD_A } })
    tree = await render()
    selects(tree)[1].props.onChange({ target: { value: CARD_B } })
    tree = await render()
    btn(tree, '智能模式').props.onClick()
    tree = await render()
    btn(tree, '比较工作版').props.onClick()
    tree = await render()

    // 手动配对第一条左侧大条目到第一条右侧大条目
    const firstRow = findRow(tree, '大条目L-0')
    firstRow.props.onToggle({ currentTarget: { open: true } })
    tree = await render()
    const sel = flatten(findRow(tree, '大条目L-0')).find(n => n?.type === 'select')
    const optR0 = flatten(sel).filter(n => n?.type === 'option').find(o => textOfTree(o).includes('大条目R-0'))
    sel.props.onChange({ target: { value: optR0.props.value } })
    tree = await render()

    const pairedRow = findRow(tree, '大条目L-0 → 大条目R-0')
    assert.ok(pairedRow)
    assert.match(textOfTree(pairedRow), /已手动配对/)
    assert.match(textOfTree(pairedRow), /差异约 \d+%/)

    const moreBtn = btn(tree, '读取更多差异')
    assert.ok(moreBtn, '超过 1 MiB 时应出现「读取更多差异」')
    calls.length = 0
    moreBtn.props.onClick()
    tree = await render()
    assert.equal(calls[0][0], 'card-diff:compare-cards')
    assert.ok(calls[0][1].offset > 0)
    assert.ok(Array.isArray(calls[0][1].overrides) && calls[0][1].overrides.length === 1)
    assert.equal(calls[0][1].mode, 'smart')
    assert.ok(findRow(tree, '大条目L-0 → 大条目R-0'), '翻页后前页手工配对行仍保留')
  } finally {
    fake.unmount()
  }
}))

test('切片6（审查回归）：catalog 与改绑候选展示配对依据及核心内容差异百分比参考，大卡/超预算有界保护', withHost(async (host, { start }) => {
  const baseBody = '这是用于检验手动改绑候选参考差异百分比的核心文本段落甲乙丙丁戊己庚辛'
  const nearBody = '这是用于检验手动改绑候选参考差异百分比的核心文本段落甲乙丙丁戊己庚壬'
  host.addCard(CARD_A, wrap({
    name: '卡A',
    character_book: {
      entries: [
        { id: 1, comment: '相同隐藏', content: '完全相同的一段话', depth: 1 },
        { id: 'u-left', comment: '同名不同文', content: baseBody },
        { id: 2, comment: '纯左侧项', content: '完全不同的一段左侧文字AAAAAAAAAAAAAA' },
      ],
    },
  }))
  host.addCard(CARD_B, wrap({
    name: '卡B',
    character_book: {
      entries: [
        { id: 1, comment: '相同隐藏', content: '完全相同的一段话', depth: 1 },
        { id: 'u-right', comment: '同名不同文', content: '另一段完全不同的右侧文字BBBBBBBBBBBBBB' },
        { id: 9, comment: '改名近文右', content: nearBody },
      ],
    },
  }))
  await start()

  // 1. 智能模式返回 catalog[].match / diffRatio 与 entry.candidateHints
  const smart = await host.call('card-diff:compare-cards', { left: CARD_A, right: CARD_B, mode: 'smart' })
  const sameLeftCat = smart.catalog.worldbook.left.find(i => i.title === '相同隐藏')
  assert.equal(sameLeftCat.match, 'title')
  assert.equal(sameLeftCat.diffRatio, 0)

  const leftOnlyRow = smart.changes.find(c => c.group === 'worldbook' && c.kind === 'removed' && c.entry.titleFrom === '同名不同文')
    || smart.changes.find(c => c.group === 'worldbook' && c.entry.titleFrom === '同名不同文')
  assert.ok(leftOnlyRow)
  assert.ok(leftOnlyRow.entry.candidateHints, '智能模式下应提供 candidateHints')
  const rightSameTitleCat = smart.catalog.worldbook.right.find(i => i.title === '同名不同文')
  const rightNearCat = smart.catalog.worldbook.right.find(i => i.title === '改名近文右')
  assert.equal(leftOnlyRow.entry.candidateHints[rightSameTitleCat.key]?.match, 'title')
  assert.ok(Number.isFinite(leftOnlyRow.entry.candidateHints[rightSameTitleCat.key]?.diffRatio))
  assert.ok(Number.isFinite(leftOnlyRow.entry.candidateHints[rightNearCat.key]?.diffRatio))

  // 2. UI 下拉候选中清晰展示配对依据与差异百分比参考
  const fake = createReact()
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.resolve('lib/client.js')).href + '?rebind6=' + Date.now()) }
  finally { delete globalThis.window }
  const client = loaded[0].factory(() => fake.React).__test

  let overlay
  const ui = {
    callHost(name, args) { return host.call(name, args) },
    openOverlay(options) { overlay = options.render({ close() {} }); return { close() {} } },
  }
  const storage = globalThis.localStorage
  globalThis.localStorage = { getItem: () => null, setItem() {} }
  let panel
  try { panel = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true })) }
  finally { globalThis.localStorage = storage }

  try {
    buttonsOf(panel).find(button => labelOf(button) === '两卡对比').props.onClick()
    fake.unmount()
    const render = () => fake.render(overlay, 'working-overlay')
    const selects = tree => flatten(tree).filter(node => node?.type === 'select')
    const btn = (tree, label) => buttonsOf(tree).find(b => labelOf(b) === label)
    const findRow = (tree, needle) => flatten(tree).find(n => n?.type === 'details' && textOfTree(n).includes(needle))

    let tree = await render()
    selects(tree)[0].props.onChange({ target: { value: CARD_A } })
    tree = await render()
    selects(tree)[1].props.onChange({ target: { value: CARD_B } })
    tree = await render()
    btn(tree, '智能模式').props.onClick()
    tree = await render()
    btn(tree, '比较工作版').props.onClick()
    tree = await render()

    const row = findRow(tree, '同名不同文')
    row.props.onToggle({ currentTarget: { open: true } })
    tree = await render()
    const sel = flatten(findRow(tree, '同名不同文')).find(n => n?.type === 'select')
    const opts = flatten(sel).filter(n => n?.type === 'option').map(textOfTree)
    const sameTitleOpt = opts.find(t => t.includes('同名不同文'))
    const sameHiddenOpt = opts.find(t => t.includes('相同隐藏'))
    assert.match(sameTitleOpt, /同名/)
    assert.match(sameTitleOpt, /差异约 \d+%/)
    assert.match(sameHiddenOpt, /已配对.*同名匹配.*差异约 0%/)
    assert.match(sameHiddenOpt, /差异约 \d+%/)
  } finally {
    fake.unmount()
  }
}))

test('切片7（审查回归）：overrides 重复改绑归并防膨胀且在客户端/服务端拦截超 200 KB 入参', withHost(async (host, { start }) => {
  host.addCard(CARD_A, wrap({
    name: '卡A',
    character_book: {
      entries: [
        { id: 1, comment: '条目L1', content: 'A1' },
        { id: 2, comment: '条目L2', content: 'A2' },
      ],
    },
  }))
  host.addCard(CARD_B, wrap({
    name: '卡B',
    character_book: {
      entries: [
        { id: 10, comment: '条目R1', content: 'B1' },
        { id: 20, comment: '条目R2', content: 'B2' },
      ],
    },
  }))
  await start()

  const base = await host.call('card-diff:compare-cards', { left: CARD_A, right: CARD_B })
  const l0 = base.catalog.worldbook.left[0].key
  const r0 = base.catalog.worldbook.right[0].key

  // 1. 服务端校验 overrides 超过 200 KB（204,800 bytes，且在宿主 256 KB 闸门以内）时拒绝
  const hugeOverrides = Array.from({ length: 1200 }, (_, idx) => ({
    group: 'worldbook',
    action: 'pair',
    leftKey: l0 + '#' + 'x'.repeat(30) + idx,
    rightKey: r0 + '#' + 'y'.repeat(30) + idx,
  }))
  const hugeBytes = Buffer.byteLength(JSON.stringify(hugeOverrides), 'utf8')
  assert.ok(hugeBytes > 200 * 1024 && hugeBytes < 250 * 1024, '测试负载应在 200 KB 到 250 KB 之间，实际: ' + hugeBytes)
  await assert.rejects(
    () => host.call('card-diff:compare-cards', { left: CARD_A, right: CARD_B, snapshot: base.snapshot, overrides: hugeOverrides }),
    /200 KB|过大/,
  )

  // 2. 客户端多次反复改绑同组条目会归并，不会线性堆叠重复记录
  const fake = createReact()
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.resolve('lib/client.js')).href + '?rebind7=' + Date.now()) }
  finally { delete globalThis.window }
  const client = loaded[0].factory(() => fake.React).__test

  let overlay
  const calls = []
  const ui = {
    callHost(name, args) { calls.push([name, args]); return host.call(name, args) },
    openOverlay(options) { overlay = options.render({ close() {} }); return { close() {} } },
  }
  const storage = globalThis.localStorage
  globalThis.localStorage = { getItem: () => null, setItem() {} }
  let panel
  try { panel = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true })) }
  finally { globalThis.localStorage = storage }

  try {
    buttonsOf(panel).find(button => labelOf(button) === '两卡对比').props.onClick()
    fake.unmount()
    const render = () => fake.render(overlay, 'working-overlay')
    const selects = tree => flatten(tree).filter(node => node?.type === 'select')
    const btn = (tree, label) => buttonsOf(tree).find(b => labelOf(b) === label)
    const findRow = (tree, needle) => flatten(tree).find(n => n?.type === 'details' && textOfTree(n).includes(needle))

    let tree = await render()
    selects(tree)[0].props.onChange({ target: { value: CARD_A } })
    tree = await render()
    selects(tree)[1].props.onChange({ target: { value: CARD_B } })
    tree = await render()
    btn(tree, '比较工作版').props.onClick()
    tree = await render()

    // 对「条目L1」反复配对 R1 -> R2 -> R1 -> R2（每次都带新请求）
    for (const targetTitle of ['条目R1', '条目R2', '条目R1', '条目R2']) {
      const row = findRow(tree, '条目L1')
      row.props.onToggle({ currentTarget: { open: true } })
      tree = await render()
      const sel = flatten(findRow(tree, '条目L1')).find(n => n?.type === 'select')
      const opt = flatten(sel).filter(n => n?.type === 'option').find(o => textOfTree(o).includes(targetTitle))
      sel.props.onChange({ target: { value: opt.props.value } })
      tree = await render()
    }
    const lastOverrides = calls.findLast(([name]) => name === 'card-diff:compare-cards')[1].overrides
    assert.ok(lastOverrides.length <= 2, '反复改绑同一条目应归并冗余历史，实际长度: ' + lastOverrides.length)
  } finally {
    fake.unmount()
  }
}))


test('回归修复：先手动配对抢占再手动拆开时 compactOverrides 不得误删前置 pair 污染原搭档 splitLocked', withHost(async (host, { start }) => {
  const nearLeft = '被抢占释放后仍应参与智能补配的相似正文甲乙丙丁戊己庚辛壬癸'
  const nearRight = '被抢占释放后仍应参与智能补配的相似正文甲乙丙丁戊己庚辛壬子'
  host.addCard(CARD_A, wrap({
    name: '卡A',
    character_book: {
      entries: [
        { id: 1, comment: '条目甲', content: '完全无关的左侧甲正文' },
        { id: 2, comment: '条目乙', content: nearLeft },
      ],
    },
  }))
  host.addCard(CARD_B, wrap({
    name: '卡B',
    character_book: {
      entries: [
        { id: 1, comment: '条目甲', content: nearRight },
        { id: 2, comment: '条目乙', content: '完全无关的右侧乙正文' },
      ],
    },
  }))
  await start()

  const fake = createReact()
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.resolve('lib/client.js')).href + '?rebind-split-bug=' + Date.now()) }
  finally { delete globalThis.window }
  const client = loaded[0].factory(() => fake.React).__test

  let overlay
  const ui = {
    callHost(name, args) { return host.call(name, args) },
    openOverlay(options) { overlay = options.render({ close() {} }); return { close() {} } },
  }
  const storage = globalThis.localStorage
  globalThis.localStorage = { getItem: () => null, setItem() {} }
  let panel
  try { panel = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true })) }
  finally { globalThis.localStorage = storage }

  try {
    buttonsOf(panel).find(button => labelOf(button) === '两卡对比').props.onClick()
    fake.unmount()
    const render = () => fake.render(overlay, 'working-overlay')
    const selects = tree => flatten(tree).filter(node => node?.type === 'select')
    const btn = (tree, label) => buttonsOf(tree).find(b => labelOf(b) === label)
    const findRow = (tree, needle) => flatten(tree).find(n => n?.type === 'details' && textOfTree(n).includes(needle))

    let tree = await render()
    selects(tree)[0].props.onChange({ target: { value: CARD_A } })
    tree = await render()
    selects(tree)[1].props.onChange({ target: { value: CARD_B } })
    tree = await render()
    btn(tree, '比较工作版').props.onClick()
    tree = await render()

    // 1. 将左「条目甲」(L0) 手动改配给右「条目乙」(R1)，从而抢占拆散原 L0-R0 与 L1-R1
    const rowJia = findRow(tree, '条目甲')
    rowJia.props.onToggle({ currentTarget: { open: true } })
    tree = await render()
    const sel = flatten(findRow(tree, '条目甲')).find(n => n?.type === 'select')
    const optYi = flatten(sel).filter(n => n?.type === 'option').find(o => textOfTree(o).includes('条目乙'))
    sel.props.onChange({ target: { value: optYi.props.value } })
    tree = await render()

    // 2. 紧接着把刚手动配好的「条目甲 → 条目乙」点击「拆开」
    const manualPair = findRow(tree, '条目甲 → 条目乙')
    manualPair.props.onToggle({ currentTarget: { open: true } })
    tree = await render()
    buttonsOf(findRow(tree, '条目甲 → 条目乙')).find(b => labelOf(b) === '拆开').props.onClick()
    tree = await render()

    // 3. 点击「对剩余未配对条目智能配对」：只有 L0(左甲) 和 R1(右乙) 是手动拆开锁定，
    // 被抢占释放出来的 L1(左乙: nearLeft) 与 R0(右甲: nearRight) 必须自由补配成「条目乙 → 条目甲」！
    const fillBtn = btn(tree, '对剩余未配对条目智能配对')
    assert.ok(fillBtn, '被抢占释放的原搭档仍属自由未配对池，应可触发智能补配')
    fillBtn.props.onClick()
    tree = await render()
    assert.ok(findRow(tree, '条目乙 → 条目甲'), '被抢占释放的原搭档不得被误标为 splitLocked，应成功智能补配')
  } finally {
    fake.unmount()
  }
}))

test('规格一致性补齐：快速补配态下手动配对行自身展示 diffRatio，且自由池补配执行完整四阶段智能配对并按分类独立预算', withHost(async (host, { start }) => {
  // 场景：左卡有 1 条「同名组」(L0) + 1 条「抢占源」(L1)，右卡有 2 条「同名组」(R0, R1)
  // 首轮快速模式将 L0 与 R0 同名同 ID 配对；随后手动用 L1 抢占 R0，使 L0 被释放回自由池，与 R1 构成自由池唯一同名对。
  // L0 与 R1 正文差异 > 1/3（单步 pairByContent 不会配，完整 pairSmart 的唯一同名阶段会配并附上 diffRatio）。
  // 同时世界书放入多条同词库重排长无名条目耗尽世界书预算，验证不会连坐导致 scripts 的短脚本补配被跳过。
  const baseSegs = Array.from({ length: 80 }, (_, idx) => `共享词库段${String(idx).padStart(2, '0')}验证密集对齐预算隔离`)
  const makeDense = (step, idx) => ({
    id: 500 + idx,
    comment: '',
    content: Array.from({ length: 80 }, (_, k) => baseSegs[(k * step + idx * 9) % 80]).join(''),
  })
  host.addCard(CARD_A, wrap({
    name: '卡A',
    character_book: {
      entries: [
        { id: 1, comment: '同名组', content: '完全重写的左侧长段落一二三四五六七八九十' },
        { id: 3, comment: '抢占源', content: '抢占源正文甲乙丙丁戊己庚辛' },
        ...[1, 3, 7, 9, 11, 13, 17].map((st, i) => makeDense(st, i)),
      ],
    },
    extensions: {
      tavern_helper: {
        scripts: [
          { id: 1, name: '旧名短脚本', content: 'function calcDamage(a, b) { return a * 2 + b }' },
        ],
      },
    },
  }))
  host.addCard(CARD_B, wrap({
    name: '卡B',
    character_book: {
      entries: [
        { id: 1, comment: '同名组', content: '右0正文甲乙丙丁' },
        { id: 9, comment: '同名组', content: '风马牛不相及的右侧文字ZZZZZZZZZZ' },
        ...[19, 21, 23, 27, 29, 31, 33].map((st, i) => makeDense(st, 20 + i)),
      ],
    },
    extensions: {
      tavern_helper: {
        scripts: [
          { id: 9, name: '新名短脚本', content: 'function calcDamage(a, b) { return a * 3 + b }' },
        ],
      },
    },
  }))
  await start()

  const base = await host.call('card-diff:compare-cards', { left: CARD_A, right: CARD_B, mode: 'fast' })
  const wbL = base.catalog.worldbook.left
  const wbR = base.catalog.worldbook.right
  // 手动用 L1(抢占源) 抢占 R0(同名组第1条)，将原搭档 L0(同名组) 释放进自由池，与 R1(同名组) 构成自由池唯一同名对
  const overrides = [
    { group: 'worldbook', action: 'pair', leftKey: wbL[1].key, rightKey: wbR[0].key },
  ]
  const res = await host.call('card-diff:compare-cards', {
    left: CARD_A, right: CARD_B, snapshot: base.snapshot, mode: 'fast', fillRemaining: true, overrides,
  })

  const wbRows = res.changes.filter(c => c.group === 'worldbook' && c.aggregated)
  // 1. 快速补配态下，手动配对行 (L1 -> R0) 自身也应计算 diffRatio
  const manualRow = wbRows.find(c => c.entry.leftKey === wbL[1].key && c.entry.rightKey === wbR[0].key)
  assert.ok(manualRow)
  assert.equal(typeof manualRow.entry.diffRatio, 'number', '快速补配态下手动配对行自身应携带 diffRatio 参考')

  // 2. 自由池中的 L0 与 R1 虽正文差异 > 1/3，但作为自由池唯一同名条目应通过完整智能补配成对并携带 diffRatio
  const sameTitleFilled = wbRows.find(c => c.entry.leftKey === wbL[0].key && c.entry.rightKey === wbR[1].key)
  assert.ok(sameTitleFilled && sameTitleFilled.kind === 'changed', '自由池唯一同名条目应在智能补配中配对')
  assert.equal(typeof sameTitleFilled.entry.diffRatio, 'number')

  // 3. 世界书超预算不得连坐跳过脚本分类的短脚本内容近似补配
  assert.equal(res.pairingMeta.groups.worldbook.budgetSkipped, true)
  assert.equal(res.pairingMeta.groups.scripts.budgetSkipped, false)
  const scRows = res.changes.filter(c => c.group === 'scripts' && c.aggregated)
  assert.equal(scRows.length, 1)
  assert.equal(scRows[0].kind, 'changed', '脚本分类拥有独立预算，短脚本应正常完成内容近似补配')
}))

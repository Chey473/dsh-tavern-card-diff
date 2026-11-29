// 票 13 验收测试：两卡对比备选开场白默认模糊配对与手动改绑（故事 41）
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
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
    const dir = await mkdtemp(path.join(os.tmpdir(), 'card-greetings-13-'))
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

test('切片1：默认快速模式与智能模式统一执行备选开场白全文一致跨位配对与三层模糊配对加速，主开场白归属核心字段，支持长文展开与超预算诚实提示', withHost(async (host, { start }) => {
  const longBase = '序幕：星陨之夜的观测塔顶。\n' + '夜风吹拂着古老的星盘刻度，银白月光洒在石阶之上。\n'.repeat(420)
  const longEdited = '序幕：星陨之夜的皇家观测塔顶。\n' + '夜风吹拂着古老的星盘刻度，银白月光洒在石阶之上。\n'.repeat(420) + '她转身递来滚烫的红茶。'
  const nearLeft = '第二幕：雨夜酒馆的角落。\n壁炉柴火噼啪作响，吟游诗人低声弹拨着鲁特琴，杯中麦酒泛起细密泡沫。'
  const nearRight = '第二幕：雨夜酒馆的角落。\n壁炉柴火温暖跳跃，老吟游诗人轻声弹拨着鲁特琴，木杯中麦酒泛起琥珀色泡沫。'

  host.addCard(CARD_A, wrap({
    name: '卡A',
    first_mes: '主开场白旧版正文',
    alternate_greetings: [
      '重复相同开场白：清晨的集市人声鼎沸。',
      nearLeft,
      longBase,
      '重复相同开场白：清晨的集市人声鼎沸。',
      '仅左卡独有的荒原篝火开场白，狂风卷起漫天黄沙与枯草。',
    ],
  }))
  host.addCard(CARD_B, wrap({
    name: '卡B',
    first_mes: '主开场白新版正文',
    alternate_greetings: [
      '仅右卡独有的深海潜航开场白，幽蓝水母在舷窗外静静漂浮。',
      '重复相同开场白：清晨的集市人声鼎沸。',
      longEdited,
      '重复相同开场白：清晨的集市人声鼎沸。',
      nearRight,
    ],
  }))

  await start()

  for (const mode of ['fast', 'smart']) {
    const res = await host.call('card-diff:compare-cards', { left: CARD_A, right: CARD_B, mode })
    assert.equal(res.mode, mode)

    // 1) 单值主开场白 first_mes 仍归属 core 且非聚合
    const firstMes = res.changes.find(c => c.path === '/first_mes')
    assert.ok(firstMes && firstMes.group === 'core' && !firstMes.aggregated)
    // 不得残留整段 /alternate_greetings 数组行
    assert.ok(!res.changes.some(c => c.path === '/alternate_greetings'))

    // 2) 备选开场白按单条目卡片聚合：2 条跨位全文一致自动隐藏，2 条跨位模糊配对修改，1 条左删，1 条右增
    const grRows = res.changes.filter(c => c.group === 'greetings')
    assert.equal(grRows.length, 4)
    assert.ok(grRows.every(c => c.aggregated === true))
    assert.equal(res.pairingMeta.groups.greetings.paired, 4)
    assert.equal(res.pairingMeta.groups.greetings.removed, 1)
    assert.equal(res.pairingMeta.groups.greetings.added, 1)

    // 跨位模糊配对 1：L1 -> R4
    const pairNear = grRows.find(c => c.kind === 'changed' && c.entry.indexFrom === 1 && c.entry.indexTo === 4)
    assert.ok(pairNear, mode + ' 模式下应自动跨位置模糊配对 L1 -> R4')
    assert.equal(pairNear.entry.match, 'content')
    assert.ok(pairNear.entry.diffRatio > 0 && pairNear.entry.diffRatio <= 0.55)
    assert.match(pairNear.entry.titleFrom, /开场白 #2.*雨夜酒馆/)
    assert.match(pairNear.entry.titleTo, /开场白 #5.*雨夜酒馆/)

    // 跨位长文模糊配对 2：L2 -> R2（>10,000 字）
    const pairLong = grRows.find(c => c.kind === 'changed' && c.entry.indexFrom === 2 && c.entry.indexTo === 2)
    assert.ok(pairLong, mode + ' 模式下长开场白应通过三层加速精准配对')
    assert.equal(pairLong.entry.match, 'content')
    assert.ok(pairLong.entry.diffRatio > 0 && pairLong.entry.diffRatio <= 0.55)

    // 无关单侧开场白绝不按序号强行错配（L4 与 R0 各自独立为 removed / added）
    const onlyLeft = grRows.find(c => c.kind === 'removed')
    const onlyRight = grRows.find(c => c.kind === 'added')
    assert.equal(onlyLeft?.entry.indexFrom, 4)
    assert.equal(onlyRight?.entry.indexTo, 0)

    // 3) 可读多行纯文本差异展示（超 8000 字窗口 + 展开全文，不混入 JSON 包装）
    const winText = await host.call('card-diff:compare-cards-text', {
      left: CARD_A, right: CARD_B, snapshot: res.snapshot, mode, index: pairLong.index, expand: false,
    })
    assert.equal(winText.windowed, true)
    const fullText = await host.call('card-diff:compare-cards-text', {
      left: CARD_A, right: CARD_B, snapshot: res.snapshot, mode, index: pairLong.index, expand: true,
    })
    assert.equal(fullText.windowed, false)
    assert.ok(fullText.rows.some(r => r.text.includes('她转身递来滚烫的红茶')))
    assert.ok(!fullText.rows.some(r => r.text.startsWith('[')))

    const addedText = await host.call('card-diff:compare-cards-text', {
      left: CARD_A, right: CARD_B, snapshot: res.snapshot, mode, index: onlyRight.index, expand: true,
    })
    assert.equal(addedText.present.from, false)
    assert.equal(addedText.present.to, true)
    assert.ok(addedText.rows.some(r => r.text.includes('幽蓝水母')))
  }

  // 4) 极端超规模触及预算上限跳过时在 pairingMeta.groups.greetings 与 budgetReasons（前缀「开场白：」）如实提示，绝不按序号错配
  await host.diskField(CARD_A, '/data/alternate_greetings', Array.from({ length: 150 }, (_, i) => `左开场白#${i}：独立场景甲-${i}`))
  await host.diskField(CARD_B, '/data/alternate_greetings', Array.from({ length: 150 }, (_, i) => `右开场白#${i}：独立场景乙-${i}`))
  const over = await host.call('card-diff:compare-cards', { left: CARD_A, right: CARD_B, mode: 'fast' })
  assert.equal(over.pairingMeta.budgetSkipped, true)
  assert.equal(over.pairingMeta.groups.greetings.budgetSkipped, true)
  assert.ok(over.pairingMeta.budgetReasons.some(r => r.startsWith('开场白：')))
  assert.equal(over.pairingMeta.groups.greetings.paired, 0)
  assert.equal(over.pairingMeta.groups.greetings.removed, 150)
  assert.equal(over.pairingMeta.groups.greetings.added, 150)

  // 5) 若某侧 alternate_greetings 为非数组异常类型，保留给常规 diff 而不崩
  await host.diskField(CARD_A, '/data/alternate_greetings', '异常非数组值')
  await host.diskField(CARD_B, '/data/alternate_greetings', ['正常开场白'])
  const abnormal = await host.call('card-diff:compare-cards', { left: CARD_A, right: CARD_B })
  assert.ok(abnormal.changes.some(c => c.path === '/alternate_greetings' && !c.aggregated))
}))

test('切片2：默认快速模式下备选开场白全量 catalog、候选近似度提示、抢占退回、手配无差异保留、拆开锁定与智能补配、重置及分页文本一致性', withHost(async (host, { start }) => {
  const sameText = '完全相同的隐藏开场白：钟声回荡在王都广场上空。'
  const nearA = '被抢占释放后可自由补配的开场白：月下森林的精灵向导轻轻拨开银色枝叶，示意你跟上脚步。'
  const nearB = '被抢占释放后可自由补配的开场白：月夜森林里的精灵向导悄然拨开银白枝叶，低声示意你跟紧。'
  const longManual = '手动改绑分页续读长开场白：\n' + '蒸汽列车的汽笛划破拂晓浓雾，铁轨在脚下规律震颤。\n'.repeat(380)

  host.addCard(CARD_A, wrap({
    name: '卡A',
    alternate_greetings: [
      sameText,
      longManual,
      nearA,
      '左侧待拆开的近似开场白：海风咸湿，灯塔光束扫过漆黑礁石与翻涌白浪。',
    ],
  }))
  host.addCard(CARD_B, wrap({
    name: '卡B',
    alternate_greetings: [
      sameText,
      sameText,
      '完全无关的右侧赛博朋克霓虹雨夜街头追逐开场白。',
      nearB,
      '右侧待拆开的近似开场白：海风微咸，灯塔光束掠过漆黑礁石与汹涌海浪。',
    ],
  }))

  await start()
  const base = await host.call('card-diff:compare-cards', { left: CARD_A, right: CARD_B })
  assert.equal(base.mode, 'fast')

  // 1) catalog.greetings 包含全量左右备选开场白（含全文一致自动隐藏项），且不夹带长正文
  assert.ok(base.catalog?.greetings)
  const grL = base.catalog.greetings.left
  const grR = base.catalog.greetings.right
  assert.equal(grL.length, 4)
  assert.equal(grR.length, 5)
  assert.equal(grL[0].pairedKey, grR[0].key)
  assert.equal(grL[0].diffRatio, 0)
  assert.ok(!JSON.stringify(base.catalog.greetings).includes('蒸汽列车的汽笛划破拂晓浓雾，铁轨在脚下规律震颤。\n蒸汽列车'))

  // 2) 默认快速模式下，未配对与已配对开场白均附带对侧全部候选的 diffRatio 近似度提示（含隐藏项）
  const leftUnpaired = base.changes.find(c => c.group === 'greetings' && c.kind === 'removed' && c.entry.leftKey === grL[1].key)
  assert.ok(leftUnpaired)
  assert.ok(leftUnpaired.entry.candidateHints, '默认快速模式下备选开场白也应提供 candidateHints 近似度参考')
  assert.ok(Number.isFinite(leftUnpaired.entry.candidateHints[grR[0].key]?.diffRatio), '候选提示应覆盖原本全文一致而隐藏的条目')
  assert.ok(Number.isFinite(leftUnpaired.entry.candidateHints[grR[2].key]?.diffRatio))

  // 跨分类改绑（worldbook <-> greetings）必须拒绝
  await assert.rejects(
    () => host.call('card-diff:compare-cards', {
      left: CARD_A, right: CARD_B, snapshot: base.snapshot,
      overrides: [{ group: 'worldbook', action: 'pair', leftKey: grL[0].key, rightKey: grR[0].key }],
    }),
    /条目不存在|同一分类/,
  )

  // 3) 手动改绑操作组合验证：
  // - 将 L1(longManual) 抢占配对到 R3(nearB)，使原本自动配对的 L2(nearA) 退回自由未配对单侧！
  // - 将 L0(sameText) 改绑到 R1(第2条 sameText)，原 R0 退回单侧新增，且 L0<->R1 手动配对无差异保留显示！
  // - 将 L3 <-> R4（海风灯塔）手动拆开锁定为左右两条单侧项！
  const overrides = [
    { group: 'greetings', action: 'pair', leftKey: grL[1].key, rightKey: grR[3].key },
    { group: 'greetings', action: 'pair', leftKey: grL[0].key, rightKey: grR[1].key },
    { group: 'greetings', action: 'split', leftKey: grL[3].key, rightKey: grR[4].key },
  ]
  const rebound = await host.call('card-diff:compare-cards', {
    left: CARD_A, right: CARD_B, snapshot: base.snapshot, overrides,
  })
  const rows = rebound.changes.filter(c => c.group === 'greetings')

  // 手动抢占配对行在默认 fast 模式下同样附带 diffRatio
  const manualLong = rows.find(c => c.entry.leftKey === grL[1].key && c.entry.rightKey === grR[3].key)
  assert.ok(manualLong && manualLong.kind === 'changed' && manualLong.entry.manual === true)
  assert.equal(typeof manualLong.entry.diffRatio, 'number')

  // 被抢占释放的原搭档 L2(nearA) 退回未配对单侧且非 splitLocked
  const preemptedL2 = rows.find(c => c.kind === 'removed' && c.entry.leftKey === grL[2].key)
  assert.ok(preemptedL2 && preemptedL2.entry.splitLocked === false)

  // 手动配对的无差异开场白保留显示并标明「已手动配对 · 无差异」
  const manualSame = rows.find(c => c.entry.leftKey === grL[0].key && c.entry.rightKey === grR[1].key)
  assert.ok(manualSame, '手动配对的无差异开场白必须保留显示')
  assert.equal(manualSame.kind, 'unchanged')
  assert.equal(manualSame.entry.diffRatio, 0)
  assert.match(manualSame.entry.reason, /已手动配对 · 无差异/)

  // 手动拆开锁定为左右两条单侧项
  const splitL = rows.find(c => c.kind === 'removed' && c.entry.leftKey === grL[3].key)
  const splitR = rows.find(c => c.kind === 'added' && c.entry.rightKey === grR[4].key)
  assert.ok(splitL?.entry.splitLocked && splitR?.entry.splitLocked)

  // 4) 触发 fillRemaining 时，手动拆开的 L3/R4 绝不被重配；分页续读与 compare-cards-text 与改绑态严格一致
  const filled = await host.call('card-diff:compare-cards', {
    left: CARD_A, right: CARD_B, snapshot: base.snapshot, mode: 'fast', fillRemaining: true, overrides,
  })
  const filledRows = filled.changes.filter(c => c.group === 'greetings')
  assert.ok(filledRows.some(c => c.kind === 'removed' && c.entry.leftKey === grL[3].key && c.entry.splitLocked))
  assert.ok(filledRows.some(c => c.kind === 'added' && c.entry.rightKey === grR[4].key && c.entry.splitLocked))

  const p1 = await host.call('card-diff:compare-cards', {
    left: CARD_A, right: CARD_B, snapshot: base.snapshot, overrides, offset: 0, maxChanges: 2,
  })
  const p2 = await host.call('card-diff:compare-cards', {
    left: CARD_A, right: CARD_B, snapshot: base.snapshot, overrides, offset: p1.nextOffset, maxChanges: 20,
  })
  assert.equal(p1.changes.length + p2.changes.length, rebound.total)

  const textRes = await host.call('card-diff:compare-cards-text', {
    left: CARD_A, right: CARD_B, snapshot: base.snapshot, overrides, index: manualLong.index, expand: true,
  })
  assert.ok(textRes.rows.some(r => r.text.includes('蒸汽列车的汽笛划破拂晓浓雾')))
  assert.ok(textRes.rows.some(r => r.text.includes('月夜森林里的精灵向导')))

  // 5) 一键重置全部手动改绑（overrides: []）恢复自动模糊配对结果
  const reset = await host.call('card-diff:compare-cards', {
    left: CARD_A, right: CARD_B, snapshot: base.snapshot, overrides: [],
  })
  const resetRows = reset.changes.filter(c => c.group === 'greetings')
  assert.ok(resetRows.some(c => c.kind === 'changed' && c.entry.leftKey === grL[2].key && c.entry.rightKey === grR[3].key))
  assert.ok(resetRows.some(c => c.kind === 'changed' && c.entry.leftKey === grL[3].key && c.entry.rightKey === grR[4].key))
  assert.ok(!resetRows.some(c => c.kind === 'unchanged'))
}))

test('切片3（UI 接缝与零写入）：客户端默认快速模式渲染备选开场白卡片、直接展开可读长文分页、全量候选手动改绑/抢占/无差异/拆开/重置，且对工作版与历史零写入零提前结算', withHost(async (host, { start }) => {
  const sameGreeting = '共享隐藏开场白：黄昏的钟楼投下修长剪影。'
  const sharedLongHead = '超长开场白首行：银月城邦的庆典之夜。\n' + '礼花在夜空中绽放，人群沿着运河两岸欢呼雀跃。\n'.repeat(18_000)
  const hugeLeft = sharedLongHead + '她站在拱桥石栏边微笑，左卡专属尾句。'
  const hugeRight = sharedLongHead + '她站在拱桥石栏边向你伸出手，右卡专属尾句。'

  host.addCard(CARD_A, wrap({
    name: '卡A',
    description: '初始描述A',
    first_mes: '主开场白A',
    alternate_greetings: [
      sameGreeting,
      hugeLeft,
      '仅左卡备选开场白：雪山哨所的清晨，寒风拍打着木窗。',
    ],
  }))
  host.addCard(CARD_B, wrap({
    name: '卡B',
    description: '初始描述B',
    first_mes: '主开场白B',
    alternate_greetings: [
      sameGreeting,
      sameGreeting,
      hugeRight,
    ],
  }))

  await start()
  await host.call('card-diff:baseline', { card: CARD_A })
  // 制造一笔尚未落盘的活动滑动窗口改动，验证两卡对比与手动改绑全程绝不提前冲刷结算
  await host.setField(CARD_A, '/data/description', '待落盘未结算的新描述A')
  const indexBefore = await readFile(host.indexPath(), 'utf8')
  const snapBefore = [CARD_A, CARD_B].map(id => [host.snapshot(id), host.revision(id)])

  const fake = createReact()
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.resolve('lib/client.js')).href + '?greetings13=' + Date.now()) }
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

    const render = () => fake.render(overlay, 'working-overlay-13')
    const selects = tree => flatten(tree).filter(node => node?.type === 'select')
    const btn = (tree, label) => buttonsOf(tree).find(b => labelOf(b) === label)
    const findRow = (tree, needle) => flatten(tree).find(n => n?.type === 'details' && n?.props?.['data-working-row'] !== undefined && textOfTree(n).includes(needle))

    let tree = await render()
    selects(tree)[0].props.onChange({ target: { value: CARD_A } })
    tree = await render()
    selects(tree)[1].props.onChange({ target: { value: CARD_B } })
    tree = await render()
    calls.length = 0

    // 1) 默认快速模式直接加载
    btn(tree, '比较工作版').props.onClick()
    tree = await render()
    assert.equal(calls[0][1].mode, 'fast')

    const grPairRow = findRow(tree, '银月城邦')
    assert.ok(grPairRow, '默认快速模式下应直接呈现跨位模糊配对的备选开场白卡片')
    assert.match(textOfTree(grPairRow), /开场白 #2.*→.*开场白 #3/)
    assert.match(textOfTree(grPairRow), /内容近似/)
    assert.match(textOfTree(grPairRow), /差异约 \d+%/)
    assert.match(textOfTree(grPairRow), /正文修改/)

    // 2) 展开该备选开场白卡片：无嵌套子 details，直接加载纯文本差异并支持「展开全文」与「继续读取」分块
    grPairRow.props.onToggle({ currentTarget: { open: true } })
    tree = await render()
    const openedPairRow = findRow(tree, '银月城邦')
    const nestedDetails = flatten(openedPairRow).filter(n => n?.type === 'details' && n !== openedPairRow)
    assert.equal(nestedDetails.length, 0, '备选开场白展开后应直接展示可读正文差异，不得嵌套子属性折叠层')
    assert.ok(btn(tree, '展开全文'))
    btn(tree, '展开全文').props.onClick()
    tree = await render()
    assert.ok(btn(tree, '继续读取'), '超长备选开场白展开全文超过单块上限时应提供继续读取')
    for (let step = 0; step < 8 && btn(tree, '继续读取'); step += 1) {
      btn(tree, '继续读取').props.onClick()
      tree = await render()
    }
    const rawRendered = flatten(tree).filter(node => typeof node === 'string').join('')
    assert.ok(rawRendered.includes('右卡专属尾句。'))

    // 3) 展开左侧未配对开场白，检查候选下拉包含全部右侧备选开场白（含隐藏项）与近似度提示，且不重复序号前缀
    const leftOnlyRow = findRow(tree, '雪山哨所')
    leftOnlyRow.props.onToggle({ currentTarget: { open: true } })
    tree = await render()
    const rebindSelect = flatten(findRow(tree, '雪山哨所')).find(n => n?.type === 'select')
    assert.ok(rebindSelect)
    const optionTexts = flatten(rebindSelect).filter(n => n?.type === 'option').map(textOfTree)
    const hiddenOptText = optionTexts.find(t => t.includes('共享隐藏开场白') && t.includes('已配对'))
    assert.ok(hiddenOptText, '候选下拉必须包含原本全文一致隐藏的备选开场白')
    assert.doesNotMatch(hiddenOptText, /^#\d+\s+开场白 #/, '备选开场白候选标签不应重复拼接双序号前缀')
    assert.match(hiddenOptText, /差异约 \d+%/)

    // 4) 将右侧未配对的第二条「共享隐藏开场白」(R1) 改绑到左侧第一条「共享隐藏开场白」(L0)，验证抢占退回与手动配对无差异显示
    const rightAddedSame = findRow(tree, '新增 · 开场白 #2 · 共享隐藏开场白')
    assert.ok(rightAddedSame)
    rightAddedSame.props.onToggle({ currentTarget: { open: true } })
    tree = await render()
    const selAdded = flatten(findRow(tree, '新增 · 开场白 #2 · 共享隐藏开场白')).find(n => n?.type === 'select')
    const optL0 = flatten(selAdded).filter(n => n?.type === 'option').find(o => textOfTree(o).includes('开场白 #1 · 共享隐藏开场白'))
    selAdded.props.onChange({ target: { value: optL0.props.value } })
    tree = await render()
    assert.ok(findRow(tree, '已手动配对 · 无差异'), '手动配对的无差异备选开场白应保留并标明无差异')
    assert.ok(findRow(tree, '新增 · 开场白 #1 · 共享隐藏开场白'), '被抢占的原右搭档 R0 应自动退回单侧未配对新增项')

    // 5) 手动拆开「银月城邦」配对项，随后一键重置手动改绑
    const pairToSplit = findRow(tree, '银月城邦')
    pairToSplit.props.onToggle({ currentTarget: { open: true } })
    tree = await render()
    buttonsOf(findRow(tree, '银月城邦')).find(b => labelOf(b) === '拆开').props.onClick()
    tree = await render()
    assert.ok(findRow(tree, '删除 · 开场白 #2 · 超长开场白首行'))
    assert.ok(findRow(tree, '新增 · 开场白 #3 · 超长开场白首行'))

    btn(tree, '重置手动改绑').props.onClick()
    tree = await render()
    assert.ok(!btn(tree, '重置手动改绑'))
    assert.ok(findRow(tree, '开场白 #2 · 超长开场白首行：银月城邦的庆典之夜。 → 开场白 #3'))

    // 6) 严格验证零写入、零提前结算
    assert.deepEqual(new Set(host.calls), new Set(['listCards', 'cardRevision', 'readCardRaw']))
    assert.deepEqual([CARD_A, CARD_B].map(id => [host.snapshot(id), host.revision(id)]), snapBefore)
    assert.equal(await readFile(host.indexPath(), 'utf8'), indexBefore, '两卡对比与改绑不得提前结算活动窗口或改写历史索引')
  } finally {
    fake.unmount()
  }
}))

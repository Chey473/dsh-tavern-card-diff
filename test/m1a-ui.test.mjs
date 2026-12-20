// M1a 前端修复与共存提示回归测试：
// 1. 全屏右上角按钮对齐（单卡放大、同卡版本对比、两卡工作版对比，桌面与窄屏结构）
// 2. 选择对比基线（seq=0）时「设为旧」不弹回（含轮询刷新、挂起并发竞态、同卡保留、换卡重置）
// 3. overview.coexistence.message 共存轻提示（缺省不显示、单次展示、可关闭且刷新/重挂不复现）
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
  const prevWin = globalThis.window
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try {
    await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?m1a=' + tag + '-' + Date.now() + '-' + Math.random())
  } finally {
    if (prevWin === undefined) delete globalThis.window
    else globalThis.window = prevWin
  }
  return loaded[0]
}

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem(key) { return map.has(key) ? map.get(key) : null },
    setItem(key, value) { map.set(key, String(value)) },
    removeItem(key) { map.delete(key) },
    map,
  }
}

function makeEntries(seqs, prefix = 'A') {
  return seqs.map(seq => ({
    seq,
    at: `2026-12-10T10:00:0${seq}.000Z`,
    notifications: 1,
    unstable: false,
    origin: 'observe',
    changesTotal: 1,
    groups: [{ id: 'core', label: '核心字段', count: 1, open: true }],
    changes: [{
      path: '/description',
      kind: 'changed',
      group: 'core',
      from: { present: true, value: `${prefix}旧${seq - 1}` },
      to: { present: true, value: `${prefix}新${seq}` },
    }],
  }))
}

function assertOverlayHeaderAlignment(tree, tag) {
  const header = flatten(tree).find(n => n?.props?.['data-overlay-header'] === 'true')
  assert.ok(header, `${tag}：全屏层顶部栏应标记 data-overlay-header`)
  assert.equal(header.props.style?.display, 'flex', `${tag}：顶部栏应使用 flex 布局`)
  assert.equal(header.props.style?.alignItems, 'center', `${tag}：顶部栏主轴交叉对齐应为 center`)
  assert.equal(header.props.style?.flexWrap, 'wrap', `${tag}：顶部栏窄屏下应支持 wrap`)
  assert.equal(header.props.style?.minWidth, 0, `${tag}：顶部栏应允许收缩防止窄屏溢出`)

  const titleGroup = flatten(header).find(n => n?.props?.['data-overlay-title'] === 'true')
  assert.ok(titleGroup, `${tag}：顶部左侧标题与元信息应成组容器（避免窄屏下 space-between 散开）`)
  assert.equal(titleGroup.props.style?.minWidth, 0, `${tag}：标题组应设 minWidth: 0`)

  const actions = flatten(header).find(n => n?.props?.['data-overlay-actions'] === 'true')
  assert.ok(actions, `${tag}：右上角操作区应标记 data-overlay-actions`)
  assert.equal(actions.props.style?.display, 'flex', `${tag}：右上角操作区应为 flex`)
  assert.equal(actions.props.style?.alignItems, 'center', `${tag}：右上角操作区内部应垂直居中`)
  assert.equal(actions.props.style?.flexWrap, 'wrap', `${tag}：右上角操作区窄屏下应可换行`)
  assert.equal(actions.props.style?.justifyContent, 'flex-end', `${tag}：右上角操作区应右对齐`)
  assert.equal(actions.props.style?.marginLeft, 'auto', `${tag}：右上角操作区应靠右贴齐`)
  assert.equal(actions.props.style?.minWidth, 0, `${tag}：右上角操作区应设 minWidth: 0`)
  assert.equal(actions.props.style?.maxWidth, '100%', `${tag}：右上角操作区不应超出容器宽度`)

  const actionButtons = buttonsOf(actions)
  assert.ok(actionButtons.length >= 3, `${tag}：右上角操作区应包含全部控制按钮`)
  for (const btn of actionButtons) {
    const lbl = labelOf(btn).trim()
    const st = btn.props?.style || {}
    assert.ok(String(btn.props?.className || '').includes('dsh-tavern-btn'), `${tag}：按钮「${lbl}」必须使用 .dsh-tavern-btn 保持统一外观`)
    assert.equal(st.margin, 0, `${tag}：按钮「${lbl}」不得继承顶部外边距偏移（margin 必须为 0，实际=${JSON.stringify(st.margin)}）`)
    assert.notEqual(st.alignSelf, 'flex-start', `${tag}：按钮「${lbl}」不得以 alignSelf: flex-start 破坏垂直居中对齐`)
    assert.equal(st.whiteSpace, 'nowrap', `${tag}：按钮「${lbl}」应禁折行避免窄屏下高度不齐`)
  }
  return { header, actions }
}

test('1. 全屏右上角按钮对齐：单卡放大、同卡版本对比与两卡工作版对比共用对齐规则，复制反馈不撑歪按钮', async () => {
  const fake = createReact()
  const loaded = await loadClient('overlay-align')
  const client = loaded.factory(() => fake.React).__test
  const prevStorage = globalThis.localStorage
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const copied = []
  globalThis.localStorage = createMemoryStorage({ 'dsh-tavern-card-diff:last-card': CARD_A })
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText: async text => { copied.push(text) } } },
  })

  const overlays = []
  let closed = 0
  const ui = {
    apiVersion: 8,
    async callHost(name, args) {
      if (name === 'card-diff:overview') {
        return {
          schemaVersion: 2,
          lastError: '',
          cards: [
            { card: CARD_A, name: '艾莉丝', baseline: { revision: 0, origin: 'first-capture', at: '2026-12-10T09:00:00.000Z', seq: 0 }, entries: 2 },
            { card: CARD_B, name: '贝拉', baseline: { revision: 0, origin: 'first-capture', at: '2026-12-10T09:00:00.000Z', seq: 0 }, entries: 1 },
          ],
        }
      }
      if (name === 'card-diff:timeline') {
        return {
          card: args.card,
          baseline: { revision: 0, origin: 'first-capture', at: '2026-12-10T09:00:00.000Z', seq: 0 },
          baselineSeq: 0,
          entries: makeEntries([1, 2], 'A'),
          gaps: [],
          badLines: 0,
          cursor: null,
          total: 2,
          readableFrom: 0,
        }
      }
      if (name === 'card-diff:compare') {
        return {
          card: args.card,
          from: { seq: args.from, origin: 'first-capture', at: '2026-12-10T09:00:00.000Z' },
          to: { seq: args.to, origin: 'observe', at: '2026-12-10T10:00:02.000Z' },
          changes: [{ path: '/description', kind: 'changed', group: 'core', from: { present: true, value: '旧' }, to: { present: true, value: '新' } }],
          total: 1,
          next: null,
          offset: 0,
          ratio: 0.2,
          large: false,
          complete: true,
          groups: [{ id: 'core', label: '核心字段', count: 1, open: true }],
        }
      }
      if (name === 'card-diff:compare-text') {
        return { rows: [{ kind: 'del', text: '旧' }, { kind: 'add', text: '新' }], windowed: false, next: null }
      }
      if (name === 'card-diff:markdown') {
        return { text: '# 对比摘要', total: 6, next: null }
      }
      throw new Error('unexpected rpc: ' + name)
    },
    openOverlay(options) {
      overlays.push(options)
      return { close() { closed += 1 } }
    },
  }

  try {
    const panelTree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g-align' }), 'p-align')

    // 1a. 单条放大查看（CompareOverlay focusEntry=true）
    buttonsOf(panelTree).find(b => labelOf(b).trim() === '放大查看').props.onClick({ preventDefault() {} })
    const focusNode = overlays.at(-1).render({ close: () => { closed += 1 } })
    const focusTree = await fake.render(focusNode, 'ov-focus')
    assertOverlayHeaderAlignment(focusTree, '单卡单条放大')
    const focusClose = buttonsOf(focusTree).find(b => labelOf(b).trim() === '关闭')
    assert.equal(focusClose.props.autoFocus, true)

    // 1b. 同卡两版对比（CompareOverlay focusEntry=false）+ 点击「复制对比」后不破坏右上角按钮行高
    buttonsOf(panelTree).find(b => /放大查看（全屏并排）/.test(labelOf(b))).props.onClick({ preventDefault() {} })
    const cmpNode = overlays.at(-1).render({ close: () => { closed += 1 } })
    let cmpTree = await fake.render(cmpNode, 'ov-cmp')
    const { actions: cmpActionsBefore } = assertOverlayHeaderAlignment(cmpTree, '同卡版本对比')
    const copyBtn = buttonsOf(cmpActionsBefore).find(b => labelOf(b).trim() === '复制对比')
    assert.ok(copyBtn, '同卡版本对比右上角应有「复制对比」按钮')
    copyBtn.props.onClick({ preventDefault() {} })
    cmpTree = await fake.render(cmpNode, 'ov-cmp')
    assert.equal(copied.length, 1, '点击复制对比应写入剪贴板')
    assert.match(textOfTree(cmpTree), /已复制/, '复制成功后全屏层应保留状态反馈')
    const { actions: cmpActionsAfter } = assertOverlayHeaderAlignment(cmpTree, '同卡版本对比（复制后）')
    assert.equal(flatten(cmpActionsAfter).filter(n => n?.type === 'p').length, 0, '复制反馈文案不应插在按钮组内部撑歪右上角按钮')

    // 1c. 两卡工作版对比（WorkingCompare）
    let wkClosed = 0
    buttonsOf(panelTree).find(b => labelOf(b).trim() === '两卡对比').props.onClick({ preventDefault() {} })
    const wkNode = overlays.at(-1).render({ close: () => { wkClosed += 1 } })
    const wkTree = await fake.render(wkNode, 'ov-wk')
    assertOverlayHeaderAlignment(wkTree, '两卡工作版对比')
    const wkClose = buttonsOf(wkTree).find(b => labelOf(b).trim() === '关闭')
    assert.equal(wkClose.props.autoFocus, true)
    wkClose.props.onClick({ preventDefault() {} })
    assert.equal(wkClosed, 1, '点击关闭应调用宿主 close 回调')
  } finally {
    fake.unmount()
    globalThis.localStorage = prevStorage
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav)
    else delete globalThis.navigator
  }
})

test('2. 选择对比基线（seq=0）时「设为旧」不弹回：含刷新、并发挂起竞态、设为新选 seq=0 与同卡重渲染保留', async () => {
  const fake = createReact()
  const loaded = await loadClient('baseline-pick')
  const client = loaded.factory(() => fake.React).__test
  const prevStorage = globalThis.localStorage
  const prevSetInterval = globalThis.setInterval
  const prevClearInterval = globalThis.clearInterval
  const intervals = []
  globalThis.localStorage = createMemoryStorage({ 'dsh-tavern-card-diff:last-card': CARD_A })
  globalThis.setInterval = fn => { const id = { fn }; intervals.push(id); return id }
  globalThis.clearInterval = id => { const idx = intervals.indexOf(id); if (idx >= 0) intervals.splice(idx, 1) }

  let overviewTick = 0
  let currentSeqs = [1, 2, 3]
  let holdNextTimeline = false
  const heldTimelines = []
  const overlays = []
  const compareCalls = []

  const ui = {
    apiVersion: 8,
    async callHost(name, args) {
      if (name === 'card-diff:overview') {
        overviewTick += 1
        return {
          schemaVersion: 2,
          lastError: '',
          tick: overviewTick,
          cards: [
            { card: CARD_A, name: '卡A', baseline: { revision: 0, origin: 'first-capture', at: '2026-12-10T09:00:00.000Z', seq: 0 }, entries: currentSeqs.length },
          ],
        }
      }
      if (name === 'card-diff:timeline') {
        const makePayload = () => ({
          card: args.card,
          baseline: { revision: 0, origin: 'first-capture', at: '2026-12-10T09:00:00.000Z', seq: 0 },
          baselineSeq: 0,
          entries: makeEntries(currentSeqs, 'A'),
          gaps: [],
          badLines: 0,
          cursor: null,
          total: currentSeqs.length,
          readableFrom: 0,
        })
        if (holdNextTimeline) {
          holdNextTimeline = false
          const d = Promise.withResolvers()
          heldTimelines.push({ resolve: () => d.resolve(makePayload()), args })
          return d.promise
        }
        return makePayload()
      }
      if (name === 'card-diff:compare') {
        compareCalls.push(args)
        return {
          card: args.card,
          from: { seq: args.from, origin: 'first-capture' },
          to: { seq: args.to, origin: 'observe' },
          changes: [],
          total: 0,
          next: null,
          offset: 0,
          ratio: 0,
          large: false,
          complete: true,
          groups: [],
        }
      }
      throw new Error('unexpected rpc: ' + name)
    },
    openOverlay(options) {
      overlays.push(options)
      return { close() {} }
    },
  }

  const renderPanel = () => fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g-pick' }), 'p-pick')
  const rowOfSeq = (tree, seq) => flatten(tree).find(n => n?.props?.['data-version'] === seq)

  try {
    let tree = await renderPanel()
    assert.match(textOfTree(tree), /对比 #2 → #3/, '初始应默认对比倒数第二版与最新版')
    assert.ok(intervals.length >= 1, '面板可见时应注册轮询定时器')

    // 真实点击基线 #0 行的「设为旧」
    const baseRow = rowOfSeq(tree, 0)
    assert.ok(baseRow, '版本时间线应包含基线 #0')
    buttonsOf(baseRow).find(b => labelOf(b).trim() === '设为旧').props.onClick({ preventDefault() {} })
    tree = await renderPanel()
    assert.match(textOfTree(tree), /对比 #0 → #3/, '点击基线「设为旧」后应选中 #0')
    assert.ok(buttonsOf(rowOfSeq(tree, 0)).some(b => labelOf(b).trim() === '旧 ✓'), '基线行按钮应显示「旧 ✓」')

    // 真实触发 2 秒轮询刷新（overview 返回新对象 -> 重新拉取 timeline）
    intervals[0].fn()
    tree = await renderPanel()
    assert.match(textOfTree(tree), /对比 #0 → #3/, '轮询刷新后基线「设为旧」#0 绝不可弹回 #2')
    assert.ok(buttonsOf(rowOfSeq(tree, 0)).some(b => labelOf(b).trim() === '旧 ✓'), '轮询刷新后基线行仍保持「旧 ✓」')

    // 并发更新竞态：刷新请求挂起期间用户改选「设为旧」为 #0，挂起响应随后落地也不得覆盖手选
    buttonsOf(rowOfSeq(tree, 1)).find(b => labelOf(b).trim() === '设为旧').props.onClick({ preventDefault() {} })
    tree = await renderPanel()
    assert.match(textOfTree(tree), /对比 #1 → #3/)

    holdNextTimeline = true
    currentSeqs = [1, 2, 3, 4]
    intervals[0].fn()
    tree = await renderPanel()
    assert.equal(heldTimelines.length, 1, '并发刷新中的 timeline 请求应处于挂起态')

    // 请求挂起期间用户把旧侧点成基线 #0
    buttonsOf(rowOfSeq(tree, 0)).find(b => labelOf(b).trim() === '设为旧').props.onClick({ preventDefault() {} })
    tree = await renderPanel()
    assert.match(textOfTree(tree), /对比 #0 → #3/)

    // 放行挂起的并发 timeline（新增了 #4）
    heldTimelines.shift().resolve()
    tree = await renderPanel()
    assert.match(textOfTree(tree), /对比 #0 → #3/, '并发刷新落盘新版本 #4 时仍应保留用户同卡手选 #0 → #3')

    // 点击「放大查看（全屏并排）」实际传入 from=0, to=3
    buttonsOf(tree).find(b => /放大查看（全屏并排）/.test(labelOf(b))).props.onClick({ preventDefault() {} })
    await fake.render(overlays.at(-1).render({ close() {} }), 'ov-check-0-3')
    assert.equal(compareCalls.at(-1)?.from, 0, '全屏对比应携带手选基线 from=0')
    assert.equal(compareCalls.at(-1)?.to, 3, '全屏对比应携带手选新侧 to=3')

    // 同样验证「设为新」选中 seq=0 在刷新后也不会弹回
    buttonsOf(rowOfSeq(tree, 0)).find(b => labelOf(b).trim() === '设为新').props.onClick({ preventDefault() {} })
    tree = await renderPanel()
    assert.match(textOfTree(tree), /对比 #0 → #0/)
    intervals[0].fn()
    tree = await renderPanel()
    assert.match(textOfTree(tree), /对比 #0 → #0/, '「设为新」选中 seq=0 在轮询刷新后同样不可弹回')

    // 若基线 #0 在后续裁剪中退出可读起点（readableFrom 推进至 2），应优雅回退到可读默认版本而非卡在失效的 #0
    currentSeqs = [2, 3, 4]
    const prevCallHost = ui.callHost
    ui.callHost = async (name, args) => {
      const res = await prevCallHost(name, args)
      if (name === 'card-diff:timeline') return { ...res, readableFrom: 2 }
      return res
    }
    intervals[0].fn()
    tree = await renderPanel()
    assert.match(textOfTree(tree), /对比 #3 → #4/, '当先前手选的 #0 已退出可读范围时应优雅回退到当前可读默认 #3 → #4')
  } finally {
    fake.unmount()
    globalThis.localStorage = prevStorage
    globalThis.setInterval = prevSetInterval
    globalThis.clearInterval = prevClearInterval
  }
})

test('3. 换卡重置对比选择：从卡 A 切换到卡 B 必须重置为卡 B 默认版本，迟到的卡 A 响应不串卡', async () => {
  const fake = createReact()
  const loaded = await loadClient('card-switch')
  const client = loaded.factory(() => fake.React).__test
  const prevStorage = globalThis.localStorage
  globalThis.localStorage = createMemoryStorage({ 'dsh-tavern-card-diff:last-card': CARD_A })

  let holdCardATimeline = false
  const heldA = []

  const ui = {
    apiVersion: 8,
    async callHost(name, args) {
      if (name === 'card-diff:overview') {
        return {
          schemaVersion: 2,
          lastError: '',
          cards: [
            { card: CARD_A, name: '卡A', baseline: { revision: 0, origin: 'first-capture', at: '2026-12-10T09:00:00.000Z', seq: 0 }, entries: 3 },
            { card: CARD_B, name: '卡B', baseline: { revision: 0, origin: 'first-capture', at: '2026-12-10T09:00:00.000Z', seq: 0 }, entries: 5 },
          ],
        }
      }
      if (name === 'card-diff:timeline') {
        if (args.card === CARD_A) {
          const payload = {
            card: CARD_A,
            baseline: { revision: 0, origin: 'first-capture', at: '2026-12-10T09:00:00.000Z', seq: 0 },
            baselineSeq: 0,
            entries: makeEntries([1, 2, 3], 'A'),
            gaps: [],
            badLines: 0,
            cursor: null,
            total: 3,
            readableFrom: 0,
          }
          if (holdCardATimeline) {
            holdCardATimeline = false
            const d = Promise.withResolvers()
            heldA.push(() => d.resolve(payload))
            return d.promise
          }
          return payload
        }
        return {
          card: CARD_B,
          baseline: { revision: 0, origin: 'first-capture', at: '2026-12-10T09:00:00.000Z', seq: 0 },
          baselineSeq: 0,
          entries: makeEntries([1, 2, 3, 4, 5], 'B'),
          gaps: [],
          badLines: 0,
          cursor: null,
          total: 5,
          readableFrom: 0,
        }
      }
      throw new Error('unexpected rpc: ' + name)
    },
    openOverlay() { return { close() {} } },
  }

  const renderPanel = () => fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g-switch' }), 'p-switch')
  const rowOfSeq = (tree, seq) => flatten(tree).find(n => n?.props?.['data-version'] === seq)

  try {
    let tree = await renderPanel()
    assert.match(textOfTree(tree), /对比 #2 → #3/)

    // 在卡 A 上手选 #0 → #1
    buttonsOf(rowOfSeq(tree, 0)).find(b => labelOf(b).trim() === '设为旧').props.onClick({ preventDefault() {} })
    tree = await renderPanel()
    buttonsOf(rowOfSeq(tree, 1)).find(b => labelOf(b).trim() === '设为新').props.onClick({ preventDefault() {} })
    tree = await renderPanel()
    assert.match(textOfTree(tree), /对比 #0 → #1/, '卡 A 应已手选 #0 → #1')

    // 切换到卡 B（卡 B 也有 0 和 1，但换卡必须重置为卡 B 的默认 #4 → #5）
    const cardBBtn = buttonsOf(tree).find(b => /卡B/.test(labelOf(b)))
    assert.ok(cardBBtn, '卡列表应包含卡B按钮')
    cardBBtn.props.onClick({ preventDefault() {} })
    tree = await renderPanel()
    assert.match(textOfTree(tree), /对比 #4 → #5/, '换卡后必须重置为新卡默认 #4 → #5，不得沿用上一张卡的 #0 → #1')
    assert.ok(buttonsOf(rowOfSeq(tree, 0)).some(b => labelOf(b).trim() === '设为旧'), '卡 B 基线行应恢复为未选态「设为旧」')

    // 再切回卡 A（先挂起卡 A timeline，然后立刻切回卡 B，放行卡 A 慢响应不得串回卡 B）
    holdCardATimeline = true
    buttonsOf(tree).find(b => /卡A/.test(labelOf(b))).props.onClick({ preventDefault() {} })
    tree = await renderPanel()
    assert.equal(heldA.length, 1, '卡 A timeline 应已发出并挂起')

    buttonsOf(tree).find(b => /卡B/.test(labelOf(b))).props.onClick({ preventDefault() {} })
    tree = await renderPanel()
    assert.match(textOfTree(tree), /对比 #4 → #5/)

    heldA.shift()()
    tree = await renderPanel()
    assert.match(textOfTree(tree), /对比 #4 → #5/, '迟到的卡 A timeline 响应不得覆盖卡 B 视图与对比选择')
    assert.match(textOfTree(tree), /B新5/, '当前仍应展示卡 B 历史')
  } finally {
    fake.unmount()
    globalThis.localStorage = prevStorage
  }
})

test('4. M1a 共存轻提示：无 message 不显示；有 message 轻量单次显示且可关闭，轮询与重挂不复现，存储异常不崩溃', async () => {
  const loaded = await loadClient('coexistence')
  const prevStorage = globalThis.localStorage
  const prevSetInterval = globalThis.setInterval
  const prevClearInterval = globalThis.clearInterval
  const intervals = []
  globalThis.setInterval = fn => { const id = { fn }; intervals.push(id); return id }
  globalThis.clearInterval = id => { const idx = intervals.indexOf(id); if (idx >= 0) intervals.splice(idx, 1) }

  const makeUi = getCoexistence => ({
    apiVersion: 8,
    async callHost(name) {
      if (name === 'card-diff:overview') {
        const coex = getCoexistence()
        return {
          schemaVersion: 2,
          lastError: '',
          cards: [],
          ...(coex !== undefined ? { coexistence: coex } : {}),
        }
      }
      throw new Error('unexpected rpc: ' + name)
    },
    openOverlay() { return { close() {} } },
  })

  try {
    // 4a. 未提供 coexistence 或空字符串时不显示
    const storageA = createMemoryStorage()
    globalThis.localStorage = storageA
    for (const payload of [undefined, null, {}, { message: '' }, { message: '   ' }]) {
      const fake = createReact()
      const client = loaded.factory(() => fake.React).__test
      try {
        const tree = await fake.render(fake.React.createElement(client.Panel, { ui: makeUi(() => payload), visible: true }), 'coex-empty')
        const notices = flatten(tree).filter(n => n?.props?.['data-coexistence-notice'] === 'true')
        assert.equal(notices.length, 0, '未给出有效 coexistence.message 时不得渲染共存提示')
      } finally {
        fake.unmount()
      }
    }

    // 4b. 提供有效 coexistence.message：单次显示、可关闭、轮询刷新与卸载重挂均不复现
    const MSG = '检测到制卡工作台已启用，两插件已共享同一份改卡历史。'
    const storageB = createMemoryStorage()
    globalThis.localStorage = storageB
    {
      const fake = createReact()
      const client = loaded.factory(() => fake.React).__test
      const ui = makeUi(() => ({ message: MSG }))
      const renderPanel = () => fake.render(fake.React.createElement(client.Panel, { ui, visible: true }), 'coex-live')
      try {
        let tree = await renderPanel()
        const notices = flatten(tree).filter(n => n?.props?.['data-coexistence-notice'] === 'true')
        assert.equal(notices.length, 1, '共存提示只应展示一次（不重复渲染）')
        assert.equal(notices[0].props.role, 'status')
        assert.ok(textOfTree(notices[0]).includes(MSG), '应完整显示宿主传入的 coexistence.message')

        const dismissBtn = buttonsOf(notices[0]).find(b => b.props['data-coexistence-dismiss'] === 'true')
        assert.ok(dismissBtn, '共存提示必须提供关闭按钮')
        assert.ok(String(dismissBtn.props.className || '').includes('dsh-tavern-btn'))

        dismissBtn.props.onClick({ preventDefault() {} })
        tree = await renderPanel()
        assert.equal(flatten(tree).filter(n => n?.props?.['data-coexistence-notice'] === 'true').length, 0, '点击关闭后共存提示应立即隐藏')

        // 触发轮询刷新：同一条共存提示不得再次弹出
        assert.ok(intervals.length >= 1)
        intervals[0].fn()
        tree = await renderPanel()
        assert.equal(flatten(tree).filter(n => n?.props?.['data-coexistence-notice'] === 'true').length, 0, '轮询刷新后已关闭的共存提示不得复现')
      } finally {
        fake.unmount()
      }
    }

    // 卸载重挂（共享同一 localStorage）：单次展示，已关闭后重挂也不再出现
    {
      const fake = createReact()
      const client = loaded.factory(() => fake.React).__test
      const ui = makeUi(() => ({ message: MSG }))
      try {
        const tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true }), 'coex-remount')
        assert.equal(flatten(tree).filter(n => n?.props?.['data-coexistence-notice'] === 'true').length, 0, '重挂后已关闭的共存提示不得再次出现')
      } finally {
        fake.unmount()
      }
    }

    // 4c. localStorage 不可用/抛错时降级不崩溃，当前挂载内关闭仍生效
    globalThis.localStorage = {
      getItem() { throw new Error('storage blocked') },
      setItem() { throw new Error('storage blocked') },
      removeItem() { throw new Error('storage blocked') },
    }
    {
      const fake = createReact()
      const client = loaded.factory(() => fake.React).__test
      const ui = makeUi(() => ({ message: MSG }))
      const renderPanel = () => fake.render(fake.React.createElement(client.Panel, { ui, visible: true }), 'coex-nostore')
      try {
        let tree = await renderPanel()
        const notices = flatten(tree).filter(n => n?.props?.['data-coexistence-notice'] === 'true')
        assert.equal(notices.length, 1)
        buttonsOf(notices[0]).find(b => b.props['data-coexistence-dismiss'] === 'true').props.onClick({ preventDefault() {} })
        tree = await renderPanel()
        assert.equal(flatten(tree).filter(n => n?.props?.['data-coexistence-notice'] === 'true').length, 0)
        if (intervals.length) {
          intervals[0].fn()
          tree = await renderPanel()
          assert.equal(flatten(tree).filter(n => n?.props?.['data-coexistence-notice'] === 'true').length, 0)
        }
      } finally {
        fake.unmount()
      }
    }
  } finally {
    globalThis.localStorage = prevStorage
    globalThis.setInterval = prevSetInterval
    globalThis.clearInterval = prevClearInterval
  }
})

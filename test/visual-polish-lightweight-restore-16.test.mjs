// 票 16 验收测试：折叠态分类头醒目化、历史记录分隔与轻量按需恢复交互（故事 46–47）
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { apply as pluginApply } from '../lib/index.mjs'
import { buttonsOf, createReact, flatten, labelOf, textOfTree } from './fake-react.mjs'
import { createFakeHost } from './fake-tavern.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CARD_A = '/cards/alpha.json'
const CARD_B = '/cards/beta.json'
const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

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

async function setupRichCards(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'card-diff-16-'))
  const prevStorage = globalThis.localStorage
  globalThis.localStorage = { getItem: k => (k === 'dsh-tavern-card-diff:last-card' ? CARD_A : null), setItem() {}, removeItem() {} }
  const host = createFakeHost({ dir })
  const ctx = createCtx(host)
  try {
    host.addCard(CARD_A, wrap({
      name: '艾莉丝',
      description: '第一版角色描述',
      alternate_greetings: ['清晨的钟声在广场回荡。'],
      character_book: {
        entries: [{ uid: 1, comment: '王都资料', keys: ['王都'], content: '旧王都正文', enabled: true, insertion_order: 10 }],
      },
      extensions: {
        regex_scripts: [
          { id: 'rx-1', scriptName: '状态清洗', findRegex: '<st>(.*?)</st>', replaceString: '[$1]', placement: [1, 2], disabled: false },
        ],
        tavern_helper: {
          scripts: [
            { id: 'sc-1', name: '初始化脚本', content: 'initV1()', button: [{ name: '打开', visible: true }], enabled: true },
          ],
        },
      },
    }))
    host.addCard(CARD_B, wrap({
      name: '贝塔',
      description: '贝塔描述',
      alternate_greetings: ['贝塔开场白'],
      character_book: {
        entries: [{ uid: 1, comment: '王都资料', keys: ['王都'], content: '贝塔正文', enabled: true }],
      },
    }))
    await pluginApply(ctx, { dataDir: dir, notifyWindowMs: 20, checkpointEvery: 20 })

    // 第 1 次保存：修改核心描述、开场白、世界书、正则（多属性）、脚本（多属性）
    await host.mutate(CARD_A, json => {
      json.data.description = '第二版角色描述'
      json.data.alternate_greetings = ['黄昏的钟声在钟楼回荡。', '新增深夜开场白。']
      json.data.character_book.entries[0].content = '新王都正文'
      json.data.character_book.entries[0].insertion_order = 20
      json.data.extensions.regex_scripts[0] = {
        id: 'rx-1', scriptName: '状态清洗V2', findRegex: '<status>(.*?)</status>', replaceString: '【$1】', placement: [2], disabled: true,
      }
      json.data.extensions.tavern_helper.scripts[0] = {
        id: 'sc-1', name: '初始化脚本V2', content: 'initV2()', button: [{ name: '打开', visible: true }, { name: '刷新', visible: true }], enabled: false,
      }
    })
    await wait(60)

    // 第 2 次保存：仅追加核心描述，用于生成第 2 条独立历史记录以检查时间线分隔
    await host.mutate(CARD_A, json => {
      json.data.description = '第三版角色描述'
    })
    await wait(60)

    const loaded = []
    globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
    try {
      await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?ticket16=' + Date.now() + Math.random())
    } finally {
      delete globalThis.window
    }
    await run({ host, clientFactory: loaded[0].factory })
  } finally {
    ctx.disposeAll()
    globalThis.localStorage = prevStorage
    await rm(dir, { recursive: true, force: true })
  }
}

function assertVisibleSolidBorder(node, msg) {
  const s = node?.props?.style || {}
  assert.notEqual(s.borderWidth, 0, msg + '：borderWidth 不得为 0')
  const borderStr = String(s.border || '')
  const borderColor = String(s.borderColor || '')
  assert.ok(/solid/.test(borderStr) || Boolean(borderColor), msg + '：必须具备实线描边，实测 style=' + JSON.stringify(s))
  assert.doesNotMatch(borderStr, /transparent/, msg + '：折叠态边框不得为 transparent')
  assert.doesNotMatch(borderColor, /transparent/, msg + '：borderColor 不得为 transparent')
}

function assertCategoryHeadVisual(btn, opened, viewName) {
  assert.ok(btn, viewName + ' 应存在分类折叠按钮')
  assert.equal(btn.props['aria-expanded'], opened, viewName + ' aria-expanded 应为 ' + opened)
  assert.ok(String(btn.props.className || '').includes('dsh-tavern-btn'), viewName + ' 应使用通用按钮类 dsh-tavern-btn')
  assertVisibleSolidBorder(btn, viewName + (opened ? ' 展开态' : ' 折叠态'))

  const s = btn.props.style || {}
  const bg = String(s.background || '')
  assert.ok(bg && bg !== 'none' && bg !== 'transparent', viewName + ' 必须具备清晰背景色：' + bg)
  const borderCombined = String(s.border || '') + ' ' + String(s.borderColor || '')
  if (opened) {
    assert.match(borderCombined, /--dsh-tavern-accent(?!-border|-hairline|-soft|-surface|-cream)/, viewName + ' 展开态应进一步加深主题强调描边：' + borderCombined)
    assert.match(bg, /--dsh-tavern-accent-soft/, viewName + ' 展开态应使用强调浅底：' + bg)
  } else {
    assert.notEqual(bg, 'var(--dsh-tavern-accent-surface, var(--dsw-alias-bg-layer-1))', viewName + ' 折叠态底色需与普通面板表面有所区分：' + bg)
  }

  const children = flatten(btn)
  const arrowNode = children.find(n => n?.type === 'span' && /[▸▾]/.test(textOfTree(n)))
  assert.ok(arrowNode, viewName + ' 应包含明显折叠指示箭头')
  assert.equal(textOfTree(arrowNode).trim(), opened ? '▾' : '▸')
  assert.ok(arrowNode.props?.style?.background && arrowNode.props?.style?.color, viewName + ' 指示箭头应带显著视觉区分样式')

  const countBadge = children.findLast(n => n?.type === 'span' && n.props?.style?.borderRadius === '999px')
  assert.ok(countBadge, viewName + ' 右侧应具备计数胶囊')
  assert.equal(countBadge.props?.style?.marginLeft, 'auto', viewName + ' 计数胶囊应靠右对齐')
}

test('切片 A：三视图分类折叠按钮在折叠态与展开态具备清晰实线描边/区分底色/指示箭头/计数胶囊，且时间线历史记录具独立圆角卡片分隔', async () => {
  await setupRichCards(async ({ host, clientFactory }) => {
    const clientSource = await readFile(path.join(root, 'lib/client.js'), 'utf8')
    assert.doesNotMatch(clientSource, /dsh-tavern-segmented/, '不得引入未公开分段器类名')
    assert.doesNotMatch(clientSource, /\buseMemo\b|\buseContext\b|\bFragment\b/, '不得使用 fake-react 未实现的 API')

    const fake = createReact()
    const overlays = []
    try {
      const client = clientFactory(() => fake.React).__test
      const ui = {
        apiVersion: 8,
        callHost: (name, args) => host.call(name, args),
        openOverlay: opts => { overlays.push(opts); return { close() {} } },
      }
      const renderPanel = async () => {
        let t = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g16a' }), 'p16a')
        await wait(25)
        t = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g16a' }), 'p16a')
        return t
      }

      // 1) 侧栏时间线：独立圆角卡片分隔边界 + 分类折叠头折叠/展开态检查
      let panelTree = await renderPanel()
      const timelineRecords = flatten(panelTree).filter(n => n?.props?.['data-timeline-record'] !== undefined)
      assert.ok(timelineRecords.length >= 2, '侧栏应渲染至少 2 条带 data-timeline-record 的历史记录卡片')
      for (const rec of timelineRecords) {
        assertVisibleSolidBorder(rec, '侧栏历史记录容器')
        assert.match(String(rec.props.style.borderRadius || ''), /--dsh-tavern-radius-/, '历史记录容器应具备圆角')
        assert.ok(rec.props.style.padding && rec.props.style.padding !== '0', '历史记录容器应具备内边距')
        assert.match(String(rec.props.style.background || ''), /--dsh-tavern-accent-surface/, '历史记录容器应使用表面底色')
      }
      const listContainer = flatten(panelTree).find(n => n?.props?.['data-timeline-list'] === 'true')
      assert.ok(listContainer, '应存在时间线列表容器')
      assert.ok(parseInt(String(listContainer.props.style.gap || '0'), 10) >= 12, '相邻历史记录之间应有清晰间距')

      const sidebarCoreBtn = buttonsOf(panelTree).find(b => /核心字段/.test(labelOf(b)) && b.props['aria-expanded'] === true)
      const sidebarWbBtn = buttonsOf(panelTree).find(b => /内置世界书/.test(labelOf(b)) && b.props['aria-expanded'] === false)
      assertCategoryHeadVisual(sidebarCoreBtn, true, '侧栏时间线')
      assertCategoryHeadVisual(sidebarWbBtn, false, '侧栏时间线')

      // 2) 同卡版本全屏对比（CompareOverlay）分类折叠头检查
      const zoomBtns = buttonsOf(panelTree).filter(b => labelOf(b).trim() === '放大查看')
      await zoomBtns.at(-1).props.onClick({ preventDefault() {} })
      const renderOv = async () => {
        let t = await fake.render(overlays.at(-1).render({ close() {} }), 'ov16a')
        await wait(25)
        t = await fake.render(overlays.at(-1).render({ close() {} }), 'ov16a')
        return t
      }
      let ovTree = await renderOv()
      const ovCoreBtn = buttonsOf(ovTree).find(b => /核心字段/.test(labelOf(b)) && b.props['aria-expanded'] === true)
      assertCategoryHeadVisual(ovCoreBtn, true, '同卡全屏对比')
      // 点击折叠核心字段检查折叠态视觉
      ovCoreBtn.props.onClick()
      ovTree = await renderOv()
      const ovCoreCollapsed = buttonsOf(ovTree).find(b => /核心字段/.test(labelOf(b)) && b.props['aria-expanded'] === false)
      assertCategoryHeadVisual(ovCoreCollapsed, false, '同卡全屏对比')

      // 3) 两卡工作版对比（WorkingCompare）分类折叠头检查
      await buttonsOf(panelTree).find(b => labelOf(b).trim() === '两卡对比').props.onClick()
      const wcNode = overlays.at(-1).render({ close() {} })
      const renderWc = async () => {
        let t = await fake.render(wcNode, 'wc16a')
        await wait(25)
        t = await fake.render(wcNode, 'wc16a')
        return t
      }
      let wcTree = await renderWc()
      flatten(wcTree).filter(n => n?.type === 'select')[0].props.onChange({ target: { value: CARD_A } })
      wcTree = await renderWc()
      flatten(wcTree).filter(n => n?.type === 'select')[1].props.onChange({ target: { value: CARD_B } })
      wcTree = await renderWc()
      await buttonsOf(wcTree).find(b => labelOf(b).trim() === '比较工作版').props.onClick()
      wcTree = await renderWc()

      const wcWbOpen = buttonsOf(wcTree).find(b => b.props?.['data-category-toggle'] === 'worldbook')
      assertCategoryHeadVisual(wcWbOpen, true, '两卡对比')
      wcWbOpen.props.onClick()
      wcTree = await renderWc()
      const wcWbClosed = buttonsOf(wcTree).find(b => b.props?.['data-category-toggle'] === 'worldbook')
      assertCategoryHeadVisual(wcWbClosed, false, '两卡对比')
    } finally {
      fake.unmount()
    }
  })
})

const checkboxesOf = tree => flatten(tree).filter(
  node => node && typeof node === 'object' && node.type === 'input' && node.props?.type === 'checkbox',
)

test('切片 B：取消常驻恢复预览横幅，复选框与轻量「恢复旧值」按钮收纳在标题行/设置行右侧，summary 内操作不误触折叠，世界书保持只读', async () => {
  await setupRichCards(async ({ host, clientFactory }) => {
    const fake = createReact()
    const overlays = []
    try {
      const client = clientFactory(() => fake.React).__test
      const ui = {
        apiVersion: 8,
        callHost: (name, args) => host.call(name, args),
        openOverlay: opts => { overlays.push(opts); return { close() {} } },
      }
      const renderPanel = async () => {
        let t = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g16b' }), 'p16b')
        await wait(25)
        t = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g16b' }), 'p16b')
        return t
      }

      // 1) 侧栏展开「核心字段」「开场白」「内置世界书」「正则」「脚本」
      let panelTree = await renderPanel()
      for (const grp of [/开场白/, /内置世界书/, /正则/, /脚本/]) {
        const btn = buttonsOf(panelTree).find(b => grp.test(labelOf(b)) && b.props['aria-expanded'] === false)
        if (btn) {
          btn.props.onClick()
          panelTree = await renderPanel()
        }
      }

      // 展开多属性修改的正则卡片查看紧凑设置区
      const rxSummary = flatten(panelTree).find(n => n?.type === 'summary' && /状态清洗V2/.test(textOfTree(n)))
      assert.ok(rxSummary, '侧栏应存在修改后的正则卡片')
      rxSummary.props.onClick({ preventDefault() {} })
      panelTree = await renderPanel()

      // 展开前（未点击任何恢复按钮前）：严禁存在常驻「恢复预览」横幅与「先看目标值再决定」文案
      const initialText = textOfTree(panelTree)
      assert.doesNotMatch(initialText, /恢复预览/, '未点击恢复前不得存在常驻「恢复预览」横幅')
      assert.doesNotMatch(initialText, /先看目标值再决定/, '不得存在「先看目标值再决定」常驻提示')
      assert.ok(!buttonsOf(panelTree).some(b => labelOf(b) === '恢复这条旧值'), '旧版厚重横幅按钮「恢复这条旧值」应已替换为轻量「恢复旧值」')

      // 1a) 核心字段、新增开场白等可恢复卡片的轻量「恢复旧值」与复选框应收纳在 <summary> 标题行右侧
      const greetingAddedCard = flatten(panelTree).find(n => n?.type === 'details' && /新增深夜开场白/.test(textOfTree(n)))
      assert.ok(greetingAddedCard, '应存在新增开场白卡片')
      const greetingSummary = flatten(greetingAddedCard).find(n => n?.type === 'summary')
      const greetingRestoreBtn = buttonsOf(greetingSummary).find(b => labelOf(b) === '恢复旧值')
      const greetingCheck = checkboxesOf(greetingSummary)[0]
      assert.ok(greetingRestoreBtn, '新增开场白标题行右侧应收纳轻量「恢复旧值」按钮')
      assert.ok(greetingCheck, '新增开场白标题行右侧应收纳整组恢复复选框')

      // 验证在 <summary> 内点击复选框与「恢复旧值」按钮会调用 stopPropagation 且不误触卡片折叠状态
      assert.equal(greetingAddedCard.props.open, false)
      let stopCount = 0
      greetingCheck.props.onClick?.({ stopPropagation() { stopCount += 1 } })
      greetingCheck.props.onChange({ target: { checked: true }, stopPropagation() { stopCount += 1 } })
      panelTree = await renderPanel()
      assert.ok(stopCount >= 1, 'summary 内复选框点击必须调用 stopPropagation 防止误触折叠')
      const greetingAfterCheck = flatten(panelTree).find(n => n?.type === 'details' && /新增深夜开场白/.test(textOfTree(n)))
      assert.equal(greetingAfterCheck.props.open, false, '勾选整组恢复不得误触展开卡片')

      // 1b) 点击标题行右侧「恢复旧值」后，不改变卡片折叠状态，就地展开恢复预览与确认面板，并支持收起预览
      let btnStopCount = 0
      const greetingBtnNow = buttonsOf(flatten(greetingAfterCheck).find(n => n?.type === 'summary')).find(b => labelOf(b) === '恢复旧值')
      greetingBtnNow.props.onClick({ stopPropagation() { btnStopCount += 1 } })
      await wait(25)
      panelTree = await renderPanel()
      assert.ok(btnStopCount >= 1, 'summary 内「恢复旧值」按钮点击必须调用 stopPropagation')
      const greetingAfterClick = flatten(panelTree).find(n => n?.type === 'details' && /新增深夜开场白/.test(textOfTree(n)))
      assert.equal(greetingAfterClick.props.open, false, '点击标题行「恢复旧值」不应误触翻折卡片本身')
      assert.match(textOfTree(panelTree), /恢复预览/, '点击「恢复旧值」后应就地展开恢复预览面板')
      assert.ok(buttonsOf(panelTree).some(b => labelOf(b) === '确认恢复'), '预览面板应提供「确认恢复」按钮')
      const collapsePreviewBtn = buttonsOf(panelTree).find(b => labelOf(b) === '收起预览')
      assert.ok(collapsePreviewBtn, '预览面板应支持「收起预览」')
      collapsePreviewBtn.props.onClick({ stopPropagation() {} })
      panelTree = await renderPanel()
      assert.doesNotMatch(textOfTree(panelTree), /恢复预览/, '收起预览后恢复预览面板再次隐藏')

      // 1c) 紧凑设置行右侧收纳复选框与轻量「恢复旧值」按钮
      const rxCard = flatten(panelTree).find(n => n?.type === 'details' && /状态清洗V2/.test(textOfTree(n)))
      const rxCardSummary = flatten(rxCard).find(n => n?.type === 'summary')
      assert.ok(checkboxesOf(rxCardSummary).length >= 1, '多属性修改条目标题行右侧应收纳一键整条复选框')
      const rxCompact = flatten(rxCard).find(n => n?.props?.['data-compact-settings'] === 'true')
      assert.ok(rxCompact, '正则卡片应展示紧凑设置区')
      assert.doesNotMatch(textOfTree(rxCompact), /恢复预览/, '紧凑设置区平时不得有常驻恢复预览横幅')
      assert.ok(buttonsOf(rxCompact).some(b => labelOf(b) === '恢复旧值'), '紧凑设置行右侧应收纳轻量「恢复旧值」按钮')
      assert.ok(checkboxesOf(rxCompact).length >= 1, '紧凑设置行右侧应收纳加入整组恢复复选框')

      // 1d) 内置世界书继续零恢复控件并展示无歧义只读提示
      const wbCard = flatten(panelTree).find(n => n?.type === 'details' && String(n.props?.['data-entry-card'] || '').includes('character_book'))
      assert.ok(wbCard, '应存在世界书卡片')
      assert.match(textOfTree(panelTree), /宿主接口暂未开放世界书写回（可展开查看或复制内容）/)
      assert.equal(checkboxesOf(wbCard).length, 0, '内置世界书卡片不得有任何复选框')
      assert.ok(!buttonsOf(wbCard).some(b => /恢复/.test(labelOf(b))), '内置世界书卡片不得有任何恢复按钮')

      // 2) 同卡版本全屏对比（CompareOverlay）同样取消常驻横幅并轻量收纳在标题行/设置行右侧
      const zoomBtns = buttonsOf(panelTree).filter(b => labelOf(b).trim() === '放大查看')
      await zoomBtns[0].props.onClick({ preventDefault() {} })
      const renderOv = async () => {
        let t = await fake.render(overlays.at(-1).render({ close() {} }), 'ov16b')
        await wait(25)
        t = await fake.render(overlays.at(-1).render({ close() {} }), 'ov16b')
        return t
      }
      const ovTree = await renderOv()
      const ovText = textOfTree(ovTree)
      assert.doesNotMatch(ovText, /恢复预览/, '全屏对比平时不得存在常驻「恢复预览」横幅')
      assert.doesNotMatch(ovText, /先看目标值再决定/, '全屏对比不得存在常驻提示')
    } finally {
      fake.unmount()
    }
  })
})

test('切片 C：轻量按需交互下完整保持先预览再确认、紧凑设置单条恢复、一键整条勾选原子写回、身份重定位与并发冲突保护闭环', async () => {
  await setupRichCards(async ({ host, clientFactory }) => {
    const fake = createReact()
    const overlays = []
    try {
      const client = clientFactory(() => fake.React).__test
      const ui = {
        apiVersion: 8,
        callHost: (name, args) => host.call(name, args),
        openOverlay: opts => { overlays.push(opts); return { close() {} } },
      }
      const renderPanel = async () => {
        let t = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g16c' }), 'p16c')
        await wait(25)
        t = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g16c' }), 'p16c')
        return t
      }

      // 在 seq1 之后再插入前置正则和前置脚本使 rx-1、sc-1 下标漂移到 1，验证语义身份重定位
      await host.mutate(CARD_A, json => {
        json.data.extensions.regex_scripts.unshift({ id: 'rx-head', scriptName: '前置正则', findRegex: 'x', replaceString: 'y', placement: [1], disabled: false })
        json.data.extensions.tavern_helper.scripts.unshift({ id: 'sc-head', name: '前置脚本', content: 'noop()', button: [], enabled: true })
      })
      await wait(60)

      // 1) 核心字段在标题行右侧点击「恢复旧值」→ 先预览再确认写回
      let panelTree = await renderPanel()
      const coreDescCard = flatten(panelTree).find(n => n?.type === 'details' && n.props?.['data-entry-card'] === '/description' && /第三版角色描述/.test(textOfTree(n)))
      assert.ok(coreDescCard, '应找到最新核心字段角色描述卡片')
      const coreSummary = flatten(coreDescCard).find(n => n?.type === 'summary')
      const writesBeforeCore = host.calls.filter(n => n === 'updateCardRaw').length
      buttonsOf(coreSummary).find(b => labelOf(b) === '恢复旧值').props.onClick({ stopPropagation() {} })
      await wait(25)
      panelTree = await renderPanel()
      assert.equal(host.calls.filter(n => n === 'updateCardRaw').length, writesBeforeCore, '预览阶段零写卡')
      assert.match(textOfTree(panelTree), /第二版角色描述/, '预览目标值为第二版角色描述')
      buttonsOf(panelTree).find(b => labelOf(b) === '确认恢复').props.onClick({ stopPropagation() {} })
      await wait(40)
      panelTree = await renderPanel()
      assert.equal(host.snapshot(CARD_A).data.description, '第二版角色描述', '核心字段按需预览后确认恢复写回成功')

      // 2) 紧凑设置行单条恢复（rx-1 的 disabled 还原为 false）+ 语义身份重定位 + 异条目并发安全重试
      for (const btn of buttonsOf(panelTree).filter(b => /(正则|脚本)/.test(labelOf(b)) && b.props['aria-expanded'] === false)) {
        btn.props.onClick()
      }
      panelTree = await renderPanel()
      const rxSummary = flatten(panelTree).find(n => n?.type === 'summary' && /状态清洗V2/.test(textOfTree(n)))
      assert.ok(rxSummary, '应找到状态清洗V2正则卡片')
      rxSummary.props.onClick({ preventDefault() {} })
      panelTree = await renderPanel()

      const rxCard = flatten(panelTree).findLast(n => n?.type === 'details' && /状态清洗V2/.test(textOfTree(n)))
      const rxCompact = flatten(rxCard).find(n => n?.props?.['data-compact-settings'] === 'true')
      const disabledRow = flatten(rxCompact).findLast(n => n?.type === 'div' && /禁用/.test(textOfTree(n)) && buttonsOf(n).some(b => labelOf(b) === '恢复旧值'))
      assert.ok(disabledRow, '紧凑设置行「禁用」右侧应有「恢复旧值」按钮')
      buttonsOf(disabledRow).find(b => labelOf(b) === '恢复旧值').props.onClick({ stopPropagation() {} })
      await wait(25)
      panelTree = await renderPanel()
      assert.match(textOfTree(panelTree), /按身份重定位/, '紧凑设置项预览应明确展示身份重定位信息')

      let hooked = false
      host.hooks.beforeWrite = async () => {
        if (hooked) return
        hooked = true
        await host.silentField(CARD_A, '/data/personality', '并发性格改动')
      }
      buttonsOf(panelTree).find(b => labelOf(b) === '确认恢复').props.onClick({ stopPropagation() {} })
      await wait(50)
      host.hooks.beforeWrite = undefined
      panelTree = await renderPanel()
      assert.equal(host.snapshot(CARD_A).data.extensions.regex_scripts[1].disabled, false, '经重定位与异条目并发重试成功恢复 rx-1.disabled=false')
      assert.equal(host.snapshot(CARD_A).data.personality, '并发性格改动', '异条目并发改动完整保留')

      // 3) 折叠态多属性修改条目标题行一键整条勾选/取消（无需先展开详情即可全选全部子字段）
      for (const btn of buttonsOf(panelTree).filter(b => /脚本/.test(labelOf(b)) && b.props['aria-expanded'] === false)) {
        btn.props.onClick()
      }
      panelTree = await renderPanel()
      const scCard = flatten(panelTree).findLast(n => n?.type === 'details' && /初始化脚本V2/.test(textOfTree(n)))
      assert.equal(scCard.props.open, false, '脚本卡片此时仍保持折叠状态')
      const scSummary = flatten(scCard).find(n => n?.type === 'summary')
      const scToggleLabel = flatten(scSummary).find(n => n?.type === 'label' && /整条改动加入整组恢复/.test(textOfTree(n)))
      assert.ok(scToggleLabel, '脚本卡片标题行右侧提供一键整条勾选入口')
      checkboxesOf(scToggleLabel)[0].props.onChange({ target: { checked: true }, stopPropagation() {} })
      panelTree = await renderPanel()
      assert.match(textOfTree(panelTree), /已勾选 4 条/, '折叠态一键勾选即可把该脚本全部 4 个修改子字段加入整组恢复')
      // 取消整条勾选
      const scSummaryAfter = flatten(flatten(panelTree).findLast(n => n?.type === 'details' && /初始化脚本V2/.test(textOfTree(n)))).find(n => n?.type === 'summary')
      checkboxesOf(scSummaryAfter)[0].props.onChange({ target: { checked: false }, stopPropagation() {} })
      panelTree = await renderPanel()
      assert.doesNotMatch(textOfTree(panelTree), /已勾选 4 条/, '再次点击一键取消整条全部子字段')

      // 4) 同卡全屏对比（#0 -> #1）中一键勾选脚本全部子字段整组原子恢复 + 同条目并发冲突阻断与再确认
      const tl = await host.call('card-diff:timeline', { card: CARD_A })
      const seq1 = tl.entries.find(e => e.origin === 'observe').seq
      const renderOv = async () => {
        for (let i = 0; i < 3; i += 1) {
          fake.render(fake.React.createElement(client.CompareOverlay, { ui, card: CARD_A, from: 0, to: seq1, close() {}, focusEntry: false }), 'ov16c')
          await wait(15)
        }
        return fake.render(fake.React.createElement(client.CompareOverlay, { ui, card: CARD_A, from: 0, to: seq1, close() {}, focusEntry: false }), 'ov16c')
      }
      let ovTree = await renderOv()
      buttonsOf(ovTree).find(b => /脚本/.test(labelOf(b)) && b.props['aria-expanded'] === false)?.props.onClick()
      ovTree = await renderOv()
      const ovScSummary = flatten(ovTree).find(n => n?.type === 'summary' && /初始化脚本V2/.test(textOfTree(n)))
      const ovScAllLabel = flatten(ovScSummary).find(n => n?.type === 'label' && /整条改动加入整组恢复/.test(textOfTree(n)))
      assert.ok(ovScAllLabel, '全屏对比脚本条目标题行右侧同样提供一键整条勾选')
      checkboxesOf(ovScAllLabel)[0].props.onChange({ target: { checked: true }, stopPropagation() {} })
      ovTree = await renderOv()
      buttonsOf(ovTree).find(b => labelOf(b) === '预览整组恢复').props.onClick()
      ovTree = await renderOv()

      // 注入同条目并发修改 sc-1.content，必须阻断并要求再次确认
      await host.mutate(CARD_A, json => { json.data.extensions.tavern_helper.scripts[1].content = 'initConcurrent()' })
      await wait(40)
      buttonsOf(ovTree).find(b => labelOf(b) === '确认整组恢复').props.onClick()
      await wait(40)
      ovTree = await renderOv()
      assert.equal(host.snapshot(CARD_A).data.extensions.tavern_helper.scripts[1].content, 'initConcurrent()', '同条目并发冲突必须阻断不静默覆盖')
      const reconfirm = buttonsOf(ovTree).find(b => /确认整组恢复（已更新的差异）/.test(labelOf(b)))
      assert.ok(reconfirm, '冲突后展示更新的预览与再确认按钮')
      const writesBeforeBatch = host.calls.filter(n => n === 'updateCardRaw').length
      reconfirm.props.onClick()
      await wait(50)
      assert.equal(host.calls.filter(n => n === 'updateCardRaw').length, writesBeforeBatch + 1, '整组确认仅发一次原子写')
      const scFinal = host.snapshot(CARD_A).data.extensions.tavern_helper.scripts[1]
      assert.equal(scFinal.name, '初始化脚本')
      assert.equal(scFinal.content, 'initV1()')
      assert.equal(scFinal.enabled, true)
      assert.deepEqual(scFinal.button, [{ name: '打开', visible: true }])
    } finally {
      fake.unmount()
    }
  })
})

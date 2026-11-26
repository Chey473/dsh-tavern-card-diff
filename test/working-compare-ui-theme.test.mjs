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
    const dir = await mkdtemp(path.join(os.tmpdir(), 'card-ui-theme-'))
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

async function openWorkingCompare(host) {
  const fake = createReact()
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.resolve('lib/client.js')).href + '?ui=' + Date.now() + Math.random()) }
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

  buttonsOf(panel).find(button => labelOf(button) === '两卡对比').props.onClick()
  fake.unmount()
  const render = () => fake.render(overlay, 'working-overlay')
  return { fake, render, calls }
}

const selectsOf = tree => flatten(tree).filter(node => node?.type === 'select')
const btnOf = (tree, label) => buttonsOf(tree).find(b => labelOf(b) === label)

test('切片1（分类卡片折叠）：按 GROUP_ORDER 组织非空分类，全部默认展开，条目默认折叠且支持单独折叠/展开', withHost(async (host, { start }) => {
  // 故意覆盖 core、greetings、worldbook、regex、scripts、extensions，留空 other 验证空分类不渲染
  host.addCard(CARD_A, wrap({
    name: '卡A',
    description: '核心描述A',
    alternate_greetings: ['开场白A'],
    character_book: {
      entries: [{ id: 1, comment: '世界书条目1', content: '旧世界书正文' }],
    },
    extensions: {
      regex_scripts: [{ id: 'rx-1', scriptName: '正则1', findRegex: '/a/', replaceString: 'b' }],
      tavern_helper: {
        scripts: [{ id: 'sc-1', name: '脚本1', content: 'old()' }],
        variables: { mood: 'calm' },
      },
    },
  }))
  host.addCard(CARD_B, wrap({
    name: '卡B',
    description: '核心描述B',
    alternate_greetings: ['开场白B'],
    character_book: {
      entries: [{ id: 1, comment: '世界书条目1', content: '新世界书正文' }],
    },
    extensions: {
      regex_scripts: [{ id: 'rx-1', scriptName: '正则1', findRegex: '/a/', replaceString: 'c' }],
      tavern_helper: {
        scripts: [{ id: 'sc-1', name: '脚本1', content: 'new()' }],
        variables: { mood: 'happy' },
      },
    },
  }))
  await start()

  const { fake, render } = await openWorkingCompare(host)
  try {
    let tree = await render()
    selectsOf(tree)[0].props.onChange({ target: { value: CARD_A } })
    tree = await render()
    selectsOf(tree)[1].props.onChange({ target: { value: CARD_B } })
    tree = await render()
    btnOf(tree, '比较工作版').props.onClick()
    tree = await render()

    const categoryButtons = flatten(tree).filter(n => n?.type === 'button' && n?.props?.['data-category-toggle'])
    assert.deepEqual(
      categoryButtons.map(b => b.props['data-category-toggle']),
      ['core', 'greetings', 'worldbook', 'regex', 'scripts', 'extensions'],
      '应严格按 GROUP_ORDER 顺序仅渲染非空分类（other 为空不渲染）',
    )
    assert.ok(categoryButtons.every(b => b.props['aria-expanded'] === true), '所有非空分类必须默认全部展开')
    assert.match(labelOf(categoryButtons[0]), /核心字段/)
    assert.match(labelOf(categoryButtons[0]), /2/)
    assert.match(labelOf(categoryButtons[2]), /内置世界书/)

    // 所有分类下的具体差异条目默认折叠
    const allDetails = flatten(tree).filter(n => n?.type === 'details')
    assert.ok(allDetails.length >= 6)
    assert.ok(allDetails.every(d => d.props.open === false), '所有具体差异条目默认必须折叠')

    // 单独折叠「核心字段」分类：分类头变为 aria-expanded=false，且其下条目不再渲染
    const coreBtn = categoryButtons.find(b => b.props['data-category-toggle'] === 'core')
    coreBtn.props.onClick()
    tree = await render()
    const coreBtnAfter = flatten(tree).find(n => n?.type === 'button' && n?.props?.['data-category-toggle'] === 'core')
    assert.equal(coreBtnAfter.props['aria-expanded'], false)
    assert.ok(!flatten(tree).some(n => n?.type === 'details' && textOfTree(n).includes('/description')), '折叠核心字段后其下条目应隐藏')
    assert.ok(flatten(tree).some(n => n?.type === 'details' && textOfTree(n).includes('世界书条目1')), '其他分类仍保持展开')

    // 再次点击重新展开「核心字段」
    coreBtnAfter.props.onClick()
    tree = await render()
    const coreBtnReopen = flatten(tree).find(n => n?.type === 'button' && n?.props?.['data-category-toggle'] === 'core')
    assert.equal(coreBtnReopen.props['aria-expanded'], true)
    assert.ok(flatten(tree).some(n => n?.type === 'details' && textOfTree(n).includes('/description')))
  } finally {
    fake.unmount()
  }
}))

test('切片2（全部展开/全部折叠）：批量控制条目详情且与分类折叠状态完全独立正交', withHost(async (host, { start }) => {
  host.addCard(CARD_A, wrap({
    name: '卡A',
    description: '核心旧描述',
    character_book: {
      entries: [
        { id: 1, comment: '世界书甲', content: '旧甲' },
        { id: 2, comment: '世界书乙', content: '旧乙' },
      ],
    },
    extensions: {
      regex_scripts: [{ id: 'rx-1', scriptName: '正则甲', findRegex: '/a/', replaceString: '1' }],
    },
  }))
  host.addCard(CARD_B, wrap({
    name: '卡B',
    description: '核心新描述',
    character_book: {
      entries: [
        { id: 1, comment: '世界书甲', content: '新甲' },
        { id: 2, comment: '世界书乙', content: '新乙' },
      ],
    },
    extensions: {
      regex_scripts: [{ id: 'rx-1', scriptName: '正则甲', findRegex: '/a/', replaceString: '2' }],
    },
  }))
  await start()

  const { fake, render } = await openWorkingCompare(host)
  const catBtn = (tree, id) => flatten(tree).find(n => n?.type === 'button' && n?.props?.['data-category-toggle'] === id)
  const catSection = (tree, id) => flatten(tree).find(n => n?.type === 'section' && n?.props?.['data-category-card'] === id)
  const topDetailsInCat = (tree, id) => {
    const sec = catSection(tree, id)
    if (!sec) return []
    // 只取每个 WorkingDiffRow 的顶层 details（排除聚合条目内部子字段 WorkingFieldRow 的 details）
    return flatten(sec).filter(n => n?.type === 'details' && n?.props?.['data-working-row'] !== undefined)
  }

  try {
    let tree = await render()
    selectsOf(tree)[0].props.onChange({ target: { value: CARD_A } })
    tree = await render()
    selectsOf(tree)[1].props.onChange({ target: { value: CARD_B } })
    tree = await render()
    btnOf(tree, '比较工作版').props.onClick()
    tree = await render()

    const expandAllBtn = btnOf(tree, '全部展开')
    const collapseAllBtn = btnOf(tree, '全部折叠')
    assert.ok(expandAllBtn && collapseAllBtn, '结果工具栏必须提供「全部展开」与「全部折叠」按钮')

    // 1. 先单独折叠「核心字段」，保持「内置世界书」和「正则」展开
    catBtn(tree, 'core').props.onClick()
    tree = await render()
    assert.equal(catBtn(tree, 'core').props['aria-expanded'], false)
    assert.equal(catBtn(tree, 'worldbook').props['aria-expanded'], true)

    // 2. 点击「全部展开」：分类折叠头状态绝对不变，展开分类下的条目详情全部展开
    btnOf(tree, '全部展开').props.onClick()
    tree = await render()
    assert.equal(catBtn(tree, 'core').props['aria-expanded'], false, '「全部展开」绝不可展开已折叠的「核心字段」分类')
    assert.equal(catBtn(tree, 'worldbook').props['aria-expanded'], true, '「全部展开」绝不可改变「内置世界书」分类状态')
    assert.equal(catBtn(tree, 'regex').props['aria-expanded'], true)

    const wbDetailsAfterExpand = topDetailsInCat(tree, 'worldbook')
    assert.equal(wbDetailsAfterExpand.length, 2)
    assert.ok(wbDetailsAfterExpand.every(d => d.props.open === true), '内置世界书下的条目详情必须全部展开')
    const rxDetailsAfterExpand = topDetailsInCat(tree, 'regex')
    assert.equal(rxDetailsAfterExpand.length, 1)
    assert.equal(rxDetailsAfterExpand[0].props.open, true)
    assert.match(textOfTree(tree), /旧甲/)
    assert.match(textOfTree(tree), /新甲/)

    // 重新点开「核心字段」，它下面的条目也因全部展开而处于展开状态
    catBtn(tree, 'core').props.onClick()
    tree = await render()
    const coreDetails = topDetailsInCat(tree, 'core')
    assert.ok(coreDetails.length >= 1 && coreDetails.every(d => d.props.open === true))

    // 3. 再次折叠「核心字段」，然后点击「全部折叠」
    catBtn(tree, 'core').props.onClick()
    tree = await render()
    assert.equal(catBtn(tree, 'core').props['aria-expanded'], false)
    btnOf(tree, '全部折叠').props.onClick()
    tree = await render()
    assert.equal(catBtn(tree, 'core').props['aria-expanded'], false, '「全部折叠」绝不可改变已折叠分类的状态')
    assert.equal(catBtn(tree, 'worldbook').props['aria-expanded'], true, '「全部折叠」绝不可折叠已展开分类的状态')
    const wbDetailsAfterCollapse = topDetailsInCat(tree, 'worldbook')
    assert.ok(wbDetailsAfterCollapse.every(d => d.props.open === false), '所有条目详情必须收起')

    // 点开「核心字段」，其下条目亦处于折叠状态
    catBtn(tree, 'core').props.onClick()
    tree = await render()
    assert.ok(topDetailsInCat(tree, 'core').every(d => d.props.open === false))

    // 4. 单条 onToggle({ currentTarget: { open: true / false } }) 仍可单独控制
    const firstWb = topDetailsInCat(tree, 'worldbook')[0]
    firstWb.props.onToggle({ currentTarget: { open: true } })
    tree = await render()
    assert.equal(topDetailsInCat(tree, 'worldbook')[0].props.open, true)
    assert.equal(topDetailsInCat(tree, 'worldbook')[1].props.open, false)
    topDetailsInCat(tree, 'worldbook')[0].props.onToggle({ currentTarget: { open: false } })
    tree = await render()
    assert.equal(topDetailsInCat(tree, 'worldbook')[0].props.open, false)

    // 5. 切换模式再重新比较后，分类全部恢复展开、条目恢复折叠
    catBtn(tree, 'core').props.onClick()
    tree = await render()
    btnOf(tree, '全部展开').props.onClick()
    tree = await render()
    btnOf(tree, '智能模式').props.onClick()
    tree = await render()
    btnOf(tree, '比较工作版').props.onClick()
    tree = await render()
    assert.equal(catBtn(tree, 'core').props['aria-expanded'], true)
    assert.ok(topDetailsInCat(tree, 'worldbook').every(d => d.props.open === false))
  } finally {
    fake.unmount()
  }
}))

test('切片3（酒馆原生主题风格与约束校验）：公开令牌、.dsh-tavern-btn、零未公开类名、窄栏换行与键盘焦点', withHost(async (host, { start }) => {
  const clientSource = await readFile(path.resolve('lib/client.js'), 'utf8')
  const requiredTokens = [
    '--dsh-tavern-accent',
    '--dsh-tavern-accent-soft',
    '--dsh-tavern-accent-border',
    '--dsh-tavern-accent-ink',
    '--dsh-tavern-accent-muted',
    '--dsh-tavern-accent-hairline',
    '--dsh-tavern-accent-cream',
    '--dsh-tavern-accent-surface',
    '--dsh-tavern-accent-error',
    '--dsh-tavern-radius-sm',
    '--dsh-tavern-radius-md',
    '--dsh-tavern-radius-lg',
    '--dsh-tavern-font-display',
    '--dsh-tavern-font-sans',
  ]
  for (const token of requiredTokens) {
    assert.ok(clientSource.includes(token), 'lib/client.js 必须使用酒馆公开主题令牌：' + token)
  }
  assert.ok(clientSource.includes('dsh-tavern-btn'), 'lib/client.js 必须使用公开通用按钮类 .dsh-tavern-btn')
  assert.doesNotMatch(clientSource, /dsh-tavern-segmented/, '严禁依赖未公开宿主分段器类名')
  assert.doesNotMatch(clientSource, /\buseMemo\b|\buseContext\b|\bFragment\b/, '严禁使用 fake-react.mjs 未实现的 hooks/API')
  assert.doesNotMatch(clientSource, /ui\.components/, '不得强依赖宿主高版本 ui.components')
  assert.doesNotMatch(clientSource, /_[a-zA-Z][a-zA-Z0-9]*_[a-z0-9]{4,}/, '严禁出现 CSS Module 哈希类名')
  assert.doesNotMatch(clientSource, /const ACCENT_SOFT = 'var\(--dsh-tavern-accent-soft\)'/, 'ACCENT_SOFT 必须具备公开变量回退')
  assert.match(clientSource, /const SURFACE = 'var\(--dsh-tavern-accent-surface, var\(--dsw-alias-bg-layer-1\)\)'/, 'SURFACE 应规范回退到 --dsw-alias-bg-layer-1')
  assert.match(clientSource, /const CREAM = 'var\(--dsh-tavern-accent-cream, var\(--dsw-alias-bg-base\)\)'/, 'CREAM 应规范回退到 --dsw-alias-bg-base')

  host.addCard(CARD_A, wrap({
    name: '卡A',
    description: '第一行旧文字',
    character_book: {
      entries: [{ id: 1, comment: '条目一', content: '旧内容' }],
    },
  }))
  host.addCard(CARD_B, wrap({
    name: '卡B',
    description: '第一行新文字',
    character_book: {
      entries: [{ id: 1, comment: '条目一', content: '新内容' }],
    },
  }))
  await start()

  const fake = createReact()
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.resolve('lib/client.js')).href + '?theme=' + Date.now()) }
  finally { delete globalThis.window }
  const client = loaded[0].factory(() => fake.React).__test

  let overlay
  const ui = {
    callHost(name, args) { return host.call(name, args) },
    openOverlay(options) { overlay = options.render({ close() {} }); return { close() {} } },
  }
  const storage = globalThis.localStorage
  globalThis.localStorage = { getItem: () => null, setItem() {} }
  let panelTree
  try { panelTree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true })) }
  finally { globalThis.localStorage = storage }

  try {
    // Panel 顶栏与分段 tabs 使用 .dsh-tavern-btn 与焦点样式
    assert.match(textOfTree(panelTree), /:focus-visible/)
    const compareEntryBtn = btnOf(panelTree, '两卡对比')
    assert.ok(String(compareEntryBtn.props.className || '').includes('dsh-tavern-btn'))
    const tabGroup = flatten(panelTree).find(n => n?.props?.['data-tabs'] === 'history')
    assert.ok(tabGroup)
    assert.ok(buttonsOf(tabGroup).every(b => String(b.props.className || '').includes('dsh-tavern-btn')))

    host.calls.length = 0
    compareEntryBtn.props.onClick()
    fake.unmount()

    const render = () => fake.render(overlay, 'working-overlay')
    let tree = await render()

    // WorkingCompare 根节点与焦点样式
    const root = flatten(tree).find(n => n?.props?.['data-view'] === 'working-compare')
    assert.ok(root)
    assert.equal(root.props['data-plugin'], 'dsh-tavern-card-diff')
    assert.equal(root.props.style.boxSizing, 'border-box')
    assert.equal(root.props.style.minWidth, 0)
    assert.equal(root.props.style.overflowX, 'hidden')
    assert.match(String(root.props.style.background || ''), /--dsh-tavern-accent-cream/)
    assert.match(textOfTree(tree), /\[data-view="working-compare"\][\s\S]*:is\(button,input,select,summary\):focus-visible/)

    // 标题衬线字体与关闭按钮 autoFocus + .dsh-tavern-btn
    const h2 = flatten(tree).find(n => n?.type === 'h2')
    assert.match(String(h2?.props?.style?.fontFamily || ''), /--dsh-tavern-font-display/)
    const closeBtn = btnOf(tree, '关闭')
    assert.equal(closeBtn.props.autoFocus, true)
    assert.ok(String(closeBtn.props.className || '').includes('dsh-tavern-btn'))

    // 选卡区仍保持前两个 select，且选卡区外包卡片使用表面底色与圆角令牌
    const selects = selectsOf(tree)
    assert.equal(selects.length, 2)
    const pickerCard = flatten(tree).find(n => n?.props?.['data-card-picker'] === 'true')
    assert.ok(pickerCard)
    assert.match(String(pickerCard.props.style.background || ''), /--dsh-tavern-accent-surface/)
    assert.match(String(pickerCard.props.style.borderRadius || ''), /--dsh-tavern-radius-lg/)

    // 所有按钮均为 type="button" 且含 dsh-tavern-btn
    const allBtns = buttonsOf(tree)
    assert.ok(allBtns.length >= 4)
    assert.ok(allBtns.every(b => b.props.type === 'button' && String(b.props.className || '').includes('dsh-tavern-btn')))

    selects[0].props.onChange({ target: { value: CARD_A } })
    tree = await render()
    selectsOf(tree)[1].props.onChange({ target: { value: CARD_B } })
    tree = await render()
    btnOf(tree, '比较工作版').props.onClick()
    tree = await render()

    // 分类卡片样式 + 展开后 DiffMode 红线兼容性检查
    const catCard = flatten(tree).find(n => n?.props?.['data-category-card'] === 'worldbook')
    assert.ok(catCard)
    assert.match(String(catCard.props.style.background || ''), /--dsh-tavern-accent-surface/)
    assert.match(String(catCard.props.style.borderRadius || ''), /--dsh-tavern-radius-md/)

    btnOf(tree, '全部展开').props.onClick()
    tree = await render()

    // 核心字段展开后渲染 DiffMode，检查行内 maxWidth 与高亮圆角保持兼容
    const inlineDiff = flatten(tree).find(n => n?.props?.['data-diff-mode'] === 'inline')
    assert.ok(inlineDiff)
    assert.equal(inlineDiff.props.style?.maxWidth, undefined)
    assert.ok(flatten(inlineDiff).some(n => n?.props?.style?.borderRadius === '2px'))
    assert.ok(flatten(tree).some(n => n?.props?.style?.overflowWrap === 'anywhere'))

    // 切换并排模式保持 gridTemplateColumns: 'repeat(2, minmax(0, 1fr))'
    btnOf(tree, '并排').props.onClick()
    tree = await render()
    const splitDiff = flatten(tree).find(n => n?.props?.['data-diff-mode'] === 'split')
    assert.ok(splitDiff)
    assert.equal(splitDiff.props.style.gridTemplateColumns, 'repeat(2, minmax(0, 1fr))')

    assert.deepEqual(new Set(host.calls), new Set(['listCards', 'cardRevision', 'readCardRaw']))
  } finally {
    fake.unmount()
  }
}))

test('回归修复：分类折叠不压扁丢标题、全屏层不锁死高度阻断滚动、未配对项目置顶且支持筛选与无备注触发词提示', withHost(async (host, { start }) => {
  host.addCard(CARD_A, wrap({
    name: '卡A',
    description: '旧核心描述',
    character_book: {
      entries: [
        { id: 1, comment: '已配对条目一', content: '旧正文1', depth: 1 },
        { id: 2, comment: '已配对条目二', content: '旧正文2', depth: 2 },
        { id: 3, comment: '', keys: ['龙裔血脉'], content: '仅左卡存在的无备注设定' },
      ],
    },
    extensions: {
      regex_scripts: [
        { id: 'rx-1', scriptName: '已配对正则', findRegex: '/a/', replaceString: '1' },
      ],
    },
  }))
  host.addCard(CARD_B, wrap({
    name: '卡B',
    description: '新核心描述',
    character_book: {
      entries: [
        { id: 1, comment: '已配对条目一', content: '新正文1', depth: 1 },
        { id: 2, comment: '已配对条目二', content: '新正文2', depth: 2 },
        { id: 9, comment: '右侧独有条目', content: '仅右卡存在的新设定' },
      ],
    },
    extensions: {
      regex_scripts: [
        { id: 'rx-1', scriptName: '已配对正则', findRegex: '/a/', replaceString: '2' },
      ],
    },
  }))
  await start()

  const { fake, render } = await openWorkingCompare(host)
  const catBtn = (tree, id) => flatten(tree).find(n => n?.type === 'button' && n?.props?.['data-category-toggle'] === id)
  const catSection = (tree, id) => flatten(tree).find(n => n?.type === 'section' && n?.props?.['data-category-card'] === id)

  try {
    let tree = await render()
    selectsOf(tree)[0].props.onChange({ target: { value: CARD_A } })
    tree = await render()
    selectsOf(tree)[1].props.onChange({ target: { value: CARD_B } })
    tree = await render()
    btnOf(tree, '比较工作版').props.onClick()
    tree = await render()

    // 1. 滚动与防压缩断言：根节点不得用 height: '100%' + overflowY: 'auto' 配合 overflow: 'hidden' 锁死截断
    const root = flatten(tree).find(n => n?.props?.['data-view'] === 'working-compare')
    assert.equal(root.props.style.height, 'auto', 'WorkingCompare 应自然撑高交由宿主 overlay 滚动，不可锁死 height: 100%')
    assert.equal(root.props.style.minHeight, '100%')
    assert.equal(root.props.style.overflowY, 'visible')

    // 2. 展开内置世界书、折叠核心字段与正则后，折叠卡片绝不可有 overflow: 'hidden' 且必须有 flexShrink: 0，标题完整可见
    catBtn(tree, 'core').props.onClick()
    tree = await render()
    catBtn(tree, 'regex').props.onClick()
    tree = await render()
    for (const id of ['core', 'worldbook', 'regex']) {
      const sec = catSection(tree, id)
      assert.ok(sec, '分类卡片必须存在: ' + id)
      assert.notEqual(sec.props.style.overflow, 'hidden', '分类卡片严禁设 overflow: hidden 导致 flex 最小高度归零吃掉标题')
      assert.equal(sec.props.style.flexShrink, 0, '分类卡片必须设 flexShrink: 0 防止被长列表挤压成扁条')
    }
    assert.match(labelOf(catBtn(tree, 'core')), /核心字段/, '折叠后的核心字段标题不可丢失')
    assert.match(labelOf(catBtn(tree, 'regex')), /正则/, '折叠后的正则标题不可丢失')
    assert.equal(catBtn(tree, 'worldbook').props['aria-expanded'], true)

    // 3. 内置世界书内未配对项目必须排在已配对修改项目之前，且无备注世界书展示触发词辅助识别
    const wbDetails = flatten(catSection(tree, 'worldbook')).filter(n => n?.type === 'details' && n?.props?.['data-working-row'] !== undefined)
    assert.equal(wbDetails.length, 4)
    assert.match(textOfTree(wbDetails[0]), /未配对/, '第 1 项应为未配对项目')
    assert.match(textOfTree(wbDetails[1]), /未配对/, '第 2 项应为未配对项目')
    assert.match(textOfTree(catSection(tree, 'worldbook')), /龙裔血脉/, '无备注世界书应回退展示主触发词，避免无法识别')

    // 4. 工具栏展示未配对计数并支持筛选「未配对项目」，且「全部展开/全部折叠」只影响符合当前筛选的条目、不改分类折叠状态
    const unpairedFilterBtn = buttonsOf(tree).find(b => /未配对/.test(labelOf(b)) && b.props['data-filter'] === 'unpaired')
    assert.ok(unpairedFilterBtn, '工具栏应提供未配对项目筛选按钮')
    unpairedFilterBtn.props.onClick()
    tree = await render()
    assert.ok(!catSection(tree, 'regex'), '仅看未配对时不含未配对项的分类不显示')
    const filteredWbDetails = flatten(catSection(tree, 'worldbook')).filter(n => n?.type === 'details' && n?.props?.['data-working-row'] !== undefined)
    assert.equal(filteredWbDetails.length, 2, '筛选未配对后只显示 2 条未配对项目')

    btnOf(tree, '全部展开').props.onClick()
    tree = await render()
    assert.ok(
      flatten(catSection(tree, 'worldbook'))
        .filter(n => n?.type === 'details' && n?.props?.['data-working-row'] !== undefined)
        .every(d => d.props.open === true),
      '筛选下的未配对条目应全部展开',
    )

    // 切回全部差异：先前折叠的核心字段和正则分类仍保持折叠，且未被筛中的已配对条目未被误展开
    const allFilterBtn = buttonsOf(tree).find(b => b.props['data-filter'] === 'all')
    allFilterBtn.props.onClick()
    tree = await render()
    assert.equal(catBtn(tree, 'core').props['aria-expanded'], false, '分类折叠状态不得被筛选或全部展开改变')
    assert.equal(catBtn(tree, 'regex').props['aria-expanded'], false)
    const allWbAfter = flatten(catSection(tree, 'worldbook')).filter(n => n?.type === 'details' && n?.props?.['data-working-row'] !== undefined)
    assert.equal(allWbAfter[0].props.open, true, '此前符合筛选的未配对条目保持展开')
    assert.equal(allWbAfter[2].props.open, false, '此前不符合筛选的已配对条目保持折叠')

    // 5. 真实浏览器路径：直接点击 <summary>（带 preventDefault）单向切换展开/收起，且幂等 toggle 不回退
    let prevented = false
    const thirdSummary = flatten(allWbAfter[2]).find(n => n?.type === 'summary')
    thirdSummary.props.onClick({ preventDefault() { prevented = true } })
    assert.equal(prevented, true, 'summary 点击应调用 preventDefault 防止原生 details 翻转竞态')
    tree = await render()
    const reopenedThird = flatten(catSection(tree, 'worldbook')).filter(n => n?.type === 'details' && n?.props?.['data-working-row'] !== undefined)[2]
    assert.equal(reopenedThird.props.open, true)
    // 模拟浏览器异步派发相同 open=true 的 toggle 事件：状态保持不变
    reopenedThird.props.onToggle({ currentTarget: { open: true } })
    tree = await render()
    assert.equal(flatten(catSection(tree, 'worldbook')).filter(n => n?.type === 'details' && n?.props?.['data-working-row'] !== undefined)[2].props.open, true)
  } finally {
    fake.unmount()
  }
}))

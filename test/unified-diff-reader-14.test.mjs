// 工单 #14：相似行智能配对与全分类统一行内/并排限高阅读器
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createFakeHost } from './fake-tavern.mjs'
import { createReact, textOfTree, buttonsOf, labelOf, flatten } from './fake-react.mjs'
import { apply as pluginApply } from '../lib/index.mjs'
import { textDiffOf } from '../lib/text.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

test('切片 A1：前插无关新行时，连续 del+add 块按相似度保序配对，旧行精准对照相似新行并局部高亮，前插行独立纯增', () => {
  const fromText = [
    '第一段保持不变的背景设定。',
    '主角习惯在清晨去图书馆喝热红茶并翻阅古籍。',
    '第二段保持不变的结尾说明。',
  ].join('\n')
  const toText = [
    '第一段保持不变的背景设定。',
    '【补充设定】城邦西南角在十年前曾发生过一次陨星坠落事件。',
    '主角习惯在深夜去图书馆喝冰咖啡并翻阅古籍。',
    '第二段保持不变的结尾说明。',
  ].join('\n')

  const diff = textDiffOf(fromText, toText)
  assert.equal(diff.rows.length, 5, '应为 same, 纯 add(前插), del(旧行), add(相似新行), same：' + JSON.stringify(diff.rows))
  assert.equal(diff.rows[0].kind, 'same')
  // 前插的无关新行独立标为纯新增，不与后面的修改旧行错配
  assert.equal(diff.rows[1].kind, 'add')
  assert.match(diff.rows[1].text, /陨星坠落/)
  assert.ok(diff.rows[1].parts.every(p => p.mark === true), '前插无关行整行标为新增高亮')

  // 原旧行精准与真正相似的新行紧邻上下对照并做字符级局部高亮
  assert.equal(diff.rows[2].kind, 'del')
  assert.match(diff.rows[2].text, /清晨/)
  assert.equal(diff.rows[3].kind, 'add')
  assert.match(diff.rows[3].text, /深夜/)

  const delMarks = diff.rows[2].parts.filter(p => p.mark).map(p => p.text).join('')
  const addMarks = diff.rows[3].parts.filter(p => p.mark).map(p => p.text).join('')
  assert.equal(delMarks, '清晨热红茶', '只高亮旧行修改片段（清晨 / 热红茶）：' + JSON.stringify(diff.rows[2].parts))
  assert.equal(addMarks, '深夜冰咖啡', '只高亮新行修改片段（深夜 / 冰咖啡）：' + JSON.stringify(diff.rows[3].parts))
  assert.equal(diff.rows[4].kind, 'same')
})

test('切片 A2：多行连续块含删除、多处修改与前插无关行时，保序匹配最佳行对且相似度不足的无关行独立纯增/纯删', () => {
  const fromText = [
    'const alpha = "old_value_1";',
    'console.log("deprecated debug line to remove completely");',
    'const beta = "old_value_2";',
  ].join('\n')
  const toText = [
    '// inserted unrelated header banner note',
    'const alpha = "new_value_1";',
    'const beta = "new_value_2";',
    '// appended unrelated footer note',
  ].join('\n')

  const diff = textDiffOf(fromText, toText)
  const summary = diff.rows.map(r => r.kind + ':' + r.text.slice(0, 15))
  assert.deepEqual(
    diff.rows.map(r => r.kind),
    ['add', 'del', 'add', 'del', 'del', 'add', 'add'],
    '应依次为 纯add(头注释), 配对del+add(alpha), 纯del(deprecated), 配对del+add(beta), 纯add(尾注释)：' + JSON.stringify(summary),
  )
  assert.match(diff.rows[1].text, /alpha/)
  assert.match(diff.rows[2].text, /alpha/)
  assert.equal(diff.rows[2].parts.filter(p => !p.mark).map(p => p.text).join(''), 'const alpha = "_value_1";')
  assert.match(diff.rows[3].text, /deprecated/)
  assert.ok(diff.rows[3].parts.every(p => p.mark === true), '被删除的无关行应独立纯删')
  assert.match(diff.rows[4].text, /beta/)
  assert.match(diff.rows[5].text, /beta/)
})

test('切片 A3：超大连续变化块在计算预算保护下快速返回且不退化卡顿', () => {
  const leftLines = Array.from({ length: 120 }, (_, i) => `旧条目标题_${i}_固定前缀说明_${'甲'.repeat(30)}`)
  const rightLines = Array.from({ length: 120 }, (_, i) => `全新完全不同的条目内容_${i}_差异文本_${'乙'.repeat(30)}`)
  const t0 = Date.now()
  const diff = textDiffOf(leftLines.join('\n'), rightLines.join('\n'), { expand: true })
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 1000, '超大无锚点连续块必须在预算内快速返回：耗时 ' + elapsed + 'ms')
  assert.ok(diff.rows.length >= 240, '大块退化降级后仍完整保留所有增删行，不丢内容')
})

async function setupRichCardHost(body) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'card-diff-14-'))
  const prevStorage = globalThis.localStorage
  const CARD_A = '/cards/alpha.json'
  const CARD_B = '/cards/beta.json'
  globalThis.localStorage = { getItem: k => (k === 'dsh-tavern-card-diff:last-card' ? CARD_A : null), setItem() {}, removeItem() {} }
  const host = createFakeHost({ dir })
  const makeMulti = (tag, bodyText) => `${tag} 第一行说明\n${bodyText}\n${tag} 第三行结尾`
  host.addCard(CARD_A, wrap({
    name: '测试卡A',
    description: makeMulti('核心', '旧核心描述内容'),
    first_mes: '主开场白旧版',
    alternate_greetings: [makeMulti('开场', '旧备选开场正文')],
    character_book: {
      entries: [
        { uid: 1, comment: '世界书条1', keys: ['关键词A'], content: makeMulti('世界书', '旧世界书正文') },
      ],
    },
    extensions: {
      regex_scripts: [
        { id: 'rx-1', scriptName: '正则条1', findRegex: '/old/g', replaceString: makeMulti('正则', '旧正则替换') },
      ],
      TavernHelper_scripts: [
        { type: 'script', value: { id: 'sc-1', name: '脚本条1', content: makeMulti('脚本', 'return "old";') } },
      ],
      custom_panel: { note: makeMulti('扩展', '旧扩展说明') },
    },
  }))
  host.addCard(CARD_B, wrap({
    name: '测试卡B',
    description: makeMulti('核心', '新核心描述内容'),
    first_mes: '主开场白新版',
    alternate_greetings: [makeMulti('开场', '新备选开场正文')],
    character_book: {
      entries: [
        { uid: 1, comment: '世界书条1', keys: ['关键词A'], content: makeMulti('世界书', '新世界书正文') },
      ],
    },
    extensions: {
      regex_scripts: [
        { id: 'rx-1', scriptName: '正则条1', findRegex: '/old/g', replaceString: makeMulti('正则', '新正则替换') },
      ],
      TavernHelper_scripts: [
        { type: 'script', value: { id: 'sc-1', name: '脚本条1', content: makeMulti('脚本', 'return "new";') } },
      ],
      custom_panel: { note: makeMulti('扩展', '新扩展说明') },
    },
  }))
  const disposers = []
  const ctx = {
    tavern: host.tavern,
    get: name => (name === 'tavern' ? host.tavern : undefined),
    logger: { info() {}, warn() {}, error() {} },
    effect(fn) { const r = fn(); disposers.push(typeof r === 'function' ? r : () => {}); return () => {} },
  }
  await pluginApply(ctx, { dataDir: host.dir, notifyWindowMs: 25, checkpointEvery: 20 })
  try {
    await host.mutate(CARD_A, json => {
      json.data.description = makeMulti('核心', '新版核心描述内容')
      json.data.alternate_greetings = [makeMulti('开场', '新版备选开场正文')]
      json.data.character_book.entries[0].content = makeMulti('世界书', '新版世界书正文')
      json.data.extensions.regex_scripts[0].replaceString = makeMulti('正则', '新版正则替换')
      json.data.extensions.TavernHelper_scripts[0].value.content = makeMulti('脚本', 'return "updated";')
      json.data.extensions.custom_panel = { note: makeMulti('扩展', '新版扩展说明') }
    })
    await wait(80)
    const loaded = []
    globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
    let clientFactory
    try {
      await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?t14=' + Math.random().toString(36).slice(2))
      clientFactory = loaded[0].factory
    } finally {
      delete globalThis.window
    }
    await body({ host, CARD_A, CARD_B, clientFactory })
  } finally {
    for (const d of disposers.splice(0)) d()
    if (prevStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = prevStorage
    await rm(dir, { recursive: true, force: true })
  }
}

test('切片 B：侧栏、同卡全屏对比与两卡对比全部分类统一复用默认行内/可切并排组件，顶栏全局切换，行首+/-红绿着色，无重复读取按钮', async () => {
  await setupRichCardHost(async ({ host, CARD_A, CARD_B, clientFactory }) => {
    const fake = createReact()
    try {
      const client = clientFactory(() => fake.React).__test
      const overlays = []
      const ui = {
        apiVersion: 8,
        callHost: (name, args) => host.call(name, args),
        openOverlay: opts => { overlays.push(opts); return { close() {} } },
      }
      const renderPanel = async () => {
        let t = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g14' }), 'p14')
        await wait(20)
        t = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g14' }), 'p14')
        return t
      }

      // 1) 侧栏时间线：展开各分组并查看多行差异（核心、开场白、世界书、正则、脚本、扩展数据）
      let panelTree = await renderPanel()
      for (const grp of [/开场白/, /内置世界书/, /正则/, /脚本/, /扩展数据/]) {
        const grpBtn = buttonsOf(panelTree).find(b => grp.test(labelOf(b)) && b.props['aria-expanded'] === false)
        if (grpBtn) {
          await grpBtn.props.onClick({ preventDefault() {} })
          panelTree = await renderPanel()
        }
      }
      // 点开侧栏非世界书的「查看行级差异」按钮以及所有条目卡片 <details>
      for (const sum of flatten(panelTree).filter(n => n?.type === 'summary' && typeof n.props?.onClick === 'function')) {
        await sum.props.onClick({ preventDefault() {} })
      }
      panelTree = await renderPanel()
      for (const btn of buttonsOf(panelTree).filter(b => labelOf(b).trim() === '查看行级差异')) {
        await btn.props.onClick({ preventDefault() {} })
      }
      panelTree = await renderPanel()

      const sideDiffs = flatten(panelTree).filter(n => n?.props?.['data-diff-mode'] === 'inline')
      assert.ok(sideDiffs.length >= 6, '侧栏全部分类（核心/开场白/世界书/正则/脚本/扩展）加载后应统一渲染 DiffMode 行内模式，实际=' + sideDiffs.length)
      assert.ok(!buttonsOf(panelTree).some(b => /重新读取可读差异/.test(labelOf(b))), '侧栏加载完成后不得出现「重新读取可读差异」重复按钮')

      // 检查行首 − / + 红绿着色且整行不涂底色
      const delPrefix = flatten(sideDiffs[0]).find(n => n?.type === 'span' && n.props?.['aria-label'] === '删除')
      const addPrefix = flatten(sideDiffs[0]).find(n => n?.type === 'span' && n.props?.['aria-label'] === '新增')
      assert.ok(delPrefix?.props?.style?.color && /error|#d4573a|red/i.test(String(delPrefix.props.style.color)), '删除行行首 − 必须着红色')
      assert.ok(addPrefix?.props?.style?.color && /2f8f5b|green/i.test(String(addPrefix.props.style.color)), '新增行行首 + 必须着绿色')
      const delRowDiv = flatten(sideDiffs[0]).find(n => n?.type === 'div' && flatten(n).some(c => c === delPrefix))
      assert.equal(delRowDiv?.props?.style?.background, undefined, '行内模式不为整行涂底色')

      // 2) 同卡版本全屏对比（CompareOverlay）
      const focusBtn = buttonsOf(panelTree).find(b => labelOf(b).trim() === '放大查看')
      assert.ok(focusBtn, '存在单条放大查看按钮')
      await focusBtn.props.onClick({ preventDefault() {} })
      const renderOverlay = async () => {
        let t = await fake.render(overlays.at(-1).render({ close() {} }), 'ov14')
        await wait(25)
        t = await fake.render(overlays.at(-1).render({ close() {} }), 'ov14')
        return t
      }
      let ovTree = await renderOverlay()
      for (const grpBtn of buttonsOf(ovTree).filter(b => b.props['aria-expanded'] === false)) {
        await grpBtn.props.onClick({ preventDefault() {} })
      }
      ovTree = await renderOverlay()
      for (const det of flatten(ovTree).filter(n => n?.type === 'details' && !n.props?.open)) {
        const sum = flatten(det).find(n => n?.type === 'summary' && typeof n.props?.onClick === 'function')
        if (sum) await sum.props.onClick({ preventDefault() {} })
      }
      ovTree = await renderOverlay()

      const ovInlineDiffs = flatten(ovTree).filter(n => n?.props?.['data-diff-mode'] === 'inline')
      assert.ok(ovInlineDiffs.length >= 6, '同卡全屏对比全部分类（含核心/正则/脚本/扩展）必须全部统一用 DiffMode，实际=' + ovInlineDiffs.length)
      assert.ok(!buttonsOf(ovTree).some(b => /并排读取差异|重新读取可读差异/.test(labelOf(b))), '同卡全屏对比移除「并排读取差异」与重复读取按钮')

      // 同卡全屏顶栏全局行内/并排切换
      const ovGlobalBar = flatten(ovTree).find(n => n?.props?.['data-global-diff-mode'])
      assert.ok(ovGlobalBar, '同卡全屏顶栏必须提供全局行内/并排切换')
      const ovGlobalSplit = buttonsOf(ovGlobalBar).find(b => labelOf(b).trim() === '并排')
      assert.ok(ovGlobalSplit)
      await ovGlobalSplit.props.onClick({ preventDefault() {} })
      ovTree = await renderOverlay()
      assert.equal(flatten(ovTree).filter(n => n?.props?.['data-diff-mode'] === 'inline').length, 0, '全局切并排后，所有框互斥切换为并排')
      assert.ok(flatten(ovTree).filter(n => n?.props?.['data-diff-mode'] === 'split').length >= 6, '全局切并排后，全部分类同时呈并排模式')

      // 3) 两卡工作版对比（通过「两卡对比」按钮进入公开接缝）顶栏全局切换
      const wcOpenBtn = buttonsOf(panelTree).find(b => labelOf(b).trim() === '两卡对比')
      assert.ok(wcOpenBtn, '侧栏应有两卡对比入口')
      await wcOpenBtn.props.onClick()
      const wcNode = overlays.at(-1).render({ close() {} })
      const renderWc = async () => {
        let t = await fake.render(wcNode, 'wc14')
        await wait(25)
        t = await fake.render(wcNode, 'wc14')
        return t
      }
      let wcTree = await renderWc()
      const selects = flatten(wcTree).filter(n => n?.type === 'select')
      selects[0].props.onChange({ target: { value: CARD_A } })
      wcTree = await renderWc()
      flatten(wcTree).filter(n => n?.type === 'select')[1].props.onChange({ target: { value: CARD_B } })
      wcTree = await renderWc()
      await buttonsOf(wcTree).find(b => labelOf(b).trim() === '比较工作版').props.onClick()
      wcTree = await renderWc()
      await buttonsOf(wcTree).find(b => labelOf(b).trim() === '全部展开').props.onClick()
      wcTree = await renderWc()
      for (const det of flatten(wcTree).filter(n => n?.type === 'details' && !n.props?.open)) {
        const sum = flatten(det).find(n => n?.type === 'summary' && typeof n.props?.onClick === 'function')
        if (sum) await sum.props.onClick({ preventDefault() {} })
      }
      wcTree = await renderWc()
      const wcGlobalBar = flatten(wcTree).find(n => n?.props?.['data-global-diff-mode'])
      assert.ok(wcGlobalBar, '两卡对比顶栏必须提供全局行内/并排切换')
      const wcGlobalSplit = buttonsOf(wcGlobalBar).find(b => labelOf(b).trim() === '并排')
      await wcGlobalSplit.props.onClick({ preventDefault() {} })
      wcTree = await renderWc()
      assert.equal(flatten(wcTree).filter(n => n?.props?.['data-diff-mode'] === 'inline').length, 0)
      assert.ok(flatten(wcTree).filter(n => n?.props?.['data-diff-mode'] === 'split').length >= 6, '两卡对比全部分类同步切换为并排模式')
    } finally {
      fake.unmount()
    }
  })
})

test('切片 C：长文本差异框默认有限高度可滚动（侧栏 280px / 全屏 380px，短文不留空），右上角纯 SVG 图标按钮切换展开与收起限高', async () => {
  await setupRichCardHost(async ({ host, CARD_A, CARD_B, clientFactory }) => {
    const fake = createReact()
    try {
      const client = clientFactory(() => fake.React).__test
      const overlays = []
      const ui = {
        apiVersion: 8,
        callHost: (name, args) => host.call(name, args),
        openOverlay: opts => { overlays.push(opts); return { close() {} } },
      }
      const renderPanel = async () => {
        let t = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g14c' }), 'p14c')
        await wait(20)
        t = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g14c' }), 'p14c')
        return t
      }

      // 1) 侧栏时间线限高 280px + 右上角纯 SVG 图标按钮切换
      let panelTree = await renderPanel()
      // 工单 #15 起侧栏长文本核心卡片默认收起，先点击核心描述卡片标题展开；展开后直接自动加载 DiffMode（无需再点击「查看行级差异」前置按钮）
      const coreDescSummary = flatten(panelTree).find(n => n?.type === 'summary' && /角色描述/.test(textOfTree(n)))
      assert.ok(coreDescSummary)
      await coreDescSummary.props.onClick({ preventDefault() {} })
      panelTree = await renderPanel()

      const sideScroll = flatten(panelTree).find(n => n?.props?.['data-diff-scroll'] === 'limited')
      assert.ok(sideScroll, '侧栏差异框应具备限高滚动容器 data-diff-scroll')
      assert.equal(sideScroll.props.style.maxHeight, '280px', '侧栏差异框默认限高 280px')
      assert.equal(sideScroll.props.style.overflowY, 'auto', '侧栏差异框支持纵向滚动')
      assert.equal(sideScroll.props.style.height, undefined, '不设固定 height，短文本自然贴合不留空')

      const sideHeightBtn = buttonsOf(panelTree).find(b => b.props?.['data-diff-height-toggle'])
      assert.ok(sideHeightBtn, '展示框右上角应提供高度切换按钮')
      assert.equal(sideHeightBtn.props.type, 'button')
      assert.ok(String(sideHeightBtn.props.className || '').includes('dsh-tavern-btn'))
      assert.equal(labelOf(sideHeightBtn).trim(), '', '纯图标按钮不得包含按钮文字')
      assert.ok(flatten(sideHeightBtn).some(n => n?.type === 'svg'), '按钮内部必须是 SVG 图标')
      assert.match(String(sideHeightBtn.props['aria-label'] || ''), /展开完整高度/)
      assert.match(String(sideHeightBtn.props.title || ''), /展开完整高度/)

      await sideHeightBtn.props.onClick()
      panelTree = await renderPanel()
      const sideExpandedScroll = flatten(panelTree).find(n => n?.props?.['data-diff-scroll'] === 'full')
      assert.ok(sideExpandedScroll, '点击图标后应切换为完整高度展开')
      assert.ok(!sideExpandedScroll.props.style.maxHeight || sideExpandedScroll.props.style.maxHeight === 'none')
      const sideCollapseBtn = buttonsOf(panelTree).find(b => b.props?.['data-diff-height-toggle'] === 'expanded')
      assert.match(String(sideCollapseBtn.props['aria-label'] || ''), /收起限高/)
      assert.match(String(sideCollapseBtn.props.title || ''), /收起限高/)

      await sideCollapseBtn.props.onClick()
      panelTree = await renderPanel()
      assert.equal(flatten(panelTree).find(n => n?.props?.['data-diff-scroll'] === 'limited')?.props?.style?.maxHeight, '280px', '再次点击应恢复 280px 限高')

      // 2) 同卡全屏对比限高 380px
      await buttonsOf(panelTree).find(b => labelOf(b).trim() === '放大查看').props.onClick({ preventDefault() {} })
      let ovTree = await fake.render(overlays.at(-1).render({ close() {} }), 'ov14c')
      await wait(25)
      ovTree = await fake.render(overlays.at(-1).render({ close() {} }), 'ov14c')
      const ovScroll = flatten(ovTree).find(n => n?.props?.['data-diff-scroll'] === 'limited')
      assert.ok(ovScroll, '同卡全屏层差异框应具备限高滚动容器')
      assert.equal(ovScroll.props.style.maxHeight, '380px', '全屏层差异框默认限高 380px')
      assert.equal(ovScroll.props.style.overflowY, 'auto')

      // 3) 两卡工作版对比限高 380px 与图标切换
      await buttonsOf(panelTree).find(b => labelOf(b).trim() === '两卡对比').props.onClick()
      const wcNode = overlays.at(-1).render({ close() {} })
      const renderWc = async () => {
        let t = await fake.render(wcNode, 'wc14c')
        await wait(25)
        t = await fake.render(wcNode, 'wc14c')
        return t
      }
      let wcTree = await renderWc()
      flatten(wcTree).filter(n => n?.type === 'select')[0].props.onChange({ target: { value: CARD_A } })
      wcTree = await renderWc()
      flatten(wcTree).filter(n => n?.type === 'select')[1].props.onChange({ target: { value: CARD_B } })
      wcTree = await renderWc()
      await buttonsOf(wcTree).find(b => labelOf(b).trim() === '比较工作版').props.onClick()
      wcTree = await renderWc()
      await buttonsOf(wcTree).find(b => labelOf(b).trim() === '全部展开').props.onClick()
      wcTree = await renderWc()

      const wcScroll = flatten(wcTree).find(n => n?.props?.['data-diff-scroll'] === 'limited')
      assert.ok(wcScroll, '两卡对比差异框应具备限高滚动容器')
      assert.equal(wcScroll.props.style.maxHeight, '380px', '两卡对比全屏层差异框默认限高 380px')
      const wcHeightBtn = buttonsOf(wcTree).find(b => b.props?.['data-diff-height-toggle'])
      assert.equal(labelOf(wcHeightBtn).trim(), '')
      assert.ok(flatten(wcHeightBtn).some(n => n?.type === 'svg'))
      await wcHeightBtn.props.onClick()
      wcTree = await renderWc()
      assert.ok(flatten(wcTree).some(n => n?.props?.['data-diff-scroll'] === 'full'))
    } finally {
      fake.unmount()
    }
  })
})

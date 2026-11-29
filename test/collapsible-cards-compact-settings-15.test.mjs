// 工单 #15：全分类统一可折叠卡片、条目标题修改项摘要与同范围紧凑设置区
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createFakeHost } from './fake-tavern.mjs'
import { createReact, textOfTree, buttonsOf, labelOf, flatten } from './fake-react.mjs'
import { apply as pluginApply } from '../lib/index.mjs'
import { fieldLabelOf } from '../lib/entry-cards.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const wrap = data => ({ spec: 'chara_card_v2', spec_version: '2.0', data })
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

async function loadClient(tag) {
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try {
    await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?t15=' + tag + '_' + Math.random().toString(36).slice(2))
    return loaded[0].factory
  } finally {
    delete globalThis.window
  }
}

async function setupRichHost(body) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'card-diff-15-'))
  const prevStorage = globalThis.localStorage
  const CARD_A = '/cards/alpha.json'
  const CARD_B = '/cards/beta.json'
  globalThis.localStorage = { getItem: k => (k === 'dsh-tavern-card-diff:last-card' ? CARD_A : null), setItem() {}, removeItem() {} }
  const host = createFakeHost({ dir })
  const makeMulti = (tag, bodyText) => `${tag} 第一行说明\n${bodyText}\n${tag} 第三行结尾`

  host.addCard(CARD_A, wrap({
    name: '星辰旅者',
    description: makeMulti('核心', '旧核心描述文本'),
    system_prompt: '旧系统指令',
    tags: ['奇幻', '冒险'],
    alternate_greetings: [
      '第一备选开场白\n旧第一幕正文内容',
    ],
    character_book: {
      name: '旧世界书名',
      entries: [
        {
          uid: 11,
          comment: '星穹图书馆',
          keys: ['星穹', '藏书'],
          content: makeMulti('世界书', '旧馆藏说明'),
          insertion_order: 10,
          depth: 2,
          enabled: true,
          useProbability: false,
          probability: 80,
          selectiveLogic: 0,
          scanDepth: 4,
          caseSensitive: false,
          matchWholeWords: false,
          group: 'lore',
          extensions: {
            use_probability: false,
            prevent_recursion: false,
            exclude_recursion: false,
            delay_until_recursion: 0,
            sticky: 2,
            cooldown: 1,
            delay: 0,
            role: 0,
            display_index: 1,
            automation_id: 'auto-1',
            vectorized: false,
            ignore_budget: false,
          },
        },
      ],
    },
    extensions: {
      regex_scripts: [
        {
          id: 'rx-1',
          scriptName: '状态清洗',
          findRegex: '<stat>(.*?)</stat>',
          replaceString: makeMulti('正则', '旧正则替换'),
          disabled: false,
          substituteRegex: 0,
          trimStrings: ['foo'],
        },
      ],
      tavern_helper: {
        scripts: [
          { id: 'sc-1', name: '初始化脚本', content: makeMulti('脚本', 'return 1;'), enabled: true },
        ],
      },
      extra_settings: {
        groupWeight: 100,
        useGroupScoring: false,
        characterFilter: 'all',
      },
    },
  }))

  host.addCard(CARD_B, wrap({
    name: '星辰旅者B',
    description: makeMulti('核心', '新核心描述文本'),
    system_prompt: '新系统指令',
    tags: ['奇幻', '悬疑'],
    alternate_greetings: [
      '第一备选开场白\n新第一幕正文内容',
    ],
    character_book: {
      name: '新世界书名',
      entries: [
        {
          uid: 11,
          comment: '星穹图书馆',
          keys: ['星穹', '秘卷'],
          content: makeMulti('世界书', '新馆藏说明'),
          insertion_order: 20,
          depth: 4,
          enabled: false,
          useProbability: false,
          probability: 60,
          selectiveLogic: 1,
          scanDepth: 8,
          caseSensitive: false,
          matchWholeWords: false,
          group: 'lore-main',
          extensions: {
            use_probability: false,
            prevent_recursion: false,
            exclude_recursion: false,
            delay_until_recursion: 2,
            sticky: 5,
            cooldown: 3,
            delay: 1,
            role: 1,
            display_index: 3,
            automation_id: 'auto-2',
            vectorized: false,
            ignore_budget: true,
          },
        },
      ],
    },
    extensions: {
      regex_scripts: [
        {
          id: 'rx-1',
          scriptName: '状态清洗',
          findRegex: '<stat>(.*?)</stat>',
          replaceString: makeMulti('正则', '新正则替换'),
          disabled: true,
          substituteRegex: 1,
          trimStrings: ['bar'],
        },
      ],
      tavern_helper: {
        scripts: [
          { id: 'sc-1', name: '初始化脚本', content: makeMulti('脚本', 'return 2;'), enabled: false },
        ],
      },
      extra_settings: {
        groupWeight: 200,
        useGroupScoring: true,
        characterFilter: 'only-a',
      },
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
      json.data.name = '星辰旅者·改'
      json.data.description = makeMulti('核心', '新版核心描述')
      json.data.tags = ['奇幻', '深渊', '星界']
      json.data.alternate_greetings = ['第一备选开场白\n新版第一幕正文内容']
      const wb = json.data.character_book.entries[0]
      wb.insertion_order = 30
      wb.depth = 6
      wb.useProbability = true
      wb.probability = 95
      wb.selectiveLogic = 2
      wb.scanDepth = 6
      wb.caseSensitive = true
      wb.matchWholeWords = true
      wb.group = 'archive'
      wb.extensions.use_probability = true
      wb.extensions.prevent_recursion = true
      wb.extensions.exclude_recursion = true
      wb.extensions.sticky = 4
      wb.extensions.vectorized = true
      wb.content = makeMulti('世界书', '新版馆藏说明')
      const rx = json.data.extensions.regex_scripts[0]
      rx.disabled = true
      rx.substituteRegex = 2
      rx.trimStrings = ['baz']
      rx.replaceString = makeMulti('正则', '新版正则替换')
      const sc = json.data.extensions.tavern_helper.scripts[0]
      sc.enabled = false
      sc.content = makeMulti('脚本', 'return 3;')
      json.data.extensions.added_cfg = {
        groupOverride: true,
        groupWeight: 50,
        useGroupScoring: true,
        addMemo: true,
        ignoreBudget: true,
      }
    })
    await wait(80)
    const clientFactory = await loadClient('s15')
    await body({ host, CARD_A, CARD_B, clientFactory })
  } finally {
    for (const d of disposers.splice(0)) d()
    if (prevStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = prevStorage
    await rm(dir, { recursive: true, force: true })
  }
}

test('切片 A：中文标签体系全覆盖、条目标题修改项中文摘要、弱化原始路径及修复字符串数组重复打印', async () => {
  // 1) fieldLabelOf 扩展设置与核心字段中文名校验
  const expectedLabels = [
    ['useProbability', '启用概率'],
    ['use_probability', '启用概率'],
    ['probability', '触发概率'],
    ['selectiveLogic', '次级逻辑'],
    ['selective_logic', '次级逻辑'],
    ['scanDepth', '扫描深度'],
    ['scan_depth', '扫描深度'],
    ['caseSensitive', '区分大小写'],
    ['case_sensitive', '区分大小写'],
    ['matchWholeWords', '全词匹配'],
    ['match_whole_words', '全词匹配'],
    ['group', '收纳组'],
    ['groupOverride', '组覆盖'],
    ['groupWeight', '组权重'],
    ['useGroupScoring', '组评分'],
    ['preventRecursion', '防递归'],
    ['prevent_recursion', '防递归'],
    ['excludeRecursion', '排除递归'],
    ['delayUntilRecursion', '延迟递归'],
    ['sticky', '粘性'],
    ['cooldown', '冷却'],
    ['delay', '延迟'],
    ['role', '角色'],
    ['displayIndex', '显示序号'],
    ['automationId', '自动化 ID'],
    ['vectorized', '向量化'],
    ['ignoreBudget', '忽略预算'],
    ['addMemo', '备注'],
    ['characterFilter', '角色过滤'],
    ['substituteRegex', '正则替换'],
    ['trimStrings', '裁剪串'],
  ]
  for (const [key, expected] of expectedLabels) {
    assert.equal(fieldLabelOf('/' + key), expected, `fieldLabelOf(/${key}) 应返回中文名 ${expected}`)
    assert.equal(fieldLabelOf('/extensions/' + key), expected, `fieldLabelOf(/extensions/${key}) 应返回中文名 ${expected}`)
  }
  assert.equal(fieldLabelOf('/description', 'core'), '角色描述')
  assert.equal(fieldLabelOf('/system_prompt', 'core'), '系统提示词')
  assert.equal(fieldLabelOf('/tags', 'core'), '标签')

  await setupRichHost(async ({ host, CARD_A, CARD_B, clientFactory }) => {
    // 2) 服务端投影：timeline / compare / compare-cards 中文标签与修改摘要
    const tl = await host.call('card-diff:timeline', { card: CARD_A })
    const entry = tl.entries.at(-1)
    const wbCard = entry.entryCards.find(c => c.group === 'worldbook' && c.aggregated)
    assert.ok(wbCard, '存在世界书条目变更卡片')
    assert.match(String(wbCard.changedSummary || ''), /改了 .*插入顺序.*深度.*启用概率/, '条目卡片应带修改子字段中文摘要：' + wbCard.changedSummary)
    const addedCfg = entry.entryCards.find(c => c.path === '/extensions/added_cfg')
    assert.ok(addedCfg?.fields?.some(f => f.label === '组覆盖'), 'object 展开字段应有中文标签')
    assert.ok(addedCfg?.fields?.some(f => f.label === '组权重'), 'object 展开字段应有中文标签')

    const wc = await host.call('card-diff:compare-cards', { left: CARD_A, right: CARD_B })
    const wbMetaName = wc.changes.find(c => c.path === '/character_book/name')
    assert.equal(wbMetaName?.label, '名称', 'wbMetaRows 须带中文标签')
    const wcWb = wc.changes.find(c => c.group === 'worldbook' && c.aggregated)
    assert.ok(wcWb?.fields?.some(f => f.label === '启用概率'), '两卡对比聚合子字段须显示中文标签')
    assert.ok(wcWb?.fields?.some(f => f.label === '防递归'), '两卡对比嵌套扩展设置须显示中文标签')
    assert.match(String(wcWb?.changedSummary || ''), /改了 /, '两卡对比条目卡片须带修改摘要')

    // 3) 客户端渲染：主标题含修改项中文摘要、核心字段显示中文标签、普通字符串数组不重复打印同一文本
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
        let t = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g15a' }), 'p15a')
        await wait(20)
        t = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g15a' }), 'p15a')
        return t
      }
      let panelTree = await renderPanel()
      for (const grp of [/内置世界书/, /正则/, /脚本/, /扩展数据/]) {
        const btn = buttonsOf(panelTree).find(b => grp.test(labelOf(b)) && b.props['aria-expanded'] === false)
        if (btn) {
          await btn.props.onClick({ preventDefault() {} })
          panelTree = await renderPanel()
        }
      }
      const panelText = textOfTree(panelTree)
      assert.match(panelText, /星穹图书馆/, '显示世界书条目名')
      assert.match(panelText, /改了 .*插入顺序/, '侧栏条目卡片主标题显示修改项中文摘要')
      assert.match(panelText, /角色描述/, '侧栏核心字段显示中文标签')
      assert.match(panelText, /标签/, '侧栏普通数组显示中文标签')

      // 4) 验证 Change / CompareRow 对普通字符串数组（kind === 'value'）不再把同一文本打印两遍
      const dupChangeNode = client.Change({
        change: {
          seq: 1,
          path: '/tags',
          kind: 'changed',
          group: 'core',
          structural: true,
          from: { present: true, value: ['旧标签'] },
          to: { present: true, value: ['新唯一标签'] },
          items: [
            { op: 'added', kind: 'value', identity: { kind: 'value', value: '新唯一标签' }, indexTo: 0, preview: '新唯一标签' },
          ],
        },
        card: CARD_A,
        call: async () => ({ rows: [] }),
      })
      const dupTree = await fake.render(dupChangeNode, 'dup15')
      const dupItemSpan = flatten(dupTree).find(n => n?.type === 'span' && /\+ 内容/.test(textOfTree(n)))
      assert.ok(dupItemSpan, '存在字符串数组条目行')
      assert.equal((textOfTree(dupItemSpan).match(/新唯一标签/g) || []).length, 1, '普通字符串数组条目行不得重复打印两遍同一文本：' + textOfTree(dupItemSpan))

      const cmpStructNode = client.CompareRow({
        card: CARD_A,
        versions: { from: 0, to: 1 },
        change: {
          path: '/tags',
          kind: 'changed',
          group: 'core',
          structural: true,
          from: { present: true, value: [] },
          to: { present: true, value: ['只印一次项'] },
          items: [{ op: 'added', kind: 'value', identity: { kind: 'value', value: '只印一次项' }, indexTo: 0, preview: '只印一次项' }],
        },
        call: async () => ({ rows: [] }),
        focused: true,
        cardOpen: true,
        onCardOpenChange: () => {},
      })
      const cmpStructTree = await fake.render(cmpStructNode, 'cmpdup15')
      const cmpItemSpan = flatten(cmpStructTree).find(n => n?.type === 'span' && /\+ 内容/.test(textOfTree(n)))
      assert.ok(cmpItemSpan, '同卡对比存在字符串数组条目行')
      assert.equal((textOfTree(cmpItemSpan).match(/只印一次项/g) || []).length, 1, '同卡对比结构字符串项同样只打印一次：' + textOfTree(cmpItemSpan))
    } finally {
      fake.unmount()
    }
  })
})

test('切片 B：全分类统一可折叠卡片（侧栏收起长文本与集合卡片，单条放大全展开，手选两版全收起，全部展开/折叠不改分类头）', async () => {
  await setupRichHost(async ({ host, CARD_A, CARD_B, clientFactory }) => {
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
        let t = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g15b' }), 'p15b')
        await wait(20)
        t = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g15b' }), 'p15b')
        return t
      }

      // 1) 侧栏时间线：全部分类卡片均为可折叠 <details data-entry-card>
      let panelTree = await renderPanel()
      for (const grp of [/开场白/, /内置世界书/, /正则/, /脚本/, /扩展数据/]) {
        const btn = buttonsOf(panelTree).find(b => grp.test(labelOf(b)) && b.props['aria-expanded'] === false)
        if (btn) {
          await btn.props.onClick({ preventDefault() {} })
          panelTree = await renderPanel()
        }
      }

      const sideEntryCards = flatten(panelTree).filter(n => n?.type === 'details' && n.props?.['data-entry-card'])
      const sideCardIds = sideEntryCards.map(n => n.props['data-entry-card'])
      assert.ok(sideCardIds.includes('/description'), '侧栏长文本核心字段必须为可折叠卡片')
      assert.ok(sideCardIds.includes('/name'), '侧栏短核心字段也必须为可折叠卡片')
      assert.ok(sideCardIds.some(id => id.startsWith('/tags')), '侧栏普通数组必须为可折叠卡片')
      assert.ok(sideCardIds.some(id => id.startsWith('/extensions/added_cfg')), '侧栏扩展对象必须为可折叠卡片')
      assert.ok(sideCardIds.some(id => id.includes('character_book')), '侧栏世界书必须为可折叠卡片')

      const sideDescCard = sideEntryCards.find(n => n.props['data-entry-card'] === '/description')
      assert.equal(sideDescCard.props.open, false, '侧栏长文本核心卡片默认收起')
      const sideWbCard = sideEntryCards.find(n => n.props['data-entry-card'].includes('character_book'))
      assert.equal(sideWbCard.props.open, false, '侧栏集合条目卡片默认收起')

      // 点击长文本核心卡片标题展开，再点击收起
      const sideDescSum = flatten(sideDescCard).find(n => n?.type === 'summary')
      await sideDescSum.props.onClick({ preventDefault() {} })
      panelTree = await renderPanel()
      assert.equal(
        flatten(panelTree).find(n => n?.type === 'details' && n.props?.['data-entry-card'] === '/description')?.props?.open,
        true,
        '侧栏点击长文本核心卡片标题后应展开',
      )
      await flatten(panelTree).find(n => n?.type === 'details' && n.props?.['data-entry-card'] === '/description')
        .children.find(c => c?.type === 'summary').props.onClick({ preventDefault() {} })
      panelTree = await renderPanel()
      assert.equal(
        flatten(panelTree).find(n => n?.type === 'details' && n.props?.['data-entry-card'] === '/description')?.props?.open,
        false,
        '侧栏再次点击长文本核心卡片标题后应收起',
      )

      // 2) 同卡版本对比（focusEntry = true）：全部分类卡片默认展开且可点击折叠
      const focusBtn = buttonsOf(panelTree).find(b => labelOf(b).trim() === '放大查看')
      await focusBtn.props.onClick({ preventDefault() {} })
      const renderOverlay = async tag => {
        let t = await fake.render(overlays.at(-1).render({ close() {} }), tag)
        await wait(25)
        t = await fake.render(overlays.at(-1).render({ close() {} }), tag)
        return t
      }
      let focusTree = await renderOverlay('ov15b-focus')
      const focusCards = flatten(focusTree).filter(n => n?.type === 'details' && n.props?.['data-entry-card'])
      assert.ok(focusCards.some(n => n.props['data-entry-card'] === '/description'), '单条放大核心卡片使用 data-entry-card')
      assert.ok(focusCards.some(n => n.props['data-entry-card'].startsWith('/tags')), '单条放大普通数组卡片使用 data-entry-card')
      assert.ok(focusCards.some(n => n.props['data-entry-card'].startsWith('/extensions/added_cfg')), '单条放大扩展对象卡片使用 data-entry-card')
      assert.ok(focusCards.every(n => n.props.open === true), '单条放大查看所有分类卡片默认全部展开')

      // 点击核心卡片标题即可单独折叠
      const focusDescSum = flatten(focusCards.find(n => n.props['data-entry-card'] === '/description')).find(n => n?.type === 'summary')
      await focusDescSum.props.onClick({ preventDefault() {} })
      focusTree = await renderOverlay('ov15b-focus')
      assert.equal(
        flatten(focusTree).find(n => n?.type === 'details' && n.props?.['data-entry-card'] === '/description')?.props?.open,
        false,
        '单条放大核心卡片可点击标题折叠',
      )

      // 3) 同卡手选两版对比（focusEntry = false）：全部卡片默认收起 + 「全部展开/全部折叠」统一控制全部卡片且不改变分类头状态
      const manualBtn = buttonsOf(panelTree).find(b => /放大查看（全屏并排）/.test(labelOf(b)))
      await manualBtn.props.onClick({ preventDefault() {} })
      let manualTree = await renderOverlay('ov15b-manual')
      const manualCardsInit = flatten(manualTree).filter(n => n?.type === 'details' && n.props?.['data-entry-card'])
      assert.ok(manualCardsInit.some(n => n.props['data-entry-card'] === '/description'))
      assert.ok(manualCardsInit.every(n => n.props.open === false), '手选两版对比所有分类卡片默认全部收起')

      // 先折叠核心字段分类头，保持内置世界书展开、展开正则分类头
      const coreHead = buttonsOf(manualTree).find(b => /核心字段/.test(labelOf(b)) && b.props['aria-expanded'] !== undefined)
      await coreHead.props.onClick({ preventDefault() {} })
      const rxHead = buttonsOf(manualTree).find(b => /正则/.test(labelOf(b)) && b.props['aria-expanded'] === false)
      if (rxHead) await rxHead.props.onClick({ preventDefault() {} })
      manualTree = await renderOverlay('ov15b-manual')

      await buttonsOf(manualTree).find(b => labelOf(b).trim() === '全部展开').props.onClick()
      manualTree = await renderOverlay('ov15b-manual')
      assert.equal(buttonsOf(manualTree).find(b => /核心字段/.test(labelOf(b)) && b.props['aria-expanded'] !== undefined).props['aria-expanded'], false, '全部展开不改变已折叠的核心分类头')
      assert.equal(buttonsOf(manualTree).find(b => /内置世界书/.test(labelOf(b)) && b.props['aria-expanded'] !== undefined).props['aria-expanded'], true, '全部展开不改变已展开的世界书分类头')

      // 重新点开核心分类头，核心字段（含 /name, /description, /tags）也已随全部展开处于展开状态
      await buttonsOf(manualTree).find(b => /核心字段/.test(labelOf(b)) && b.props['aria-expanded'] !== undefined).props.onClick()
      manualTree = await renderOverlay('ov15b-manual')
      const allManualCards = flatten(manualTree).filter(n => n?.type === 'details' && n.props?.['data-entry-card'])
      assert.ok(allManualCards.every(n => n.props.open === true), '全部展开控制包含核心/数组/对象/集合在内的全部卡片')

      await buttonsOf(manualTree).find(b => labelOf(b).trim() === '全部折叠').props.onClick()
      manualTree = await renderOverlay('ov15b-manual')
      assert.equal(buttonsOf(manualTree).find(b => /核心字段/.test(labelOf(b)) && b.props['aria-expanded'] !== undefined).props['aria-expanded'], true, '全部折叠不改变分类头展开状态')
      assert.ok(flatten(manualTree).filter(n => n?.type === 'details' && n.props?.['data-entry-card']).every(n => n.props.open === false), '全部折叠统一收起全部卡片')
    } finally {
      fake.unmount()
    }
  })
})

test('切片 C：同范围紧凑单行设置区（<=120字无换行直接单行展示无DiffMode）+ 下半区统一DiffMode（无二级details）且恢复与只读边界完整', async () => {
  await setupRichHost(async ({ host, CARD_A, CARD_B, clientFactory }) => {
    const fake = createReact()
    const calls = []
    try {
      const client = clientFactory(() => fake.React).__test
      const overlays = []
      const ui = {
        apiVersion: 8,
        callHost: (name, args) => { calls.push([name, args]); return host.call(name, args) },
        openOverlay: opts => { overlays.push(opts); return { close() {} } },
      }
      const renderPanel = async () => {
        let t = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g15c' }), 'p15c')
        await wait(25)
        t = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g15c' }), 'p15c')
        return t
      }

      // 1) 侧栏时间线：展开世界书、正则、脚本与扩展对象卡片
      let panelTree = await renderPanel()
      for (const grp of [/内置世界书/, /正则/, /脚本/, /扩展数据/]) {
        const btn = buttonsOf(panelTree).find(b => grp.test(labelOf(b)) && b.props['aria-expanded'] === false)
        if (btn) {
          await btn.props.onClick({ preventDefault() {} })
          panelTree = await renderPanel()
        }
      }
      for (const sum of flatten(panelTree).filter(n => n?.type === 'summary' && /星穹图书馆|状态清洗|初始化脚本|added_cfg/.test(textOfTree(n)))) {
        await sum.props.onClick({ preventDefault() {} })
      }
      panelTree = await renderPanel()

      const wbCardNode = flatten(panelTree).find(n => n?.type === 'details' && String(n.props?.['data-entry-card'] || '').includes('character_book'))
      assert.ok(wbCardNode, '找到展开的世界书卡片')
      const wbCompact = flatten(wbCardNode).find(n => n?.props?.['data-compact-settings'] === 'true')
      const wbLong = flatten(wbCardNode).find(n => n?.props?.['data-long-diff-section'] === 'true')
      assert.ok(wbCompact, '世界书卡片上半区必须存在紧凑设置区 data-compact-settings')
      assert.ok(wbLong, '世界书卡片下半区必须存在长文本差异区 data-long-diff-section')
      assert.equal(flatten(wbCompact).filter(n => n?.props?.['data-diff-mode']).length, 0, '紧凑设置区内严禁渲染 DiffMode')
      assert.ok(!buttonsOf(wbCompact).some(b => /查看行级差异/.test(labelOf(b))), '紧凑设置区内不得出现多余的查看行级差异按钮')
      assert.match(textOfTree(wbCompact), /插入顺序/, '紧凑设置区含插入顺序')
      assert.match(textOfTree(wbCompact), /启用概率/, '紧凑设置区含启用概率')
      assert.match(textOfTree(wbCompact), /防递归/, '紧凑设置区含防递归')
      assert.equal(flatten(wbLong).filter(n => n?.props?.['data-diff-mode'] === 'inline').length, 1, '下半区仅正文渲染 1 个统一 DiffMode')
      assert.equal(flatten(wbCardNode).filter(n => n?.type === 'input' && n.props?.type === 'checkbox').length, 0, '世界书零复选框')
      assert.ok(!buttonsOf(wbCardNode).some(b => /恢复/.test(labelOf(b))), '世界书零恢复按钮')

      // 非世界书正则的紧凑设置行支持单条恢复（恢复 disabled 为 false）
      const rxCardNode = flatten(panelTree).find(n => n?.type === 'details' && String(n.props?.['data-entry-card'] || '').includes('regex_scripts'))
      assert.ok(rxCardNode)
      const rxCompact = flatten(rxCardNode).find(n => n?.props?.['data-compact-settings'] === 'true')
      assert.ok(rxCompact, '正则卡片同样聚合为紧凑设置区')
      assert.match(textOfTree(rxCompact), /正则替换/, '正则紧凑设置区含中文标签')
      const rxRestoreBtn = buttonsOf(rxCompact).find(b => labelOf(b) === '恢复旧值')
      assert.ok(rxRestoreBtn, '非世界书紧凑设置行保持单条恢复入口可用')
      await rxRestoreBtn.props.onClick()
      panelTree = await renderPanel()
      const confirmRxBtn = buttonsOf(panelTree).find(b => labelOf(b) === '确认恢复')
      assert.ok(confirmRxBtn, '点击恢复紧凑设置项后可预览并确认恢复')
      await confirmRxBtn.props.onClick()
      await wait(40)
      panelTree = await renderPanel()
      assert.equal(host.snapshot(CARD_A).data.extensions.regex_scripts[0].disabled, false, '非世界书紧凑设置项单条恢复成功写回')

      // 2) 同卡版本全屏对比（CompareOverlay）：#1 记录同时含紧凑设置与长正文，不请求多余 compare-text，长文本直接显示 DiffMode
      calls.length = 0
      const focusBtns = buttonsOf(panelTree).filter(b => labelOf(b).trim() === '放大查看')
      const focusBtn = focusBtns.at(-1)
      await focusBtn.props.onClick({ preventDefault() {} })
      const renderOverlay = async () => {
        let t = await fake.render(overlays.at(-1).render({ close() {} }), 'ov15c')
        await wait(25)
        t = await fake.render(overlays.at(-1).render({ close() {} }), 'ov15c')
        return t
      }
      const ovTree = await renderOverlay()
      const ovWb = flatten(ovTree).find(n => n?.type === 'details' && String(n.props?.['data-entry-card'] || '').includes('character_book'))
      const ovWbCompact = flatten(ovWb).find(n => n?.props?.['data-compact-settings'] === 'true')
      const ovWbLong = flatten(ovWb).find(n => n?.props?.['data-long-diff-section'] === 'true')
      assert.ok(ovWbCompact && ovWbLong, '同卡全屏对比世界书同时拥有上半区紧凑设置与下半区长文本差异框')
      assert.equal(flatten(ovWbCompact).filter(n => n?.props?.['data-diff-mode']).length, 0)
      assert.equal(flatten(ovWbLong).filter(n => n?.props?.['data-diff-mode'] === 'inline').length, 1)
      const wbTextCalls = calls.filter(([name, a]) => name === 'card-diff:compare-text' && String(a?.path || '').includes('character_book'))
      assert.equal(wbTextCalls.length, 1, '同卡全屏对比世界书仅对长正文发 1 次 compare-text，小设置零多余请求：' + JSON.stringify(wbTextCalls))

      // 3) 两卡工作版对比（WorkingCompare）：消除二级 <details>，紧凑设置区 + 下半区 DiffMode，并校验 120 字边界
      await host.mutate(CARD_A, json => {
        json.data.character_book.entries[0].extensions.exact_120 = '甲'.repeat(120)
        json.data.character_book.entries[0].extensions.over_120 = '乙'.repeat(121)
      })
      await host.mutate(CARD_B, json => {
        json.data.character_book.entries[0].extensions.exact_120 = '丙'.repeat(120)
        json.data.character_book.entries[0].extensions.over_120 = '丁'.repeat(121)
      })
      await wait(40)
      calls.length = 0

      await buttonsOf(panelTree).find(b => labelOf(b).trim() === '两卡对比').props.onClick()
      const wcNode = overlays.at(-1).render({ close() {} })
      const renderWc = async () => {
        let t = await fake.render(wcNode, 'wc15c')
        await wait(25)
        t = await fake.render(wcNode, 'wc15c')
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

      const wcWbRow = flatten(wcTree).find(n => n?.type === 'details' && n.props?.['data-working-row'] !== undefined && textOfTree(n).includes('星穹图书馆'))
      assert.ok(wcWbRow)
      assert.equal(flatten(wcWbRow).filter(n => n?.type === 'details' && n !== wcWbRow).length, 0, '两卡对比消除子字段二级 <details> 冗余点击')
      const wcCompact = flatten(wcWbRow).find(n => n?.props?.['data-compact-settings'] === 'true')
      const wcLong = flatten(wcWbRow).find(n => n?.props?.['data-long-diff-section'] === 'true')
      assert.ok(wcCompact && wcLong, '两卡对比具备上半区紧凑设置与下半区长文本差异框')
      assert.equal(flatten(wcCompact).filter(n => n?.props?.['data-diff-mode']).length, 0)
      assert.match(textOfTree(wcCompact), /甲{120}/, '单侧恰好 120 字且无换行应归入紧凑设置单行区')
      assert.doesNotMatch(textOfTree(wcCompact), /乙{121}/, '超过 120 字不得归入紧凑设置区')
      assert.match(textOfTree(wcLong), /乙{121}/, '超过 120 字归入下半区 DiffMode')
      assert.ok(flatten(wcLong).filter(n => n?.props?.['data-diff-mode'] === 'inline').length >= 2, '下半区直接渲染正文与 over_120 的 DiffMode')
      const wcTextCalls = calls.filter(([name, a]) => name === 'card-diff:compare-cards-text' && String(a?.fieldPath || '').includes('character_book'))
      assert.equal(wcTextCalls.length, 2, '两卡对比仅对超长/多行字段（content 与 over_120）发起 compare-cards-text')
    } finally {
      fake.unmount()
    }
  })
})

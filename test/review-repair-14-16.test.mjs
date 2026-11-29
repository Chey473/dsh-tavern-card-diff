// 票 14–16 双轴代码审查修复与全屏 Esc 退出回归测试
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
import { fieldLabelOf, readableFieldsOfEntry, CORE_FIELD_LABELS, FIELD_LABELS } from '../lib/entry-cards.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CARD_A = '/cards/alice.json'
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

async function startPlugin(host, config = {}) {
  const ctx = createCtx(host)
  await pluginApply(ctx, { dataDir: host.dir, notifyWindowMs: 25, checkpointEvery: 20, ...config })
  return ctx
}

async function loadClient(tag) {
  const loaded = []
  const prevWin = globalThis.window
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try {
    await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?rv1416=' + tag)
  } finally {
    if (prevWin === undefined) delete globalThis.window
    else globalThis.window = prevWin
  }
  return loaded[0]
}

test('切片 1（Spec-c1）：多行文本中的局部 1x1 无关单行替换执行相似度校验，单行对单行仍保留字符级高亮', () => {
  // 1) 多行文本中局部 1x1 完全无关的两行替换：必须拆分为独立纯删行 + 纯增行，不得强行字符错配
  const multiOld = ['固定开头行', '旧行完全不同的内容 alpha beta gamma', '固定结尾行'].join('\n')
  const multiNew = ['固定开头行', '全新无关替换句子 XYZ 9876543210', '固定结尾行'].join('\n')
  const multiDiff = textDiffOf(multiOld, multiNew)
  const delRow = multiDiff.rows.find(r => r.kind === 'del')
  const addRow = multiDiff.rows.find(r => r.kind === 'add')
  assert.ok(delRow && addRow, '多行局部 1x1 变更应输出删行与增行')
  assert.deepEqual(delRow.parts, [{ text: '旧行完全不同的内容 alpha beta gamma', mark: true }], '多行中无关 1x1 旧行应整行标为纯删除，不得切出公共单字符碎片')
  assert.deepEqual(addRow.parts, [{ text: '全新无关替换句子 XYZ 9876543210', mark: true }], '多行中无关 1x1 新行应整行标为纯新增，不得切出公共单字符碎片')

  // 2) 多行文本中局部 1x1 相似单行修改：仍保留字符级局部高亮
  const simOld = ['固定开头行', '设定：主角拥有蓝色眼睛与银色长发', '固定结尾行'].join('\n')
  const simNew = ['固定开头行', '设定：主角拥有红色眼睛与银色长发', '固定结尾行'].join('\n')
  const simDiff = textDiffOf(simOld, simNew)
  const simDel = simDiff.rows.find(r => r.kind === 'del')
  const simAdd = simDiff.rows.find(r => r.kind === 'add')
  assert.ok(simDel.parts.some(p => !p.mark && p.text.includes('主角拥有')), '多行中相似 1x1 改行应保留未改公共前缀高亮')
  assert.equal(simDel.parts.filter(p => p.mark).map(p => p.text).join(''), '蓝')
  assert.equal(simAdd.parts.filter(p => p.mark).map(p => p.text).join(''), '红')

  // 3) 整段文本本身是单行对单行（短值如 135 -> 120 及超长单行）：仍保留字符级局部高亮
  const shortDiff = textDiffOf('135', '120')
  assert.equal(shortDiff.rows[0].parts.filter(p => !p.mark).map(p => p.text).join(''), '1', '整段单行短值 135->120 应保留公共前缀 1 的字符级局部高亮')
  assert.equal(shortDiff.rows[0].parts.filter(p => p.mark).map(p => p.text).join(''), '35')
  assert.equal(shortDiff.rows[1].parts.filter(p => p.mark).map(p => p.text).join(''), '20')

  const longSingleOld = '前缀'.repeat(60) + '旧片段' + '后缀'.repeat(60)
  const longSingleNew = '前缀'.repeat(60) + '新片段' + '后缀'.repeat(60)
  const longDiff = textDiffOf(longSingleOld, longSingleNew)
  assert.ok(longDiff.rows[0].parts.some(p => !p.mark), '整段超长单行对单行应保留未改上下文的字符级高亮')
})

test('切片 2（Spec-a2）：服务端 fieldLabelOf 支持 camelCase↔snake_case 归一回退，与客户端核心/扩展中文标签完全一致', async () => {
  const pairs = [
    ['/data/postHistoryInstructions', 'core', '历史后指令'],
    ['/data/post_history_instructions', 'core', '历史后指令'],
    ['/data/firstMes', 'core', '首条开场白'],
    ['/data/first_mes', 'core', '首条开场白'],
    ['/data/mesExample', 'core', '示例对话'],
    ['/data/mes_example', 'core', '示例对话'],
    ['/data/creatorNotes', 'core', '作者备注'],
    ['/data/creator_notes', 'core', '作者备注'],
    ['/data/systemPrompt', 'core', '系统提示词'],
    ['/data/system_prompt', 'core', '系统提示词'],
    ['/data/characterVersion', 'core', '角色版本'],
    ['/data/character_version', 'core', '角色版本'],
    ['/data/alternateGreetings', 'core', '备选开场白'],
    ['/data/alternate_greetings', 'core', '备选开场白'],
    ['/extensions/insertionOrder', 'worldbook', '插入顺序'],
    ['/extensions/insertion_order', 'worldbook', '插入顺序'],
    ['/extensions/use_probability', 'worldbook', '启用概率'],
    ['/extensions/useProbability', 'worldbook', '启用概率'],
    ['/extensions/find_regex', 'regex', '查找表达式'],
    ['/extensions/findRegex', 'regex', '查找表达式'],
    ['/extensions/replace_string', 'regex', '替换内容'],
    ['/extensions/replaceString', 'regex', '替换内容'],
    ['/extensions/script_name', 'regex', '名称'],
    ['/extensions/scriptName', 'regex', '名称'],
  ]
  for (const [pointer, group, expected] of pairs) {
    assert.equal(fieldLabelOf(pointer, group), expected, `服务端 fieldLabelOf(${pointer}, ${group}) 应为 ${expected}`)
  }

  // 通过客户端公开组件接缝 Change 验证客户端标签渲染与服务端完全一致
  const fake = createReact()
  try {
    const loaded = await loadClient('s2')
    const client = loaded.factory(() => fake.React).__test
    const noop = async () => ({})
    for (const [pointer, group, expected] of pairs) {
      const tree = await fake.render(fake.React.createElement(client.Change, {
        change: { seq: 1, path: pointer, group, kind: 'changed', from: { present: true, value: 'a' }, to: { present: true, value: 'b' } },
        card: CARD_A,
        call: noop,
      }), 's2-' + pointer)
      const strong = flatten(tree).find(n => n?.type === 'strong')
      assert.equal(textOfTree(strong), expected, `客户端 Change(${pointer}, ${group}) 标签应与服务端一致为 ${expected}`)
    }
  } finally {
    fake.unmount()
  }
})

test('切片 3（Spec-a3）：增删集合条目的嵌套普通对象逐键拆解，含循环引用/深度上限/空对象防护及卡片紧凑区与 Markdown 兼容', async () => {
  // 1) readableFieldsOfEntry 递归扁平拆解、空对象跳过、深度上限与循环引用防护
  const wbEntry = {
    uid: 10,
    comment: '嵌套世界书',
    content: '正文内容',
    extensions: {
      depth: 4,
      useProbability: true,
      characterFilter: { isExclude: false, names: ['艾莉丝'] },
      emptyObj: {},
    },
    emptyTop: {},
  }
  const fields = readableFieldsOfEntry('worldbook', '/data/character_book/entries/0', wbEntry, 'added')
  const byRel = new Map(fields.map(f => [f.relPath, f]))
  assert.ok(!byRel.has('/extensions'), '非空嵌套对象 extensions 应逐键拆解，不应作为单个压扁字段残留')
  assert.ok(!byRel.has('/emptyTop') && !byRel.has('/extensions/emptyObj'), '空对象不产生空项')
  assert.equal(byRel.get('/extensions/depth')?.label, '深度')
  assert.equal(byRel.get('/extensions/depth')?.to?.value, '4')
  assert.equal(byRel.get('/extensions/useProbability')?.label, '启用概率')
  assert.equal(byRel.get('/extensions/useProbability')?.to?.value, '是')
  assert.equal(byRel.get('/extensions/characterFilter/names')?.to?.value, '艾莉丝')

  // 循环引用与深度上限防护
  const cyclic = { name: '循环条目', extensions: { depth: 2 } }
  cyclic.extensions.self = cyclic.extensions
  const cycFields = readableFieldsOfEntry('regex', '/extensions/regex_scripts/0', cyclic, 'removed')
  assert.ok(cycFields.some(f => f.relPath === '/extensions/depth'), '循环引用下正常兄弟键仍应保留')

  let deep = { leaf: 'end' }
  for (let i = 0; i < 12; i += 1) deep = { nested: deep }
  const deepFields = readableFieldsOfEntry('worldbook', '/data/character_book/entries/1', { comment: '深层', extensions: deep }, 'added')
  assert.ok(deepFields.length >= 1 && deepFields.every(f => f.relPath.split('/').length <= 12), '深层嵌套应受深度上限保护且安全回退')

  // 2) 端到端宿主 + 客户端紧凑设置区 + Markdown 导出验证
  const dir = await mkdtemp(path.join(os.tmpdir(), 'card-diff-rv1416-s3-'))
  const prevStorage = globalThis.localStorage
  globalThis.localStorage = { getItem: k => (k === 'dsh-tavern-card-diff:last-card' ? CARD_A : null), setItem() {}, removeItem() {} }
  try {
    const host = createFakeHost({ dir })
    host.addCard(CARD_A, wrap({
      name: '艾莉丝',
      character_book: { entries: [] },
    }))
    const ctx = await startPlugin(host)
    try {
      await host.mutate(CARD_A, json => {
        json.data.character_book.entries.push({
          uid: 99,
          comment: '新世界书条',
          content: '世界书正文',
          extensions: { depth: 6, useProbability: true, scanDepth: 3 },
        })
      })
      await wait(80)
      const tl = await host.call('card-diff:timeline', { card: CARD_A })
      const seq = tl.entries.at(-1).seq
      const md = await host.call('card-diff:markdown', { card: CARD_A, seq })
      assert.match(md.text, /深度.*`\/extensions\/depth`/, 'Markdown 应逐键输出嵌套扩展设置中文标签')
      assert.match(md.text, /启用概率.*`\/extensions\/useProbability`/)

      const fake = createReact()
      try {
        const loaded = await loadClient('s3')
        const client = loaded.factory(() => fake.React).__test
        const ui = { apiVersion: 8, callHost: (name, args) => host.call(name, args), openOverlay() { return { close() {} } } }
        const renderPanel = async () => {
          for (let i = 0; i < 3; i += 1) {
            fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g-s3' }), 'p-s3')
            await wait(15)
          }
          return fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g-s3' }), 'p-s3')
        }
        let tree = await renderPanel()
        const wbGrp = buttonsOf(tree).find(b => /内置世界书/.test(labelOf(b)) && b.props['aria-expanded'] === false)
        if (wbGrp) { wbGrp.props.onClick(); tree = await renderPanel() }
        const sum = flatten(tree).find(n => n?.type === 'summary' && /新世界书条/.test(labelOf(n)))
        assert.ok(sum, '应渲染新增条目卡片')
        sum.props.onClick({ preventDefault() {} })
        tree = await renderPanel()
        const compactBox = flatten(tree).find(n => n?.props?.['data-compact-settings'] === 'true')
        assert.ok(compactBox, '展开新增条目后应展示紧凑设置区')
        const compactText = textOfTree(compactBox)
        assert.match(compactText, /深度/, '嵌套 extensions.depth 应归入紧凑区并显示中文标签「深度」')
        assert.match(compactText, /启用概率/, '嵌套 extensions.useProbability 应显示中文标签「启用概率」')
        assert.match(compactText, /扫描深度/, '嵌套 extensions.scanDepth 应显示中文标签「扫描深度」')
        assert.doesNotMatch(compactText, /depth: 6；/, '不得把嵌套 extensions 压成单行串')
      } finally {
        fake.unmount()
      }
    } finally {
      ctx.disposeAll()
    }
  } finally {
    globalThis.localStorage = prevStorage
    await rm(dir, { recursive: true, force: true })
  }
})

test('切片 4（Spec-a1 & Spec-c2）：长文本标量折叠态零 RPC、展开后直接自动加载 DiffMode，且长文本子路径辅助样式弱化对齐紧凑行', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'card-diff-rv1416-s4-'))
  const prevStorage = globalThis.localStorage
  globalThis.localStorage = { getItem: k => (k === 'dsh-tavern-card-diff:last-card' ? CARD_A : null), setItem() {}, removeItem() {} }
  try {
    const host = createFakeHost({ dir })
    host.addCard(CARD_A, wrap({
      name: '艾莉丝',
      description: '第一行固定描述\n第二行旧的详细设定：' + '旧'.repeat(130) + '\n第三行固定结尾',
      extensions: {
        regex_scripts: [{ id: 'rx-1', scriptName: '格式化正则', findRegex: '旧规则\n第二行', replaceString: 'ok', disabled: false }],
      },
    }))
    const ctx = await startPlugin(host)
    try {
      await host.mutate(CARD_A, json => {
        json.data.description = '第一行固定描述\n第二行新的详细设定：' + '新'.repeat(130) + '\n第三行固定结尾'
        json.data.extensions.regex_scripts[0].findRegex = '新规则\n第二行'
        json.data.extensions.regex_scripts[0].disabled = true
      })
      await wait(80)

      const rpcCalls = []
      const overlays = []
      const fake = createReact()
      try {
        const loaded = await loadClient('s4')
        const client = loaded.factory(() => fake.React).__test
        const ui = {
          apiVersion: 8,
          callHost: async (name, args) => {
            rpcCalls.push([name, args])
            return await host.call(name, args)
          },
          openOverlay: opts => { overlays.push(opts); return { close() {} } },
        }
        const renderPanel = async () => {
          for (let i = 0; i < 3; i += 1) {
            fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g-s4' }), 'p-s4')
            await wait(15)
          }
          return fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g-s4' }), 'p-s4')
        }

        // 1) 侧栏折叠态不发 card-diff:text，展开长文本标量卡片后自动加载 DiffMode
        let tree = await renderPanel()
        assert.equal(rpcCalls.filter(([n]) => n === 'card-diff:text').length, 0, '侧栏折叠态不得提前发 card-diff:text RPC')
        assert.equal(flatten(tree).filter(n => n?.props?.['data-diff-mode']).length, 0, '侧栏折叠态不得渲染 DiffMode')

        const descSummary = flatten(tree).find(n => n?.type === 'summary' && /角色描述/.test(labelOf(n)))
        assert.ok(descSummary, '侧栏应渲染角色描述卡片')
        descSummary.props.onClick({ preventDefault() {} })
        tree = await renderPanel()
        assert.ok(rpcCalls.some(([n, a]) => n === 'card-diff:text' && a.path === '/description'), '展开长文本标量后应自动请求 card-diff:text')
        assert.ok(flatten(tree).some(n => n?.props?.['data-diff-mode'] === 'inline'), '展开长文本标量后应直接自动渲染 DiffMode')
        assert.ok(!buttonsOf(tree).some(b => labelOf(b).trim() === '查看行级差异'), '展开自动加载后不应再需要点击「查看行级差异」前置按钮')

        // 检查长文本子字段 ReadableFieldLine 辅助路径样式弱化（Spec-c2）
        const rxGrp = buttonsOf(tree).find(b => /正则/.test(labelOf(b)) && b.props['aria-expanded'] === false)
        if (rxGrp) { rxGrp.props.onClick(); tree = await renderPanel() }
        const rxSum = flatten(tree).find(n => n?.type === 'summary' && /格式化正则/.test(labelOf(n)))
        rxSum.props.onClick({ preventDefault() {} })
        tree = await renderPanel()
        const sideRelSpan = flatten(tree).find(n => n?.type === 'span' && textOfTree(n).trim() === '/findRegex')
        assert.ok(sideRelSpan, '侧栏长文本子字段应渲染 /findRegex 辅助路径')
        assert.equal(sideRelSpan.props?.style?.fontSize, '11px', '侧栏长文本子路径字体应为 11px')
        assert.ok(Number(sideRelSpan.props?.style?.opacity) <= 0.65, '侧栏长文本子路径透明度应弱化至 <= 0.65，实际=' + sideRelSpan.props?.style?.opacity)

        // 2) 手选两版全屏对比（focusEntry=false，默认即 #0 -> #1）：折叠态零 RPC，展开长文本标量后自动加载 DiffMode
        rpcCalls.length = 0
        const fullCmpBtn = buttonsOf(tree).find(b => /放大查看（全屏并排）/.test(labelOf(b)))
        assert.ok(fullCmpBtn && !fullCmpBtn.props.disabled, '存在可点的全屏并排按钮')
        fullCmpBtn.props.onClick({ preventDefault() {} })
        await wait(20)
        const ovNode = overlays.at(-1).render({ close() {} })
        const renderOv = async () => {
          for (let i = 0; i < 3; i += 1) {
            fake.render(ovNode, 'ov-s4')
            await wait(15)
          }
          return fake.render(ovNode, 'ov-s4')
        }
        let ovTree = await renderOv()
        assert.equal(rpcCalls.filter(([n]) => n === 'card-diff:compare-text').length, 0, '手选全屏对比折叠态不得提前发 card-diff:compare-text RPC')

        const ovDescSummary = flatten(ovTree).find(n => n?.type === 'summary' && /角色描述/.test(labelOf(n)))
        assert.ok(ovDescSummary, '全屏手选对比应渲染角色描述卡片')
        ovDescSummary.props.onClick({ preventDefault() {} })
        ovTree = await renderOv()
        assert.ok(rpcCalls.some(([n, a]) => n === 'card-diff:compare-text' && a.path === '/description'), '全屏展开长文本标量后应自动请求 card-diff:compare-text')
        assert.ok(flatten(ovTree).some(n => n?.props?.['data-diff-mode'] === 'inline'), '全屏展开长文本标量后应直接自动渲染 DiffMode')
        assert.ok(!buttonsOf(ovTree).some(b => labelOf(b).trim() === '读取全文差异'), '全屏自动加载后不应再渲染「读取全文差异」前置按钮')

        // 检查全屏 CompareRichFieldItem / CompareFieldDiff 子路径样式弱化（Spec-c2）
        const ovRxGrp = buttonsOf(ovTree).find(b => /正则/.test(labelOf(b)) && b.props['aria-expanded'] === false)
        if (ovRxGrp) { ovRxGrp.props.onClick(); ovTree = await renderOv() }
        const ovRxSum = flatten(ovTree).find(n => n?.type === 'summary' && /格式化正则/.test(labelOf(n)))
        ovRxSum.props.onClick({ preventDefault() {} })
        ovTree = await renderOv()
        const ovRelSpan = flatten(ovTree).find(n => n?.type === 'span' && textOfTree(n).trim() === '/findRegex')
        assert.ok(ovRelSpan, '全屏长文本子字段应渲染 /findRegex 辅助路径')
        assert.equal(ovRelSpan.props?.style?.fontSize, '11px', '全屏长文本子路径字体应为 11px')
        assert.ok(Number(ovRelSpan.props?.style?.opacity) <= 0.65, '全屏长文本子路径透明度应弱化至 <= 0.65，实际=' + ovRelSpan.props?.style?.opacity)
      } finally {
        fake.unmount()
      }
    } finally {
      ctx.disposeAll()
    }
  } finally {
    globalThis.localStorage = prevStorage
    await rm(dir, { recursive: true, force: true })
  }
})

test('切片 5（键盘交互）：全屏查看模式（CompareOverlay 含单条放大/手选对比 与 WorkingCompare）支持 Esc 退出，守卫与卸载清理完备', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'card-diff-rv1416-s5-'))
  const prevStorage = globalThis.localStorage
  const prevWin = globalThis.window
  const listeners = new Map()
  const mockWin = {
    __ModuleLoader__: { load() {} },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
  }
  const emitKeyDown = ev => {
    for (const fn of [...(listeners.get('keydown') || [])]) fn(ev)
  }
  globalThis.localStorage = { getItem: k => (k === 'dsh-tavern-card-diff:last-card' ? CARD_A : null), setItem() {}, removeItem() {} }
  try {
    const host = createFakeHost({ dir })
    host.addCard(CARD_A, wrap({ name: '艾莉丝', description: '旧描述' }))
    host.addCard('/cards/bella.json', wrap({ name: '贝拉', description: '另一张卡' }))
    const ctx = await startPlugin(host)
    try {
      await host.mutate(CARD_A, json => { json.data.description = '新描述' })
      await wait(80)

      const loaded = await loadClient('s5')
      globalThis.window = mockWin

      // helper：运行并验证一个全屏组件的 Esc 行为与卸载清理
      const verifyFullscreenEsc = async (openFn, tag) => {
        const fake = createReact()
        let closeCount = 0
        let prevented = 0
        const overlays = []
        const ui = {
          apiVersion: 8,
          callHost: (name, args) => host.call(name, args),
          openOverlay: opts => { overlays.push(opts); return { close() {} } },
        }
        try {
          const renderPanel = async () => {
            for (let i = 0; i < 3; i += 1) {
              fake.render(fake.React.createElement(loaded.factory(() => fake.React).__test.Panel, { ui, visible: true, gameId: 'g-' + tag }), 'p-' + tag)
              await wait(15)
            }
            return fake.render(fake.React.createElement(loaded.factory(() => fake.React).__test.Panel, { ui, visible: true, gameId: 'g-' + tag }), 'p-' + tag)
          }
          const panelTree = await renderPanel()
          await openFn(panelTree)
          await wait(20)
          assert.ok(overlays.length >= 1, tag + '：必须通过 openOverlay 打开全屏层')
          const ovNode = overlays.at(-1).render({ close: () => { closeCount += 1 } })
          for (let i = 0; i < 3; i += 1) {
            fake.render(ovNode, 'ov-' + tag)
            await wait(15)
          }
          await fake.render(ovNode, 'ov-' + tag)

          assert.ok((listeners.get('keydown')?.size || 0) >= 1, tag + '：挂载全屏层后应在 window 上注册 keydown 监听')

          emitKeyDown({ key: 'Enter', preventDefault() { prevented += 1 } })
          emitKeyDown({ key: 'Escape', defaultPrevented: true, preventDefault() { prevented += 1 } })
          emitKeyDown({ key: 'Escape', isComposing: true, preventDefault() { prevented += 1 } })
          assert.equal(closeCount, 0, tag + '：非 Esc / defaultPrevented / isComposing 不得误触 close')
          assert.equal(prevented, 0, tag + '：被守卫拦截的按键不得调用 preventDefault')

          emitKeyDown({ key: 'Escape', defaultPrevented: false, isComposing: false, preventDefault() { prevented += 1 } })
          assert.equal(closeCount, 1, tag + '：按 Escape 应触发 close')
          assert.equal(prevented, 1, tag + '：按 Escape 应调用 preventDefault')

          emitKeyDown({ key: 'Esc', defaultPrevented: false, isComposing: false, preventDefault() { prevented += 1 } })
          assert.equal(closeCount, 2, tag + '：按 Esc（兼容键名）也应触发 close')
          assert.equal(prevented, 2)
        } finally {
          fake.unmount()
        }
        assert.equal(listeners.get('keydown')?.size || 0, 0, tag + '：卸载后必须清理 window keydown 监听')
        emitKeyDown({ key: 'Escape', preventDefault() { prevented += 1 } })
        assert.equal(closeCount, 2, tag + '：卸载后再次按 Escape 不得触发 close')
      }

      await verifyFullscreenEsc(tree => buttonsOf(tree).find(b => labelOf(b) === '放大查看').props.onClick({ preventDefault() {} }), 'single-entry')
      await verifyFullscreenEsc(tree => buttonsOf(tree).find(b => /放大查看（全屏并排）/.test(labelOf(b))).props.onClick({ preventDefault() {} }), 'manual-compare')
      await verifyFullscreenEsc(tree => buttonsOf(tree).find(b => labelOf(b) === '两卡对比').props.onClick({ preventDefault() {} }), 'working-compare')
    } finally {
      ctx.disposeAll()
    }
  } finally {
    if (prevWin === undefined) delete globalThis.window
    else globalThis.window = prevWin
    globalThis.localStorage = prevStorage
    await rm(dir, { recursive: true, force: true })
  }
})

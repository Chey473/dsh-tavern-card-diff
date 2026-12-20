// 票 12 验收测试：集合条目卡片局部恢复对齐与内置世界书只读边界（故事 37–38）
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createFakeHost } from './fake-tavern.mjs'
import { createReact, textOfTree, buttonsOf, labelOf, flatten } from './fake-react.mjs'
import { apply as pluginApply } from '../lib/index.mjs'
import { locate } from '../lib/restore.mjs'

test('恢复定位拒绝历史中重复、当前仅剩一份的开场白', () => {
  const result = locate({ alternate_greetings: ['同句', '同句'] }, { alternate_greetings: ['同句'] }, '/alternate_greetings/1')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'ambiguous')
  assert.equal(result.at, '/alternate_greetings/1')
})

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CARD = '/cards/alice.json'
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
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try {
    await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?ticket12=' + tag)
  } finally {
    delete globalThis.window
  }
  return loaded[0]
}

const checkboxesOf = tree => flatten(tree).filter(
  node => node && typeof node === 'object' && node.type === 'input' && node.props?.type === 'checkbox',
)

test('切片 1：侧栏时间线与同卡全屏对比移除内置世界书全部恢复按钮与复选框并显示无歧义只读提示，直接调用恢复处理器仍拒绝且零写卡', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'card-diff-12-s1-'))
  const prevStorage = globalThis.localStorage
  globalThis.localStorage = { getItem: k => (k === 'dsh-tavern-card-diff:last-card' ? CARD : null), setItem() {}, removeItem() {} }
  try {
    const host = createFakeHost({ dir })
    host.addCard(CARD, wrap({
      name: '艾莉丝',
      character_book: {
        entries: [
          { uid: 1, comment: '王都设定', keys: ['王都'], content: '旧王都正文', enabled: true },
          { uid: 2, comment: '待删设定', keys: ['旧'], content: '将被删除', enabled: true },
        ],
      },
      worldbook: {
        entries: [
          { uid: 9, comment: '兼容世界书', keys: ['兼容'], content: '旧兼容正文', enabled: true },
        ],
      },
    }))
    const ctx = await startPlugin(host)
    try {
      await host.mutate(CARD, json => {
        json.data.character_book.entries = [
          { uid: 1, comment: '王都新设定', keys: ['王都', '皇城'], content: '新王都正文', enabled: true },
          { uid: 3, comment: '新增设定', keys: ['星界'], content: '新星界正文', enabled: true },
        ]
        json.data.worldbook.entries[0].content = '新兼容正文'
      })
      await wait(80)

      const timeline = await host.call('card-diff:timeline', { card: CARD })
      const seq = timeline.entries.at(-1).seq

      // 1) 直接向恢复处理器提交 character_book 与 worldbook 路径均明确拒绝 unsupported 且零写卡
      for (const wbPath of ['/character_book/entries/0/content', '/character_book/entries', '/worldbook/entries/0/content']) {
        const pv = await host.call('card-diff:preview', { card: CARD, seq, path: wbPath, item: wbPath.endsWith('/entries') ? { op: 'added', kind: 'uid', indexTo: 1 } : undefined })
        assert.equal(pv.writable.ok, false)
        assert.equal(pv.writable.code, 'unsupported')

        const rs = await host.call('card-diff:restore', {
          card: CARD, seq, path: wbPath, expectedRevision: host.revision(CARD), expect: { path: wbPath, present: true, value: '新王都正文' },
        })
        assert.equal(rs.ok, false)
        assert.equal(rs.code, 'unsupported')

        const pg = await host.call('card-diff:preview-group', { card: CARD, items: [{ seq, path: wbPath }] })
        assert.equal(pg.writable.ok, false)
        assert.equal(pg.writable.code, 'unsupported')

        const rg = await host.call('card-diff:restore-group', {
          card: CARD, expectedRevision: host.revision(CARD), items: [{ seq, path: wbPath, expect: { path: wbPath, present: true, value: '新王都正文' } }],
        })
        assert.equal(rg.ok, false)
        assert.equal(rg.code, 'unsupported')
      }
      assert.equal(host.calls.filter(n => n === 'updateCardRaw').length, 0, '世界书任何路径均零写卡')

      // 2) 侧栏时间线渲染验证：展开内置世界书分类与条目详情后，无任何恢复按钮或勾选框，且有只读说明
      const fake = createReact()
      try {
        const loaded = await loadClient('s1-ui')
        const client = loaded.factory(() => fake.React).__test
        let overlayRender = null
        const ui = {
          apiVersion: 8,
          callHost: (name, args) => host.call(name, args),
          openOverlay(opts) { overlayRender = opts.render; return { close() {} } },
        }

        const renderPanel = async () => {
          for (let i = 0; i < 3; i += 1) {
            fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g1' }), 'p-s1')
            await wait(15)
          }
          return fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g1' }), 'p-s1')
        }
        let panelTree = await renderPanel()
        const wbGroupBtn = buttonsOf(panelTree).find(b => /内置世界书/.test(labelOf(b)))
        assert.ok(wbGroupBtn, '应有内置世界书分类折叠头')
        wbGroupBtn.props.onClick()
        panelTree = await renderPanel()

        // 展开每张世界书条目变更卡片详情
        const summaries = flatten(panelTree).filter(n => n && typeof n === 'object' && n.type === 'summary' && !/版本时间线/.test(labelOf(n)))
        for (const s of summaries) s.props.onClick?.({ preventDefault() {} })
        panelTree = await renderPanel()

        const sideText = textOfTree(panelTree)
        assert.match(sideText, /宿主接口暂未开放世界书写回（可展开查看或复制内容）/, '侧栏内置世界书须展示无歧义只读提示')
        assert.ok(!buttonsOf(panelTree).some(b => /恢复旧值|恢复这条旧值|确认恢复/.test(labelOf(b))), '侧栏世界书下不得有任何恢复按钮')
        assert.ok(!/恢复预览|加入整组恢复/.test(sideText), '侧栏世界书下不得有恢复预览或加入整组恢复文案')
        assert.equal(checkboxesOf(panelTree).length, 0, '侧栏世界书下不得有任何整组恢复复选框')

        // 3) 同卡版本全屏对比（CompareOverlay）验证
        const zoomBtn = buttonsOf(panelTree).find(b => labelOf(b) === '放大查看')
        assert.ok(zoomBtn, '应有放大查看按钮')
        zoomBtn.props.onClick()
        assert.ok(overlayRender, '应打开同卡全屏对比层')

        const renderOverlay = async () => {
          fake.render(overlayRender({ close() {} }), 'ov-s1')
          await wait(25)
          return fake.render(overlayRender({ close() {} }), 'ov-s1')
        }
        const ovTree = await renderOverlay()
        const ovText = textOfTree(ovTree)
        assert.match(ovText, /宿主接口暂未开放世界书写回（可展开查看或复制内容）/, '同卡全屏对比世界书须展示无歧义只读提示')
        assert.ok(!buttonsOf(ovTree).some(b => /恢复旧值|恢复这条旧值|确认恢复|预览整组恢复/.test(labelOf(b))), '全屏对比世界书下不得有恢复按钮')
        assert.equal(checkboxesOf(ovTree).length, 0, '全屏对比世界书下不得有任何整组恢复复选框')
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

test('切片 2：正则、脚本与备选开场白的新增、删除及移位修改卡片在侧栏与同卡全屏对比中均支持单条恢复与整组原子恢复', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'card-diff-12-s2-'))
  const prevStorage = globalThis.localStorage
  globalThis.localStorage = { getItem: k => (k === 'dsh-tavern-card-diff:last-card' ? CARD : null), setItem() {}, removeItem() {} }
  try {
    const host = createFakeHost({ dir })
    host.addCard(CARD, wrap({
      name: '艾莉丝',
      alternate_greetings: [
        '开场一：清晨的学院钟声敲响，艾莉丝抱着厚厚的魔导书站在走廊尽头向你微笑。',
        '开场二：黄昏的温室花房里，夕阳透过玻璃洒在盛开的蓝蔷薇上。',
      ],
      extensions: {
        regex_scripts: [
          { id: 'rx-keep', scriptName: '保留正则', findRegex: 'a', replaceString: 'b', disabled: false },
          { id: 'rx-del', scriptName: '被删正则', findRegex: '<del>', replaceString: '', disabled: false },
        ],
        tavern_helper: {
          scripts: [
            { id: 'sc-del', name: '被删脚本', content: 'console.log("old")', enabled: true },
          ],
        },
      },
    }))
    const ctx = await startPlugin(host)
    try {
      // 第 1 次保存：
      // - 开场白：对调顺序并微调原 #1（移至 #2），删除原 #2？不，保留原 #2 移至 #1，原 #1 微调移至 #2，并新增 #3
      // - 正则：删除 rx-del，新增 rx-add
      // - 脚本：删除 sc-del，新增 sc-add
      await host.mutate(CARD, json => {
        json.data.alternate_greetings = [
          '开场二：黄昏的温室花房里，夕阳透过玻璃洒在盛开的蓝蔷薇上。',
          '开场一：清晨的学院钟声敲响，艾莉丝合上魔导书站在橡木门前向你招手微笑。',
          '开场三：午夜的星象台顶层，流星划过深邃的夜空。',
        ]
        json.data.extensions.regex_scripts = [
          { id: 'rx-keep', scriptName: '保留正则', findRegex: 'a', replaceString: 'b', disabled: false },
          { id: 'rx-add', scriptName: '新增正则', findRegex: '<add>', replaceString: 'NEW', disabled: false },
        ]
        json.data.extensions.tavern_helper.scripts = [
          { id: 'sc-add', name: '新增脚本', content: 'console.log("new")', enabled: true },
        ]
      })
      await wait(80)

      const fake = createReact()
      try {
        const loaded = await loadClient('s2-ui')
        const client = loaded.factory(() => fake.React).__test
        let overlayRender = null
        const ui = {
          apiVersion: 8,
          callHost: (name, args) => host.call(name, args),
          openOverlay(opts) { overlayRender = opts.render; return { close() {} } },
        }
        const renderPanel = async () => {
          for (let i = 0; i < 3; i += 1) {
            fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g2' }), 'p-s2')
            await wait(15)
          }
          return fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g2' }), 'p-s2')
        }

        // 1) 在侧栏展开「开场白」分组，对「移位修改的开场白卡片」执行单条恢复预览与确认写回
        let panelTree = await renderPanel()
        buttonsOf(panelTree).find(b => /开场白/.test(labelOf(b)) && b.props['aria-expanded'] !== undefined).props.onClick()
        panelTree = await renderPanel()

        // 找到开场白下修改卡片上的「恢复旧值」按钮（新增卡片和修改卡片都应有恢复按钮）
        const restoreBtns = buttonsOf(panelTree).filter(b => labelOf(b) === '恢复旧值')
        assert.equal(restoreBtns.length, 2, '移位修改的开场白与新增的开场白均应提供单条恢复按钮（纯移动不提供）')

        // 点击第一张可恢复卡片（移位修改的开场白 #1 -> #2）的「恢复旧值」
        restoreBtns[0].props.onClick()
        panelTree = await renderPanel()
        assert.match(textOfTree(panelTree), /抱着厚厚的魔导书/, '预览目标值应为修改前的原开场白文本')
        const confirmSingle = buttonsOf(panelTree).find(b => labelOf(b) === '确认恢复')
        assert.ok(confirmSingle, '移位修改的开场白卡片预览后应可确认恢复')
        confirmSingle.props.onClick()
        await wait(40)
        panelTree = await renderPanel()
        assert.match(host.snapshot(CARD).data.alternate_greetings[1], /抱着厚厚的魔导书/, '单条恢复后第 2 槽位的开场白应恢复为旧文本')

        // 2) 打开全屏版本对比（对比基线 #0 -> 第 1 次保存 #1），测试全屏对比中新增/删除集合条目卡片的单条恢复与整组原子恢复
        const verTimeline = await host.call('card-diff:timeline', { card: CARD })
        const seq1 = verTimeline.entries.find(e => e.origin !== 'restore').seq
        const renderOverlay = async () => {
          for (let i = 0; i < 3; i += 1) {
            fake.render(fake.React.createElement(client.CompareOverlay, {
              ui, card: CARD, from: 0, to: seq1, close() {}, focusEntry: false,
            }), 'ov-s2')
            await wait(15)
          }
          return fake.render(fake.React.createElement(client.CompareOverlay, {
            ui, card: CARD, from: 0, to: seq1, close() {}, focusEntry: false,
          }), 'ov-s2')
        }
        let ovTree = await renderOverlay()
        // 展开全屏对比中的「正则」「脚本」「开场白」分类
        for (const groupName of ['开场白', '正则', '脚本']) {
          const btn = buttonsOf(ovTree).find(b => labelOf(b).includes(groupName) && b.props['aria-expanded'] === false)
          if (btn) btn.props.onClick()
        }
        ovTree = await renderOverlay()

        // 在全屏对比中对新增开场白（开场三，排在开场白第 2 个恢复按钮）执行单条恢复（删除新增项）
        const ovSingleBtns = buttonsOf(ovTree).filter(b => labelOf(b) === '恢复旧值')
        assert.ok(ovSingleBtns.length >= 6, '全屏对比中修改/新增/删除的正则、脚本、开场白卡片均须提供单条恢复按钮')
        ovSingleBtns[1].props.onClick()
        ovTree = await renderOverlay()
        const ovConfirmSingle = buttonsOf(ovTree).find(b => labelOf(b) === '确认恢复')
        assert.ok(ovConfirmSingle, '全屏对比单条恢复预览后提供确认恢复按钮')
        ovConfirmSingle.props.onClick()
        await wait(40)
        ovTree = await renderOverlay()
        assert.equal(host.snapshot(CARD).data.alternate_greetings.length, 2, '全屏对比单条恢复成功删掉新增的第 3 条开场白')

        // 在全屏对比中勾选正则（删除 rx-del + 新增 rx-add）与脚本（删除 sc-del + 新增 sc-add）共 4 张增删卡片执行整组原子恢复
        const cbs = checkboxesOf(ovTree)
        assert.ok(cbs.length >= 4, '全屏对比增删卡片均提供加入整组恢复复选框')
        // 勾选最后 4 个复选框（对应正则 2 张 + 脚本 2 张）
        for (const cb of cbs.slice(-4)) cb.props.onChange({ target: { checked: true } })
        ovTree = await renderOverlay()

        const batchPreviewBtn = buttonsOf(ovTree).find(b => labelOf(b) === '预览整组恢复')
        assert.ok(batchPreviewBtn, '勾选后出现预览整组恢复按钮')
        batchPreviewBtn.props.onClick()
        ovTree = await renderOverlay()

        const writesBefore = host.calls.filter(n => n === 'updateCardRaw').length
        const batchConfirmBtn = buttonsOf(ovTree).find(b => labelOf(b) === '确认整组恢复')
        assert.ok(batchConfirmBtn, '整组预览可写并提供确认入口')
        batchConfirmBtn.props.onClick()
        await wait(50)
        ovTree = await renderOverlay()

        assert.equal(host.calls.filter(n => n === 'updateCardRaw').length, writesBefore + 1, '整组恢复只调用一次 updateCardRaw 原子提交')
        const snap = host.snapshot(CARD).data
        assert.deepEqual(snap.extensions.regex_scripts.map(r => r.id), ['rx-keep', 'rx-del'], '正则删回 rx-add 并补回 rx-del')
        assert.deepEqual(snap.extensions.tavern_helper.scripts.map(s => s.id), ['sc-del'], '脚本删回 sc-add 并补回 sc-del')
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

test('切片 3：多属性修改的正则与脚本卡片支持子字段（含数组属性）单条恢复、逐项与一键整条全选/取消整组恢复，并遵守重排重定位与并发冲突规则', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'card-diff-12-s3-'))
  const prevStorage = globalThis.localStorage
  globalThis.localStorage = { getItem: k => (k === 'dsh-tavern-card-diff:last-card' ? CARD : null), setItem() {}, removeItem() {} }
  try {
    const host = createFakeHost({ dir })
    host.addCard(CARD, wrap({
      name: '艾莉丝',
      description: '初始设定',
      extensions: {
        regex_scripts: [
          { id: 'rx-1', scriptName: '旧状态栏', findRegex: '<st>(.*?)</st>', replaceString: '[$1]', placement: [1, 2], disabled: false },
        ],
        tavern_helper: {
          scripts: [
            { id: 'sc-1', name: '旧面板脚本', content: 'renderPanel("v1")', button: [{ name: '打开', visible: true }], enabled: true },
          ],
        },
      },
    }))
    const ctx = await startPlugin(host)
    try {
      // 第 1 次保存（seq1）：同时修改 rx-1 的多个子字段（含 placement 数组）与 sc-1 的多个子字段（含 button 数组）
      await host.mutate(CARD, json => {
        json.data.extensions.regex_scripts[0] = {
          id: 'rx-1', scriptName: '新状态栏', findRegex: '<status>(.*?)</status>', replaceString: '【$1】', placement: [2], disabled: true,
        }
        json.data.extensions.tavern_helper.scripts[0] = {
          id: 'sc-1', name: '新面板脚本', content: 'renderPanel("v2")', button: [{ name: '打开', visible: true }, { name: '刷新', visible: true }], enabled: false,
        }
      })
      await wait(80)
      const seq1 = (await host.call('card-diff:timeline', { card: CARD })).entries.at(-1).seq

      // 第 2 次保存（seq2）：在数组头部插入前置项使 rx-1 与 sc-1 下标后移（验证按语义身份重定位！）
      await host.mutate(CARD, json => {
        json.data.extensions.regex_scripts.unshift({ id: 'rx-head', scriptName: '前置正则', findRegex: 'x', replaceString: 'y', placement: [1], disabled: false })
        json.data.extensions.tavern_helper.scripts.unshift({ id: 'sc-head', name: '前置脚本', content: 'noop()', button: [], enabled: true })
      })
      await wait(80)

      const fake = createReact()
      try {
        const loaded = await loadClient('s3-ui')
        const client = loaded.factory(() => fake.React).__test
        const ui = {
          apiVersion: 8,
          callHost: (name, args) => host.call(name, args),
          openOverlay() { return { close() {} } },
        }
        const renderPanel = async () => {
          for (let i = 0; i < 3; i += 1) {
            fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g3' }), 'p-s3')
            await wait(15)
          }
          return fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g3' }), 'p-s3')
        }

        // 1) 在侧栏找到 seq1 的正则与脚本分类并展开，同时展开 rx-1 条目卡片详情
        let panelTree = await renderPanel()
        for (const btn of buttonsOf(panelTree).filter(b => /(正则|脚本)/.test(labelOf(b)) && b.props['aria-expanded'] === false)) {
          btn.props.onClick()
        }
        panelTree = await renderPanel()
        const rxSummary = flatten(panelTree).find(n => n?.type === 'summary' && /新状态栏/.test(labelOf(n)))
        assert.ok(rxSummary, '应展示修改后的正则条目卡片')
        rxSummary.props.onClick({ preventDefault() {} })
        panelTree = await renderPanel()

        // 单独恢复 rx-1 内部的数组子属性 placement（验证数组属性还原为原始 [1, 2] 且按 id=rx-1 重定位到当前下标 1）
        const rxCardDetails = flatten(panelTree).find(n => n?.type === 'details' && /新状态栏/.test(textOfTree(n)))
        const placementBlock = flatten(rxCardDetails).findLast(n => n?.type === 'div' && /作用范围/.test(textOfTree(n)) && buttonsOf(n).some(b => labelOf(b) === '恢复旧值'))
        assert.ok(placementBlock, '数组子字段 placement 须支持单条恢复')
        buttonsOf(placementBlock).find(b => labelOf(b) === '恢复旧值').props.onClick()
        panelTree = await renderPanel()
        // 注入一次异条目并发修改（修改 /description），验证首次冲突自动安全重试一次成功
        let hooked = false
        host.hooks.beforeWrite = async () => {
          if (hooked) return
          hooked = true
          await host.silentField(CARD, '/data/description', '并发异条目改动')
        }
        buttonsOf(panelTree).find(b => labelOf(b) === '确认恢复').props.onClick()
        await wait(50)
        host.hooks.beforeWrite = undefined
        panelTree = await renderPanel()
        assert.deepEqual(host.snapshot(CARD).data.extensions.regex_scripts[1].placement, [1, 2], '按身份重定位至下标 1 并经异条目并发重试成功恢复原始数组 [1, 2]')

        // 2) 验证条目卡片上的「整条改动加入整组恢复」一键全选与一键取消，以及全屏对比同样支持一键整条勾选并检测同条目并发冲突阻断
        // 单条恢复追加了新记录使时间线头部新增一项，假 React 按下标分配槽位，需确保 seq1 的脚本分组已展开
        for (const btn of buttonsOf(panelTree).filter(b => /脚本/.test(labelOf(b)) && b.props['aria-expanded'] === false)) {
          btn.props.onClick()
        }
        panelTree = await renderPanel()
        const findScToggle = tree => {
          const cardDiv = flatten(tree).findLast(n => n?.type === 'div' && /新面板脚本/.test(textOfTree(n)) && /整条改动加入整组恢复/.test(textOfTree(n)))
          return cardDiv ? flatten(cardDiv).find(n => n?.type === 'label' && /整条改动加入整组恢复/.test(textOfTree(n))) : null
        }
        const scToggleAll = findScToggle(panelTree)
        assert.ok(scToggleAll, '多子字段修改卡片应提供整条改动一键勾选入口')
        const scAllInput = checkboxesOf(scToggleAll)[0]
        scAllInput.props.onChange({ target: { checked: true } })
        panelTree = await renderPanel()
        assert.match(textOfTree(panelTree), /已勾选 4 条/, '一键勾选将该脚本条目下全部修改子字段加入整组恢复')
        // 再次切换一键取消该条全部子字段
        const scToggleAllAfter = findScToggle(panelTree)
        assert.equal(checkboxesOf(scToggleAllAfter)[0]?.props.checked, true, '全选后复选框处于选中态')
        checkboxesOf(scToggleAllAfter)[0].props.onChange({ target: { checked: false } })
        panelTree = await renderPanel()
        assert.doesNotMatch(textOfTree(panelTree), /已勾选 4 条/, '再次点击一键取消本条目全部已选子字段')

        // 3) 在全屏对比（#0 -> seq1）中一键勾选脚本 sc-1 全部修改子字段执行整组恢复，先注入同条目并发冲突阻断，再确认写回
        const renderOv = async () => {
          for (let i = 0; i < 3; i += 1) {
            fake.render(fake.React.createElement(client.CompareOverlay, { ui, card: CARD, from: 0, to: seq1, close() {}, focusEntry: false }), 'ov-s3')
            await wait(15)
          }
          return fake.render(fake.React.createElement(client.CompareOverlay, { ui, card: CARD, from: 0, to: seq1, close() {}, focusEntry: false }), 'ov-s3')
        }
        let ovTree = await renderOv()
        buttonsOf(ovTree).find(b => /脚本/.test(labelOf(b)) && b.props['aria-expanded'] === false)?.props.onClick()
        ovTree = await renderOv()
        const ovScAll = flatten(ovTree).find(n => n?.type === 'label' && /整条改动加入整组恢复/.test(textOfTree(n)))
        assert.ok(ovScAll, '同卡全屏对比修改卡片同样提供一键勾选整条全部子字段入口')
        checkboxesOf(ovScAll)[0].props.onChange({ target: { checked: true } })
        ovTree = await renderOv()
        buttonsOf(ovTree).find(b => labelOf(b) === '预览整组恢复').props.onClick()
        ovTree = await renderOv()

        // 同条目并发修改 sc-1 的 content，验证阻断并要求再次确认
        await host.mutate(CARD, json => { json.data.extensions.tavern_helper.scripts[1].content = 'renderPanel("concurrent")' })
        await wait(40)
        buttonsOf(ovTree).find(b => labelOf(b) === '确认整组恢复').props.onClick()
        await wait(40)
        ovTree = await renderOv()
        assert.equal(host.snapshot(CARD).data.extensions.tavern_helper.scripts[1].content, 'renderPanel("concurrent")', '同条目并发冲突必须阻断不静默覆盖')
        const reconfirm = buttonsOf(ovTree).find(b => /确认整组恢复（已更新的差异）/.test(labelOf(b)))
        assert.ok(reconfirm, '冲突后展示新预览并要求用户再次确认')
        reconfirm.props.onClick()
        await wait(50)
        const scAfter = host.snapshot(CARD).data.extensions.tavern_helper.scripts[1]
        assert.equal(scAfter.name, '旧面板脚本')
        assert.equal(scAfter.content, 'renderPanel("v1")')
        assert.deepEqual(scAfter.button, [{ name: '打开', visible: true }], '脚本按钮数组子字段也完整原子恢复')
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

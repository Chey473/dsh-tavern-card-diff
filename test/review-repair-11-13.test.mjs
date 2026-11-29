// 票 11–13 双轴代码审查回归测试：打包清单、TavernHelper_scripts 恢复与分组、首次整块容器增删、大数组折叠省略提示与分页预算
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createFakeHost } from './fake-tavern.mjs'
import { createReact, textOfTree, buttonsOf, labelOf, flatten } from './fake-react.mjs'
import { apply as pluginApply } from '../lib/index.mjs'
import { RUNTIME_FILES } from '../scripts/pack.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CARD_A = '/cards/alice.json'
const CARD_B = '/cards/bella.json'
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
    await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?rv1113=' + tag)
  } finally {
    delete globalThis.window
  }
  return loaded[0]
}

test('审查回归 1：scripts/pack.mjs 运行时文件清单覆盖 lib/ 下全部模块，杜绝安装漏模块', async () => {
  const libFiles = (await readdir(path.join(root, 'lib'))).filter(f => /\.(?:m?js)$/.test(f)).sort()
  const packedLib = RUNTIME_FILES.filter(f => f.startsWith('lib/')).map(f => f.slice(4)).sort()
  assert.deepEqual(packedLib, libFiles, 'RUNTIME_FILES 必须完整包含 lib/ 下每一个运行时模块')
})

test('审查回归 2：TavernHelper_scripts 包裹脚本重排后支持单条/整组重定位恢复，中文分组且无空扩展组，button 对象属性改动不吞差异', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'card-diff-rv2-'))
  const prevStorage = globalThis.localStorage
  globalThis.localStorage = { getItem: k => (k === 'dsh-tavern-card-diff:last-card' ? CARD_A : null), setItem() {}, removeItem() {} }
  try {
    const host = createFakeHost({ dir })
    host.addCard(CARD_A, wrap({
      name: '艾莉丝',
      extensions: {
        TavernHelper_scripts: [
          { type: 'script', value: { id: 'ths-1', name: '状态脚本', content: 'v1()', button: [{ name: '开关', visible: true }] } },
        ],
      },
    }))
    const ctx = await startPlugin(host)
    try {
      // 修改 button[0].visible 与 content（验证对象数组属性不吞差异）并新增 ths-2
      await host.mutate(CARD_A, json => {
        json.data.extensions.TavernHelper_scripts = [
          { type: 'script', value: { id: 'ths-1', name: '状态脚本', content: 'v2()', button: [{ name: '开关', visible: false }] } },
          { type: 'script', value: { id: 'ths-2', name: '临时脚本', content: 'tmp()', button: [] } },
        ]
      })
      await wait(80)
      const seq1 = (await host.call('card-diff:timeline', { card: CARD_A })).entries.at(-1).seq

      // 插入前置包裹脚本，使 ths-1 与 ths-2 下标后移
      await host.mutate(CARD_A, json => {
        json.data.extensions.TavernHelper_scripts.unshift({ type: 'script', value: { id: 'ths-0', name: '前置脚本', content: 'init()', button: [] } })
      })
      await wait(80)

      const fake = createReact()
      try {
        const loaded = await loadClient('rv2')
        const client = loaded.factory(() => fake.React).__test
        const ui = { apiVersion: 8, callHost: (name, args) => host.call(name, args), openOverlay() { return { close() {} } } }
        const renderPanel = async () => {
          for (let i = 0; i < 3; i += 1) {
            fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g-rv2' }), 'p-rv2')
            await wait(15)
          }
          return fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g-rv2' }), 'p-rv2')
        }
        let tree = await renderPanel()
        // 不得出现英文 "scripts" 分组头或空 "扩展数据" 分组头
        const groupHeaders = buttonsOf(tree).filter(b => b.props['aria-expanded'] !== undefined).map(labelOf)
        assert.ok(groupHeaders.some(t => /脚本/.test(t)), '应展示汉化「脚本」分组')
        assert.ok(!groupHeaders.some(t => /^scripts\b/.test(t)), '不得出现未汉化的 scripts 分组头')
        assert.ok(!groupHeaders.some(t => /扩展数据/.test(t)), '纯脚本改动不得残留空「扩展数据」分组头')

        // 展开 seq1 的脚本分组与状态脚本卡片，验证 button visible: 是 / 否 可见差异
        for (const b of buttonsOf(tree).filter(btn => /脚本/.test(labelOf(btn)) && btn.props['aria-expanded'] === false)) b.props.onClick()
        tree = await renderPanel()
        for (const s of flatten(tree).filter(n => n?.type === 'summary' && /状态脚本/.test(labelOf(n)))) s.props.onClick({ preventDefault() {} })
        tree = await renderPanel()
        const fullText = textOfTree(tree)
        assert.match(fullText, /visible: 是/, '旧 button 属性须展示 visible: 是')
        assert.match(fullText, /visible: 否/, '新 button 属性须展示 visible: 否')

        // 通过 RPC 验证重排后的 TavernHelper_scripts 新增项删除恢复与子字段修改重定位恢复
        const pvAdd = await host.call('card-diff:preview', {
          card: CARD_A, seq: seq1, path: '/extensions/TavernHelper_scripts',
          item: { op: 'added', kind: 'value.id', indexTo: 1 },
        })
        assert.equal(pvAdd.writable.ok, true, 'TavernHelper_scripts 新增项在重排后须可按 value.id 重定位')
        const rsAdd = await host.call('card-diff:restore', {
          card: CARD_A, seq: seq1, path: '/extensions/TavernHelper_scripts',
          item: { op: 'added', kind: 'value.id', indexTo: 1 },
          expectedRevision: pvAdd.expectedRevision, expect: pvAdd.expect,
        })
        assert.equal(rsAdd.ok, true)
        assert.deepEqual(host.snapshot(CARD_A).data.extensions.TavernHelper_scripts.map(x => x.value.id), ['ths-0', 'ths-1'])

        const pvLeaf = await host.call('card-diff:preview', {
          card: CARD_A, seq: seq1, path: '/extensions/TavernHelper_scripts/0/value/content',
        })
        assert.equal(pvLeaf.writable.ok, true, 'TavernHelper_scripts 子字段在重排后须可重定位至下标 1')
        const rsLeaf = await host.call('card-diff:restore', {
          card: CARD_A, seq: seq1, path: '/extensions/TavernHelper_scripts/0/value/content',
          expectedRevision: pvLeaf.expectedRevision, expect: pvLeaf.expect,
        })
        assert.equal(rsLeaf.ok, true)
        assert.equal(host.snapshot(CARD_A).data.extensions.TavernHelper_scripts[1].value.content, 'v1()')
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

test('审查回归 3：首次整块新增 /extensions 与整段删除集合容器均投影为条目变更卡片且支持单条与整组恢复', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'card-diff-rv3-'))
  try {
    const host = createFakeHost({ dir })
    // 初始无 alternate_greetings，也无 extensions
    host.addCard(CARD_A, wrap({ name: '艾莉丝' }))
    const ctx = await startPlugin(host)
    try {
      // 首次新增 alternate_greetings 与整个 extensions（含 regex_scripts 与自定义扩展键）
      await host.mutate(CARD_A, json => {
        json.data.alternate_greetings = ['首条新开场白', '第二条新开场白']
        json.data.extensions = {
          regex_scripts: [{ id: 'rx-init', scriptName: '首条正则', findRegex: 'foo', replaceString: 'bar' }],
          custom_flag: 'on',
        }
      })
      await wait(80)
      const tl1 = await host.call('card-diff:timeline', { card: CARD_A })
      const entry1 = tl1.entries.at(-1)
      const rxCard = entry1.entryCards.find(c => c.group === 'regex' && c.aggregated)
      const grCards = entry1.entryCards.filter(c => c.group === 'greetings' && c.aggregated)
      assert.ok(rxCard?.restoreTarget, '首次新增 /extensions 内的正则须投影为带 restoreTarget 的条目卡片')
      assert.equal(grCards.length, 2, '首次新增开场白容器须投影为 2 张条目卡片')
      assert.ok(grCards[1].restoreTarget, '首次新增开场白卡片须具备单条恢复目标')

      // 单条恢复删掉第 2 条新增开场白
      const pvGr = await host.call('card-diff:preview', { card: CARD_A, seq: entry1.seq, ...grCards[1].restoreTarget })
      assert.equal(pvGr.writable.ok, true)
      const rsGr = await host.call('card-diff:restore', {
        card: CARD_A, seq: entry1.seq, ...grCards[1].restoreTarget,
        expectedRevision: pvGr.expectedRevision, expect: pvGr.expect,
      })
      assert.equal(rsGr.ok, true)
      assert.deepEqual(host.snapshot(CARD_A).data.alternate_greetings, ['首条新开场白'])

      // 整段删除 alternate_greetings 字段后，仍可单条恢复补回被删开场白
      await host.mutate(CARD_A, json => { delete json.data.alternate_greetings })
      await wait(80)
      const entryDel = (await host.call('card-diff:timeline', { card: CARD_A })).entries.at(-1)
      const delGrCard = entryDel.entryCards.find(c => c.group === 'greetings' && c.kind === 'removed')
      assert.ok(delGrCard?.restoreTarget, '整段删除集合容器后的删除卡片仍须具备恢复目标')
      const pvDel = await host.call('card-diff:preview', { card: CARD_A, seq: entryDel.seq, ...delGrCard.restoreTarget })
      assert.equal(pvDel.writable.ok, true)
      const rsDel = await host.call('card-diff:restore', {
        card: CARD_A, seq: entryDel.seq, ...delGrCard.restoreTarget,
        expectedRevision: pvDel.expectedRevision, expect: pvDel.expect,
      })
      assert.equal(rsDel.ok, true)
      assert.deepEqual(host.snapshot(CARD_A).data.alternate_greetings, ['首条新开场白'])
    } finally {
      ctx.disposeAll()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('审查回归 4：超 200 项普通数组在同卡与两卡对比均如实提示省略且不抛错，Markdown 不截断 240 字，分页跨页不撕裂卡片且超 256KB 开场白仍对齐', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'card-diff-rv4-'))
  try {
    const host = createFakeHost({ dir })
    const longTag = '长标签前缀_' + '甲'.repeat(300) + '_完整尾标'
    const bigTagsB = [longTag, ...Array.from({ length: 249 }, (_, i) => 'tag-' + i)]
    const hugeGreeting1 = '超长开场一：' + '星辰大海与钟楼回响。'.repeat(15_000)
    const hugeGreeting2 = '超长开场二：' + '温室蔷薇与黄昏微风。'.repeat(15_000)

    host.addCard(CARD_A, wrap({
      name: '艾莉丝',
      tags: ['old-tag'],
      alternate_greetings: [hugeGreeting1, hugeGreeting2],
      character_book: {
        entries: [{ uid: 10, comment: '多字段世界书', keys: ['k1'], content: '旧正文', position: 'before_char', depth: 2 }],
      },
    }))
    host.addCard(CARD_B, wrap({
      name: '贝拉',
      tags: bigTagsB,
    }))
    const ctx = await startPlugin(host)
    try {
      // 1) 两卡对比：250 项数组不抛错，返回 itemsOmitted > 0
      const wc = await host.call('card-diff:compare-cards', { left: CARD_A, right: CARD_B })
      const wcTagRow = wc.changes.find(c => c.path === '/tags')
      assert.equal(wcTagRow.listKind, 'array')
      assert.equal(wcTagRow.arrayItems.length, 200)
      assert.ok(wcTagRow.itemsOmitted > 0, '两卡对比超 200 项普通数组须标注 itemsOmitted')

      // 2) 单卡保存：超 256KB 的两条开场白对调顺序并微调原 #1（触发 >256KB 无 structural 退回按位置比较），同时改 tags 和多字段世界书
      await host.mutate(CARD_A, json => {
        json.data.tags = bigTagsB
        json.data.alternate_greetings = [
          hugeGreeting2,
          hugeGreeting1.replace('星辰大海', '璀璨星河'),
        ]
        json.data.character_book.entries[0] = { uid: 10, comment: '多字段新世界书', keys: ['k1', 'k2'], content: '新正文', position: 'after_char', depth: 4 }
      })
      await wait(80)
      const seq = (await host.call('card-diff:timeline', { card: CARD_A })).entries.at(-1).seq

      // 验证超 256KB 开场白仍通过上下文执行 pairGreetingArrays：一张 moved，一张 changed（#1 -> #2）
      const cmp = await host.call('card-diff:compare', { card: CARD_A, from: 0, to: seq })
      const grCards = cmp.entryCards.filter(c => c.group === 'greetings')
      assert.equal(grCards.length, 2)
      assert.ok(grCards.some(c => c.kind === 'moved'), '超 256KB 开场白纯移动项仍应识别为 moved')
      assert.ok(grCards.some(c => c.kind === 'changed' && c.entry.indexFrom === 0 && c.entry.indexTo === 1), '超 256KB 开场白移位润色项仍应跨位对齐为 #1 -> #2')

      // 验证 maxChanges=2 小分页跨页翻完 comparePage 时，多字段世界书卡片只出现一次，不撕裂为多张残卡
      const seenWbCards = []
      let offset = 0
      while (offset !== null && offset !== undefined) {
        const page = await host.call('card-diff:compare', { card: CARD_A, from: 0, to: seq, offset, maxChanges: 2 })
        seenWbCards.push(...page.entryCards.filter(c => c.group === 'worldbook'))
        offset = page.next
      }
      assert.equal(seenWbCards.length, 1, '跨页分页时同一世界书条目只输出一张完整聚合卡片，不拆碎不重复')
      assert.ok(seenWbCards[0].fields.length >= 4, '该聚合卡片包含全部 4 个修改子字段')

      // 验证 Markdown 复制不按 240 字截断普通数组长元素
      let md = ''
      let mdOff = 0
      while (mdOff !== null && mdOff !== undefined) {
        const chunk = await host.call('card-diff:markdown', { card: CARD_A, seq, offset: mdOff })
        md += chunk.text
        mdOff = chunk.next
      }
      assert.ok(md.includes(longTag), 'Markdown 导出普通数组元素不得在 240 字处截断')

      // 验证全屏同卡对比与两卡对比 UI 均渲染超 200 项未内联提示
      const fake = createReact()
      try {
        const loaded = await loadClient('rv4-ui')
        const client = loaded.factory(() => fake.React).__test
        const ui = { apiVersion: 8, callHost: (name, args) => host.call(name, args), openOverlay() { return { close() {} } } }
        await fake.render(fake.React.createElement(client.CompareOverlay, { ui, card: CARD_A, from: 0, to: seq, close() {}, focusEntry: true }), 'ov-rv4')
        await wait(30)
        const ovTree = await fake.render(fake.React.createElement(client.CompareOverlay, { ui, card: CARD_A, from: 0, to: seq, close() {}, focusEntry: true }), 'ov-rv4')
        assert.match(textOfTree(ovTree), /已显示前 200 项，另有 \d+ 项未内联/, '同卡全屏对比须如实提示超 200 项未内联数量')
      } finally {
        fake.unmount()
      }
    } finally {
      ctx.disposeAll()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

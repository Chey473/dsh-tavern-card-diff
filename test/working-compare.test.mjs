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
    const dir = await mkdtemp(path.join(os.tmpdir(), 'card-working-compare-'))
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

test('切片1：世界书、正则、脚本统一按单条目聚合，保留核心/元数据/非脚本扩展并支持字段级文本续读', withHost(async (host, { start }) => {
  const longLeft = '起始正文' + '甲'.repeat(12_000) + '结尾左'
  const longRight = '起始正文' + '乙'.repeat(12_000) + '结尾右'
  host.addCard(CARD_A, wrap({
    name: '卡A',
    description: '旧描述',
    alternate_greetings: ['你好'],
    character_book: {
      name: '旧书名',
      scan_depth: 4,
      entries: [
        { id: 1, comment: '同条多改', content: longLeft, depth: 2, enabled: true },
        { id: 2, comment: '完全相同', content: '不变', depth: 1 },
        { id: 3, comment: '仅左有', content: '删除的正文', depth: 3 },
      ],
    },
    extensions: {
      regex_scripts: [
        { id: 'rx-1', scriptName: '去标签', findRegex: '/<a>/g', replaceString: '', disabled: false },
        { id: 'rx-same', scriptName: '相同正则', findRegex: '/x/', replaceString: 'y' },
        { id: 'rx-del', scriptName: '删正则', findRegex: '/del/', replaceString: '' },
      ],
      tavern_helper: {
        variables: { hp: 100, mp: 50 },
        scripts: [
          { id: 'sc-1', name: '主脚本', content: 'console.log(1)', enabled: true },
          { id: 'sc-same', name: '相同脚本', content: 'return 0' },
          { id: 'sc-del', name: '删脚本', content: 'old()' },
        ],
      },
      dsh_tavern: { openingSetup: { style: 'a' } },
    },
  }))
  host.addCard(CARD_B, wrap({
    name: '卡A',
    description: '新描述',
    alternate_greetings: ['你好', '新开场'],
    character_book: {
      name: '新书名',
      scan_depth: 4,
      entries: [
        { id: 1, comment: '同条多改', content: longRight, depth: 5, enabled: true },
        { id: 2, comment: '完全相同', content: '不变', depth: 1 },
        { id: 4, comment: '仅右有', content: '新增的正文', depth: 4 },
      ],
    },
    extensions: {
      regex_scripts: [
        { id: 'rx-1', scriptName: '去标签', findRegex: '/<b>/g', replaceString: 'B', disabled: true },
        { id: 'rx-same', scriptName: '相同正则', findRegex: '/x/', replaceString: 'y' },
        { id: 'rx-add', scriptName: '增正则', findRegex: '/add/', replaceString: 'A' },
      ],
      tavern_helper: {
        variables: { hp: 80, mp: 50 },
        scripts: [
          { id: 'sc-1', name: '主脚本', content: 'console.log(2)', enabled: false },
          { id: 'sc-same', name: '相同脚本', content: 'return 0' },
          { id: 'sc-add', name: '增脚本', content: 'added()' },
        ],
      },
      dsh_tavern: { openingSetup: { style: 'b' } },
    },
  }))

  await start()
  const res = await host.call('card-diff:compare-cards', { left: CARD_A, right: CARD_B })
  assert.equal(res.mode, 'fast')

  // 核心字段保持原有非聚合行，备选开场白纳入单条目聚合（相同开场白自动配对隐藏，仅右新增独立成卡片）
  const desc = res.changes.find(c => c.path === '/description')
  assert.ok(desc && !desc.aggregated && desc.group === 'core')
  const greet = res.changes.find(c => c.group === 'greetings')
  assert.ok(greet && greet.aggregated && greet.kind === 'added')

  // 世界书书级元数据保持原有行
  const bookName = res.changes.find(c => c.path === '/character_book/name')
  assert.ok(bookName && bookName.group === 'worldbook' && !bookName.aggregated)

  // tavern_helper.variables 与 dsh_tavern 保留在 extensions 组且非聚合
  const vars = res.changes.find(c => c.path === '/extensions/tavern_helper/variables/hp')
  assert.ok(vars && vars.group === 'extensions' && !vars.aggregated)
  assert.equal(vars.from.value, 100)
  assert.equal(vars.to.value, 80)
  const dsh = res.changes.find(c => c.path === '/extensions/dsh_tavern/openingSetup/style')
  assert.ok(dsh && dsh.group === 'extensions' && !dsh.aggregated)

  // 世界书、正则、脚本均按单条目聚合，完全相同的自动配对条目不生成差异行
  const wbRows = res.changes.filter(c => c.group === 'worldbook' && c.aggregated)
  assert.equal(wbRows.length, 3) // 1 paired(changed) + 1 removed + 1 added
  const wbPaired = wbRows.find(c => c.kind === 'changed')
  assert.equal(wbPaired.entry.titleFrom, '同条多改')
  assert.deepEqual(wbPaired.fields.map(f => f.relPath).sort(), ['/content', '/depth'])
  assert.ok(!wbRows.some(c => c.entry?.titleFrom === '完全相同'))

  const rxRows = res.changes.filter(c => c.group === 'regex' && c.aggregated)
  assert.equal(rxRows.length, 3)
  const rxPaired = rxRows.find(c => c.kind === 'changed')
  assert.equal(rxPaired.entry.titleFrom, '去标签')
  assert.deepEqual(rxPaired.fields.map(f => f.relPath).sort(), ['/disabled', '/findRegex', '/replaceString'])

  const scRows = res.changes.filter(c => c.group === 'scripts' && c.aggregated)
  assert.equal(scRows.length, 3)
  const scPaired = scRows.find(c => c.kind === 'changed')
  assert.equal(scPaired.entry.titleFrom, '主脚本')
  assert.deepEqual(scPaired.fields.map(f => f.relPath).sort(), ['/content', '/enabled'])

  // compare-cards-text 支持按 fieldPath 展开长文与单侧正文展开
  const contentField = wbPaired.fields.find(f => f.relPath === '/content')
  const windowed = await host.call('card-diff:compare-cards-text', {
    left: CARD_A, right: CARD_B, snapshot: res.snapshot, mode: 'fast',
    index: wbPaired.index, fieldPath: contentField.path, expand: false,
  })
  assert.equal(windowed.windowed, true)
  const full = await host.call('card-diff:compare-cards-text', {
    left: CARD_A, right: CARD_B, snapshot: res.snapshot, mode: 'fast',
    index: wbPaired.index, fieldPath: contentField.path, expand: true,
  })
  assert.equal(full.windowed, false)
  assert.ok(full.rows.some(r => r.text.includes('甲'.repeat(12_000))))

  const rxAdded = rxRows.find(c => c.kind === 'added')
  const addedView = await host.call('card-diff:compare-cards-text', {
    left: CARD_A, right: CARD_B, snapshot: res.snapshot, mode: 'fast',
    index: rxAdded.index, expand: true,
  })
  assert.equal(addedView.present.from, false)
  assert.equal(addedView.present.to, true)
  assert.ok(addedView.rows.some(r => r.text.includes('增正则')))
}))

test('切片1b：兼容 worldbook 对象映射、TavernHelper_scripts、extensions.scripts 且提取后不生成伪容器差异', withHost(async (host, { start }) => {
  host.addCard(CARD_A, wrap({
    name: '卡A',
    world_book: { entries: { k1: { uid: 'u1', comment: '书目1', content: 'A' } } },
    extensions: {
      TavernHelper_scripts: [
        { type: 'script', value: { id: 's1', name: '导出脚本', content: 'old' } },
      ],
    },
  }))
  host.addCard(CARD_B, wrap({
    name: '卡A',
    worldbook: { entries: { k9: { uid: 'u1', comment: '书目1', content: 'B' } } },
    extensions: {
      scripts: [
        { id: 's1', name: '导出脚本', content: 'new' },
      ],
    },
  }))
  await start()
  const res = await host.call('card-diff:compare-cards', { left: CARD_A, right: CARD_B })
  assert.equal(res.changes.filter(c => c.group === 'extensions').length, 0, '抽离 regex/scripts 后不应产生伪 /extensions 差异')
  const wb = res.changes.filter(c => c.group === 'worldbook' && c.aggregated)
  assert.equal(wb.length, 1)
  assert.equal(wb[0].kind, 'changed')
  assert.deepEqual(wb[0].fields.map(f => f.relPath), ['/content'])
  const sc = res.changes.filter(c => c.group === 'scripts' && c.aggregated)
  assert.equal(sc.length, 1)
  assert.equal(sc[0].kind, 'changed')
  assert.deepEqual(sc[0].fields.map(f => f.relPath), ['/content'])
}))

test('切片1c（审查回归）：TavernHelper_scripts 中的非脚本项保留在 extensions 组对比，不得静默丢失', withHost(async (host, { start }) => {
  host.addCard(CARD_A, wrap({
    name: '卡A',
    extensions: {
      TavernHelper_scripts: [
        { type: 'script', value: { id: 's1', name: '导出脚本', content: 'old' } },
        { type: 'folder', value: { id: 'f1', name: '目录A' } },
      ],
    },
  }))
  host.addCard(CARD_B, wrap({
    name: '卡B',
    extensions: {
      TavernHelper_scripts: [
        { type: 'script', value: { id: 's1', name: '导出脚本', content: 'new' } },
        { type: 'folder', value: { id: 'f1', name: '目录B' } },
      ],
    },
  }))
  await start()
  const res = await host.call('card-diff:compare-cards', { left: CARD_A, right: CARD_B })
  const sc = res.changes.filter(c => c.group === 'scripts' && c.aggregated)
  assert.equal(sc.length, 1)
  assert.equal(sc[0].entry.titleFrom, '导出脚本')
  const extChanges = res.changes.filter(c => c.group === 'extensions')
  assert.ok(extChanges.length >= 1, '非脚本元素必须在 extensions 组继续对比，不可静默丢弃')
  assert.ok(extChanges.some(c => c.path.startsWith('/extensions/TavernHelper_scripts') && JSON.stringify(c).includes('目录A') && JSON.stringify(c).includes('目录B')))
}))

test('切片2：快速模式不比正文；同名优先唯一ID再按顺序，跨名/空名仅配非纯数字唯一ID', withHost(async (host, { start }) => {
  host.addCard(CARD_A, wrap({
    name: '卡A',
    character_book: {
      entries: [
        { id: 10, comment: '甲', content: '完全不同A1' },
        { id: 99, comment: '甲', content: '重复ID第1条' },
        { id: 99, comment: '甲', content: '重复ID第2条' },
        { id: 2, comment: '甲', content: '完全不同A2' },
        { id: 'wb-hero', comment: '旧名英雄', content: '完全改写前的正文' },
        { id: 0, comment: '数字序号左', content: '一模一样的正文' },
        { id: 1, comment: '', content: '空名纯数字左' },
        { id: 'wb-unnamed', comment: '', content: '空名非纯数字' },
      ],
    },
    extensions: {
      regex_scripts: [
        { id: 'rx-keep', scriptName: '左名', findRegex: '/a/', replaceString: '1' },
        { id: '0', scriptName: '数字左', findRegex: '/same/', replaceString: 'same' },
      ],
      tavern_helper: {
        scripts: [
          { id: 'sc-keep', name: '脚本左', code: 'x = 1' },
          { id: 7, name: '数字脚本左', code: 'same()' },
        ],
      },
    },
  }))
  host.addCard(CARD_B, wrap({
    name: '卡B',
    character_book: {
      entries: [
        { id: 2, comment: '甲', content: '完全不同B2' },
        { id: 99, comment: '甲', content: '右重复1' },
        { id: 10, comment: '甲', content: '完全不同B1' },
        { id: 99, comment: '甲', content: '右重复2' },
        { id: 'wb-hero', comment: '新名英雄', content: '完全改写后的正文' },
        { id: 0, comment: '数字序号右', content: '一模一样的正文' },
        { id: 1, comment: '', content: '空名纯数字右' },
        { id: 'wb-unnamed', comment: '', content: '空名非纯数字改' },
      ],
    },
    extensions: {
      regex_scripts: [
        { id: 'rx-keep', scriptName: '右名', findRegex: '/b/', replaceString: '2' },
        { id: '0', scriptName: '数字右', findRegex: '/same/', replaceString: 'same' },
      ],
      tavern_helper: {
        scripts: [
          { id: 'sc-keep', name: '脚本右', code: 'x = 2' },
          { id: 7, name: '数字脚本右', code: 'same()' },
        ],
      },
    },
  }))

  await start()
  const res = await host.call('card-diff:compare-cards', { left: CARD_A, right: CARD_B })
  assert.equal(res.mode, 'fast')
  assert.equal(res.pairingMeta.hasUnpaired, true)

  const wb = res.changes.filter(c => c.group === 'worldbook' && c.aggregated)
  const jiaPairs = wb.filter(c => c.kind === 'changed' && c.entry.titleFrom === '甲')
  assert.equal(jiaPairs.length, 4)
  assert.deepEqual(
    jiaPairs.filter(c => c.entry.match === 'title-id').map(c => [c.entry.idFrom, c.entry.idTo]).sort(),
    [['10', '10'], ['2', '2']],
  )
  assert.deepEqual(
    jiaPairs.filter(c => c.entry.match === 'title-order').map(c => {
      const content = c.fields.find(f => f.relPath === '/content')
      return [content.from.value, content.to.value]
    }),
    [['重复ID第1条', '右重复1'], ['重复ID第2条', '右重复2']],
  )

  const crossNamed = wb.find(c => c.kind === 'changed' && c.entry.idFrom === 'wb-hero')
  assert.ok(crossNamed && crossNamed.entry.match === 'id')
  assert.equal(crossNamed.entry.titleFrom, '旧名英雄')
  assert.equal(crossNamed.entry.titleTo, '新名英雄')
  assert.equal(crossNamed.entry.diffRatio, null)

  const crossUnnamed = wb.find(c => c.kind === 'changed' && c.entry.idFrom === 'wb-unnamed')
  assert.ok(crossUnnamed && crossUnnamed.entry.match === 'id')

  // 纯数字唯一 ID（0 / 1 / 7）绝不跨名或空名配对
  const wbUnpaired = wb.filter(c => c.kind === 'added' || c.kind === 'removed')
  assert.deepEqual(wbUnpaired.map(c => [c.kind, c.entry.idFrom || c.entry.idTo]).sort(),
    [['added', '0'], ['added', '1'], ['removed', '0'], ['removed', '1']])

  const rx = res.changes.filter(c => c.group === 'regex' && c.aggregated)
  assert.equal(rx.find(c => c.kind === 'changed').entry.idFrom, 'rx-keep')
  assert.deepEqual(rx.filter(c => c.kind !== 'changed').map(c => c.kind).sort(), ['added', 'removed'])

  const sc = res.changes.filter(c => c.group === 'scripts' && c.aggregated)
  assert.equal(sc.find(c => c.kind === 'changed').entry.idFrom, 'sc-keep')
  assert.deepEqual(sc.filter(c => c.kind !== 'changed').map(c => c.kind).sort(), ['added', 'removed'])
}))

test('切片3：智能模式按多阶段内容比对（世界书/正则/脚本）并输出差异百分比参考', withHost(async (host, { start }) => {
  const baseBody = '这是一段足够长的核心设定正文用于测试编辑距离比例计算和保守一对一配对算法'
  const nearBody = '这是一段足够长的核心设定正文用于测试编辑距离比例计算以及保守一对一配对算法' // 小幅改写，distance << 1/3
  host.addCard(CARD_A, wrap({
    name: '卡A',
    character_book: {
      entries: [
        { id: 1, comment: '唯一标题', content: '完全重写前的内容AAA', depth: 1 },
        { id: 2, comment: '重复标题', content: '重复内容' },
        { id: 10, comment: '重复标题', content: '重复内容' },
        { id: 3, comment: '左改名条目', content: baseBody },
        { id: 4, comment: '无关左', content: '完全无关的左侧条目内容一二三四五' },
      ],
    },
    extensions: {
      regex_scripts: [
        { id: '1', scriptName: '旧正则名', findRegex: '/pattern_alpha_beta_gamma_delta/g', replaceString: 'replacement_123456' },
      ],
      tavern_helper: {
        scripts: [
          { id: '1', name: '旧脚本名', content: 'function syncCardStatus(state) { return state.hp + state.mp + 100 }' },
        ],
      },
    },
  }))
  host.addCard(CARD_B, wrap({
    name: '卡B',
    character_book: {
      entries: [
        { id: 1, comment: '唯一标题', content: '完全重写后的内容BBB', depth: 2 },
        { id: 40, comment: '重复标题', content: '重复内容', depth: 9 },
        { id: 30, comment: '重复标题', content: '重复内容' },
        { id: 5, comment: '右改名条目', content: nearBody },
        { id: 6, comment: '无关右', content: '风马牛不相及的右侧文字甲乙丙丁' },
      ],
    },
    extensions: {
      regex_scripts: [
        { id: '99', scriptName: '新正则名', findRegex: '/pattern_alpha_beta_gamma_omega/g', replaceString: 'replacement_123456' },
      ],
      tavern_helper: {
        scripts: [
          { id: '99', name: '新脚本名', content: 'function syncCardStatus(state) { return state.hp + state.mp + 200 }' },
        ],
      },
    },
  }))

  await start()
  const res = await host.call('card-diff:compare-cards', { left: CARD_A, right: CARD_B, mode: 'smart' })
  assert.equal(res.mode, 'smart')
  assert.equal(res.pairingMeta.budgetSkipped, false)

  const wb = res.changes.filter(c => c.group === 'worldbook' && c.aggregated)
  const uniqueTitle = wb.find(c => c.entry.titleFrom === '唯一标题')
  assert.equal(uniqueTitle.kind, 'changed')
  assert.equal(uniqueTitle.entry.match, 'title')
  assert.ok(typeof uniqueTitle.entry.diffRatio === 'number' && uniqueTitle.entry.diffRatio > 0)

  // 同名同正文按唯一 ID 排序配对：(2, 30) 与 (10, 40)；均含 /id 变化，仅 (10, 40) 含 /depth 变化
  const dupChanged = wb.filter(c => c.kind === 'changed' && c.entry.titleFrom === '重复标题')
  assert.equal(dupChanged.length, 2)
  assert.deepEqual(dupChanged.map(c => [c.entry.idFrom, c.entry.idTo]).sort(), [['10', '40'], ['2', '30']])
  const pair2 = dupChanged.find(c => c.entry.idFrom === '2')
  const pair10 = dupChanged.find(c => c.entry.idFrom === '10')
  assert.deepEqual(pair2.fields.map(f => f.relPath), ['/id'])
  assert.deepEqual(pair10.fields.map(f => f.relPath).sort(), ['/depth', '/id'])
  assert.equal(pair2.entry.diffRatio, 0)
  assert.equal(pair10.entry.diffRatio, 0)

  // 跨名内容近似配对
  const fuzzyWb = wb.find(c => c.kind === 'changed' && c.entry.titleFrom === '左改名条目')
  assert.ok(fuzzyWb)
  assert.equal(fuzzyWb.entry.titleTo, '右改名条目')
  assert.equal(fuzzyWb.entry.match, 'content')
  assert.ok(fuzzyWb.entry.diffRatio > 0 && fuzzyWb.entry.diffRatio <= 1 / 3)

  // 无关条目不强配
  assert.ok(wb.some(c => c.kind === 'removed' && c.entry.titleFrom === '无关左'))
  assert.ok(wb.some(c => c.kind === 'added' && c.entry.titleTo === '无关右'))

  // 正则与脚本同样按核心正文近似跨名配对
  const rx = res.changes.filter(c => c.group === 'regex' && c.aggregated)
  assert.equal(rx.length, 1)
  assert.equal(rx[0].kind, 'changed')
  assert.equal(rx[0].entry.match, 'content')
  assert.ok(rx[0].entry.diffRatio > 0 && rx[0].entry.diffRatio <= 1 / 3)

  const sc = res.changes.filter(c => c.group === 'scripts' && c.aggregated)
  assert.equal(sc.length, 1)
  assert.equal(sc[0].kind, 'changed')
  assert.equal(sc[0].entry.match, 'content')
  assert.ok(sc[0].entry.diffRatio > 0 && sc[0].entry.diffRatio <= 1 / 3)
}))

test('切片3d（审查回归）：智能模式严格遵循 4 阶段顺序，不混入同名 ID 优先或跨名非数字 ID 强配', withHost(async (host, { start }) => {
  host.addCard(CARD_A, wrap({
    name: '卡A',
    character_book: {
      entries: [
        { id: 1, comment: '同名互换组', content: '甲核心段落一二三四五六七八九十' },
        { id: 2, comment: '同名互换组', content: '乙核心段落一二三四五六七八九十' },
        { id: 'ext-x1', comment: '左旧名', content: '左侧完全无关的正文内容AAAAAAA' },
      ],
    },
  }))
  host.addCard(CARD_B, wrap({
    name: '卡B',
    character_book: {
      entries: [
        { id: 1, comment: '同名互换组', content: '乙核心段落一二三四五六七八九十' },
        { id: 2, comment: '同名互换组', content: '甲核心段落一二三四五六七八九十' },
        { id: 'ext-x1', comment: '右新名', content: '右侧风马牛不相及的文字ZZZZZZZ' },
      ],
    },
  }))
  await start()
  const smart = await host.call('card-diff:compare-cards', { left: CARD_A, right: CARD_B, mode: 'smart' })
  const wb = smart.changes.filter(c => c.group === 'worldbook' && c.aggregated)

  // 同名互换组应按「同名同文」匹配（(1,2) 与 (2,1)），而非被 title-id 错配为 (1,1) 与 (2,2)
  const swapped = wb.filter(c => c.kind === 'changed' && c.entry.titleFrom === '同名互换组')
  assert.deepEqual(swapped.map(c => [c.entry.idFrom, c.entry.idTo]).sort(), [['1', '2'], ['2', '1']])

  // 跨名不同内容的非纯数字 ID（ext-x1）在智能模式下不强配，归为单侧 removed / added
  assert.ok(wb.some(c => c.kind === 'removed' && c.entry.idFrom === 'ext-x1'))
  assert.ok(wb.some(c => c.kind === 'added' && c.entry.idTo === 'ext-x1'))
}))

test('切片3b：智能模式规模超 20,000 对或超预算跳过内容比对时在元信息如实提示', withHost(async (host, { start }) => {
  // 150 x 150 = 22,500 > 20,000
  const makeEntries = (prefix, count) => Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    comment: prefix + '-' + i,
    content: '正文-' + prefix + '-' + i,
  }))
  host.addCard(CARD_A, wrap({ name: '大卡A', character_book: { entries: makeEntries('L', 150) } }))
  host.addCard(CARD_B, wrap({ name: '大卡B', character_book: { entries: makeEntries('R', 150) } }))
  await start()
  const res = await host.call('card-diff:compare-cards', { left: CARD_A, right: CARD_B, mode: 'smart' })
  assert.equal(res.pairingMeta.budgetSkipped, true)
  assert.equal(res.pairingMeta.groups.worldbook.budgetSkipped, true)
  assert.ok(res.pairingMeta.budgetReasons.length >= 1)
  assert.equal(res.pairingMeta.hasUnpaired, true)
}))

test('切片3c：智能模式格子预算耗尽时如实提示 budgetSkipped 且不从局部猜测配对', withHost(async (host, { start }) => {
  // 构造共享同一批 80 个短句（单字与双字频次高度一致，无法仅凭词袋下界跳过、必须进入序列对齐精算）但全局顺序重排（真实差异 > 1/3）的多条长条目，验证高密度精算耗尽预算时如实熔断且不局部瞎配
  const sentences = Array.from({ length: 80 }, (_, idx) => `句子编号${String(idx).padStart(2, '0')}描述大陆风物与编年纪事条目`)
  const permute = (step, offset) => Array.from({ length: 80 }, (_, idx) => sentences[(idx * step + offset) % 80]).join('')
  const leftSteps = [1, 3, 7, 9, 11, 13, 17]
  const rightSteps = [19, 21, 23, 27, 29, 31, 33]
  host.addCard(CARD_A, wrap({
    name: '长正文A',
    character_book: { entries: leftSteps.map((st, i) => ({ id: i + 1, comment: 'L-' + i, content: permute(st, i * 11) })) },
  }))
  host.addCard(CARD_B, wrap({
    name: '长正文B',
    character_book: { entries: rightSteps.map((st, i) => ({ id: i + 1, comment: 'R-' + i, content: permute(st, i * 7 + 5) })) },
  }))
  await start()
  const res = await host.call('card-diff:compare-cards', { left: CARD_A, right: CARD_B, mode: 'smart' })
  assert.equal(res.pairingMeta.budgetSkipped, true)
  assert.equal(res.pairingMeta.groups.worldbook.budgetSkipped, true)
  assert.ok(res.pairingMeta.budgetReasons.some(r => r.includes('计算预算')))
  assert.equal(res.pairingMeta.groups.worldbook.paired, 0)
  assert.equal(res.pairingMeta.groups.worldbook.added, 7)
  assert.equal(res.pairingMeta.groups.worldbook.removed, 7)
}))

test('切片3e（长文特征预筛与词块精算升级）：多条数千字长世界书与长脚本跨名改写时无需超预算即可精准配对', withHost(async (host, { start }) => {
  // 构造 12 x 12 条约 4,200 字的长世界书与 4 x 4 条约 3,600 字符的长脚本：
  // 长度均相近（无法仅靠长度差筛除），其中世界书含 3 对跨名改写（约 18% 内容变化）、9x9 对不同主题正文；脚本含 2 对跨名改写、2x2 对不同实现长脚本。
  const templates = [
    (idx, theme, w0, w1, w2) => `〔卷${idx + 1}·${theme}〕据${w0}档案载，${w1}沿线共设${idx * 5 + 2}处观测桩，专司${w2}流转、文书勘合与季风预警。`,
    (idx, theme, w0, w1, w2) => `《${theme}实录·第${idx + 1}则》每逢朔望之夜，${w0}必携${w1}巡行内城，查验${w2}损耗并登记入册备查。`,
    (idx, theme, w0, w1, w2) => `【${theme}条陈#${idx + 1}】凡持${w0}信物入关者，须先赴${w1}核验印信，再凭${w2}支取沿途补给口粮。`,
    (idx, theme, w0, w1, w2) => `（${theme}志异·其${idx + 1}）古传${w0}沉眠于${w1}地脉之下，唯有鸣响${w2}方可短暂开启下层通道。`,
  ]
  const buildParagraphs = (theme, vocab, tplIdx, count, tweak = -1) => Array.from({ length: count }, (_, idx) => {
    const w0 = vocab[(idx * 3) % vocab.length]
    const w1 = vocab[(idx * 3 + 1) % vocab.length]
    const w2 = vocab[(idx * 3 + 2) % vocab.length]
    if (tweak >= 0 && idx % 6 === tweak) {
      return `〔二版校订·${idx}〕${theme}新编志：${w2}与${w0}在第三纪重定边界，驻防改为第${idx * 7 + 3}卫戍序列并重算${w1}配额。`
    }
    return templates[(tplIdx + idx) % templates.length](idx, theme, w0, w1, w2)
  }).join('\n')

  const themesShared = [
    ['北境霜铁要塞', ['寒铁城墙', '冰川烽火', '重甲战熊', '冻土粮窖', '符文弩炮'], 0],
    ['星陨潮汐群岛', ['珊瑚航标', '漩涡海图', '珍珠税关', '龙骨帆船', '潮汐神庙'], 1],
    ['烬灰地下书库', ['羊皮残卷', '黑曜石碑', '静音提灯', '禁忌封印', '抄本长廊'], 2],
  ]
  const themesLeftOnly = [
    ['青铜钟楼行会', ['齿轮擒纵', '报时铜钟', '发条工匠', '蒸汽摆锤', '校准星盘'], 0],
    ['白银渡鸦旅团', ['羽饰披风', '密信暗语', '边境哨卡', '夜行驿马', '悬赏木牌'], 1],
    ['赤砂商队驿站', ['骆驼铃铎', '绿洲水井', '香料驮袋', '沙暴罗盘', '关税泥板'], 2],
    ['黑曜石矿脉志', ['深井吊笼', '熔岩晶簇', '矿工号子', '淬火砧台', '矿道支柱'], 3],
    ['迷雾沼泽草药', ['荧光孢子', '毒腺蒸馏', '腐殖泥炭', '解毒坩埚', '藤蔓浮桥'], 0],
    ['苍穹浮空船坞', ['浮石核心', '气囊索具', '风向舵轮', '云海锚链', '甲板信号'], 1],
    ['幽影刺客信条', ['淬毒短匕', '屋脊钩爪', '伪装面具', '熄灯口令', '暗巷据点'], 2],
    ['黄金麦田历法', ['春耕犁铧', '灌溉水车', '谷仓丰碑', '秋收祭坛', '磨坊风翼'], 3],
    ['深渊裂隙观测', ['虚空棱镜', '引力摆线', '以太波谱', '裂隙锚钉', '污染读数'], 0],
  ]
  const themesRightOnly = [
    ['翡翠梦境林地', ['古树年轮', '萤火小径', '鹿角祭司', '晨露圣杯', '树冠吊屋'], 1],
    ['紫晶炼金工坊', ['曲颈烧瓶', '水银天平', '贤者硫磺', '恒温炉膛', '秘银导管'], 2],
    ['寒鸦海盗法典', ['黑旗盟誓', '战利分赃', '朗姆酒桶', '跳帮抓钩', '骷髅暗礁'], 3],
    ['烈阳圣殿骑士', ['圣光战锤', '纯白圣契', '晨祷赞歌', '荣耀盾徽', '净化圣火'], 0],
    ['永夜血族谱系', ['绯红酒爵', '古堡棺椁', '蝙蝠纹章', '月蚀契约', '荆棘玫瑰'], 1],
    ['雷鸣锻造山谷', ['引雷铁塔', '雷霆战斧', '磁暴矿石', '矮人风箱', '精钢锭模'], 2],
    ['琉璃幻境迷宫', ['折光镜面', '倒悬阶梯', '幻影守卫', '棱彩回廊', '记忆沙漏'], 3],
    ['枯骨荒原游牧', ['兽骨图腾', '毡帐营火', '猎鹰皮套', '风干肉脯', '迁徙辙印'], 0],
    ['珊瑚海底王庭', ['人鱼竖琴', '深海夜明', '贝壳王座', '暗流骑士', '鲸歌回响'], 1],
  ]

  const leftWb = [
    ...themesShared.map(([t, v, tp], i) => ({ id: i + 1, comment: `旧设定·${t}`, content: buildParagraphs(t, v, tp, 80, -1), depth: 2 })),
    ...themesLeftOnly.map(([t, v, tp], i) => ({ id: 20 + i, comment: `左独有·${t}`, content: buildParagraphs(t, v, tp, 80, -1) })),
  ]
  const rightWb = [
    ...themesShared.map(([t, v, tp], i) => ({ id: 100 + i, comment: `重构卷·${t}（二版）`, content: buildParagraphs(t, v, tp, 80, i % 3), depth: 4 })),
    ...themesRightOnly.map(([t, v, tp], i) => ({ id: 200 + i, comment: `右独有·${t}`, content: buildParagraphs(t, v, tp, 80, -1) })),
  ]
  assert.ok(leftWb[0].content.length > 4000 && rightWb[0].content.length > 4000)

  const buildScript = (modName, op, field, count, mutated = false) => Array.from({ length: count }, (_, idx) => (
    mutated && idx % 7 === 0
      ? `export function ${modName}_patch_${idx}(state) { const updated_${field} = ${op}(state.${field}, ${idx + 5}); return { synced: true, updated_${field} }; }`
      : `export function ${modName}_handle_${idx}(state) { const ${field}_${idx} = ${op}(state.${field}, ${idx + 1}); return { ready: true, ${field}_${idx} }; }`
  )).join('\n')

  const leftScripts = [
    { id: 's1', name: '旧状态栏渲染器', content: buildScript('hudRender', 'formatBadge', 'avatarFrame', 42, false) },
    { id: 's2', name: '旧战斗结算引擎', content: buildScript('combatCalc', 'computeCrit', 'armorPierce', 42, false) },
    { id: 's3', name: '左侧背包系统', content: buildScript('inventoryGrid', 'stackSlot', 'itemWeight', 42, false) },
    { id: 's4', name: '左侧好感日历', content: buildScript('affectionCalendar', 'tickSolar', 'bondLevel', 42, false) },
  ]
  const rightScripts = [
    { id: 's91', name: '状态栏渲染器 v2', content: buildScript('hudRender', 'formatBadge', 'avatarFrame', 42, true) },
    { id: 's92', name: '战斗伤害引擎 v2', content: buildScript('combatCalc', 'computeCrit', 'armorPierce', 42, true) },
    { id: 's93', name: '右侧地图寻路', content: buildScript('astarPathfinder', 'expandNode', 'waypointCost', 42, false) },
    { id: 's94', name: '右侧天气粒子', content: buildScript('weatherEmitter', 'spawnDroplet', 'windVelocity', 42, false) },
  ]
  assert.ok(leftScripts[0].content.length > 3500)

  host.addCard(CARD_A, wrap({
    name: '长文卡A',
    character_book: { entries: leftWb },
    extensions: { tavern_helper: { scripts: leftScripts } },
  }))
  host.addCard(CARD_B, wrap({
    name: '长文卡B',
    character_book: { entries: rightWb },
    extensions: { tavern_helper: { scripts: rightScripts } },
  }))

  await start()
  const res = await host.call('card-diff:compare-cards', { left: CARD_A, right: CARD_B, mode: 'smart' })
  assert.equal(res.pairingMeta.budgetSkipped, false, '特征预筛与词块精算下，常规数千字长世界书与长脚本不应超预算')
  assert.equal(res.pairingMeta.groups.worldbook.paired, 3)
  assert.equal(res.pairingMeta.groups.worldbook.removed, 9)
  assert.equal(res.pairingMeta.groups.worldbook.added, 9)
  assert.equal(res.pairingMeta.groups.scripts.paired, 2)
  assert.equal(res.pairingMeta.groups.scripts.removed, 2)
  assert.equal(res.pairingMeta.groups.scripts.added, 2)

  const wbChanged = res.changes.filter(c => c.group === 'worldbook' && c.kind === 'changed')
  assert.equal(wbChanged.length, 3)
  for (const row of wbChanged) {
    assert.equal(row.entry.match, 'content')
    assert.ok(row.entry.diffRatio > 0 && row.entry.diffRatio <= 1 / 3)
  }

  // 验证快速模式 + 剩余未配对智能补配同样零超预算精准配对
  const filled = await host.call('card-diff:compare-cards', {
    left: CARD_A, right: CARD_B, mode: 'fast', fillRemaining: true,
  })
  assert.equal(filled.pairingMeta.budgetSkipped, false)
  assert.equal(filled.pairingMeta.groups.worldbook.paired, 3)
  assert.equal(filled.pairingMeta.groups.scripts.paired, 2)
}))

test('切片4：仅对剩余未配对条目智能配对（fillRemaining）保留快速模式已有配对不重算，且支持分页与文本展开', withHost(async (host, { start }) => {
  const bodyA = '快速补配测试用的核心正文段落一二三四五六七八九十甲乙丙丁'
  const bodyB = '快速补配测试用的核心正文段落一二三四五六七八九十甲乙丙戊'
  host.addCard(CARD_A, wrap({
    name: '卡A',
    character_book: {
      entries: [
        { id: 1, comment: '同名锁定', content: '左侧完全不同的长正文AAAAAAAAAAAA' },
        { id: 2, comment: '左改名世界书', content: bodyA },
      ],
    },
    extensions: {
      tavern_helper: {
        scripts: [
          { id: 1, name: '左脚本旧名', content: 'function runCore() { return 42 }', enabled: true },
        ],
      },
    },
  }))
  host.addCard(CARD_B, wrap({
    name: '卡B',
    character_book: {
      entries: [
        { id: 1, comment: '同名锁定', content: '右侧完全不同的长正文ZZZZZZZZZZZZ' },
        { id: 9, comment: '右改名世界书', content: bodyB },
      ],
    },
    extensions: {
      tavern_helper: {
        scripts: [
          { id: 9, name: '右脚本新名', content: 'function runCore() { return 42 }', enabled: false },
        ],
      },
    },
  }))

  await start()
  const fast = await host.call('card-diff:compare-cards', { left: CARD_A, right: CARD_B, mode: 'fast' })
  assert.equal(fast.pairingMeta.hasUnpaired, true)
  assert.equal(fast.pairingMeta.groups.worldbook.added, 1)
  assert.equal(fast.pairingMeta.groups.worldbook.removed, 1)

  const filled = await host.call('card-diff:compare-cards', {
    left: CARD_A, right: CARD_B, mode: 'fast', fillRemaining: true, snapshot: fast.snapshot,
  })
  assert.equal(filled.mode, 'fast')
  assert.equal(filled.fillRemaining, true)
  assert.equal(filled.pairingMeta.hasUnpaired, false)

  const locked = filled.changes.find(c => c.group === 'worldbook' && c.entry.titleFrom === '同名锁定')
  assert.equal(locked.kind, 'changed')
  assert.equal(locked.entry.match, 'title-id')
  assert.equal(locked.entry.diffRatio, null, '快速模式已有配对不重算 diffRatio')

  const filledWb = filled.changes.find(c => c.group === 'worldbook' && c.entry.titleFrom === '左改名世界书')
  assert.ok(filledWb && filledWb.kind === 'changed')
  assert.equal(filledWb.entry.titleTo, '右改名世界书')
  assert.equal(filledWb.entry.match, 'content')
  assert.ok(filledWb.entry.diffRatio > 0 && filledWb.entry.diffRatio <= 1 / 3)

  const filledSc = filled.changes.find(c => c.group === 'scripts' && c.entry.titleFrom === '左脚本旧名')
  assert.ok(filledSc && filledSc.kind === 'changed')
  assert.equal(filledSc.entry.match, 'content')
  assert.equal(filledSc.entry.diffRatio, 0)

  // 分页与 compare-cards-text 参数一致
  const page1 = await host.call('card-diff:compare-cards', {
    left: CARD_A, right: CARD_B, mode: 'fast', fillRemaining: true, snapshot: filled.snapshot, offset: 0, maxChanges: 1,
  })
  const page2 = await host.call('card-diff:compare-cards', {
    left: CARD_A, right: CARD_B, mode: 'fast', fillRemaining: true, snapshot: filled.snapshot, offset: page1.nextOffset, maxChanges: 10,
  })
  assert.equal(page1.changes.length + page2.changes.length, filled.total)

  const text = await host.call('card-diff:compare-cards-text', {
    left: CARD_A, right: CARD_B, snapshot: filled.snapshot, mode: 'fast', fillRemaining: true,
    index: filledWb.index, fieldPath: '/content',
  })
  assert.ok(text.rows.some(r => r.text.includes('甲乙丙丁') || r.text.includes('甲乙丙戊')))
}))

test('切片5（UI）：模式切换、聚合条目子字段展开/长文续读、剩余条目智能补配、超预算提示且零写入', withHost(async (host, { start }) => {
  const longA = '左长正文' + '甲'.repeat(12_000) + '尾左'
  const longB = '右长正文' + '乙'.repeat(12_000) + '尾右'
  const nearA = '用于快速补配和智能模式展示差异百分比的核心段落一二三四五六七八'
  const nearB = '用于快速补配和智能模式展示差异百分比的核心段落一二三四五六九八'
  host.addCard(CARD_A, wrap({
    name: '卡A',
    character_book: {
      entries: [
        { id: 1, comment: '同ID条', content: longA, depth: 1 },
        { id: 2, comment: '左改名补配', content: nearA },
      ],
    },
    extensions: {
      regex_scripts: [{ id: 'r1', scriptName: '正则一', findRegex: '/a/', replaceString: 'b' }],
      tavern_helper: { scripts: [{ id: 's1', name: '脚本一', content: 'old()' }] },
    },
  }))
  host.addCard(CARD_B, wrap({
    name: '卡B',
    character_book: {
      entries: [
        { id: 1, comment: '同ID条', content: longB, depth: 2 },
        { id: 9, comment: '右改名补配', content: nearB },
      ],
    },
    extensions: {
      regex_scripts: [{ id: 'r1', scriptName: '正则一', findRegex: '/a/', replaceString: 'c' }],
      tavern_helper: { scripts: [{ id: 's1', name: '脚本一', content: 'new()' }] },
    },
  }))
  await start()

  const fake = createReact()
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try { await import(pathToFileURL(path.resolve('lib/client.js')).href + '?slice5=' + Date.now()) }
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

    let tree = await render()
    const fastBtn = btn(tree, '快速模式')
    const smartBtn = btn(tree, '智能模式')
    assert.ok(fastBtn && smartBtn)
    assert.equal(fastBtn.props['aria-pressed'], true)
    assert.equal(smartBtn.props['aria-pressed'], false)

    // 选卡 select 下标仍为 0 和 1
    selects(tree)[0].props.onChange({ target: { value: CARD_A } })
    tree = await render()
    selects(tree)[1].props.onChange({ target: { value: CARD_B } })
    tree = await render()
    calls.length = 0

    // 快速模式加载
    btn(tree, '比较工作版').props.onClick()
    tree = await render()
    assert.equal(calls[0][0], 'card-diff:compare-cards')
    assert.equal(calls[0][1].mode, 'fast')
    assert.match(textOfTree(tree), /同名·ID一致/)
    assert.match(textOfTree(tree), /未配对/)

    // 展开聚合条目并按 fieldPath 展开长文子字段
    const aggRow = flatten(tree).find(n => n?.type === 'details' && textOfTree(n).includes('同ID条'))
    assert.ok(aggRow)
    aggRow.props.onToggle({ currentTarget: { open: true } })
    tree = await render()
    const openedAggRow = flatten(tree).find(n => n?.type === 'details' && textOfTree(n).includes('同ID条'))
    const contentSub = flatten(openedAggRow).find(n => n?.type === 'details' && textOfTree(n.children?.[0]).includes('/content'))
    assert.ok(contentSub)
    contentSub.props.onToggle({ currentTarget: { open: true } })
    tree = await render()
    assert.equal(calls.at(-1)[0], 'card-diff:compare-cards-text')
    assert.equal(calls.at(-1)[1].fieldPath, '/character_book/entries/0/content')
    assert.ok(btn(tree, '展开全文'))
    btn(tree, '展开全文').props.onClick()
    tree = await render()
    assert.ok(textOfTree(tree).includes('甲'.repeat(12_000)))

    // 存在未配对条目时显示「对剩余未配对条目智能配对」
    const fillBtn = btn(tree, '对剩余未配对条目智能配对')
    assert.ok(fillBtn)
    fillBtn.props.onClick()
    tree = await render()
    const fillCall = calls.findLast(([name]) => name === 'card-diff:compare-cards')
    assert.equal(fillCall[1].mode, 'fast')
    assert.equal(fillCall[1].fillRemaining, true)
    assert.match(textOfTree(tree), /差异约 \d+%/)
    assert.ok(!btn(tree, '对剩余未配对条目智能配对'), '补配完成且无未配对项后不再显示补配按钮')

    // 切到智能模式并对比另一组超规模卡，验证超预算提示
    const bigEntries = prefix => Array.from({ length: 150 }, (_, i) => ({
      id: i + 1, comment: prefix + '-' + i, content: prefix + '-' + i,
    }))
    await host.diskField(CARD_A, '/data/character_book/entries', bigEntries('L'))
    await host.diskField(CARD_B, '/data/character_book/entries', bigEntries('R'))
    btn(tree, '智能模式').props.onClick()
    tree = await render()
    assert.equal(btn(tree, '智能模式').props['aria-pressed'], true)
    btn(tree, '比较工作版').props.onClick()
    tree = await render()
    assert.match(textOfTree(tree), /20,000|预算|跳过/)

    assert.deepEqual(new Set(host.calls), new Set(['listCards', 'cardRevision', 'readCardRaw']))
  } finally {
    fake.unmount()
  }
}))



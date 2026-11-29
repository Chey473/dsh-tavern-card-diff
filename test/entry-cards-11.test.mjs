// 票 11 验收测试：历史与对比的条目变更卡片化及全面去裸 JSON 展示（故事 33–36, 39–40）
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createFakeHost } from './fake-tavern.mjs'
import { createReact, textOfTree, buttonsOf, labelOf, flatten } from './fake-react.mjs'
import { apply as pluginApply } from '../lib/index.mjs'
import { shardOf } from '../lib/store.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CARD_A = '/cards/alice.json'
const CARD_B = '/cards/bob.json'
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

test('切片 1：单卡历史与同卡对比将世界书、正则、脚本、备选开场白聚合成条目变更卡片（含开场白移位微调配对与纯移动轻量化），且普通数组与整块扩展对象拆解可读结构', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'card-diff-11-s1-'))
  try {
    const host = createFakeHost({ dir })
    host.addCard(CARD_A, wrap({
      name: '艾莉丝',
      description: '初始描述',
      tags: ['奇幻', '学院', '日常'],
      alternate_greetings: [
        '第一幕：清晨的钟声敲响。\n艾莉丝推开图书馆沉重的橡木门，阳光洒在书桌上，她微笑着向你招手问早。',
        '第二幕：雨夜的壁炉旁。\n窗外雷声轰鸣，火光映照着她专注翻阅古籍的侧脸。',
      ],
      character_book: {
        entries: [
          { uid: 101, comment: '白塔图书馆', keys: ['白塔', '图书馆'], content: '王都最古老的魔法藏书阁。', enabled: true, insertion_order: 10 },
          { uid: 102, comment: '', keys: ['禁书区'], content: '地下三层的封印走廊。', enabled: true, insertion_order: 20 },
        ],
      },
      extensions: {
        regex_scripts: [
          { id: 'rx-1', scriptName: '状态栏美化', findRegex: '<status>([\\s\\S]*?)</status>', replaceString: '【状态】$1', disabled: false },
        ],
        tavern_helper: {
          scripts: [
            { id: 'sc-1', name: '初始化变量', content: 'initVars({ hp: 100 })', enabled: true },
          ],
        },
      },
    }))

    const ctx = await startPlugin(host)
    try {
      // 在一次合并窗口中同时触发：
      // 1. 世界书：修改 uid=101 的多个字段（content + keys）、纯移动 uid=102（与新增条目重排）、新增 uid=103、删除？我们先测改多属性 + 新增无名世界书 + 删除或重排
      // 2. 正则：新增无名称正则（回退查找规则）+ 修改已有正则多字段
      // 3. 脚本：修改脚本代码与名称
      // 4. 备选开场白：对调顺序并微调原 #1（移到 #2），原 #2 纯移到 #1，新增 #3
      // 5. 普通数组 /tags 增删与重排，以及整块新增非集合扩展对象 /extensions/custom_theme
      await host.mutate(CARD_A, json => {
        json.data.tags = ['日常', '奇幻', '悬疑']
        json.data.alternate_greetings = [
          '第二幕：雨夜的壁炉旁。\n窗外雷声轰鸣，火光映照着她专注翻阅古籍的侧脸。',
          '第一幕：清晨的钟声敲响。\n艾莉丝推开图书馆沉重的橡木门，晨光洒满长桌，她合上笔记向你微笑问早。',
          '第三幕：星象台的午夜。\n漫天星辰倒映在观测镜中。',
        ]
        json.data.character_book.entries = [
          { uid: 102, comment: '', keys: ['禁书区'], content: '地下三层的封印走廊。', enabled: true, insertion_order: 20 },
          { uid: 101, comment: '白塔大图书馆', keys: ['白塔', '图书馆', '藏书阁'], content: '王都最古老的皇家魔法藏书阁。', enabled: true, insertion_order: 10 },
          { uid: 103, comment: '', keys: ['星盘'], content: '用于推演魔力潮汐的古代仪器。', enabled: false, insertion_order: 30 },
        ]
        json.data.extensions.regex_scripts = [
          { id: 'rx-1', scriptName: '状态栏折叠', findRegex: '<status>([\\s\\S]*?)</status>', replaceString: '〖状态栏〗$1', disabled: false },
          { id: 'rx-2', scriptName: '', findRegex: '\\[thinking\\][\\s\\S]*?\\[/thinking\\]', replaceString: '', disabled: true },
        ]
        json.data.extensions.tavern_helper.scripts = [
          { id: 'sc-1', name: '初始化角色变量', content: 'initVars({ hp: 120, mp: 50 })', enabled: true },
        ]
        json.data.extensions.custom_theme = { accent: '#8a5a3c', compact: true }
      })
      await wait(80)

      const timeline = await host.call('card-diff:timeline', { card: CARD_A })
      assert.equal(timeline.entries.length, 1)
      const entry = timeline.entries[0]
      // 原始 entry.changes 仍保持向后兼容结构，同时附加可读投影 entryCards
      assert.ok(Array.isArray(entry.changes), '保留原始 entry.changes 兼容旧契约')
      assert.ok(Array.isArray(entry.entryCards) && entry.entryCards.length > 0, '必须提供聚合后的可读 entryCards 投影')

      // 1) 世界书聚合卡片验证
      const wbCards = entry.entryCards.filter(c => c.group === 'worldbook' && c.aggregated)
      const wb101 = wbCards.find(c => c.entry?.idTo === '101' || c.entry?.idFrom === '101')
      assert.ok(wb101, 'uid=101 应聚合为单张世界书变更卡片')
      assert.equal(wb101.kind, 'changed')
      assert.equal(wb101.entry.titleTo, '白塔大图书馆')
      assert.ok(wb101.fields.length >= 3, '同条目多处修改（comment/keys/content）应合并在同一卡片的 fields 内')

      const wb103 = wbCards.find(c => c.entry?.idTo === '103')
      assert.ok(wb103, '新增 uid=103 应为单张新增世界书卡片')
      assert.equal(wb103.kind, 'added')
      assert.match(wb103.entry.hintTo, /触发词.*星盘/, '无名称世界书回退首个触发词提示')
      assert.ok(wb103.fields.some(f => /星盘/.test(String(f.to?.value || '')) && !/^\[/.test(String(f.to?.value || ''))), '触发词应格式化为可读词表而非裸 JSON 数组')
      assert.ok(wb103.fields.some(f => f.relPath === '/content' && f.to?.value === '用于推演魔力潮汐的古代仪器。'), '新增世界书提取可读正文子字段')

      // 2) 正则聚合卡片验证
      const rxCards = entry.entryCards.filter(c => c.group === 'regex' && c.aggregated)
      const rx1 = rxCards.find(c => c.entry?.idTo === 'rx-1')
      assert.ok(rx1 && rx1.kind === 'changed' && rx1.fields.length >= 2, '正则多属性修改合并为单张卡片')
      const rx2 = rxCards.find(c => c.entry?.idTo === 'rx-2')
      assert.ok(rx2 && rx2.kind === 'added', '新增无名正则卡片')
      assert.match(rx2.entry.hintTo, /规则.*thinking/, '无名称正则回退查找规则提示')
      assert.ok(rx2.fields.length >= 2, '新增正则拆解为可读表达式子字段')

      // 3) 脚本聚合卡片验证
      const scCards = entry.entryCards.filter(c => c.group === 'scripts' && c.aggregated)
      assert.equal(scCards.length, 1)
      assert.equal(scCards[0].kind, 'changed')
      assert.equal(scCards[0].entry.titleTo, '初始化角色变量')

      // 4) 备选开场白卡片验证（全文一致纯移动 + 移位微调近似配对 + 新增）
      const grCards = entry.entryCards.filter(c => c.group === 'greetings' && c.aggregated)
      const grMoved = grCards.find(c => c.kind === 'moved')
      assert.ok(grMoved, '跨位置全文一致的开场白应识别为纯顺序移动卡片')
      assert.equal(grMoved.entry.indexFrom, 1)
      assert.equal(grMoved.entry.indexTo, 0)

      const grChanged = grCards.find(c => c.kind === 'changed')
      assert.ok(grChanged, '移位且微调文字的原 #1 开场白应通过模糊配对加速对齐为修改卡片')
      assert.equal(grChanged.entry.indexFrom, 0)
      assert.equal(grChanged.entry.indexTo, 1)
      assert.match(grChanged.entry.titleTo, /第一幕：清晨的钟声敲响/, '开场白标题提取首行非空摘要')

      const grAdded = grCards.find(c => c.kind === 'added')
      assert.ok(grAdded && grAdded.entry.indexTo === 2, '新增的 #3 开场白独立成新增卡片')

      // 5) 普通数组（/tags）与整块新增扩展对象（/extensions/custom_theme）
      const tagsCard = entry.entryCards.find(c => c.path === '/tags')
      assert.ok(tagsCard && tagsCard.listKind === 'array', '普通数组投影为逐项可读列表')
      assert.ok(tagsCard.arrayItems.some(it => it.op === 'removed' && it.label === '学院'))
      assert.ok(tagsCard.arrayItems.some(it => it.op === 'added' && it.label === '悬疑'))

      const extCard = entry.entryCards.find(c => c.path === '/extensions/custom_theme')
      assert.ok(extCard && extCard.listKind === 'object', '整块新增非集合扩展对象投影为可读键值子项')
      assert.ok(extCard.fields.some(f => f.relPath === '/accent' && f.to?.value === '#8a5a3c'))

      // 6) 同卡两版对比同样返回一致的 entryCards 投影，并支持 cardId 定向读取可读差异
      const compared = await host.call('card-diff:compare', { card: CARD_A, from: 0, to: entry.seq })
      assert.ok(Array.isArray(compared.entryCards) && compared.entryCards.length > 0, 'comparePage 同步返回 entryCards')
      const cmpGrChanged = compared.entryCards.find(c => c.group === 'greetings' && c.kind === 'changed')
      assert.ok(cmpGrChanged, '同卡对比同样对齐移位微调开场白')
      const cmpDiff = await host.call('card-diff:compare-text', {
        card: CARD_A, from: 0, to: entry.seq, path: cmpGrChanged.path, cardId: cmpGrChanged.cardId,
      })
      assert.ok(cmpDiff.rows.some(r => r.kind === 'del' && /书桌上/.test(r.text)), '按 cardId 精确读取移位前旧开场白差异')
      assert.ok(cmpDiff.rows.some(r => r.kind === 'add' && /长桌/.test(r.text)), '按 cardId 精确读取移位后新开场白差异')
    } finally {
      ctx.disposeAll()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('切片 2：两卡对比单侧未配对条目拆解可读 fields（非裸 JSON），且单条历史与同卡对比 Markdown 输出可读条目标题与完整字段内容', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'card-diff-11-s2-'))
  try {
    const host = createFakeHost({ dir })
    const longWbBody = '圣殿古卷记载：\n' + '星辰与深渊的盟约不可违背。\n'.repeat(600)
    host.addCard(CARD_A, wrap({
      name: '左卡',
      tags: ['骑士', '圣殿'],
      character_book: {
        entries: [
          { uid: 1, comment: '圣殿盟约', keys: ['圣殿', '盟约'], content: longWbBody, enabled: true },
        ],
      },
      extensions: {
        regex_scripts: [
          { id: 'rx-only-left', scriptName: '左侧专属正则', findRegex: 'foo', replaceString: 'bar', disabled: false },
        ],
        extra_cfg: { theme: 'dawn', level: 3 },
      },
    }))
    host.addCard(CARD_B, wrap({
      name: '右卡',
      tags: ['圣殿', '远征'],
      character_book: { entries: [] },
      extensions: {
        tavern_helper: {
          scripts: [
            { id: 'sc-only-right', name: '右侧专属脚本', content: 'console.log("hello")', enabled: true },
          ],
        },
      },
    }))

    const ctx = await startPlugin(host)
    try {
      // A) 两卡工作版对比：单侧未配对世界书、正则、脚本均产出可读 fields，且可按 fieldPath 读取超长正文
      const cmpCards = await host.call('card-diff:compare-cards', { left: CARD_A, right: CARD_B })
      const wbUnpaired = cmpCards.changes.find(c => c.group === 'worldbook' && c.kind === 'removed')
      assert.ok(wbUnpaired, '仅左卡存在的世界书条目')
      assert.ok(Array.isArray(wbUnpaired.fields) && wbUnpaired.fields.length >= 3, '单侧删除世界书条目应包含可读 fields 而非空数组')
      assert.ok(wbUnpaired.fields.some(f => f.label === '主触发词' && f.from?.value === '圣殿、盟约'), '单侧世界书触发词为可读词表')
      const contentField = wbUnpaired.fields.find(f => f.relPath === '/content')
      assert.ok(contentField, '单侧世界书包含 /content 正文子字段')

      const wbText = await host.call('card-diff:compare-cards-text', {
        left: CARD_A, right: CARD_B, snapshot: cmpCards.snapshot, index: wbUnpaired.index, fieldPath: contentField.path, expand: true,
      })
      assert.equal(wbText.totalFrom, longWbBody.length, '按 fieldPath 可完整读取单侧世界书长正文而非整条 JSON')
      assert.ok(!wbText.rows.some(r => /"uid"\s*:/.test(r.text)), '正文差异不得混入裸 JSON 键名')

      const rxUnpaired = cmpCards.changes.find(c => c.group === 'regex' && c.kind === 'removed')
      assert.ok(rxUnpaired && rxUnpaired.fields.some(f => f.relPath === '/findRegex' && f.from?.value === 'foo'), '单侧正则拆解可读表达式子字段')
      const scUnpaired = cmpCards.changes.find(c => c.group === 'scripts' && c.kind === 'added')
      assert.ok(scUnpaired && scUnpaired.fields.some(f => f.relPath === '/content' && f.to?.value === 'console.log("hello")'), '单侧脚本拆解可读代码子字段')

      const tagsRow = cmpCards.changes.find(c => c.path === '/tags')
      assert.ok(tagsRow && tagsRow.listKind === 'array', '两卡对比普通数组同样产出可读列表')
      const extRow = cmpCards.changes.find(c => c.path === '/extensions/extra_cfg')
      assert.ok(extRow && extRow.listKind === 'object', '两卡对比整块扩展对象同样拆解可读键值子项')

      // B) 单卡历史与同卡对比 Markdown 导出：可读集合条目标题 + 完整正文，无 120 字裸 JSON 截断
      await host.mutate(CARD_B, json => {
        json.data.character_book.entries.push({
          uid: 99, comment: '深渊回响', keys: ['深渊', '回响'], content: longWbBody, enabled: true,
        })
      })
      await wait(80)
      const tl = await host.call('card-diff:timeline', { card: CARD_B })
      const seq = tl.entries.at(-1).seq
      const mdRecord = await host.call('card-diff:markdown', { card: CARD_B, seq })
      assert.match(mdRecord.text, /深渊回响/, '单条历史 Markdown 应包含可读世界书条目标题')
      assert.match(mdRecord.text, /圣殿、盟约|深渊、回响/, 'Markdown 包含可读触发词')
      assert.ok(mdRecord.text.includes(longWbBody), 'Markdown 包含未截断的完整世界书正文')
      assert.doesNotMatch(mdRecord.text, /\{"uid":99/, 'Markdown 绝不输出单行裸 JSON 截断预览')

      const mdPair = await host.call('card-diff:markdown', { card: CARD_B, from: 0, to: seq })
      assert.match(mdPair.text, /深渊回响/, '同卡对比 Markdown 同样包含可读世界书条目标题')
      assert.ok(mdPair.text.includes(longWbBody), '同卡对比 Markdown 包含完整世界书正文')
      assert.doesNotMatch(mdPair.text, /\{"uid":99/, '同卡对比 Markdown 绝不输出裸 JSON 串')
    } finally {
      ctx.disposeAll()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

async function loadClient(tag, fakeReact) {
  const loaded = []
  globalThis.window = { __ModuleLoader__: { load: entry => loaded.push(entry) } }
  try {
    await import(pathToFileURL(path.join(root, 'lib/client.js')).href + '?ec11=' + tag)
  } finally {
    delete globalThis.window
  }
  return loaded[0].factory(() => fakeReact.React).__test
}

test('切片 3：既有落盘历史零迁移可读、超 64 KB 大集合单条目读取、侧栏默认收起与同卡全屏对比展开/折叠控制不改分类头状态', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'card-diff-11-s3-'))
  try {
    // 预先手工写入旧版本已落盘的 log.jsonl（无任何新字段，且世界书数组整体 > 75 KB 触发传输折叠）
    const filler = '魔法学院编年史长卷段落。'.repeat(3000) // ~36 KB
    const hugeBody = '禁忌深渊第一卷全文：\n' + '远古符文在石碑上缓缓亮起，记录着失落纪元的星图轨迹。\n'.repeat(2800) // ~70 KB > 64 KB
    const oldBody = {
      name: '旧档案卡',
      description: '旧版角色简介',
      tags: ['法师', '古籍'],
      character_book: {
        entries: [
          { uid: 1, comment: '编年史卷一', keys: ['编年史'], content: filler, enabled: true },
        ],
      },
      extensions: {
        regex_scripts: [
          { id: 'r-old', scriptName: '旧正则', findRegex: 'aaa', replaceString: 'bbb', disabled: false },
        ],
      },
    }
    const newBody = {
      name: '旧档案卡',
      description: '新版角色简介',
      tags: ['古籍', '深渊'],
      character_book: {
        entries: [
          { uid: 1, comment: '编年史卷一', keys: ['编年史'], content: filler, enabled: true },
          { uid: 2, comment: '深渊石碑', keys: ['石碑', '符文'], content: hugeBody, enabled: true },
        ],
      },
      extensions: {
        regex_scripts: [
          { id: 'r-old', scriptName: '新正则名', findRegex: 'aaa', replaceString: 'ccc', disabled: false },
        ],
        theme_box: { border: 'gold', dark: true },
      },
    }
    const shard = path.join(dir, 'history', shardOf(CARD_A))
    await mkdir(shard, { recursive: true })
    const { diffBodies } = await import('../lib/diff.mjs')
    const rawDiff = diffBodies(oldBody, newBody)
    const logLines = [
      JSON.stringify({ type: 'baseline', card: CARD_A, seq: 0, at: '2026-11-20T08:00:00.000Z', revision: 1, origin: 'first-capture', body: oldBody }),
      JSON.stringify({ type: 'entry', card: CARD_A, seq: 1, at: '2026-11-20T08:05:00.000Z', revision: 2, notifications: 1, unstable: false, origin: 'observe', changes: rawDiff.changes }),
    ].join('\n') + '\n'
    await writeFile(path.join(shard, 'log.jsonl'), logLines, 'utf8')

    const host = createFakeHost({ dir })
    host.addCard(CARD_A, wrap(newBody))
    host.addCard(CARD_B, wrap(oldBody))
    const ctx = await startPlugin(host)
    const fake = createReact()
    const client = await loadClient('ui-s3', fake)
    globalThis.localStorage = { getItem: () => CARD_A, setItem() {}, removeItem() {} }

    try {
      const overlays = []
      const ui = {
        apiVersion: 8,
        async callHost(name, args) { return await host.call(name, args || {}) },
        watchReply() { return () => {} },
        openOverlay(opts) { overlays.push(opts); return { close() {} } },
      }

      // 1) 侧栏时间线：展开世界书、核心字段、正则、扩展分类，验证条目变更卡片默认收起详情且零裸 JSON
      let tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g11' }), 'panel-11')
      const openSideGroup = async labelRe => {
        const btn = buttonsOf(tree).find(n => labelRe.test(labelOf(n)) && n.props['aria-expanded'] === false)
        if (btn) {
          await btn.props.onClick({ preventDefault() {} })
          tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g11' }), 'panel-11')
        }
      }
      await openSideGroup(/内置世界书/)
      await openSideGroup(/正则/)
      await openSideGroup(/扩展数据/)

      let sideText = textOfTree(tree)
      assert.match(sideText, /深渊石碑/, '旧历史无需迁移直接显示世界书条目变更卡片名称')
      assert.doesNotMatch(sideText, /\{"uid":1/, '侧栏绝不出现整段世界书数组裸 JSON 或截断裸 JSON')
      assert.doesNotMatch(sideText, /禁忌深渊第一卷全文/, '侧栏条目变更卡片默认收起详情，不直接铺开正文')
      assert.doesNotMatch(sideText, /\["法师"/, '普通数组 /tags 不显示裸 JSON 数组字符串')
      assert.doesNotMatch(sideText, /\{"border":"gold"/, '整块扩展对象不显示单行裸 JSON 字符串')

      // 点击展开「深渊石碑」条目卡片详情，验证可读子字段及超 64 KB 单条目正文读取
      const wbSummary = flatten(tree).find(n => n?.type === 'summary' && /深渊石碑/.test(textOfTree(n)))
      assert.ok(wbSummary, '侧栏世界书条目变更卡片应可点击展开详情')
      await wbSummary.props.onClick({ preventDefault() {} })
      tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g11' }), 'panel-11')
      sideText = textOfTree(tree)
      assert.match(sideText, /石碑、符文/, '展开后展示可读触发词列表')
      const readFieldBtn = buttonsOf(tree).find(n => /读取完整值/.test(labelOf(n)))
      assert.ok(readFieldBtn, '超 64 KB 的单条世界书正文提供按单条目读取入口')
      await readFieldBtn.props.onClick({ preventDefault() {} })
      await wait(20)
      tree = await fake.render(fake.React.createElement(client.Panel, { ui, visible: true, gameId: 'g11' }), 'panel-11')
      assert.match(textOfTree(tree), /禁忌深渊第一卷全文/, '按单条目成功读回超 64 KB 世界书正文')
      assert.ok(host.maxResult <= 4 * 1024 * 1024, '全程未超出宿主 4 MB RPC 限额')

      // 2) 单条历史点「放大查看」（focusEntry = true）：默认展开全部条目详情
      const focusBtn = buttonsOf(tree).find(n => labelOf(n).trim() === '放大查看')
      assert.ok(focusBtn, '存在单条历史「放大查看」按钮')
      await focusBtn.props.onClick({ preventDefault() {} })
      let focusTree = await fake.render(overlays.at(-1).render({ close() {} }), 'overlay-focus')
      await wait(20)
      focusTree = await fake.render(overlays.at(-1).render({ close() {} }), 'overlay-focus')
      const focusDetails = flatten(focusTree).filter(n => n?.type === 'details' && n.props?.['data-entry-card'])
      assert.ok(focusDetails.length >= 2 && focusDetails.every(n => n.props.open === true), '单条放大查看默认展开全部条目变更卡片详情')

      // 3) 手选跨版本「放大查看（全屏并排）」（focusEntry = false）：默认收起详情 + 全部展开/全部折叠不改变分类头状态
      const manualOverlayBtn = buttonsOf(tree).find(n => /放大查看（全屏并排）/.test(labelOf(n)))
      await manualOverlayBtn.props.onClick({ preventDefault() {} })
      let cmpTree = await fake.render(overlays.at(-1).render({ close() {} }), 'overlay-manual')
      await wait(20)
      cmpTree = await fake.render(overlays.at(-1).render({ close() {} }), 'overlay-manual')

      const wbCardsManual = flatten(cmpTree).filter(n => n?.type === 'details' && n.props?.['data-entry-card'])
      assert.ok(wbCardsManual.length >= 1 && wbCardsManual.every(n => n.props.open === false), '手选跨版本对比默认收起条目变更卡片详情')

      // 先手动把「核心字段」分类头折叠起来，保持「内置世界书」展开、再展开「正则」分类头
      const coreHead = buttonsOf(cmpTree).find(n => /核心字段/.test(labelOf(n)) && n.props['aria-expanded'] !== undefined)
      const rxHead = buttonsOf(cmpTree).find(n => /正则/.test(labelOf(n)) && n.props['aria-expanded'] === false)
      assert.equal(coreHead.props['aria-expanded'], true)
      await coreHead.props.onClick({ preventDefault() {} })
      if (rxHead) await rxHead.props.onClick({ preventDefault() {} })
      cmpTree = await fake.render(overlays.at(-1).render({ close() {} }), 'overlay-manual')

      const expandAllBtn = buttonsOf(cmpTree).find(n => labelOf(n).trim() === '全部展开')
      const collapseAllBtn = buttonsOf(cmpTree).find(n => labelOf(n).trim() === '全部折叠')
      assert.ok(expandAllBtn && collapseAllBtn, '同卡版本对比工具栏提供「全部展开」与「全部折叠」按钮')

      await expandAllBtn.props.onClick({ preventDefault() {} })
      cmpTree = await fake.render(overlays.at(-1).render({ close() {} }), 'overlay-manual')
      assert.equal(buttonsOf(cmpTree).find(n => /核心字段/.test(labelOf(n))).props['aria-expanded'], false, '点击全部展开绝不改变已折叠的分类头状态')
      assert.equal(buttonsOf(cmpTree).find(n => /内置世界书/.test(labelOf(n))).props['aria-expanded'], true, '已展开分类头保持展开')
      assert.ok(flatten(cmpTree).filter(n => n?.type === 'details' && n.props?.['data-entry-card']).every(n => n.props.open === true), '全部展开后可见分类下的条目详情全部展开')

      await collapseAllBtn.props.onClick({ preventDefault() {} })
      cmpTree = await fake.render(overlays.at(-1).render({ close() {} }), 'overlay-manual')
      assert.equal(buttonsOf(cmpTree).find(n => /核心字段/.test(labelOf(n))).props['aria-expanded'], false, '点击全部折叠同样不改变分类头状态')
      assert.equal(buttonsOf(cmpTree).find(n => /内置世界书/.test(labelOf(n))).props['aria-expanded'], true, '点击全部折叠不折叠分类头本身')
      assert.ok(flatten(cmpTree).filter(n => n?.type === 'details' && n.props?.['data-entry-card']).every(n => n.props.open === false), '全部折叠后条目详情全部收起')

      // 4) 两卡工作版对比 UI：展开单侧未配对世界书条目，呈现可读子字段而非单条对象裸 JSON
      const workingBtn = buttonsOf(tree).find(n => labelOf(n).trim() === '两卡对比')
      await workingBtn.props.onClick({ preventDefault() {} })
      let wkTree = await fake.render(overlays.at(-1).render({ close() {} }), 'overlay-working')
      const selects = flatten(wkTree).filter(n => n?.type === 'select')
      await selects[1].props.onChange({ target: { value: CARD_B } })
      wkTree = await fake.render(overlays.at(-1).render({ close() {} }), 'overlay-working')
      const runWorkBtn = buttonsOf(wkTree).find(n => /比较工作版/.test(labelOf(n)))
      await runWorkBtn.props.onClick({ preventDefault() {} })
      await wait(20)
      wkTree = await fake.render(overlays.at(-1).render({ close() {} }), 'overlay-working')
      const wkExpandAll = buttonsOf(wkTree).find(n => labelOf(n).trim() === '全部展开')
      await wkExpandAll.props.onClick({ preventDefault() {} })
      await wait(20)
      wkTree = await fake.render(overlays.at(-1).render({ close() {} }), 'overlay-working')
      const wkText = textOfTree(wkTree)
      assert.match(wkText, /石碑、符文/, '两卡对比展开单侧未配对世界书条目显示可读子字段')
      assert.doesNotMatch(wkText, /\{"uid":2/, '两卡对比单侧未配对条目展开绝不显示裸 JSON 对象字符串')
    } finally {
      delete globalThis.localStorage
      fake.unmount()
      ctx.disposeAll()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

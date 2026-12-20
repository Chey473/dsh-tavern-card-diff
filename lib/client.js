/* dsh-tavern-card-diff 浏览器半边。
 *
 * 只做三件事：通过 tavernUi 注册一个侧栏面板、经 callHost 向宿主处理器要数据、平铺渲染改动行。
 * 不注册工具、不注入提示词、不接管正文渲染；任何一步失败都只放弃面板，不阻断页面。
 */
window.__ModuleLoader__.load({
  id: 'dsh-tavern-card-diff',
  factory(require) {
    const module = { exports: {} }
    const exports = module.exports

    let React = null
    try { React = require('react') } catch (error) {
      try { console.warn('[dsh-tavern-card-diff] React 不可用，面板已禁用:', error?.message) } catch (_) {}
      exports.name = 'dsh-tavern-card-diff'
      exports.inject = []
      exports.apply = () => {}
      return module.exports
    }
    const h = React.createElement
    const { useCallback, useEffect, useState } = React
    const useRefSafe = React.useRef || (initial => useState(() => ({ current: initial }))[0])

    function useEscapeClose(close) {
      const closeRef = useRefSafe(close)
      closeRef.current = close
      useEffect(() => {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        const onKeyDown = event => {
          if (!event || event.defaultPrevented || event.isComposing) return
          if (event.key !== 'Escape' && event.key !== 'Esc') return
          if (typeof closeRef.current !== 'function') return
          event.preventDefault?.()
          try { closeRef.current() } catch (_) {}
        }
        window.addEventListener('keydown', onKeyDown)
        return () => {
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('keydown', onKeyDown)
          }
        }
      }, [])
    }

    // 面板可见时的增量摘要轮询间隔；隐藏就停。
    const POLL_MS = 2000
    // 行级文本上限：更长的值先截断，正文阅读留给后续票。
    const CLIP = 400

    const MONO = 'ui-monospace, SFMono-Regular, "Cascadia Mono", Menlo, monospace'
    const ACCENT = 'var(--dsh-tavern-accent, var(--dsw-alias-brand-primary, #8a5a3c))'
    const ACCENT_INK = 'var(--dsh-tavern-accent-ink, var(--dsw-alias-label-primary))'
    const ACCENT_MUTED = 'var(--dsh-tavern-accent-muted, var(--dsw-alias-label-secondary))'
    const ACCENT_SOFT = 'var(--dsh-tavern-accent-soft, color-mix(in srgb, var(--dsw-alias-brand-primary, #8a5a3c) 12%, transparent))'
    const ACCENT_BORDER = 'var(--dsh-tavern-accent-border, var(--dsw-alias-border-l2))'
    const HAIRLINE = 'var(--dsh-tavern-accent-hairline, var(--dsw-alias-border-l1, var(--dsw-alias-border-l2)))'
    const SURFACE = 'var(--dsh-tavern-accent-surface, var(--dsw-alias-bg-layer-1))'
    const CREAM = 'var(--dsh-tavern-accent-cream, var(--dsw-alias-bg-base))'
    const RADIUS_SM = 'var(--dsh-tavern-radius-sm, 6px)'
    const RADIUS_MD = 'var(--dsh-tavern-radius-md, 10px)'
    const RADIUS_LG = 'var(--dsh-tavern-radius-lg, 14px)'
    const FONT_DISPLAY = 'var(--dsh-tavern-font-display, Georgia, "Songti SC", serif)'
    const FONT_SANS = 'var(--dsh-tavern-font-sans, inherit)'
    const RED = 'var(--dsh-tavern-accent-error, color-mix(in srgb, #d4573a 88%, currentColor))'
    const GREEN = 'color-mix(in srgb, #2f8f5b 88%, currentColor)'
    const GROUP_LABELS = {
      core: '核心字段',
      greetings: '开场白',
      worldbook: '内置世界书',
      regex: '正则',
      scripts: '脚本',
      extensions: '扩展数据',
      other: '其他字段',
    }
    const GROUP_ORDER = ['core', 'greetings', 'worldbook', 'regex', 'scripts', 'extensions', 'other']
    const CLIENT_CORE_LABELS = {
      name: '卡名', description: '角色描述', personality: '性格', scenario: '场景',
      first_mes: '首条开场白', firstMes: '首条开场白',
      mes_example: '示例对话', mesExample: '示例对话',
      creator_notes: '作者备注', creatorNotes: '作者备注', creatorcomment: '作者备注',
      system_prompt: '系统提示词', systemPrompt: '系统提示词',
      postHistoryInstructions: '历史后指令',
      tags: '标签',
      alternate_greetings: '备选开场白', alternateGreetings: '备选开场白', greetings: '备选开场白',
      creator: '作者',
      character_version: '角色版本', characterVersion: '角色版本',
      nickname: '昵称', avatar: '头像',
      talkativeness: '健谈度', fav: '收藏',
      create_date: '创建日期', createDate: '创建日期',
      spec: '卡格式', spec_version: '格式版本', specVersion: '格式版本',
      character_book: '内置世界书', characterBook: '内置世界书', worldbook: '内置世界书', world_book: '内置世界书',
    }
    const CLIENT_FIELD_LABELS = {
      comment: '名称/备注', name: '名称', scriptName: '名称',
      keys: '主触发词', key: '主触发词', secondary_keys: '次触发词', keysecondary: '次触发词',
      content: '正文', code: '脚本代码', findRegex: '查找表达式', find: '查找表达式', replaceString: '替换内容',
      enabled: '启用', disable: '禁用', disabled: '禁用', constant: '常驻激活', selective: '选择性激活',
      insertion_order: '插入顺序', order: '顺序', position: '插入位置', depth: '深度',
      placement: '作用范围', minDepth: '最小深度', maxDepth: '最大深度',
      markdownOnly: '仅显示生效', promptOnly: '仅提示词生效', runOnEdit: '编辑时运行',
      info: '说明', button: '脚本按钮', buttons: '按钮列表', visible: '可见',
      useProbability: '启用概率', probability: '触发概率',
      selectiveLogic: '次级逻辑', scanDepth: '扫描深度',
      caseSensitive: '区分大小写', matchWholeWords: '全词匹配',
      group: '收纳组', groupOverride: '组覆盖', groupWeight: '组权重', useGroupScoring: '组评分',
      preventRecursion: '防递归', excludeRecursion: '排除递归', delayUntilRecursion: '延迟递归',
      sticky: '粘性', cooldown: '冷却', delay: '延迟', role: '角色',
      displayIndex: '显示序号', automationId: '自动化 ID', vectorized: '向量化',
      ignoreBudget: '忽略预算', addMemo: '备注', characterFilter: '角色过滤',
      substituteRegex: '正则替换', trimStrings: '裁剪串',
      matchPersonaDescription: '匹配人设描述', matchCharacterDescription: '匹配角色描述',
      matchCharacterPersonality: '匹配角色性格', matchCharacterDepthPrompt: '匹配深度提示词',
      matchScenario: '匹配场景', matchCreatorNotes: '匹配作者备注',
      outletName: '输出口名称', triggers: '触发时机', data: '附加数据', type: '类型', value: '内容值',
      extensions: '扩展设置', entries: '条目列表',
      regex_scripts: '正则脚本', tavern_helper: '酒馆助手', TavernHelper_scripts: '酒馆助手脚本', scripts: '脚本列表',
    }
    const camelKey = key => String(key || '').replace(/_([a-zA-Z])/g, (_, ch) => ch.toUpperCase())
    const snakeKey = key => String(key || '').replace(/([a-z0-9])([A-Z])/g, (_, a, b) => a + '_' + b.toLowerCase())
    const lookupIn = (map, key) => map[key] || map[camelKey(key)] || map[snakeKey(key)] || ''
    const lookupCoreLabel = key => lookupIn(CLIENT_CORE_LABELS, key)
    const lookupFieldLabel = key => lookupIn(CLIENT_FIELD_LABELS, key)
    const pathTokens = pointer => String(pointer || '').split('/').filter(Boolean).map(t => t.replace(/~1/g, '/').replace(/~0/g, '~'))
    const clientFieldLabel = (pointer, group = '') => {
      const tokens = pathTokens(pointer)
      const last = tokens.at(-1) || String(pointer || '')
      if (/^\d+$/.test(last) && tokens.length >= 2) {
        const parent = tokens[tokens.length - 2]
        const parentLabel = (group === 'core' && lookupCoreLabel(parent)) || lookupFieldLabel(parent) || lookupCoreLabel(parent)
        if (parentLabel) return parentLabel + ' #' + (Number(last) + 1)
      }
      if (group === 'core') {
        const coreHit = lookupCoreLabel(last)
        if (coreHit) return coreHit
      }
      return lookupFieldLabel(last) || (tokens.length === 1 && lookupCoreLabel(last)) || String(pointer || '').replace(/^\//, '')
    }
    const changedSummaryOfCard = card => {
      if (card?.changedSummary) return card.changedSummary
      if (card?.kind !== 'changed') return ''
      if (card?.group === 'greetings') return card.entry?.moved ? '改了 顺序、正文' : '改了 正文'
      const labels = []
      const seen = new Set()
      for (const f of card?.fields || []) {
        const lbl = f?.label || clientFieldLabel(f?.relPath || f?.path, card?.group)
        if (!lbl || seen.has(lbl)) continue
        seen.add(lbl)
        labels.push(lbl)
      }
      if (!labels.length) return ''
      return labels.length > 5
        ? '改了 ' + labels.slice(0, 5).join('、') + ' 等 ' + labels.length + ' 项'
        : '改了 ' + labels.join('、')
    }
    const WORLDBOOK_READONLY_NOTE = '宿主接口暂未开放世界书写回（可展开查看或复制内容）'
    const isWorldbookScope = (group, pointer) => {
      if (group === 'worldbook') return true
      const p = String(pointer || '')
      return /^\/(?:data\/)?(?:character_book|world_book|worldbook)(?:\/|$)/.test(p)
    }
    const LINE = HAIRLINE
    const SHELL = { boxSizing: 'border-box', minWidth: 0, background: 'var(--dsw-specific-sidebar-fill)', color: ACCENT_INK, fontFamily: FONT_SANS }
    const TINT = ACCENT_SOFT
    const BTN_CLASS = 'dsh-tavern-btn'
    const GROUP_IDLE_BG = 'color-mix(in srgb, ' + ACCENT + ' 6%, ' + SURFACE + ')'
    const FOCUS_CSS = '[data-plugin="dsh-tavern-card-diff"] :is(button,input,select,summary):focus-visible, [data-view="compare"] :is(button,input,select,summary):focus-visible, [data-view="working-compare"] :is(button,input,select,summary):focus-visible { outline: 2px solid var(--dsh-tavern-accent, currentColor); outline-offset: 2px; } [data-plugin="dsh-tavern-card-diff"] > *, [data-view="compare"] > *, [data-view="working-compare"] > * { flex-shrink: 0; }'

    const style = {
      root: { ...SHELL, display: 'flex', flexDirection: 'column', gap: '10px', padding: '12px 10px 24px', height: '100%', minHeight: 0, overflowY: 'auto', overflowX: 'hidden', fontSize: '13px', lineHeight: 1.55 },
      bar: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px', paddingBottom: '8px', borderBottom: '1px solid ' + LINE },
      heading: { margin: 0, fontFamily: FONT_DISPLAY, fontSize: '15px', fontWeight: 650, color: ACCENT_INK, overflowWrap: 'anywhere', letterSpacing: '0.01em' },
      meta: { fontSize: '11.5px', color: ACCENT_MUTED, fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' },
      alert: { margin: 0, padding: '8px 10px', borderRadius: RADIUS_SM, border: '1px solid ' + RED, background: 'color-mix(in srgb, var(--dsh-tavern-accent-error, #d4573a) 10%, transparent)', color: ACCENT_INK, fontSize: '12px', lineHeight: 1.5, overflowWrap: 'anywhere' },
      card: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gap: '2px 8px', padding: '7px 9px', borderRadius: RADIUS_SM, border: '1px solid ' + LINE, background: 'none', color: 'inherit', textAlign: 'left', font: 'inherit', cursor: 'pointer' },
      cardOn: { borderColor: ACCENT_BORDER, background: TINT, color: ACCENT_INK, fontWeight: 600 },
      cardName: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '12.5px' },
      entry: { display: 'flex', flexDirection: 'column', gap: '3px' },
      entryHead: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '6px', fontSize: '11px', opacity: 0.74, fontVariantNumeric: 'tabular-nums' },
      change: { display: 'flex', flexDirection: 'column', gap: '1px', padding: '3px 0 3px 8px', borderLeft: '2px solid ' + LINE, fontSize: '12px' },
      path: { fontFamily: MONO, fontSize: '11.5px', wordBreak: 'break-all', opacity: 0.85 },
      value: { margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: '16px', lineHeight: 1.65 },
      expand: { alignSelf: 'flex-start', margin: '2px 0 0', padding: '4px 10px', borderRadius: RADIUS_SM, border: '1px solid ' + ACCENT_BORDER, background: SURFACE, color: ACCENT_INK, font: 'inherit', fontSize: '11.5px', cursor: 'pointer' },
      overlayHeader: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px 12px', paddingBottom: '8px', borderBottom: '1px solid ' + LINE, minWidth: 0, flexShrink: 0 },
      overlayTitleGroup: { display: 'flex', flexDirection: 'column', gap: '2px', flex: '1 1 220px', minWidth: 0 },
      overlayActions: { marginLeft: 'auto', display: 'flex', alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap', gap: '6px', minWidth: 0, maxWidth: '100%' },
      overlayBtn: { alignSelf: 'center', margin: 0, padding: '4px 10px', minHeight: '30px', borderRadius: RADIUS_SM, border: '1px solid ' + ACCENT_BORDER, background: SURFACE, color: ACCENT_INK, font: 'inherit', fontSize: '11.5px', lineHeight: 1.2, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', whiteSpace: 'nowrap', flexShrink: 0, cursor: 'pointer' },
      segmented: { display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', gap: '4px', padding: '3px', borderRadius: RADIUS_MD, border: '1px solid ' + LINE, background: CREAM, minWidth: 0 },
      segItem: { margin: 0, padding: '4px 10px', borderRadius: RADIUS_SM, border: '1px solid transparent', background: 'transparent', color: ACCENT_MUTED, font: 'inherit', fontSize: '12px', lineHeight: 1.2, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', whiteSpace: 'nowrap', cursor: 'pointer' },
      segItemOn: { borderColor: ACCENT_BORDER, background: TINT, color: ACCENT_INK, fontWeight: 650 },
      empty: { margin: 0, fontSize: '12px', color: ACCENT_MUTED },
      groupHead: { display: 'flex', alignItems: 'center', gap: '8px', width: '100%', margin: '2px 0 0', padding: '8px 10px', borderRadius: RADIUS_SM, border: '1px solid ' + ACCENT_BORDER, background: GROUP_IDLE_BG, color: ACCENT_INK, font: 'inherit', fontSize: '12.5px', fontWeight: 600, cursor: 'pointer', textAlign: 'left', minWidth: 0, flexShrink: 0 },
      groupHeadOn: { border: '1px solid ' + ACCENT, background: TINT },
      badge: { display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '1px 7px', borderRadius: '999px', border: '1px solid ' + LINE, background: CREAM, color: ACCENT_MUTED, fontSize: '11px', lineHeight: 1.45, fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' },
      surfaceCard: { display: 'flex', flexDirection: 'column', gap: '8px', padding: '12px 14px', borderRadius: RADIUS_LG, border: '1px solid ' + LINE, background: SURFACE, minWidth: 0 },
    }

    const renderCategoryArrow = opened => h('span', {
      'aria-hidden': 'true',
      style: {
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        width: '18px', height: '18px', borderRadius: RADIUS_SM, flexShrink: 0,
        background: opened ? ACCENT : TINT,
        color: opened ? CREAM : ACCENT,
        fontSize: '12px', fontWeight: 700,
      },
    }, opened ? '▾' : '▸')

    const renderCategoryButton = ({ groupId, label, countText, opened, onClick, isWorking = false }) => h('button', {
      type: 'button',
      className: BTN_CLASS,
      ...(isWorking ? { 'data-category-toggle': groupId } : {}),
      'aria-expanded': opened,
      style: {
        ...style.groupHead,
        ...(opened ? style.groupHeadOn : {}),
        ...(isWorking ? {
          margin: 0,
          padding: '10px 12px',
          borderRadius: opened ? (RADIUS_MD + ' ' + RADIUS_MD + ' 0 0') : RADIUS_MD,
        } : {}),
      },
      onClick,
    },
    renderCategoryArrow(opened),
    h('span', { style: isWorking ? { fontFamily: FONT_DISPLAY, fontSize: '14px', fontWeight: 650, minWidth: 0 } : { minWidth: 0 } }, label),
    h('span', { style: { ...style.badge, marginLeft: 'auto', flexShrink: 0 } }, countText))

    const clip = text => (text.length > CLIP ? text.slice(0, CLIP) + ' …' : text)
    /**
     * 身份值只用于界面识别：与 preview 同一把尺子截短，并如实报原长。
     * 完整 identity.value 仍在返回值与历史里——恢复定位一律按完整内容匹配（宿主侧从记录自己的数组取回），
     * 不读界面上这段截短文字。不额外挂 title/aria 存全长，那只是把同一份内容换个属性撑界面。
     */
    const identityLabel = value => {
      const text = String(value)
      return text.length > CLIP ? clip(text) + '（身份已截短，共 ' + text.length + ' 字）' : text
    }
    const textOf = value => {
      // 与 markdown.mjs / README 用同一个词：一处叫「缺失」一处叫「不存在」会让人以为是两种情况。
      if (value === undefined) return '（不存在）'
      if (value === null) return 'null'
      if (typeof value === 'string') return value === '' ? '（空文本）' : value
      if (Array.isArray(value) && value.length === 0) return '（空数组）'
      try { return JSON.stringify(value) } catch (_) { return String(value) }
    }
    // 两侧都可能只是长度标记（omitted）：正文按需经 card-diff:value 分块取，不在首屏内联。
    const folded = side => Boolean(side && side.present && Number.isFinite(side.omitted))
    const describe = side => {
      if (!side || !side.present) return '（不存在）'
      if (folded(side)) return '（' + side.omitted + ' 字符，点开读取）'
      return clip(textOf(side.value))
    }

    /**
     * 写剪贴板：只在这里碰 navigator.clipboard，失败如实回错误原因。
     * 复制的是宿主算好的 Markdown 全文（分块拼回），不是面板里那份折叠视图。
     */
    async function copyText(call, args) {
      let offset = 0
      let text = ''
      for (let guard = 0; guard < 4096; guard += 1) {
        const chunk = await call('card-diff:markdown', { ...args, offset })
        if (!chunk) break
        text += chunk.text || ''
        if (chunk.next === null || chunk.next === undefined) break
        offset = chunk.next
      }
      const clipboard = globalThis.navigator?.clipboard
      if (!clipboard || typeof clipboard.writeText !== 'function') throw new Error('当前环境没有剪贴板接口，无法复制')
      await clipboard.writeText(text)
      return text
    }

    /** 复制入口：一条记录，或全屏层里的一对版本。只写剪贴板，不发消息、不下载。 */
    function Copy({ label, args, call, quiet, buttonStyle, onStatus }) {
      const [busy, setBusy] = useState(false)
      const [done, setDone] = useState('')
      const [error, setError] = useState('')
      const run = () => {
        if (busy) return
        setBusy(true)
        setError('')
        setDone('')
        onStatus?.({ done: '', error: '' })
        void copyText(call, args).then(
          text => {
            const msg = '已复制 ' + text.length + ' 字符 Markdown'
            setBusy(false)
            setDone(msg)
            onStatus?.({ done: msg, error: '' })
          },
          problem => {
            const err = String(problem?.message || problem)
            setBusy(false)
            setError(err)
            onStatus?.({ done: '', error: err })
          })
      }
      const btn = h('button', {
        type: 'button',
        className: BTN_CLASS,
        style: { ...style.expand, alignSelf: 'center', margin: 0, ...(buttonStyle || {}) },
        disabled: busy,
        onClick: run,
      }, busy ? '复制中…' : (label || '复制为 Markdown'))
      if (typeof onStatus === 'function') return btn
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
        h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' } },
          btn,
          quiet ? null : h('span', { style: style.meta }, '只写剪贴板：不自动发送、不下载')),
        done ? h('p', { style: { ...style.value, color: GREEN, fontSize: '11.5px' } }, done) : null,
        error ? h('p', { style: { ...style.value, color: RED, fontSize: '11.5px' } }, '复制失败：' + error) : null)
    }

    /** 分块读回一整侧的值；调用方保证 size 有限。 */
    async function readFullValue(call, card, seq, pointer, side, extra = {}) {
      let offset = 0
      let text = ''
      for (let guard = 0; guard < 4096; guard += 1) {
        const chunk = await call('card-diff:value', { card, seq, path: pointer, ...extra, side, offset })
        if (!chunk?.present) return ''
        text += chunk.text
        if (chunk.next === null || chunk.next === undefined) return text
        offset = chunk.next
      }
      return text
    }

    // 行块样式：删除在上、增在下，红绿区分，行内变化字符再加重底色。
    const rowStyle = {
      del: { color: RED, opacity: 0.82, textDecoration: 'line-through', textDecorationColor: 'color-mix(in srgb, #d4573a 55%, transparent)' },
      add: { color: GREEN },
      same: { opacity: 0.62 },
      gap: { opacity: 0.5, fontStyle: 'italic' },
    }
    const markStyle = { background: 'color-mix(in srgb, currentColor 22%, transparent)', borderRadius: '2px' }

    /** 一行按「文本段 + 高亮段」平铺；省略段用省略号标出，不冒充全文。 */
    const partsOfRow = row => {
      if (Array.isArray(row.parts) && row.parts.length) return row.parts
      // gap 行只有 head / tail / omitted：不接这三段，窗口模式的上下文会渲染成空白。
      if (row.kind === 'gap') {
        const parts = []
        if (row.head) parts.push({ text: row.head, mark: false })
        if (Number.isFinite(row.omitted) && row.omitted > 0) parts.push({ text: '', mark: false, omitted: row.omitted })
        if (row.tail) parts.push({ text: row.tail, mark: false })
        return parts
      }
      return [{ text: row.text ?? '', mark: false }]
    }
    const Row = ({ row, precise = false }) => {
      const parts = partsOfRow(row)
      return h('div', { style: { ...style.value, ...(!precise || row.kind === 'gap' ? rowStyle[row.kind] || {} : {}) } },
        precise && !row.continued && (row.kind === 'del' || row.kind === 'add')
          ? h('span', { 'aria-label': row.kind === 'del' ? '删除' : '新增', style: { fontWeight: 700, color: row.kind === 'del' ? RED : GREEN } }, row.kind === 'del' ? '− ' : '+ ') : null,
        parts.map((part, index) => {
          if (Number.isFinite(part.omitted) && part.omitted > 0) {
            // 省略段如实报数；同一段里保留下来的字符照常渲染，不能被省略提示吞掉。
            return h('span', { key: index, style: { opacity: 0.6 } },
              part.text ? (part.mark ? h('span', { style: markStyle }, part.text) : part.text) : null,
              part.markPreview ? h('span', { style: markStyle }, part.markPreview) : null,
              ' …（省略 ' + part.omitted + ' 字）… ')
          }
          return part.mark
            ? h(precise && row.kind === 'del' ? 'del' : 'span', { key: index, style: { ...markStyle, color: precise ? (row.kind === 'del' ? RED : GREEN) : undefined } }, part.text)
            : h('span', { key: index }, part.text)
        }))
    }

    const renderGlobalDiffSwitcher = (globalSplit, onSelect) => h('div', {
      style: { display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', minWidth: 0, maxWidth: '100%' },
    },
      h('span', { style: { ...style.meta, whiteSpace: 'nowrap' } }, '全局视图'),
      h('div', {
        role: 'group',
        'aria-label': '全局差异模式',
        'data-global-diff-mode': globalSplit ? 'split' : 'inline',
        style: style.segmented,
      },
        [false, true].map(wantSplit => h('button', {
          key: String(wantSplit),
          type: 'button',
          className: BTN_CLASS,
          style: { ...style.segItem, ...(wantSplit === globalSplit ? style.segItemOn : {}) },
          'aria-pressed': wantSplit === globalSplit,
          onClick: () => onSelect(wantSplit),
        }, wantSplit ? '并排' : '行内'))))

    const renderDiffHeightIcon = expanded => h('svg', {
      width: 14,
      height: 14,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.6,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      style: { display: 'block' },
    },
    ...(expanded
      ? [
        h('polyline', { key: 'a', points: '14 6 10 6 10 2' }),
        h('polyline', { key: 'b', points: '2 10 6 10 6 14' }),
        h('line', { key: 'c', x1: 10, y1: 6, x2: 14, y2: 2 }),
        h('line', { key: 'd', x1: 6, y1: 10, x2: 2, y2: 14 }),
      ]
      : [
        h('polyline', { key: 'a', points: '10 2 14 2 14 6' }),
        h('polyline', { key: 'b', points: '6 14 2 14 2 10' }),
        h('line', { key: 'c', x1: 14, y1: 2, x2: 9.5, y2: 6.5 }),
        h('line', { key: 'd', x1: 2, y1: 14, x2: 6.5, y2: 9.5 }),
      ]))

    /** 单字段可读差异：先读窗口，可展开读全文。全分类统一默认行内、可切并排（互斥）与限高滚动切换。 */
    function DiffMode({ view, variant = 'sidebar', globalDiffMode = null }) {
      const [split, setSplit] = useState(Boolean(globalDiffMode?.split))
      const [heightExpanded, setHeightExpanded] = useState(false)
      useEffect(() => {
        if (globalDiffMode && Number.isFinite(globalDiffMode.seq) && globalDiffMode.seq > 0) {
          setSplit(Boolean(globalDiffMode.split))
        }
      }, [globalDiffMode?.seq, globalDiffMode?.split])
      const rows = view.rows || []
      const render = list => list.map((row, index) => h(Row, { key: index, row, precise: true }))
      const cols = split ? splitRows(rows) : null
      const limitHeight = variant === 'overlay' ? '380px' : '280px'
      const heightLabel = heightExpanded ? '收起限高' : '展开完整高度'
      return h('div', { style: { border: '1px solid ' + LINE, borderRadius: RADIUS_MD, padding: '10px 12px', background: SURFACE, minWidth: 0 } },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', marginBottom: '10px' } },
          h('div', { role: 'group', 'aria-label': '对比模式', style: style.segmented },
            [false, true].map(mode => h('button', { key: String(mode), type: 'button',
              className: BTN_CLASS,
              style: { ...style.segItem, ...(mode === split ? style.segItemOn : {}) }, 'aria-pressed': mode === split,
              onClick: () => setSplit(mode) }, mode ? '并排' : '行内'))),
          h('button', {
            type: 'button',
            className: BTN_CLASS,
            'data-diff-height-toggle': heightExpanded ? 'expanded' : 'limited',
            'aria-label': heightLabel,
            title: heightLabel,
            'aria-expanded': heightExpanded,
            style: { ...style.expand, margin: 0, padding: '5px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' },
            onClick: () => setHeightExpanded(v => !v),
          }, renderDiffHeightIcon(heightExpanded))),
        h('div', {
          'data-diff-scroll': heightExpanded ? 'full' : 'limited',
          style: heightExpanded ? { minWidth: 0 } : { minWidth: 0, maxHeight: limitHeight, overflowY: 'auto' },
        },
        split ? h('div', { 'data-diff-mode': 'split', style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '12px' } },
          ...[['旧值', cols.left], ['新值', cols.right]].map(([label, list]) => h('div', { key: label, style: { minWidth: 0 } },
            h('strong', { style: style.meta }, label), render(list))))
          : h('div', { 'data-diff-mode': 'inline' }, render(rows))))
    }

    function TextDiff({ change, card, call, world = false, autoLoad = world, cardId, fieldPath, variant = 'sidebar', globalDiffMode = null }) {
      const [view, setView] = useState(null)
      const [busy, setBusy] = useState(false)
      const [expand, setExpand] = useState(false)
      const [error, setError] = useState('')
      const load = useCallback((wantExpand, offset = 0) => {
        setBusy(true)
        setError('')
        void call('card-diff:text', {
          card, seq: change.seq, path: change.path,
          ...(cardId ? { cardId } : {}),
          ...(fieldPath ? { fieldPath } : {}),
          expand: wantExpand,
          offset,
        }).then(
          value => {
            setView(cur => (offset ? { ...value, rows: [...(cur?.rows || []), ...value.rows] } : value))
            setExpand(wantExpand)
            setBusy(false)
          },
          problem => { setError(String(problem?.message || problem)); setBusy(false) })
      }, [call, card, change.seq, change.path, cardId, fieldPath])
      useEffect(() => { if (autoLoad && !view && !busy && !error) load(false, 0) }, [autoLoad, view, busy, error, load])
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 } },
        view ? h(DiffMode, { view, variant, globalDiffMode }) : null,
        error ? h('p', { style: { ...style.value, color: RED } }, '读取失败：' + error) : null,
        (!view || view?.windowed || Number.isFinite(view?.next))
          ? h('div', { style: { display: 'flex', gap: '6px', marginTop: '2px', flexWrap: 'wrap' } },
            !view ? h('button', { type: 'button', className: BTN_CLASS, style: style.expand, disabled: busy, onClick: () => load(false, 0) },
              busy ? '读取中…' : '查看行级差异') : null,
            view?.windowed ? h('button', { type: 'button', className: BTN_CLASS, style: style.expand, disabled: busy, onClick: () => load(true, 0) }, '展开全文') : null,
            Number.isFinite(view?.next) ? h('button', { type: 'button', className: BTN_CLASS, style: style.expand, disabled: busy, onClick: () => load(expand, view.next) }, '继续读取') : null)
          : null)
    }

    const isLongTextScalar = ch => Boolean(
      !ch?.structural
      && (
        isRichTextField(ch)
        || String(ch?.from?.value ?? '').length > 120
        || String(ch?.to?.value ?? '').length > 120
      ),
    )

    const SUB_PATH_STYLE = { ...style.meta, ...style.path, fontSize: '11px', opacity: 0.65 }
    const bindDetailsCard = (open, setOpen, extraProps = {}) => ({
      open,
      ...extraProps,
      onToggle: ev => {
        const next = ev?.currentTarget ? Boolean(ev.currentTarget.open) : !open
        if (next !== open) setOpen(next)
      },
    })
    const bindSummaryClick = (open, setOpen) => ({
      style: { cursor: 'pointer', display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center', overflowWrap: 'anywhere', minWidth: 0 },
      onClick: ev => { if (typeof ev?.preventDefault === 'function') ev.preventDefault(); setOpen(!open) },
    })
    const renderRichDiffSection = (richFields, renderField, gap = '4px') => (
      richFields.length
        ? h('div', { key: 'rich', 'data-long-diff-section': 'true', style: { display: 'flex', flexDirection: 'column', gap, minWidth: 0 } },
          richFields.map(renderField))
        : null
    )

    const lightRestoreBtnStyle = { ...style.expand, margin: 0, padding: '2px 8px', fontSize: '11.5px', lineHeight: 1.4 }

    const renderInlinePickCheckbox = ({ label, checked, onChange, inSummary = false }) => h('label', {
      style: {
        display: 'inline-flex', gap: '4px', alignItems: 'center', cursor: 'pointer',
        fontSize: '11.5px', color: ACCENT_MUTED,
      },
      onClick: inSummary ? (ev => { ev?.stopPropagation?.() }) : undefined,
    },
    h('input', {
      type: 'checkbox',
      checked: Boolean(checked),
      onClick: inSummary ? (ev => { ev?.stopPropagation?.() }) : undefined,
      onChange: ev => {
        if (inSummary) ev?.stopPropagation?.()
        onChange?.(ev)
      },
    }),
    h('span', { style: style.meta }, label))

    const renderHeaderRightCluster = (mutedPathNode, ...actions) => {
      const items = [mutedPathNode, ...actions].filter(Boolean)
      if (!items.length) return null
      return h('span', {
        'data-inline-actions': 'true',
        style: { marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' },
      }, ...items)
    }

    /**
     * 按需单条恢复控制器：平时只渲染轻量「恢复旧值」按钮，点击后才就地展开预览与确认面板。
     * 冲突不静默吞：宿主回来的新差异直接替换预览，并要求再确认一次。
     */
    function useRestoreControl({ change, item, card, call, onDone }) {
      const [preview, setPreview] = useState(null)
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [conflict, setConflict] = useState('')
      const [done, setDone] = useState('')
      const [full, setFull] = useState({})
      const seq = change?.seq
      const versions = change?.versions || null
      const srcArgs = versions ? { versions } : { seq }
      const srcLabel = p => (p?.versions ? '#' + p.versions.from + '→#' + p.versions.to : '#' + (p?.seq ?? seq))
      // 已审阅状态以宿主在预览里给出的为准（折叠的大值带内容指纹），客户端不自己重算。
      const expectOf = view => view.expect || {
        path: view.located?.path ?? view.path,
        present: Boolean(view.current?.present),
        ...(view.current?.present ? { value: view.current.value } : {}),
      }
      const load = () => {
        if (busy || !change?.path) return
        setBusy('preview')
        setError('')
        setConflict('')
        setDone('')
        void call('card-diff:preview', { card, ...srcArgs, path: change.path, item }).then(
          value => { setPreview(value); setBusy('') },
          problem => { setError(String(problem?.message || problem)); setBusy('') })
      }
      const collapse = ev => {
        ev?.stopPropagation?.()
        setPreview(null)
        setConflict('')
        setError('')
        setDone('')
      }
      const confirm = ev => {
        ev?.stopPropagation?.()
        if (busy || !preview) return
        const view = preview
        setBusy('write')
        setError('')
        setConflict('')
        void call('card-diff:restore', {
          card, ...srcArgs, path: change.path, item,
          expectedRevision: view.expectedRevision,
          expect: expectOf(view),
        }).then(
          result => {
            setBusy('')
            if (result?.ok) {
              setPreview(null)
              setDone(result.changed
                ? '已恢复：新版本 #' + (result.entry?.seq ?? '?') + '，历史里追加一条新记录'
                : '当前值已经是这条改动的旧值，没有写入')
              onDone?.(result)
              return
            }
            if (result?.preview) {
              setPreview(result.preview)
              setConflict(result.message || '卡在上次预览之后被改过：请确认新差异')
              return
            }
            setError(result?.message || '恢复没有成功')
          },
          problem => { setBusy(''); setError(String(problem?.message || problem)) })
      }
      const readSide = side => {
        if (busy) return
        setBusy('read-' + side)
        setError('')
        const walk = async offset => {
          const chunk = await call('card-diff:restore-value', { card, ...srcArgs, path: change.path, item, side, offset })
          if (!chunk?.present) return ''
          const text = chunk.text || ''
          return chunk.next === null || chunk.next === undefined ? text : text + await walk(chunk.next)
        }
        void walk(0).then(
          text => { setFull(current => ({ ...current, [side]: text })); setBusy('') },
          problem => { setError(String(problem?.message || problem)); setBusy('') })
      }
      const sideText = side => (full[side] !== undefined ? clip(full[side]) : describe(preview[side]))
      const writable = preview?.writable || null
      const via = preview?.via || []
      const foldedBoth = folded(preview?.current) || folded(preview?.target)
      const hasPanel = Boolean(preview || error || conflict || done)

      const renderTrigger = ({ inSummary = false } = {}) => h('button', {
        type: 'button',
        className: BTN_CLASS,
        style: lightRestoreBtnStyle,
        disabled: Boolean(busy),
        onClick: ev => {
          if (inSummary) ev?.stopPropagation?.()
          if (preview) collapse(ev)
          else load()
        },
      }, busy === 'preview' ? '读取中…' : (preview ? '收起预览' : '恢复旧值'))

      const panelNode = hasPanel
        ? h('div', {
          'data-restore-panel': 'true',
          style: { display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '4px', padding: '6px 8px', borderRadius: RADIUS_SM, border: '1px solid ' + ACCENT_BORDER, background: TINT, minWidth: 0 },
        },
        preview
          ? [
            h('div', { key: 'head', style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' } },
              h('span', { style: { ...style.meta, fontWeight: 700, color: ACCENT_INK } }, '恢复预览'),
              h('span', { style: style.meta }, srcLabel(preview) + ' · ' + (preview.action === 'delete' ? '删除该字段' : preview.action === 'none' ? '已相同' : '写回旧值')
                + ' · 覆盖范围 ' + (preview.covered?.changes ?? 0) + ' 处'),
              h('button', {
                type: 'button', className: BTN_CLASS,
                style: { ...lightRestoreBtnStyle, marginLeft: 'auto' },
                disabled: Boolean(busy),
                onClick: collapse,
              }, '收起预览')),
            h('div', { key: 'body', style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
              h('div', { style: { display: 'flex', gap: '10px', alignItems: 'baseline', fontSize: '11.5px' } },
                h('span', { style: style.meta }, '当前值'),
                h('span', { style: { ...style.value, color: RED, textDecoration: 'line-through', opacity: 0.78 } }, sideText('current'))),
              h('div', { style: { display: 'flex', gap: '10px', alignItems: 'baseline', fontSize: '11.5px' } },
                h('span', { style: style.meta }, '目标值'),
                h('span', { style: { ...style.value, color: GREEN } }, sideText('target'))),
              foldedBoth
                ? h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
                  folded(preview.current) ? h('button', { type: 'button', className: BTN_CLASS, style: lightRestoreBtnStyle, disabled: Boolean(busy), onClick: () => readSide('current') },
                    busy === 'read-current' ? '读取中…' : full.current !== undefined ? '重新读取当前值' : '读取完整当前值') : null,
                  folded(preview.target) ? h('button', { type: 'button', className: BTN_CLASS, style: lightRestoreBtnStyle, disabled: Boolean(busy), onClick: () => readSide('target') },
                    busy === 'read-target' ? '读取中…' : full.target !== undefined ? '重新读取目标值' : '读取完整目标值') : null)
                : null,
              via.length
                ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '1px' } },
                  h('span', { style: style.meta }, '按身份重定位（旧索引不直接用）'),
                  via.map((v, index) => h('span', { key: index, style: { ...style.path, opacity: 0.8 } },
                    v.path + ' · ' + (v.key === 'value' ? '内容' : v.key) + ' ' + identityLabel(v.value) + ' · 旧位置 ' + v.from + ' → 当前 ' + v.to)))
                : null,
              (preview.diff?.rows || []).length
                ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '1px', marginTop: '1px' } }, preview.diff.rows.map((row, index) => h(Row, { key: index, row })))
                : null,
              preview.note
                ? h('p', { style: { ...style.meta, fontSize: '11.5px' } }, preview.note)
                : null,
              writable && !writable.ok
                ? h('p', { style: { ...style.value, color: RED, fontSize: '11.5px' } }, (writable.code === 'unsupported' ? '不支持：' : '不可写：') + writable.message)
                : null,
              h('div', { style: { display: 'flex', gap: '6px', alignItems: 'baseline', marginTop: '2px', flexWrap: 'wrap' } },
                writable?.ok
                  ? h('button', { type: 'button', className: BTN_CLASS, style: { ...lightRestoreBtnStyle, borderColor: ACCENT }, disabled: Boolean(busy), onClick: confirm },
                    busy === 'write' ? '写入中…' : conflict ? '确认恢复（已更新的差异）' : '确认恢复')
                  : h('span', { style: style.meta }, '这条改动当前不可写回，不提供确认入口'),
                h('span', { style: style.meta }, '条件写：一次一条，成功后追加新记录'))),
          ]
          : null,
        conflict ? h('p', { style: { ...style.value, color: RED, fontSize: '11.5px' } }, '冲突：' + conflict) : null,
        done ? h('p', { style: { ...style.value, color: GREEN, fontSize: '11.5px' } }, done) : null,
        error ? h('p', { style: { ...style.value, color: RED, fontSize: '11.5px' } }, '恢复失败：' + error) : null)
        : null

      return { renderTrigger, panelNode, preview, busy }
    }

    function StructuralItemRow({ lineText, color, opacity, changePath, seq, item, card, call, onDone, wbReadOnly, isPicked, onToggleItem }) {
      const canRestore = !wbReadOnly && item && (item.op === 'added' || item.op === 'removed')
      const ctrl = useRestoreControl({ change: { path: changePath, seq }, item, card, call, onDone })
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
        h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', minWidth: 0 } },
          h('span', { style: { ...style.path, color, opacity } }, lineText),
          canRestore
            ? renderHeaderRightCluster(
              null,
              typeof onToggleItem === 'function'
                ? renderInlinePickCheckbox({
                  label: '加入整组恢复',
                  checked: isPicked?.({ seq, path: changePath, item }),
                  onChange: () => onToggleItem({ seq, path: changePath, item }),
                })
                : null,
              ctrl.renderTrigger(),
            )
            : null),
        canRestore ? ctrl.panelNode : null)
    }

    function Change({ change, card, call, onRestored, selected, onToggle, isPicked, onToggleItem }) {
      const removed = change.kind === 'removed'
      const added = change.kind === 'added'
      const [cardOpen, setCardOpen] = useState(() => !isLongTextScalar(change))
      const [expanded, setExpanded] = useState(null)
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [detail, setDetail] = useState(false)
      const textual = change.kind === 'changed'
      // 结构条目的 items 只内联首屏；其余按需分页取，总数与折叠量始终如实显示。
      const [extraItems, setExtraItems] = useState(null)
      const [itemsBusy, setItemsBusy] = useState(false)
      const structural = change.structural === true
      const wbReadOnly = isWorldbookScope(change.group, change.path)
      const canSingleScalar = !structural && !wbReadOnly
      const scalarRestore = useRestoreControl({ change: { ...change, seq: change.seq }, card, call, onDone: onRestored })
      const itemsTotal = Number.isFinite(change.itemsTotal) ? change.itemsTotal : (change.items || []).length
      const itemsShown = (change.items || []).length + (extraItems?.length || 0)
      const itemsOmitted = Math.max(0, itemsTotal - itemsShown)
      const loadItems = () => {
        if (itemsBusy) return
        setItemsBusy(true)
        void call('card-diff:items', { card, seq: change.seq, path: change.path, offset: itemsShown })
          .then(
            page => { setExtraItems(current => [...(current || []), ...(page?.items || [])]); setItemsBusy(false) },
            problem => { setError(String(problem?.message || problem)); setItemsBusy(false) })
      }

      const expand = side => {
        if (busy) return
        setBusy(side)
        void readFullValue(call, card, change.seq, change.path, side).then(
          text => { setExpanded({ side, text }); setBusy('') },
          problem => { setError(String(problem?.message || problem)); setBusy('') })
      }

      const line = (side, label) => {
        const sideInfo = change[side]
        const open = expanded?.side === side
        const content = open ? expanded.text : describe(sideInfo)
        const body = h('p', {
          style: { ...style.value, color: label === 'from' ? RED : GREEN, textDecoration: label === 'from' && !removed ? 'line-through' : 'none', opacity: label === 'from' ? 0.72 : 1 },
          'data-side': side,
        },
        open ? clip(content) + (content.length > CLIP ? ' （已读取 ' + content.length + ' 字符）' : '') : content)
        if (!folded(sideInfo) || open) return body
        return h('div', null, body,
          h('button', {
            type: 'button',
            style: style.expand,
            disabled: Boolean(busy),
            onClick: () => expand(side),
          }, busy === side ? '读取中…' : '读取完整值（' + sideInfo.omitted + ' 字符）'))
      }

      const longScalar = isLongTextScalar(change)
      const visibleItems = [...(change.items || []), ...(extraItems || [])]
      const check = !wbReadOnly && typeof onToggle === 'function'
        ? renderInlinePickCheckbox({
          label: '选中',
          checked: selected,
          onChange: () => onToggle({ seq: change.seq, path: change.path }),
          inSummary: true,
        })
        : null
      const fieldLabel = change.label || clientFieldLabel(change.path, change.group)
      const rawPathTrimmed = change.path.replace(/^\//, '')
      const showMutedPath = fieldLabel !== rawPathTrimmed
      const cardBoxStyle = { padding: '6px 8px', marginTop: '4px', borderRadius: RADIUS_SM, border: '1px solid ' + LINE, background: CREAM, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '4px' }
      return h('div', { style: cardBoxStyle },
        h('details', bindDetailsCard(cardOpen, setCardOpen, { 'data-entry-card': change.cardId || change.path }),
        h('summary', bindSummaryClick(cardOpen, setCardOpen),
          h('span', { style: { ...style.badge, color: removed ? RED : added ? GREEN : ACCENT_INK } },
            (removed ? '− 删除' : added ? '+ 新增' : '± 修改')),
          h('strong', { style: { fontSize: '12.5px', overflowWrap: 'anywhere' } }, fieldLabel),
          structural ? h('span', { style: style.badge }, '条目结构 · ' + itemsTotal + ' 处'
            + (itemsOmitted > 0 ? ' · 已显示 ' + itemsShown + ' 条，' + itemsOmitted + ' 条未内联' : '')) : null,
          renderHeaderRightCluster(
            showMutedPath ? change.path : null,
            check,
            canSingleScalar ? scalarRestore.renderTrigger({ inSummary: true }) : null,
          )),
        cardOpen
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '6px' } },
            structural ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
              visibleItems.map((item, index) => h(StructuralItemRow, {
                key: index,
                lineText: itemLineText(item),
                color: item.op === 'removed' ? RED : item.op === 'added' ? GREEN : undefined,
                opacity: item.op === 'moved' ? 0.68 : 0.9,
                changePath: change.path,
                seq: change.seq,
                item,
                card,
                call,
                onDone: onRestored,
                wbReadOnly,
                isPicked,
                onToggleItem,
              }))) : null,
            structural && itemsOmitted > 0
              ? h('button', { type: 'button', style: style.expand, disabled: itemsBusy, onClick: loadItems },
                itemsBusy ? '读取中…' : '读取更多条目（还有 ' + itemsOmitted + ' 条）')
              : null,
            change.group === 'worldbook' && !structural
              ? h(TextDiff, { change, card, call, world: true, autoLoad: true })
              : (textual && (longScalar || detail)
                ? h(TextDiff, { change, card, call, autoLoad: true })
                : [line('from', 'from'), line('to', 'to')]),
            structural || !textual || change.group === 'worldbook' || longScalar || detail ? null : h('div', { style: { marginTop: '2px' } },
              h('button', { type: 'button', className: BTN_CLASS, style: style.expand, onClick: () => setDetail(true) }, '查看行级差异')),
            error ? h('p', { style: { ...style.value, color: RED } }, '读取失败：' + error) : null)
          : null),
        canSingleScalar ? scalarRestore.panelNode : null)
    }

    /**
     * 单条目恢复：保留独立组件接缝，内部复用按需展开控制器。
     */
    function Restore({ change, item, card, call, onDone }) {
      const ctrl = useRestoreControl({ change, item, card, call, onDone })
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0 } },
        h('div', { style: { display: 'flex', justifyContent: 'flex-end' } }, ctrl.renderTrigger()),
        ctrl.panelNode)
    }

    /**
     * 整组恢复：勾选的多条一起预览（目标/当前/目标值、合计条数与指针数），确认后**一次**条件提交。
     * 冲突由宿主整组回一份新预览：这里只替换预览并要求再确认，不自动重写。
     * 上限由宿主给（底层 20 个指针），客户端不自己算——算两套就会说两套话。
     */
    /** 一条选中项从哪来：历史记录（#序号）或全屏两版对比（#旧→#新）。 */
    const batchLabel = item => (item?.versions
      ? '#' + item.versions.from + '→#' + item.versions.to
      : '#' + item.seq)

    function BatchRestore({ card, picks, call, onDone, onClear }) {
      const [preview, setPreview] = useState(null)
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [conflict, setConflict] = useState('')
      const [done, setDone] = useState('')
      const count = picks.length
      const load = () => {
        if (busy) return
        setBusy('preview')
        setError('')
        setConflict('')
        setDone('')
        void call('card-diff:preview-group', { card, items: picks }).then(
          value => { setPreview(value); setBusy('') },
          problem => { setError(String(problem?.message || problem)); setBusy('') })
      }
      // 已相同的行不进确认入参：它没有要写的值，也没有可出示的「已审阅值」。
      // 过滤只发生在 noop 行上——要写的行一条都不许省，它们的 expect 仍由宿主逐条核对。
      const writing = (view) => (view.items || []).filter(item => item.action !== 'none')
      const confirm = () => {
        if (busy || !preview) return
        const view = preview
        // 全部已相同：确认就是「确认不需要写」。不发一次注定被宿主当空操作挡回的请求。
        if (!writing(view).length) {
          setPreview(null)
          setConflict('')
          setError('')
          setDone('所选条目都已经等于目标值，没有写入：卡一个字节没动')
          return
        }
        setBusy('write')
        setError('')
        setConflict('')
        void call('card-diff:restore-group', {
          card,
          expectedRevision: view.expectedRevision,
          items: writing(view).map(item => ({
            ...(item.versions ? { versions: item.versions } : { seq: item.seq }),
            path: item.path, item: item.item, expect: item.expect,
          })),
        }).then(
          result => {
            setBusy('')
            if (result?.ok) {
              setPreview(null)
              setDone(result.changed
                ? '已整组恢复 ' + (result.count ?? count) + ' 条（' + (result.ops ?? 0) + ' 个指针一次提交）：新版本 #'
                  + (result.entry?.seq ?? '?') + '，历史里追加一条新记录'
                : (result.message || '所选条目都已经等于目标值，没有写入'))
              // 成功后不清空勾选：那几条现在已经是目标值，再预览只会得到 noop——比自动清空更好读。
              // 用户点「清空勾选」才是明确的意思。
              onDone?.(result)
              return
            }
            if (result?.preview) {
              setPreview(result.preview)
              setConflict(result.message || '卡在上次预览之后被改过：请确认新差异')
              return
            }
            setError(result?.message || '整组恢复没有成功')
          },
          problem => { setBusy(''); setError(String(problem?.message || problem)) })
      }
      const writable = preview?.writable || null
      const noopCount = (preview?.items || []).filter(item => item.action === 'none').length
      const writeCount = (preview?.items || []).length - noopCount
      if (!count && !preview) return null
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px', marginTop: '3px', padding: '5px 7px', borderRadius: '5px', border: '1px solid ' + LINE, background: TINT }, 'data-batch': 'restore' },
        h('div', { style: { display: 'flex', gap: '6px', alignItems: 'baseline', flexWrap: 'wrap' } },
          h('span', { style: { ...style.meta, fontWeight: 700, opacity: 0.85 } }, '整组恢复'),
          h('span', { style: style.meta }, count ? '已勾选 ' + count + ' 条' : '还没有勾选任何条目'),
          preview
            ? h('span', { style: style.meta }, '· 实际写 ' + preview.count + ' 条 / ' + preview.ops + ' 个指针'
              + (noopCount ? '（另 ' + noopCount + ' 条已相同，不写）' : '')
              + '（底层单次上限 ' + preview.limit + '）')
            : null,
          h('span', { style: { marginLeft: 'auto', display: 'flex', gap: '6px' } },
            count ? h('button', { type: 'button', style: { ...style.expand, margin: 0 }, disabled: Boolean(busy), onClick: onClear }, '清空勾选') : null,
            preview
              ? h('button', { type: 'button', style: { ...style.expand, margin: 0 }, disabled: Boolean(busy), onClick: () => { setPreview(null); setConflict(''); setError('') } }, '收起预览')
              : h('button', { type: 'button', style: { ...style.expand, margin: 0 }, disabled: Boolean(busy) || !count, onClick: load },
                busy === 'preview' ? '读取中…' : '预览整组恢复'))),
        preview
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
            preview.items.map((item, index) => h('div', { key: index, style: { display: 'flex', flexDirection: 'column', gap: '1px', paddingLeft: '6px', borderLeft: '2px solid ' + LINE } },
              h('span', { style: style.path }, batchLabel(item) + ' ' + item.path + ' · '
                + (item.action === 'delete' ? '删除该字段' : item.action === 'none' ? '已相同（不写）' : '写回旧值')
                + (item.via?.length ? ' · 按身份重定位到 ' + item.located.path : '')),
              h('div', { style: { display: 'flex', gap: '10px', alignItems: 'baseline', fontSize: '11.5px' } },
                h('span', { style: style.meta }, '当前'),
                h('span', { style: { ...style.value, color: RED, textDecoration: 'line-through', opacity: 0.78 } }, describe(item.current))),
              h('div', { style: { display: 'flex', gap: '10px', alignItems: 'baseline', fontSize: '11.5px' } },
                h('span', { style: style.meta }, '目标'),
                h('span', { style: { ...style.value, color: GREEN } }, describe(item.target))),
              item.note ? h('span', { style: { ...style.meta, fontSize: '11px' } }, item.note) : null)),
            writable && !writable.ok
              ? h('p', { style: { ...style.value, color: RED, fontSize: '11.5px' } },
                (writable.code === 'unsupported' ? '不支持：' : writable.code === 'too-large' ? '超限：' : '不可写：')
                + writable.message)
              : null,
            h('div', { style: { display: 'flex', gap: '6px', alignItems: 'baseline', marginTop: '2px' } },
              writable?.ok
                ? h('button', { type: 'button', style: { ...style.expand, margin: 0, borderColor: 'color-mix(in srgb, currentColor 34%, transparent)' }, disabled: Boolean(busy), onClick: confirm },
                  busy === 'write' ? '提交中…' : conflict ? '确认整组恢复（已更新的差异）' : '确认整组恢复')
                : h('span', { style: style.meta }, '整组当前不可写回，不提供确认入口'),
              h('span', { style: style.meta }, '一次条件提交整组：要么全成、要么全不写；冲突整组重审')))
          : null,
        conflict ? h('p', { style: { ...style.value, color: RED, fontSize: '11.5px' } }, '冲突：' + conflict) : null,
        done ? h('p', { style: { ...style.value, color: GREEN, fontSize: '11.5px' } }, done) : null,
        error ? h('p', { style: { ...style.value, color: RED, fontSize: '11.5px' } }, '整组恢复失败：' + error) : null)
    }

    const itemSymbol = op => (op === 'added' ? '+' : op === 'removed' ? '−' : op === 'moved' ? '→' : '±')
    const identityText = item => {
      const kind = item.identity?.kind
      if (!kind) return ''
      // 纯字符串数组的身份是内容本身，不是下标；标成 name <数字> 会让人以为是某个条目的 name 字段。
      const name = kind === 'uid' ? 'uid' : kind === 'id' ? 'id' : kind === 'name' ? 'name' : '内容'
      return name + ' ' + identityLabel(item.identity.value)
    }
    const itemLineText = item => {
      const idPart = identityText(item)
      if (item.identity?.kind === 'value') return itemSymbol(item.op) + ' ' + idPart
      const prev = item.preview ? clip(item.preview) : ''
      return itemSymbol(item.op) + (idPart ? ' ' + idPart : '') + (prev ? ' ' + prev : '')
    }

    function formatEntryCardHeader(ec) {
      const e = ec.entry || {}
      if (ec.group === 'greetings') {
        const pFrom = e.indexFrom !== null && e.indexFrom !== undefined ? '#' + (e.indexFrom + 1) : ''
        const pTo = e.indexTo !== null && e.indexTo !== undefined ? '#' + (e.indexTo + 1) : ''
        const pos = pFrom && pTo && pFrom !== pTo ? pFrom + ' → ' + pTo : (pTo || pFrom)
        const summary = e.titleTo || e.titleFrom || ''
        return { title: '开场白 ' + pos + (summary ? ' · ' + summary : ''), idBadge: '' }
      }
      const dFrom = e.titleFrom || (e.hintFrom ? '（无名称 · ' + e.hintFrom + '）' : '')
      const dTo = e.titleTo || (e.hintTo ? '（无名称 · ' + e.hintTo + '）' : '')
      const title = dFrom && dTo && dFrom !== dTo ? dFrom + ' → ' + dTo : (dTo || dFrom || '（无名称）')
      const idBadge = e.idFrom && e.idTo && e.idFrom !== e.idTo
        ? '#' + e.idFrom + ' → #' + e.idTo
        : ((e.idTo || e.idFrom) ? '#' + (e.idTo || e.idFrom) : '')
      return { title, idBadge }
    }

    function greetingIdentitySuffix(ec) {
      if (ec.identityPreview !== undefined) {
        return ec.identityLength > CLIP
          ? ec.identityPreview + '（身份已截短，共 ' + ec.identityLength + ' 字）'
          : ec.identityPreview
      }
      const raw = ec.kind === 'removed' ? ec.from?.value : ec.to?.value
      return typeof raw === 'string' ? identityLabel(raw) : (ec.entry?.titleTo || ec.entry?.titleFrom || '')
    }

    function hydratePassThrough(cards, rawChanges) {
      if (!Array.isArray(cards)) return fallbackCardsFromChanges(rawChanges)
      const byPath = new Map((rawChanges || []).map(ch => [ch.path, ch]))
      return cards.map(c => (c.passThrough && byPath.has(c.path) ? byPath.get(c.path) : c))
    }

    function fallbackCardsFromChanges(changes) {
      const COLLECTION_GROUPS = new Set(['greetings', 'worldbook', 'regex', 'scripts'])
      const out = []
      for (const ch of changes || []) {
        if (ch.structural && COLLECTION_GROUPS.has(ch.group)) {
          const items = ch.items || []
          for (const it of items) {
            const isRem = it.op === 'removed'
            const idx = isRem ? it.indexFrom : it.indexTo
            const val = it.identity?.kind === 'value' ? it.identity.value : (it.preview || '')
            const firstLine = String(val).split(/\r?\n/).find(s => s.trim())?.trim().slice(0, 72) || ''
            out.push({
              cardId: ch.path + '#@' + it.op + ':' + (idx ?? 0),
              aggregated: true,
              group: ch.group,
              kind: it.op === 'moved' ? 'moved' : (isRem ? 'removed' : 'added'),
              path: ch.path + '/' + (idx ?? 0),
              containerPath: ch.path,
              from: isRem ? (typeof val === 'string' && ch.group === 'greetings' ? { present: true, value: val } : ch.from) : { present: false },
              to: !isRem ? (typeof val === 'string' && ch.group === 'greetings' ? { present: true, value: val } : ch.to) : { present: false },
              entry: {
                titleFrom: isRem ? firstLine : '', titleTo: !isRem ? firstLine : '',
                hintFrom: '', hintTo: '',
                idFrom: it.identity?.kind !== 'value' && isRem ? String(it.identity?.value || '') : (isRem && idx != null ? String(idx + 1) : ''),
                idTo: it.identity?.kind !== 'value' && !isRem ? String(it.identity?.value || '') : (!isRem && idx != null ? String(idx + 1) : ''),
                indexFrom: it.indexFrom ?? null, indexTo: it.indexTo ?? null,
                moved: it.op === 'moved',
              },
              ...(ch.group === 'greetings' ? { identityPreview: clip(String(val)), identityLength: String(val).length } : {}),
              ...(ch.group !== 'worldbook' && (it.op === 'added' || it.op === 'removed')
                ? { restoreTarget: { path: ch.path, item: { op: it.op, kind: it.kind, ...(it.indexFrom !== undefined ? { indexFrom: it.indexFrom } : {}), ...(it.indexTo !== undefined ? { indexTo: it.indexTo } : {}) } } }
                : {}),
              fields: [],
            })
          }
          continue
        }
        if (ch.structural) {
          out.push({
            cardId: ch.path + '#array', listKind: 'array', group: ch.group, kind: ch.kind, path: ch.path, structural: true,
            itemsTotal: Number.isFinite(ch.itemsTotal) ? ch.itemsTotal : (ch.items || []).length,
            itemsOmitted: Math.max(0, (Number.isFinite(ch.itemsTotal) ? ch.itemsTotal : (ch.items || []).length) - (ch.items || []).length),
            arrayItems: (ch.items || []).map(it => ({ op: it.op, label: String(it.identity?.value ?? it.preview ?? ''), indexFrom: it.indexFrom ?? null, indexTo: it.indexTo ?? null, item: it })),
          })
          continue
        }
        const sideObj = ch.kind === 'removed' ? ch.from?.value : (ch.kind === 'added' ? ch.to?.value : null)
        if (sideObj && typeof sideObj === 'object' && !Array.isArray(sideObj)) {
          const fields = Object.entries(sideObj).map(([k, v]) => {
            const disp = typeof v === 'string' ? v : (v === null || typeof v !== 'object' ? String(v) : JSON.stringify(v))
            const side = { present: true, value: disp }
            return { path: ch.path + '/' + k, relPath: '/' + k, label: k, kind: ch.kind, from: ch.kind === 'removed' ? side : { present: false }, to: ch.kind === 'added' ? side : { present: false } }
          })
          out.push({ cardId: ch.path + '#object', listKind: 'object', group: ch.group, kind: ch.kind, path: ch.path, ...(ch.group === 'worldbook' ? {} : { restoreTarget: { path: ch.path } }), fields })
          continue
        }
        out.push(ch)
      }
      return out
    }

    const isRichTextField = field => Boolean(
      field?.multiline
      || folded(field?.from)
      || folded(field?.to)
      || String(field?.from?.value ?? '').includes('\n')
      || String(field?.to?.value ?? '').includes('\n'),
    )

    const compactSideText = side => {
      if (!side || !side.present) return { ok: true, missing: true, text: '（不存在）' }
      if (Number.isFinite(side.omitted)) return { ok: false }
      const val = side.value
      if (val === null) return { ok: true, text: 'null' }
      if (typeof val === 'boolean') return { ok: true, text: val ? '是' : '否' }
      if (typeof val === 'number') return { ok: true, text: String(val) }
      if (typeof val === 'string') {
        if (val.length > 120 || /[\r\n]/.test(val)) return { ok: false }
        return { ok: true, text: val === '' ? '（空文本）' : val }
      }
      if (Array.isArray(val)) {
        if (val.length === 0) return { ok: true, text: '（空数组）' }
        if (val.every(v => v === null || typeof v !== 'object')) {
          const joined = val.map(v => String(v ?? '')).join('、')
          if (joined.length <= 120 && !/[\r\n]/.test(joined)) return { ok: true, text: joined }
        }
        return { ok: false }
      }
      return { ok: false }
    }

    const isCompactSettingField = field => {
      if (!field || (!field.from && !field.to) || (!field.from?.present && !field.to?.present)) return false
      return compactSideText(field.from).ok && compactSideText(field.to).ok
    }

    const partitionCompactFields = fields => {
      const compactFields = []
      const richFields = []
      for (const f of fields || []) {
        if (isCompactSettingField(f)) compactFields.push(f)
        else richFields.push(f)
      }
      return { compactFields, richFields }
    }

    function CompactSettingRow({ field, group, seq, versions, card, call, onRestored, wbReadOnly, isPicked, onToggle }) {
      const fieldLabel = field.label || clientFieldLabel(field.relPath || field.path, group)
      const rawRel = field.relPath || field.path || ''
      const showMutedPath = rawRel && fieldLabel !== rawRel.replace(/^\//, '')
      const leftText = compactSideText(field.from).text
      const rightText = compactSideText(field.to).text
      const rt = wbReadOnly ? null : field.restoreTarget
      const targetRef = rt ? (versions ? { path: rt.path, item: rt.item, versions } : { seq, path: rt.path, item: rt.item }) : null
      const ctrl = useRestoreControl({
        change: { path: rt?.path || '', ...(versions ? { versions } : { seq }) },
        item: rt?.item,
        card,
        call,
        onDone: onRestored,
      })
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px', padding: '4px 6px', borderRadius: '4px', background: CREAM, border: '1px solid ' + LINE, minWidth: 0 } },
        h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', fontSize: '12.5px', minWidth: 0 } },
          h('strong', { style: { color: ACCENT_INK, overflowWrap: 'anywhere' } }, fieldLabel),
          showMutedPath ? h('span', { style: SUB_PATH_STYLE }, rawRel) : null,
          h('span', { style: style.meta }, '·'),
          field.kind === 'added'
            ? h('span', { style: { color: GREEN, overflowWrap: 'anywhere' } }, '+ ' + rightText)
            : field.kind === 'removed'
              ? h('span', { style: { color: RED, textDecoration: 'line-through', opacity: 0.8, overflowWrap: 'anywhere' } }, '− ' + leftText)
              : [
                h('span', { key: 'l', style: { color: RED, textDecoration: 'line-through', opacity: 0.78, overflowWrap: 'anywhere' } }, leftText),
                h('span', { key: 'a', style: style.meta }, ' → '),
                h('span', { key: 'r', style: { color: GREEN, overflowWrap: 'anywhere' } }, rightText),
              ],
          rt
            ? renderHeaderRightCluster(
              null,
              typeof onToggle === 'function'
                ? renderInlinePickCheckbox({
                  label: '加入整组恢复',
                  checked: isPicked?.(targetRef),
                  onChange: () => onToggle(targetRef),
                })
                : null,
              ctrl.renderTrigger(),
            )
            : null),
        rt ? ctrl.panelNode : null)
    }

    const renderCompactSettingsSection = (compactFields, opts) => (
      compactFields.length
        ? h('div', {
          'data-compact-settings': 'true',
          style: { display: 'flex', flexDirection: 'column', gap: '4px', padding: '6px', borderRadius: RADIUS_SM, border: '1px solid ' + LINE, background: SURFACE, minWidth: 0 },
        }, compactFields.map((f, idx) => h(CompactSettingRow, { key: f.path || idx, field: f, ...opts })))
        : null
    )

    function ReadableFieldLine({ seq, cardId, group, field, card, call, onRestored, isPicked, onToggleItem, autoDiff }) {
      const [full, setFull] = useState({})
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [showDiff, setShowDiff] = useState(Boolean(autoDiff && field.kind === 'changed'))
      const wbReadOnly = isWorldbookScope(group, field.path)
      const rt = wbReadOnly ? null : field.restoreTarget
      const ctrl = useRestoreControl({ change: { path: rt?.path || '', seq }, item: rt?.item, card, call, onDone: onRestored })
      const readSide = side => {
        if (busy) return
        setBusy(side)
        setError('')
        void readFullValue(call, card, seq, field.path, side, { cardId, fieldPath: field.relPath }).then(
          text => { setFull(cur => ({ ...cur, [side]: text })); setBusy('') },
          problem => { setError(String(problem?.message || problem)); setBusy('') })
      }
      const renderSide = (side, color, strike) => {
        const info = field[side]
        if (!info?.present) return null
        const hasFull = full[side] !== undefined
        const content = hasFull
          ? (full[side].length > 2000 ? full[side].slice(0, 2000) + ' …（已读取 ' + full[side].length + ' 字符）' : full[side] + (full[side].length > CLIP ? ' （已读取 ' + full[side].length + ' 字符）' : ''))
          : describe(info)
        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
          h('p', {
            style: { ...style.value, fontSize: '14px', color, textDecoration: strike ? 'line-through' : 'none', opacity: strike ? 0.78 : 1 },
            'data-side': side,
          }, content),
          folded(info) && !hasFull
            ? h('button', { type: 'button', style: style.expand, disabled: Boolean(busy), onClick: () => readSide(side) },
              busy === side ? '读取中…' : '读取完整值（' + info.omitted + ' 字符）')
            : null)
      }
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px', padding: '4px 0 4px 8px', borderLeft: '2px solid ' + LINE } },
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' } },
          h('strong', { style: { fontSize: '12px', color: ACCENT_INK } }, field.label || field.relPath || field.path),
          h('span', { style: SUB_PATH_STYLE }, field.relPath || field.path),
          rt
            ? renderHeaderRightCluster(
              null,
              typeof onToggleItem === 'function'
                ? renderInlinePickCheckbox({
                  label: '加入整组恢复',
                  checked: isPicked?.({ seq, path: rt.path, item: rt.item }),
                  onChange: () => onToggleItem({ seq, path: rt.path, item: rt.item }),
                })
                : null,
              ctrl.renderTrigger(),
            )
            : null),
        rt ? ctrl.panelNode : null,
        field.kind === 'changed' && showDiff
          ? h(TextDiff, { change: { path: field.path, seq }, cardId, fieldPath: field.relPath, card, call, autoLoad: true })
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
            field.kind !== 'added' ? renderSide('from', RED, field.kind === 'changed') : null,
            field.kind !== 'removed' ? renderSide('to', GREEN, false) : null),
        field.kind === 'changed' && !showDiff
          ? h('button', { type: 'button', className: BTN_CLASS, style: style.expand, onClick: () => setShowDiff(true) }, '查看行级差异')
          : null,
        error ? h('p', { style: { ...style.value, color: RED } }, '读取失败：' + error) : null)
    }

    function TimelineEntryCard({ item: ec, seq, card, call, onRestored, isPicked, onToggleItem }) {
      const [opened, setOpened] = useState(false)
      const [extraArrItems, setExtraArrItems] = useState(null)
      const [arrBusy, setArrBusy] = useState(false)
      const [arrErr, setArrErr] = useState('')
      const isMovedOnly = ec.kind === 'moved'
      const wbReadOnly = isWorldbookScope(ec.group, ec.path)
      const cardRt = !wbReadOnly && !isMovedOnly ? ec.restoreTarget : null
      const cardRestore = useRestoreControl({ change: { path: cardRt?.path || '', seq }, item: cardRt?.item, card, call, onDone: onRestored })

      if (!ec.aggregated && !ec.listKind) {
        return h(Change, {
          change: { ...ec, seq }, card, call, onRestored,
          selected: typeof isPicked === 'function' && isPicked({ seq, path: ec.path }),
          onToggle: typeof onToggleItem === 'function' ? onToggleItem : undefined,
          isPicked, onToggleItem,
        })
      }

      const cardBoxStyle = { padding: '6px 8px', marginTop: '4px', borderRadius: RADIUS_SM, border: '1px solid ' + LINE, background: CREAM, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '4px' }

      if (ec.listKind === 'array') {
        const baseItems = ec.arrayItems || []
        const allItems = [...baseItems, ...(extraArrItems || [])]
        const total = Number.isFinite(ec.itemsTotal) ? ec.itemsTotal : allItems.length
        const omitted = Math.max(0, total - allItems.length)
        const loadMoreItems = () => {
          if (arrBusy) return
          setArrBusy(true)
          void call('card-diff:items', { card, seq, path: ec.path, offset: allItems.length }).then(
            page => {
              const more = (page?.items || []).map(it => ({ op: it.op, label: String(it.identity?.value ?? it.preview ?? ''), indexFrom: it.indexFrom ?? null, indexTo: it.indexTo ?? null, item: { op: it.op, kind: it.kind, indexFrom: it.indexFrom, indexTo: it.indexTo } }))
              setExtraArrItems(cur => [...(cur || []), ...more]); setArrBusy(false)
            },
            err => { setArrErr(String(err?.message || err)); setArrBusy(false) })
        }
        const arrLabel = ec.label || clientFieldLabel(ec.path, ec.group)
        const showMutedPath = arrLabel !== ec.path.replace(/^\//, '')
        return h('div', { style: cardBoxStyle },
          h('details', bindDetailsCard(opened, setOpened, { 'data-entry-card': ec.cardId || ec.path }),
          h('summary', bindSummaryClick(opened, setOpened),
            h('span', { style: { ...style.badge, color: ec.kind === 'removed' ? RED : ec.kind === 'added' ? GREEN : ACCENT_INK } },
              (ec.kind === 'removed' ? '− 删除' : ec.kind === 'added' ? '+ 新增' : '± 修改')),
            h('strong', { style: { fontSize: '12.5px', overflowWrap: 'anywhere' } }, arrLabel),
            h('span', { style: style.badge }, '列表变更 · ' + total + ' 处'),
            renderHeaderRightCluster(
              showMutedPath ? ec.path : null,
              cardRt && typeof onToggleItem === 'function'
                ? renderInlinePickCheckbox({
                  label: '选中',
                  checked: isPicked?.({ seq, path: cardRt.path }),
                  onChange: () => onToggleItem({ seq, path: cardRt.path }),
                  inSummary: true,
                })
                : null,
              cardRt ? cardRestore.renderTrigger({ inSummary: true }) : null,
            )),
          opened
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px', marginTop: '6px' } },
              allItems.map((it, idx) => h(StructuralItemRow, {
                key: idx,
                lineText: itemSymbol(it.op) + ' ' + it.label
                  + (it.op === 'moved' && it.indexFrom !== null && it.indexTo !== null ? ' （#' + (it.indexFrom + 1) + ' → #' + (it.indexTo + 1) + '）' : ''),
                color: it.op === 'removed' ? RED : it.op === 'added' ? GREEN : undefined,
                changePath: ec.path,
                seq,
                item: it.item,
                card,
                call,
                onDone: onRestored,
                wbReadOnly,
                isPicked,
                onToggleItem,
              })),
              omitted > 0
                ? h('button', { type: 'button', style: style.expand, disabled: arrBusy, onClick: loadMoreItems },
                  arrBusy ? '读取中…' : '读取更多条目（还有 ' + omitted + ' 条）')
                : null,
              arrErr ? h('p', { style: { ...style.value, color: RED } }, '读取失败：' + arrErr) : null)
            : null),
          cardRt ? cardRestore.panelNode : null)
      }

      if (ec.listKind === 'object') {
        const objLabel = ec.label || clientFieldLabel(ec.path, ec.group)
        const showMutedPath = objLabel !== ec.path.replace(/^\//, '')
        const { compactFields, richFields } = partitionCompactFields(ec.fields || [])
        return h('div', { style: cardBoxStyle },
          h('details', bindDetailsCard(opened, setOpened, { 'data-entry-card': ec.cardId || ec.path }),
          h('summary', bindSummaryClick(opened, setOpened),
            h('span', { style: { ...style.badge, color: ec.kind === 'removed' ? RED : GREEN } },
              (ec.kind === 'removed' ? '− 删除' : '+ 新增')),
            h('strong', { style: { fontSize: '12.5px', overflowWrap: 'anywhere' } }, objLabel),
            h('span', { style: style.badge }, (ec.fields || []).length + ' 个子项'),
            renderHeaderRightCluster(
              showMutedPath ? ec.path : null,
              cardRt && typeof onToggleItem === 'function'
                ? renderInlinePickCheckbox({
                  label: '选中',
                  checked: isPicked?.({ seq, path: cardRt.path }),
                  onChange: () => onToggleItem({ seq, path: cardRt.path }),
                  inSummary: true,
                })
                : null,
              cardRt ? cardRestore.renderTrigger({ inSummary: true }) : null,
            )),
          opened
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '6px', minWidth: 0 } },
              renderCompactSettingsSection(compactFields, {
                group: ec.group, seq, card, call, onRestored, wbReadOnly, isPicked, onToggle: onToggleItem,
              }),
              renderRichDiffSection(richFields, (f, idx) => h(ReadableFieldLine, {
                key: f.path || idx, seq, cardId: ec.cardId, group: ec.group, field: f, card, call, onRestored, isPicked, onToggleItem,
                autoDiff: f.kind === 'changed',
              })))
            : null),
          cardRt ? cardRestore.panelNode : null)
      }

      // 集合条目变更卡片（默认收起详情）
      const { title, idBadge } = formatEntryCardHeader(ec)
      const e = ec.entry || {}
      const sym = itemSymbol(ec.kind)
      const moveBadge = e.moved && e.indexFrom !== null && e.indexTo !== null
        ? '顺序 #' + (e.indexFrom + 1) + ' → #' + (e.indexTo + 1) + (ec.kind === 'moved' ? '（内容未变）' : '')
        : ''
      const changedSummary = changedSummaryOfCard(ec)

      const subTargets = !wbReadOnly && ec.kind === 'changed' && !cardRt
        ? (ec.fields || []).map(f => f.restoreTarget).filter(Boolean).map(t => ({ seq, path: t.path, item: t.item }))
        : []
      const subPickedCount = subTargets.filter(t => Boolean(isPicked?.(t))).length
      const allSubPicked = subTargets.length > 0 && subPickedCount === subTargets.length

      return h('div', { style: cardBoxStyle },
        isMovedOnly
          ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' } },
            h('span', { style: style.badge }, '→ 顺序调整'),
            h('strong', { style: { fontSize: '12.5px', overflowWrap: 'anywhere' } }, title),
            idBadge ? h('span', { style: style.badge }, idBadge) : null,
            moveBadge ? h('span', { style: style.meta }, moveBadge) : null,
            h('span', { style: { ...style.meta, ...style.path, opacity: 0.58, fontSize: '11px', marginLeft: 'auto' } }, ec.path))
          : h('details', bindDetailsCard(opened, setOpened, { 'data-entry-card': ec.cardId }),
          h('summary', bindSummaryClick(opened, setOpened),
            h('span', { style: { ...style.badge, color: ec.kind === 'removed' ? RED : ec.kind === 'added' ? GREEN : ACCENT_INK } },
              sym + ' ' + (ec.kind === 'removed' ? '删除' : ec.kind === 'added' ? '新增' : '修改')),
            h('strong', { style: { fontSize: '12.5px', overflowWrap: 'anywhere' } }, title),
            idBadge ? h('span', { style: style.badge }, idBadge) : null,
            moveBadge ? h('span', { style: style.badge }, moveBadge) : null,
            changedSummary ? h('span', { style: { ...style.badge, borderColor: ACCENT_BORDER, color: ACCENT_INK } }, changedSummary) : null,
            renderHeaderRightCluster(
              ec.path,
              cardRt && typeof onToggleItem === 'function'
                ? renderInlinePickCheckbox({
                  label: '加入整组恢复',
                  checked: isPicked?.({ seq, path: cardRt.path, item: cardRt.item }),
                  onChange: () => onToggleItem({ seq, path: cardRt.path, item: cardRt.item }),
                  inSummary: true,
                })
                : null,
              cardRt ? cardRestore.renderTrigger({ inSummary: true }) : null,
              subTargets.length > 0 && typeof onToggleItem === 'function'
                ? renderInlinePickCheckbox({
                  label: '整条改动加入整组恢复（已选 ' + subPickedCount + ' / ' + subTargets.length + ' 项）',
                  checked: allSubPicked,
                  onChange: () => onToggleItem(subTargets),
                  inSummary: true,
                })
                : null,
            )),
          opened
            ? (() => {
              const { compactFields, richFields } = partitionCompactFields(ec.fields || [])
              return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '6px', minWidth: 0 } },
                ec.group === 'greetings'
                  ? h('div', { 'data-long-diff-section': 'true', style: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 } },
                    h(ReadableFieldLine, {
                      seq, cardId: ec.cardId, group: ec.group,
                      field: { path: ec.path, relPath: '/', label: '开场白正文', kind: ec.kind, from: ec.from, to: ec.to, restoreTarget: null },
                      card, call, onRestored, isPicked, onToggleItem, autoDiff: ec.kind === 'changed',
                    }))
                  : [
                    renderCompactSettingsSection(compactFields, {
                      group: ec.group, seq, card, call, onRestored, wbReadOnly, isPicked, onToggle: onToggleItem,
                    }),
                    renderRichDiffSection(richFields, (f, idx) => h(ReadableFieldLine, {
                      key: f.path || idx, seq, cardId: ec.cardId, group: ec.group, field: f, card, call, onRestored, isPicked, onToggleItem,
                      autoDiff: f.kind === 'changed',
                    })),
                  ])
            })()
            : null),
        ec.group === 'greetings' && (ec.kind === 'added' || ec.kind === 'removed')
          ? h('span', { style: { ...style.path, color: ec.kind === 'removed' ? RED : GREEN, opacity: 0.9 } },
            (ec.kind === 'removed' ? '− 内容 ' : '+ 内容 ') + greetingIdentitySuffix(ec))
          : null,
        cardRt ? cardRestore.panelNode : null)
    }
    /** 一条记录：按分组折叠，核心组默认展开，其余折叠；标题可点开。 */
    function Entry({ entry, card, call, onRestored, onMetadata, picked, onPick, batch }) {
      const groups = entry.groups || []
      const [open, setOpen] = useState(null)
      // 未内联的改动：分页读回来，追加到对应分组下，不丢也不假装没有。
      const [extra, setExtra] = useState(null)
      const [extraCards, setExtraCards] = useState(null)
      const [moreBusy, setMoreBusy] = useState(false)
      const [moreError, setMoreError] = useState('')
      // 读到末尾（next 为 null）就不再显示「还有 N 项」：老格式条目没有可重算的完整枚举。
      const [drained, setDrained] = useState(false)
      const total = Number.isFinite(entry.changesTotal)
        ? entry.changesTotal
        : entry.changes.length + (Number(entry.truncated) > 0 ? Number(entry.truncated) : 0)
      const shown = entry.changes.length + (extra?.length || 0)
      // 旧格式条目只有 truncated、没有可重算的完整正文：不显示会失败的按钮，直接说明读不到。
      const unresolvable = entry.changesReadable === false
      const hidden = drained ? 0 : Math.max(0, total - shown)
      const loadMore = () => {
        if (moreBusy || !hidden) return
        setMoreBusy(true)
        setMoreError('')
        void call('card-diff:changes', { card, seq: entry.seq, offset: shown, maxChanges: 200 }).then(
          page => {
            setExtra(current => [...(current || []), ...(page?.changes || [])])
            setExtraCards(current => [...(current || []), ...hydratePassThrough(page?.entryCards, page?.changes || [])])
            if (page?.next === null || page?.next === undefined) setDrained(true)
            setMoreBusy(false)
          },
          problem => { setMoreError(String(problem?.message || problem)); setMoreBusy(false) })
      }
      const isOpen = id => (open ? open.has(id) : Boolean(groups.find(group => group.id === id)?.open))
      const toggle = id => setOpen(current => {
        const base = current || new Set(groups.filter(group => group.open).map(group => group.id))
        const next = new Set(base)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
      const baseCards = hydratePassThrough(entry.entryCards, entry.changes)
      const allCards = [...baseCards, ...(extraCards || [])]
      const byGroup = new Map()
      // 追加回来的改动可能属于尚未出现过的分组，按 GROUP_ORDER 补进渲染列表。
      for (const item of allCards) {
        const id = item.group || 'other'
        if (!byGroup.has(id)) byGroup.set(id, [])
        byGroup.get(id).push(item)
      }
      const groupList = [...groups]
      for (const id of byGroup.keys()) if (!groupList.some(group => group.id === id)) groupList.push({ id, label: GROUP_LABELS[id] || id, open: false })
      const visibleGroups = groupList.filter(g => (byGroup.get(g.id) || []).length > 0 || hidden > 0)
      return h('section', { key: entry.seq, style: style.entry },
        entry.summary ? h('strong', { style: { fontSize: '14px', overflowWrap: 'anywhere' } }, entry.summary) : null,
        h('div', { style: style.entryHead },
          h('span', null, '#' + entry.seq + ' · ' + String(entry.at || '').replace('T', ' ').slice(0, 19)),
          h('span', { style: { display: 'flex', gap: '6px', alignItems: 'baseline', flexWrap: 'wrap', justifyContent: 'flex-end' } },
            entry.hidden ? h('span', { style: { ...style.meta, color: RED } }, '已隐藏') : null,
            typeof onMetadata === 'function' ? h('button', { type: 'button', style: { ...style.expand, margin: 0 }, onClick: () => onMetadata(entry, 'hide', !entry.hidden) }, entry.hidden ? '取消隐藏' : '隐藏') : null,
            typeof onMetadata === 'function' ? h('button', { type: 'button', style: { ...style.expand, margin: 0 }, onClick: () => {
              const next = typeof globalThis.prompt === 'function' ? globalThis.prompt('为这条历史添加标注（留空则清除）', entry.annotation || '') : null
              if (next !== null) onMetadata(entry, 'annotate', next)
            } }, entry.annotation ? '编辑标注' : '标注') : null,
            h('span', null, total + ' 项'
              + (hidden > 0 ? ' · 已显示 ' + shown + ' 项，另有 ' + hidden + ' 项未展开' : '')
              + (unresolvable && entry.truncated > 0 ? '（旧格式记录只存总数，无法逐条读取）' : '')
              + (entry.notifications > 1 ? ' · 本条含 ' + entry.notifications + ' 次写入' : '')
              // 单条恢复才有「哪条记录的哪个路径」；成组恢复是一组条目，按条数说，别拼出一个不存在的字段。
              + (entry.restore
                ? (entry.restore.action === 'group'
                  ? ' · 整组恢复 ' + (Number(entry.restore.count) || 0) + ' 条'
                  : ' · 恢复自 #' + entry.restore.seq + ' ' + (entry.restore.path || ''))
                : '')
              + (entry.unstable ? ' · 间隔' : '')),
            h(Copy, { label: '复制这条', args: { card, seq: entry.seq }, call, quiet: true }))),
        // 来源只在拿到真实线索时才说「工作台」，且一律注明推断；没线索就说未知。
        h('span', { style: { ...style.meta, fontSize: '11px' }, 'data-source': entry.source?.kind || 'unknown' }, sourceText(entry.source)),
        entry.annotation ? h('p', { style: { ...style.meta, margin: 0, overflowWrap: 'anywhere' }, 'data-history-annotation': String(entry.seq) }, '标注：' + entry.annotation) : null,
        visibleGroups.map(group => {
          const list = byGroup.get(group.id) || []
          const opened = isOpen(group.id)
          return h('div', { key: group.id, style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
            renderCategoryButton({
              groupId: group.id,
              label: group.label || group.id,
              countText: hidden > 0 ? (list.length ? list.length + '+' : '0') : list.length,
              opened,
              onClick: () => toggle(group.id),
            }),
            opened && group.id === 'worldbook'
              ? h('p', { style: { ...style.meta, margin: '2px 0', padding: '4px 8px', borderRadius: RADIUS_SM, border: '1px solid ' + LINE, background: CREAM } }, WORLDBOOK_READONLY_NOTE)
              : null,
            opened ? list.map(item => h(TimelineEntryCard, {
              key: entry.seq + ':' + (item.cardId || item.path),
              item, seq: entry.seq, card, call, onRestored,
              isPicked: picked,
              onToggleItem: onPick,
            })) : null)
        }),
        hidden > 0 && !unresolvable
          ? h('div', { style: { display: 'flex', gap: '6px', alignItems: 'baseline' } },
            h('button', { type: 'button', style: style.expand, disabled: moreBusy, onClick: loadMore },
              moreBusy ? '读取中…' : '读取更多改动（还有 ' + hidden + ' 项）'),
            h('span', { style: style.meta }, '按序列化字节分页，每次最多 200 项'))
          : null,
        moreError ? h('p', { style: { ...style.value, color: RED } }, '读取失败：' + moreError) : null)
    }

    // 版本来源只按观察到的采集时机标注，一律说明这是推断：不把推断写成事实。
    const ORIGINS = {
      'first-capture': '首次采集基线', manual: '手动基线', observe: '观察采集',
      resume: '重启后采集', recover: '重新锚定', duplicate: '另存副本', restore: '单条恢复',
    }
    const originText = origin => ORIGINS[origin] || (origin ? String(origin) : '来源未知')

    /**
     * 浏览器侧唯一的来源缓存：会话 → 最近一次看到的工作台保存。
     * 只存已经收到过的 ReplyState，选卡与线索上报都同步读它，不在判断里请求宿主。
     */
    const replyCache = new Map()
    // 上报过的 (会话, 轮次, 卡) 组合：同一轮不重复上报线索。
    const clueSent = new Set()

    /**
     * 上次有效选择的唯一记忆：只存卡路径，不存卡片正文，也不进模型请求。
     * 浏览器存储不可用（隐私模式、被禁用、抛错）时当作「没有记忆」，绝不阻断面板。
     */
    const LAST_CARD_KEY = 'dsh-tavern-card-diff:last-card'
    const readLastCard = () => {
      try {
        const value = globalThis.localStorage?.getItem(LAST_CARD_KEY)
        return typeof value === 'string' ? value : ''
      } catch (_) { return '' }
    }
    const writeLastCard = card => {
      try {
        if (card) globalThis.localStorage?.setItem(LAST_CARD_KEY, String(card))
        else globalThis.localStorage?.removeItem(LAST_CARD_KEY)
      } catch (_) { /* 存储不可用只影响跨挂载记忆 */ }
    }

    const COEXISTENCE_DISMISSED_KEY = 'dsh-tavern-card-diff:coexistence-dismissed'
    const readDismissedCoexistence = () => {
      try {
        const value = globalThis.localStorage?.getItem(COEXISTENCE_DISMISSED_KEY)
        return typeof value === 'string' ? value : ''
      } catch (_) { return '' }
    }
    const writeDismissedCoexistence = key => {
      try {
        if (key) globalThis.localStorage?.setItem(COEXISTENCE_DISMISSED_KEY, String(key))
        else globalThis.localStorage?.removeItem(COEXISTENCE_DISMISSED_KEY)
      } catch (_) { /* 存储不可用时仅在本次挂载内生效 */ }
    }

    /** cardSave 是「这一轮工作台保存了哪张卡」的唯一公开证据；陈旧 cardSave（轮次对不上）不算。 */
    const saveEvidenceOf = state => {
      const save = state?.cardSave
      if (!save || !save.path) return null
      if (!(Number(state.turn) > 0) || Number(save.turn) !== Number(state.turn)) return null
      return { card: String(save.path), turn: Number(save.turn), sessionId: String(state.sessionId || '') }
    }

    /**
     * 一条记录的来源：只有拿到真实工作台轮次线索才说「工作台」，并且一律标推断；
     * 没线索就说未知——普通通知里没有作者信息，不硬分「手动」和「其他插件」。
     */
    const sourceText = source => {
      if (!source || source.kind !== 'workbench') return '来源未知'
      return '工作台第 ' + (source.turn ?? '?') + ' 轮（推断）'
    }

    /** 并排视图的左右两列：同一份行块拆开，左列只放旧行，右列只放新行。 */
    const splitRows = rows => {
      const left = []
      const right = []
      for (const row of rows || []) {
        if (row.kind === 'same' || row.kind === 'gap') { left.push(row); right.push(row); continue }
        if (row.kind === 'del') left.push(row)
        if (row.kind === 'add') right.push(row)
      }
      return { left, right }
    }

    const column = rows => h('div', { style: { display: 'flex', flexDirection: 'column', minWidth: 0, gap: '1px' } },
      rows.map((row, index) => h(Row, { key: index, row })))

    /**
     * 全屏并排：同一张卡的两个留存版本，左旧右新。
     * 每一条改动先给可读行块（两侧各自成列），结构条目给两侧条目清单，不虚构缺失的条目。
     */
    function CompareFieldDiff({ card, versions, path: pointer, cardId, fieldPath, field, call, autoLoad, globalDiffMode = null, rightActions = null, belowHeader = null }) {
      const [view, setView] = useState(null)
      const [busy, setBusy] = useState(false)
      const [expand, setExpand] = useState(false)
      const [error, setError] = useState('')
      const load = useCallback((wantExpand, offset = 0) => {
        setBusy(true)
        setError('')
        void call('card-diff:compare-text', {
          card, from: versions.from, to: versions.to, path: pointer,
          ...(cardId ? { cardId } : {}),
          ...(fieldPath ? { fieldPath } : {}),
          expand: wantExpand, offset,
        }).then(
          value => { setView(cur => (offset ? { ...value, rows: [...(cur?.rows || []), ...value.rows] } : value)); setExpand(wantExpand); setBusy(false) },
          problem => { setError(String(problem?.message || problem)); setBusy(false) })
      }, [call, card, versions.from, versions.to, pointer, cardId, fieldPath])
      useEffect(() => {
        if (autoLoad && !view && !busy && !error) load(false, 0)
      }, [autoLoad, view, busy, error, load])
      const needLoadBtns = (!view && !autoLoad) || view?.windowed || view?.next != null
      const rightItems = [
        ...(Array.isArray(rightActions) ? rightActions : [rightActions]),
        ...(needLoadBtns ? [
          !view && !autoLoad ? h('button', { key: 'l0', type: 'button', className: BTN_CLASS, style: lightRestoreBtnStyle, disabled: busy, onClick: () => load(false, 0) }, busy ? '读取中…' : '读取全文差异') : null,
          view?.windowed ? h('button', { key: 'l1', type: 'button', className: BTN_CLASS, style: lightRestoreBtnStyle, disabled: busy, onClick: () => load(true, 0) }, '读取长文差异') : null,
          view?.next != null ? h('button', { key: 'l2', type: 'button', className: BTN_CLASS, style: lightRestoreBtnStyle, disabled: busy, onClick: () => load(expand, view.next) }, '下一页文字') : null,
        ] : []),
      ].filter(Boolean)
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 } },
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' } },
          field?.label ? h('strong', { style: { fontSize: '12.5px', color: ACCENT_INK } }, field.label) : null,
          h('span', { style: SUB_PATH_STYLE }, field?.relPath || pointer),
          rightItems.length
            ? h('span', { style: { marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } }, ...rightItems)
            : null),
        belowHeader,
        view
          ? h(DiffMode, { view, variant: 'overlay', globalDiffMode })
          : h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: '10px', alignItems: 'start' } },
            h('div', { style: { minWidth: 0 } }, h('span', { style: style.meta }, '旧值'), h('p', { style: { ...style.value, color: RED, opacity: 0.8 } }, describe(field?.from))),
            h('div', { style: { minWidth: 0 } }, h('span', { style: style.meta }, '新值'), h('p', { style: { ...style.value, color: GREEN } }, describe(field?.to)))),
        error ? h('p', { style: { ...style.value, color: RED } }, '读取失败：' + error) : null)
    }

    function CompareRichFieldItem({ card, versions, field, cardId, call, wbReadOnly, isPicked, onToggle, onRestored, entryOpened, globalDiffMode }) {
      const rt = !wbReadOnly ? field.restoreTarget : null
      const ctrl = useRestoreControl({
        change: { path: rt?.path || '', versions },
        item: rt?.item,
        card,
        call,
        onDone: onRestored,
      })
      const actions = rt
        ? [
          typeof onToggle === 'function'
            ? renderInlinePickCheckbox({
              label: '加入整组恢复',
              checked: isPicked?.({ path: rt.path, item: rt.item, versions }),
              onChange: () => onToggle({ path: rt.path, item: rt.item, versions }),
            })
            : null,
          ctrl.renderTrigger(),
        ].filter(Boolean)
        : null
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', paddingLeft: '8px', borderLeft: '2px solid ' + LINE, minWidth: 0 } },
        h(CompareFieldDiff, {
          card, versions, path: field.path, cardId, fieldPath: field.relPath, field, call,
          autoLoad: entryOpened && (field.kind === 'changed' || folded(field.from) || folded(field.to) || isRichTextField(field)),
          globalDiffMode,
          rightActions: actions,
          belowHeader: rt ? ctrl.panelNode : null,
        }))
    }

    function CompareRow({ card, versions, change, call, selected, onToggle, isPicked, onRestored, focused, cardOpen, onCardOpenChange, globalDiffMode = null }) {
      const [localCardOpen, setLocalCardOpen] = useState(Boolean(focused))
      const [view, setView] = useState(null)
      const [busy, setBusy] = useState(false)
      const [expand, setExpand] = useState(false)
      const [error, setError] = useState('')
      const [showItems, setShowItems] = useState(focused)

      const isCardControlled = typeof cardOpen === 'boolean' && typeof onCardOpenChange === 'function'
      const entryOpened = isCardControlled ? cardOpen : localCardOpen
      const setEntryOpened = next => {
        const want = Boolean(next)
        if (isCardControlled) onCardOpenChange(want)
        else setLocalCardOpen(want)
      }

      const wbReadOnly = isWorldbookScope(change.group, change.path)
      const cardRt = wbReadOnly
        ? null
        : (change.listKind || change.aggregated
          ? (change.kind === 'moved' ? null : change.restoreTarget)
          : (!change.structural ? { path: change.path, item: change.item } : null))
      const cardRestore = useRestoreControl({
        change: { path: cardRt?.path || '', versions },
        item: cardRt?.item,
        card,
        call,
        onDone: onRestored,
      })

      const autoLoadText = !change.listKind && !change.aggregated && entryOpened && (wbReadOnly || isLongTextScalar(change) || focused)
      const load = useCallback((wantExpand, offset = 0) => {
        setBusy(true)
        setError('')
        void call('card-diff:compare-text', { card, from: versions.from, to: versions.to, path: change.path, expand: wantExpand, offset }).then(
          value => { setView(cur => (offset ? { ...value, rows: [...(cur?.rows || []), ...value.rows] } : value)); setExpand(wantExpand); setBusy(false) },
          problem => { setError(String(problem?.message || problem)); setBusy(false) })
      }, [call, card, versions.from, versions.to, change.path])
      useEffect(() => { if (autoLoadText) load(false, 0) }, [autoLoadText, load])

      const cardBoxStyle = { padding: '8px 10px', borderRadius: RADIUS_SM, border: '1px solid ' + LINE, background: CREAM, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '4px' }
      if (change.listKind === 'array') {
        const items = change.arrayItems || []
        const total = Number.isFinite(change.itemsTotal) ? change.itemsTotal : items.length
        const omitted = Math.max(0, total - items.length)
        const arrLabel = change.label || clientFieldLabel(change.path, change.group)
        const showMutedPath = arrLabel !== change.path.replace(/^\//, '')
        return h('section', { style: { marginTop: '6px', ...cardBoxStyle }, 'data-compare-path': change.path },
          h('details', bindDetailsCard(entryOpened, setEntryOpened, { 'data-entry-card': change.cardId || change.path }),
          h('summary', bindSummaryClick(entryOpened, setEntryOpened),
            h('span', { style: { ...style.badge, color: change.kind === 'removed' ? RED : change.kind === 'added' ? GREEN : ACCENT_INK } },
              itemSymbol(change.kind) + ' ' + (change.kind === 'removed' ? '删除' : change.kind === 'added' ? '新增' : '修改')),
            h('strong', { style: { fontSize: '13px', overflowWrap: 'anywhere' } }, arrLabel),
            h('span', { style: style.badge }, '列表变更 · ' + total + ' 处'),
            renderHeaderRightCluster(
              showMutedPath ? change.path : null,
              cardRt && typeof onToggle === 'function'
                ? renderInlinePickCheckbox({
                  label: '加入整组恢复',
                  checked: selected,
                  onChange: () => onToggle({ path: cardRt.path, versions }),
                  inSummary: true,
                })
                : null,
              cardRt ? cardRestore.renderTrigger({ inSummary: true }) : null,
            )),
          entryOpened
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '8px', minWidth: 0 } },
              items.map((it, idx) => h('div', { key: idx, style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
                h('span', { style: { ...style.path, color: it.op === 'removed' ? RED : it.op === 'added' ? GREEN : undefined } },
                  itemSymbol(it.op) + ' ' + it.label
                  + (it.op === 'moved' && it.indexFrom !== null && it.indexTo !== null ? ' （#' + (it.indexFrom + 1) + ' → #' + (it.indexTo + 1) + '）' : '')),
                !wbReadOnly && it.item && (it.op === 'added' || it.op === 'removed') && typeof onToggle === 'function'
                  ? renderHeaderRightCluster(
                    null,
                    renderInlinePickCheckbox({
                      label: '加入整组恢复',
                      checked: isPicked?.({ path: change.path, item: it.item, versions }),
                      onChange: () => onToggle({ path: change.path, item: it.item, versions }),
                    }),
                  )
                  : null)),
              omitted > 0
                ? h('span', { style: style.meta }, '已显示前 ' + items.length + ' 项，另有 ' + omitted + ' 项未内联（复制对比可导出完整列表）')
                : null)
            : null),
          cardRt ? cardRestore.panelNode : null)
      }

      if (change.listKind === 'object') {
        const objLabel = change.label || clientFieldLabel(change.path, change.group)
        const showMutedPath = objLabel !== change.path.replace(/^\//, '')
        return h('section', { style: { marginTop: '6px', ...cardBoxStyle }, 'data-compare-path': change.path },
          h('details', bindDetailsCard(entryOpened, setEntryOpened, { 'data-entry-card': change.cardId || change.path }),
          h('summary', bindSummaryClick(entryOpened, setEntryOpened),
            h('span', { style: { ...style.badge, color: change.kind === 'removed' ? RED : GREEN } },
              itemSymbol(change.kind) + ' ' + (change.kind === 'removed' ? '删除' : '新增')),
            h('strong', { style: { fontSize: '13px', overflowWrap: 'anywhere' } }, objLabel),
            h('span', { style: style.badge }, (change.fields || []).length + ' 个子项'),
            renderHeaderRightCluster(
              showMutedPath ? change.path : null,
              cardRt && typeof onToggle === 'function'
                ? renderInlinePickCheckbox({
                  label: '加入整组恢复',
                  checked: selected,
                  onChange: () => onToggle({ path: cardRt.path, versions }),
                  inSummary: true,
                })
                : null,
              cardRt ? cardRestore.renderTrigger({ inSummary: true }) : null,
            )),
          entryOpened
            ? (() => {
              const { compactFields, richFields } = partitionCompactFields(change.fields || [])
              return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '8px', minWidth: 0 } },
                renderCompactSettingsSection(compactFields, {
                  group: change.group, versions, card, call, onRestored, wbReadOnly, isPicked, onToggle,
                }),
                renderRichDiffSection(richFields, (f, idx) => h(CompareRichFieldItem, {
                  key: f.path || idx, card, versions, field: f, cardId: change.cardId, call,
                  wbReadOnly, isPicked, onToggle, onRestored, entryOpened: true, globalDiffMode,
                }), '8px'))
            })()
            : null),
          cardRt ? cardRestore.panelNode : null)
      }

      if (change.aggregated) {
        const { title, idBadge } = formatEntryCardHeader(change)
        const e = change.entry || {}
        const moveBadge = e.moved && e.indexFrom !== null && e.indexTo !== null
          ? '顺序 #' + (e.indexFrom + 1) + ' → #' + (e.indexTo + 1) + (change.kind === 'moved' ? '（内容未变）' : '')
          : ''
        const changedSummary = changedSummaryOfCard(change)
        if (change.kind === 'moved') {
          return h('section', { style: { marginTop: '6px', ...cardBoxStyle }, 'data-compare-path': change.path },
            h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' } },
              h('span', { style: style.badge }, '→ 顺序调整'),
              h('strong', { style: { fontSize: '13px', overflowWrap: 'anywhere' } }, title),
              idBadge ? h('span', { style: style.badge }, idBadge) : null,
              moveBadge ? h('span', { style: style.meta }, moveBadge) : null,
              h('span', { style: { ...style.meta, ...style.path, opacity: 0.58, fontSize: '11px', marginLeft: 'auto' } }, change.path)))
        }
        const subTargets = !wbReadOnly && change.kind === 'changed' && !cardRt
          ? (change.fields || []).map(f => f.restoreTarget).filter(Boolean).map(t => ({ path: t.path, item: t.item, versions }))
          : []
        const subPickedCount = subTargets.filter(t => Boolean(isPicked?.(t))).length
        const allSubPicked = subTargets.length > 0 && subPickedCount === subTargets.length
        return h('section', { style: { marginTop: '6px', ...cardBoxStyle }, 'data-compare-path': change.path },
          h('details', bindDetailsCard(entryOpened, setEntryOpened, { 'data-entry-card': change.cardId || change.path }),
          h('summary', bindSummaryClick(entryOpened, setEntryOpened),
            h('span', { style: { ...style.badge, color: change.kind === 'removed' ? RED : change.kind === 'added' ? GREEN : ACCENT_INK } },
              itemSymbol(change.kind) + ' ' + (change.kind === 'removed' ? '删除' : change.kind === 'added' ? '新增' : '修改')),
            h('strong', { style: { fontSize: '13px', overflowWrap: 'anywhere' } }, title),
            idBadge ? h('span', { style: style.badge }, idBadge) : null,
            moveBadge ? h('span', { style: style.badge }, moveBadge) : null,
            changedSummary ? h('span', { style: { ...style.badge, borderColor: ACCENT_BORDER, color: ACCENT_INK } }, changedSummary) : null,
            renderHeaderRightCluster(
              change.path,
              cardRt && typeof onToggle === 'function'
                ? renderInlinePickCheckbox({
                  label: '加入整组恢复',
                  checked: isPicked?.({ path: cardRt.path, item: cardRt.item, versions }),
                  onChange: () => onToggle({ path: cardRt.path, item: cardRt.item, versions }),
                  inSummary: true,
                })
                : null,
              cardRt ? cardRestore.renderTrigger({ inSummary: true }) : null,
              subTargets.length > 0 && typeof onToggle === 'function'
                ? renderInlinePickCheckbox({
                  label: '整条改动加入整组恢复（已选 ' + subPickedCount + ' / ' + subTargets.length + ' 项）',
                  checked: allSubPicked,
                  onChange: () => onToggle(subTargets),
                  inSummary: true,
                })
                : null,
            )),
          entryOpened
            ? (() => {
              const { compactFields, richFields } = partitionCompactFields(change.fields || [])
              return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '8px', minWidth: 0 } },
                change.group === 'greetings'
                  ? h('div', { 'data-long-diff-section': 'true', style: { display: 'flex', flexDirection: 'column', gap: '8px', minWidth: 0 } },
                    h(CompareFieldDiff, {
                      card, versions, path: change.path, cardId: change.cardId,
                      field: { path: change.path, relPath: '/', label: '开场白正文', kind: change.kind, from: change.from, to: change.to },
                      call, autoLoad: entryOpened, globalDiffMode,
                    }))
                  : [
                    renderCompactSettingsSection(compactFields, {
                      group: change.group, versions, card, call, onRestored, wbReadOnly, isPicked, onToggle,
                    }),
                    renderRichDiffSection(richFields, (f, idx) => h(CompareRichFieldItem, {
                      key: f.path || idx, card, versions, field: f, cardId: change.cardId, call,
                      wbReadOnly, isPicked, onToggle, onRestored, entryOpened, globalDiffMode,
                    }), '8px'),
                  ])
            })()
            : null),
          cardRt ? cardRestore.panelNode : null)
      }

      const items = showItems ? (change.items || []) : null
      const structural = change.structural === true
      const itemsTotal = Number.isFinite(change.itemsTotal) ? change.itemsTotal : (change.items || []).length
      const check = !wbReadOnly && typeof onToggle === 'function'
        ? renderInlinePickCheckbox({
          label: '加入整组恢复',
          checked: selected,
          onChange: () => onToggle({ path: change.path, versions }),
          inSummary: true,
        })
        : null
      const fieldLabel = change.label || clientFieldLabel(change.path, change.group)
      const showMutedPath = fieldLabel !== change.path.replace(/^\//, '')
      return h('section', { style: { marginTop: '6px', ...cardBoxStyle }, 'data-compare-path': change.path },
        h('details', bindDetailsCard(entryOpened, setEntryOpened, { 'data-entry-card': change.cardId || change.path }),
        h('summary', bindSummaryClick(entryOpened, setEntryOpened),
          h('span', { style: { ...style.badge, color: change.kind === 'removed' ? RED : change.kind === 'added' ? GREEN : ACCENT_INK } },
            itemSymbol(change.kind) + ' ' + (change.kind === 'removed' ? '删除' : change.kind === 'added' ? '新增' : '修改')),
          h('strong', { style: { fontSize: '13px', overflowWrap: 'anywhere' } }, fieldLabel),
          structural ? h('span', { style: style.badge }, '条目结构 · ' + itemsTotal + ' 处') : null,
          renderHeaderRightCluster(
            showMutedPath ? change.path : null,
            check,
            cardRt ? cardRestore.renderTrigger({ inSummary: true }) : null,
          )),
        entryOpened
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '8px', minWidth: 0 } },
            ((!view && !autoLoadText) || view?.windowed || view?.next != null)
              ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
                !view && !autoLoadText ? h('button', { type: 'button', className: BTN_CLASS, style: style.expand, disabled: busy, onClick: () => load(false) },
                  busy ? '读取中…' : '读取全文差异') : null,
                view?.windowed ? h('button', { type: 'button', className: BTN_CLASS, style: style.expand, disabled: busy, onClick: () => load(true) }, '读取长文差异') : null,
                view?.next != null ? h('button', { type: 'button', className: BTN_CLASS, style: style.expand, disabled: busy, onClick: () => load(expand, view.next) }, '下一页文字') : null)
              : null,
            // 全分类统一复用同一套默认行内、可切并排的 DiffMode；未加载前显示简洁旧新预览。
            view
              ? h(DiffMode, { view, variant: 'overlay', globalDiffMode })
              : h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: '10px', alignItems: 'start' } },
                h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
                  h('span', { style: style.meta }, '旧值'),
                  h('p', { style: { ...style.value, color: RED, opacity: 0.8 } }, describe(change.from))),
                h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
                  h('span', { style: style.meta }, '新值'),
                  h('p', { style: { ...style.value, color: GREEN } }, describe(change.to)))),
            structural
              ? h('div', { style: { display: 'flex', gap: '6px', alignItems: 'baseline' } },
                h('button', {
                  type: 'button', style: style.expand,
                  onClick: () => setShowItems(current => !current),
                }, items ? '收起条目清单' : '展开两侧条目（' + itemsTotal + ' 处）'),
                items ? h('span', { style: style.meta }, '已显示 ' + items.length + ' / ' + itemsTotal + ' 个结构条目') : null)
              : null,
            items
              ? h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: '10px' } },
                h('div', { style: { display: 'flex', flexDirection: 'column', gap: '1px' } },
                  items.filter(item => item.op !== 'added').map((item, index) => h('span', { key: index, style: { ...style.path, opacity: 0.9 } },
                    itemLineText(item)))),
                h('div', { style: { display: 'flex', flexDirection: 'column', gap: '1px' } },
                  items.filter(item => item.op !== 'removed').map((item, index) => h('span', { key: index, style: { ...style.path, opacity: 0.9 } },
                    itemLineText(item)))))
              : null,
            error ? h('p', { style: { ...style.value, color: RED } }, '读取失败：' + error) : null)
          : null),
        cardRt ? cardRestore.panelNode : null)
    }

    /**
     * 全屏层：同卡任意两版并排。改动分页读（4 MB 限额照旧），一次只多读一页，不隐藏也不虚报。
     * 不做跨卡：两张卡的链没有共同前态。
     */
    function CompareOverlay({ ui, card, from, to, close, focusEntry = false }) {
      useEscapeClose(close)
      const versions = { from, to }
      const [state, setState] = useState({ loading: true, error: '', rows: [], cards: [], total: 0, next: 0, meta: null })
      // 全屏层里的整组恢复勾选：与侧栏同一套语义（版本对描述 + 路径 + 条目），复用同一个 BatchRestore。
      const [picks, setPicks] = useState([])
      const [expandedCards, setExpandedCards] = useState(() => new Set())
      const [globalDiff, setGlobalDiff] = useState({ split: false, seq: 0 })
      const [copyStatus, setCopyStatus] = useState({ done: '', error: '' })
      const pickKey = entry => entry.path + '\u0000' + (entry.item
        ? String(entry.item.op ?? '') + '|' + String(entry.item.indexFrom ?? '') + '|' + String(entry.item.indexTo ?? '') + '|' + JSON.stringify(entry.item.identity || null)
        : '')
      const pickedKeys = new Set(picks.map(pickKey))
      const isPicked = entry => pickedKeys.has(pickKey(entry))
      const togglePick = entry => setPicks(current => {
        if (Array.isArray(entry)) {
          const targetKeys = new Set(entry.map(pickKey))
          const curKeys = new Set(current.map(pickKey))
          const allIn = entry.length > 0 && entry.every(it => curKeys.has(pickKey(it)))
          if (allIn) return current.filter(it => !targetKeys.has(pickKey(it)))
          const additions = entry.filter(it => !curKeys.has(pickKey(it)))
          return [...current, ...additions]
        }
        const key = pickKey(entry)
        const exists = current.some(item => pickKey(item) === key)
        return exists ? current.filter(item => pickKey(item) !== key) : [...current, entry]
      })
      const call = useCallback(async (name, args) => {
        if (!ui || typeof ui.callHost !== 'function') throw new Error('侧栏接口不可用')
        return await ui.callHost(name, args || {})
      }, [ui])
      const [open, setOpen] = useState(null)
      const load = useCallback(async offset => {
        try {
          const page = await call('card-diff:compare', { card, from, to, offset, maxChanges: 200 })
          const pageCards = hydratePassThrough(page.entryCards, page.changes || [])
          if (focusEntry) {
            setExpandedCards(cur => {
              const next = offset ? new Set(cur) : new Set()
              for (const item of pageCards) {
                if (item.kind !== 'moved') next.add(item.cardId || item.path)
              }
              return next
            })
          } else if (!offset) {
            setExpandedCards(new Set())
          }
          setState(current => ({
            loading: false, error: '', meta: page,
            rows: offset ? [...current.rows, ...page.changes] : page.changes,
            cards: offset ? [...current.cards, ...pageCards] : pageCards,
            total: page.total, next: page.next,
          }))
        } catch (error) {
          setState(current => ({ ...current, loading: false, error: String(error?.message || error) }))
        }
      }, [call, card, from, to, focusEntry])
      useEffect(() => { void load(0) }, [load])

      const meta = state.meta
      const groups = meta?.groups || []
      const defaultOpen = id => focusEntry || id === 'worldbook' || Boolean(groups.find(group => group.id === id)?.open)
      const isOpen = id => open ? open.has(id) : defaultOpen(id)
      const toggle = id => setOpen(current => {
        const base = current || new Set(groupList.filter(group => defaultOpen(group.id)).map(group => group.id))
        const next = new Set(base)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
      const byGroup = new Map()
      for (const item of state.cards) {
        const id = item.group || 'other'
        if (!byGroup.has(id)) byGroup.set(id, [])
        byGroup.get(id).push(item)
      }
      const groupList = [...groups]
      for (const id of byGroup.keys()) if (!groupList.some(group => group.id === id)) groupList.push({ id, label: GROUP_LABELS[id] || id, open: false })
      const visibleCompareGroups = groupList.filter(g => (byGroup.get(g.id) || []).length > 0 || state.total > state.rows.length)
      const expandableKeys = state.cards.filter(c => c.kind !== 'moved').map(c => c.cardId || c.path)
      const expandAllCards = () => setExpandedCards(new Set(expandableKeys))
      const collapseAllCards = () => setExpandedCards(new Set())
      const setCardOpen = (key, want) => setExpandedCards(cur => {
        const next = new Set(cur)
        if (want) next.add(key)
        else next.delete(key)
        return next
      })

      return h('div', {
        style: { ...style.root, padding: '16px clamp(12px, 2vw, 28px) 28px' },
        'data-plugin': 'dsh-tavern-card-diff', 'data-view': 'compare',
      },
      h('style', null, FOCUS_CSS),
      h('header', { 'data-overlay-header': 'true', style: style.overlayHeader },
        h('div', { 'data-overlay-title': 'true', style: style.overlayTitleGroup },
          h('div', { style: { display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', gap: '4px 10px', minWidth: 0 } },
            h('h2', { style: { ...style.heading, fontSize: '18px' } }, focusEntry ? '历史改动 #' + to : '同卡两版并排对比'),
            h('span', { style: style.meta }, '#' + from + ' → #' + to),
            meta ? h('span', { style: { ...style.meta }, 'data-large': meta.large ? 'true' : 'false' }, meta.total + ' 处改动'
              + (meta.large ? ' · 大规模变更 ' + Math.round((meta.ratio || 0) * 100) + '%' : '')
              + (meta.complete === false ? ' · 途经残缺记录，状态不完整' : '')) : null)),
        h('div', { 'data-overlay-actions': 'true', style: style.overlayActions },
          renderGlobalDiffSwitcher(globalDiff.split, want => setGlobalDiff(cur => ({ split: want, seq: cur.seq + 1 }))),
          h('button', { type: 'button', className: BTN_CLASS, style: style.overlayBtn, disabled: state.loading || !expandableKeys.length, onClick: expandAllCards }, '全部展开'),
          h('button', { type: 'button', className: BTN_CLASS, style: style.overlayBtn, disabled: state.loading || !expandableKeys.length, onClick: collapseAllCards }, '全部折叠'),
          h(Copy, { label: '复制对比', args: { card, from, to }, call, quiet: true, buttonStyle: style.overlayBtn, onStatus: setCopyStatus }),
          h('button', { type: 'button', className: BTN_CLASS, style: style.overlayBtn, autoFocus: true, onClick: () => { try { close?.() } catch (_) {} } }, '关闭'))),
      copyStatus.done ? h('p', { role: 'status', style: { ...style.value, color: GREEN, fontSize: '11.5px' } }, copyStatus.done) : null,
      copyStatus.error ? h('p', { role: 'alert', style: { ...style.value, color: RED, fontSize: '11.5px' } }, '复制失败：' + copyStatus.error) : null,
      h('div', { style: { display: 'flex', gap: '14px', alignItems: 'baseline', fontSize: '11px', opacity: 0.7, flexWrap: 'wrap' } },
        h('span', null, '旧 #' + from + ' · ' + originText(meta?.from?.origin) + ' · ' + String(meta?.from?.at || '').replace('T', ' ').slice(0, 19)),
        h('span', null, '新 #' + to + ' · ' + originText(meta?.to?.origin) + ' · ' + String(meta?.to?.at || '').replace('T', ' ').slice(0, 19)),
        h('span', null, '来源为观察推断，未经验证'),
        // 大规模变更只是一个比例判定：不改检查点以外的任何结论，更不据此写成「从原版恢复」。
        meta?.large
          ? h('span', { style: { ...style.meta }, 'data-large-note': 'true' },
            '大规模变更：按对齐后变化的叶值比例判定，不据此标「从原版恢复」——来源仍只有上面那条线索')
          : null,
        h('span', { style: style.meta }, picks.length ? '已勾选 ' + picks.length + ' 条，可用下面的整组恢复一次写回' : '勾选改动可整组恢复')),
      // 全屏层的勾选管理与预览确认：与侧栏共用 BatchRestore（同一套描述、同一条条件写）。
      picks.length
        ? h(BatchRestore, {
          card, picks, call,
          onClear: () => setPicks([]),
          // 写回之后这一对版本已经不再是「当前状态」：提示重开，不在这里偷偷重算对比。
          onDone: () => setPicks([]),
        })
        : null,
      state.error ? h('p', { style: style.alert }, state.error) : null,
      state.loading ? h('p', { style: style.empty }, '读取中…') : null,
      !state.loading && !state.error && state.rows.length === 0 ? h('p', { style: style.empty }, '这两版之间没有改动。') : null,
      visibleCompareGroups.map(group => {
        const list = byGroup.get(group.id) || []
        const opened = isOpen(group.id)
        return h('div', { key: group.id, style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
          renderCategoryButton({
            groupId: group.id,
            label: group.label || group.id,
            countText: list.length,
            opened,
            onClick: () => toggle(group.id),
          }),
          opened && group.id === 'worldbook'
            ? h('p', { style: { ...style.meta, margin: '4px 0', padding: '6px 10px', borderRadius: RADIUS_SM, border: '1px solid ' + LINE, background: CREAM } }, WORLDBOOK_READONLY_NOTE)
            : null,
          opened ? list.map(change => {
            const cKey = change.cardId || change.path
            return h(CompareRow, {
              key: cKey + '|' + change.kind, card, versions, change, call, focused: focusEntry,
              selected: pickedKeys.has(pickKey({ path: change.path, item: change.item })),
              isPicked,
              onToggle: togglePick,
              onRestored: () => {},
              cardOpen: expandedCards.has(cKey),
              onCardOpenChange: want => setCardOpen(cKey, want),
              globalDiffMode: globalDiff,
            })
          }) : null)
      }),
      state.total > state.rows.length
        ? h('div', { style: { display: 'flex', gap: '8px', alignItems: 'baseline' } },
          h('button', { type: 'button', style: style.expand, onClick: () => void load(state.next ?? state.rows.length) },
            '读取更多改动（还有 ' + (state.total - state.rows.length) + ' 处）'),
          h('span', { style: style.meta }, '已读 ' + state.rows.length + ' / ' + state.total))
        : state.total
          ? h('span', { style: style.meta }, '已读全部 ' + state.total + ' 处')
          : null)
    }

    // 全库流：最近 7 天优先，更早的卡折叠；每卡只展示宿主给的首屏摘要，正文点开才查。
    const RECENT_DAYS = 7
    const dayMs = 24 * 60 * 60 * 1000

    /** 孤立历史保留说明：不设到期期限、不显示倒计时。 */
    const orphanText = () => '孤立历史：卡已不在卡库，历史保留中'
    const isRecent = entry => {
      const ms = Date.parse(entry?.at || '')
      return Number.isFinite(ms) && Date.now() - ms <= RECENT_DAYS * dayMs
    }

    const pendingLabel = card => card.pending > 0 ? card.pending + ' 条未落盘' : ''

    function Library({ cards, readOnly, onPick, expanded, onToggle, candidates, onInherit, inheritState, manageRow, query, limit, onQueryChange, onShowMore }) {
      const recent = []
      const early = []
      const orphans = []
      const needle = String(query || '').trim().toLocaleLowerCase()
      const cardText = card => [card.name, card.card].filter(value => value !== undefined && value !== null).join(' ').toLocaleLowerCase()
      const entryText = entry => [entry.summary, entry.origin, entry.at, entry.seq, entry.changes, entry.txId, entry.source?.kind, entry.source?.turn]
        .filter(value => value !== undefined && value !== null).join(' ').toLocaleLowerCase()
      const recentOf = card => {
        const list = card.recent || []
        if (!needle || cardText(card).includes(needle)) return list
        return list.filter(entry => entryText(entry).includes(needle))
      }
      const matches = card => !needle || cardText(card).includes(needle) || (card.recent || []).some(entry => entryText(entry).includes(needle))
      const filtered = cards.filter(matches)
      const visible = filtered.slice(0, Math.max(1, Number(limit) || 100))
      for (const card of visible) {
        // 孤立历史单独一组：它不是「最近有没有改动」的问题，而是「卡没了、历史还在等 30 天」。
        if (card.orphan) { orphans.push(card); continue }
        const list = recentOf(card)
        // 只看摘要自己的时间：没有摘要的卡归到较早，不猜「刚动过」。
        if (card.pending || (list.length && isRecent(list[list.length - 1]))) recent.push(card)
        else early.push(card)
      }
      const rowOf = card => {
        const list = recentOf(card)
        return h('div', { key: card.card, style: { display: 'flex', flexDirection: 'column', gap: '1px' } },
        h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gap: '4px', alignItems: 'start' } },
        h('button', { type: 'button', style: style.card, 'data-library-card': card.card, onClick: () => onPick(card.card) },
          h('strong', { style: { minWidth: 0, overflowWrap: 'anywhere', fontSize: '14px' } }, card.name || card.card),
          h('span', { style: style.meta }, readOnly
            ? '只读'
            : (card.entries || 0) + ' 条历史' + (card.lastSeq === null || card.lastSeq === undefined ? '' : ' · 最近 #' + card.lastSeq)),
          card.pending ? h('span', { style: { ...style.meta, fontWeight: 700 } }, pendingLabel(card)) : null,
          card.inheritedFrom
            ? h('span', { style: style.meta, 'data-inherited': card.card }, '历史来源：' + card.inheritedFrom.card)
            : null),
        card.orphan && !readOnly ? manageRow(card, false) : null),
        card.orphan && !readOnly ? manageRow(card, true) : null,
        card.orphan ? h('span', { style: { ...style.meta, color: RED }, 'data-orphan': card.card }, orphanText(card.orphan)) : null,
        list.slice().reverse().map(entry => h('article', {
          key: 'e' + entry.seq,
          style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gap: '2px 10px', alignItems: 'start', padding: '8px 0 8px 10px', borderLeft: '2px solid ' + LINE },
        },
        h('strong', { style: { fontSize: '16px', overflowWrap: 'anywhere' } }, entry.summary || (entry.changes ?? 0) + ' 项改动'),
        h('button', { type: 'button', style: { ...style.expand, margin: 0 }, onClick: () => onPick(card.card) }, '查看'),
        h('span', { style: { ...style.meta, gridColumn: '1 / -1' } }, '#' + entry.seq + ' · ' + String(entry.at || '').replace('T', ' ').slice(0, 16) + ' · ' + sourceText(entry.source)))))
        }
      // 副本继承候选：只列出来 + 一个明确的确认按钮。绝不自动继承（弱匹配不是证据）。
      const candidateRows = (candidates || []).length
        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' }, 'data-view': 'candidates' },
          h('div', { style: style.bar },
            h('span', { style: style.heading }, '可能的副本（弱匹配，未继承）'),
            h('span', { style: style.meta }, (candidates || []).length + ' 条候选')),
          (candidates || []).map(item => h('div', {
            key: item.card + '>' + item.source,
            style: { display: 'flex', flexDirection: 'column', gap: '2px', padding: '4px 6px', borderRadius: '5px', border: '1px solid ' + LINE },
          },
          h('span', { style: style.path }, item.card + ' ← ' + item.source),
          h('span', { style: style.meta }, item.reason || '弱匹配'),
          inheritState.error && inheritState.for === item.card ? h('p', { style: style.alert }, inheritState.error) : null,
          h('button', {
            type: 'button', style: { ...style.expand, margin: 0 },
            'data-inherit': item.card,
            disabled: inheritState.busy === item.card,
            onClick: () => onInherit(item),
          }, inheritState.busy === item.card ? '继承中…' : '确认来源并继承历史'))))
        : null

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' }, 'data-view': 'library' },
        h('div', { style: { ...style.bar, flexWrap: 'wrap' } },
          h('span', { style: style.heading }, '全库改动流'),
          h('span', { style: style.meta }, filtered.length + ' 张匹配 · 显示 ' + visible.length),
          h('label', { style: { display: 'flex', gap: '4px', alignItems: 'center', minWidth: 0 } },
            h('span', { style: style.meta }, '检索'),
            h('input', { type: 'search', name: 'card-diff-library-search', autoComplete: 'off', 'aria-label': '检索全库历史', placeholder: '卡名、路径或摘要…', value: query, onChange: event => onQueryChange(event.target.value), style: { ...style.expand, minWidth: '120px', maxWidth: '100%' } })),
        candidateRows,
        orphans.length
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' }, 'data-view': 'orphans' },
            h('div', { style: style.bar },
              h('span', { style: style.heading }, '孤立历史（卡已不在卡库）'),
              h('span', { style: style.meta }, orphans.length + ' 张 · 不会自动删除')),
            orphans.map(rowOf))
          : null,
        recent.length ? recent.map(rowOf) : h('p', { style: style.empty }, '近 ' + RECENT_DAYS + ' 天没有改动记录。'),
        early.length
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '4px' } },
            h('button', { type: 'button', style: style.expand, onClick: onToggle },
              expanded ? '收起更早的卡（' + early.length + ' 张）' : '更早的卡（' + early.length + ' 张，' + RECENT_DAYS + ' 天以前）'),
            expanded ? early.map(rowOf) : null)
          : null,
        visible.length < filtered.length
          ? h('button', { type: 'button', style: style.expand, onClick: onShowMore }, '显示更多匹配卡（还有 ' + (filtered.length - visible.length) + ' 张）')
          : null))
    }

    const MATCH_LABELS = {
      'title-id': '同名·ID一致',
      title: '同名匹配',
      'title-order': '同名·按顺序',
      id: '跨名·ID一致',
      'title-content': '同名·内容近似',
      content: '内容近似',
      manual: '已手动配对',
    }

    const CANDIDATE_BASIS_LABELS = {
      'title-id': '同名·ID一致',
      title: '同名',
      id: 'ID一致',
      'id-num': '同序号ID',
    }

    function formatCandidateLabel(item, oppositeCatalog, currentPartnerKey, hint) {
      const title = item.title || (item.hint ? '（无名称 · ' + item.hint + '）' : '（无名称）')
      const posPrefix = String(item.title || '').startsWith('开场白 #') ? '' : ('#' + (Number(item.index) + 1) + ' ')
      const idPart = item.id ? ' [ID:' + item.id + ']' : ''
      const formatRatio = value => Number.isFinite(value) ? '差异约 ' + Math.round(value * 100) + '%' : ''
      const hintParts = []
      if (hint?.match && CANDIDATE_BASIS_LABELS[hint.match]) hintParts.push(CANDIDATE_BASIS_LABELS[hint.match])
      const hintRatioText = formatRatio(hint?.diffRatio)
      if (hintRatioText) hintParts.push(hintRatioText)
      const hintSuffix = hintParts.length ? ' · ' + hintParts.join(' · ') : ''

      if (item.key === currentPartnerKey) {
        const curParts = ['当前配对']
        if (item.match && MATCH_LABELS[item.match]) curParts.push(MATCH_LABELS[item.match])
        const curRatio = formatRatio(item.diffRatio) || hintRatioText
        if (curRatio) curParts.push(curRatio)
        return posPrefix + title + idPart + ' （' + curParts.join(' · ') + '）'
      }
      let status = '（未配对）'
      if (item.pairedKey) {
        const partner = oppositeCatalog?.find(other => other.key === item.pairedKey)
        const partnerName = partner ? (partner.title || '（无名称）') : item.pairedKey
        const selfParts = []
        if (item.match && MATCH_LABELS[item.match]) selfParts.push(MATCH_LABELS[item.match])
        const selfRatio = formatRatio(item.diffRatio)
        if (selfRatio) selfParts.push(selfRatio)
        const selfDetail = selfParts.length ? ' · ' + selfParts.join(' · ') : ''
        status = '（已配对: ' + partnerName + selfDetail + '，选择将抢占）'
      }
      return posPrefix + title + idPart + ' ' + status + hintSuffix
    }

    function WorkingRebindBar({ change, catalog, busy, onRebind }) {
      const groupCatalog = catalog?.[change.group]
      if (!groupCatalog) return null
      const entry = change.entry || {}
      const isPaired = change.kind === 'changed' || change.kind === 'unchanged'
      const isAdded = change.kind === 'added'
      const candidates = isAdded ? groupCatalog.left : groupCatalog.right
      const opposite = isAdded ? groupCatalog.right : groupCatalog.left
      const currentPartnerKey = isPaired ? (entry.rightKey || '') : ''

      return h('div', {
        'data-rebind-bar': change.group,
        style: {
          display: 'flex',
          gap: '8px',
          flexWrap: 'wrap',
          alignItems: 'center',
          margin: '6px 0',
          padding: '8px 10px',
          borderRadius: RADIUS_SM,
          border: '1px solid ' + LINE,
          background: CREAM,
          minWidth: 0,
        },
      },
      h('span', { style: { ...style.meta, fontWeight: 600 } }, isAdded ? '手动改绑左侧条目' : '手动改绑右侧条目'),
      candidates.length
        ? h('select', {
          'aria-label': isAdded ? '选择左侧条目手动配对' : '选择右侧条目手动配对',
          style: { ...style.expand, margin: 0, minWidth: 0, maxWidth: '100%', font: 'inherit' },
          value: currentPartnerKey,
          disabled: busy,
          onChange: event => {
            const pickedKey = event.target.value
            if (!pickedKey || pickedKey === currentPartnerKey) return
            if (isAdded) {
              onRebind({ group: change.group, action: 'pair', leftKey: pickedKey, rightKey: entry.rightKey })
            } else {
              onRebind({ group: change.group, action: 'pair', leftKey: entry.leftKey, rightKey: pickedKey })
            }
          },
        },
        !isPaired ? h('option', { value: '' }, isAdded ? '选择左侧条目手动配对…' : '选择右侧条目手动配对…') : null,
        candidates.map(item => h('option', { key: item.key, value: item.key },
          formatCandidateLabel(item, opposite, currentPartnerKey, entry.candidateHints?.[item.key]))))
        : h('span', { style: style.meta }, '对侧该分类暂无条目'),
      isPaired
        ? h('button', {
          type: 'button',
          className: BTN_CLASS,
          style: { ...style.expand, margin: 0 },
          disabled: busy,
          onClick: () => onRebind({
            group: change.group,
            action: 'split',
            leftKey: entry.leftKey,
            rightKey: entry.rightKey,
          }),
        }, '拆开')
        : null)
    }

    const MAX_OVERRIDES_BYTES = 200 * 1024
    const overridesKeyOf = args => JSON.stringify(args?.overrides || [])
    const jsonBytesOf = value => {
      const text = JSON.stringify(value)
      if (typeof TextEncoder === 'function') return new TextEncoder().encode(text).length
      return text.length * 3
    }

    /** 归并客户端累积的手动改绑列表，消除重复操作与被后续重新归属覆盖的冗余历史，语义与服务端重放严格等价。 */
    function compactOverrides(list) {
      const out = []
      const sameOv = (a, b) => a.group === b.group && a.action === b.action
        && (a.leftKey || '') === (b.leftKey || '') && (a.rightKey || '') === (b.rightKey || '')
      for (const item of list || []) {
        if (item.action === 'pair') {
          for (let i = out.length - 1; i >= 0; i -= 1) {
            const prev = out[i]
            if (prev.group !== item.group) continue
            if (sameOv(prev, item)) {
              out.splice(i, 1)
              continue
            }
            if (prev.action === 'split') {
              const nextLeft = prev.leftKey && prev.leftKey !== item.leftKey ? prev.leftKey : ''
              const nextRight = prev.rightKey && prev.rightKey !== item.rightKey ? prev.rightKey : ''
              if (!nextLeft && !nextRight) out.splice(i, 1)
              else out[i] = { group: prev.group, action: 'split', ...(nextLeft ? { leftKey: nextLeft } : {}), ...(nextRight ? { rightKey: nextRight } : {}) }
            }
          }
          out.push({ group: item.group, action: 'pair', leftKey: item.leftKey, rightKey: item.rightKey })
          continue
        }
        // action === 'split'
        for (let i = out.length - 1; i >= 0; i -= 1) {
          const prev = out[i]
          if (prev.group === item.group && prev.action === 'split'
            && (prev.leftKey || '') === (item.leftKey || '') && (prev.rightKey || '') === (item.rightKey || '')) {
            out.splice(i, 1)
          }
        }
        out.push({
          group: item.group,
          action: 'split',
          ...(item.leftKey ? { leftKey: item.leftKey } : {}),
          ...(item.rightKey ? { rightKey: item.rightKey } : {}),
        })
      }
      // 二次清理：仅当某条旧 pair 的左右两端在同组后续纯 pair 操作中都已各自重新配对（且中间未跨过依赖当前配对关系的 split 屏障）时才移除。
      const finalOut = []
      const seenLeft = new Map()
      const seenRight = new Map()
      for (let i = out.length - 1; i >= 0; i -= 1) {
        const cur = out[i]
        if (cur.action === 'split') {
          seenLeft.clear()
          seenRight.clear()
          finalOut.push(cur)
          continue
        }
        const lk = cur.leftKey ? cur.group + '\u0000' + cur.leftKey : ''
        const rk = cur.rightKey ? cur.group + '\u0000' + cur.rightKey : ''
        if (seenLeft.has(lk) && seenRight.has(rk)) continue
        finalOut.push(cur)
        if (lk) seenLeft.set(lk, true)
        if (rk) seenRight.set(rk, true)
      }
      return finalOut.reverse()
    }

    function buildCompareArgs({ left, right, mode, fillRemaining, overrides, snapshot, offset }) {
      return {
        left,
        right,
        mode,
        ...(fillRemaining ? { fillRemaining: true } : {}),
        ...(overrides?.length ? { overrides } : {}),
        ...(snapshot ? { snapshot } : {}),
        ...(offset !== undefined ? { offset } : {}),
      }
    }

    function WorkingTextPane({ args, index, fieldPath, call, autoLoad, globalDiffMode = null }) {
      const [view, setView] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const overridesKey = overridesKeyOf(args)
      const argsKey = [args?.left, args?.right, args?.snapshot, args?.mode, args?.fillRemaining, overridesKey]
      useEffect(() => {
        setView(null)
        setError('')
        setBusy(false)
      }, [...argsKey, index, fieldPath])
      const load = useCallback(async (expand, offset = 0) => {
        setBusy(true)
        setError('')
        try {
          const next = await call('card-diff:compare-cards-text', {
            ...args,
            index,
            ...(fieldPath ? { fieldPath } : {}),
            expand,
            offset,
          })
          setView(current => (offset ? { ...next, rows: [...(current?.rows || []), ...next.rows] } : next))
        } catch (problem) {
          setError(String(problem?.message || problem))
        } finally {
          setBusy(false)
        }
      }, [...argsKey, index, fieldPath, call])
      useEffect(() => {
        if (autoLoad && !view && !busy && !error) void load(false, 0)
      }, [autoLoad, view, busy, error, load])
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '6px', minWidth: 0 } },
        view ? h(DiffMode, { view, variant: 'overlay', globalDiffMode }) : null,
        busy ? h('p', { style: style.empty }, '读取中…') : null,
        error ? h('p', { style: style.alert, role: 'alert' }, error) : null,
        (view?.windowed || Number.isFinite(view?.next))
          ? h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' } },
            view?.windowed ? h('button', { type: 'button', className: BTN_CLASS, style: style.expand, disabled: busy, onClick: () => void load(true) }, '展开全文') : null,
            Number.isFinite(view?.next) ? h('button', { type: 'button', className: BTN_CLASS, style: style.expand, disabled: busy, onClick: () => void load(!view.windowed, view.next) }, '继续读取') : null)
          : null)
    }

    const CHANGE_KIND_META = {
      added: {
        symbol: '+ ',
        label: '新增 · ',
        shortLabel: '新增',
        badgeStyle: {
          ...style.badge,
          borderColor: 'color-mix(in srgb, ' + GREEN + ' 70%, var(--dsh-tavern-accent-border, var(--dsw-alias-border-l2)))',
          background: 'color-mix(in srgb, ' + GREEN + ' 10%, var(--dsh-tavern-accent-surface, var(--dsw-alias-bg-layer-1)))',
          color: GREEN,
        },
      },
      removed: {
        symbol: '− ',
        label: '删除 · ',
        shortLabel: '删除',
        badgeStyle: {
          ...style.badge,
          borderColor: 'color-mix(in srgb, ' + RED + ' 70%, var(--dsh-tavern-accent-border, var(--dsw-alias-border-l2)))',
          background: 'color-mix(in srgb, ' + RED + ' 10%, var(--dsh-tavern-accent-surface, var(--dsw-alias-bg-layer-1)))',
          color: RED,
        },
      },
      unchanged: {
        symbol: '= ',
        label: '无差异 · ',
        shortLabel: '无差异',
        badgeStyle: {
          ...style.badge,
          borderColor: ACCENT_BORDER,
          background: 'color-mix(in srgb, var(--dsh-tavern-accent-muted, var(--dsw-alias-label-secondary)) 10%, transparent)',
          color: ACCENT_MUTED,
        },
      },
      changed: {
        symbol: '± ',
        label: '修改 · ',
        shortLabel: '修改',
        badgeStyle: {
          ...style.badge,
          borderColor: ACCENT_BORDER,
          background: TINT,
          color: ACCENT_INK,
        },
      },
    }

    function WorkingDiffRow({ change, args, call, catalog, busy, onRebind, open, onOpenChange, globalDiffMode = null }) {
      const [localOpened, setLocalOpened] = useState(false)
      const isControlled = typeof open === 'boolean' && typeof onOpenChange === 'function'
      const opened = isControlled ? open : localOpened
      const overridesKey = overridesKeyOf(args)
      useEffect(() => {
        if (!isControlled) setLocalOpened(false)
      }, [
        isControlled,
        args?.snapshot, args?.mode, args?.fillRemaining, overridesKey,
        change.index, change.path, change.kind, change.entry?.leftKey, change.entry?.rightKey,
      ])
      const applyOpen = nextOpen => {
        const want = Boolean(nextOpen)
        if (want === opened) return
        if (isControlled) onOpenChange(want)
        else setLocalOpened(want)
      }
      const handleToggle = event => {
        const nextOpen = event?.currentTarget ? Boolean(event.currentTarget.open) : !opened
        applyOpen(nextOpen)
      }
      const handleSummaryClick = event => {
        if (typeof event?.preventDefault === 'function') event.preventDefault()
        applyOpen(!opened)
      }

      const kindMeta = CHANGE_KIND_META[change.kind] || CHANGE_KIND_META.changed
      const kindSymbol = kindMeta.symbol
      const kindLabel = kindMeta.label
      const rowBoxStyle = {
        padding: '8px 10px',
        marginTop: '6px',
        borderRadius: RADIUS_SM,
        border: '1px solid ' + LINE,
        background: CREAM,
        minWidth: 0,
      }
      if (change.listKind === 'array') {
        const items = change.arrayItems || []
        const total = Number.isFinite(change.itemsTotal) ? change.itemsTotal : items.length
        const omitted = Math.max(0, total - items.length)
        const arrLabel = change.label || clientFieldLabel(change.path, change.group)
        return h('details', { open: opened, 'data-working-row': change.index, style: rowBoxStyle, onToggle: handleToggle },
          h('summary', { style: { cursor: 'pointer', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', overflowWrap: 'anywhere', minWidth: 0 }, onClick: handleSummaryClick },
            h('span', { style: { ...kindMeta.badgeStyle, fontWeight: 600 } }, kindSymbol + kindMeta.shortLabel),
            h('span', { style: { fontWeight: 600, overflowWrap: 'anywhere' } }, arrLabel),
            h('span', { style: style.badge }, '列表变更 ' + total + ' 处'),
            h('span', { style: { ...style.meta, ...style.path, opacity: 0.58, fontSize: '11px', marginLeft: 'auto' } }, change.path)),
          opened
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px', marginTop: '6px' } },
              items.map((it, idx) => h('span', { key: idx, style: { ...style.path, color: it.op === 'removed' ? RED : it.op === 'added' ? GREEN : undefined } },
                itemSymbol(it.op) + ' ' + it.label
                + (it.op === 'moved' && it.indexFrom !== null && it.indexTo !== null ? ' （#' + (it.indexFrom + 1) + ' → #' + (it.indexTo + 1) + '）' : ''))),
              omitted > 0
                ? h('span', { style: style.meta }, '已显示前 ' + items.length + ' 项，另有 ' + omitted + ' 项未内联（共 ' + total + ' 处）')
                : null)
            : null)
      }
      const renderWorkingRichField = (field, idx) => {
        const fLabel = field.label || clientFieldLabel(field.relPath || field.path, change.group)
        const rawRel = field.relPath || field.path || ''
        const showMuted = rawRel && fLabel !== rawRel.replace(/^\//, '')
        return h('div', { key: (field.path || idx) + ':' + change.index, style: { display: 'flex', flexDirection: 'column', gap: '4px', paddingLeft: '8px', borderLeft: '2px solid ' + LINE, minWidth: 0 } },
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'baseline' } },
            h('strong', { style: { fontSize: '12.5px', color: ACCENT_INK } }, fLabel),
            showMuted ? h('span', { style: SUB_PATH_STYLE }, rawRel) : null),
          h(WorkingTextPane, { args, index: change.index, fieldPath: field.path, call, autoLoad: opened, globalDiffMode }))
      }

      if (change.listKind === 'object') {
        const objLabel = change.label || clientFieldLabel(change.path, change.group)
        const showMutedPath = objLabel !== change.path.replace(/^\//, '')
        const { compactFields, richFields } = partitionCompactFields(change.fields || [])
        return h('details', { open: opened, 'data-working-row': change.index, style: rowBoxStyle, onToggle: handleToggle },
          h('summary', { style: { cursor: 'pointer', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', overflowWrap: 'anywhere', minWidth: 0 }, onClick: handleSummaryClick },
            h('span', { style: { ...kindMeta.badgeStyle, fontWeight: 600 } }, kindSymbol + kindMeta.shortLabel),
            h('span', { style: { fontWeight: 600, overflowWrap: 'anywhere' } }, objLabel),
            h('span', { style: style.badge }, (change.fields || []).length + ' 个子项'),
            showMutedPath ? h('span', { style: { ...style.meta, ...style.path, opacity: 0.58, fontSize: '11px', marginLeft: 'auto' } }, change.path) : null),
          opened
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '6px', minWidth: 0 } },
              renderCompactSettingsSection(compactFields, { group: change.group, wbReadOnly: true }),
              richFields.length
                ? h('div', { 'data-long-diff-section': 'true', style: { display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 } },
                  richFields.map(renderWorkingRichField))
                : null)
            : null)
      }
      if (!change.aggregated) {
        const titles = change.entry ? [...new Set([change.entry.titleFrom, change.entry.titleTo].filter(Boolean))] : []
        const fieldLabel = change.label || clientFieldLabel(change.path, change.group)
        return h('details', {
          open: opened,
          'data-working-row': change.index,
          style: rowBoxStyle,
          onToggle: handleToggle,
        },
        h('summary', {
          style: { cursor: 'pointer', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', overflowWrap: 'anywhere', minWidth: 0 },
          onClick: handleSummaryClick,
        },
          h('span', { style: { ...kindMeta.badgeStyle, fontWeight: 600 } }, kindSymbol + kindMeta.shortLabel),
          h('span', { style: { fontWeight: 600, overflowWrap: 'anywhere' } }, (titles.length ? titles.join(' → ') + ' · ' : '') + fieldLabel),
          h('span', { style: { ...style.meta, ...style.path, opacity: 0.58, fontSize: '11px', marginLeft: 'auto' } }, change.path)),
        opened ? h(WorkingTextPane, { args, index: change.index, call, autoLoad: opened, globalDiffMode }) : null)
      }

      const entry = change.entry || {}
      const displayFrom = entry.titleFrom || (entry.hintFrom ? '（无名称 · ' + entry.hintFrom + '）' : '')
      const displayTo = entry.titleTo || (entry.hintTo ? '（无名称 · ' + entry.hintTo + '）' : '')
      const titleText = displayFrom && displayTo && displayFrom !== displayTo
        ? displayFrom + ' → ' + displayTo
        : (displayTo || displayFrom || '（无名称）')
      const idText = entry.idFrom && entry.idTo && entry.idFrom !== entry.idTo
        ? '#' + entry.idFrom + ' → #' + entry.idTo
        : ((entry.idTo || entry.idFrom) ? '#' + (entry.idTo || entry.idFrom) : '')
      const sideTag = change.kind === 'removed' ? '仅左卡' : '仅右卡'
      const matchText = change.kind === 'unchanged'
        ? '已手动配对 · 无差异'
        : change.kind === 'changed'
          ? (MATCH_LABELS[entry.match] || entry.reason || '已配对')
          : (entry.splitLocked ? '已手动拆开 · ' + sideTag : '未配对 · ' + sideTag)
      const ratioText = Number.isFinite(entry.diffRatio)
        ? '差异约 ' + Math.round(entry.diffRatio * 100) + '%'
        : ''
      const changedSummary = changedSummaryOfCard(change)
      const detailMeta = change.group === 'greetings'
        ? (change.kind === 'unchanged' ? '无文本差异 · ' + change.path : change.kind === 'changed' ? '正文修改 · ' + change.path : change.path)
        : change.kind === 'unchanged'
          ? '0 项属性变化 · ' + change.path
          : change.kind === 'changed'
            ? (change.fields || []).length + ' 项属性变化 · ' + change.path
            : change.path

      return h('details', {
        open: opened,
        'data-working-row': change.index,
        style: rowBoxStyle,
        onToggle: handleToggle,
      },
      h('summary', {
        style: { cursor: 'pointer', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', overflowWrap: 'anywhere', minWidth: 0 },
        onClick: handleSummaryClick,
      },
        h('span', { style: { ...kindMeta.badgeStyle, fontWeight: 600 } }, kindSymbol + kindLabel + titleText),
        idText ? h('span', { style: style.badge }, idText) : null,
        h('span', { style: { ...style.badge, ...(entry.manual ? { borderColor: ACCENT_BORDER, background: TINT, color: ACCENT_INK } : {}) } }, matchText),
        ratioText ? h('span', { style: { ...style.badge, borderColor: ACCENT_BORDER, color: ACCENT_INK } }, ratioText) : null,
        changedSummary ? h('span', { style: { ...style.badge, borderColor: ACCENT_BORDER, color: ACCENT_INK } }, changedSummary) : null,
        h('span', { style: { ...style.meta, ...style.path, opacity: 0.58, fontSize: '11px', marginLeft: 'auto' } }, detailMeta)),
      opened
        ? (() => {
          const { compactFields, richFields } = partitionCompactFields(change.fields || [])
          return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '8px', minWidth: 0 } },
            h(WorkingRebindBar, { change, catalog, busy, onRebind }),
            change.kind === 'unchanged'
              ? h('p', { style: style.meta }, '两侧条目所有字段完全一致，无差异。')
              : change.group === 'greetings'
                ? h('div', { 'data-long-diff-section': 'true', style: { display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 } },
                  h(WorkingTextPane, { args, index: change.index, call, autoLoad: opened, globalDiffMode }))
                : (change.fields || []).length > 0
                  ? [
                    renderCompactSettingsSection(compactFields, { group: change.group, wbReadOnly: true }),
                    richFields.length
                      ? h('div', { key: 'rich', 'data-long-diff-section': 'true', style: { display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 } },
                        richFields.map(renderWorkingRichField))
                      : null,
                  ]
                  : h(WorkingTextPane, { args, index: change.index, call, autoLoad: opened, globalDiffMode }))
        })()
        : null)
    }

    const workingRowKeyOf = (snapshot, change) => String(snapshot || '') + ':' + change.index

    function WorkingCompare({ cards, selected, call, close }) {
      useEscapeClose(close)
      const [left, setLeft] = useState(selected || '')
      const [right, setRight] = useState('')
      const [mode, setMode] = useState('fast')
      const [fillRemaining, setFillRemaining] = useState(false)
      const [overrides, setOverrides] = useState([])
      const [catalog, setCatalog] = useState(null)
      const [page, setPage] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [collapsedCategories, setCollapsedCategories] = useState(() => new Set())
      const [expandedEntries, setExpandedEntries] = useState(() => new Set())
      const [rowFilter, setRowFilter] = useState('all')
      const [globalDiff, setGlobalDiff] = useState({ split: false, seq: 0 })
      const resetSessionUi = () => {
        setCollapsedCategories(new Set())
        setExpandedEntries(new Set())
        setRowFilter('all')
      }
      const pick = (label, sideHint, value, other, set) => h('label', { style: { display: 'grid', gap: '4px', minWidth: 0 } },
        h('span', { style: { fontSize: '12px', fontWeight: 600, color: ACCENT_INK } }, label + ' ', h('span', { style: style.meta }, '· ' + sideHint)),
        h('select', { style: { ...style.expand, margin: 0, width: '100%', minWidth: 0, maxWidth: '100%', font: 'inherit', padding: '6px 8px' }, value, disabled: busy, onChange: event => {
          set(event.target.value); setPage(null); setCatalog(null); setOverrides([]); setFillRemaining(false); setError(''); resetSessionUi()
        } }, h('option', { value: '' }, '选择一张卡'), cards.map(item => h('option', {
          key: item.card, value: item.card, disabled: item.card === other,
        }, item.name || item.card))))
      async function load(offset, { nextMode = mode, nextFill = fillRemaining, nextOverrides = overrides, useSnapshot = Boolean(offset) } = {}) {
        const compacted = compactOverrides(nextOverrides)
        if (compacted.length > 2000 || jsonBytesOf(compacted) > MAX_OVERRIDES_BYTES) {
          setError('手动改绑操作数量过多或数据超过 200 KB 限额，请先重置手动改绑后再试')
          return
        }
        setBusy(true); setError('')
        if (!offset && !useSnapshot) {
          setPage(null)
          resetSessionUi()
        }
        try {
          const next = await call('card-diff:compare-cards', buildCompareArgs({
            left,
            right,
            mode: nextMode,
            fillRemaining: nextFill,
            overrides: compacted,
            offset,
            snapshot: useSnapshot ? page?.snapshot : undefined,
          }))
          if (offset) {
            setPage({ ...next, changes: [...page.changes, ...next.changes] })
          } else {
            setPage(next)
            setCatalog(next.catalog || null)
            setOverrides(compacted)
            setFillRemaining(Boolean(next.fillRemaining))
            setExpandedEntries(new Set())
          }
        } catch (problem) { setError(String(problem?.message || problem)) }
        finally { setBusy(false) }
      }
      const activeMode = page?.mode || mode
      const activeFill = Boolean(page?.fillRemaining)
      const args = page ? buildCompareArgs({
        left,
        right,
        snapshot: page.snapshot,
        mode: activeMode,
        fillRemaining: activeFill,
        overrides,
      }) : null
      const handleRebind = action => {
        if (!page || busy) return
        const nextOverrides = compactOverrides([...overrides, action])
        if (nextOverrides.length > 2000 || jsonBytesOf(nextOverrides) > MAX_OVERRIDES_BYTES) {
          setError('手动改绑操作数量过多或数据超过 200 KB 限额，请先重置手动改绑后再试')
          return
        }
        void load(0, { nextMode: activeMode, nextFill: activeFill, nextOverrides, useSnapshot: true })
      }
      const toggleCategory = id => setCollapsedCategories(current => {
        const next = new Set(current)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
      const setRowOpen = (rowKey, nextOpen) => setExpandedEntries(current => {
        const want = Boolean(nextOpen)
        if (current.has(rowKey) === want) return current
        const next = new Set(current)
        if (want) next.add(rowKey)
        else next.delete(rowKey)
        return next
      })
      const isUnpairedChange = change => Boolean(change?.aggregated && (change.kind === 'added' || change.kind === 'removed'))
      const matchesFilter = change => {
        if (rowFilter === 'unpaired') return isUnpairedChange(change)
        if (rowFilter === 'paired') return !isUnpairedChange(change)
        return true
      }
      const allChanges = page?.changes || []
      const filteredChanges = allChanges.filter(matchesFilter)
      const matchingRowKeys = filteredChanges.map(change => workingRowKeyOf(page?.snapshot, change))
      const expandAllEntries = () => setExpandedEntries(current => {
        const next = new Set(current)
        for (const key of matchingRowKeys) next.add(key)
        return next
      })
      const collapseAllEntries = () => setExpandedEntries(current => {
        const next = new Set(current)
        for (const key of matchingRowKeys) next.delete(key)
        return next
      })
      const unpairedLoadedCount = allChanges.filter(isUnpairedChange).length
      const pairedLoadedCount = allChanges.length - unpairedLoadedCount
      const unpairedTotalCount = Number.isFinite(page?.pairingMeta?.unpairedTotal)
        ? page.pairingMeta.unpairedTotal
        : unpairedLoadedCount
      const pairedMetaTotal = Number.isFinite(page?.pairingMeta?.pairedTotal)
        ? page.pairingMeta.pairedTotal
        : null
      const groupedChanges = new Map()
      const unpairedByGroup = new Map()
      for (const change of filteredChanges) {
        const gid = change.group || 'other'
        if (!groupedChanges.has(gid)) groupedChanges.set(gid, [])
        groupedChanges.get(gid).push(change)
        if (isUnpairedChange(change)) unpairedByGroup.set(gid, (unpairedByGroup.get(gid) || 0) + 1)
      }
      const metaGroupMap = new Map((page?.groups || []).map(g => [g.id, g]))
      const orderedGroupIds = [
        ...GROUP_ORDER.filter(id => groupedChanges.has(id)),
        ...[...groupedChanges.keys()].filter(id => !GROUP_ORDER.includes(id)),
      ]
      const categoryCards = orderedGroupIds.map(id => {
        const list = groupedChanges.get(id) || []
        const meta = metaGroupMap.get(id)
        const groupPairStats = page?.pairingMeta?.groups?.[id]
        const groupUnpairedTotal = groupPairStats
          ? (Number(groupPairStats.added) || 0) + (Number(groupPairStats.removed) || 0)
          : (unpairedByGroup.get(id) || 0)
        return {
          id,
          label: meta?.label || GROUP_LABELS[id] || id,
          list,
          unpairedCount: rowFilter === 'paired' ? 0 : groupUnpairedTotal,
          totalCount: rowFilter === 'all' && Number.isFinite(meta?.count) ? meta.count : list.length,
        }
      })
      const staleHost = Boolean(page && !page.pairingMeta)
      return h('section', {
        style: {
          ...style.root,
          background: CREAM,
          height: 'auto',
          minHeight: '100%',
          overflowY: 'visible',
          padding: '18px clamp(12px, 2vw, 24px) 32px',
          gap: '12px',
        },
        'data-plugin': 'dsh-tavern-card-diff',
        'data-view': 'working-compare',
      },
        h('style', null, FOCUS_CSS),
        h('header', { 'data-overlay-header': 'true', style: style.overlayHeader },
          h('div', { 'data-overlay-title': 'true', style: style.overlayTitleGroup },
            h('h2', { style: { ...style.heading, fontSize: '20px' } }, '两卡工作版对比'),
            h('p', { style: { ...style.meta, margin: 0 } }, '只比较当前已保存的内容，不写入角色卡或历史。')),
          h('div', { 'data-overlay-actions': 'true', style: { ...style.overlayActions, gap: '8px' } },
            renderGlobalDiffSwitcher(globalDiff.split, want => setGlobalDiff(cur => ({ split: want, seq: cur.seq + 1 }))),
            h('button', { type: 'button', className: BTN_CLASS, style: style.overlayBtn, autoFocus: true, onClick: close }, '关闭'))),
        h('div', { 'data-card-picker': 'true', style: { ...style.surfaceCard, flexShrink: 0 } },
          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '12px' } },
            pick('左卡', '对照基准', left, right, setLeft),
            pick('右卡', '目标对照', right, left, setRight)),
          h('div', { style: { display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' } },
            h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', minWidth: 0 } },
              h('span', { style: style.meta }, '配对模式'),
              h('div', { role: 'group', 'aria-label': '配对模式', style: style.segmented },
                [['fast', '快速模式'], ['smart', '智能模式']].map(([id, label]) => h('button', {
                  key: id,
                  type: 'button',
                  className: BTN_CLASS,
                  style: { ...style.segItem, ...(mode === id ? style.segItemOn : {}) },
                  'aria-pressed': mode === id,
                  disabled: busy,
                  onClick: () => {
                    if (mode === id) return
                    setMode(id)
                    setFillRemaining(false)
                    setOverrides([])
                    setCatalog(null)
                    setPage(null)
                    setError('')
                    resetSessionUi()
                  },
                }, label)))),
            h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', minWidth: 0 } },
              h('button', {
                type: 'button',
                className: BTN_CLASS,
                style: { ...style.expand, margin: 0, padding: '6px 14px', borderColor: ACCENT_BORDER, background: TINT, fontWeight: 650 },
                onClick: () => {
                  setFillRemaining(false)
                  setOverrides([])
                  setCatalog(null)
                  void load(0, { nextMode: mode, nextFill: false, nextOverrides: [], useSnapshot: false })
                },
                disabled: busy || !left || !right || left === right,
              }, busy ? '读取中…' : '比较工作版'),
              page && activeMode === 'fast' && !activeFill && page.pairingMeta?.hasUnpaired
                ? h('button', {
                  type: 'button',
                  className: BTN_CLASS,
                  style: { ...style.expand, margin: 0 },
                  disabled: busy,
                  onClick: () => void load(0, { nextMode: 'fast', nextFill: true, nextOverrides: overrides, useSnapshot: true }),
                }, '对剩余未配对条目智能配对')
                : null,
              page && overrides.length > 0
                ? h('button', {
                  type: 'button',
                  className: BTN_CLASS,
                  style: { ...style.expand, margin: 0 },
                  disabled: busy,
                  onClick: () => void load(0, { nextMode: activeMode, nextFill: activeFill, nextOverrides: [], useSnapshot: true }),
                }, '重置手动改绑')
                : null))),
        (activeFill || overrides.length > 0)
          ? h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
            activeFill ? h('span', { style: style.badge }, '已对剩余未配对条目智能补配') : null,
            overrides.length > 0 ? h('span', { style: { ...style.badge, borderColor: ACCENT_BORDER, background: TINT, color: ACCENT_INK } }, '已应用 ' + overrides.length + ' 项手动调整') : null)
          : null,
        staleHost
          ? h('p', { style: { ...style.alert, flexShrink: 0 }, role: 'alert' },
            '检测到宿主侧仍在运行旧版对比服务（未返回条目配对与未配对清单），请完整重启一次 DSH 使新版对比功能生效。')
          : null,
        error ? h('p', { style: { ...style.alert, flexShrink: 0 }, role: 'alert' }, error) : null,
        page?.pairingMeta?.budgetSkipped
          ? h('p', {
            style: {
              margin: 0,
              padding: '8px 12px',
              borderRadius: RADIUS_SM,
              border: '1px solid ' + ACCENT_BORDER,
              background: TINT,
              color: ACCENT_INK,
              fontSize: '12px',
              lineHeight: 1.5,
              overflowWrap: 'anywhere',
              flexShrink: 0,
            },
            role: 'status',
          }, ((page.pairingMeta.budgetReasons || []).join('；') || '部分条目超出规模或计算预算，已跳过内容近似比对')
            + '（未自动配对的长条目已保留在下方「未配对」列表中，可随时手动改绑）')
          : null,
        page ? h('div', {
          'data-toolbar': 'working-compare',
          style: {
            display: 'flex',
            gap: '8px',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '10px 12px',
            borderRadius: RADIUS_MD,
            border: '1px solid ' + LINE,
            background: SURFACE,
            minWidth: 0,
            flexShrink: 0,
          },
        },
          h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', minWidth: 0 } },
            h('strong', { style: { fontFamily: FONT_DISPLAY, fontSize: '14px', color: ACCENT_INK } }, page.total ? '共 ' + page.total + ' 处差异' : '两张卡的工作版没有差异'),
            page.total && allChanges.length < page.total
              ? h('span', { style: style.badge }, '已加载 ' + allChanges.length + ' / ' + page.total)
              : null,
            categoryCards.length ? h('span', { style: style.badge }, categoryCards.length + ' 个分类') : null,
            pairedMetaTotal !== null ? h('span', { style: style.badge }, '已配对 ' + pairedMetaTotal + ' 对') : null,
            page.pairingMeta
              ? h('span', {
                style: {
                  ...style.badge,
                  ...(unpairedTotalCount > 0 ? { borderColor: ACCENT_BORDER, background: TINT, color: ACCENT_INK, fontWeight: 600 } : {}),
                },
              }, '未配对 ' + unpairedTotalCount + ' 项')
              : null,
            allChanges.length > 0
              ? h('div', { role: 'group', 'aria-label': '差异筛选', style: style.segmented },
                [
                  ['all', '全部 (' + allChanges.length + ')'],
                  ['unpaired', '未配对 (' + unpairedLoadedCount + ')'],
                  ['paired', '已配对/其他 (' + pairedLoadedCount + ')'],
                ].map(([fid, flabel]) => h('button', {
                  key: fid,
                  type: 'button',
                  className: BTN_CLASS,
                  'data-filter': fid,
                  style: { ...style.segItem, ...(rowFilter === fid ? style.segItemOn : {}) },
                  'aria-pressed': rowFilter === fid,
                  onClick: () => setRowFilter(fid),
                }, flabel)))
              : null),
          h('div', { role: 'group', 'aria-label': '条目展开控制', style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' } },
            h('button', {
              type: 'button',
              className: BTN_CLASS,
              style: { ...style.expand, margin: 0 },
              disabled: busy || matchingRowKeys.length === 0,
              onClick: expandAllEntries,
            }, '全部展开'),
            h('button', {
              type: 'button',
              className: BTN_CLASS,
              style: { ...style.expand, margin: 0 },
              disabled: busy || matchingRowKeys.length === 0,
              onClick: collapseAllEntries,
            }, '全部折叠'))) : null,
        page && allChanges.length > 0 && categoryCards.length === 0
          ? h('p', { style: { ...style.empty, ...style.surfaceCard, flexShrink: 0 } },
            rowFilter === 'unpaired'
              ? '当前已加载结果中没有未配对的世界书、正则、脚本或备选开场白项目（所有条目均已配对）；如需调整对应关系，可切回「全部」展开任意条目进行手动改绑或拆开。'
              : '当前筛选条件下没有符合的差异项。')
          : null,
        categoryCards.map(group => {
          const opened = !collapsedCategories.has(group.id)
          const baseCountText = group.list.length < group.totalCount
            ? group.list.length + ' / ' + group.totalCount + ' 项'
            : group.list.length + ' 项'
          const countText = group.unpairedCount > 0 && rowFilter !== 'unpaired'
            ? baseCountText + ' · 未配对 ' + group.unpairedCount
            : baseCountText
          return h('section', {
            key: group.id,
            'data-category-card': group.id,
            style: {
              display: 'flex',
              flexDirection: 'column',
              borderRadius: RADIUS_MD,
              border: '1px solid ' + LINE,
              background: SURFACE,
              minWidth: 0,
              flexShrink: 0,
            },
          },
            renderCategoryButton({
              groupId: group.id,
              label: group.label,
              countText,
              opened,
              onClick: () => toggleCategory(group.id),
              isWorking: true,
            }),
            opened ? h('div', { style: { display: 'flex', flexDirection: 'column', padding: '4px 10px 10px', minWidth: 0 } },
              group.list.map(change => {
                const rowKey = workingRowKeyOf(page.snapshot, change)
                return h(WorkingDiffRow, {
                  key: rowKey,
                  args,
                  call,
                  change,
                  catalog,
                  busy,
                  onRebind: handleRebind,
                  open: expandedEntries.has(rowKey),
                  onOpenChange: nextOpen => setRowOpen(rowKey, nextOpen),
                  globalDiffMode: globalDiff,
                })
              })) : null)
        }),
        Number.isFinite(page?.nextOffset) ? h('button', {
          type: 'button',
          className: BTN_CLASS,
          style: { ...style.expand, flexShrink: 0 },
          disabled: busy,
          onClick: () => void load(page.nextOffset, { nextMode: activeMode, nextFill: activeFill, nextOverrides: overrides, useSnapshot: true }),
        }, '读取更多差异') : null)
    }

    const isValidSeq = seq => seq !== '' && seq !== null && seq !== undefined && Number.isFinite(Number(seq))
    const playableSeqsOf = value => {
      const hasB = value !== null && value !== undefined && 'readableFrom' in value
      const rFrom = Number.isFinite(value?.readableFrom) ? value.readableFrom : null
      const canPlay = seq => (hasB ? rFrom !== null && Number(seq) >= rFrom : true)
      const seqs = new Set()
      for (const entry of value?.entries || []) {
        if (isValidSeq(entry?.seq) && canPlay(entry.seq)) seqs.add(Number(entry.seq))
      }
      if (isValidSeq(value?.baselineSeq) && canPlay(value.baselineSeq)) seqs.add(Number(value.baselineSeq))
      return [...seqs].sort((a, b) => a - b)
    }
    const reconcilePicked = (current, card, list) => {
      const sameCard = current.card === card
      const keep = field => (sameCard && isValidSeq(current[field]) && list.includes(Number(current[field])) ? Number(current[field]) : '')
      const keptTo = keep('to')
      const keptFrom = keep('from')
      const to = keptTo !== '' ? keptTo : (list.length ? list[list.length - 1] : '')
      const from = keptFrom !== '' ? keptFrom : (list.length > 1 ? list[list.length - 2] : '')
      if (current.card === card && current.from === from && current.to === to) return current
      return { card, from, to }
    }

    /** @param {{ui: object, visible?: boolean}} props */
    function Panel({ ui, visible, gameId }) {
      const [overview, setOverview] = useState({ loading: true, error: '', data: null })
      const [dismissedCoexistence, setDismissedCoexistence] = useState(readDismissedCoexistence)
      // 本挂载内的手选：一旦发生就不再被自动回落顶掉，人点过的卡是他当前的阅读对象。
      const [manual, setManual] = useState('')
      // 上次有效选择：跨组件卸载/重挂保留，只存卡路径。
      const [lastCard, setLastCard] = useState(readLastCard)
      // 页签只记用户显式点过的选择；空串表示「跟着自动回落走」，不是锁。
      const [tabChoice, setTabChoice] = useState('')
      // 全库流里较早的卡是否展开（默认折叠）。
      const [showEarly, setShowEarly] = useState(false)
      const [libraryQuery, setLibraryQuery] = useState('')
      const [libraryLimit, setLibraryLimit] = useState(100)
      const [showHidden, setShowHidden] = useState(false)
      // 有效 cardSave.path 的证据卡：来自回复观察，未收到观察时先看缓存里已有的那一份。
      const [evidenceCard, setEvidenceCard] = useState(() => saveEvidenceOf(replyCache.get(String(gameId || '')))?.card || '')
      const [timeline, setTimeline] = useState(null)
      // 全局开关与手动基线：都经宿主处理器，结果（含「没写进磁盘」）原样显示，不在本地假装成功。
      const [control, setControl] = useState({ busy: '', error: '', note: '' })
      // 分页：cursor 为空表示已经翻到最早一条。
      const [older, setOlder] = useState({ cursor: null, loading: false, error: '' })
      // 全屏并排选中的两个留存版本。按卡绑定：同卡刷新保留手选（含基线 seq=0），换卡重置。
      const [picked, setPicked] = useState({ card: '', from: '', to: '' })
      const [overlayError, setOverlayError] = useState('')
      // 副本继承：只有用户在这一行点了确认才会调宿主。弱匹配候选自己不会变成历史。
      const [inheritState, setInheritState] = useState({ busy: '', for: '', error: '', note: '' })
      // 整组恢复的勾选：key 是 (记录序号, 路径, 条目身份)，与界面上看到的那一条严格对应。
      const [batchPicks, setBatchPicks] = useState([])
      const [management, setManagement] = useState(null)
      const [managementNote, setManagementNote] = useState('')
      const managing = React.useRef(false)
      const overlay = React.useRef(null)
      const selectedRef = useRefSafe('')
      const timelineReqRef = useRefSafe(0)

      const call = useCallback(async (name, args) => {
        if (!ui || typeof ui.callHost !== 'function') throw new Error('侧栏接口不可用')
        return await ui.callHost(name, args || {})
      }, [ui])

      const read = useCallback(async () => {
        try {
          const data = await call('card-diff:overview', { summaryOnly: true })
          setOverview({ loading: false, error: '', data })
        } catch (error) {
          setOverview({ loading: false, error: String(error?.message || error), data: null })
        }
      }, [call])

      // 2 秒增量：可见才轮询，隐藏立刻停；卸载停定时器。只拉摘要，不拉正文。
      useEffect(() => {
        if (visible === false) return undefined
        void read()
        const timer = setInterval(() => { void read() }, POLL_MS)
        return () => clearInterval(timer)
      }, [read, visible])

      // 回复观察：拿 cardSave 作为「这一轮工作台保存了哪张卡」的证据；失败只影响本功能。
      useEffect(() => {
        if (typeof ui?.watchReply !== 'function' || !gameId) return undefined
        try {
          return ui.watchReply(String(gameId), state => {
            try {
              replyCache.set(String(gameId), state)
              const evidence = saveEvidenceOf(state)
              // 同步记下线索：下一次轮询/面板重渲染就能用它选卡，判断本身不请求宿主。
              if (evidence) {
                const key = evidence.sessionId + '\u0000' + evidence.turn + '\u0000' + evidence.card
                if (!clueSent.has(key)) {
                  clueSent.add(key)
                  void call('card-diff:clue', { sessionId: evidence.sessionId, card: evidence.card, turn: evidence.turn, at: new Date().toISOString() })
                    .catch(() => { clueSent.delete(key) })
                }
              }
              // 证据是状态而不是一次性的页签锁：晚到的有效证据让当前卡生效，但不改写用户显式选择。
              setEvidenceCard(evidence ? evidence.card : '')
            } catch (_) { /* 观察回调里的异常不许影响面板 */ }
          })
        } catch (error) {
          try { console.warn('[dsh-tavern-card-diff] 回复观察不可用，来源线索关闭：', error?.message) } catch (_) {}
          return undefined
        }
      }, [call, gameId, ui])

      const cards = overview.data?.cards || []
      const known = card => Boolean(card) && cards.some(item => item.card === card)
      // 有效选择：本挂载手选 → 有效 cardSave.path → 上次有效选择 → 空（全库流）。
      // 候选必须还在库里才算数，失效的候选直接跳过，不拿它当当前卡。
      const chosen = [manual, evidenceCard, lastCard].find(known) || ''
      // 当前卡只认上面四条真实来源里的有效候选：库里有卡不等于有当前卡，不许拿首卡顶替。
      // 没有 chosen 就是「没有当前卡」——页签回落全库流、正文零请求、基线无写目标。
      const selected = chosen
      selectedRef.current = selected

      // 记住这份有效选择（只存路径）：卸载/重挂后仍能回到同一张卡。
      useEffect(() => {
        if (!chosen || chosen === lastCard) return
        setLastCard(chosen)
        writeLastCard(chosen)
      }, [chosen, lastCard])

      // 页签由「用户显式选择」或「有没有当前卡」派生，不是被锁死的状态。
      const activeTab = tabChoice || (selected ? 'card' : 'library')

      // 面板卸载时关掉自己打开的全屏层：不把界面留在悬空状态。
      useEffect(() => () => {
        try { overlay.current?.close?.() } catch (_) {}
        overlay.current = null
      }, [])

      // 只读格式（未来/不可解释）：正文一律不请求，面板只显示能解释的元信息。
      const readOnly = overview.data?.readOnly === true
      const format = overview.data?.format
      const migration = overview.data?.migration

      const previewingClear = management?.kind === 'clear' && management.card === selected
      // 清除预览只读摘要，暂停该卡的读前结算。
      // 正文按需：只有当前卡页签才查时间线，全库流页签一次正文请求都不发。
      useEffect(() => {
        const reqId = ++timelineReqRef.current
        if (visible === false || readOnly) { setTimeline(null); setOlder({ cursor: null, loading: false, error: '' }); return undefined }
        if (!selected || activeTab !== 'card') { setTimeline(null); setOlder({ cursor: null, loading: false, error: '' }); return undefined }
        if (previewingClear) return undefined
        let alive = true
        const targetCard = selected
        void call('card-diff:timeline', { card: targetCard }).then(
          value => {
            if (!alive || timelineReqRef.current !== reqId || selectedRef.current !== targetCard) return
            setTimeline(value)
            setOlder({ cursor: value?.cursor ?? null, loading: false, error: '' })
            // 默认对比「最新一版」与它前一版；同卡刷新保留手选（含 seq=0），换卡或失效版本回落默认。
            const list = playableSeqsOf(value)
            setPicked(current => reconcilePicked(current, targetCard, list))
          },
          error => {
            if (alive && timelineReqRef.current === reqId && selectedRef.current === targetCard) {
              setTimeline({ error: String(error?.message || error), entries: [], gaps: [] })
            }
          })
        return () => { alive = false }
      }, [activeTab, call, selected, overview.data, previewingClear, readOnly, visible])

      const recording = overview.data?.settings?.recording !== false
      const settingsPersisted = overview.data?.settings?.persisted !== false
      const settingsError = overview.data?.settings?.error || ''
      // 开关值从哪来：unknown 是「索引读不出来，当前按不记录处理」；mirror 是按自有镜像推断。
      // 两者都不是「用户设置过的值」，也都不采集——界面不许把它们说成已生效的记录状态。
      const settingsSource = overview.data?.settings?.source || ''
      const settingsGuessed = settingsSource === 'unknown' || settingsSource === 'mirror'

      // 开关：关闭立即生效（宿主退订、不再采集），历史一条不删；写盘失败照样报出来。
      const setRecording = next => {
        if (control.busy) return
        setControl({ busy: 'settings', error: '', note: '' })
        void call('card-diff:settings', { recording: next }).then(
          result => {
            setControl({
              busy: '', error: '',
              note: (result?.recording ? '记录已开启' : '记录已关闭，历史保留')
                + (result?.persisted === false ? '（设置没写进索引：本次生效，重启会回到上一次保存的状态）' : ''),
            })
            void read()
          },
          problem => { setControl({ busy: '', error: String(problem?.message || problem), note: '' }) })
      }

      // 手动设基线：占一个新版本号，旧历史一条不动；刷新后能直接看到 manual 标记。
      const setBaseline = () => {
        if (control.busy) return
        if (!selected) { setControl({ busy: '', error: '先选一张卡', note: '' }); return }
        setControl({ busy: 'baseline', error: '', note: '' })
        void call('card-diff:baseline', { card: selected }).then(
          result => {
            setControl({ busy: '', error: '', note: '已把当前版本设为对比基线（#' + (result?.baseline?.seq ?? '?') + '，旧历史未改动）' })
            void read()
            refreshAfterRestore()
          },
          problem => { setControl({ busy: '', error: String(problem?.message || problem), note: '' }) })
      }

      const deleteEmptyHistories = () => {
        if (control.busy) return
        if (typeof globalThis.confirm === 'function' && !globalThis.confirm('只删除自动创建且没有任何改动、待写或标注的空历史，是否继续？')) return
        setControl({ busy: 'empty-history', error: '', note: '' })
        void call('card-diff:bulk-delete-empty', { confirm: true }).then(
          result => {
            setControl({ busy: '', error: '', note: '已删除 ' + (result?.deleted?.length || 0) + ' 份空历史，跳过 ' + (result?.skipped?.length || 0) + ' 份有内容或状态不安全的历史' })
            void read()
          },
          problem => setControl({ busy: '', error: String(problem?.message || problem), note: '' }))
      }

      // 用户确认来源：把源卡历史复制成本卡自己的链，然后立刻重读，成功与否都如实说。
      const inheritFrom = item => {
        if (!item || inheritState.busy) return
        setInheritState({ busy: item.card, for: item.card, error: '', note: '' })
        void call('card-diff:inherit', { card: item.card, source: item.source }).then(
          result => {
            setInheritState({
              busy: '', for: '', error: '',
              note: '已把 ' + result.source + ' 的 ' + result.entries + ' 条历史复制给 ' + result.card + '（此后两条链各自独立）',
            })
            setManual(result.card)
            setTabChoice('card')
            void read()
          },
          problem => setInheritState({ busy: '', for: item.card, error: String(problem?.message || problem), note: '' }))
      }

      // 恢复成功要立刻看到新记录：重读当前卡的时间线，不留「刚恢复完却看不到」的窗口。
      const updateMetadata = useCallback((entry, kind, value) => {
        if (readOnly || !selected) return
        const name = kind === 'hide' ? 'card-diff:set-hidden' : 'card-diff:annotate'
        const annotation = String(value)
        if (kind !== 'hide' && annotation.length > 2000) {
          setControl({ busy: '', error: '标注不能超过 2000 个字符', note: '' })
          return
        }
        const args = kind === 'hide'
          ? { card: selected, seq: entry.seq, hidden: Boolean(value) }
          : { card: selected, seq: entry.seq, annotation }
        setControl({ busy: kind, error: '', note: '' })
        void call(name, args).then(result => {
          setControl({
            busy: '', error: '',
            note: kind === 'hide' ? (result?.hidden ? '已隐藏此条历史' : '已取消隐藏') : '标注已保存',
          })
          setTimeline(current => current ? {
            ...current,
            entries: current.entries.map(item => item.seq === entry.seq
              ? { ...item, ...(kind === 'hide' ? { hidden: result?.hidden } : { annotation: result?.annotation }) }
              : item),
          } : current)
        }, problem => setControl({ busy: '', error: String(problem?.message || problem), note: '' }))
      }, [call, readOnly, selected])

      const refreshAfterRestore = useCallback(() => {
        if (!selected) return
        const targetCard = selected
        const reqId = ++timelineReqRef.current
        void call('card-diff:timeline', { card: targetCard }).then(
          value => {
            if (timelineReqRef.current !== reqId || selectedRef.current !== targetCard) return
            setTimeline(current => (current?.error ? current : value))
            setPicked(current => reconcilePicked(current, targetCard, playableSeqsOf(value)))
          },
          () => {})
      }, [call, selected])

      // 更旧的一页：同一处理器、同一个 cursor 协议，没有隐藏的省略。
      const loadOlder = useCallback(() => {
        if (previewingClear || !selected || !older.cursor || older.loading) return
        const targetCard = selected
        setOlder(current => ({ ...current, loading: true, error: '' }))
        const requestId = timelineReqRef.current
        void call('card-diff:timeline', { card: targetCard, cursor: older.cursor }).then(
          value => {
            if (timelineReqRef.current !== requestId || selectedRef.current !== targetCard) return
            setTimeline(current => current?.error ? value : { ...current, entries: [...(value?.entries || []), ...(current?.entries || [])], total: value?.total ?? current?.total })
            setOlder({ cursor: value?.cursor ?? null, loading: false, error: '' })
          },
          error => {
            if (timelineReqRef.current !== requestId || selectedRef.current !== targetCard) return
            setOlder(current => ({ ...current, loading: false, error: String(error?.message || error) }))
          })
      }, [call, older.cursor, older.loading, previewingClear, selected])

      // 同一序号 + 同一路径 + 同一语义身份才算同一条被勾选，避免数组条目共用路径时互相顶替。
      const pickKeyOf = entry => String(entry.seq) + '\u0000' + entry.path + '\u0000'
        + (entry.item ? String(entry.item.op ?? '') + '|' + String(entry.item.indexFrom ?? '') + '|' + String(entry.item.indexTo ?? '') + '|' + JSON.stringify(entry.item.identity || null) : '')
      const pickedKeys = new Set(batchPicks.map(pickKeyOf))
      const isPicked = entry => pickedKeys.has(pickKeyOf(entry))
      const togglePick = entry => setBatchPicks(current => {
        if (Array.isArray(entry)) {
          const norm = entry.map(it => ({ seq: it.seq, path: it.path, item: it.item }))
          const targetKeys = new Set(norm.map(pickKeyOf))
          const curKeys = new Set(current.map(pickKeyOf))
          const allIn = norm.length > 0 && norm.every(it => curKeys.has(pickKeyOf(it)))
          if (allIn) return current.filter(it => !targetKeys.has(pickKeyOf(it)))
          const additions = norm.filter(it => !curKeys.has(pickKeyOf(it)))
          return [...current, ...additions]
        }
        const key = pickKeyOf(entry)
        const exists = current.some(item => pickKeyOf(item) === key)
        return exists ? current.filter(item => pickKeyOf(item) !== key) : [...current, { seq: entry.seq, path: entry.path, item: entry.item }]
      })
      // 换卡就清空勾选与对比版本选择：另一张卡的序号没有任何意义。
      const batchCard = React.useRef('')
      useEffect(() => {
        if (batchCard.current === selected) return
        batchCard.current = selected
        setBatchPicks(current => (current.length ? [] : current))
        setPicked(current => (current.card === selected && current.from === '' && current.to === '' ? current : { card: selected, from: '', to: '' }))
      }, [selected])

      const activePicked = picked.card === selected ? picked : { card: selected, from: '', to: '' }
      const pickSide = (side, seq) => setPicked(current => {
        const base = current.card === selected ? current : { card: selected, from: '', to: '' }
        return { ...base, card: selected, [side]: Number(seq) }
      })

      const entries = [...(timeline?.entries || [])].reverse().filter(entry => showHidden || !entry.hidden)
      // 可读起点：宿主按锚点算出的「最早能完整回放的版本」。
      // 宿主明确给了 null（有记录但一个可用锚都没有）就谁都不列——不假装可点；
      // 老宿主没有这个字段（undefined）时保持原行为，不对不存在的协议做断言。
      const hasBoundary = timeline !== null && timeline !== undefined && 'readableFrom' in timeline
      const readableFrom = Number.isFinite(timeline?.readableFrom) ? timeline.readableFrom : null
      const playable = seq => (hasBoundary ? readableFrom !== null && Number(seq) >= readableFrom : true)
      // 可选版本：留存历史里的每一条 + 基线（只在它还真的能回放时）。
      // 基线元信息可能早就被裁剪掉，列出来点了就报错——所以按可读起点过滤，不无条件加。
      const versions = []
      if (timeline?.baselineSeq !== null && timeline?.baselineSeq !== undefined && playable(timeline.baselineSeq)) {
        versions.push({ seq: timeline.baselineSeq, at: timeline.baseline?.at, origin: timeline.baseline?.origin, kind: 'baseline', changes: 0 })
      }
      for (const entry of entries) {
        if (!playable(entry.seq)) continue
        versions.push({ seq: entry.seq, at: entry.at, origin: entry.origin, kind: 'entry', changes: entry.changesTotal, large: entry.large, summary: entry.summary })
      }
      versions.sort((left, right) => right.seq - left.seq)
      // 找比目标版更早的最近留存版本。
      const previousOf = seq => {
        const ordered = versions.filter(version => version.seq < seq).map(version => version.seq)
        return ordered.length ? Math.max(...ordered) : null
      }
      const openOverlayWith = (target, focusEntry = false) => {
        const to = Number(target)
        const chosen = activePicked.from === '' ? null : Number(activePicked.from)
        const valid = chosen !== null && chosen !== to && versions.some(version => version.seq === chosen)
        const from = valid && !focusEntry ? chosen : previousOf(to)
        if (from === null || !Number.isFinite(from)) { setOverlayError('这一版之前没有可对比的留存版本'); return }
        if (!focusEntry) setPicked({ card: selected, from, to })
        showOverlay(from, to, focusEntry)
      }
      const showOverlay = (from, to, focusEntry = false) => {
        if (from === to) { setOverlayError('两侧是同一版，选另一版再对比'); return }
        if (typeof ui?.openOverlay !== 'function') { setOverlayError('当前界面没有可用的全屏层接口'); return }
        setOverlayError('')
        try {
          // 真宿主公开 API：openOverlay({ render, gameId, dismissible, onClose }) → 关闭用返回的 handle。
          const handle = ui.openOverlay({
            gameId,
            dismissible: true,
            render: ({ close }) => h(CompareOverlay, { ui, card: selected, from, to, close, focusEntry }),
            onClose: () => { overlay.current = null },
          })
          overlay.current = handle
        } catch (error) { setOverlayError('全屏层打开失败：' + String(error?.message || error)) }
      }
      const openOverlay = () => {
        if (activePicked.from === '' || activePicked.to === '') { setOverlayError('先选两个留存版本'); return }
        showOverlay(Number(activePicked.from), Number(activePicked.to))
      }

      const coexistenceRaw = overview.data?.coexistence
      const coexistenceMessage = typeof coexistenceRaw?.message === 'string' ? coexistenceRaw.message.trim() : ''
      const coexistenceKey = coexistenceMessage
        ? ((typeof coexistenceRaw?.key === 'string' && coexistenceRaw.key.trim()) || coexistenceMessage)
        : ''
      const coexistenceNotice = coexistenceMessage && dismissedCoexistence !== coexistenceKey
        ? h('div', {
          role: 'status',
          'data-coexistence-notice': 'true',
          style: {
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: '8px',
            margin: 0,
            padding: '8px 10px',
            borderRadius: RADIUS_SM,
            border: '1px solid ' + ACCENT_BORDER,
            background: TINT,
            color: ACCENT_INK,
            fontSize: '12px',
            lineHeight: 1.5,
            overflowWrap: 'anywhere',
          },
        },
        h('span', { style: { flex: '1 1 auto', minWidth: 0 } }, coexistenceMessage),
        h('button', {
          type: 'button',
          className: BTN_CLASS,
          'aria-label': '关闭共存提示',
          'data-coexistence-dismiss': 'true',
          style: { ...style.overlayBtn, minHeight: '24px', padding: '2px 8px', alignSelf: 'flex-start' },
          onClick: () => {
            setDismissedCoexistence(coexistenceKey)
            writeDismissedCoexistence(coexistenceKey)
          },
        }, '知道了'))
        : null

      // 存储状态单独一条：待写、丢弃、最近失败、恢复与否分开说，不混进改动条数。
      const health = overview.data?.health
      const pendingCount = Number(health?.pending?.count) || 0
      const discardedCount = Number(health?.discarded?.total) || 0
      const lastFailure = health?.lastFailure
      const recoveredAt = health?.recoveredAt
      const stamp = value => String(value || '').replace('T', ' ').slice(0, 19)
      const storeStatus = health
        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
          h('p', { style: pendingCount ? style.alert : style.meta, 'data-storage': 'pending' },
            pendingCount
              ? pendingCount + ' 条待写：这些改动还没落盘，下面的历史里看不到它们（队列上限 ' + (Number(health.pending?.limit) || 0) + ' 条）'
              : '待写已清空 · 没有未落盘的改动'),
          discardedCount
            ? h('p', { style: style.alert, 'data-storage': 'discarded' },
              '已丢弃 ' + discardedCount + ' 条：队列超限时丢了最早的增量，历史在这里有缺口'
              + (health.discarded?.cards?.length ? '（' + health.discarded.cards.map(item => (item.card || '?') + ' ' + item.count + ' 条').join('，') + '）' : '')
              + (Number(health.discarded?.unsaved) > 0 ? '；其中 ' + health.discarded.unsaved + ' 条的丢弃证据没写进索引，本次没保存（索引恢复后才会变成可靠证据）' : ''))
            : null,
          lastFailure
            ? h('p', { style: style.meta, 'data-storage': 'failure' },
              '最近一次失败：' + (lastFailure.stage || '未知阶段') + ' · ' + String(lastFailure.message || '') + (lastFailure.at ? ' · ' + stamp(lastFailure.at) : ''))
            : null,
          recoveredAt
            ? h('p', { style: style.meta, 'data-storage': 'recovered' }, '补写完成 · ' + stamp(recoveredAt) + '（更早的失败记录保留在上面）')
            : null,
          health.reanchor?.length
            ? h('p', { style: style.meta, 'data-storage': 'reanchor' },
              '有 ' + health.reanchor.length + ' 张卡丢失过增量：下次写入会先补一条完整状态重新锚定')
            : null)
        : null

      // 迁移与只读状态：换格式这件事必须说出来，否则用户只会看到「历史没了」。
      const formatStatus = readOnly
        ? h('p', { style: style.alert, 'data-format': 'readonly' },
          '索引格式版本 ' + (format?.schemaVersion ?? '未知') + '（本插件支持 ' + (format?.supported ?? '?') + '）：'
          + '不读正文、不写回、不覆盖原文件。这里只列能解释的元信息。')
        : migration
          ? h('p', { style: migration.status === 'failed' ? style.alert : style.meta, 'data-format': 'migration' },
            migration.status === 'failed'
              ? '旧索引（v' + migration.from + '）迁移没完成：' + migration.message
                + '。迁移前备份没写成，索引保持 v' + migration.from + ' 不覆盖，下次启动重试。'
              : '已把旧索引从 v' + migration.from + ' 迁到 v' + migration.to + '，迁移前备份留在 backups/')
          : null

      // 开关与基线：状态写清楚「现在到底记不记」，落盘失败单独说，不混成一句「已关闭」。
      const controls = readOnly ? null : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' }, 'data-controls': 'recording' },
        h('div', { style: { display: 'flex', gap: '8px', alignItems: 'baseline', flexWrap: 'wrap' } },
          h('span', { style: { ...style.meta, fontWeight: 700, opacity: 0.85 } },
            settingsSource === 'unknown'
              ? '记录状态未知（先不记录）'
              : settingsGuessed
                ? '记录开关是推断的（先不记录）'
                : recording ? '正在记录' : '记录已关闭'),
          h('button', {
            type: 'button', style: { ...style.expand, margin: 0 },
            disabled: Boolean(control.busy) || overview.loading,
            onClick: () => setRecording(!recording),
          }, control.busy === 'settings' ? '保存中…' : recording ? '关闭记录' : '开启记录'),
          h('button', {
            type: 'button', style: { ...style.expand, margin: 0 },
            disabled: Boolean(control.busy) || overview.loading || !selected,
            onClick: setBaseline,
          }, control.busy === 'baseline' ? '写入中…' : '把当前卡设为对比基线')),
        h('span', { style: style.meta },
          recording
            ? '关闭后停止采集，已有历史保留并可查；重新开启只记一条带间隔标记的观察，不补造关闭期的中间版本。'
            : '关闭期间不采新记录、不建基线；已有历史照旧可查。'),
        !settingsPersisted
          ? h('p', { style: style.alert, 'data-settings': 'unsaved' },
            (settingsSource === 'unknown'
              ? '读不到记录开关：' + (settingsError || '索引读取失败')
                + '。当前按「不记录」处理，也不写索引，以免覆盖磁盘上的设置。点一次上面的按钮即可明确设成你要的状态。'
              : settingsSource === 'mirror'
                ? '记录开关是按本插件自有镜像推断的（索引读不回来，宿主对损坏与缺失都回空，无法区分）：'
                  + (settingsError || '') + '。推断为' + (recording ? '开启' : '关闭') + '，这不是「已保存」，'
                  + '因此现在不采集、也不写索引。点一次上面的按钮即可明确设成你要的状态。'
                : '记录开关没保存成功' + (settingsError ? '：' + settingsError : '')
                  + '。当前这个进程里按上面的状态生效，重启后会回到上一次保存的状态。'))
          : null,
        control.note ? h('p', { style: { ...style.value, color: GREEN, fontSize: '11.5px' } }, control.note) : null,
        control.error ? h('p', { style: style.alert }, control.error) : null)

      const tabs = h('div', { style: style.segmented, 'data-tabs': 'history' },
        h('button', {
          type: 'button',
          className: BTN_CLASS,
          style: { ...style.segItem, ...(activeTab === 'card' ? style.segItemOn : {}) },
          'aria-pressed': activeTab === 'card',
          onClick: () => setTabChoice('card'),
        }, '当前卡'),
        h('button', {
          type: 'button',
          className: BTN_CLASS,
          style: { ...style.segItem, ...(activeTab === 'library' ? style.segItemOn : {}) },
          'aria-pressed': activeTab === 'library',
          onClick: () => setTabChoice('library'),
        }, '全库流'))

      // 全库流页签：每卡最近 5 条摘要，近 7 天优先、更早折叠，正文点开才查。
      const candidates = overview.data?.candidates || []
      const managementButton = (label, onClick, disabled = false, danger = false) => h('button', {
        type: 'button', style: { ...style.expand, margin: 0, ...(danger ? { color: RED } : {}) },
        disabled: disabled || managing.current || Boolean(control.busy), onClick,
      }, label)
      const beginManagement = (kind, card) => {
        if (managing.current) return
        setManagementNote('')
        setManagement({ kind, card: card.card, error: '' })
      }
      async function submitManagement(name, args, note) {
        if (managing.current || control.busy || readOnly) return
        managing.current = true
        setManagement({ ...management, busy: true, error: '' })
        try {
          const result = await call('card-diff:' + name, args)
          if (!result?.ok) throw new Error(result?.message || '操作未完成')
          setManagementNote(note)
          await read()
          setManagement(null)
        } catch (error) {
          setManagement({ ...management, busy: false, error: String(error?.message || error) })
        } finally { managing.current = false }
      }
      const cardIdentity = card => h('span', { style: style.path }, (card.name || card.card) + '（' + card.card + '）')
      const managementBox = (...children) => h('div', { role: 'group', 'aria-label': '确认历史操作', style: { ...style.alert, display: 'grid', gap: '4px' } },
        ...children,
        management.error ? h('p', { role: 'alert', style: style.empty }, management.error) : null,
        managementButton('取消', () => setManagement(null)))
      const manageRow = (card, detail) => {
        const targets = cards.filter(item => !item.orphan && item.card !== card.card)
        if (!detail) return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          managementButton('迁移历史', () => beginManagement('rebind', card), !targets.length),
          managementButton('删除孤立历史', () => beginManagement('delete', card), false, true))
        if (management?.card !== card.card) return null
        if (management.kind === 'rebind') {
          const target = targets.find(item => item.card === management.target)
          return managementBox(
            h('span', null, '来源：', cardIdentity(card)),
            h('label', null, '选择现存目标卡 ', h('select', {
              style: { ...style.expand, maxWidth: '100%' }, value: target?.card || '', disabled: management.busy,
              onChange: event => setManagement({ ...management, target: event.target.value, error: '' }),
            }, h('option', { value: '' }, '请选择'), targets.map(item => h('option', { key: item.card, value: item.card }, (item.name || item.card) + '（' + item.card + '）')))),
            target ? h('span', null, '目标：', cardIdentity(target)) : null,
            h('span', null, '只迁移历史，不合并历史，不修改角色卡。'),
            managementButton('确认迁移', () => { if (target) void submitManagement('rebind-orphan', { charId: card.card, targetCharId: target.card }, '已迁移孤立历史') }, !target))
        }
        if (management.kind !== 'delete') return null
        return managementBox(
          cardIdentity(card), h('span', null, '将永久删除这条孤立历史，不可撤销。'),
          managementButton('确认删除', () => void submitManagement('delete-orphan', { charId: card.card }, '已删除孤立历史'), false, true))
      }
      const libraryTab = h(Library, {
        cards, readOnly, expanded: showEarly, query: libraryQuery, limit: libraryLimit,
        candidates, onInherit: inheritFrom, inheritState, manageRow,
        onQueryChange: value => { setLibraryQuery(value); setLibraryLimit(100) },
        onShowMore: () => setLibraryLimit(current => current + 100),
        onToggle: () => setShowEarly(current => !current),
        onPick: card => { setManual(card); setTabChoice('card') },
      })

      const selectedCard = cards.find(card => card.card === selected)
      const cardChoices = cards.filter(card => !card.orphan)
      const chooseCard = card => { setManual(card); setTabChoice('card') }
      const cardPicker = cardChoices.length > 20
        ? h('select', {
          'aria-label': '选择当前卡', value: selected || '',
          onChange: event => chooseCard(event.target.value),
          style: { ...style.expand, minWidth: '180px', maxWidth: '100%' },
        },
        h('option', { value: '' }, '请选择卡片'),
        cardChoices.map(card => h('option', { key: card.card, value: card.card }, card.name || card.card)))
        : h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '4px' }, 'data-card-picker': 'true' },
          cardChoices.map(card => h('button', {
            key: card.card, type: 'button', 'data-library-card': card.card,
            style: { ...style.card, ...(card.card === selected ? style.cardOn : {}) },
            onClick: () => chooseCard(card.card),
          }, card.name || card.card)))
      const cardTab = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        h('div', { style: style.bar },
          h('span', { style: style.meta }, '当前卡'),
          h('span', { style: style.meta }, selectedCard
            ? ((selectedCard.name || selectedCard.card) + ' · ' + (selectedCard.readOnly
              ? '只读' + (selectedCard.lastSeq !== null && selectedCard.lastSeq !== undefined ? ' · 最近序号 #' + selectedCard.lastSeq : '')
                + (selectedCard.entries === null || selectedCard.entries === undefined ? '' : ' · 索引摘要 ' + selectedCard.entries + ' 条')
              : (selectedCard.baseline ? 'r' + selectedCard.baseline.revision : '无基线') + ' · ' + (selectedCard.entries ?? 0)
                + (selectedCard.pending ? ' · ' + selectedCard.pending + ' 待写' : '')
                + (selectedCard.discarded ? ' · 丢 ' + selectedCard.discarded : '')
                + (Number.isFinite(selectedCard.keep) && selectedCard.keep < 200 ? ' · 预算内留 ' + selectedCard.keep + ' 条' : '')))
            : '请选择卡片')),
        cardPicker)

      return h('div', { style: style.root, 'data-plugin': 'dsh-tavern-card-diff' },
        h('style', null, FOCUS_CSS),
        h('div', { style: style.bar },
          h('h2', { style: style.heading }, '改卡历史'),
          h('span', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            h('span', { style: style.badge }, overview.loading ? '读取中' : cards.length + ' 张卡'),
             !readOnly ? h('button', { type: 'button', className: BTN_CLASS, style: { ...style.expand, margin: 0 }, disabled: Boolean(control.busy), onClick: deleteEmptyHistories }, control.busy === 'empty-history' ? '清理中…' : '清理空历史') : null,
            h('button', { type: 'button', className: BTN_CLASS, style: { ...style.expand, margin: 0, borderColor: ACCENT_BORDER, background: TINT, fontWeight: 600 },
              disabled: cards.filter(item => !item.orphan).length < 2 || typeof ui?.openOverlay !== 'function',
              onClick: () => {
                try {
                  const live = cards.filter(item => !item.orphan)
                  overlay.current?.close?.()
                  overlay.current = ui.openOverlay({ gameId, dismissible: true,
                    render: ({ close }) => h(WorkingCompare, { cards: live, selected: live.some(item => item.card === selected) ? selected : '', call, close }),
                    onClose: () => { overlay.current = null },
                  })
                } catch (problem) { setOverlayError(String(problem?.message || problem)) }
              },
            }, '两卡对比'))),
        tabs,
        overview.error ? h('p', { style: style.alert }, overview.error) : null,
        coexistenceNotice,
        controls,
        managementNote ? h('p', { role: 'status', style: style.meta }, managementNote) : null,
        overview.data?.lastError ? h('p', { style: style.alert }, overview.data.lastError) : null,
        formatStatus,
        readOnly ? null : storeStatus,
        activeTab === 'library' ? libraryTab : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' }, 'data-view': 'card' },
        cards.length === 0 && !overview.loading ? h('p', { style: style.empty }, '卡库还没有记录。改动一张卡后这里会出现历史。') : null,
        cardTab,
        !readOnly && timeline && cards.find(card => card.card === selected && !card.orphan)
          ? (() => {
            const card = cards.find(card => card.card === selected && !card.orphan)
            return management?.kind === 'clear' && management.card === selected
              ? managementBox(cardIdentity(card),
                h('span', null, (card.entries || 0) + ' 条历史记录 · ' + (card.pending || 0) + ' 条待落盘'),
                h('span', null, '执行前新增的改动也会一并清除。此操作不可撤销，不修改角色卡。'),
                managementButton('确认清除', () => void submitManagement('clear-history', { charId: card.card, confirm: true }, '已清除本卡历史'), false, true))
              : managementButton('清除本卡历史', () => beginManagement('clear', card), false, true)
          })() : null,
        timeline?.error ? h('p', { style: style.alert }, timeline.error) : null,
        timeline?.gaps?.length
          ? h('p', { style: style.alert }, timeline.gaps.length + ' 处采集间隔，期间改动可能没有完整记下'
            + (timeline.gaps.some(gap => gap.reason === 'discard') ? '（含队列超限的丢弃）' : ''))
          : null,
        // 这张卡自己的未落盘/已丢弃：与全局那条分开报，免得「全库没待写」被当成「这张卡也没漏」。
        timeline && (Number(timeline.pending) > 0 || Number(timeline.discarded) > 0)
          ? h('p', { style: style.alert, 'data-card-storage': 'gap' },
            (Number(timeline.pending) > 0 ? '这张卡还有 ' + timeline.pending + ' 条未落盘；' : '')
            + (Number(timeline.discarded) > 0 ? '这张卡已丢弃 ' + timeline.discarded + ' 条增量。' : ''))
          : null,
        timeline?.badLines ? h('p', { style: style.alert }, timeline.badLines + ' 行历史记录无法解析，已跳过') : null,
        // 规格第 39 条：首次基线要顺带说清「更早的改动没被记录」，别让用户以为历史是从改卡那天开始的。
        timeline?.baseline?.origin === 'first-capture'
          ? h('p', { style: style.empty, 'data-baseline-note': 'first-capture' }, '历史从首次成功采集基线时开始：比 #' + timeline.baseline.seq + ' 更早的改动没有被记录。')
          : null,
        // 有记录但一个可用锚都没有：并排对比做不到，如实说明，不说「没有改动记录」。
        timeline && hasBoundary && readableFrom === null
          ? h('p', { style: style.empty }, '这条历史缺少可回放的检查点，暂时无法并排对比；下方仍可逐条查看已记录的改动。')
          : null,
        timeline?.entries?.length
          ? h('button', {
            type: 'button', style: style.expand, 'aria-label': '显示已隐藏的历史', 'aria-pressed': showHidden,
            onClick: () => setShowHidden(current => !current),
          }, (showHidden ? '隐藏已隐藏' : '显示已隐藏') + (timeline.entries.filter(entry => entry.hidden).length ? '（' + timeline.entries.filter(entry => entry.hidden).length + ' 条）' : ''))
          : null,
        // 版本时间线：每个留存版本一行，可直接指定它为并排的旧侧或新侧。
        versions.length
          ? h('details', { open: true, 'data-version-timeline': true },
            h('summary', { style: { cursor: 'pointer', padding: '4px 0' } },
              h('span', { style: style.heading }, '版本时间线'),
              h('span', { style: style.meta }, ' · ' + versions.length + ' 个可回放版本'
                + (readableFrom === null ? '' : ' · 可读起点 #' + readableFrom))),
            // 留存边界要写明：更早的版本已经不在留存范围，不是「不存在」，也不能点。
            timeline?.baselineSeq !== null && timeline?.baselineSeq !== undefined && !playable(timeline.baselineSeq)
              ? h('p', { style: style.empty }, '基线 #' + timeline.baselineSeq + ' 已被留存裁剪，不可回放；最早可读 #' + readableFrom + '。')
              : null,
            versions.map(version => h('div', {
              key: 'v' + version.seq,
              'data-version': version.seq,
              style: { display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr) auto', alignItems: 'baseline', gap: '2px 8px', padding: '3px 6px', borderRadius: '5px', background: (activePicked.from !== '' && version.seq === Number(activePicked.from)) || (activePicked.to !== '' && version.seq === Number(activePicked.to)) ? TINT : 'none' },
            },
            h('span', { style: { ...style.path, opacity: 0.75 } }, '#' + version.seq),
            h('button', {
              type: 'button',
              style: { border: 'none', background: 'none', color: 'inherit', font: 'inherit', textAlign: 'left', padding: 0, cursor: 'pointer', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
              'data-large': version.large ? 'true' : 'false',
              onClick: () => openOverlayWith(version.seq),
            }, (version.summary || originText(version.origin) + (version.kind === 'baseline' ? ' · 基线' : ' · ' + (version.changes ?? 0) + ' 项'))
              + (version.large ? ' · 大规模变更' : '') + ' · ' + String(version.at || '').replace('T', ' ').slice(0, 19)),
            h('span', { style: { display: 'flex', gap: '4px' } },
              h('button', { type: 'button', style: { ...style.expand, margin: 0 }, onClick: () => pickSide('from', version.seq) },
                activePicked.from !== '' && Number(activePicked.from) === version.seq ? '旧 ✓' : '设为旧'),
              h('button', { type: 'button', style: { ...style.expand, margin: 0 }, onClick: () => pickSide('to', version.seq) },
                activePicked.to !== '' && Number(activePicked.to) === version.seq ? '新 ✓' : '设为新')))))
          : null,
        versions.length
          ? h('div', { style: { display: 'flex', gap: '8px', alignItems: 'baseline', flexWrap: 'wrap' } },
            h('button', { type: 'button', style: style.expand, disabled: versions.length < 2, onClick: openOverlay }, '放大查看（全屏并排）'),
            h('span', { style: style.meta }, '对比 #' + (activePicked.from === '' ? '—' : activePicked.from) + ' → #' + (activePicked.to === '' ? '—' : activePicked.to) + ' · 只比较同一张卡'))
          : null,
        overlayError ? h('p', { style: style.alert }, overlayError) : null,
        // 勾选多于一条才出现整组入口：单条仍是下面那条自己的恢复按钮，界面不重复。
        batchPicks.length
          ? h(BatchRestore, {
            card: selected, picks: batchPicks, call,
            onClear: () => setBatchPicks([]),
            onDone: () => refreshAfterRestore(),
          })
          : null,
        entries.length
          ? h('div', { 'data-timeline-list': 'true', style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
            entries.map(entry => h('div', {
              key: entry.seq,
              'data-timeline-record': String(entry.seq),
              style: {
                display: 'flex', flexDirection: 'column', gap: '6px',
                padding: '10px', borderRadius: RADIUS_MD,
                border: '1px solid ' + ACCENT_BORDER, background: SURFACE, minWidth: 0,
                opacity: entry.hidden ? 0.58 : 1,
              },
              'data-hidden': entry.hidden ? 'true' : 'false',
            },
              h('div', { style: { display: 'flex', gap: '6px', alignItems: 'baseline', justifyContent: 'flex-end' } },
                // 不可回放的记录不给按钮：给了就只剩一个点了会报错的入口。
                playable(entry.seq)
                  ? h('button', { type: 'button', style: { ...style.expand, margin: 0 }, onClick: () => pickSide('to', entry.seq) },
                    activePicked.to !== '' && Number(activePicked.to) === entry.seq ? '新 ✓' : '设为新')
                  : h('span', { style: style.meta }, '超出留存范围'),
                h('button', {
                  type: 'button', style: { ...style.expand, margin: 0 },
                  disabled: !playable(entry.seq) || previousOf(entry.seq) === null,
                  onClick: () => openOverlayWith(entry.seq, true),
                }, '放大查看'),
              ),
              h(Entry, {
                entry, card: selected, call, onRestored: refreshAfterRestore, onMetadata: updateMetadata,
                picked: isPicked, onPick: togglePick,
              }))))
          : h('p', { style: style.empty }, readOnly
            ? '只读格式下不展示正文与改动记录，只看上面的元信息。'
            : timeline
              ? (Number(timeline.pending) > 0
                ? '历史里还没有记录：这张卡的 ' + timeline.pending + ' 条改动还没落盘，补写后才会出现在这里。'
                : '还没有改动记录。')
              : '选一张卡查看历史。'),
        older.error ? h('p', { style: style.alert }, older.error) : null,
        timeline?.total
          ? h('div', { style: style.bar },
            h('span', { style: style.meta }, '已读 ' + entries.length + ' / ' + timeline.total + ' 条'),
            older.cursor ? h('button', { type: 'button', style: style.expand, disabled: previewingClear || older.loading, onClick: loadOlder }, older.loading ? '读取中…' : '读取更早记录') : null)
          : null))
    }

    function apply(ctx) {
      try {
        ctx.inject?.(['tavernUi'], owner => {
          const ui = owner.tavernUi
          if (!ui || typeof ui.registerPanel !== 'function') {
            try { console.warn('[dsh-tavern-card-diff] 当前界面没有可用的侧栏接口，面板未注册') } catch (_) {}
            return
          }
          // 侧栏面板是本插件唯一入口（用户确认不加消息旁/输入框按钮，也不用 reply presenter）。
          try {
            const dispose = ui.registerPanel({
              id: 'history',
              title: '改卡历史',
              render: props => h(Panel, { ui, visible: props?.visible !== false, gameId: props?.gameId }),
            })
            owner.effect?.(() => () => { try { dispose?.() } catch (_) {} }, 'dsh-tavern-card-diff: panel')
          } catch (error) {
            try { console.warn('[dsh-tavern-card-diff] 面板注册失败:', error?.message) } catch (_) {}
          }
        })
      } catch (error) {
        try { console.warn('[dsh-tavern-card-diff] 浏览器半边启动失败:', error?.message) } catch (_) {}
      }
    }

    exports.name = 'dsh-tavern-card-diff'
    exports.inject = ['slots']
    exports.apply = apply
    exports.__test = { Panel, Change, Entry, TextDiff, Row, Restore, CompareOverlay, CompareRow, describe, textOf, originText, splitRows }
    return module.exports
  },
})
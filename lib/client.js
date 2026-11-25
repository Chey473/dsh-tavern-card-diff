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

    // 面板可见时的增量摘要轮询间隔；隐藏就停。
    const POLL_MS = 2000
    // 行级文本上限：更长的值先截断，正文阅读留给后续票。
    const CLIP = 400

    const MONO = 'ui-monospace, SFMono-Regular, "Cascadia Mono", Menlo, monospace'
    const RED = 'color-mix(in srgb, #d4573a 88%, currentColor)'
    const GREEN = 'color-mix(in srgb, #2f8f5b 88%, currentColor)'
    const LINE = 'var(--dsw-alias-border-l2)'
    const SHELL = { boxSizing: 'border-box', minWidth: 0, background: 'var(--dsw-specific-sidebar-fill)', color: 'var(--dsw-alias-label-primary)', fontFamily: 'var(--dsh-tavern-font-sans, inherit)' }
    const TINT = 'var(--dsh-tavern-accent-soft)'

    const style = {
      root: { ...SHELL, display: 'flex', flexDirection: 'column', gap: '10px', padding: '12px 10px 24px', height: '100%', minHeight: 0, overflowY: 'auto', overflowX: 'hidden', fontSize: '13px', lineHeight: 1.55 },
      bar: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '8px', paddingBottom: '6px', borderBottom: '1px solid ' + LINE },
      heading: { margin: 0, fontSize: '15px', fontWeight: 650, overflowWrap: 'anywhere' },
      meta: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', fontVariantNumeric: 'tabular-nums' },
      alert: { margin: 0, padding: '6px 8px', borderRadius: '5px', border: '1px solid ' + RED, background: 'color-mix(in srgb, #d4573a 10%, transparent)', fontSize: '12px', lineHeight: 1.45 },
      card: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gap: '2px 8px', padding: '6px 8px', borderRadius: '5px', border: '1px solid ' + LINE, background: 'none', color: 'inherit', textAlign: 'left', font: 'inherit', cursor: 'pointer' },
      cardOn: { borderColor: 'var(--dsh-tavern-accent-border)', background: TINT },
      cardName: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '12.5px' },
      entry: { display: 'flex', flexDirection: 'column', gap: '3px' },
      entryHead: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '6px', fontSize: '11px', opacity: 0.66, fontVariantNumeric: 'tabular-nums' },
      change: { display: 'flex', flexDirection: 'column', gap: '1px', padding: '3px 0 3px 8px', borderLeft: '2px solid ' + LINE, fontSize: '12px' },
      path: { fontFamily: MONO, fontSize: '11.5px', wordBreak: 'break-all', opacity: 0.8 },
      value: { margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: '16px', lineHeight: 1.65 },
      expand: { alignSelf: 'flex-start', margin: '2px 0 0', padding: '3px 8px', borderRadius: '6px', border: '1px solid ' + LINE, background: 'var(--dsw-specific-input-major)', color: 'inherit', font: 'inherit', fontSize: '11px', cursor: 'pointer' },
      empty: { margin: 0, fontSize: '12px', opacity: 0.55 },
      groupHead: { display: 'flex', alignItems: 'center', gap: '4px', width: '100%', margin: '2px 0 0', padding: '2px 4px', borderRadius: '4px', border: '1px solid transparent', background: 'none', color: 'inherit', font: 'inherit', fontSize: '11.5px', cursor: 'pointer', textAlign: 'left' },
      groupHeadOn: { borderColor: LINE, background: TINT },
    }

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
    function Copy({ label, args, call, quiet }) {
      const [busy, setBusy] = useState(false)
      const [done, setDone] = useState('')
      const [error, setError] = useState('')
      const run = () => {
        if (busy) return
        setBusy(true)
        setError('')
        setDone('')
        void copyText(call, args).then(
          text => { setBusy(false); setDone('已复制 ' + text.length + ' 字符 Markdown') },
          problem => { setBusy(false); setError(String(problem?.message || problem)) })
      }
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
        h('div', { style: { display: 'flex', gap: '6px', alignItems: 'baseline', flexWrap: 'wrap' } },
          h('button', { type: 'button', style: { ...style.expand, margin: 0 }, disabled: busy, onClick: run },
            busy ? '复制中…' : (label || '复制为 Markdown')),
          quiet ? null : h('span', { style: style.meta }, '只写剪贴板：不自动发送、不下载')),
        done ? h('p', { style: { ...style.value, color: GREEN, fontSize: '11.5px' } }, done) : null,
        error ? h('p', { style: { ...style.value, color: RED, fontSize: '11.5px' } }, '复制失败：' + error) : null)
    }

    /** 分块读回一整侧的值；调用方保证 size 有限。 */
    async function readFullValue(call, card, seq, pointer, side) {
      let offset = 0
      let text = ''
      for (let guard = 0; guard < 4096; guard += 1) {
        const chunk = await call('card-diff:value', { card, seq, path: pointer, side, offset })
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
          ? h('span', { 'aria-label': row.kind === 'del' ? '删除' : '新增', style: { fontWeight: 700 } }, row.kind === 'del' ? '− ' : '+ ') : null,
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

    /** 单字段可读差异：先读窗口，可展开读全文。旧新两侧并列，行块堆叠。 */
    function DiffMode({ view }) {
      const [split, setSplit] = useState(false)
      const rows = view.rows || []
      const render = list => list.map((row, index) => h(Row, { key: index, row, precise: true }))
      const cols = split ? splitRows(rows) : null
      return h('div', { style: { border: '1px solid ' + LINE, borderRadius: '8px', padding: '8px 10px', background: 'var(--dsw-specific-input-major)', minWidth: 0 } },
        h('div', { role: 'group', 'aria-label': '对比模式', style: { display: 'flex', gap: '6px', marginBottom: '8px' } },
          [false, true].map(mode => h('button', { key: String(mode), type: 'button',
            style: { ...style.expand, ...(mode === split ? style.cardOn : {}) }, 'aria-pressed': mode === split,
            onClick: () => setSplit(mode) }, mode ? '并排' : '行内'))),
        split ? h('div', { 'data-diff-mode': 'split', style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '12px' } },
          ...[['旧值', cols.left], ['新值', cols.right]].map(([label, list]) => h('div', { key: label, style: { minWidth: 0 } },
            h('strong', { style: style.meta }, label), render(list))))
          : h('div', { 'data-diff-mode': 'inline' }, render(rows)))
    }

    function TextDiff({ change, card, call, world = false }) {
      const [view, setView] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const load = expand => {
        if (busy) return
        setBusy(true)
        void call('card-diff:text', { card, seq: change.seq, path: change.path, expand }).then(
          value => { setView(value); setBusy(false) },
          problem => { setError(String(problem?.message || problem)); setBusy(false) })
      }
      useEffect(() => { if (world) load(false) }, [world, card, change.seq, change.path])
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
        view ? (world ? h(DiffMode, { view }) : view.rows.map((row, index) => h(Row, { key: index, row }))) : null,
        error ? h('p', { style: { ...style.value, color: RED } }, '读取失败：' + error) : null,
        h('div', { style: { display: 'flex', gap: '6px', marginTop: '2px' } },
          h('button', { type: 'button', style: style.expand, disabled: busy, onClick: () => load(false) },
            busy ? '读取中…' : view ? '重新读取可读差异' : '查看行级差异'),
          view?.windowed ? h('button', { type: 'button', style: style.expand, disabled: busy, onClick: () => load(true) }, '展开全文') : null))
    }

    function Change({ change, card, call, onRestored, selected, onToggle, isPicked, onToggleItem }) {
      const removed = change.kind === 'removed'
      const added = change.kind === 'added'
      const [expanded, setExpanded] = useState(null)
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [detail, setDetail] = useState(false)
      const textual = change.kind === 'changed'
      // 结构条目的 items 只内联首屏；其余按需分页取，总数与折叠量始终如实显示。
      const [extraItems, setExtraItems] = useState(null)
      const [itemsBusy, setItemsBusy] = useState(false)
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

      const structural = change.structural === true

      const visibleItems = [...(change.items || []), ...(extraItems || [])]
      // 勾选只在成组的父级给回调时才出现：单条视图保持原样，界面不因票 05 变成一堆空框。
      const check = typeof onToggle === 'function'
        ? h('label', { style: { display: 'flex', gap: '4px', alignItems: 'baseline', cursor: 'pointer' } },
          h('input', {
            type: 'checkbox', checked: Boolean(selected),
            onChange: () => onToggle({ seq: change.seq, path: change.path }),
          }),
          h('span', { style: style.meta }, '选中'))
        : null
      return h('div', { style: style.change },
        check,
        h('span', { style: { ...style.path, color: removed ? RED : added ? GREEN : undefined } },
          (removed ? '− ' : added ? '+ ' : '± ') + change.path,
          structural ? h('span', { style: { ...style.meta, marginLeft: '6px' } }, '条目结构 · ' + itemsTotal + ' 处'
            + (itemsOmitted > 0 ? ' · 已显示 ' + itemsShown + ' 条，' + itemsOmitted + ' 条未内联' : '')) : null),
        // 结构条目里的单个增删条目可以单独恢复（1 个指针）；重排与多条目成组留给批量那票。
        structural ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '1px' } },
          visibleItems.map((item, index) => h('div', { key: index, style: { display: 'flex', flexDirection: 'column', gap: '1px' } },
            h('span', {
              style: { ...style.path, color: item.op === 'removed' ? RED : item.op === 'added' ? GREEN : undefined, opacity: item.op === 'moved' ? 0.68 : 0.9 },
            }, itemSymbol(item.op) + ' ' + identityText(item) + ' ' + clip(item.preview || '')),
            item.op === 'added' || item.op === 'removed'
              ? h(Restore, { change: { ...change, seq: change.seq }, item, card, call, onDone: onRestored })
              : null,
            item.op === 'added' || item.op === 'removed'
              ? h('label', { style: { display: 'flex', gap: '4px', alignItems: 'baseline', cursor: 'pointer' } },
                h('input', {
                  type: 'checkbox',
                  checked: Boolean(typeof isPicked === 'function' && isPicked({ seq: change.seq, path: change.path, item })),
                  onChange: () => onToggleItem?.({ seq: change.seq, path: change.path, item }),
                }),
                h('span', { style: style.meta }, '加入整组恢复'))
              : null))) : null,
        structural && itemsOmitted > 0
          ? h('button', { type: 'button', style: style.expand, disabled: itemsBusy, onClick: loadItems },
            itemsBusy ? '读取中…' : '读取更多条目（还有 ' + itemsOmitted + ' 条）')
          : null,
        // 结构条目本身不提供「整段覆盖」入口：只有上面选中的单个条目能恢复。
        structural ? null : h(Restore, { change: { ...change, seq: change.seq }, card, call, onDone: onRestored }),
        // 结构行同样给路径（上面那行）与上下堆叠的旧值/新值：只给条目清单看不出「这一整段原来是什么」。
        change.group === 'worldbook' && !structural ? h(TextDiff, { change, card, call, world: true }) : line('from', 'from'),
        change.group === 'worldbook' && !structural ? null : line('to', 'to'),
        structural || !textual || change.group === 'worldbook' ? null : h('div', { style: { marginTop: '2px' } },
          h('button', { type: 'button', style: style.expand, onClick: () => setDetail(current => !current) }, detail ? '收起行级差异' : '查看行级差异'),
          detail ? h(TextDiff, { change, card, call }) : null),
        error ? h('p', { style: { ...style.value, color: RED } }, '读取失败：' + error) : null)
    }

    /**
     * 单条目恢复：先给预览（目标版本 / 当前值 / 目标值 / 覆盖范围），确认之后才发一次条件写。
     * 冲突不静默吞：宿主回来的新差异直接替换预览，并要求再确认一次。
     */
    function Restore({ change, item, card, call, onDone }) {
      const [preview, setPreview] = useState(null)
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [conflict, setConflict] = useState('')
      const [done, setDone] = useState('')
      const [full, setFull] = useState({})
      const seq = change.seq
      // 已审阅状态以宿主在预览里给出的为准（折叠的大值带内容指纹），客户端不自己重算，
      // 否则「客户端以为的已审阅值」和「宿主核对的已审阅值」会分叉。宿主没给时才就地回退。
      const expectOf = view => view.expect || {
        path: view.located?.path ?? view.path,
        present: Boolean(view.current?.present),
        ...(view.current?.present ? { value: view.current.value } : {}),
      }
      const load = () => {
        if (busy) return
        setBusy('preview')
        setError('')
        setConflict('')
        setDone('')
        void call('card-diff:preview', { card, seq, path: change.path, item }).then(
          value => { setPreview(value); setBusy('') },
          problem => { setError(String(problem?.message || problem)); setBusy('') })
      }
      const confirm = () => {
        if (busy || !preview) return
        const view = preview
        setBusy('write')
        setError('')
        setConflict('')
        void call('card-diff:restore', {
          card, seq, path: change.path, item,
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
            // 有冲突后的新预览就换上去，让用户看着新差异再决定；其余失败只说明原因。
            if (result?.preview) {
              setPreview(result.preview)
              setConflict(result.message || '卡在上次预览之后被改过：请确认新差异')
              return
            }
            setError(result?.message || '恢复没有成功')
          },
          problem => { setBusy(''); setError(String(problem?.message || problem)) })
      }
      const writable = preview?.writable || null
      const via = preview?.via || []
      const readSide = side => {
        if (busy) return
        setBusy('read-' + side)
        setError('')
        const walk = async offset => {
          const chunk = await call('card-diff:restore-value', { card, seq, path: change.path, item, side, offset })
          if (!chunk?.present) return ''
          const text = chunk.text || ''
          return chunk.next === null || chunk.next === undefined ? text : text + await walk(chunk.next)
        }
        void walk(0).then(
          text => { setFull(current => ({ ...current, [side]: text })); setBusy('') },
          problem => { setError(String(problem?.message || problem)); setBusy('') })
      }
      const sideText = (side, folded) => (full[side] !== undefined ? clip(full[side]) : describe(preview[side]))
      const foldedBoth = folded(preview?.current) || folded(preview?.target)
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px', marginTop: '3px', padding: '5px 7px', borderRadius: '5px', border: '1px solid ' + LINE, background: TINT } },
        h('div', { style: { display: 'flex', gap: '6px', alignItems: 'baseline', flexWrap: 'wrap' } },
          h('span', { style: { ...style.meta, fontWeight: 700, opacity: 0.85 } }, '恢复预览'),
          preview
            ? h('span', { style: style.meta }, '#' + preview.seq + ' · ' + (preview.action === 'delete' ? '删除该字段' : preview.action === 'none' ? '已相同' : '写回旧值')
              + ' · 覆盖范围 ' + (preview.covered?.changes ?? 0) + ' 处')
            : h('span', { style: style.meta }, '先看目标值再决定'),
          h('span', { style: { marginLeft: 'auto', display: 'flex', gap: '6px' } },
            preview
              ? h('button', { type: 'button', style: { ...style.expand, margin: 0 }, disabled: Boolean(busy), onClick: () => { setPreview(null); setConflict(''); setError('') } }, '收起预览')
              : h('button', { type: 'button', style: { ...style.expand, margin: 0 }, disabled: Boolean(busy), onClick: load },
                busy === 'preview' ? '读取中…' : '恢复这条旧值'))),
        preview
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
            h('div', { style: { display: 'flex', gap: '10px', alignItems: 'baseline', fontSize: '11.5px' } },
              h('span', { style: style.meta }, '当前值'),
              h('span', { style: { ...style.value, color: RED, textDecoration: 'line-through', opacity: 0.78 } }, sideText('current', folded(preview.current)))),
            h('div', { style: { display: 'flex', gap: '10px', alignItems: 'baseline', fontSize: '11.5px' } },
              h('span', { style: style.meta }, '目标值'),
              h('span', { style: { ...style.value, color: GREEN } }, sideText('target', folded(preview.target)))),
            foldedBoth
              ? h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
                folded(preview.current) ? h('button', { type: 'button', style: { ...style.expand, margin: 0 }, disabled: Boolean(busy), onClick: () => readSide('current') },
                  busy === 'read-current' ? '读取中…' : full.current !== undefined ? '重新读取当前值' : '读取完整当前值') : null,
                folded(preview.target) ? h('button', { type: 'button', style: { ...style.expand, margin: 0 }, disabled: Boolean(busy), onClick: () => readSide('target') },
                  busy === 'read-target' ? '读取中…' : full.target !== undefined ? '重新读取目标值' : '读取完整目标值') : null)
              : null,
            // 数组被重排时写回落在哪个下标：这一步必须写在用户眼前，不能只写在内部。
            via.length
              ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '1px' } },
                h('span', { style: style.meta }, '按身份重定位（旧索引不直接用）'),
                via.map((item, index) => h('span', { key: index, style: { ...style.path, opacity: 0.8 } },
                  item.path + ' · ' + (item.key === 'value' ? '内容' : item.key) + ' ' + identityLabel(item.value) + ' · 旧位置 ' + item.from + ' → 当前 ' + item.to)))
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
            h('div', { style: { display: 'flex', gap: '6px', alignItems: 'baseline', marginTop: '2px' } },
              writable?.ok
                ? h('button', { type: 'button', style: { ...style.expand, margin: 0, borderColor: 'color-mix(in srgb, currentColor 34%, transparent)' }, disabled: Boolean(busy), onClick: confirm },
                  busy === 'write' ? '写入中…' : conflict ? '确认恢复（已更新的差异）' : '确认恢复')
                : h('span', { style: style.meta }, '这条改动当前不可写回，不提供确认入口'),
              h('span', { style: style.meta }, '条件写：一次一条，成功后追加新记录')))
          : null,
        conflict ? h('p', { style: { ...style.value, color: RED, fontSize: '11.5px' } }, '冲突：' + conflict) : null,
        done ? h('p', { style: { ...style.value, color: GREEN, fontSize: '11.5px' } }, done) : null,
        error ? h('p', { style: { ...style.value, color: RED, fontSize: '11.5px' } }, '恢复失败：' + error) : null)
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

    /** 一条记录：按分组折叠，核心组默认展开，其余折叠；标题可点开。 */
    function Entry({ entry, card, call, onRestored, picked, onPick, batch }) {
      const groups = entry.groups || []
      const [open, setOpen] = useState(null)
      // 未内联的改动：分页读回来，追加到对应分组下，不丢也不假装没有。
      const [extra, setExtra] = useState(null)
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
      const allChanges = [...entry.changes, ...(extra || [])]
      const byGroup = new Map()
      // 追加回来的改动可能属于尚未出现过的分组，按 GROUP_ORDER 补进渲染列表。
      for (const change of allChanges) {
        const id = change.group || 'other'
        if (!byGroup.has(id)) byGroup.set(id, [])
        byGroup.get(id).push(change)
      }
      const groupList = [...groups]
      for (const id of byGroup.keys()) if (!groupList.some(group => group.id === id)) groupList.push({ id, label: id, open: false })
      return h('section', { key: entry.seq, style: style.entry },
        entry.summary ? h('strong', { style: { fontSize: '14px', overflowWrap: 'anywhere' } }, entry.summary) : null,
        h('div', { style: style.entryHead },
          h('span', null, '#' + entry.seq + ' · ' + String(entry.at || '').replace('T', ' ').slice(0, 19)),
          h('span', { style: { display: 'flex', gap: '6px', alignItems: 'baseline', flexWrap: 'wrap', justifyContent: 'flex-end' } },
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
        groupList.map(group => {
          const list = byGroup.get(group.id) || []
          const opened = isOpen(group.id)
          return h('div', { key: group.id, style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
            h('button', {
              type: 'button',
              style: { ...style.groupHead, ...(opened ? style.groupHeadOn : {}) },
              'aria-expanded': opened,
              onClick: () => toggle(group.id),
            },
            h('span', { style: { opacity: 0.7, width: '10px' } }, opened ? '▾' : '▸'),
            h('span', null, group.label || group.id),
            h('span', { style: { ...style.meta, marginLeft: 'auto' } }, hidden > 0 ? (list.length ? list.length + '+' : '0') : list.length)),
            opened ? list.map(change => h(Change, {
              key: entry.seq + change.path,
              change: { ...change, seq: entry.seq }, card, call, onRestored,
              selected: typeof picked === 'function' && picked({ seq: entry.seq, path: change.path }),
              onToggle: typeof onPick === 'function' ? onPick : undefined,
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
    function CompareRow({ card, versions, change, call, selected, onToggle, focused }) {
      const [view, setView] = useState(null)
      const [busy, setBusy] = useState(false)
      const [expand, setExpand] = useState(false)
      const [error, setError] = useState('')
      const [showItems, setShowItems] = useState(focused)
      const items = showItems ? (change.items || []) : null
      const load = (wantExpand, offset = 0) => {
        if (busy) return
        setBusy(true)
        setError('')
        void call('card-diff:compare-text', { card, from: versions.from, to: versions.to, path: change.path, expand: wantExpand, offset }).then(
          value => { setView(value); setExpand(wantExpand); setBusy(false) },
          problem => { setError(String(problem?.message || problem)); setBusy(false) })
      }
      const world = change.group === 'worldbook'
      useEffect(() => { if (world || focused) load(false) }, [world, focused, change.path, card, versions.from, versions.to])
      const structural = change.structural === true
      const left = view ? splitRows(view.rows).left : []
      const right = view ? splitRows(view.rows).right : []
      const itemsTotal = Number.isFinite(change.itemsTotal) ? change.itemsTotal : (change.items || []).length
      // 勾选只在全屏层真的给了回调时出现：单一浏览视图不长出空框。
      const check = typeof onToggle === 'function'
        ? h('label', { style: { display: 'flex', gap: '4px', alignItems: 'baseline', cursor: 'pointer' } },
          h('input', {
            type: 'checkbox', checked: Boolean(selected),
            onChange: () => onToggle({ path: change.path, versions }),
          }),
          h('span', { style: style.meta }, '加入整组恢复'))
        : null
      return h('section', { style: { display: 'flex', flexDirection: 'column', gap: '8px', minWidth: 0, padding: '12px 0', borderTop: '1px solid ' + LINE }, 'data-compare-path': change.path },
        check,
        h('div', { style: { display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', gap: '8px' } },
          h('span', { style: style.path }, change.path),
          h('span', { style: style.meta }, change.kind === 'removed' ? '删除' : change.kind === 'added' ? '新增' : '修改'),
          structural ? h('span', { style: style.meta }, '条目结构 · ' + itemsTotal + ' 处') : null,
          h('span', { style: { marginLeft: 'auto', display: 'flex', flexWrap: 'wrap', gap: '6px' } },
            h('button', { type: 'button', style: style.expand, disabled: busy, onClick: () => load(false) },
              busy ? '读取中…' : '并排读取差异'),
            view?.windowed ? h('button', { type: 'button', style: style.expand, disabled: busy, onClick: () => load(true) }, '读取长文差异') : null,
            view?.next != null ? h('button', { type: 'button', style: style.expand, disabled: busy, onClick: () => load(expand, view.next) }, '下一页文字') : null)),
        // 世界书只渲染所选模式，不再同时渲染两列和值面板。
        world ? (view ? h(DiffMode, { view }) : null) : h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: '10px', alignItems: 'start' } },
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
            h('span', { style: style.meta }, '旧值'),
            view ? column(left) : h('p', { style: { ...style.value, color: RED, opacity: 0.8 } }, describe(change.from))),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
            h('span', { style: style.meta }, '新值'),
            view ? column(right) : h('p', { style: { ...style.value, color: GREEN } }, describe(change.to)))),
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
                itemSymbol(item.op) + ' ' + identityText(item) + ' ' + clip(item.preview || '')))),
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: '1px' } },
              items.filter(item => item.op !== 'removed').map((item, index) => h('span', { key: index, style: { ...style.path, opacity: 0.9 } },
                itemSymbol(item.op) + ' ' + identityText(item) + ' ' + clip(item.preview || '')))))
          : null,
        error ? h('p', { style: { ...style.value, color: RED } }, '读取失败：' + error) : null)
    }

    /**
     * 全屏层：同卡任意两版并排。改动分页读（4 MB 限额照旧），一次只多读一页，不隐藏也不虚报。
     * 不做跨卡：两张卡的链没有共同前态。
     */
    function CompareOverlay({ ui, card, from, to, close, focusEntry = false }) {
      const versions = { from, to }
      const [state, setState] = useState({ loading: true, error: '', rows: [], total: 0, next: 0, meta: null })
      // 全屏层里的整组恢复勾选：与侧栏同一套语义（版本对描述 + 路径 + 条目），复用同一个 BatchRestore。
      const [picks, setPicks] = useState([])
      const pickKey = entry => entry.path + '\u0000' + (entry.item
        ? String(entry.item.indexFrom ?? '') + '|' + String(entry.item.indexTo ?? '') + '|' + JSON.stringify(entry.item.identity || null)
        : '')
      const pickedKeys = new Set(picks.map(pickKey))
      const togglePick = entry => setPicks(current => {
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
          setState(current => ({
            loading: false, error: '', meta: page,
            rows: offset ? [...current.rows, ...page.changes] : page.changes,
            total: page.total, next: page.next,
          }))
        } catch (error) {
          setState(current => ({ ...current, loading: false, error: String(error?.message || error) }))
        }
      }, [call, card, from, to])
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
      for (const change of state.rows) {
        const id = change.group || 'other'
        if (!byGroup.has(id)) byGroup.set(id, [])
        byGroup.get(id).push(change)
      }
      const groupList = [...groups]
      for (const id of byGroup.keys()) if (!groupList.some(group => group.id === id)) groupList.push({ id, label: id, open: false })

      return h('div', {
        style: { ...style.root, padding: '16px clamp(12px, 2vw, 28px) 28px' },
        'data-plugin': 'dsh-tavern-card-diff', 'data-view': 'compare',
      },
      h('style', null, '[data-view=compare] :is(button,input):focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }'),
      h('div', { style: { display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', gap: '10px', borderBottom: '1px solid ' + LINE, paddingBottom: '6px' } },
        h('h2', { style: { ...style.heading, fontSize: '18px' } }, focusEntry ? '历史改动 #' + to : '同卡两版并排对比'),
        h('span', { style: style.meta }, '#' + from + ' → #' + to),
        meta ? h('span', { style: { ...style.meta }, 'data-large': meta.large ? 'true' : 'false' }, meta.total + ' 处改动'
          + (meta.large ? ' · 大规模变更 ' + Math.round((meta.ratio || 0) * 100) + '%' : '')
          + (meta.complete === false ? ' · 途经残缺记录，状态不完整' : '')) : null,
        h('span', { style: { marginLeft: 'auto', display: 'flex', gap: '6px', alignItems: 'baseline' } },
          h(Copy, { label: '复制对比', args: { card, from, to }, call, quiet: true }),
          h('button', { type: 'button', style: style.expand, autoFocus: true, onClick: () => { try { close?.() } catch (_) {} } }, '关闭'))),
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
      groupList.map(group => {
        const list = byGroup.get(group.id) || []
        const opened = isOpen(group.id)
        return h('div', { key: group.id, style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
          h('button', { type: 'button', style: { ...style.groupHead, ...(opened ? style.groupHeadOn : {}) }, 'aria-expanded': opened, onClick: () => toggle(group.id) },
            h('span', { style: { opacity: 0.7, width: '10px' } }, opened ? '▾' : '▸'),
            h('span', null, group.label || group.id),
            h('span', { style: { ...style.meta, marginLeft: 'auto' } }, list.length)),
          opened ? list.map(change => h(CompareRow, {
            key: change.path + '|' + change.kind, card, versions, change, call, focused: focusEntry,
            selected: pickedKeys.has(pickKey({ path: change.path, item: change.item })),
            onToggle: togglePick,
          })) : null)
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

    /** 孤立历史的倒计时：宿主给的是绝对到期时刻，这里只说「还剩几天」。 */
    const orphanText = orphan => {
      const left = Number(orphan?.leftMs)
      if (!Number.isFinite(left)) return '孤立历史：卡已不在卡库，历史保留中'
      const days = Math.ceil(left / dayMs)
      return '孤立历史 · 还剩 ' + days + ' 天（' + String(orphan.expiresAt || '').replace('T', ' ').slice(0, 16) + ' 到期后清理）'
        + (orphan.error ? ' · 上次清理失败：' + orphan.error : '')
    }
    const isRecent = entry => {
      const ms = Date.parse(entry?.at || '')
      return Number.isFinite(ms) && Date.now() - ms <= RECENT_DAYS * dayMs
    }

    const pendingLabel = card => card.pending > 0 ? card.pending + ' 条未落盘' : ''

    function Library({ cards, readOnly, onPick, expanded, onToggle, candidates, onInherit, inheritState, manageRow }) {
      const recent = []
      const early = []
      const orphans = []
      for (const card of cards) {
        // 孤立历史单独一组：它不是「最近有没有改动」的问题，而是「卡没了、历史还在等 30 天」。
        if (card.orphan) { orphans.push(card); continue }
        const list = card.recent || []
        // 只看摘要自己的时间：没有摘要的卡归到较早，不猜「刚动过」。
        if (card.pending || (list.length && isRecent(list[list.length - 1]))) recent.push(card)
        else early.push(card)
      }
      const rowOf = card => h('div', { key: card.card, style: { display: 'flex', flexDirection: 'column', gap: '1px' } },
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
        (card.recent || []).slice().reverse().map(entry => h('article', {
          key: 'e' + entry.seq,
          style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gap: '2px 10px', alignItems: 'start', padding: '8px 0 8px 10px', borderLeft: '2px solid ' + LINE },
        },
        h('strong', { style: { fontSize: '16px', overflowWrap: 'anywhere' } }, entry.summary || (entry.changes ?? 0) + ' 项改动'),
        h('button', { type: 'button', style: { ...style.expand, margin: 0 }, onClick: () => onPick(card.card) }, '查看'),
        h('span', { style: { ...style.meta, gridColumn: '1 / -1' } }, '#' + entry.seq + ' · ' + String(entry.at || '').replace('T', ' ').slice(0, 16) + ' · ' + sourceText(entry.source)))))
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
        h('div', { style: style.bar },
          h('span', { style: style.heading }, '全库改动流'),
          h('span', { style: style.meta }, recent.length + ' 张近期有改动或未落盘')),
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
          : null)
    }

    function WorkingDiffRow({ change, args, call }) {
      const [view, setView] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      async function load(expand, offset = 0) {
        setBusy(true)
        setError('')
        try {
          const next = await call('card-diff:compare-cards-text', { ...args, index: change.index, expand, offset })
          setView(current => offset ? { ...next, rows: [...(current?.rows || []), ...next.rows] } : next)
        } catch (problem) { setError(String(problem?.message || problem)) }
        finally { setBusy(false) }
      }
      const titles = change.entry ? [...new Set([change.entry.titleFrom, change.entry.titleTo].filter(Boolean))] : []
      return h('details', { style: { padding: '8px 0', borderBottom: '1px solid ' + LINE }, onToggle: event => {
        if (event.currentTarget.open && !view && !busy) void load(false)
      } },
      h('summary', { style: { cursor: 'pointer', overflowWrap: 'anywhere' } },
        (change.kind === 'added' ? '新增 · ' : change.kind === 'removed' ? '删除 · ' : '修改 · ')
        + (titles.length ? titles.join(' → ') + ' · ' : '') + change.path),
      view ? h(DiffMode, { view }) : null,
      busy ? h('p', { style: style.empty }, '读取中…') : null,
      error ? h('p', { style: style.alert, role: 'alert' }, error) : null,
      view?.windowed ? h('button', { style: style.expand, disabled: busy, onClick: () => void load(true) }, '展开全文') : null,
      Number.isFinite(view?.next) ? h('button', { style: style.expand, disabled: busy, onClick: () => void load(!view.windowed, view.next) }, '继续读取') : null)
    }

    function WorkingCompare({ cards, selected, call, close }) {
      const [left, setLeft] = useState(selected || '')
      const [right, setRight] = useState('')
      const [page, setPage] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const pick = (label, value, other, set) => h('label', { style: { display: 'grid', gap: '3px', minWidth: 0 } }, label,
        h('select', { style: { ...style.expand, minWidth: 0, maxWidth: '100%', font: 'inherit' }, value, disabled: busy, onChange: event => {
          set(event.target.value); setPage(null); setError('')
        } }, h('option', { value: '' }, '选择一张卡'), cards.map(item => h('option', {
          key: item.card, value: item.card, disabled: item.card === other,
        }, item.name || item.card))))
      async function load(offset) {
        setBusy(true); setError('')
        if (!offset) setPage(null)
        try {
          const next = await call('card-diff:compare-cards', { left, right, offset, ...(offset ? { snapshot: page.snapshot } : {}) })
          setPage(offset ? { ...next, changes: [...page.changes, ...next.changes] } : next)
        } catch (problem) { setError(String(problem?.message || problem)) }
        finally { setBusy(false) }
      }
      return h('section', { style: { ...style.root, padding: '16px 20px 28px' }, 'data-view': 'working-compare' },
        h('header', { style: style.bar }, h('h2', { style: { ...style.heading, fontSize: '18px' } }, '两卡工作版对比'),
          h('button', { type: 'button', style: style.expand, onClick: close }, '关闭')),
        h('p', { style: style.meta }, '只比较当前已保存的内容，不写入角色卡或历史。'),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '12px' } },
          pick('左卡', left, right, setLeft), pick('右卡', right, left, setRight)),
        h('button', { type: 'button', style: style.expand, onClick: () => void load(0), disabled: busy || !left || !right || left === right }, busy ? '读取中…' : '比较工作版'),
        error ? h('p', { style: style.alert, role: 'alert' }, error) : null,
        page ? h('strong', null, page.total ? '共 ' + page.total + ' 处差异' : '两张卡的工作版没有差异') : null,
        (page?.changes || []).map(change => h(WorkingDiffRow, { key: page.snapshot + ':' + change.index,
          args: { left, right, snapshot: page.snapshot }, call, change })),
        Number.isFinite(page?.nextOffset) ? h('button', { type: 'button', style: style.expand, disabled: busy,
          onClick: () => void load(page.nextOffset) }, '读取更多差异') : null)
    }

    /** @param {{ui: object, visible?: boolean}} props */
    function Panel({ ui, visible, gameId }) {
      const [overview, setOverview] = useState({ loading: true, error: '', data: null })
      // 本挂载内的手选：一旦发生就不再被自动回落顶掉，人点过的卡是他当前的阅读对象。
      const [manual, setManual] = useState('')
      // 上次有效选择：跨组件卸载/重挂保留，只存卡路径。
      const [lastCard, setLastCard] = useState(readLastCard)
      // 页签只记用户显式点过的选择；空串表示「跟着自动回落走」，不是锁。
      const [tabChoice, setTabChoice] = useState('')
      // 全库流里较早的卡是否展开（默认折叠）。
      const [showEarly, setShowEarly] = useState(false)
      // 有效 cardSave.path 的证据卡：来自回复观察，未收到观察时先看缓存里已有的那一份。
      const [evidenceCard, setEvidenceCard] = useState(() => saveEvidenceOf(replyCache.get(String(gameId || '')))?.card || '')
      const [timeline, setTimeline] = useState(null)
      // 全局开关与手动基线：都经宿主处理器，结果（含「没写进磁盘」）原样显示，不在本地假装成功。
      const [control, setControl] = useState({ busy: '', error: '', note: '' })
      // 分页：cursor 为空表示已经翻到最早一条。
      const [older, setOlder] = useState({ cursor: null, loading: false, error: '' })
      // 全屏并排选中的两个留存版本。任一侧都可换成时间线里的任意一版；不做跨卡。
      const [picked, setPicked] = useState({ from: '', to: '' })
      const [overlayError, setOverlayError] = useState('')
      // 副本继承：只有用户在这一行点了确认才会调宿主。弱匹配候选自己不会变成历史。
      const [inheritState, setInheritState] = useState({ busy: '', for: '', error: '', note: '' })
      // 整组恢复的勾选：key 是 (记录序号, 路径, 条目身份)，与界面上看到的那一条严格对应。
      const [batchPicks, setBatchPicks] = useState([])
      const [management, setManagement] = useState(null)
      const [managementNote, setManagementNote] = useState('')
      const managing = React.useRef(false)
      const overlay = React.useRef(null)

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
        if (visible === false || readOnly) { setTimeline(null); setOlder({ cursor: null, loading: false, error: '' }); return undefined }
        if (!selected || activeTab !== 'card') { setTimeline(null); setOlder({ cursor: null, loading: false, error: '' }); return undefined }
        if (previewingClear) return undefined
        let alive = true
        void call('card-diff:timeline', { card: selected }).then(
          value => {
            if (!alive) return
            setTimeline(value)
            setOlder({ cursor: value?.cursor ?? null, loading: false, error: '' })
            // 默认对比「最新一版」与它前一版；只有基线时对比基线与最新。
            const list = [...(value?.entries || [])].map(entry => entry.seq)
            if (value?.baselineSeq !== null && value?.baselineSeq !== undefined && !list.includes(value.baselineSeq)) list.unshift(value.baselineSeq)
            setPicked(current => {
              const keep = seq => list.includes(current[seq]) ? current[seq] : ''
              const to = keep('to') || (list.length ? list[list.length - 1] : '')
              const from = keep('from') || (list.length > 1 ? list[list.length - 2] : '')
              return { from, to }
            })
          },
          error => { if (alive) setTimeline({ error: String(error?.message || error), entries: [], gaps: [] }) })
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
      const refreshAfterRestore = useCallback(() => {
        if (!selected) return
        void call('card-diff:timeline', { card: selected }).then(
          value => setTimeline(current => (current?.error ? current : value)),
          () => {})
      }, [call, selected])

      // 更旧的一页：同一处理器、同一个 cursor 协议，没有隐藏的省略。
      const loadOlder = useCallback(() => {
        if (previewingClear || !selected || !older.cursor || older.loading) return
        setOlder(current => ({ ...current, loading: true, error: '' }))
        void call('card-diff:timeline', { card: selected, cursor: older.cursor }).then(
          value => {
            setTimeline(current => current?.error ? value : { ...current, entries: [...(value?.entries || []), ...(current?.entries || [])], total: value?.total ?? current?.total })
            setOlder({ cursor: value?.cursor ?? null, loading: false, error: '' })
          },
          error => setOlder(current => ({ ...current, loading: false, error: String(error?.message || error) })))
      }, [call, older.cursor, older.loading, previewingClear, selected])

      // 同一序号 + 同一路径 + 同一语义身份才算同一条被勾选，避免数组条目共用路径时互相顶替。
      const pickKeyOf = entry => String(entry.seq) + '\u0000' + entry.path + '\u0000'
        + (entry.item ? String(entry.item.indexTo ?? entry.item.indexFrom) + '|' + JSON.stringify(entry.item.identity || null) : '')
      const pickedKeys = new Set(batchPicks.map(pickKeyOf))
      const isPicked = entry => pickedKeys.has(pickKeyOf(entry))
      const togglePick = entry => setBatchPicks(current => {
        const key = pickKeyOf(entry)
        const exists = current.some(item => pickKeyOf(item) === key)
        return exists ? current.filter(item => pickKeyOf(item) !== key) : [...current, { seq: entry.seq, path: entry.path, item: entry.item }]
      })
      // 换卡就清空勾选：另一张卡的序号没有任何意义。
      const batchCard = React.useRef('')
      useEffect(() => {
        if (batchCard.current === selected) return
        batchCard.current = selected
        setBatchPicks(current => (current.length ? [] : current))
      }, [selected])

      const entries = [...(timeline?.entries || [])].reverse()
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
        const chosen = picked.from === '' ? null : Number(picked.from)
        const valid = chosen !== null && chosen !== to && versions.some(version => version.seq === chosen)
        const from = valid && !focusEntry ? chosen : previousOf(to)
        if (from === null || !Number.isFinite(from)) { setOverlayError('这一版之前没有可对比的留存版本'); return }
        if (!focusEntry) setPicked({ from, to })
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
        if (picked.from === '' || picked.to === '') { setOverlayError('先选两个留存版本'); return }
        showOverlay(Number(picked.from), Number(picked.to))
      }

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

      const tabs = h('div', { style: { display: 'flex', gap: '4px' }, 'data-tabs': 'history' },
        h('button', {
          type: 'button',
          style: { ...style.expand, margin: 0, ...(activeTab === 'card' ? style.cardOn : {}) },
          'aria-pressed': activeTab === 'card',
          onClick: () => setTabChoice('card'),
        }, '当前卡'),
        h('button', {
          type: 'button',
          style: { ...style.expand, margin: 0, ...(activeTab === 'library' ? style.cardOn : {}) },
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
        cards, readOnly, expanded: showEarly,
        candidates, onInherit: inheritFrom, inheritState, manageRow,
        onToggle: () => setShowEarly(current => !current),
        onPick: card => { setManual(card); setTabChoice('card') },
      })

      const cardTab = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        cards.map(card => h('div', { key: card.card },
          h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px' } },
          h('button', {
          type: 'button',
          style: { ...style.card, flex: '1 1 180px', minWidth: 0, ...(card.card === selected ? style.cardOn : {}) },
          onClick: () => { setManual(card.card); setTabChoice('card') },
        },
        h('span', { style: style.cardName }, card.name || card.card),
        // 只读格式下没有条目口径：宁可写「只读」也不拿 null 当 0 条历史。
        h('span', { style: style.meta }, card.readOnly
          ? '只读' + (card.lastSeq !== null && card.lastSeq !== undefined ? ' · 最近序号 #' + card.lastSeq : '')
            + (card.entries === null || card.entries === undefined ? '' : ' · 索引摘要 ' + card.entries + ' 条')
          : (card.baseline ? 'r' + card.baseline.revision : '无基线') + ' · ' + card.entries
            + (card.pending ? ' · ' + card.pending + ' 待写' : '')
            + (card.discarded ? ' · 丢 ' + card.discarded : '')
            // 预算压过这张卡的留存条数时要说出来：否则用户会把「更早的版本没了」当成丢失。
            + (Number.isFinite(card.keep) && card.keep < 200 ? ' · 预算内留 ' + card.keep + ' 条' : '')),
        card.orphan ? h('span', { style: { ...style.meta, color: RED }, 'data-orphan': card.card }, orphanText(card.orphan)) : null,
        card.inheritedFrom
          ? h('span', { style: style.meta, 'data-inherited': card.card }, '历史来源：' + card.inheritedFrom.card)
          : null),
          card.orphan && !readOnly ? manageRow(card, false) : null),
          card.orphan && !readOnly ? manageRow(card, true) : null)))

      return h('div', { style: style.root, 'data-plugin': 'dsh-tavern-card-diff' },
        h('div', { style: style.bar },
          h('h2', { style: style.heading }, '改卡历史'),
          h('span', { style: { display: 'flex', alignItems: 'baseline', gap: '8px' } },
            h('span', { style: style.meta }, overview.loading ? '读取中' : cards.length + ' 张卡'),
            h('button', { type: 'button', style: style.expand,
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
              style: { display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr) auto', alignItems: 'baseline', gap: '2px 8px', padding: '3px 6px', borderRadius: '5px', background: version.seq === Number(picked.from) || version.seq === Number(picked.to) ? TINT : 'none' },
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
              h('button', { type: 'button', style: { ...style.expand, margin: 0 }, onClick: () => setPicked(current => ({ ...current, from: version.seq })) },
                picked.from === version.seq ? '旧 ✓' : '设为旧'),
              h('button', { type: 'button', style: { ...style.expand, margin: 0 }, onClick: () => setPicked(current => ({ ...current, to: version.seq })) },
                picked.to === version.seq ? '新 ✓' : '设为新')))))
          : null,
        versions.length
          ? h('div', { style: { display: 'flex', gap: '8px', alignItems: 'baseline', flexWrap: 'wrap' } },
            h('button', { type: 'button', style: style.expand, disabled: versions.length < 2, onClick: openOverlay }, '放大查看（全屏并排）'),
            h('span', { style: style.meta }, '对比 #' + (picked.from === '' ? '—' : picked.from) + ' → #' + (picked.to === '' ? '—' : picked.to) + ' · 只比较同一张卡'))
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
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
            entries.map(entry => h('div', { key: entry.seq, style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
              h('div', { style: { display: 'flex', gap: '6px', alignItems: 'baseline', justifyContent: 'flex-end' } },
                // 不可回放的记录不给按钮：给了就只剩一个点了会报错的入口。
                playable(entry.seq)
                  ? h('button', { type: 'button', style: { ...style.expand, margin: 0 }, onClick: () => setPicked(current => ({ ...current, to: entry.seq })) },
                    picked.to === entry.seq ? '新 ✓' : '设为新')
                  : h('span', { style: style.meta }, '超出留存范围'),
                h('button', {
                  type: 'button', style: { ...style.expand, margin: 0 },
                  disabled: !playable(entry.seq) || previousOf(entry.seq) === null,
                  onClick: () => openOverlayWith(entry.seq, true),
                }, '放大查看')),
              h(Entry, {
                entry, card: selected, call, onRestored: refreshAfterRestore,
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
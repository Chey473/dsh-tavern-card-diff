// 极简 hooks 渲染器：按树路径记住每个组件实例的 state / effect，
// 让 lib/client.js 在假 React 下也能走完「点击 → setState → 重渲染」。
// 只够宿主侧与浏览器侧断言之用，不模拟真实 React 的调度。
export function createReact() {
  const instances = new Map()
  let cursor = null
  let dirty = false
  const effects = []

  const slotOf = key => {
    let slot = instances.get(key)
    if (!slot) { slot = { values: [], deps: [], cleanups: [] }; instances.set(key, slot) }
    return slot
  }
  const memo = (kind, fn, deps) => {
    const slot = slotOf(cursor.key)
    const index = cursor.index++
    const prev = slot.deps[index]
    const changed = !prev || !Array.isArray(deps) || deps.length !== prev.length || deps.some((item, at) => !Object.is(item, prev[at]))
    if (changed) {
      slot.values[index] = fn
      slot.deps[index] = deps ? [...deps] : []
    }
    if (kind === 'effect' && changed) effects.push({ key: cursor.key, index })
    return slot.values[index]
  }

  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState(initial) {
      const slot = slotOf(cursor.key)
      const index = cursor.index++
      if (!(index in slot.values)) slot.values[index] = typeof initial === 'function' ? initial() : initial
      const set = next => {
        const value = typeof next === 'function' ? next(slot.values[index]) : next
        if (Object.is(value, slot.values[index])) return
        slot.values[index] = value
        dirty = true
      }
      return [slot.values[index], set]
    },
    useCallback: (fn, deps) => memo('callback', fn, deps),
    useEffect: (fn, deps) => { memo('effect', fn, deps) },
    useRef(initial) {
      const slot = slotOf(cursor.key)
      const index = cursor.index++
      if (!(index in slot.values)) slot.values[index] = { current: initial }
      return slot.values[index]
    },
  }

  function expand(node, trail) {
    if (node === null || node === undefined || node === false || node === true) return null
    if (Array.isArray(node)) return node.map((child, index) => expand(child, trail.concat(index))).filter(Boolean)
    if (typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      const key = trail.join('.')
      const outer = cursor
      cursor = { key, index: 0 }
      let rendered
      try { rendered = node.type(node.props) } finally { cursor = outer }
      return expand(rendered, trail.concat('t'))
    }
    return { type: node.type, props: node.props, children: node.children.map((child, index) => expand(child, trail.concat(index))).filter(Boolean) }
  }

  function runEffects() {
    for (const effect of effects.splice(0)) {
      const slot = slotOf(effect.key)
      if (typeof slot.cleanups[effect.index] === 'function') {
        try { slot.cleanups[effect.index]() } catch (_) {}
      }
      const cleanup = slot.values[effect.index](...[])
      slot.cleanups[effect.index] = typeof cleanup === 'function' ? cleanup : null
    }
  }

  const tick = () => new Promise(resolve => setTimeout(resolve, 0))

  return {
    React,
    async render(node, id = 'root') {
      let tree = null
      for (let pass = 0; pass < 40; pass += 1) {
        dirty = false
        cursor = { key: id, index: 0 }
        tree = expand(node, [id])
        runEffects()
        for (let round = 0; round < 6; round += 1) await tick()
        if (!dirty) return tree
      }
      return tree
    },
    async rerender(node, id = 'root') { return await this.render(node, id) },
    unmount() {
      for (const slot of instances.values()) {
        for (const cleanup of slot.cleanups) if (typeof cleanup === 'function') { try { cleanup() } catch (_) {} }
      }
    },
  }
}

export const flatten = tree => {
  if (tree === null || tree === undefined || tree === false || tree === true) return []
  if (Array.isArray(tree)) return tree.flatMap(flatten)
  if (typeof tree !== 'object') return [tree]
  return [tree, ...flatten(tree.children || [])]
}

export const textOfTree = tree => flatten(tree).filter(item => typeof item === 'string').join(' ')

export const buttonsOf = tree => flatten(tree)
  .filter(item => item && typeof item === 'object' && item.type === 'button' && typeof item.props?.onClick === 'function')

export const labelOf = node => textOfTree(node.children ?? node.props?.children ?? [])

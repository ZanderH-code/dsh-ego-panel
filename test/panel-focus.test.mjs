// 面板组件的焦点和按键松开：用一个很小的 hooks 渲染器真的跑 EgoPanel，元素用假的，只模拟焦点。
// 运行：node --test test/panel-focus.test.mjs

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const clientPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'client.js')
const source = fs.readFileSync(clientPath, 'utf8')
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms))

class FakeElement {
  constructor(dom, type, parent) { this.dom = dom; this.type = type; this.parent = parent; this.props = {}; this.style = {}; this.value = '' }
  focus() {
    if (this.dom.active === this) return
    const old = this.dom.active
    this.dom.active = this
    old?.props?.onBlur?.({ currentTarget: old, relatedTarget: this })
    this.props.onFocus?.({ currentTarget: this })
  }
  blur() { if (this.dom.active === this) { this.dom.active = this.dom.body; this.props.onBlur?.({ currentTarget: this, relatedTarget: null }) } }
  contains(other) { for (let e = other; e; e = e.parent) if (e === this) return true; return false }
  closest() { return null }
  select() {}
  getBoundingClientRect() { return { left: 0, top: 0, x: 0, y: 0, width: 800, height: 600 } }
  addEventListener() {}
  removeEventListener() {}
}

/** 最小的函数组件渲染器：状态、引用、带依赖的副作用、按位置复用元素、卸载时清引用。 */
function mountPanel(live, props = {}) {
  const dom = { active: null, listeners: new Map() }
  dom.body = new FakeElement(dom, 'body', null)
  dom.active = dom.body
  // 外壳的侧栏容器：能拿焦点，包着整个面板。
  dom.pane = new FakeElement(dom, 'pane', dom.body)
  const hooks = []
  let index = 0
  let dirty = false
  let nodes = new Map()
  let mounted = true
  const slot = (init) => { const i = index; index += 1; if (!(i in hooks)) hooks[i] = init(); return hooks[i] }
  const React = {
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useId: () => slot(() => ({ id: `id${index}` })).id,
    useRef: (initial) => slot(() => ({ current: initial })),
    useState: (initial) => {
      const cell = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
      return [cell.value, (next) => { cell.value = typeof next === 'function' ? next(cell.value) : next; schedule() }]
    },
    useSyncExternalStore: (_subscribe, get) => get(),
    useEffect: (fn, deps) => {
      const cell = slot(() => ({ deps: null, cleanup: null, first: true }))
      cell.run = cell.first || !deps || deps.some((d, i) => !Object.is(d, cell.deps[i]))
      cell.effect = true; cell.fn = fn; cell.next = deps
    },
  }
  let component = null
  let record = null
  const window = {
    __ModuleLoader__: { load: (value) => { record = value } },
    addEventListener: (name, fn) => { dom.listeners.set(name, [...(dom.listeners.get(name) || []), fn]) },
    removeEventListener: (name, fn) => { dom.listeners.set(name, (dom.listeners.get(name) || []).filter((item) => item !== fn)) },
  }
  const document = { baseURI: 'http://app/', body: dom.body, documentElement: null, get activeElement() { return dom.active } }
  vm.runInNewContext(source, {
    window, document, console, setTimeout, clearTimeout, setInterval, clearInterval,
    TextDecoder, TextEncoder, AbortController, URL, Response, ReadableStream, performance: { now: () => Date.now() },
    fetch: () => new Promise(() => {}),
  }, { filename: clientPath })
  const plugin = record.factory(() => React)
  const slots = { inject: (_name, fn) => fn(), register: (spec, item) => { if (spec.name === 'sidebar.right.pane.tab') component = item; return () => {} } }
  const cleanups = []
  plugin.apply({
    effect: (fn) => { const off = fn(); if (typeof off === 'function') cleanups.push(off) },
    sidebarRightTabs: { register: () => () => {} }, slots, sidebarRight: { mounted: { subscribe: () => () => {}, getSnapshot: () => null }, openTab() {} },
  })
  function commit(tree) {
    const next = new Map()
    const refs = []
    const walk = (node, key, parent) => {
      if (!node || typeof node !== 'object') return
      if (typeof node.type === 'function') return
      const id = `${key}/${String(node.type)}.${String(node.props.className || '').split(' ')[0]}`
      const element = nodes.get(id) || new FakeElement(dom, node.type, parent)
      element.props = node.props
      element.text = node.children.filter((child) => typeof child === 'string').join('')
      element.parent = parent
      next.set(id, element)
      if (node.props.ref) refs.push([node.props.ref, element])
      node.children.forEach((child, i) => walk(child, `${id}#${child?.props?.key ?? i}`, element))
    }
    walk(tree, '', dom.pane)
    for (const [id, element] of nodes) if (!next.has(id)) {
      if (element.props.ref?.current === element) element.props.ref.current = null
      if (dom.active === element) dom.active = dom.body
    }
    nodes = next
    for (const [ref, element] of refs) ref.current = element
  }
  function render() {
    if (!mounted) return
    dirty = false
    index = 0
    commit(component({ ...props, live: api.live }))
    for (const cell of hooks) if (cell?.effect && cell.run) {
      cell.cleanup?.()
      cell.first = false; cell.deps = cell.next; cell.run = false
      const off = cell.fn()
      cell.cleanup = typeof off === 'function' ? off : null
    }
  }
  function schedule() { if (dirty || !mounted) return; dirty = true; queueMicrotask(() => { if (dirty) render() }) }
  const find = (check) => [...nodes.values()].find(check)
  const api = {
    dom, live, render, schedule,
    keyInput: () => find((e) => e.props.className === 'gdep-key-input') || null,
    reload: () => find((e) => e.props.title === '刷新页面'),
    help: () => find((e) => e.props.title === '键盘快捷键'),
    text: (className) => [...nodes.values()].filter((e) => e.props.className === className).map((e) => e.text),
    body: () => find((e) => String(e.props.className || '').startsWith('gdep-body')),
    tab: (label) => find((e) => e.props.className === 'gdep-tab-select' && e.props.title === `http://x/${label}`),
    closeButton: () => find((e) => e.props.className === 'gdep-tab-close' && e.parent.props.className.includes('is-active')),
    root: () => find((e) => e.props.className === 'gdep-root'),
    addTab: () => find((e) => e.props.className === 'gdep-tab-add'),
    address: () => find((e) => e.props.className === 'gdep-address'),
    dialogAccept: () => find((e) => String(e.props.className).includes('gdep-dialog-button is-primary')),
    fireWindow: (name, event = {}) => { for (const fn of dom.listeners.get(name) || []) fn(event) },
    // 真实点击的次序：先 pointerdown，焦点到按钮上，再 click。
    click(element) {
      api.fireWindow('pointerdown', { target: element })
      dom.pane.focus()
      element.focus()
      element.props.onClick({ currentTarget: element })
    },
    unmount() { mounted = false; for (const cell of hooks) if (cell?.effect) cell.cleanup?.(); commit(null); for (const off of cleanups) off() },
    dispose() { if (mounted) api.unmount() },
  }
  // 对话框里的输入框：在面板外面。
  api.composer = new FakeElement(dom, 'textarea', dom.body)
  return api
}

function fakeLive() {
  const calls = []
  const pending = []
  const live = {
    calls,
    snapshot: null,
    subscribe: () => () => {},
    getSnapshot: () => live.snapshot,
    currentViewId: () => live.snapshot.state?.viewId ?? null,
    sendInput: (events) => { for (const event of events) calls.push(`${event.kind}${event.key ? `:${event.key}` : ''}`) },
    releaseAll: () => calls.push('release_all'),
    command: (name, args) => new Promise((resolve, reject) => { calls.push(`command:${name}`); pending.push({ name, args, resolve, reject }) }),
    answer: (error) => { const item = pending.shift(); if (error) item.reject(error); else item.resolve('ok') },
    reloadPage: () => { calls.push('reload'); return new Promise((resolve) => { live.reloaded = resolve }) }, reconnect: async () => {}, takeOver: async () => {}, reportInputLost() {}, clearDialog() {}, dispose() {},
  }
  return live
}
function snapshot(viewId, selected, { frame = true, dialog = null, tabs = ['p1', 'p2', 'p3'] } = {}) {
  return {
    stream: 'open', streamError: null, used: true, mapped: true, phase: 'live', error: null, activity: null, inputUnresponsive: false, inputNotice: null,
    state: { viewId, selected, tabs: tabs.map((label) => ({ label, title: label, url: `http://x/${label}` })), info: { url: `http://x/${selected}`, title: selected, w: 800, h: 600 }, notice: null, history: null },
    frame: frame ? { viewId, seq: 1, dataUrl: 'data:image/jpeg;base64,eA==', width: 800, height: 600 } : null,
    dialog,
  }
}
function setup(props) {
  const live = fakeLive()
  live.snapshot = snapshot('v1', 'p1')
  const panel = mountPanel(live, props)
  panel.render()
  const show = async (...args) => { live.snapshot = snapshot(...args); panel.render(); await tick() }
  const answer = async (error) => { live.answer(error); await tick() }
  const focusedPage = () => panel.dom.active !== null && panel.dom.active === panel.keyInput()
  return { live, panel, show, answer, focusedPage }
}

// 鼠标事件带的位置和按键，够 onPointerDown 用。
const pointer = (extra = {}) => ({ pointerType: 'mouse', pointerId: 1, button: 0, buttons: 1, clientX: 100, clientY: 100, shiftKey: true, preventDefault() {}, currentTarget: {}, ...extra })

test('按住 Shift 点选：外壳把焦点拿走又还回来，网页收到的次序是 Shift 按下、按鼠标、松鼠标、Shift 松开', async () => {
  const { live, panel } = setup()
  try {
    const input = panel.keyInput()
    input.focus()
    const key = { key: 'Shift', code: 'ShiftLeft', keyCode: 16, location: 1, shiftKey: true, preventDefault() {}, stopPropagation() {} }
    input.props.onKeyDown(key)
    panel.dom.pane.focus()
    panel.body().props.onPointerDown(pointer())
    await tick()
    panel.body().props.onPointerUp(pointer({ buttons: 0 }))
    input.props.onKeyUp(key)
    await tick()
    assert.equal(panel.dom.active, input)
    assert.deepEqual(live.calls, ['keyDown:Shift', 'mouseDown', 'mouseUp', 'keyUp:Shift'], '中间没有松开全部按键')
  } finally { panel.dispose() }
})

test('输入框真的失焦才松开按键；输入框卸载或换成新的也算离开；失焦时组字标记立即清掉', async () => {
  const { live, panel, show } = setup()
  try {
    const input = panel.keyInput()
    input.focus()
    input.props.onCompositionStart()
    panel.composer.focus()
    // 组字标记不等：马上点网页，输入框就跟到点击处（组字中不会动）。
    panel.body().props.onPointerDown(pointer({ shiftKey: false }))
    assert.equal(input.style.left, '100px')
    await tick()
    assert.equal(live.calls.includes('release_all'), false, '焦点马上回来的不松开')
    live.calls.length = 0
    panel.composer.focus()
    await tick()
    assert.deepEqual(live.calls, ['release_all'], '到别处去了要松开')
    live.calls.length = 0
    input.focus()
    input.props.onBlur({ currentTarget: input })
    live.snapshot = snapshot('v2', 'p2', { frame: false })
    panel.render()
    await tick()
    assert.equal(panel.keyInput(), null)
    assert.ok(live.calls.includes('release_all'), '输入框卸载了要松开')
    await show('v2', 'p2')
    live.calls.length = 0
    panel.fireWindow('blur')
    assert.deepEqual(live.calls, ['release_all'], '窗口失焦照旧立即松开')
  } finally { panel.dispose() }
})

for (const order of ['命令先返回', '新状态先到']) {
  test(`切标签：新网页的输入框出来后给一次焦点（${order}）`, async () => {
    const { live, panel, show, answer, focusedPage } = setup()
    try {
      panel.keyInput().focus()
      panel.click(panel.tab('p2'))
      if (order === '命令先返回') {
        await answer()
        await show('v2', 'p2', { frame: false })
        assert.equal(focusedPage(), false)
        await show('v2', 'p2')
      } else {
        await show('v2', 'p2', { frame: false })
        await show('v2', 'p2')
        assert.equal(focusedPage(), true, '画面一出来就有焦点，不用等命令返回')
        await answer()
      }
      assert.equal(focusedPage(), true)
      assert.equal(live.calls.filter((c) => c === 'command:select_tab').length, 1)
      // 只给一次：之后律师走开，再来画面不抢。
      panel.composer.focus()
      await show('v2', 'p2')
      assert.equal(panel.dom.active, panel.composer)
    } finally { panel.dispose() }
  })
}

for (const how of ['点关闭按钮', 'Ctrl+W']) {
  test(`关当前标签（${how}）：新网页出来后给焦点`, async () => {
    const { panel, show, answer, focusedPage } = setup()
    try {
      panel.keyInput().focus()
      if (how === 'Ctrl+W') panel.keyInput().props.onKeyDown({ key: 'w', code: 'KeyW', keyCode: 87, ctrlKey: true, preventDefault() {}, stopPropagation() {} })
      else panel.click(panel.closeButton())
      await answer()
      await show('v2', 'p2', { frame: false, tabs: ['p2', 'p3'] })
      await show('v2', 'p2', { tabs: ['p2', 'p3'] })
      assert.equal(focusedPage(), true)
    } finally { panel.dispose() }
  })
}

// 每条都是：点了网页二，画面还没到时发生一件事，然后画面和命令返回都到了，焦点不能被抢。
const cancels = {
  '又按了鼠标去点对话框': async ({ panel }) => { panel.fireWindow('pointerdown'); panel.composer.focus(); return panel.composer },
  '用 Tab 走到别的按钮': async ({ panel }) => { panel.addTab().focus(); return panel.addTab() },
  '点了地址栏': async ({ panel }) => { panel.address().focus(); return panel.address() },
}
for (const [name, act] of Object.entries(cancels)) {
  test(`等新网页期间${name}：不抢焦点`, async () => {
    const ctx = setup()
    const { panel, show, answer } = ctx
    try {
      panel.click(panel.tab('p2'))
      await show('v2', 'p2', { frame: false })
      const where = await act(ctx)
      await tick()
      await show('v2', 'p2')
      await answer()
      assert.equal(panel.dom.active, where)
    } finally { panel.dispose() }
  })
}

test('等新网页期间又按了鼠标但没落到别的元素上：以那一下为准，不再给焦点', async () => {
  const { panel, show, answer, focusedPage } = setup()
  try {
    panel.click(panel.tab('p2'))
    await show('v2', 'p2', { frame: false })
    panel.fireWindow('pointerdown')
    await show('v2', 'p2')
    await answer()
    assert.equal(focusedPage(), false)
  } finally { panel.dispose() }
})

test('等新网页期间弹出网页弹窗：焦点留在弹窗按钮上', async () => {
  const { panel, show, answer } = setup()
  const dialog = { id: 'v2:d1', viewId: 'v2', type: 'alert', message: '提示' }
  try {
    panel.click(panel.tab('p2'))
    await show('v2', 'p2', { frame: false })
    await show('v2', 'p2', { frame: false, dialog })
    await show('v2', 'p2', { dialog })
    await answer()
    assert.equal(panel.dom.active, panel.dialogAccept())
  } finally { panel.dispose() }
})

test('旧网页开着弹窗时切走：新网页照样给焦点', async () => {
  const { live, panel, show, answer, focusedPage } = setup()
  try {
    live.snapshot = snapshot('v1', 'p1', { dialog: { id: 'v1:d1', viewId: 'v1', type: 'alert', message: '旧提示' } })
    panel.render()
    await tick()
    panel.click(panel.tab('p2'))
    await answer()
    await show('v2', 'p2', { frame: false })
    await show('v2', 'p2')
    assert.equal(focusedPage(), true)
  } finally { panel.dispose() }
})

test('等新网页期间又换了别的网页：不给焦点', async () => {
  const { panel, show, answer, focusedPage } = setup()
  try {
    panel.click(panel.tab('p2'))
    await show('v2', 'p2', { frame: false })
    await show('v3', 'p3', { frame: false })
    await show('v3', 'p3')
    await answer()
    assert.equal(focusedPage(), false)
  } finally { panel.dispose() }
})

test('切标签失败，或接着新建标签：之后换出来的网页不给焦点', async () => {
  for (const how of ['失败', '新建']) {
    const { panel, show, answer, focusedPage } = setup()
    try {
      panel.click(panel.tab('p2'))
      if (how === '失败') await answer(new Error('切不过去'))
      else { await answer(); panel.addTab().props.onClick({ currentTarget: panel.addTab() }) }
      await show('v2', 'p2', { frame: false })
      await show('v2', 'p2')
      assert.equal(focusedPage(), false, how)
    } finally { panel.dispose() }
  }
})

test('切到另一个对话、面板卸载：不再给焦点', async () => {
  const { live, panel, show, answer, focusedPage } = setup()
  try {
    panel.click(panel.tab('p2'))
    const other = fakeLive()
    other.snapshot = snapshot('w1', 'p2')
    panel.live = other
    panel.render()
    await tick()
    live.answer()
    await tick()
    assert.equal(focusedPage(), false, '另一个对话的网页不是律师点的那个')
  } finally { panel.dispose() }
  const second = setup()
  second.panel.click(second.panel.tab('p2'))
  second.panel.unmount()
  await second.answer()
  assert.notEqual(second.panel.dom.active?.props?.className, 'gdep-key-input')
})

test('助手自己切标签：不给焦点；律师点了网页二、助手先切到网页三时也不把焦点给网页三', async () => {
  const { panel, show, answer, focusedPage } = setup()
  try {
    panel.composer.focus()
    await show('v2', 'p2', { frame: false })
    await show('v2', 'p2')
    assert.equal(panel.dom.active, panel.composer)
    panel.dom.active = panel.dom.body
    await show('v3', 'p3')
    assert.equal(focusedPage(), false)
    panel.click(panel.tab('p2'))
    await show('v4', 'p1')
    assert.equal(focusedPage(), false, '选中的不是律师点的那个')
    await show('v5', 'p2')
    assert.equal(focusedPage(), true, '点的那个到了才给')
    await answer()
  } finally { panel.dispose() }
})

// ---------- Ctrl+R：外壳先拿走，再调侧栏页登记的刷新 ----------
function shellTab() {
  const bound = []
  const tab = { actions: { bindCommands(commands) { bound.push(commands); return () => { const i = bound.indexOf(commands); if (i >= 0) bound.splice(i, 1) } } } }
  return { bound, useTabInfo: () => ({ tab }), ctrlR: () => bound.at(-1)?.refresh() }
}
const reloads = (live) => live.calls.filter((c) => c === 'reload').length

test('Ctrl+R 只登记一次，按一次刷新一次；面板卸载时注销；外壳没给登记入口时照常能用', async () => {
  const shell = shellTab()
  const { live, panel, show } = setup({ useTabInfo: shell.useTabInfo })
  assert.equal(shell.bound.length, 1)
  await show('v1', 'p1')
  assert.equal(shell.bound.length, 1, '再渲染不重复登记')
  shell.ctrlR()
  assert.equal(reloads(live), 1)
  assert.ok(live.calls.indexOf('release_all') < live.calls.indexOf('reload'), '先替网页松开 Ctrl')
  live.reloaded()
  await tick()
  panel.unmount()
  assert.equal(shell.bound.length, 0)
  const plain = setup()
  try {
    plain.panel.reload().props.onClick()
    assert.equal(reloads(plain.live), 1)
  } finally { plain.panel.dispose() }
})

test('Ctrl+R 读最新状态：连着能刷新，进入提示页不发，回来再发一次；中间没有重新登记', async () => {
  const shell = shellTab()
  const { live, panel, show } = setup({ useTabInfo: shell.useTabInfo })
  try {
    const first = shell.bound[0]
    const notice = snapshot('v1', 'p1')
    notice.state.notice = 'user'
    live.snapshot = notice
    // 新状态到了、还没重新渲染时也要按新状态判断。
    shell.ctrlR()
    assert.equal(reloads(live), 0)
    panel.render()
    shell.ctrlR()
    assert.equal(reloads(live), 0)
    await show('v2', 'p1')
    assert.equal(shell.bound[0], first)
    shell.ctrlR()
    assert.equal(reloads(live), 1)
  } finally { panel.dispose() }
})

test('刷新按钮能点时 Ctrl+R 和 F5 也能用，不能点时都不发：忙、没连上、出错、提示页、没网页、弹窗', async () => {
  const states = {
    正常: [snapshot('v1', 'p1'), true],
    正在打开: [(() => { const s = snapshot('v1', 'p1'); s.state.navigateBusy = true; return s })(), false],
    没连上: [{ ...snapshot('v1', 'p1'), stream: 'reconnecting' }, false],
    出错: [{ ...snapshot('v1', 'p1'), error: { kind: 'other', message: 'x' } }, false],
    提示页: [(() => { const s = snapshot('v1', 'p1'); s.state.notice = 'closed'; return s })(), false],
    没网页: [{ ...snapshot('v1', 'p1'), phase: 'idle', mapped: false, used: false, state: null, frame: null }, false],
    弹窗: [snapshot('v1', 'p1', { dialog: { id: 'v1:d1', viewId: 'v1', type: 'alert', message: '提示' } }), true],
  }
  for (const [name, [state, can]] of Object.entries(states)) {
    for (const how of ['按钮', 'Ctrl+R', 'F5']) {
      const shell = shellTab()
      const { live, panel } = setup({ useTabInfo: shell.useTabInfo })
      try {
        live.snapshot = state
        panel.render()
        await tick()
        assert.equal(panel.reload().props.disabled, !can, `${name}：按钮`)
        if (how === '按钮') { if (can) panel.reload().props.onClick() }
        else if (how === 'Ctrl+R') shell.ctrlR()
        else panel.root().props.onKeyDown({ key: 'F5', target: null, preventDefault() {}, stopPropagation() {} })
        assert.equal(reloads(live), can ? 1 : 0, `${name}：${how}`)
      } finally { panel.dispose() }
    }
  }
})

test('换到另一个对话后 Ctrl+R 刷新的是新对话的网页；刷新没完时再按不重复发', async () => {
  const shell = shellTab()
  const { live, panel } = setup({ useTabInfo: shell.useTabInfo })
  try {
    const other = fakeLive()
    other.snapshot = snapshot('w1', 'p1')
    panel.live = other
    panel.render()
    assert.equal(shell.bound.length, 1, '旧的注销了')
    shell.ctrlR()
    shell.ctrlR()
    assert.deepEqual([reloads(live), reloads(other)], [0, 1])
    other.reloaded()
    await tick()
    shell.ctrlR()
    assert.equal(reloads(other), 2)
  } finally { panel.dispose() }
})

test('地址栏提示和快捷键说明写的键一致，不含会被外壳拿走的 Ctrl+W、Ctrl+T', async () => {
  const { panel } = setup()
  try {
    panel.help().props.onClick()
    await tick()
    const keys = panel.text('gdep-help-key')
    const labels = panel.text('gdep-help-label')
    assert.equal(keys.length, 5)
    assert.equal(panel.address().props.title, keys.map((key, i) => `${key} ${labels[i]}`).join('；'))
    for (const key of keys) assert.doesNotMatch(key, /\+ [WT]\b/)
  } finally { panel.dispose() }
})

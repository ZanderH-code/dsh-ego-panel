// 客户端模块：按 Harness 的加载方式注册，右侧栏标签「ego 浏览器」；输入最多送一次，画面/输入绑定同一 viewId。
// 运行：node --test test/client.test.mjs

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const dirname = path.dirname(fileURLToPath(import.meta.url))
const clientPath = path.join(dirname, '..', 'lib', 'client.js')
const source = fs.readFileSync(clientPath, 'utf8')

function loadClient({ fetchImpl } = {}) {
  let record = null
  const context = {
    window: { __ModuleLoader__: { load: (value) => { record = value } } },
    document: { baseURI: 'http://app/' },
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    TextDecoder, TextEncoder, AbortController, URL, Response, ReadableStream,
    performance: { now: () => Date.now() },
    fetch: (...args) => {
      if (!fetchImpl) throw new Error('测试没有设置 fetch')
      return fetchImpl(...args)
    },
  }
  vm.runInNewContext(source, context, { filename: clientPath })
  assert.ok(record, '没有调用 window.__ModuleLoader__.load')
  const React = {
    createElement: (...args) => ({ args }),
    Fragment: 'fragment',
    useId: () => 'id',
    useEffect: () => {},
    useRef: () => ({ current: null }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useSyncExternalStore: () => ({}),
  }
  const api = record.factory((name) => {
    assert.equal(name, 'react')
    return React
  })
  return { record, api, context }
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }

async function waitFor(check, { timeout = 3000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`)
    await sleep(10)
  }
}

function sessionMessage(viewId, { selected = 'p1', dialog = null, notice = null } = {}) {
  return {
    type: 'session', used: true, mapped: true, error: null, activity: null, phase: 'live',
    state: {
      viewId, spaceName: 'trip', spaceId: 7, selected,
      tabs: [{ label: 'p1', title: 'A', active: selected === 'p1' }, { label: 'p2', title: 'B', active: selected === 'p2' }],
      info: { url: 'http://x/', w: 800, h: 600 }, notice, history: null,
    },
    frame: null, dialog,
  }
}

function stateMessage(viewId, options = {}) {
  const message = sessionMessage(viewId, options)
  return { type: 'state', state: message.state }
}

async function openLive({ options = {}, inputHandler = null } = {}) {
  let controller
  let fetchImpl
  const actionBodies = []
  const { api } = loadClient({ fetchImpl: (...args) => fetchImpl(...args) })
  fetchImpl = async (url, init = {}) => {
    if (String(url).includes('/dsh-ego-panel/events')) {
      return new Response(new ReadableStream({ start(c) { controller = c } }), { status: 200 })
    }
    if (String(url).includes('/dsh-ego-panel/action')) {
      const body = JSON.parse(init.body)
      actionBodies.push(body)
      if (body.action === 'input' && inputHandler) return await inputHandler(body, init)
      if (body.action === 'input') {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(new ReadableStream({ start() {} }), { status: 200 })
  }
  const live = api.__test.createLiveClient('session-test', options)
  const unsubscribe = live.subscribe(() => {})
  await waitFor(() => controller, { label: 'events stream opened' })
  const push = (message) => controller.enqueue(new TextEncoder().encode(`${JSON.stringify(message)}\n`))
  const close = () => { unsubscribe(); live.dispose() }
  return { api, live, push, actionBodies, close, fetchImpl, streamController: () => controller }
}

function deferredInputResponse(body = { ok: true }) {
  const pending = []
  const handler = (request, init) => new Promise((resolve, reject) => {
    const entry = { request, signal: init.signal, resolve: () => resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })), reject }
    if (init.signal) {
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
    }
    pending.push(entry)
  })
  return { handler, pending }
}

test('按 Harness 模块格式注册，标签标题是「ego 浏览器」，没有申请 locale', () => {
  const { record, api } = loadClient()
  assert.equal(record.id, 'dsh-ego-panel')
  assert.deepEqual([...api.inject], ['slots', 'sidebarRight', 'sidebarRightTabs'])
  const registrations = []
  const slots = []
  let tabType = null
  const ctx = {
    sidebarRightTabs: { register(definition) { tabType = definition; return () => { tabType = null } } },
    slots: {
      inject(name, callback) { callback(); return () => {} },
      register(options, component) { registrations.push({ options, component }); return () => { const i = registrations.indexOf(options); if (i >= 0) registrations.splice(i, 1) } },
    },
    sidebarRight: { mounted: { subscribe: () => () => {}, getSnapshot: () => 's1' }, openTab: () => {} },
    effect(fn) { const dispose = fn(); slots.push(dispose); return dispose },
  }
  api.apply(ctx)
  assert.equal(tabType.id, 'dsh-ego-panel')
  assert.equal(tabType.title(), 'ego 浏览器')
  assert.deepEqual(registrations.map((item) => item.options.name).sort(), ['sidebar.right.pane.tab', 'sidebar.right.pane.tab.title'])
  for (const dispose of slots.reverse()) { if (typeof dispose === 'function') dispose() }
})

test('界面文字按决策表；输入未送全提示改为新文案，不出现技术词', () => {
  const { api } = loadClient()
  const text = api.__test.TEXT
  assert.equal(text.tabTitle, 'ego 浏览器')
  assert.equal(text.inputTargetGone, '刚才的输入可能没有全部送到，请看一下网页')
  assert.equal(text.retry, '重新连接')
  assert.equal(text.loading, '正在打开网页…')
  assert.doesNotMatch(source, /Agent|Ego Lite|CDP|任务空间/)
  assert.doesNotMatch(source, /bringToFront|egolite/)
})

test('状态标签：没认出空间（mapped=false, phase=idle）不显示正在连接；服务断开显示正在重新连接', () => {
  const { api } = loadClient()
  const derive = api.__test.deriveStatus
  assert.equal(derive({ stream: 'open', phase: 'idle', mapped: false, error: null }), 'idle')
  assert.equal(derive({ stream: 'open', phase: 'idle', mapped: true, error: null }), 'starting')
  assert.equal(derive({ stream: 'reconnecting', phase: 'idle', mapped: false, error: null }), 'reconnecting')
  assert.equal(derive({ stream: 'open', phase: 'error', mapped: false, error: { kind: 'other' } }), 'error')
})

test('画面和状态必须同一 viewId 才可操作：B 的状态先到、A 的画面还在 → 不可操作', () => {
  const { api } = loadClient()
  const same = api.__test.sameViewFrame
  const frameA = { viewId: 'inst:1', dataUrl: 'data:image/jpeg;base64,AAAA', width: 800, height: 600 }
  assert.equal(same({ viewId: 'inst:1' }, frameA), true)
  assert.equal(same({ viewId: 'inst:2' }, frameA), false, 'B 的状态不能配 A 的画面')
  assert.equal(same({ viewId: 'inst:2' }, { ...frameA, viewId: 'inst:2' }), true)
  assert.equal(same({ viewId: null }, frameA), false)
  assert.equal(same({ viewId: 'inst:1' }, { ...frameA, viewId: null }), false)
  assert.equal(same({ viewId: 'inst:1' }, { ...frameA, dataUrl: '' }), false)
  assert.match(source, /const hasFrame = sameViewFrame\(snap\.state, snap\.frame\)/)
})

test('隐藏输入框跟随点击：点击处定位、靠边不越界、组字中不移动；组字记下 compositionstart 的 viewId', () => {
  const { api } = loadClient()
  const { keyInputPlacement, placeKeyInput } = api.__test
  const box = { left: 100, top: 50, width: 400, height: 300 }
  assert.deepEqual({ ...keyInputPlacement(box, 260, 190) }, { left: 160, top: 140 })
  assert.deepEqual({ ...keyInputPlacement(box, 9999, 9999) }, { left: 399, top: 299 })
  assert.deepEqual({ ...keyInputPlacement(box, -50, -50) }, { left: 0, top: 0 })
  const input = { style: { left: '0px', top: '0px' } }
  const body = { getBoundingClientRect: () => box }
  assert.deepEqual({ ...placeKeyInput(input, body, 260, 190, false) }, { left: 160, top: 140 })
  assert.equal(placeKeyInput(input, body, 300, 240, true), null, '组字中点击不移动')
  const pointer = source.slice(source.indexOf('const onPointerDown ='), source.indexOf('const onPointerMove ='))
  assert.ok(pointer.indexOf('placeKeyInput(') < pointer.indexOf('keyInputRef.current?.focus'), '先移动输入框再 focus')
  assert.match(source, /compositionViewRef\.current = live\.currentViewId\(\)/)
  assert.match(source, /live\.sendInput\(\[\{ kind: 'insertText', text \}\], viewId\)/)
})

test('输入按 viewId 组批：每个事件带 viewId，同 view 连续鼠标移动合并；切到新 view 中止在等请求、丢旧队列并提示', async () => {
  const deferred = deferredInputResponse()
  const { api, live, push, actionBodies, close } = await openLive({ inputHandler: deferred.handler })
  try {
    push(sessionMessage('inst:1'))
    await waitFor(() => live.getSnapshot().state?.viewId === 'inst:1', { label: 'live v1' })
    live.sendInput([
      { kind: 'mouseMove', x: 1, y: 1, buttons: 0 },
      { kind: 'mouseMove', x: 2, y: 2, buttons: 0 },
      { kind: 'keyDown', key: 'a', code: 'KeyA', keyCode: 65, text: 'a' },
    ])
    await waitFor(() => deferred.pending.length === 1, { label: 'input v1 in flight' })
    assert.equal(actionBodies[0].viewId, 'inst:1')
    assert.equal(actionBodies[0].events.length, 2, '同 view 连续 mouseMove 合并')
    assert.equal(actionBodies[0].events.every((event) => event.viewId === 'inst:1'), true, '每个输入都带 viewId')
    assert.equal(actionBodies[0].events[0].x, 2)
    live.sendInput([{ kind: 'insertText', text: '旧画面排队' }])
    assert.equal(deferred.pending[0].signal.aborted, false)
    push(stateMessage('inst:2', { selected: 'p1' }))
    await waitFor(() => deferred.pending[0].signal.aborted === true, { label: 'old input aborted on view change' })
    await waitFor(() => live.getSnapshot().inputNotice === api.__test.TEXT.inputTargetGone, { label: 'notice on dropped view input' })
    await sleep(60)
    assert.equal(actionBodies.filter((b) => b.action === 'input').length, 1, '旧 view 的输入不重发、不送到新 view')
    live.sendInput([{ kind: 'insertText', text: '新画面' }])
    await waitFor(() => deferred.pending.length === 2, { label: 'new input sent immediately' })
    assert.equal(actionBodies.filter((b) => b.action === 'input').length, 2)
    assert.equal(actionBodies.at(-1).viewId, 'inst:2')
    assert.equal(actionBodies.at(-1).events[0].text, '新画面')
    deferred.pending[1].resolve()
    await sleep(30)
  } finally { close() }
})

test('服务器回 incomplete：丢掉本批和同 viewId 排队输入，不重发；含按下/文字/滚轮提示，只丢移动松开不提示', async () => {
  const scenarios = [
    { events: [{ kind: 'keyDown', key: 'a', code: 'KeyA', keyCode: 65, text: 'a' }], queued: null, notice: true },
    { events: [{ kind: 'mouseUp', x: 1, y: 1, button: 'left', buttons: 0, clickCount: 1 }], queued: { kind: 'mouseMove', x: 2, y: 2, buttons: 0 }, notice: false },
    { events: [{ kind: 'keyUp', key: 'a', code: 'KeyA', keyCode: 65 }], queued: { kind: 'mouseDown', x: 1, y: 1, button: 'left', buttons: 1, clickCount: 1 }, notice: true },
    { events: [{ kind: 'insertText', text: '字' }], queued: null, notice: true },
    { events: [{ kind: 'wheel', x: 1, y: 1, deltaX: 0, deltaY: 100 }], queued: null, notice: true },
  ]
  for (const scenario of scenarios) {
    let controller
    let fetchImpl
    let releaseFirst
    const actionBodies = []
    const { api } = loadClient({ fetchImpl: (...args) => fetchImpl(...args) })
    fetchImpl = async (url, init = {}) => {
      if (String(url).includes('/dsh-ego-panel/events')) return new Response(new ReadableStream({ start(c) { controller = c } }), { status: 200 })
      if (String(url).includes('/dsh-ego-panel/action')) {
        const body = JSON.parse(init.body)
        actionBodies.push(body)
        if (body.action === 'input') {
          if (actionBodies.filter((b) => b.action === 'input').length === 1) {
            await new Promise((resolve) => { releaseFirst = resolve })
            return new Response(JSON.stringify({ ok: false, incomplete: true }), { status: 200, headers: { 'content-type': 'application/json' } })
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(new ReadableStream({ start() {} }), { status: 200 })
    }
    const live = api.__test.createLiveClient(`session-inc-${Math.random()}`)
    const unsubscribe = live.subscribe(() => {})
    await waitFor(() => controller, { label: 'stream' })
    controller.enqueue(new TextEncoder().encode(`${JSON.stringify(sessionMessage('inst:1'))}\n`))
    await waitFor(() => live.getSnapshot().state?.viewId === 'inst:1', { label: 'live' })
    live.sendInput(scenario.events)
    await waitFor(() => actionBodies.length === 1, { label: 'batch in flight' })
    if (scenario.queued) live.sendInput([scenario.queued])
    releaseFirst()
    if (scenario.notice) await waitFor(() => live.getSnapshot().inputNotice === api.__test.TEXT.inputTargetGone, { label: 'notice' })
    else await sleep(80)
    if (!scenario.notice) assert.equal(live.getSnapshot().inputNotice, null)
    await waitFor(() => actionBodies.some((b) => b.action === 'release_all'), { label: 'release_all after same-view drop' })
    await sleep(60)
    assert.equal(actionBodies.filter((b) => b.action === 'input').length, 1, 'incomplete 不重发，同 viewId 排队也丢掉')
    assert.ok(actionBodies.findIndex((b) => b.action === 'release_all') > actionBodies.findIndex((b) => b.action === 'input'), '丢掉后补的 release_all 在队列末尾')
    live.sendInput([{ kind: 'insertText', text: '成功' }])
    await waitFor(() => actionBodies.filter((b) => b.action === 'input').length === 2, { label: 'next input sent' })
    if (scenario.notice) await waitFor(() => live.getSnapshot().inputNotice === null, { timeout: 500, label: 'next success clears notice' })
    unsubscribe(); live.dispose()
  }
})

test('发送后连接出错、输入未发送提示 6 秒自动清；有回应清掉 10 秒无回应', async () => {
  const first = await openLive({ options: { inputNoticeTimeoutMs: 80 }, inputHandler: async () => { throw new TypeError('network down') } })
  try {
    first.push(sessionMessage('inst:1'))
    await waitFor(() => first.live.getSnapshot().state?.viewId === 'inst:1', { label: 'live' })
    first.live.sendInput([{ kind: 'insertText', text: '丢了' }])
    await waitFor(() => first.live.getSnapshot().inputNotice === first.api.__test.TEXT.inputTargetGone, { label: 'notice shown' })
    await waitFor(() => first.live.getSnapshot().inputNotice === null, { timeout: 1500, label: 'notice auto cleared' })
    assert.equal(first.actionBodies.filter((b) => b.action === 'input').length, 1, '连接出错不重发')
  } finally { first.close() }

  const deferred = deferredInputResponse()
  const second = await openLive({ options: { inputResponseTimeoutMs: 60 }, inputHandler: deferred.handler })
  try {
    second.push(sessionMessage('inst:1'))
    await waitFor(() => second.live.getSnapshot().state?.viewId === 'inst:1', { label: 'live 2' })
    second.live.sendInput([{ kind: 'insertText', text: '等待' }])
    await waitFor(() => deferred.pending.length === 1, { label: 'in flight' })
    await waitFor(() => second.live.getSnapshot().inputUnresponsive === true, { label: 'unresponsive shown' })
    deferred.pending[0].resolve()
    await waitFor(() => second.live.getSnapshot().inputUnresponsive === false, { label: 'unresponsive cleared' })
  } finally { second.close() }
})

test('点了重新连接：AbortController 结束在等输入、清空旧队列并提示，重连后可继续', async () => {
  const deferred = deferredInputResponse()
  const { api, live, push, actionBodies, close } = await openLive({ inputHandler: deferred.handler })
  try {
    push(sessionMessage('inst:1'))
    await waitFor(() => live.getSnapshot().state?.viewId === 'inst:1', { label: 'live' })
    live.sendInput([{ kind: 'keyDown', key: 'a', code: 'KeyA', keyCode: 65, text: 'a' }])
    await waitFor(() => deferred.pending.length === 1, { label: 'input in flight' })
    live.sendInput([{ kind: 'insertText', text: '排队' }])
    const reconnecting = live.reconnect()
    await waitFor(() => deferred.pending[0].signal.aborted === true, { label: 'input aborted on reconnect click' })
    await reconnecting
    await waitFor(() => live.getSnapshot().inputNotice === api.__test.TEXT.inputTargetGone, { label: 'notice on reconnect drop' })
    assert.ok(actionBodies.some((b) => b.action === 'reconnect'))
    assert.equal(actionBodies.filter((b) => b.action === 'input').length, 1, '不在旧请求上重发')
  } finally { close() }
})

test('连接断了（事件流断开）：中止在等输入、清空队列并提示「可能没送到」，不重发', async () => {
  const deferred = deferredInputResponse()
  const { api, live, push, actionBodies, close, streamController } = await openLive({ inputHandler: deferred.handler })
  try {
    push(sessionMessage('inst:1'))
    await waitFor(() => live.getSnapshot().state?.viewId === 'inst:1', { label: 'live' })
    live.sendInput([{ kind: 'keyDown', key: 'a', code: 'KeyA', keyCode: 65, text: 'a' }])
    await waitFor(() => deferred.pending.length === 1, { label: 'in flight' })
    live.sendInput([{ kind: 'insertText', text: '旧队列' }])
    streamController().error(new Error('断开'))
    await waitFor(() => deferred.pending[0].signal.aborted === true, { label: 'input aborted on stream error' })
    await waitFor(() => live.getSnapshot().inputNotice === api.__test.TEXT.inputTargetGone, { label: 'notice on disconnect' })
    await sleep(80)
    assert.equal(actionBodies.filter((b) => b.action === 'input').length, 1, '断线后不重发')
  } finally { close() }
})

test('连接断了：中止在等输入并清空队列提示；旧 view 的 insertText 丢弃不送新画面', async () => {
  const deferred = deferredInputResponse()
  const { api, live, push, actionBodies, close } = await openLive({ inputHandler: deferred.handler })
  try {
    push(sessionMessage('inst:1'))
    await waitFor(() => live.getSnapshot().state?.viewId === 'inst:1', { label: 'live' })
    live.sendInput([{ kind: 'insertText', text: '旧画面' }])
    await waitFor(() => deferred.pending.length === 1, { label: 'in flight' })
    push(stateMessage('inst:2'))
    await waitFor(() => live.getSnapshot().state?.viewId === 'inst:2', { label: 'new view' })
    deferred.pending[0].resolve()
    await sleep(30)
    live.sendInput([{ kind: 'insertText', text: '组字旧 view' }], 'inst:1')
    assert.equal(live.getSnapshot().inputNotice, api.__test.TEXT.inputTargetGone)
    await sleep(50)
    assert.equal(actionBodies.filter((b) => b.action === 'input').length, 1, '旧 view 的输入不落到新 view')
  } finally { close() }
})

test('release_all 排在输入队列末尾：排队输入先发，再发 release_all；空队列直接发', async () => {
  const actionBodies = []
  let controller
  let releaseFirst
  let fetchImpl
  const { api } = loadClient({ fetchImpl: (...args) => fetchImpl(...args) })
  let firstInput = true
  fetchImpl = async (url, init = {}) => {
    if (String(url).includes('/dsh-ego-panel/events')) return new Response(new ReadableStream({ start(c) { controller = c } }), { status: 200 })
    if (String(url).includes('/dsh-ego-panel/action')) {
      const body = JSON.parse(init.body)
      actionBodies.push(body)
      if (body.action === 'input' && firstInput) {
        firstInput = false
        await new Promise((resolve) => { releaseFirst = resolve })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(new ReadableStream({ start() {} }), { status: 200 })
  }
  const live = api.__test.createLiveClient('session-release')
  const unsubscribe = live.subscribe(() => {})
  await waitFor(() => controller, { label: 'stream' })
  controller.enqueue(new TextEncoder().encode(`${JSON.stringify(sessionMessage('inst:1'))}\n`))
  await waitFor(() => live.getSnapshot().state?.viewId === 'inst:1', { label: 'live' })
  live.sendInput([{ kind: 'keyDown', key: 'a', code: 'KeyA', keyCode: 65, text: 'a' }])
  await waitFor(() => actionBodies.length === 1, { label: 'input in flight' })
  live.sendInput([{ kind: 'keyUp', key: 'a', code: 'KeyA', keyCode: 65 }])
  live.releaseAll()
  releaseFirst()
  await waitFor(() => actionBodies.some((b) => b.action === 'release_all'), { label: 'release_all sent' })
  assert.deepEqual(actionBodies.map((b) => b.action), ['input', 'input', 'release_all'], '输入先发完，release_all 在末尾')
  await sleep(40)
  live.releaseAll()
  await waitFor(() => actionBodies.filter((b) => b.action === 'release_all').length === 2, { label: 'empty release_all' })
  unsubscribe(); live.dispose()
})

test('弹窗编号完整且只清完全相同的那个；stale 清掉旧弹窗；命令带 dialogId', async () => {
  const { live, push, actionBodies, close } = await openLive()
  try {
    push(sessionMessage('inst:1', { dialog: { id: 'inst:1:d5', viewId: 'inst:1', type: 'alert', message: '提示' } }))
    await waitFor(() => live.getSnapshot().dialog?.id === 'inst:1:d5', { label: 'dialog id' })
    await live.command('accept_dialog', { dialogId: 'inst:1:d5' })
    assert.equal(actionBodies.at(-1).args.dialogId, 'inst:1:d5')
    live.clearDialog('inst:1:d4')
    assert.equal(live.getSnapshot().dialog?.id, 'inst:1:d5', '别的编号不误清')
    live.clearDialog('inst:1:d5')
    assert.equal(live.getSnapshot().dialog, null)
    assert.match(source, /dialogActionRef\.current !== null/)
    assert.match(source, /event\.stopPropagation\(\)\s*\n\s*if \(answerable\) void answerDialog\(false\)/)
    assert.match(source, /dialog \? renderDialog\(\) : null/)
  } finally { close() }
})

test('慢网页切标签：导航/历史/刷新忙时标签按钮可用，busy 各自只清自己，旧导航结果不盖新标签', () => {
  assert.match(source, /const busyRef = useRef\(new Set\(\)\)/)
  assert.match(source, /const viewBusyRef = useRef\(new Map\(\)\)/)
  assert.match(source, /const finishBusy = \(tag, viewId = null\) =>/)
  assert.match(source, /const sameViewNoTabOp = \(viewAtStart\) => live\.currentViewId\(\) === viewAtStart && !busyRef\.current\.has\('tab'\)/)
  assert.match(source, /title: tab\.url \|\| tab\.title \|\| tab\.label, disabled: busy === 'tab' \|\| busy === 'takeover' \|\| busy === 'dialog' \|\| busy === 'reconnect' \|\| !liveNow/)
  assert.match(source, /disabled: busy === 'tab' \|\| busy === 'takeover' \|\| busy === 'dialog' \|\| busy === 'reconnect' \|\| !liveNow, onClick: \(\) => \{ void newTab\(\) \}/)
  assert.match(source, /if \(tabBlockedNow\(\) \|\| label === selected\) return/)
  assert.match(source, /if \(tabBlockedNow\(\) \|\| tabs\.length <= 1\) return/)
  assert.match(source, /if \(mountedRef\.current && sameViewNoTabOp\(viewAtStart\)\) setActionError\(`\$\{TEXT\.errorNavigate\}/)
  assert.match(source, /if \(mountedRef\.current && sameViewNoTabOp\(viewAtStart\)\) setActionError\(`\$\{TEXT\.errorReload\}/)
  assert.match(source, /finishBusy\('navigate', viewAtStart\)/)
  assert.match(source, /finishBusy\('history', viewAtStart\)/)
  assert.match(source, /finishBusy\('reload', viewAtStart\)/)
  assert.match(source, /finishBusy\('tab'\)/)
  assert.match(source, /finishBusy\('dialog'\)/)
})

test('弹窗遮罩只盖网页区域（stage 包住正文和弹窗），正在打开网页时也渲染弹窗', () => {
  assert.match(source, /\.gdep-stage \{[^}]*position: relative/)
  assert.match(source, /h\('div', \{ className: 'gdep-stage' \},\s*body,\s*dialog \? renderDialog\(\) : null\)/)
  const rootReturn = source.slice(source.indexOf("return h('div', { ref: rootRef, className: 'gdep-root'"), source.indexOf("h('div', { className: 'gdep-stage' }"))
  assert.equal(rootReturn.includes('renderDialog()'), false, '弹窗不在根节点，不能盖住工具栏')
  const loadingBranch = source.slice(source.indexOf('} else if (used && snap.mapped) {'), source.indexOf('} else {\n        body = renderEmpty'))
  assert.equal(loadingBranch.includes('renderDialog'), false)
})

test('面板按键跟踪器已删除；失焦/窗口失焦/弹窗/卸载发 release_all；重新连接在忙时也能点', () => {
  assert.equal(source.includes('createPressedTracker'), false)
  assert.equal(source.includes('pressedRef'), false)
  assert.match(source, /const releaseAllPressed = \(\) => \{\s*try \{ live\.releaseAll\(\)/)
  assert.match(source, /useEffect\(\(\) => \(\) => \{\s*releaseAllPressed\(\)/)
  assert.match(source, /const onBlur = \(\) => releaseAllPressed\(\)/)
  assert.match(source, /if \(dialog\?\.id\) releaseAllPressed\(\)/)
  // 输入框失焦的行为见 panel-focus.test.mjs。
  assert.match(source, /const reconnect = async \(\) => \{\s*if \(busyRef\.current\.has\('reconnect'\)\) return/)
  assert.match(source, /disabled: busy === 'reconnect', onClick: reconnect/)
})

test('自动打开：真的运行了 ego 命令才打开，每个会话一次，关掉后不再弹', async () => {
  let controller
  let fetchImpl
  const { api } = loadClient({ fetchImpl: (...args) => fetchImpl(...args) })
  fetchImpl = async (url) => {
    if (String(url).includes('/dsh-ego-panel/tool-use')) {
      return new Response(new ReadableStream({ start(c) { controller = c } }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  let current = 's1'
  const opened = []
  const disposers = []
  const ctx = {
    sidebarRightTabs: { register: () => () => {} },
    slots: { inject: (_n, fn) => { fn(); return () => {} }, register: () => () => {} },
    sidebarRight: { mounted: { subscribe: () => () => {}, getSnapshot: () => current }, openTab: (kind) => { opened.push([current, kind]) } },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
  }
  api.apply(ctx)
  await waitFor(() => controller, { label: 'tool-use stream' })
  const push = (message) => controller.enqueue(new TextEncoder().encode(`${JSON.stringify(message)}\n`))
  await sleep(50)
  assert.deepEqual(opened, [])
  push({ type: 'tool-use', sessionId: 's1', parentSessionId: null, action: 'ego-browser nodejs' })
  await waitFor(() => opened.length === 1, { label: 'first open' })
  assert.deepEqual(opened[0], ['s1', 'dsh-ego-panel'])
  push({ type: 'tool-use', sessionId: 's1', parentSessionId: null, action: 'ego-browser nodejs' })
  await sleep(150)
  assert.equal(opened.length, 1)
  current = 's2'
  push({ type: 'tool-use', sessionId: 'child-2', parentSessionId: 's2', action: 'ego-browser nodejs' })
  await waitFor(() => opened.length === 2, { label: 'subagent opens parent session' })
  for (const d of disposers.reverse()) { if (typeof d === 'function') d() }
})

test('组字完成时有文字但已不能送（inactive 或 viewId 空）要提示；reportInputLost 可触发提示', () => {
  assert.match(source, /else live\.reportInputLost\?\.\(\)/)
  assert.match(source, /function reportInputLost\(\) \{\s*if \(!disposed\) showInputNotice\(TEXT\.inputTargetGone\)/)
  const { api } = loadClient()
  const live = api.__test.createLiveClient('s-lost')
  live.reportInputLost()
  assert.equal(live.getSnapshot().inputNotice, api.__test.TEXT.inputTargetGone)
  live.dispose()
})

test('release_all 卡住时换画面用 AbortController 中止等待，新画面输入不跟着等', async () => {
  let controller
  let releaseSignal = null
  const actionBodies = []
  const { api } = loadClient({
    fetchImpl: async (url, init = {}) => {
      if (String(url).includes('/dsh-ego-panel/events')) {
        return new Response(new ReadableStream({ start(c) { controller = c } }), { status: 200 })
      }
      if (String(url).includes('/dsh-ego-panel/action')) {
        const body = JSON.parse(init.body)
        actionBodies.push(body)
        if (body.action === 'release_all') {
          return await new Promise((resolve, reject) => {
            releaseSignal = init.signal
            init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
          })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(new ReadableStream({ start() {} }), { status: 200 })
    },
  })
  const live = api.__test.createLiveClient('s-release-abort')
  const unsubscribe = live.subscribe(() => {})
  try {
    await waitFor(() => controller, { label: 'stream' })
    const push = (message) => controller.enqueue(new TextEncoder().encode(`${JSON.stringify(message)}\n`))
    push(sessionMessage('inst:1'))
    await waitFor(() => live.getSnapshot().state?.viewId === 'inst:1', { label: 'live v1' })
    live.releaseAll()
    await waitFor(() => actionBodies.some((b) => b.action === 'release_all'), { label: 'release_all sent' })
    assert.ok(releaseSignal && releaseSignal.aborted === false)
    push(stateMessage('inst:2'))
    await waitFor(() => releaseSignal.aborted === true, { label: 'release_all aborted on view change' })
    live.sendInput([{ kind: 'insertText', text: '新画面不等 release_all' }])
    await waitFor(() => actionBodies.some((b) => b.action === 'input' && b.viewId === 'inst:2'), { label: 'new view input not blocked by stuck release_all' })
  } finally { unsubscribe(); live.dispose() }
})

test('忙闲按当前 view 和全局操作算：别的 view 在打开不挡当前页；弹窗按钮不受导航/刷新/历史忙影响', () => {
  assert.match(source, /const viewBusyRef = useRef\(new Map\(\)\)/)
  assert.match(source, /const NAV_BUSY_TAGS = new Set\(\['navigate', 'history', 'reload'\]\)/)
  assert.match(source, /const stateViewId = typeof snap\.state\?\.viewId === 'string' \? snap\.state\.viewId : null\s*\n\s*const globalBusy = globalBusyTag\(\)\s*\n\s*const localViewBusy = viewBusyTag\(stateViewId\)\s*\n\s*const tabBusyState = snap\.state\?\.navigateBusy === true\s*\n\s*const busy = globalBusy \|\| localViewBusy \|\| \(tabBusyState \? 'navigate' : null\)/)
  assert.match(source, /const navBlockedNow = \(\) => globalBusyTag\(\) !== null\s*\n\s*\|\| viewBusyTag\(live\.currentViewId\(\)\) !== null\s*\n\s*\|\| snapRef\.current\?\.state\?\.navigateBusy === true/)
  assert.match(source, /const dialogBlocked = busyRef\.current\.has\('dialog'\) \|\| busyRef\.current\.has\('reconnect'\) \|\| busyRef\.current\.has\('takeover'\) \|\| busyRef\.current\.has\('tab'\)/)
  assert.match(source, /const answerable = !dialogBlocked/)
  assert.match(source, /disabled: !answerable, onClick: \(\) => \{ void answerDialog\(true\) \}/)
  assert.match(source, /const interactive = liveNow && hasFrame && !dialog\n/)
  assert.match(source, /startBusy\('navigate', viewAtStart\)/)
  assert.match(source, /startBusy\('history', viewAtStart\)/)
  assert.match(source, /startBusy\('reload', viewAtStart\)/)
  assert.match(source, /finishBusy\('navigate', viewAtStart\)/)
  assert.match(source, /finishBusy\('history', viewAtStart\)/)
  assert.match(source, /finishBusy\('reload', viewAtStart\)/)
  assert.match(source, /if \(busyRef\.current\.has\('reconnect'\)\) return/)
  assert.match(source, /disabled: !canInteract \|\| busy === 'navigate' \|\| busy === 'history' \|\| busy === 'tab' \|\| busy === 'dialog',/)
  assert.match(source, /disabled: !canReloadNow\(\), onClick: reload/)
  assert.match(source, /\.gdep-overlay \{[^}]*pointer-events: none/)
  assert.match(source, /busyNavigation \? h\('div', \{ className: 'gdep-overlay', role: 'status' \}/)
})

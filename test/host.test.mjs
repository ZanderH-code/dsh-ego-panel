// 宿主 + 工作进程联调：用假 ego-browser（fixtures/fake-ego.mjs，只在 Linux/macOS 跑，Windows 跳过）
// 走真实的回环协议、lib/index.js 和 lib/bridge.mjs。
// 运行：node --test test/host.test.mjs

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { apply, EgoBridge, ROUTES } from '../lib/index.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))
const fakeEgo = path.join(dirname, '..', 'fixtures', 'fake-ego.mjs')
const skip = process.platform === 'win32' ? '假 ego-browser 依赖 shebang，只在 Linux/macOS 跑' : false

// 先写旁边再改名：假 ego 一直在轮询读，直接覆盖写会让它读到半个文件，当成空间全没了。
function writeJsonFile(file, value) {
  // 和假 ego 共用一把锁（见 fake-ego.mjs 的 withLock），免得它把这里刚写的改回去。
  const lock = `${file}.lock`
  for (;;) {
    try { fs.mkdirSync(lock); break } catch (error) {
      if (error?.code !== 'EEXIST') break // 目录已经清掉了，不用再锁
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 1000) fs.rmdirSync(lock) } catch { /* 刚好放开了 */ }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2)
    }
  }
  try {
    const temp = `${file}.test.tmp`
    fs.writeFileSync(temp, JSON.stringify(value, null, 2))
    fs.renameSync(temp, file)
  } finally { try { fs.rmdirSync(lock) } catch { /* 已作废 */ } }
}
// 假 ego 可能正写到一半：最后一个换行之后的半行先不读，下一轮再看。
function readCalls(file) {
  if (!fs.existsSync(file)) return []
  const text = fs.readFileSync(file, 'utf8')
  return text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map((line) => JSON.parse(line))
}
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }
async function waitFor(check, { timeout = 8000, interval = 20, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`)
    await sleep(interval)
  }
}
function dialogIdOf(events) {
  const dialog = [...events.res.messages()].reverse().find((m) => m.type === 'dialog' && m.dialog)?.dialog
  return dialog?.id
}
function latestState(events) {
  return [...events.res.messages()].reverse().find((m) => (m.type === 'state' || m.type === 'session') && (m.state || m.sessionState))?.state || null
}
function fakeRequest(method, url, body = null, extraHeaders = {}) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = { host: '127.0.0.1:41234', ...extraHeaders }
  process.nextTick(() => {
    if (body !== null) req.emit('data', Buffer.from(body, 'utf8'))
    req.emit('end')
  })
  return req
}
function fakeResponse() {
  const res = new EventEmitter()
  res.statusCode = null
  res.chunks = []
  res.ended = false
  res.writeHead = (status) => { res.statusCode = status; return res }
  res.write = (chunk) => { res.chunks.push(String(chunk)); return true }
  res.end = (chunk) => {
    if (chunk !== undefined) res.chunks.push(String(chunk))
    if (!res.ended) { res.ended = true; res.emit('end'); res.emit('close') }
    return res
  }
  res.text = () => res.chunks.join('')
  res.json = () => JSON.parse(res.text())
  res.messages = () => res.text().split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line))
  return res
}

function createHost(root, overrides = {}) {
  const dataDir = path.join(root, 'data')
  const spacesFile = path.join(root, 'spaces.json')
  const logFile = path.join(root, 'calls.log')
  if (!fs.existsSync(spacesFile)) {
    fs.writeFileSync(spacesFile, JSON.stringify({
      spaces: [{ id: 7, name: 'trip', ownership: 'agent' }],
      tabs: { 7: [{ label: 'p1', title: 'Flights', url: 'http://example.test/', active: true }] },
    }, null, 2))
  }
  const envKeys = ['WORKBENCH_EGO_PANEL_DATA_DIR', 'EGO_BROWSER_PATH', 'FAKE_EGO_SPACES', 'FAKE_EGO_LOG', 'FAKE_EGO_ERROR', 'FAKE_EGO_LIST_FAIL_FILE', 'FAKE_EGO_LIST_FAIL_TEXT']
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]))
  process.env.WORKBENCH_EGO_PANEL_DATA_DIR = dataDir
  process.env.EGO_BROWSER_PATH = overrides.cli === undefined ? fakeEgo : overrides.cli
  process.env.FAKE_EGO_SPACES = spacesFile
  process.env.FAKE_EGO_LOG = logFile
  if (overrides.error) process.env.FAKE_EGO_ERROR = overrides.error
  else delete process.env.FAKE_EGO_ERROR
  for (const key of ['FAKE_EGO_LIST_FAIL_FILE', 'FAKE_EGO_LIST_FAIL_TEXT']) delete process.env[key]

  const routes = new Map()
  const listeners = []
  const disposers = []
  const logs = []
  const logger = {
    info: (...a) => logs.push(a.join(' ')),
    warn: (...a) => logs.push(a.join(' ')),
    debug: (...a) => logs.push(a.join(' ')),
  }
  const ctx = {
    logger,
    webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    on(name, fn) { listeners.push({ name, fn }); return () => {} },
    get() { return undefined },
  }
  apply(ctx, overrides.config || {})
  const toolExecute = listeners.find((item) => item.name === 'tools/execute')?.fn

  function openEvents(sessionId) {
    const req = fakeRequest('GET', `${ROUTES.events}?session=${encodeURIComponent(sessionId)}`)
    const res = fakeResponse()
    routes.get(ROUTES.events).handler(req, res)
    return { req, res, close: () => req.emit('close') }
  }
  function openToolUse(res = fakeResponse()) {
    const req = fakeRequest('GET', ROUTES.toolUse)
    routes.get(ROUTES.toolUse).handler(req, res)
    return { req, res, close: () => req.emit('close') }
  }
  async function postAction(payload, headers = {}) {
    const req = fakeRequest('POST', ROUTES.action, JSON.stringify(payload), headers)
    const res = fakeResponse()
    routes.get(ROUTES.action).handler(req, res)
    await waitFor(() => res.ended, { label: 'action response' })
    return { status: res.statusCode, body: res.json() }
  }
  function calls() { return readCalls(logFile) }
  function readSpaces() { return JSON.parse(fs.readFileSync(spacesFile, 'utf8')) }
  function writeSpaces(value) { writeJsonFile(spacesFile, value) }
  function runTool(command, { sessionId = 's1', parentSessionId = null, origin = undefined, output = '[7 "trip" ready: p1 "Flights"]', during = null, extraArgs = {} } = {}) {
    const header = {}
    if (parentSessionId) header.parentSession = parentSessionId
    if (origin !== undefined) header.origin = origin
    const exec = { name: 'pwsh', arguments: { command, description: '测试', ...extraArgs }, agent: { id: sessionId, session: { header } } }
    return toolExecute(exec, async () => {
      if (during) await during()
      return { isError: false, content: [{ type: 'text', text: output }], value: { stdout: { text: output } } }
    })
  }
  async function dispose() {
    for (const fn of disposers) { try { fn() } catch { /* ignore */ } }
    let pids = []
    try { pids = [...new Set(calls().map((entry) => entry.pid).filter((pid) => Number.isInteger(pid)))] } catch { pids = [] }
    if (pids.length > 0) {
      const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
      await waitFor(() => pids.every((pid) => !alive(pid)), { timeout: 3000, label: '测试辅助进程退出' }).catch(() => {})
    }
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key]
      else process.env[key] = previousEnv[key]
    }
  }
  return { ctx, routes, openEvents, openToolUse, postAction, calls, readSpaces, writeSpaces, runTool, dispose, dataDir, spacesFile, logFile, logs }
}
function tempRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ego-panel-host-')) }
async function liveSession(host, sessionId, space = 'trip', output = '[7 "trip" ready: p1 "Flights"]') {
  const events = host.openEvents(sessionId)
  await host.runTool(`ego-browser nodejs -e "await useTaskSpace('${space}')"`, { sessionId, output })
  const state = await waitFor(() => {
    const s = latestState(events)
    return s && s.viewId && s.selected === 'p1' ? s : null
  }, { label: 'live state' })
  // 正常页等一下首帧开始（探测已完成）；卡住的页不等，直接返回。
  await waitFor(() => { const s = latestState(events); return s && s.streaming === true }, { timeout: 1500, label: 'live streaming' }).catch(() => {})
  return { events, state, viewId: state.viewId }
}

test('三条本机路由都是精确路径且没有 anonymous；跨源 POST 被拒', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  try {
    assert.deepEqual([...host.routes.keys()].sort(), ['/dsh-ego-panel/action', '/dsh-ego-panel/events', '/dsh-ego-panel/tool-use'])
    for (const route of host.routes.values()) {
      assert.equal(route.kind, 'exact')
      assert.notEqual(route.auth, 'anonymous')
    }
    const cross = await host.postAction({ sessionId: 'x', action: 'reconnect' }, { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' })
    assert.equal(cross.status, 403)
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('没用过浏览器的会话打开面板不启动 ego；普通命令也不触发', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const stream = host.openEvents('never-used')
  try {
    await waitFor(() => stream.res.messages().some((m) => m.type === 'session' && m.used === false), { label: 'unused snapshot' })
    await host.runTool('echo "ego-browser nodejs"', { sessionId: 'never-used', output: 'ego-browser nodejs' })
    await host.runTool('echo hi', { sessionId: 'never-used', output: 'hi' })
    await sleep(200)
    assert.equal(host.calls().filter((call) => call.kind === 'start').length, 0)
  } finally { stream.close(); await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('识别命令里的空间：面板自动打开，画面帧和状态带同一个 viewId；切标签生成新 view，刷新不变', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  host.writeSpaces(spaces)
  const events = host.openEvents('s1')
  const usage = host.openToolUse()
  try {
    await host.runTool(`ego-browser nodejs -e "await useTaskSpace('trip')"`, { sessionId: 's1' })
    const state = await waitFor(() => latestState(events), { label: 'state' })
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === state.viewId), { label: 'frame with viewId' })
    assert.ok(usage.res.messages().some((m) => m.type === 'tool-use' && m.sessionId === 's1'))
    const sw = await host.postAction({ sessionId: 's1', action: 'command', command: 'select_tab', args: { label: 'p2' } })
    assert.equal(sw.status, 200, JSON.stringify(sw.body))
    const nextState = await waitFor(() => {
      const s = latestState(events)
      return s && s.selected === 'p2' ? s : null
    }, { label: 'p2 view' })
    assert.notEqual(nextState.viewId, state.viewId, '切标签生成新 viewId')
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === nextState.viewId), { label: 'p2 frame' })
    const reload = await host.postAction({ sessionId: 's1', action: 'reload' })
    assert.equal(reload.status, 200)
    await sleep(100)
    assert.equal(latestState(events).viewId, nextState.viewId, '同一标签刷新不换 view')
  } finally { usage.close(); events.close(); await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('输入：viewId 不对整批不送且回 incomplete；正确 viewId 一批送出', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  try {
    const { events, viewId } = await liveSession(host, 's-input')
    const bad = await host.postAction({ sessionId: 's-input', action: 'input', viewId: `${viewId}x`, events: [{ kind: 'insertText', text: '不对的 view' }] })
    assert.equal(bad.status, 200)
    assert.deepEqual(bad.body, { ok: false, incomplete: true })
    assert.equal(host.calls().some((c) => c.kind === 'cdp' && c.params?.text === '不对的 view'), false)
    const ok = await host.postAction({ sessionId: 's-input', action: 'input', viewId, events: [{ kind: 'insertText', text: '正确的 view' }] })
    assert.equal(ok.status, 200)
    assert.deepEqual(ok.body, { ok: true })
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.method === 'Input.insertText' && c.params?.text === '正确的 view').length, 1)
    assert.equal(events.res.messages().some((m) => m.type === 'log' && m.message.includes('正确的 view')), false)
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('A 空间卡住、切到 B 空间：B 立即能输入，不被 A 的在等请求拖住', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.spaces.push({ id: 9, name: 'other', ownership: 'agent' })
  spaces.tabs['9'] = [{ label: 'p1', title: 'Other', url: 'http://x/other', active: true }]
  host.writeSpaces(spaces)
  const events = host.openEvents('s-stuck')
  try {
    await host.runTool(`ego-browser nodejs -e "await useTaskSpace('trip')"`, { sessionId: 's-stuck' })
    const vA = await waitFor(() => latestState(events)?.viewId, { label: 'A view' })
    const stuck = host.postAction({ sessionId: 's-stuck', action: 'input', viewId: vA, events: [{ kind: 'insertText', text: 'WAIT_INPUT' }] })
    await waitFor(() => host.calls().some((c) => c.kind === 'cdp' && c.params?.text === 'WAIT_INPUT'), { label: 'A stuck' })
    await host.runTool(`ego-browser nodejs -e "await useTaskSpace('other')"`, { sessionId: 's-stuck', output: '[9 "other" ready: p1 "Other"]' })
    const stateB = await waitFor(() => { const s = latestState(events); return s && s.spaceName === 'other' && s.viewId ? s : null }, { label: 'B view' })
    const t0 = Date.now()
    const toB = await host.postAction({ sessionId: 's-stuck', action: 'input', viewId: stateB.viewId, events: [{ kind: 'insertText', text: 'to-B' }] })
    assert.equal(toB.status, 200)
    assert.deepEqual(toB.body, { ok: true })
    assert.ok(Date.now() - t0 < 1000, 'B 输入不被 A 卡住')
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.params?.text === 'to-B').length, 1)
    const spacesNow = host.readSpaces()
    spacesNow.releaseStuckInput = true
    host.writeSpaces(spacesNow)
    const stuckReply = await stuck
    assert.equal(stuckReply.status, 200)
  } finally { events.close(); await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('在途输入时切到新标签（自动切新标签）：旧批停止，不送到新标签；新 view 输入正常', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  try {
    const { events, viewId } = await liveSession(host, 's-switch')
    const pending = host.postAction({
      sessionId: 's-switch', action: 'input', viewId,
      events: [{ kind: 'insertText', text: 'WAIT_INPUT' }, { kind: 'insertText', text: 'after-switch' }],
    })
    await waitFor(() => host.calls().some((c) => c.kind === 'cdp' && c.params?.text === 'WAIT_INPUT'), { label: 'first event in flight' })
    const spaces = host.readSpaces()
    spaces.tabs['7'].push({ label: 'p2', title: 'New', url: 'http://x/new', active: true })
    host.writeSpaces(spaces)
    const state2 = await waitFor(() => { const s = latestState(events); return s && s.viewId && s.viewId !== viewId ? s : null }, { timeout: 5000, label: 'new tab view' })
    assert.equal(state2.selected, 'p2')
    const s2 = host.readSpaces()
    s2.releaseStuckInput = true
    host.writeSpaces(s2)
    const reply = await pending
    assert.deepEqual(reply.body, { ok: false, incomplete: true })
    assert.equal(host.calls().some((c) => c.kind === 'cdp' && c.params?.text === 'after-switch'), false, '旧批剩下的不送新标签')
    const next = await host.postAction({ sessionId: 's-switch', action: 'input', viewId: state2.viewId, events: [{ kind: 'insertText', text: 'on-new' }] })
    assert.deepEqual(next.body, { ok: true })
    const inserts = host.calls().filter((c) => c.kind === 'cdp' && c.method === 'Input.insertText' && c.params?.text === 'on-new')
    assert.equal(inserts.length, 1)
    assert.equal(inserts[0].label, 'p2')
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('点击已送到但报错：网页只收到一次，不重发', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.dialogs = { 7: { type: 'confirm', message: '只点一次', trigger: 'mouseUp' } }
  host.writeSpaces(spaces)
  try {
    const { events, viewId } = await liveSession(host, 's-click')
    const reply = await host.postAction({
      sessionId: 's-click', action: 'input', viewId,
      events: [
        { kind: 'mouseDown', x: 10, y: 10, button: 'left', buttons: 1, clickCount: 1 },
        { kind: 'mouseUp', x: 10, y: 10, button: 'left', buttons: 0, clickCount: 1 },
      ],
    })
    assert.deepEqual(reply.body, { ok: true }, '最后一下点击已送出并由它触发弹窗')
    await waitFor(() => events.res.messages().some((m) => m.type === 'dialog' && m.dialog?.type === 'confirm'), { label: 'dialog shown' })
    await sleep(200)
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mouseReleased').length, 1)
    assert.equal(host.calls().filter((c) => c.kind === 'dialogShown').length, 1, '网页只触发一次弹窗')
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('工作进程负责松开按键：切标签给原网页松开一次；release_all 只松一次；正常松开删记录', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  host.writeSpaces(spaces)
  try {
    const { events, viewId } = await liveSession(host, 's-release')
    const keyDown = { kind: 'keyDown', key: 'a', code: 'KeyA', keyCode: 65, location: 0, text: 'a' }
    assert.deepEqual((await host.postAction({ sessionId: 's-release', action: 'input', viewId, events: [keyDown] })).body, { ok: true })
    const sw = await host.postAction({ sessionId: 's-release', action: 'command', command: 'select_tab', args: { label: 'p2' } })
    assert.equal(sw.status, 200)
    await waitFor(() => host.calls().filter((c) => c.kind === 'cdp' && c.method === 'Input.dispatchKeyEvent' && c.params?.type === 'keyUp').length === 1, { label: 'old page keyUp on switch' })
    const ups = host.calls().filter((c) => c.kind === 'cdp' && c.method === 'Input.dispatchKeyEvent' && c.params?.type === 'keyUp')
    assert.equal(ups[0].label, 'p1', '松开发给原标签')
    const v2 = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p2' ? s.viewId : null }, { label: 'p2 view' })
    assert.deepEqual((await host.postAction({ sessionId: 's-release', action: 'release_all' })).body, { ok: true })
    await sleep(100)
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.method === 'Input.dispatchKeyEvent' && c.params?.type === 'keyUp').length, 1, '没有记录不再发')
    assert.deepEqual((await host.postAction({ sessionId: 's-release', action: 'input', viewId: v2, events: [keyDown] })).body, { ok: true })
    assert.deepEqual((await host.postAction({ sessionId: 's-release', action: 'input', viewId: v2, events: [{ kind: 'keyUp', key: 'a', code: 'KeyA', keyCode: 65 }] })).body, { ok: true })
    const afterNormal = host.calls().filter((c) => c.kind === 'cdp' && c.method === 'Input.dispatchKeyEvent' && c.params?.type === 'keyUp')
    assert.equal(afterNormal.length, 2)
    assert.equal(afterNormal[1].label, 'p2')
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('失焦时还有排队输入：release_all 排在输入队列末尾，原网页最后收到的是松开', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  try {
    const { events, viewId } = await liveSession(host, 's-order')
    assert.deepEqual((await host.postAction({ sessionId: 's-order', action: 'input', viewId, events: [{ kind: 'keyDown', key: 'a', code: 'KeyA', keyCode: 65, text: 'a' }] })).body, { ok: true })
    const slow = host.postAction({ sessionId: 's-order', action: 'input', viewId, events: [{ kind: 'insertText', text: 'SLOW:order' }] })
    await waitFor(() => host.calls().some((c) => c.kind === 'cdp' && c.params?.text === 'SLOW:order'), { label: 'slow input started' })
    const release = host.postAction({ sessionId: 's-order', action: 'release_all' })
    const [slowReply, releaseReply] = await Promise.all([slow, release])
    assert.deepEqual(slowReply.body, { ok: true })
    assert.equal(releaseReply.status, 200)
    const calls = host.calls()
    const slowIndex = calls.map((c, i) => (c.kind === 'cdp' && c.params?.text === 'SLOW:order' ? i : -1)).filter((i) => i >= 0).pop()
    const keyUpIndex = calls.findIndex((c) => c.kind === 'cdp' && c.method === 'Input.dispatchKeyEvent' && c.params?.type === 'keyUp')
    assert.ok(slowIndex >= 0 && keyUpIndex > slowIndex, 'release_all 不能插到排队输入前面')
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('弹窗中切标签：原页按下先记着，弹窗关掉后原页收到一次松开，不送给新标签', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  spaces.dialogs = { 7: { type: 'alert', message: '弹窗中切标签', trigger: 'keyDown', autoCloseMs: 250 } }
  host.writeSpaces(spaces)
  try {
    const { events, viewId } = await liveSession(host, 's-dialog-switch')
    const input = await host.postAction({ sessionId: 's-dialog-switch', action: 'input', viewId, events: [{ kind: 'keyDown', key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' }] })
    assert.deepEqual(input.body, { ok: true })
    await waitFor(() => events.res.messages().some((m) => m.type === 'dialog' && m.dialog?.message === '弹窗中切标签'), { label: 'dialog' })
    const sw = await host.postAction({ sessionId: 's-dialog-switch', action: 'command', command: 'select_tab', args: { label: 'p2' } })
    assert.equal(sw.status, 200, JSON.stringify(sw.body))
    await waitFor(() => host.calls().filter((c) => c.kind === 'cdp' && c.method === 'Input.dispatchKeyEvent' && c.params?.type === 'keyUp').length === 1, { timeout: 3000, label: 'keyUp to original page after dialog closes' })
    const ups = host.calls().filter((c) => c.kind === 'cdp' && c.method === 'Input.dispatchKeyEvent' && c.params?.type === 'keyUp')
    assert.equal(ups[0].label, 'p1', '松开送原标签 p1，不送新标签')
    await sleep(600)
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.method === 'Input.dispatchKeyEvent' && c.params?.type === 'keyUp').length, 1, '只送一次')
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('弹窗打开时松开留到弹窗关掉再送；cannot run while is open 也不算送到，不丢记录', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.dialogs = { 7: { type: 'alert', message: '挡一下', trigger: 'keyDown' } }
  host.writeSpaces(spaces)
  try {
    const { events, viewId } = await liveSession(host, 's-dialog-release')
    const down = { kind: 'keyDown', key: 'Enter', code: 'Enter', keyCode: 13, location: 0, text: '\r' }
    const first = await host.postAction({ sessionId: 's-dialog-release', action: 'input', viewId, events: [down, { kind: 'keyUp', key: 'Enter', code: 'Enter', keyCode: 13 }, { kind: 'mouseMove', x: 2, y: 2, buttons: 0 }] })
    assert.deepEqual(first.body, { ok: true }, '回车触发弹窗后只剩松开，算成功')
    await waitFor(() => events.res.messages().some((m) => m.type === 'dialog' && m.dialog?.message === '挡一下'), { label: 'dialog' })
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.params?.type === 'keyUp').length, 0, '弹窗开着不发 keyUp')
    await host.postAction({ sessionId: 's-dialog-release', action: 'release_all' })
    await sleep(60)
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.params?.type === 'keyUp').length, 0, 'release_all 等弹窗关掉')
    const accept = await host.postAction({ sessionId: 's-dialog-release', action: 'command', command: 'accept_dialog', args: { dialogId: dialogIdOf(events) } })
    assert.equal(accept.status, 200, JSON.stringify(accept.body))
    await waitFor(() => host.calls().filter((c) => c.kind === 'cdp' && c.params?.type === 'keyUp').length === 1, { label: 'keyUp after dialog closed' })
    await host.postAction({ sessionId: 's-dialog-release', action: 'release_all' })
    await sleep(100)
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.params?.type === 'keyUp').length, 1, '松开只送一次')
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('弹窗编号全局唯一并绑定原 view；两个空间各有第 1 个弹窗，A 的迟到确认不影响 B', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.spaces.push({ id: 9, name: 'other', ownership: 'agent' })
  spaces.tabs['9'] = [{ label: 'p1', title: 'Other', url: 'http://x/other', active: true }]
  spaces.dialogs = {
    7: { type: 'confirm', message: 'A 弹窗', trigger: 'keyDown' },
    9: { type: 'prompt', message: 'B 弹窗', defaultPrompt: '', trigger: 'keyDown' },
  }
  host.writeSpaces(spaces)
  const eventsA = host.openEvents('s-dialog-a')
  const eventsB = host.openEvents('s-dialog-b')
  try {
    await host.runTool(`ego-browser nodejs -e "await useTaskSpace('trip')"`, { sessionId: 's-dialog-a' })
    const vA = await waitFor(() => latestState(eventsA)?.viewId, { label: 'A view' })
    await host.runTool(`ego-browser nodejs -e "await useTaskSpace('other')"`, { sessionId: 's-dialog-b', output: '[9 "other" ready: p1 "Other"]' })
    const vB = await waitFor(() => latestState(eventsB)?.viewId, { label: 'B view' })
    await waitFor(() => latestState(eventsA)?.streaming === true, { label: 'A streaming' })
    await waitFor(() => latestState(eventsB)?.streaming === true, { label: 'B streaming' })
    const key = [{ kind: 'keyDown', key: 'Enter', code: 'Enter', keyCode: 13, location: 0, text: '\r' }]
    await host.postAction({ sessionId: 's-dialog-a', action: 'input', viewId: vA, events: key })
    await host.postAction({ sessionId: 's-dialog-b', action: 'input', viewId: vB, events: key })
    const idA = await waitFor(() => dialogIdOf(eventsA), { label: 'A dialog id' })
    const idB = await waitFor(() => dialogIdOf(eventsB), { label: 'B dialog id' })
    assert.ok(idA.startsWith(`${vA}:d`), '弹窗编号带原 viewId')
    assert.ok(idB.startsWith(`${vB}:d`))
    assert.notEqual(idA, idB, '两个工作进程第 1 个弹窗编号不重复')
    // A 的迟到确认误送到 B 会话：编号不匹配，B 的弹窗不受影响。
    const wrong = await host.postAction({ sessionId: 's-dialog-b', action: 'command', command: 'accept_dialog', args: { dialogId: idA, promptText: '不应填到 B' } })
    assert.equal(wrong.status, 500)
    assert.equal(wrong.body.code, 'stale_dialog')
    assert.equal(latestState(eventsB) !== null, true)
    assert.ok(eventsB.res.messages().some((m) => m.type === 'dialog' && m.dialog?.id === idB), 'B 弹窗还在')
    assert.ok(eventsA.res.messages().some((m) => m.type === 'dialog' && m.dialog?.id === idA), 'A 弹窗还在')
    const acceptB = await host.postAction({ sessionId: 's-dialog-b', action: 'command', command: 'accept_dialog', args: { dialogId: idB, promptText: 'b-ok' } })
    assert.equal(acceptB.status, 200, JSON.stringify(acceptB.body))
    await waitFor(() => eventsB.res.messages().some((m) => m.type === 'dialog' && m.dialog === null), { label: 'B cleared' })
    assert.ok(!host.calls().some((c) => c.kind === 'acceptDialog' && c.text === '不应填到 B'))
  } finally { eventsA.close(); eventsB.close(); await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('重连后旧确认不清新弹窗：新工作进程（后接上）按 info 不返回处理，旧编号无效、不误关、能切走', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  spaces.dialogs = { 7: { type: 'alert', message: '重连弹窗', trigger: 'keyDown' } }
  host.writeSpaces(spaces)
  try {
    const { events, viewId: v1 } = await liveSession(host, 's-reconnect-dialog')
    const key = [{ kind: 'keyDown', key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' }]
    await host.postAction({ sessionId: 's-reconnect-dialog', action: 'input', viewId: v1, events: key })
    const oldId = await waitFor(() => dialogIdOf(events), { label: 'old dialog' })
    const re = await host.postAction({ sessionId: 's-reconnect-dialog', action: 'reconnect' })
    assert.equal(re.status, 200)
    const v2 = await waitFor(() => { const s = latestState(events); return s && s.viewId && s.viewId !== v1 ? s.viewId : null }, { label: 'new view after reconnect' })
    assert.notEqual(v2.split(':')[0], v1.split(':')[0], '工作进程重连后是新实例')
    await sleep(500)
    // 后接上的新主进程没测过；按假 ego 的“后接上 info 不返回”，不要求直接显示新弹窗。
    const stale = await host.postAction({ sessionId: 's-reconnect-dialog', action: 'command', command: 'accept_dialog', args: { dialogId: oldId } })
    assert.equal(stale.status, 500)
    assert.equal(stale.body.code, 'stale_dialog')
    assert.equal(host.calls().filter((c) => c.kind === 'acceptDialog' || c.kind === 'dismissDialog').length, 0, '旧编号不能误确认或误关新弹窗')
    assert.ok(host.readSpaces().openDialogs?.['7:p1'], '新弹窗仍开着')
    const sw = await host.postAction({ sessionId: 's-reconnect-dialog', action: 'command', command: 'select_tab', args: { label: 'p2' } })
    assert.equal(sw.status, 200, JSON.stringify(sw.body))
    const p2State = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p2' && s.viewId !== v2 ? s : null }, { timeout: 3000, label: 'switch away after reconnect dialog' })
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === p2State.viewId), { timeout: 3000, label: 'p2 frame after switch away' })
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('同一弹窗编号同时只处理一次：一个成功，另一个回 dialog_busy，原生方法只调用一次', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.dialogs = { 7: { type: 'alert', message: '编号弹窗', trigger: 'keyDown', delayMs: 200 } }
  host.writeSpaces(spaces)
  try {
    const { events, viewId } = await liveSession(host, 's-busy')
    await host.postAction({ sessionId: 's-busy', action: 'input', viewId, events: [{ kind: 'keyDown', key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' }] })
    const id = await waitFor(() => dialogIdOf(events), { label: 'dialog id' })
    const stale = await host.postAction({ sessionId: 's-busy', action: 'command', command: 'accept_dialog', args: { dialogId: `${id}-old` } })
    assert.equal(stale.status, 500)
    assert.equal(stale.body.code, 'stale_dialog')
    const first = host.postAction({ sessionId: 's-busy', action: 'command', command: 'accept_dialog', args: { dialogId: id } })
    const second = host.postAction({ sessionId: 's-busy', action: 'command', command: 'accept_dialog', args: { dialogId: id } })
    const results = await Promise.all([first, second])
    assert.equal(results.filter((r) => r.status === 200).length, 1)
    assert.equal(results.filter((r) => r.status === 500 && r.body.code === 'dialog_busy').length, 1)
    assert.equal(host.calls().filter((c) => c.kind === 'acceptDialog').length, 1)
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('连续弹窗：回车 → confirm → 确定 → alert → 确定，网页最终正好收到一次 keyUp', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.dialogs = { 7: { type: 'confirm', message: '确定删除？', trigger: 'keyDown', second: { type: 'alert', message: '已删除', settleDelayMs: 0 } } }
  host.writeSpaces(spaces)
  try {
    const { events, viewId } = await liveSession(host, 's-chain')
    const input = await host.postAction({
      sessionId: 's-chain', action: 'input', viewId,
      events: [{ kind: 'keyDown', key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' }, { kind: 'keyUp', key: 'Enter', code: 'Enter', keyCode: 13 }],
    })
    assert.deepEqual(input.body, { ok: true }, '回车触发弹窗后只剩松开，算成功')
    await waitFor(() => events.res.messages().some((m) => m.type === 'dialog' && m.dialog?.message === '确定删除？'), { label: 'confirm shown' })
    const firstId = dialogIdOf(events)
    const first = await host.postAction({ sessionId: 's-chain', action: 'command', command: 'accept_dialog', args: { dialogId: firstId } })
    assert.equal(first.status, 200, JSON.stringify(first.body))
    await waitFor(() => events.res.messages().some((m) => m.type === 'dialog' && m.dialog?.message === '已删除'), { label: 'alert shown' })
    const secondId = await waitFor(() => {
      const list = [...events.res.messages()].reverse().filter((m) => m.type === 'dialog' && m.dialog)
      const d = list[0]?.dialog
      return d?.message === '已删除' ? d.id : null
    }, { label: 'alert id' })
    const second = await host.postAction({ sessionId: 's-chain', action: 'command', command: 'accept_dialog', args: { dialogId: secondId } })
    assert.equal(second.status, 200, JSON.stringify(second.body))
    await waitFor(() => events.res.messages().some((m) => m.type === 'dialog' && m.dialog === null), { label: 'closed' })
    await sleep(300)
    const ups = host.calls().filter((c) => c.kind === 'cdp' && c.method === 'Input.dispatchKeyEvent' && c.params?.type === 'keyUp')
    assert.equal(ups.length, 1, '网页正好收到一次 keyUp')
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('交还规则（更正27第8条）：完全认不出、含变量、认出的名字有当前空间都交还；明确全是别的空间才不交还', { skip }, async () => {
  const cases = [
    [`ego-browser nodejs -e "await listTaskSpaces()"`, '[7 "trip" ready]', 1, '完全认不出'],
    [`ego-browser nodejs -e "await useTaskSpace(nameVar)"`, '[7 "trip" ready]', 1, '只有变量'],
    [`ego-browser nodejs -e "useTaskSpace('other'); useTaskSpace(nameVar)"`, '[7 "trip" ready]', 1, '认出的别的名字+变量'],
    [`ego-browser nodejs -e "useTaskSpace('trip'); useTaskSpace('other')"`, '[7 "trip" ready]', 1, '多个名字里有当前空间'],
    [`ego-browser nodejs -e "useTaskSpace('other'); useTaskSpace('third')"`, '[7 "trip" ready]', 0, '明确全是别的空间'],
  ]
  for (const [command, output, expected, label] of cases) {
    const root = tempRoot()
    const host = createHost(root)
    const spaces = host.readSpaces()
    spaces.spaces.push({ id: 9, name: 'other', ownership: 'agent' }, { id: 10, name: 'third', ownership: 'agent' })
    spaces.tabs['9'] = [{ label: 'p1', title: 'Other', url: 'http://x/other', active: true }]
    spaces.tabs['10'] = [{ label: 'p1', title: 'Third', url: 'http://x/third', active: true }]
    host.writeSpaces(spaces)
    const events = host.openEvents('s-handoff')
    try {
      await host.runTool(`ego-browser nodejs -e "await useTaskSpace('trip')"`, { sessionId: 's-handoff' })
      await waitFor(() => latestState(events)?.viewId, { label: 'trip live' })
      assert.equal((await host.postAction({ sessionId: 's-handoff', action: 'take_over' })).status, 200)
      await host.runTool(command, { sessionId: 's-handoff', output })
      const count = host.calls().filter((c) => c.kind === 'handOff').length
      assert.equal(count, expected, label)
    } finally { events.close(); await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
  }
})

test('最后一个订阅者离开：先等慢速在途输入送完，再全部松开，再停；没进展才按注入时限停', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root, { config: { reclaimTimeoutMs: 250, reclaimGraceMs: 0 } })
  try {
    const { events, viewId } = await liveSession(host, 's-reclaim')
    assert.deepEqual((await host.postAction({ sessionId: 's-reclaim', action: 'input', viewId, events: [{ kind: 'keyDown', key: 'a', code: 'KeyA', keyCode: 65, text: 'a' }] })).body, { ok: true })
    const slow = host.postAction({
      sessionId: 's-reclaim', action: 'input', viewId,
      events: [0, 1, 2, 3].map((i) => ({ kind: 'insertText', text: `SLOW:${i}` })),
    })
    await waitFor(() => host.calls().some((c) => c.kind === 'cdp' && c.params?.text === 'SLOW:0'), { label: 'slow started' })
    events.close()
    const reply = await slow
    assert.deepEqual(reply.body, { ok: true }, '慢速长输入一直有进展，要送完才停')
    await waitFor(() => host.calls().filter((c) => c.kind === 'cdp' && c.method === 'Input.dispatchKeyEvent' && c.params?.type === 'keyUp').length === 1, { timeout: 3000, label: 'release after slow input' })
    const calls = host.calls()
    const lastSlow = calls.map((c, i) => (c.kind === 'cdp' && c.params?.text === 'SLOW:3' ? i : -1)).filter((i) => i >= 0).pop()
    const keyUp = calls.findIndex((c) => c.kind === 'cdp' && c.method === 'Input.dispatchKeyEvent' && c.params?.type === 'keyUp')
    assert.ok(lastSlow >= 0 && keyUp > lastSlow, '先送完在途输入再松开按键')
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('最后一个订阅者离开期间重新打开：取消回收，原工作进程继续可用', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root, { config: { reclaimTimeoutMs: 150, reclaimGraceMs: 0 } })
  try {
    const { events, viewId } = await liveSession(host, 's-reopen')
    events.close()
    const events2 = host.openEvents('s-reopen')
    await sleep(450)
    const state = await waitFor(() => latestState(events2), { label: 'reopened state' })
    assert.equal(state.viewId, viewId)
    const reply = await host.postAction({ sessionId: 's-reopen', action: 'input', viewId, events: [{ kind: 'insertText', text: 'still-alive' }] })
    assert.deepEqual(reply.body, { ok: true })
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.params?.text === 'still-alive').length, 1)
    events2.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('令牌不在命令行：-e 只带临时配置路径，工作进程读完删除；日志和错误不含按键/粘贴正文', { skip }, async () => {
  if (process.platform !== 'linux') return
  const root = tempRoot()
  const tmp = path.join(root, 'tmp')
  fs.mkdirSync(tmp)
  const oldTmp = process.env.TMPDIR
  process.env.TMPDIR = tmp
  const host = createHost(root)
  try {
    const { events, viewId } = await liveSession(host, 's-token')
    const start = host.calls().find((c) => c.kind === 'start')
    assert.ok(start?.pid)
    const cmdline = fs.readFileSync(`/proc/${start.pid}/cmdline`, 'utf8')
    assert.match(cmdline, /__DSH_EGO_BRIDGE_FILE__/)
    assert.equal(cmdline.includes('__DSH_EGO_BRIDGE__='), false)
    assert.equal(/"token"\s*:/.test(cmdline), false, '命令行里不能有令牌')
    await waitFor(() => fs.readdirSync(tmp).filter((name) => name.startsWith('dsh-ego-')).length === 0, { timeout: 3000, label: '临时配置和辅助子进程临时目录删净' })
    const leftoversOk = fs.readdirSync(tmp).filter((name) => name.startsWith('dsh-ego-'))
    assert.deepEqual(leftoversOk, [], '工作进程读完就删配置文件和空的临时目录')
    const spaces = host.readSpaces()
    spaces.dialogs = { 7: { type: 'alert', message: '错误', trigger: 'keyDown' } }
    host.writeSpaces(spaces)
    const marker = 'PASTE_MARKER_123'
    const reply = await host.postAction({
      sessionId: 's-token', action: 'input', viewId,
      events: [{ kind: 'insertText', text: marker }, { kind: 'insertText', text: 'FAIL_INPUT' }],
    })
    assert.deepEqual(reply.body, { ok: false, incomplete: true })
    assert.equal(JSON.stringify(reply.body).includes(marker), false)
    assert.equal(host.logs.join('\n').includes(marker), false)
    assert.equal(events.res.messages().some((m) => m.type === 'log' && m.message.includes(marker)), false)
  } finally {
    await host.dispose()
    if (oldTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTmp
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('启动失败也会清掉临时配置；旧规则的目标查找/重发/逐事件回执已删除', { skip }, async () => {
  const root = tempRoot()
  const tmp = path.join(root, 'tmp')
  fs.mkdirSync(tmp)
  const oldTmp = process.env.TMPDIR
  process.env.TMPDIR = tmp
  const bad = path.join(root, 'bad-ego')
  fs.writeFileSync(bad, '#!/bin/sh\nexit 3\n')
  fs.chmodSync(bad, 0o755)
  const host = createHost(root, { cli: bad })
  const events = host.openEvents('s-bad')
  try {
    await host.runTool(`ego-browser nodejs -e "await useTaskSpace('trip')"`, { sessionId: 's-bad' })
    await waitFor(() => events.res.messages().some((m) => m.type === 'status' && m.phase === 'error'), { timeout: 5000, label: 'start failed' })
    const leftovers = fs.readdirSync(tmp).filter((name) => name.startsWith('dsh-ego-'))
    assert.deepEqual(leftovers, [], '启动失败后临时配置目录也要删掉')
  } finally {
    events.close(); await host.dispose()
    if (oldTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTmp
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
  assert.equal(sourceIncludesIndex('findByTarget'), false)
  assert.equal(sourceIncludesIndex('deliveredEvents'), false)
})

function sourceIncludesIndex(needle) {
  const file = path.join(dirname, '..', 'lib', 'index.js')
  return fs.readFileSync(file, 'utf8').includes(needle)
}

test('对已打开的弹窗收不到确认：任务超时取消、hand_off 不晚到', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root, { config: { handOffTimeoutMs: 180 } })
  const events = host.openEvents('s-handoff-cancel')
  try {
    await host.runTool(`ego-browser nodejs -e "await useTaskSpace('trip')"`, { sessionId: 's-handoff-cancel' })
    const viewId = await waitFor(() => latestState(events)?.viewId, { label: 'live' })
    assert.equal((await host.postAction({ sessionId: 's-handoff-cancel', action: 'take_over' })).status, 200)
    const takeoverView = await waitFor(() => { const s = latestState(events); return s && s.viewId && s.viewId !== viewId ? s.viewId : null }, { label: 'takeover view' })
    const stuck = host.postAction({ sessionId: 's-handoff-cancel', action: 'input', viewId: takeoverView, events: [{ kind: 'insertText', text: 'WAIT_INPUT' }] })
    await waitFor(() => host.calls().some((c) => c.kind === 'cdp' && c.params?.text === 'WAIT_INPUT'), { label: 'stuck' })
    const t0 = Date.now()
    await host.runTool(`ego-browser nodejs -e "await useTaskSpace('trip')"`, { sessionId: 's-handoff-cancel' })
    assert.ok(Date.now() - t0 < 1500, '交还超时后命令放行')
    const spaces = host.readSpaces()
    spaces.releaseStuckInput = true
    host.writeSpaces(spaces)
    assert.equal((await stuck).status, 200)
    await sleep(200)
    assert.equal(host.calls().some((c) => c.kind === 'handOff' && c.spaceId === 7), false, '取消的 hand_off 不晚到')
  } finally { events.close(); await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('正常连着时输入照单全收：1,000 键和 300,000 字事件一个不少、不截断', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  try {
    const { events, viewId } = await liveSession(host, 's-many')
    const keys = Array.from({ length: 1000 }, (_, index) => ({
      kind: 'keyDown', key: 'a', code: 'KeyA', keyCode: 65, location: 0, text: 'a', index,
    }))
    const keyReply = await host.postAction({ sessionId: 's-many', action: 'input', viewId, events: keys })
    assert.deepEqual(keyReply.body, { ok: true })
    const keyCalls = host.calls().filter((c) => c.kind === 'cdp' && c.method === 'Input.dispatchKeyEvent' && c.params?.type === 'keyDown')
    assert.equal(keyCalls.length, 1000)
    assert.deepEqual(keyCalls.map((c) => c.params.key), Array(1000).fill('a'))
    const big = '字'.repeat(300000)
    const textReply = await host.postAction({ sessionId: 's-many', action: 'input', viewId, events: [{ kind: 'insertText', text: big }] })
    assert.deepEqual(textReply.body, { ok: true })
    const inserts = host.calls().filter((c) => c.kind === 'cdp' && c.method === 'Input.insertText')
    assert.equal(inserts.length, 1)
    assert.equal(inserts[0].params.text.length, 300000)
    assert.equal(inserts[0].params.text, big)
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('连接认证：未认证候选不能顶掉在用连接；fail 后令牌立即失效、新连接被拒', async () => {
  const logger = { debug() {}, info() {}, warn() {} }
  const bridge = new EgoBridge(logger, { spaceName: 'trip' }, { spaceName: 'trip', spaceId: 7 })
  bridge.token = 'test-token'
  bridge.phase = 'live'
  bridge.initializeBridge = async () => {}
  bridge.onMessage = () => {}
  const makeSocket = () => {
    const socket = new EventEmitter()
    socket.destroyed = false
    socket.writable = true
    socket.setNoDelay = () => {}
    socket.write = () => true
    socket.destroy = () => { if (!socket.destroyed) { socket.destroyed = true; socket.emit('close') } }
    return socket
  }
  try {
    const active = makeSocket()
    bridge.onSocket(active)
    active.emit('data', Buffer.from(`${JSON.stringify({ type: 'hello', token: 'test-token' })}\n`))
    assert.equal(bridge.socket, active)
    const other = makeSocket()
    bridge.onSocket(other)
    assert.equal(other.destroyed, true, '已有认证连接时新连接直接销毁')
    assert.equal(bridge.socket, active)
    bridge.fail(new Error('模拟断开'))
    assert.equal(bridge.token, null, 'fail 后旧令牌立即失效')
    const late = makeSocket()
    bridge.onSocket(late)
    assert.equal(late.destroyed, true, '旧令牌连接被拒')
  } finally {
    await bridge.dispose()
  }
})

test('按住超过 1.2 秒不会被自动松开：鼠标拖动只收到最后松开一次，Shift 也只收到一次松开', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  try {
    const { events, viewId } = await liveSession(host, 's-hold')
    assert.deepEqual((await host.postAction({ sessionId: 's-hold', action: 'input', viewId, events: [{ kind: 'mouseDown', x: 10, y: 10, button: 'left', buttons: 1, clickCount: 1 }] })).body, { ok: true })
    for (let i = 0; i < 3; i += 1) {
      await sleep(400)
      assert.deepEqual((await host.postAction({ sessionId: 's-hold', action: 'input', viewId, events: [{ kind: 'mouseMove', x: 20 + i, y: 20 + i, buttons: 1 }] })).body, { ok: true })
    }
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.params?.type === 'mouseReleased').length, 0, '按住拖动期间不自动松开')
    assert.deepEqual((await host.postAction({ sessionId: 's-hold', action: 'input', viewId, events: [{ kind: 'mouseUp', x: 30, y: 30, button: 'left', buttons: 0, clickCount: 1 }] })).body, { ok: true })
    await sleep(800)
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.params?.type === 'mouseReleased').length, 1, '只收到最后那一次松开')
    const shift = { kind: 'keyDown', key: 'Shift', code: 'ShiftLeft', keyCode: 16, location: 1, modifiers: 8 }
    assert.deepEqual((await host.postAction({ sessionId: 's-hold', action: 'input', viewId, events: [shift] })).body, { ok: true })
    await sleep(1200)
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.params?.type === 'keyUp' && c.params?.key === 'Shift').length, 0, '按住 Shift 超过 1.2 秒不自动松开')
    assert.deepEqual((await host.postAction({ sessionId: 's-hold', action: 'input', viewId, events: [{ kind: 'keyUp', key: 'Shift', code: 'ShiftLeft', keyCode: 16, location: 1 }] })).body, { ok: true })
    await sleep(700)
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.params?.type === 'keyUp' && c.params?.key === 'Shift').length, 1)
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('一批中途停下时，剩下事件里已有记录的松开标待松开并在轮询里补发', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  try {
    const { events, viewId } = await liveSession(host, 's-pending-remain')
    assert.deepEqual((await host.postAction({ sessionId: 's-pending-remain', action: 'input', viewId, events: [{ kind: 'keyDown', key: 'a', code: 'KeyA', keyCode: 65, location: 0, text: 'a' }] })).body, { ok: true })
    const bad = await host.postAction({
      sessionId: 's-pending-remain', action: 'input', viewId,
      events: [{ kind: 'insertText', text: 'FAIL_INPUT' }, { kind: 'keyUp', key: 'a', code: 'KeyA', keyCode: 65, location: 0 }],
    })
    assert.deepEqual(bad.body, { ok: false, incomplete: true })
    await waitFor(() => host.calls().filter((c) => c.kind === 'cdp' && c.params?.type === 'keyUp' && c.params?.code === 'KeyA').length === 1, { timeout: 2500, label: 'remaining keyUp released' })
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('按下调用报错但不确定送到：调用前已记录，随后补松开一次（keyDown 与 keyUp 偶发失败同理）', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.failKeyDownOnce = true
  host.writeSpaces(spaces)
  try {
    const { events, viewId } = await liveSession(host, 's-press-error')
    const failDown = await host.postAction({ sessionId: 's-press-error', action: 'input', viewId, events: [{ kind: 'keyDown', key: 'F', code: 'KeyF', keyCode: 70, location: 0, text: 'F' }] })
    assert.deepEqual(failDown.body, { ok: false, incomplete: true })
    await waitFor(() => host.calls().filter((c) => c.kind === 'cdp' && c.params?.type === 'keyUp' && c.params?.key === 'F').length === 1, { timeout: 2500, label: 'failKeyDown releases' })
    const downA = { kind: 'keyDown', key: 'a', code: 'KeyA', keyCode: 65, location: 0, text: 'a' }
    assert.deepEqual((await host.postAction({ sessionId: 's-press-error', action: 'input', viewId, events: [downA] })).body, { ok: true })
    const spaces2 = host.readSpaces()
    spaces2.failKeyUpOnce = true
    host.writeSpaces(spaces2)
    const upA = { kind: 'keyUp', key: 'a', code: 'KeyA', keyCode: 65, location: 0 }
    const failUp = await host.postAction({ sessionId: 's-press-error', action: 'input', viewId, events: [upA] })
    assert.deepEqual(failUp.body, { ok: false, incomplete: true })
    await waitFor(() => host.calls().filter((c) => c.kind === 'cdp' && c.params?.type === 'keyUp' && c.params?.code === 'KeyA').length === 1, { timeout: 2500, label: 'keyUp retry succeeds' })
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('最后一个订阅者离开有宽限：宽限内输入照常，宽限后才等在途→松开→停', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root, { config: { reclaimGraceMs: 400, reclaimTimeoutMs: 100 } })
  try {
    const { events, viewId } = await liveSession(host, 's-grace')
    events.close()
    await sleep(150)
    const during = await host.postAction({ sessionId: 's-grace', action: 'input', viewId, events: [{ kind: 'insertText', text: 'within-grace' }] })
    assert.equal(during.status, 200)
    assert.deepEqual(during.body, { ok: true })
    await sleep(700)
    const after = await host.postAction({ sessionId: 's-grace', action: 'input', viewId, events: [{ kind: 'insertText', text: 'after-stop' }] })
    assert.deepEqual(after.body, { ok: false, incomplete: true })
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
  const index = fs.readFileSync(path.join(dirname, '..', 'lib', 'index.js'), 'utf8')
  assert.match(index, /reclaimGraceMs: integer\(input\.reclaimGraceMs, 2000/)
})

test('换画面不等旧页松键/停画面：旧页一直不返回，新标签照样有画面、能输入', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  host.writeSpaces(spaces)
  try {
    const { events, viewId } = await liveSession(host, 's-hang-old')
    assert.deepEqual((await host.postAction({ sessionId: 's-hang-old', action: 'input', viewId, events: [{ kind: 'keyDown', key: 'a', code: 'KeyA', keyCode: 65, location: 0, text: 'a' }] })).body, { ok: true })
    const spaces2 = host.readSpaces()
    spaces2.hangLabel = 'p1'
    host.writeSpaces(spaces2)
    const t0 = Date.now()
    const sw = await host.postAction({ sessionId: 's-hang-old', action: 'command', command: 'select_tab', args: { label: 'p2' } })
    assert.equal(sw.status, 200, JSON.stringify(sw.body))
    const state2 = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p2' ? s : null }, { timeout: 2000, label: 'p2 state' })
    assert.ok(Date.now() - t0 < 1500, '旧页不回应也不卡住切换')
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === state2.viewId), { timeout: 2000, label: 'p2 frame' })
    const input = await host.postAction({ sessionId: 's-hang-old', action: 'input', viewId: state2.viewId, events: [{ kind: 'insertText', text: 'on-p2' }] })
    assert.deepEqual(input.body, { ok: true })
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.params?.text === 'on-p2').length, 1)
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('换页后不沿用上一页的地址、标题和尺寸：新页用自己 tabs 的信息', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  spaces.infoFailLabel = 'p2'
  host.writeSpaces(spaces)
  try {
    const { events, viewId } = await liveSession(host, 's-info')
    const state1 = await waitFor(() => {
      const s = latestState(events)
      return s && s.info?.url === 'http://example.test/' ? s : null
    }, { label: 'p1 info' })
    assert.equal(state1.info?.url, 'http://example.test/')
    assert.equal((await host.postAction({ sessionId: 's-info', action: 'command', command: 'select_tab', args: { label: 'p2' } })).status, 200)
    const state2 = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p2' ? s : null }, { label: 'p2 state' })
    assert.equal(state2.info?.url, 'http://x/b', '显示新页自己的地址')
    assert.equal(state2.info?.title, 'B', '显示新页自己的标题')
    assert.notEqual(state2.info?.url, state1.info?.url, '不沿用上一页地址')
    assert.deepEqual((await host.postAction({ sessionId: 's-info', action: 'input', viewId: state2.viewId, events: [{ kind: 'mouseDown', x: 900, y: 700, button: 'left', buttons: 1, clickCount: 1 }] })).body, { ok: true })
    const down = host.calls().filter((c) => c.kind === 'cdp' && c.params?.type === 'mousePressed').pop()
    assert.equal(down.params.x, 900)
    assert.equal(down.params.y, 700)
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('重新连接：旧工作进程断开后自己松键再退出，新工作进程立刻可用', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  try {
    const { events, viewId: v1 } = await liveSession(host, 's-retire')
    assert.deepEqual((await host.postAction({ sessionId: 's-retire', action: 'input', viewId: v1, events: [{ kind: 'keyDown', key: 'a', code: 'KeyA', keyCode: 65, location: 0, text: 'a' }] })).body, { ok: true })
    const stuck = host.postAction({ sessionId: 's-retire', action: 'input', viewId: v1, events: [{ kind: 'insertText', text: 'WAIT_INPUT' }] })
    await waitFor(() => host.calls().some((c) => c.kind === 'cdp' && c.params?.text === 'WAIT_INPUT'), { label: 'old worker stuck' })
    const re = await host.postAction({ sessionId: 's-retire', action: 'reconnect' })
    assert.equal(re.status, 200)
    const v2 = await waitFor(() => { const s = latestState(events); return s && s.viewId && s.viewId !== v1 ? s.viewId : null }, { label: 'new worker view' })
    assert.notEqual(v2.split(':')[0], v1.split(':')[0])
    const ok2 = await host.postAction({ sessionId: 's-retire', action: 'input', viewId: v2, events: [{ kind: 'insertText', text: 'new-worker' }] })
    assert.deepEqual(ok2.body, { ok: true })
    const stuckReply = await stuck
    assert.deepEqual(stuckReply.body, { ok: false, incomplete: true })
    await waitFor(() => host.calls().filter((c) => c.kind === 'cdp' && c.params?.type === 'keyUp' && c.params?.code === 'KeyA').length === 1, { timeout: 3000, label: 'old worker releases key before exit' })
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('停用工作进程时先断连接让它自己松键退出，最多等 1 秒再 kill', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  try {
    const { events, viewId } = await liveSession(host, 's-dispose-release')
    assert.deepEqual((await host.postAction({ sessionId: 's-dispose-release', action: 'input', viewId, events: [{ kind: 'keyDown', key: 'a', code: 'KeyA', keyCode: 65, location: 0, text: 'a' }] })).body, { ok: true })
    events.close()
    await host.dispose()
    await waitFor(() => host.calls().filter((c) => c.kind === 'cdp' && c.params?.type === 'keyUp' && c.params?.code === 'KeyA').length === 1, { timeout: 3000, label: 'old worker releases key on stop' })
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('没装 ego 提示后装回：AI 再运行一次命令，面板自动重连恢复；仍没装不循环重连', { skip }, async () => {
  const root = tempRoot()
  const missingCli = path.join(root, 'missing-ego')
  const host = createHost(root, { cli: missingCli })
  const events = host.openEvents('s-reinstall')
  const previous = process.env.EGO_BROWSER_PATH
  try {
    await host.runTool(`ego-browser nodejs -e "await useTaskSpace('trip')"`, { sessionId: 's-reinstall' })
    const errorState = await waitFor(() => events.res.messages().find((m) => m.type === 'status' && m.phase === 'error')?.error, { timeout: 5000, label: 'missing error' })
    assert.equal(errorState.kind, 'missing')
    await sleep(300)
    assert.equal(events.res.messages().filter((m) => m.type === 'status' && m.phase === 'error').length, 1, '没装 ego 不循环重连')
    process.env.EGO_BROWSER_PATH = fakeEgo
    await host.runTool(`ego-browser nodejs -e "await useTaskSpace('trip')"`, { sessionId: 's-reinstall' })
    const recovered = await waitFor(() => { const s = latestState(events); return s && s.viewId ? s : null }, { timeout: 5000, label: 'recovered live state' })
    assert.equal(recovered.spaceName, 'trip')
  } finally {
    if (previous === undefined) delete process.env.EGO_BROWSER_PATH; else process.env.EGO_BROWSER_PATH = previous
    events.close(); await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('按下记录按 viewId|按键 区分：网页一回车弹窗 → 切网页二按回车 → 关掉网页一弹窗，两页各松一次', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  spaces.dialogs = { 7: { type: 'alert', message: '网页一弹窗', trigger: 'keyDown', label: 'p1', autoCloseMs: 600 } }
  host.writeSpaces(spaces)
  try {
    const { events, viewId: v1 } = await liveSession(host, 's-two-view-enter')
    const enter = { kind: 'keyDown', key: 'Enter', code: 'Enter', keyCode: 13, location: 0, text: '\r' }
    const enterUp = { kind: 'keyUp', key: 'Enter', code: 'Enter', keyCode: 13, location: 0 }
    assert.deepEqual((await host.postAction({ sessionId: 's-two-view-enter', action: 'input', viewId: v1, events: [enter] })).body, { ok: true })
    await waitFor(() => events.res.messages().some((m) => m.type === 'dialog' && m.dialog?.message === '网页一弹窗'), { label: 'p1 dialog' })
    assert.equal((await host.postAction({ sessionId: 's-two-view-enter', action: 'command', command: 'select_tab', args: { label: 'p2' } })).status, 200)
    const v2 = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p2' ? s.viewId : null }, { label: 'p2 view' })
    assert.deepEqual((await host.postAction({ sessionId: 's-two-view-enter', action: 'input', viewId: v2, events: [enter, enterUp] })).body, { ok: true })
    await waitFor(() => {
      const ups = host.calls().filter((c) => c.kind === 'cdp' && c.params?.type === 'keyUp' && c.params?.key === 'Enter')
      return ups.some((c) => c.label === 'p1') && ups.some((c) => c.label === 'p2')
    }, { timeout: 4000, label: 'both pages release Enter' })
    await sleep(700)
    const ups = host.calls().filter((c) => c.kind === 'cdp' && c.params?.type === 'keyUp' && c.params?.key === 'Enter')
    assert.equal(ups.filter((c) => c.label === 'p1').length, 1, '网页一正好一次松开')
    assert.equal(ups.filter((c) => c.label === 'p2').length, 1, '网页二正好一次松开')
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('同一网页连按同一个键：第一次松开延迟返回，不会删掉第二次按下，第二次仍能正常松开', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.delayFirstKeyUpMs = 600
  host.writeSpaces(spaces)
  try {
    const { events, viewId } = await liveSession(host, 's-repeat-key')
    const down = { kind: 'keyDown', key: 'a', code: 'KeyA', keyCode: 65, location: 0, text: 'a' }
    const up = { kind: 'keyUp', key: 'a', code: 'KeyA', keyCode: 65, location: 0 }
    assert.deepEqual((await host.postAction({ sessionId: 's-repeat-key', action: 'input', viewId, events: [down] })).body, { ok: true })
    assert.deepEqual((await host.postAction({ sessionId: 's-repeat-key', action: 'release_all' })).body, { ok: true })
    await waitFor(() => host.calls().filter((c) => c.kind === 'cdp' && c.params?.type === 'keyUp' && c.params?.code === 'KeyA').length === 1, { label: 'first delayed keyUp started' })
    assert.deepEqual((await host.postAction({ sessionId: 's-repeat-key', action: 'input', viewId, events: [down] })).body, { ok: true })
    await sleep(800)
    assert.deepEqual((await host.postAction({ sessionId: 's-repeat-key', action: 'input', viewId, events: [up] })).body, { ok: true })
    await waitFor(() => host.calls().filter((c) => c.kind === 'cdp' && c.params?.type === 'keyUp' && c.params?.code === 'KeyA').length === 2, { timeout: 2000, label: 'second keyUp delivered' })
    await sleep(700)
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.params?.type === 'keyUp' && c.params?.code === 'KeyA').length, 2, '不多发松开')
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('第一次 startScreencast 报错不卡住：view 照样换好推状态，下一轮轮询自动重试出画面', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.failStartScreencastOnce = true
  host.writeSpaces(spaces)
  try {
    const { events, state } = await liveSession(host, 's-screen-retry')
    assert.equal(state.selected, 'p1')
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === state.viewId), { timeout: 5000, label: 'poll retries screencast' })
    const latest = await waitFor(() => {
      const s = latestState(events)
      return s && s.streaming === true ? s : null
    }, { timeout: 2000, label: 'streaming state after retry' })
    assert.equal(latest.streaming, true)
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('关标签失败时画面不动、状态照常更新；再关成功才停旧画面并切到下一个标签', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  spaces.failCloseLabel = 'p1'
  host.writeSpaces(spaces)
  try {
    const { events, viewId } = await liveSession(host, 's-close-fail')
    const beforeSeq = await waitFor(() => {
      const frames = events.res.messages().filter((m) => m.type === 'frame' && m.data)
      return frames.length ? frames[frames.length - 1].seq : null
    }, { label: 'initial frame' })
    const failed = await host.postAction({ sessionId: 's-close-fail', action: 'command', command: 'close_tab', args: { label: 'p1' } })
    assert.equal(failed.status, 500, JSON.stringify(failed.body))
    const afterState = latestState(events)
    assert.equal(afterState.selected, 'p1')
    assert.equal(afterState.viewId, viewId)
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.seq > beforeSeq), { label: 'old frame keeps updating' })
    assert.ok(host.readSpaces().tabs['7'].some((tab) => tab.label === 'p1'))
    const ok = await host.postAction({ sessionId: 's-close-fail', action: 'command', command: 'close_tab', args: { label: 'p1' } })
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    const state2 = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p2' ? s : null }, { label: 'switched to p2' })
    assert.notEqual(state2.viewId, viewId)
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('弹窗开着时切走再切回：用 page.info().dialog 补回弹窗，能点且只生效一次', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  spaces.dialogs = { 7: { type: 'prompt', message: '切走再切回', defaultPrompt: '默认', trigger: 'keyDown', label: 'p1' } }
  host.writeSpaces(spaces)
  try {
    const { events, viewId: v1 } = await liveSession(host, 's-dialog-back')
    await host.postAction({ sessionId: 's-dialog-back', action: 'input', viewId: v1, events: [{ kind: 'keyDown', key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' }] })
    const oldId = await waitFor(() => dialogIdOf(events), { label: 'first dialog' })
    assert.equal((await host.postAction({ sessionId: 's-dialog-back', action: 'command', command: 'select_tab', args: { label: 'p2' } })).status, 200)
    await waitFor(() => { const s = latestState(events); return s && s.selected === 'p2' }, { label: 'p2' })
    assert.equal((await host.postAction({ sessionId: 's-dialog-back', action: 'command', command: 'select_tab', args: { label: 'p1' } })).status, 200)
    await waitFor(() => { const s = latestState(events); return s && s.selected === 'p1' && s.viewId !== v1 }, { label: 'back to p1 new view' })
    const newId = await waitFor(() => {
      const d = dialogIdOf(events)
      return d && d !== oldId ? d : null
    }, { timeout: 4000, label: 'dialog restored with new id' })
    const accept = await host.postAction({ sessionId: 's-dialog-back', action: 'command', command: 'accept_dialog', args: { dialogId: newId, promptText: '回答' } })
    assert.equal(accept.status, 200, JSON.stringify(accept.body))
    await waitFor(() => events.res.messages().some((m) => m.type === 'dialog' && m.dialog === null), { label: 'dialog cleared' })
    await sleep(700)
    assert.equal(host.calls().filter((c) => c.kind === 'acceptDialog').length, 1, '只生效一次')
    const messages = events.res.messages()
    let lastNull = -1
    for (let i = 0; i < messages.length; i += 1) {
      if (messages[i].type === 'dialog' && messages[i].dialog === null) lastNull = i
    }
    const resurrected = messages.slice(lastNull + 1).some((m) => m.type === 'dialog' && m.dialog)
    assert.equal(resurrected, false, '处理完后没有再次复活弹窗')
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('网页二看过后弹 confirm 再切走，切回能看到、能点一次，关掉后画面恢复', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  spaces.dialogs = { 7: { type: 'confirm', message: '确认继续', trigger: 'keyDown', label: 'p2' } }
  host.writeSpaces(spaces)
  try {
    const { events } = await liveSession(host, 's-p2-confirm')
    assert.equal((await host.postAction({ sessionId: 's-p2-confirm', action: 'command', command: 'select_tab', args: { label: 'p2' } })).status, 200)
    const p2State = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p2' ? s : null }, { label: 'p2 selected' })
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === p2State.viewId), { timeout: 5000, label: 'p2 frame' })
    assert.deepEqual((await host.postAction({ sessionId: 's-p2-confirm', action: 'input', viewId: p2State.viewId, events: [{ kind: 'keyDown', key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' }] })).body, { ok: true })
    await waitFor(() => events.res.messages().some((m) => m.type === 'dialog' && m.dialog?.type === 'confirm' && m.dialog?.message === '确认继续'), { label: 'p2 confirm shown' })
    assert.equal((await host.postAction({ sessionId: 's-p2-confirm', action: 'command', command: 'select_tab', args: { label: 'p1' } })).status, 200)
    await waitFor(() => { const s = latestState(events); return s && s.selected === 'p1' }, { label: 'p1 selected' })
    assert.equal((await host.postAction({ sessionId: 's-p2-confirm', action: 'command', command: 'select_tab', args: { label: 'p2' } })).status, 200)
    const backState = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p2' && s.viewId !== p2State.viewId ? s : null }, { label: 'back to p2' })
    const id = await waitFor(() => {
      const d = [...events.res.messages()].reverse().find((m) => m.type === 'dialog' && m.dialog?.type === 'confirm' && m.dialog?.message === '确认继续')?.dialog
      return d && d.id.startsWith(backState.viewId.split(':')[0]) ? d.id : null
    }, { timeout: 5000, label: 'confirm shown after switch back' })
    const accept = await host.postAction({ sessionId: 's-p2-confirm', action: 'command', command: 'accept_dialog', args: { dialogId: id } })
    assert.equal(accept.status, 200, JSON.stringify(accept.body))
    await waitFor(() => events.res.messages().some((m) => m.type === 'dialog' && m.dialog === null), { label: 'confirm cleared' })
    await sleep(300)
    assert.equal(host.calls().filter((c) => c.kind === 'acceptDialog').length, 1, 'confirm 只点一次')
    assert.equal(host.calls().filter((c) => c.kind === 'acceptDialog' && c.label === 'p2').length, 1, '收到的网页是 p2')
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === backState.viewId), { timeout: 5000, label: 'p2 frame after confirm closed' })
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('弹窗补查子进程迟到：期间弹窗已处理，不重新显示刚处理完的弹窗', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  spaces.dialogs = { 7: { type: 'alert', message: '迟到弹窗', trigger: 'keyDown', delayOpenEventMs: 900 } }
  host.writeSpaces(spaces)
  try {
    const { events, viewId } = await liveSession(host, 's-info-race')
    await sleep(300)
    await host.postAction({ sessionId: 's-info-race', action: 'input', viewId, events: [{ kind: 'keyDown', key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' }] })
    await waitFor(() => host.calls().some((c) => c.kind === 'dialogShown' && c.type === 'alert'), { label: 'dialog opened in fake' })
    assert.equal((await host.postAction({ sessionId: 's-info-race', action: 'command', command: 'select_tab', args: { label: 'p2' } })).status, 200)
    const spaces2 = host.readSpaces()
    spaces2.infoDelayOnceMs = 1500
    host.writeSpaces(spaces2)
    assert.equal((await host.postAction({ sessionId: 's-info-race', action: 'command', command: 'select_tab', args: { label: 'p1' } })).status, 200)
    const id = await waitFor(() => {
      const d = dialogIdOf(events)
      return d && d.startsWith(viewId.split(':')[0]) ? d : null
    }, { timeout: 3000, label: 'dialog restored from event before delayed info' })
    const accept = await host.postAction({ sessionId: 's-info-race', action: 'command', command: 'accept_dialog', args: { dialogId: id } })
    assert.equal(accept.status, 200, JSON.stringify(accept.body))
    await waitFor(() => events.res.messages().some((m) => m.type === 'dialog' && m.dialog === null), { label: 'dialog null' })
    const countAfterNull = events.res.messages().length
    await sleep(1700)
    const later = events.res.messages().slice(countAfterNull)
    assert.equal(later.some((m) => m.type === 'dialog' && m.dialog), false, '迟到 info 不能把已处理弹窗再显示')
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('一次输入卡住不返回：切标签约 1 秒内完成并有画面能输入，旧批次剩下的不送新标签', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  host.writeSpaces(spaces)
  try {
    const { events, viewId: v1 } = await liveSession(host, 's-view-queue-stuck')
    const stuck = host.postAction({
      sessionId: 's-view-queue-stuck', action: 'input', viewId: v1,
      events: [{ kind: 'insertText', text: 'WAIT_INPUT' }, { kind: 'insertText', text: 'after-switch' }],
    })
    await waitFor(() => host.calls().some((c) => c.kind === 'cdp' && c.params?.text === 'WAIT_INPUT'), { label: 'stuck input started' })
    const t0 = Date.now()
    const sw = await host.postAction({ sessionId: 's-view-queue-stuck', action: 'command', command: 'select_tab', args: { label: 'p2' } })
    assert.equal(sw.status, 200, JSON.stringify(sw.body))
    assert.ok(Date.now() - t0 < 2500, `切标签不应被卡住的输入堵死（${Date.now() - t0}ms）`)
    const v2 = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p2' ? s.viewId : null }, { timeout: 2000, label: 'p2 view' })
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === v2), { timeout: 2000, label: 'p2 frame' })
    const onP2 = await host.postAction({ sessionId: 's-view-queue-stuck', action: 'input', viewId: v2, events: [{ kind: 'insertText', text: 'on-p2' }] })
    assert.deepEqual(onP2.body, { ok: true })
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.params?.text === 'on-p2').length, 1)
    const s2 = host.readSpaces()
    s2.releaseStuckInput = true
    host.writeSpaces(s2)
    const stuckReply = await stuck
    assert.deepEqual(stuckReply.body, { ok: false, incomplete: true })
    assert.equal(host.calls().some((c) => c.kind === 'cdp' && c.params?.text === 'after-switch'), false, '旧批次剩下的不送新标签')
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('正常速度打完字立刻切标签：先等当前 view 在途输入打完再切，字一个不少', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  host.writeSpaces(spaces)
  try {
    const { events, viewId } = await liveSession(host, 's-view-queue-normal')
    const input = host.postAction({ sessionId: 's-view-queue-normal', action: 'input', viewId, events: [0, 1, 2, 3, 4].map((i) => ({ kind: 'insertText', text: `SLOW:${i}` })) })
    await waitFor(() => host.calls().some((c) => c.kind === 'cdp' && c.params?.text === 'SLOW:0'), { label: 'typing started' })
    const sw = await host.postAction({ sessionId: 's-view-queue-normal', action: 'command', command: 'select_tab', args: { label: 'p2' } })
    assert.equal(sw.status, 200, JSON.stringify(sw.body))
    assert.deepEqual((await input).body, { ok: true })
    await waitFor(() => { const s = latestState(events); return s && s.selected === 'p2' }, { label: 'switched after typing' })
    const typed = host.calls().filter((c) => c.kind === 'cdp' && String(c.params?.text || '').startsWith('SLOW:'))
    assert.deepEqual(typed.map((c) => c.params.text), ['SLOW:0', 'SLOW:1', 'SLOW:2', 'SLOW:3', 'SLOW:4'])
    assert.equal(typed.every((c) => c.label === 'p1'), true, '全部字送到原标签')
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('网页一的 info/历史/输入/停画面/松开全不返回：点网页二约 1 秒内有画面、能输入', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  spaces.hangInfoLabel = 'p1'
  spaces.hangHistoryLabel = 'p1'
  spaces.hangLabel = 'p1'
  host.writeSpaces(spaces)
  try {
    const { events, viewId: v1 } = await liveSession(host, 's-lock-hang')
    const stuck = host.postAction({ sessionId: 's-lock-hang', action: 'input', viewId: v1, events: [{ kind: 'insertText', text: 'WAIT_INPUT' }] })
    await waitFor(() => host.calls().some((c) => c.kind === 'cdp' && c.params?.text === 'WAIT_INPUT'), { label: 'input stuck' })
    const t0 = Date.now()
    const sw = await host.postAction({ sessionId: 's-lock-hang', action: 'command', command: 'select_tab', args: { label: 'p2' } })
    assert.equal(sw.status, 200, JSON.stringify(sw.body))
    assert.ok(Date.now() - t0 < 2500, `旧页全不回应时切标签也要约 1 秒内完成（${Date.now() - t0}ms）`)
    const v2 = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p2' ? s.viewId : null }, { timeout: 2000, label: 'p2 quick view' })
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === v2), { timeout: 2500, label: 'p2 frame' })
    const input = await host.postAction({ sessionId: 's-lock-hang', action: 'input', viewId: v2, events: [{ kind: 'insertText', text: 'on-p2' }] })
    assert.deepEqual(input.body, { ok: true })
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.params?.text === 'on-p2').length, 1)
    events.close()
    void stuck.catch(() => {})
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('网址和标题直接用 tabs，不每轮查 info；画面尺寸来自画面帧 metadata', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  spaces.infoDelayLabel = 'p2'
  spaces.infoDelayMs = 300
  host.writeSpaces(spaces)
  try {
    const { events } = await liveSession(host, 's-slow-info')
    const t0 = Date.now()
    const sw = await host.postAction({ sessionId: 's-slow-info', action: 'command', command: 'select_tab', args: { label: 'p2' } })
    assert.equal(sw.status, 200, JSON.stringify(sw.body))
    const quick = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p2' ? s : null }, { timeout: 1000, label: 'quick p2 state' })
    assert.equal(quick.info?.url, 'http://x/b', '网址从 tabs 立刻得到')
    assert.equal(quick.info?.title, 'B', '标题从 tabs 立刻得到')
    assert.ok(Date.now() - t0 < 1000, '切标签不等慢 info')
    const v2 = quick.viewId
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === v2), { timeout: 2000, label: 'p2 frame' })
    const withSize = await waitFor(() => {
      const s = latestState(events)
      return s && s.viewId === v2 && s.info?.w === 800 && s.info?.h === 600 ? s : null
    }, { timeout: 2500, label: 'state uses frame metadata size' })
    assert.equal(withSize.info.url, 'http://x/b')
    const infoStarts = host.calls().filter((c) => c.kind === 'infoDelayStarted' && c.label === 'p2').length
    assert.equal(infoStarts, 1, `只应有接上 view 时的一次探测/弹窗补查，不每轮查 info；实际 ${infoStarts}`)
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('info() 先补出弹窗后收到同一打开事件：沿用原编号，不变成已过期', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  spaces.dialogs = { 7: { type: 'alert', message: '复用编号', trigger: 'keyDown', label: 'p1', delayOpenEventMs: 700 } }
  host.writeSpaces(spaces)
  try {
    const { events, viewId: v1 } = await liveSession(host, 's-dialog-reuse')
    await sleep(300)
    await host.postAction({ sessionId: 's-dialog-reuse', action: 'input', viewId: v1, events: [{ kind: 'keyDown', key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' }] })
    await sleep(80)
    assert.equal((await host.postAction({ sessionId: 's-dialog-reuse', action: 'command', command: 'select_tab', args: { label: 'p2' } })).status, 200)
    await waitFor(() => { const s = latestState(events); return s && s.selected === 'p2' }, { label: 'p2' })
    assert.equal((await host.postAction({ sessionId: 's-dialog-reuse', action: 'command', command: 'select_tab', args: { label: 'p1' } })).status, 200)
    const shownId = await waitFor(() => {
      const d = dialogIdOf(events)
      return d && d.startsWith(v1.split(':')[0]) ? d : null
    }, { timeout: 2000, label: 'dialog from info' })
    await sleep(1000)
    const ids = [...new Set(events.res.messages().filter((m) => m.type === 'dialog' && m.dialog?.message === '复用编号').map((m) => m.dialog.id))]
    assert.deepEqual(ids, [shownId], '同一弹窗沿用原编号')
    const accept = await host.postAction({ sessionId: 's-dialog-reuse', action: 'command', command: 'accept_dialog', args: { dialogId: shownId } })
    assert.equal(accept.status, 200, JSON.stringify(accept.body))
    assert.equal(host.calls().filter((c) => c.kind === 'acceptDialog').length, 1)
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('网页二 info 一直不返回：标签栏仍是两个，能切回网页一输入，新标签能更新', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  spaces.hangInfoLabel = 'p2'
  host.writeSpaces(spaces)
  try {
    const { events, viewId: v1 } = await liveSession(host, 's-tabs-hang')
    const sw2 = await host.postAction({ sessionId: 's-tabs-hang', action: 'command', command: 'select_tab', args: { label: 'p2' } })
    assert.equal(sw2.status, 200, JSON.stringify(sw2.body))
    const quick2 = await waitFor(() => {
      const s = latestState(events)
      return s && s.viewId && s.viewId !== v1 && s.selected === 'p2' ? s : null
    }, { timeout: 1000, label: 'quick p2' })
    assert.deepEqual(quick2.tabs.map((t) => t.label), ['p1', 'p2'], '简版状态带完整标签')
    const sw1 = await host.postAction({ sessionId: 's-tabs-hang', action: 'command', command: 'select_tab', args: { label: 'p1' } })
    assert.equal(sw1.status, 200, JSON.stringify(sw1.body))
    const back = await waitFor(() => {
      const s = latestState(events)
      return s && s.selected === 'p1' && s.viewId !== v1 ? s : null
    }, { timeout: 1000, label: 'quick p1 back' })
    assert.deepEqual(back.tabs.map((t) => t.label), ['p1', 'p2'])
    const backInput = await host.postAction({ sessionId: 's-tabs-hang', action: 'input', viewId: back.viewId, events: [{ kind: 'insertText', text: 'back-p1' }] })
    assert.deepEqual(backInput.body, { ok: true })
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.params?.text === 'back-p1').length, 1)
    const sw2b = await host.postAction({ sessionId: 's-tabs-hang', action: 'command', command: 'select_tab', args: { label: 'p2' } })
    assert.equal(sw2b.status, 200, JSON.stringify(sw2b.body))
    const p2Again = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p2' && s.viewId !== back.viewId ? s : null }, { timeout: 1000, label: 'p2 again quick state' })
    assert.equal(p2Again.info?.url, 'http://x/b', '网址仍从 tabs 来，不受 info 挂住影响')
    assert.equal(p2Again.info?.title, 'B')
    await sleep(300)
    assert.equal(events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === p2Again.viewId), false, 'info 挂住时不启动画面')
    const nextSpaces = host.readSpaces()
    nextSpaces.tabs['7'].push({ label: 'p3', title: 'New', url: 'http://x/new', active: true })
    host.writeSpaces(nextSpaces)
    const onP3 = await waitFor(() => {
      const s = latestState(events)
      return s && s.selected === 'p3' ? s : null
    }, { timeout: 3000, label: 'auto switch to new tab p3' })
    assert.deepEqual(onP3.tabs.map((t) => t.label), ['p1', 'p2', 'p3'])
    const sw1b = await host.postAction({ sessionId: 's-tabs-hang', action: 'command', command: 'select_tab', args: { label: 'p1' } })
    assert.equal(sw1b.status, 200, JSON.stringify(sw1b.body))
    const finalP1 = await waitFor(() => {
      const s = latestState(events)
      return s && s.selected === 'p1' && s.viewId !== back.viewId ? s : null
    }, { timeout: 1000, label: 'p1 after new tab' })
    assert.deepEqual(finalP1.tabs.map((t) => t.label), ['p1', 'p2', 'p3'])
    const input = await host.postAction({ sessionId: 's-tabs-hang', action: 'input', viewId: finalP1.viewId, events: [{ kind: 'insertText', text: 'p1-again' }] })
    assert.deepEqual(input.body, { ok: true })
    const published = events.res.messages().filter((m) => m.type === 'state' && m.state.phase === 'live' && m.state.selected && !m.state.notice)
    assert.ok(published.length >= 4)
    for (const message of published) assert.ok(message.state.tabs.length > 0, JSON.stringify(message.state))
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('连着两个内容相同的 alert：第二个不被当成第一个，要点两次各生效一次', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.dialogs = {
    7: {
      type: 'alert', message: '相同提示', trigger: 'keyDown',
      second: { type: 'alert', message: '相同提示' },
    },
  }
  host.writeSpaces(spaces)
  try {
    const { events, viewId } = await liveSession(host, 's-same-alerts')
    const key = [
      { kind: 'keyDown', key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
      { kind: 'keyUp', key: 'Enter', code: 'Enter', keyCode: 13 },
    ]
    await host.postAction({ sessionId: 's-same-alerts', action: 'input', viewId, events: key })
    const first = await waitFor(() => {
      return events.res.messages().find((m) => m.type === 'dialog' && m.dialog?.message === '相同提示' && m.dialog.viewId === viewId)?.dialog || null
    }, { timeout: 3000, label: 'first alert' })
    const accept1 = await host.postAction({ sessionId: 's-same-alerts', action: 'command', command: 'accept_dialog', args: { dialogId: first.id } })
    assert.equal(accept1.status, 200, JSON.stringify(accept1.body))
    const second = await waitFor(() => {
      return events.res.messages()
        .filter((m) => m.type === 'dialog' && m.dialog?.message === '相同提示' && m.dialog.viewId === viewId)
        .map((m) => m.dialog)
        .find((d) => d.id !== first.id && d.id.startsWith(`${viewId}:d`)) || null
    }, { timeout: 2000, label: 'second identical alert with a new id' })
    assert.notEqual(second.id, first.id)
    const accept2 = await host.postAction({ sessionId: 's-same-alerts', action: 'command', command: 'accept_dialog', args: { dialogId: second.id } })
    assert.equal(accept2.status, 200, JSON.stringify(accept2.body))
    assert.equal(host.calls().filter((c) => c.kind === 'acceptDialog').length, 2, '两个 alert 各被接受一次')
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

for (const releaseMode of ['fail', 'ok']) {
  test(`p1 打开一直不返回的网页时切到 p2：约 1 秒内有画面能输入，p1 之后${releaseMode === 'fail' ? '报错' : '返回'}画面仍在 p2`, { skip }, async () => {
    const root = tempRoot()
    const host = createHost(root)
    const spaces = host.readSpaces()
    spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
    spaces.hangGotoLabel = 'p1'
    spaces.gotoReleased = false
    host.writeSpaces(spaces)
    try {
      const { events, viewId: v1 } = await liveSession(host, `s-nav-hang-${releaseMode}`)
      const nav = host.postAction({ sessionId: `s-nav-hang-${releaseMode}`, action: 'command', command: 'navigate', args: { url: 'http://x/slow' } })
      await waitFor(() => host.calls().some((c) => c.kind === 'gotoHangStarted' && c.label === 'p1'), { label: 'p1 goto hung' })
      const t0 = Date.now()
      const sw = await host.postAction({ sessionId: `s-nav-hang-${releaseMode}`, action: 'command', command: 'select_tab', args: { label: 'p2' } })
      assert.equal(sw.status, 200, JSON.stringify(sw.body))
      assert.ok(Date.now() - t0 < 3000, `切到 p2 不应一直等 p1（${Date.now() - t0}ms）`)
      const v2 = await waitFor(() => {
        const s = latestState(events)
        return s && s.selected === 'p2' && s.viewId && s.viewId !== v1 ? s.viewId : null
      }, { timeout: 2500, label: 'p2 quick view' })
      await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === v2), { timeout: 2500, label: 'p2 frame' })
      const input1 = await host.postAction({ sessionId: `s-nav-hang-${releaseMode}`, action: 'input', viewId: v2, events: [{ kind: 'insertText', text: 'p2-before-release' }] })
      assert.deepEqual(input1.body, { ok: true })
      const current = host.readSpaces()
      host.writeSpaces({ ...current, gotoReleased: true, gotoReleaseFail: releaseMode === 'fail' })
      const navResult = await nav
      assert.equal(navResult.status, releaseMode === 'fail' ? 500 : 200, JSON.stringify(navResult.body))
      await sleep(150)
      const after = latestState(events)
      assert.equal(after.selected, 'p2')
      assert.equal(after.viewId, v2)
      const lastFrame = [...events.res.messages()].reverse().find((m) => m.type === 'frame' && m.data)
      assert.equal(lastFrame.viewId, v2, '画面仍停在 p2')
      const input2 = await host.postAction({ sessionId: `s-nav-hang-${releaseMode}`, action: 'input', viewId: v2, events: [{ kind: 'insertText', text: 'p2-after-release' }] })
      assert.deepEqual(input2.body, { ok: true })
      events.close()
    } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
  })
}

test('网页一 goto 一直不返回时：切网页二、在网页二打字、新建标签、关网页一都在 1 秒内完成', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  spaces.hangGotoLabel = 'p1'
  spaces.gotoReleased = false
  host.writeSpaces(spaces)
  const { events, viewId: v1 } = await liveSession(host, 's-real-lock-hang')
  const nav = host.postAction({ sessionId: 's-real-lock-hang', action: 'command', command: 'navigate', args: { url: 'http://x/slow' } })
  nav.catch(() => {})
  try {
    await waitFor(() => host.calls().some((c) => c.kind === 'gotoHangStarted' && c.label === 'p1'), { label: 'p1 goto hung' })
    const measure = async (label, fn) => {
      const t0 = Date.now()
      const work = Promise.resolve().then(fn)
      work.catch(() => {})
      const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} 超过 1 秒未完成`)), 1000))
      const value = await Promise.race([work, timeout])
      const ms = Date.now() - t0
      assert.ok(ms < 1000, `${label} 用时 ${ms}ms`)
      return { value, ms }
    }
    const sw = await measure('切到网页二', () => host.postAction({ sessionId: 's-real-lock-hang', action: 'command', command: 'select_tab', args: { label: 'p2' } }))
    assert.equal(sw.value.status, 200, JSON.stringify(sw.value.body))
    const v2 = await waitFor(() => {
      const s = latestState(events)
      return s && s.selected === 'p2' && s.viewId && s.viewId !== v1 ? s.viewId : null
    }, { timeout: 1000, label: 'p2 view' })
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === v2), { timeout: 1000, label: 'p2 frame' })
    const input = await measure('在网页二打字', () => host.postAction({
      sessionId: 's-real-lock-hang', action: 'input', viewId: v2, events: [{ kind: 'insertText', text: 'p2-typed' }],
    }))
    assert.deepEqual(input.value.body, { ok: true })
    const created = await measure('新建标签', () => host.postAction({ sessionId: 's-real-lock-hang', action: 'command', command: 'new_tab', args: {} }))
    assert.equal(created.value.status, 200, JSON.stringify(created.value.body))
    const closed = await measure('关网页一', () => host.postAction({ sessionId: 's-real-lock-hang', action: 'command', command: 'close_tab', args: { label: 'p1' } }))
    assert.equal(closed.value.status, 200, JSON.stringify(closed.value.body))
  } finally {
    const current = host.readSpaces()
    host.writeSpaces({ ...current, gotoReleased: true, gotoReleaseFail: true })
    await nav.catch(() => {})
    await sleep(200)
    events.close()
    await host.dispose()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('new_tab 没带 url 时不等 info：info 一直挂住也能马上返回 label 并切回 p1', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.hangInfoLabel = 'p2'
  host.writeSpaces(spaces)
  try {
    const { events, viewId: v1 } = await liveSession(host, 's-new-tab-fast')
    const t0 = Date.now()
    const created = await host.postAction({ sessionId: 's-new-tab-fast', action: 'command', command: 'new_tab', args: {} })
    assert.equal(created.status, 200, JSON.stringify(created.body))
    assert.deepEqual(created.body.result, { label: 'p2' })
    assert.ok(Date.now() - t0 < 2000, `new_tab 不应等 info（${Date.now() - t0}ms）`)
    const v2 = await waitFor(() => {
      const s = latestState(events)
      return s && s.selected === 'p2' && s.viewId !== v1 ? s.viewId : null
    }, { timeout: 1500, label: 'p2 quick state' })
    assert.deepEqual(latestState(events).tabs.map((t) => t.label), ['p1', 'p2'])
    const t1 = Date.now()
    const back = await host.postAction({ sessionId: 's-new-tab-fast', action: 'command', command: 'select_tab', args: { label: 'p1' } })
    assert.equal(back.status, 200, JSON.stringify(back.body))
    assert.ok(Date.now() - t1 < 1500, `p2 info 挂住时也应马上切回 p1（${Date.now() - t1}ms）`)
    await waitFor(() => { const s = latestState(events); return s && s.selected === 'p1' && s.viewId !== v2 }, { timeout: 1500, label: 'p1 quick state' })
    const v1b = latestState(events).viewId
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === v1b), { timeout: 2000, label: 'p1 frame' })
    const input = await host.postAction({ sessionId: 's-new-tab-fast', action: 'input', viewId: v1b, events: [{ kind: 'insertText', text: 'back-to-p1' }] })
    assert.deepEqual(input.body, { ok: true })
    await sleep(2500)
    assert.equal(latestState(events).selected, 'p1')
    assert.equal(latestState(events).viewId, v1b)
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('new_tab 带 url 的 info 挂住时 select_tab(p1) 马上切回，迟到的响应不抢画面', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.hangInfoLabel = 'p2'
  host.writeSpaces(spaces)
  try {
    const { events, viewId: v1 } = await liveSession(host, 's-new-tab-url-hang')
    const stuck = host.postAction({ sessionId: 's-new-tab-url-hang', action: 'command', command: 'new_tab', args: { url: 'http://x/new' } })
    stuck.catch(() => {})
    const v2 = await waitFor(() => {
      const s = latestState(events)
      return s && s.selected === 'p2' && s.viewId !== v1 ? s.viewId : null
    }, { timeout: 2000, label: 'p2 switched' })
    const t0 = Date.now()
    const back = await host.postAction({ sessionId: 's-new-tab-url-hang', action: 'command', command: 'select_tab', args: { label: 'p1' } })
    assert.equal(back.status, 200, JSON.stringify(back.body))
    assert.ok(Date.now() - t0 < 1500, `new_tab info 挂住也要马上切回（${Date.now() - t0}ms）`)
    const v1b = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p1' && s.viewId !== v2 ? s.viewId : null }, { timeout: 1500, label: 'p1 switched' })
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === v1b), { timeout: 2000, label: 'p1 frame' })
    await sleep(300)
    assert.equal(latestState(events).selected, 'p1')
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('正在加载的标签页也能关掉：关 p1 后切到 p2，p1 加载晚到报错不影响 p2', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  spaces.hangGotoLabel = 'p1'
  spaces.gotoReleased = false
  host.writeSpaces(spaces)
  try {
    const { events, viewId: v1 } = await liveSession(host, 's-close-loading')
    const nav = host.postAction({ sessionId: 's-close-loading', action: 'command', command: 'navigate', args: { url: 'http://x/slow' } })
    await waitFor(() => host.calls().some((c) => c.kind === 'gotoHangStarted' && c.label === 'p1'), { label: 'p1 goto hung' })
    const t0 = Date.now()
    const closed = await host.postAction({ sessionId: 's-close-loading', action: 'command', command: 'close_tab', args: { label: 'p1' } })
    assert.equal(closed.status, 200, JSON.stringify(closed.body))
    assert.ok(Date.now() - t0 < 3000, `关加载中的标签不应无限等（${Date.now() - t0}ms）`)
    const v2 = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p2' && s.viewId !== v1 ? s.viewId : null }, { timeout: 2000, label: 'p2 after close' })
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === v2), { timeout: 2000, label: 'p2 frame' })
    assert.equal(host.readSpaces().tabs['7'].some((t) => t.label === 'p1'), false)
    const current = host.readSpaces()
    host.writeSpaces({ ...current, gotoReleased: true, gotoReleaseFail: true })
    await nav
    await sleep(150)
    assert.equal(latestState(events).selected, 'p2')
    assert.equal(latestState(events).viewId, v2)
    const input = await host.postAction({ sessionId: 's-close-loading', action: 'input', viewId: v2, events: [{ kind: 'insertText', text: 'p2-ok' }] })
    assert.deepEqual(input.body, { ok: true })
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('连点两次切标签：按顺序停在后点的 p3 并能输入', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  spaces.tabs['7'].push({ label: 'p3', title: 'C', url: 'http://x/c', active: false })
  host.writeSpaces(spaces)
  try {
    const { events, viewId: v1 } = await liveSession(host, 's-double-tab')
    const first = host.postAction({ sessionId: 's-double-tab', action: 'command', command: 'select_tab', args: { label: 'p2' } })
    await sleep(10)
    const second = host.postAction({ sessionId: 's-double-tab', action: 'command', command: 'select_tab', args: { label: 'p3' } })
    const [r2, r3] = await Promise.all([first, second])
    assert.equal(r2.status, 200, JSON.stringify(r2.body))
    assert.equal(r3.status, 200, JSON.stringify(r3.body))
    const v3 = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p3' && s.viewId !== v1 ? s.viewId : null }, { timeout: 2000, label: 'p3 active' })
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === v3), { timeout: 2000, label: 'p3 frame' })
    await sleep(150)
    assert.equal(latestState(events).selected, 'p3')
    const input = await host.postAction({ sessionId: 's-double-tab', action: 'input', viewId: v3, events: [{ kind: 'insertText', text: 'on-p3' }] })
    assert.deepEqual(input.body, { ok: true })
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

// ---------- 第 5 版：导航放进短命子进程，主进程不查会等网页的响应 ----------
function measureWithin(ms, label, fn) {
  return (async () => {
    const t0 = Date.now()
    const work = Promise.resolve().then(fn)
    work.catch(() => {})
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} 超过 ${ms / 1000} 秒未完成`)), ms))
    const value = await Promise.race([work, timeout])
    return { value, ms: Date.now() - t0 }
  })()
}
function navTempDirs(tmp) {
  try { return fs.readdirSync(tmp).filter((name) => name.startsWith('dsh-ego-nav-')) } catch { return [] }
}
async function waitNoNavTemp(tmp, label = '导航临时文件删净') {
  await waitFor(() => navTempDirs(tmp).length === 0, { timeout: 4000, label })
}
function spawnAssistantOpen(host, { spaceId = 7, label = 'p1', url = 'http://x/assistant-hang' } = {}) {
  const code = `const list=await listTaskSpaces(); const s=list.find(x=>x.id===${Number(spaceId)}); if(!s) throw new Error('no space'); const t=await useTaskSpace(s.id); await t.page(${JSON.stringify(label)}).goto(${JSON.stringify(url)},{waitUntil:'domcontentloaded',timeout:60000}); console.log('ASSIST_DONE')`
  const child = spawn(fakeEgo, ['nodejs', '-e', code], {
    env: { ...process.env, FAKE_EGO_SPACES: host.spacesFile, FAKE_EGO_LOG: host.logFile },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  let err = ''
  child.stdout.on('data', (d) => { out += String(d) })
  child.stderr.on('data', (d) => { err += String(d) })
  const done = new Promise((resolve) => child.on('close', (codeValue, signal) => resolve({ code: codeValue, signal, out, err })))
  return { child, done, output: () => out, error: () => err }
}

test('假 ego：环境变量不传进脚本（bridge 和导航子进程拿不到调用方环境）', { skip }, async () => {
  const root = tempRoot()
  const spacesFile = path.join(root, 'spaces.json')
  fs.writeFileSync(spacesFile, JSON.stringify({ spaces: [], tabs: {} }))
  try {
    const script = "console.log(JSON.stringify({ fake: !!process.env.FAKE_EGO_SPACES, ego: !!process.env.EGO_BROWSER_PATH, panel: !!process.env.WORKBENCH_EGO_PANEL_DATA_DIR }))"
    const out = await new Promise((resolve, reject) => {
      const p = spawn(fakeEgo, ['nodejs', '-e', script], { env: { ...process.env, FAKE_EGO_SPACES: spacesFile, EGO_BROWSER_PATH: fakeEgo, WORKBENCH_EGO_PANEL_DATA_DIR: root }, stdio: ['ignore', 'pipe', 'pipe'] })
      let text = ''
      p.stdout.on('data', (d) => { text += String(d) })
      p.on('close', () => resolve(text.trim()))
      p.on('error', reject)
    })
    assert.deepEqual(JSON.parse(out), { fake: false, ego: false, panel: false })
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('另一个进程（助手）打开打不开的网页：切标签、打字、新建、关标签、另一空间都 1 秒内；切回再切走也正常', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  spaces.spaces.push({ id: 9, name: 'other', ownership: 'agent' })
  spaces.tabs['9'] = [{ label: 'p1', title: 'Other', url: 'http://x/other', active: true }]
  spaces.gotoReleased = false
  spaces.hangGotoLabel = 'p1'
  host.writeSpaces(spaces)
  const assistant = spawnAssistantOpen(host, { spaceId: 7, label: 'p1', url: 'http://x/assistant-hang' })
  let events
  try {
    const live = await liveSession(host, 's-assist-hang')
    events = live.events
    await waitFor(() => host.calls().some((c) => c.kind === 'gotoHangStarted' && c.label === 'p1' && c.url === 'http://x/assistant-hang'), { timeout: 5000, label: 'assistant goto hung' })
    const sw = await measureWithin(1000, '切到网页二', () => host.postAction({ sessionId: 's-assist-hang', action: 'command', command: 'select_tab', args: { label: 'p2' } }))
    assert.equal(sw.value.status, 200, JSON.stringify(sw.value.body))
    const v2 = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p2' && s.viewId !== live.viewId ? s.viewId : null }, { timeout: 1000, label: 'p2 view' })
    assert.notEqual(latestState(events).navigateBusy, true, '助手打开的网页没有记录，不显示正在打开')
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === v2), { timeout: 1000, label: 'p2 frame' })
    const inp = await measureWithin(1000, '网页二打字', () => host.postAction({ sessionId: 's-assist-hang', action: 'input', viewId: v2, events: [{ kind: 'insertText', text: 'assist-p2' }] }))
    assert.deepEqual(inp.value.body, { ok: true })
    const created = await measureWithin(1000, '新建标签', () => host.postAction({ sessionId: 's-assist-hang', action: 'command', command: 'new_tab', args: {} }))
    assert.equal(created.value.status, 200, JSON.stringify(created.value.body))
    const v3 = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p3' ? s.viewId : null }, { timeout: 1000, label: 'p3 view' })
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === v3), { timeout: 1000, label: 'p3 frame' })
    const closedP2 = await measureWithin(1000, '关网页二', () => host.postAction({ sessionId: 's-assist-hang', action: 'command', command: 'close_tab', args: { label: 'p2' } }))
    assert.equal(closedP2.value.status, 200, JSON.stringify(closedP2.value.body))
    const backP1 = await measureWithin(1000, '切回网页一', () => host.postAction({ sessionId: 's-assist-hang', action: 'command', command: 'select_tab', args: { label: 'p1' } }))
    assert.equal(backP1.value.status, 200, JSON.stringify(backP1.value.body))
    const backState = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p1' && s.tabs?.some((t) => t.label === 'p1') ? s : null }, { timeout: 1000, label: 'p1 busy view' })
    assert.ok(backState.tabs.some((t) => t.label === 'p3'), '切回网页一时标签栏还在')
    const away = await measureWithin(1000, '再切走', () => host.postAction({ sessionId: 's-assist-hang', action: 'command', command: 'select_tab', args: { label: 'p3' } }))
    assert.equal(away.value.status, 200, JSON.stringify(away.value.body))
    // 另一个空间照常：另起进程操作 other 空间也要 1 秒内完成
    const other = await new Promise((resolve, reject) => {
      const code = "const list=await listTaskSpaces(); const s=list.find(x=>x.id===9); const t=await useTaskSpace(s.id); const tabs=await t.tabs(); const p=await t.newPage(); console.log(JSON.stringify({tabs:tabs.map(x=>x.label),n:p.label}))"
      const p = spawn(fakeEgo, ['nodejs', '-e', code], { env: { ...process.env, FAKE_EGO_SPACES: host.spacesFile, FAKE_EGO_LOG: host.logFile }, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      p.stdout.on('data', (d) => { out += String(d) })
      p.on('close', (codeValue) => resolve({ code: codeValue, out: out.trim() }))
      p.on('error', reject)
      setTimeout(() => { try { p.kill() } catch {}; reject(new Error('另一空间操作超时')) }, 1000).unref()
    })
    assert.equal(other.code, 0)
    assert.equal(JSON.parse(other.out).tabs[0], 'p1')
  } finally {
    const now = host.readSpaces()
    host.writeSpaces({ ...now, gotoReleased: true })
    try { assistant.child.kill() } catch {}
    await Promise.race([assistant.done, sleep(2000)])
    events?.close()
    await host.dispose()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('导航子进程里只剩等待时不会提前退出（父进程计时器不 unref）', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  host.writeSpaces(spaces)
  try {
    await liveSession(host, 's-nav-child-alive')
    const nav = await host.postAction({ sessionId: 's-nav-child-alive', action: 'command', command: 'navigate', args: { url: 'http://x/back-history' } })
    assert.equal(nav.status, 200, JSON.stringify(nav.body))
    const spaces2 = host.readSpaces()
    spaces2.hangWaitLoadStateLabel = 'p1'
    host.writeSpaces(spaces2)
    const back = host.postAction({ sessionId: 's-nav-child-alive', action: 'command', command: 'back' })
    back.catch(() => {})
    const outcome = await Promise.race([
      back.then((r) => ({ settled: 'ok', status: r.status, body: r.body }), (e) => ({ settled: 'error', message: String(e && e.message || e) })),
      sleep(1200).then(() => ({ settled: 'pending' })),
    ])
    assert.equal(outcome.settled, 'pending', `子进程只剩等待时应一直活着，不能提前退出：${JSON.stringify(outcome)}`)
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('律师从地址栏打开一直不返回的网页：忙闲按标签记，切回显示正在打开、可再切走，迟到结果不影响网页二', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  spaces.hangGotoLabel = 'p1'
  spaces.gotoReleased = false
  host.writeSpaces(spaces)
  try {
    const { events, viewId: v1 } = await liveSession(host, 's-busy-reopen')
    const nav = host.postAction({ sessionId: 's-busy-reopen', action: 'command', command: 'navigate', args: { url: 'http://x/slow' } })
    nav.catch(() => {})
    await waitFor(() => host.calls().some((c) => c.kind === 'gotoHangStarted' && c.label === 'p1'), { label: 'p1 goto hung' })
    const busyP1 = await waitFor(() => { const s = latestState(events); return s && s.viewId === v1 && s.navigateBusy === true ? s : null }, { timeout: 1000, label: 'p1 navigateBusy' })
    assert.equal(busyP1.info?.url, 'http://example.test/', '正在打开时网址标题仍照 tabs 显示')
    const sw = await host.postAction({ sessionId: 's-busy-reopen', action: 'command', command: 'select_tab', args: { label: 'p2' } })
    assert.equal(sw.status, 200, JSON.stringify(sw.body))
    const p2State = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p2' && s.viewId !== v1 ? s : null }, { timeout: 1000, label: 'p2 view' })
    assert.equal(p2State.navigateBusy, false, '网页二不受网页一忙闲影响')
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === p2State.viewId), { timeout: 1000, label: 'p2 frame' })
    // 网页二地址栏、刷新、弹窗都能用
    const p2Nav = await host.postAction({ sessionId: 's-busy-reopen', action: 'command', command: 'navigate', args: { url: 'http://x/p2-next' } })
    assert.equal(p2Nav.status, 200, JSON.stringify(p2Nav.body))
    const p2Reload = await host.postAction({ sessionId: 's-busy-reopen', action: 'reload' })
    assert.equal(p2Reload.status, 200, JSON.stringify(p2Reload.body))
    const dialogSpaces = host.readSpaces()
    dialogSpaces.dialogs = { 7: { type: 'alert', message: '网页二弹窗', trigger: 'keyDown', label: 'p2' } }
    host.writeSpaces(dialogSpaces)
    await host.postAction({ sessionId: 's-busy-reopen', action: 'input', viewId: p2State.viewId, events: [{ kind: 'keyDown', key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' }] })
    const p2DialogId = await waitFor(() => {
      const d = [...events.res.messages()].reverse().find((m) => m.type === 'dialog' && m.dialog)?.dialog
      return d && d.message === '网页二弹窗' ? d.id : null
    }, { timeout: 2000, label: 'p2 dialog' })
    const accepted = await host.postAction({ sessionId: 's-busy-reopen', action: 'command', command: 'accept_dialog', args: { dialogId: p2DialogId } })
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body))
    // 切回正在打开的网页一：新 view，忙闲 true（工具条仍在忙），但已 enable 过的标签直接取画面，来新画面后能操作
    const back = await measureWithin(1000, '切回网页一', () => host.postAction({ sessionId: 's-busy-reopen', action: 'command', command: 'select_tab', args: { label: 'p1' } }))
    assert.equal(back.value.status, 200, JSON.stringify(back.value.body))
    const b1 = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p1' && s.viewId !== v1 && s.viewId !== p2State.viewId ? s : null }, { timeout: 1000, label: 'p1 new busy view' })
    assert.equal(b1.navigateBusy, true, '切回正在打开的标签仍显示忙闲')
    assert.equal(b1.info?.url, 'http://example.test/')
    assert.deepEqual(b1.tabs.map((t) => t.label), ['p1', 'p2'])
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === b1.viewId), { timeout: 1500, label: 'busy p1 frame' })
    const duringNav = await host.postAction({ sessionId: 's-busy-reopen', action: 'input', viewId: b1.viewId, events: [
      { kind: 'insertText', text: 'during-nav-once' },
      { kind: 'mouseDown', x: 10, y: 10, button: 'left', buttons: 1, clickCount: 1 },
      { kind: 'mouseUp', x: 10, y: 10, button: 'left', buttons: 0, clickCount: 1 },
    ] })
    assert.deepEqual(duringNav.body, { ok: true }, '导航期间输入照常送')
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.method === 'Input.insertText' && c.params?.text === 'during-nav-once').length, 1, '每个输入只送一次')
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mousePressed' && c.label === 'p1').length, 1, '点击只送一次')
    const busyCheck = await host.postAction({ sessionId: 's-busy-reopen', action: 'command', command: 'navigate', args: { url: 'http://x/second' } })
    assert.equal(busyCheck.status, 500)
    assert.equal(busyCheck.body.error, '这个网页正在打开，请稍后再试。')
    const away = await measureWithin(1000, '再切走', () => host.postAction({ sessionId: 's-busy-reopen', action: 'command', command: 'select_tab', args: { label: 'p2' } }))
    assert.equal(away.value.status, 200, JSON.stringify(away.value.body))
    const p2Again = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p2' && s.viewId !== b1.viewId ? s : null }, { timeout: 1000, label: 'p2 again view' })
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === p2Again.viewId), { timeout: 1000, label: 'p2 again frame' })
    // 迟到成功不影响网页二
    const now = host.readSpaces()
    host.writeSpaces({ ...now, gotoReleased: true, gotoReleaseFail: false })
    const navDone = await nav
    assert.equal(navDone.status, 200, JSON.stringify(navDone.body))
    await sleep(200)
    const after = latestState(events)
    assert.equal(after.selected, 'p2')
    assert.equal(after.viewId, p2Again.viewId, '迟到的网页一结果不换掉网页二')
    const lastFrame = [...events.res.messages()].reverse().find((m) => m.type === 'frame' && m.data)
    assert.equal(lastFrame.viewId, p2Again.viewId)
    // 切回网页一已不再忙，开始取画面
    const backAgain = await host.postAction({ sessionId: 's-busy-reopen', action: 'command', command: 'select_tab', args: { label: 'p1' } })
    assert.equal(backAgain.status, 200, JSON.stringify(backAgain.body))
    const p1Ready = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p1' && s.navigateBusy === false ? s : null }, { timeout: 1500, label: 'p1 ready after nav' })
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === p1Ready.viewId), { timeout: 1500, label: 'p1 frame after nav' })
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('导航没返回时网页弹 confirm 再弹 alert，都能点；点完导航结束后忙闲正常清掉', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  spaces.hangGotoLabel = 'p1'
  spaces.gotoReleased = false
  spaces.dialogs = { 7: { type: 'confirm', message: '导航中确认', trigger: 'keyDown', second: { type: 'alert', message: '导航中提示', settleDelayMs: 0 } } }
  host.writeSpaces(spaces)
  try {
    const { events, viewId } = await liveSession(host, 's-nav-dialog')
    const nav = host.postAction({ sessionId: 's-nav-dialog', action: 'command', command: 'navigate', args: { url: 'http://x/slow-dialog' } })
    nav.catch(() => {})
    await waitFor(() => host.calls().some((c) => c.kind === 'gotoHangStarted' && c.label === 'p1'), { label: 'p1 goto hung' })
    await waitFor(() => latestState(events)?.navigateBusy === true, { timeout: 1000, label: 'navigateBusy true' })
    const key = [{ kind: 'keyDown', key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' }]
    assert.deepEqual((await host.postAction({ sessionId: 's-nav-dialog', action: 'input', viewId, events: key })).body, { ok: true })
    const confirmId = await waitFor(() => {
      const d = [...events.res.messages()].reverse().find((m) => m.type === 'dialog' && m.dialog?.type === 'confirm' && m.dialog?.message === '导航中确认')?.dialog
      return d?.id || null
    }, { label: 'confirm while navigating' })
    const ca = await host.postAction({ sessionId: 's-nav-dialog', action: 'command', command: 'accept_dialog', args: { dialogId: confirmId } })
    assert.equal(ca.status, 200, JSON.stringify(ca.body))
    const alertId = await waitFor(() => {
      const d = [...events.res.messages()].reverse().find((m) => m.type === 'dialog' && m.dialog?.type === 'alert' && m.dialog?.message === '导航中提示')?.dialog
      return d && d.id !== confirmId ? d.id : null
    }, { timeout: 3000, label: 'alert after confirm while navigating' })
    const aa = await host.postAction({ sessionId: 's-nav-dialog', action: 'command', command: 'accept_dialog', args: { dialogId: alertId } })
    assert.equal(aa.status, 200, JSON.stringify(aa.body))
    await waitFor(() => events.res.messages().some((m) => m.type === 'dialog' && m.dialog === null), { label: 'both dialogs closed' })
    assert.equal(latestState(events)?.navigateBusy, true, '导航还没返回时仍忙')
    const now = host.readSpaces()
    host.writeSpaces({ ...now, gotoReleased: true, gotoReleaseFail: false })
    const done = await nav
    assert.equal(done.status, 200, JSON.stringify(done.body))
    await waitFor(() => { const s = latestState(events); return s && s.navigateBusy === false }, { timeout: 1500, label: 'navigateBusy cleared after nav' })
    assert.equal(host.calls().filter((c) => c.kind === 'acceptDialog' || c.kind === 'cdp' && c.method === 'Page.handleJavaScriptDialog').length, 2, '两个弹窗各点一次')
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.label === 'p1' && c.method === 'Page.startScreencast').length, 1, '导航期间画面没有中断，只开始过一次')
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

for (const mode of ['reload', 'back', 'forward']) {
  test(`${mode === 'reload' ? '刷新' : mode === 'back' ? '后退' : '前进'}一直不返回时：切标签和输入 1 秒内完成`, { skip }, async () => {
    const root = tempRoot()
    const host = createHost(root)
    const spaces = host.readSpaces()
    const p1 = spaces.tabs['7'][0]
    if (mode === 'reload') {
      spaces.hangReloadLabel = 'p1'
    } else if (mode === 'back') {
      p1.url = 'http://x/b'; p1.title = 'B'; p1.history = ['http://x/a', 'http://x/b']; p1.historyIndex = 1
      spaces.hangHistoryNavigationLabel = 'p1'
    } else {
      p1.url = 'http://x/a'; p1.title = 'A'; p1.history = ['http://x/a', 'http://x/b']; p1.historyIndex = 0
      spaces.hangHistoryNavigationLabel = 'p1'
    }
    spaces.gotoReleased = false
    spaces.tabs['7'].push({ label: 'p2', title: 'B2', url: 'http://x/b2', active: false })
    host.writeSpaces(spaces)
    try {
      const { events } = await liveSession(host, `s-${mode}-hang`)
      const pending = mode === 'reload'
        ? host.postAction({ sessionId: `s-${mode}-hang`, action: 'reload' })
        : host.postAction({ sessionId: `s-${mode}-hang`, action: 'command', command: mode, args: {} })
      pending.catch(() => {})
      const hungKind = mode === 'reload' ? 'reload' : 'history'
      await waitFor(() => host.calls().some((c) => c.kind === 'gotoHangStarted' && c.navKind === hungKind && c.label === 'p1'), { timeout: 3000, label: `${mode} hung` })
      const sw = await measureWithin(1000, '切标签', () => host.postAction({ sessionId: `s-${mode}-hang`, action: 'command', command: 'select_tab', args: { label: 'p2' } }))
      assert.equal(sw.value.status, 200, JSON.stringify(sw.value.body))
      const v2 = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p2' ? s.viewId : null }, { timeout: 1000, label: 'p2 view' })
      await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === v2), { timeout: 1000, label: 'p2 frame' })
      const inp = await measureWithin(1000, '打字', () => host.postAction({ sessionId: `s-${mode}-hang`, action: 'input', viewId: v2, events: [{ kind: 'insertText', text: `on-p2-${mode}` }] }))
      assert.deepEqual(inp.value.body, { ok: true })
      const now = host.readSpaces()
      host.writeSpaces({ ...now, gotoReleased: true })
      const done = await pending
      assert.equal(done.status, 200, JSON.stringify(done.body))
      events.close()
    } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
  })
}

test('导航子进程正常、超时、被结束、启动失败、没有结果退出：忙闲清掉、中文报错或原报错、临时目录删净、重开能成功', { skip }, async () => {
  const root = tempRoot()
  const tmp = path.join(root, 'tmp')
  fs.mkdirSync(tmp)
  const oldTmp = process.env.TMPDIR
  process.env.TMPDIR = tmp
  const cliCopy = path.join(root, 'fake-ego-cli.mjs')
  fs.copyFileSync(fakeEgo, cliCopy)
  fs.chmodSync(cliCopy, 0o755)
  const host = createHost(root, { cli: cliCopy })
  try {
    const spaces = host.readSpaces()
    spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
    host.writeSpaces(spaces)
    const { events } = await liveSession(host, 's-lifecycle')
    const assertBusyCleared = async (viewId) => {
      await waitFor(() => { const s = latestState(events); return s && s.viewId === viewId && s.navigateBusy === false }, { timeout: 1000, label: 'busy cleared' })
      await waitNoNavTemp(tmp)
    }
    // 正常
    const ok = await host.postAction({ sessionId: 's-lifecycle', action: 'command', command: 'navigate', args: { url: 'http://x/next' } })
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.equal(ok.body.result.url, 'http://x/next')
    let st = await waitFor(() => { const s = latestState(events); return s && s.info?.url === 'http://x/next' ? s : null }, { timeout: 1500, label: 'normal url' })
    await assertBusyCleared(st.viewId)
    await waitFor(() => { const s = latestState(events); return s && s.history?.canGoBack === true }, { timeout: 1500, label: 'history updated in child' })
    // 超时：按原 page.goto 超时报错，忙闲清掉并能再次打开
    const spaces2 = host.readSpaces()
    host.writeSpaces({ ...spaces2, hangGotoLabel: 'p1', gotoReleased: false })
    const timed = await host.postAction({ sessionId: 's-lifecycle', action: 'command', command: 'navigate', args: { url: 'http://x/timeout', timeoutMs: 120 } })
    assert.equal(timed.status, 500)
    assert.match(timed.body.error, /timed out/i)
    await assertBusyCleared(st.viewId)
    const spaces3 = host.readSpaces()
    host.writeSpaces({ ...spaces3, hangGotoLabel: '', gotoReleased: true, gotoReleaseFail: false })
    const reok = await host.postAction({ sessionId: 's-lifecycle', action: 'command', command: 'navigate', args: { url: 'http://x/after-timeout' } })
    assert.equal(reok.status, 200, JSON.stringify(reok.body))
    await assertBusyCleared(st.viewId)
    // 没有结果就退出：父进程中文报错并清理没被读的临时文件
    const spaces4 = host.readSpaces()
    host.writeSpaces({ ...spaces4, navSilentOnce: true })
    const silent = await host.postAction({ sessionId: 's-lifecycle', action: 'command', command: 'navigate', args: { url: 'http://x/silent' } })
    assert.equal(silent.status, 500)
    assert.match(silent.body.error, /网页操作没有返回结果/)
    await assertBusyCleared(st.viewId)
    const reok2 = await host.postAction({ sessionId: 's-lifecycle', action: 'command', command: 'navigate', args: { url: 'http://x/after-silent' } })
    assert.equal(reok2.status, 200, JSON.stringify(reok2.body))
    await assertBusyCleared(st.viewId)
    // 启动失败：删掉命令行里的可执行文件，导航子进程起不来
    fs.unlinkSync(cliCopy)
    const failStart = await host.postAction({ sessionId: 's-lifecycle', action: 'command', command: 'navigate', args: { url: 'http://x/no-cli' } })
    assert.equal(failStart.status, 500)
    assert.match(failStart.body.error, /无法启动网页进程/)
    await assertBusyCleared(st.viewId)
    fs.copyFileSync(fakeEgo, cliCopy)
    fs.chmodSync(cliCopy, 0o755)
    const reok3 = await host.postAction({ sessionId: 's-lifecycle', action: 'command', command: 'navigate', args: { url: 'http://x/after-startfail' } })
    assert.equal(reok3.status, 200, JSON.stringify(reok3.body))
    await assertBusyCleared(st.viewId)
    // 中途被结束且临时文件还没被读：子进程慢启动时关掉网页一
    const spaces5 = host.readSpaces()
    host.writeSpaces({ ...spaces5, navDelayOnceMs: 2000 })
    const pending = host.postAction({ sessionId: 's-lifecycle', action: 'command', command: 'navigate', args: { url: 'http://x/slow-start' } })
    pending.catch(() => {})
    await waitFor(() => navTempDirs(tmp).length > 0, { timeout: 1500, label: 'nav temp created' })
    const closed = await measureWithin(1000, '关加载中的网页一', () => host.postAction({ sessionId: 's-lifecycle', action: 'command', command: 'close_tab', args: { label: 'p1' } }))
    assert.equal(closed.value.status, 200, JSON.stringify(closed.value.body))
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.method === 'Page.stopLoading' && c.label === 'p1').length, 0, '关标签不另发 stopLoading')
    const killedReply = await pending
    assert.equal(killedReply.status, 500)
    assert.match(killedReply.body.error, /网页操作已取消/)
    await waitNoNavTemp(tmp)
    const v2 = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p2' ? s.viewId : null }, { timeout: 1000, label: 'p2 after close' })
    const again = await host.postAction({ sessionId: 's-lifecycle', action: 'command', command: 'new_tab', args: { url: 'http://x/reopened' } })
    assert.equal(again.status, 200, JSON.stringify(again.body))
    assert.equal(again.body.result.url, 'http://x/reopened')
    const reopened = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p3' && s.navigateBusy === false ? s : null }, { timeout: 1500, label: 'new tab opened and not busy' })
    await assertBusyCleared(reopened.viewId)
    events.close()
  } finally {
    await host.dispose()
    if (oldTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTmp
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('网页一在打开时停用面板、重新连接：导航子进程退出，临时文件删净', { skip }, async () => {
  const root = tempRoot()
  const tmp = path.join(root, 'tmp')
  fs.mkdirSync(tmp)
  const oldTmp = process.env.TMPDIR
  process.env.TMPDIR = tmp
  const host = createHost(root, { config: { reclaimGraceMs: 0 } })
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  spaces.hangGotoLabel = 'p1'
  spaces.gotoReleased = false
  host.writeSpaces(spaces)
  try {
    const events = host.openEvents('s-stop-nav')
    await host.runTool(`ego-browser nodejs -e "await useTaskSpace('trip')"`, { sessionId: 's-stop-nav', output: '[7 "trip" ready: p1 "Flights"]' })
    await waitFor(() => latestState(events)?.viewId, { label: 'live' })
    const nav = host.postAction({ sessionId: 's-stop-nav', action: 'command', command: 'navigate', args: { url: 'http://x/hang-stop' } })
    nav.catch(() => {})
    await waitFor(() => host.calls().some((c) => c.kind === 'gotoHangStarted' && c.label === 'p1'), { label: 'goto hung' })
    const beforePids = host.calls().filter((c) => c.kind === 'start').map((c) => c.pid)
    assert.ok(beforePids.length >= 2, 'worker 和导航子进程都已启动')
    // 重新连接：旧 worker 和导航子进程退出；新 worker 可用，之后还能打开同一标签
    const re = await host.postAction({ sessionId: 's-stop-nav', action: 'reconnect' })
    assert.equal(re.status, 200)
    await waitFor(() => beforePids.every((pid) => { try { process.kill(pid, 0); return false } catch { return true } }), { timeout: 4000, label: '旧 worker 和导航子进程退出' })
    await waitNoNavTemp(tmp)
    await waitFor(() => host.calls().some((c) => c.kind === 'cdp' && c.method === 'Page.stopLoading' && c.label === 'p1'), { timeout: 1500, label: '重新连接前旧进程发 stopLoading' })
    await waitFor(() => { const s = latestState(events); return s && s.viewId && !s.notice ? s : null }, { timeout: 5000, label: 'new worker live' })
    const now = host.readSpaces()
    host.writeSpaces({ ...now, hangGotoLabel: '', gotoReleased: true, gotoReleaseFail: false })
    const again = await host.postAction({ sessionId: 's-stop-nav', action: 'command', command: 'navigate', args: { url: 'http://x/after-reconnect' } })
    assert.equal(again.status, 200, JSON.stringify(again.body))
    await waitNoNavTemp(tmp)
    // 停用面板（最后一个订阅者离开）：worker 和导航子进程退出
    host.writeSpaces({ ...host.readSpaces(), hangGotoLabel: 'p1', gotoReleased: false })
    const nav2 = host.postAction({ sessionId: 's-stop-nav', action: 'command', command: 'navigate', args: { url: 'http://x/hang-dispose' } })
    nav2.catch(() => {})
    await waitFor(() => host.calls().filter((c) => c.kind === 'gotoHangStarted').length >= 2, { label: 'second goto hung' })
    const pidsBeforeDispose = host.calls().filter((c) => c.kind === 'start').map((c) => c.pid)
    events.close()
    await waitFor(() => pidsBeforeDispose.every((pid) => { try { process.kill(pid, 0); return false } catch { return true } }), { timeout: 5000, label: '停用后所有进程退出' })
    await waitFor(() => host.calls().filter((c) => c.kind === 'cdp' && c.method === 'Page.stopLoading' && c.label === 'p1').length >= 2, { timeout: 1500, label: '停用时发 stopLoading' })
    await waitNoNavTemp(tmp)
  } finally {
    await host.dispose()
    if (oldTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTmp
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})


test('假 ego：别的进程在网页一导航未返回时，本进程查 info 一直等待并占住本进程页面命令锁，tabs 仍可用', { skip }, async () => {
  const root = tempRoot()
  const spacesFile = path.join(root, 'spaces.json')
  const logFile = path.join(root, 'calls.log')
  fs.writeFileSync(spacesFile, JSON.stringify({
    spaces: [{ id: 7, name: 'trip', ownership: 'agent' }],
    tabs: { 7: [{ label: 'p1', title: 'A', url: 'http://x/a', active: true }, { label: 'p2', title: 'B', url: 'http://x/b', active: false }] },
    hangGotoLabel: 'p1', gotoReleased: false,
  }))
  const helperEnv = { ...process.env, FAKE_EGO_SPACES: spacesFile, FAKE_EGO_LOG: logFile }
  const aCode = "const t=await useTaskSpace(7); await t.page('p1').goto('http://x/hang',{timeout:60000})"
  const a = spawn(fakeEgo, ['nodejs', '-e', aCode], { env: helperEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let b
  try {
    await waitFor(() => fs.existsSync(logFile) && fs.readFileSync(logFile, 'utf8').includes('gotoHangStarted'), { timeout: 3000, label: 'A goto hung' })
    const bCode = `const t=await useTaskSpace(7); const p1=t.page('p1'); const p2=t.page('p2'); const t0=Date.now();
p1.info().then(()=>console.log('P1_INFO '+(Date.now()-t0))).catch((e)=>console.log('P1_ERR '+e.message));
setTimeout(()=>{ const t1=Date.now(); p2.info().then(()=>console.log('P2_INFO '+(Date.now()-t1))).catch((e)=>console.log('P2_ERR '+e.message)); }, 50);
setTimeout(()=>{ const t1=Date.now(); t.tabs().then(()=>console.log('TABS '+(Date.now()-t1))).catch((e)=>console.log('TABS_ERR '+e.message)); }, 100);
setTimeout(()=>process.exit(0), 2500);`
    b = spawn(fakeEgo, ['nodejs', '-e', bCode], { env: helperEnv, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    b.stdout.on('data', (d) => { out += String(d) })
    await waitFor(() => out.includes('TABS '), { timeout: 800, label: 'tabs fast while foreign nav pending' })
    assert.match(out, /TABS \d+/)
    assert.ok(Number(/TABS (\d+)/.exec(out)[1]) < 500, 'tabs 不被别的进程的导航等待拖住')
    await sleep(200)
    assert.equal(out.includes('P1_INFO'), false, '别的进程在网页一导航未返回时，本进程 info 一直不返回')
    assert.equal(out.includes('P2_INFO'), false, 'info 等待时占住本进程页面命令锁')
    const state = JSON.parse(fs.readFileSync(spacesFile, 'utf8'))
    state.gotoReleased = true
    writeJsonFile(spacesFile, state)
    await waitFor(() => out.includes('P1_INFO') && out.includes('P2_INFO'), { timeout: 2500, label: 'info returns after nav released' })
  } finally {
    try { b?.kill() } catch {}
    try { a.kill() } catch {}
    await sleep(50)
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('取消导航：请求超时发 cancel，导航子进程退出、忙闲清掉、临时文件删净，同一标签可重新打开', { skip }, async () => {
  const root = tempRoot()
  const tmp = path.join(root, 'tmp')
  fs.mkdirSync(tmp)
  const spacesFile = path.join(root, 'spaces.json')
  const logFile = path.join(root, 'calls.log')
  fs.writeFileSync(spacesFile, JSON.stringify({
    spaces: [{ id: 7, name: 'trip', ownership: 'agent' }],
    tabs: { 7: [{ label: 'p1', title: 'A', url: 'http://x/a', active: true }, { label: 'p2', title: 'B', url: 'http://x/b', active: false }] },
    hangGotoLabel: 'p1', gotoReleased: false,
  }))
  const envKeys = ['TMPDIR', 'EGO_BROWSER_PATH', 'FAKE_EGO_SPACES', 'FAKE_EGO_LOG']
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]))
  process.env.TMPDIR = tmp
  process.env.EGO_BROWSER_PATH = fakeEgo
  process.env.FAKE_EGO_SPACES = spacesFile
  process.env.FAKE_EGO_LOG = logFile
  const bridge = new EgoBridge({ debug() {}, info() {}, warn() {} }, { spaceName: 'trip', frameQuality: 50, frameMaxWidth: 800, frameMaxHeight: 600, frameIntervalMs: 100 }, { spaceName: 'trip', spaceId: 7 })
  try {
    await bridge.start()
    const timeout = await bridge.request('navigate', { url: 'http://x/cancel-me' }, 80).then(() => null, (error) => error)
    assert.ok(timeout && timeout.code === 'timeout', '请求按原时限超时')
    await waitNoNavTemp(tmp, '取消后临时目录删净')
    await waitFor(() => bridge.state?.navigateBusy === false, { timeout: 1500, label: '取消后忙闲清掉' })
    await waitFor(() => {
      const lines = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n') : []
      return lines.some((line) => { try { const j = JSON.parse(line); return j.kind === 'cdp' && j.method === 'Page.stopLoading' && j.label === 'p1' } catch { return false } })
    }, { timeout: 1500, label: '取消后发 stopLoading' })
    const state = JSON.parse(fs.readFileSync(spacesFile, 'utf8'))
    state.hangGotoLabel = ''
    state.gotoReleased = true
    writeJsonFile(spacesFile, state)
    const value = await bridge.request('navigate', { url: 'http://x/after-cancel' }, 5000)
    assert.equal(value.url, 'http://x/after-cancel')
    await waitNoNavTemp(tmp, '取消后重开成功且临时目录干净')
  } finally {
    await bridge.dispose().catch(() => {})
    for (const key of envKeys) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('假 ego：别的进程导航未返回时 Page.enable 和 page.keyboard 一直不返回并挡住 tabs', { skip }, async () => {
  const root = tempRoot()
  try {
    for (const [name, call] of [
      ['Page.enable', "p1.cdp('Page.enable')"],
      ['page.keyboard', "p1.keyboard.press('a')"],
    ]) {
      const dir = fs.mkdtempSync(path.join(root, 'case-'))
      const spacesFile = path.join(dir, 'spaces.json')
      const logFile = path.join(dir, 'calls.log')
      fs.writeFileSync(spacesFile, JSON.stringify({
        spaces: [{ id: 7, name: 'trip', ownership: 'agent' }],
        tabs: { 7: [{ label: 'p1', title: 'A', url: 'http://x/a', active: true }, { label: 'p2', title: 'B', url: 'http://x/b', active: false }] },
        hangGotoLabel: 'p1', gotoReleased: false,
      }))
      const env = { ...process.env, FAKE_EGO_SPACES: spacesFile, FAKE_EGO_LOG: logFile }
      const a = spawn(fakeEgo, ['nodejs', '-e', "const t=await useTaskSpace(7); await t.page('p1').goto('http://x/hang',{timeout:60000})"], { env, stdio: ['ignore', 'pipe', 'pipe'] })
      const code = `const t=await useTaskSpace(7); const p1=t.page('p1'); ${call}.then(()=>console.log('DONE')).catch((e)=>console.log('ERR '+e.message)); setTimeout(()=>{ t.tabs().then(()=>console.log('TABS_DONE')); }, 100); setTimeout(()=>process.exit(0), 2500);`
      let b = null
      let out = ''
      try {
        await waitFor(() => {
          if (!fs.existsSync(logFile) || !fs.readFileSync(logFile, 'utf8').includes('gotoHangStarted')) return false
          try { return Boolean(JSON.parse(fs.readFileSync(spacesFile, 'utf8')).navigations?.['7:p1']?.pid) } catch { return false }
        }, { timeout: 3000, label: `${name} hang started` })
        b = spawn(fakeEgo, ['nodejs', '-e', code], { env, stdio: ['ignore', 'pipe', 'pipe'] })
        b.stdout.on('data', (d) => { out += String(d) })
        await sleep(400)
        const lines = out.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
        assert.equal(lines.includes('DONE'), false, `${name} 在网页打开未返回时应挂住`)
        assert.equal(lines.includes('TABS_DONE'), false, `${name} 挂住时挡住本进程 tabs`)
        const state = JSON.parse(fs.readFileSync(spacesFile, 'utf8'))
        state.gotoReleased = true
        writeJsonFile(spacesFile, state)
        await waitFor(() => out.includes('DONE') && out.includes('TABS_DONE'), { timeout: 2000, label: `${name} 释放后返回` })
      } finally {
        try { b.kill() } catch {}
        try { a.kill() } catch {}
        await sleep(100)
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('切到助手正在打开、从没看过的标签：1 秒内能再切走并在网页一输入；打开完后画面自动出来', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  spaces.hangGotoLabel = 'p2'
  spaces.gotoReleased = false
  host.writeSpaces(spaces)
  const assistant = spawnAssistantOpen(host, { spaceId: 7, label: 'p2', url: 'http://x/assistant-p2' })
  let events
  try {
    const live = await liveSession(host, 's-unseen-busy')
    events = live.events
    await waitFor(() => host.calls().some((c) => c.kind === 'gotoHangStarted' && c.label === 'p2'), { timeout: 5000, label: 'assistant p2 hang' })
    const toP2 = await measureWithin(1000, '切到助手正在打开的网页二', () => host.postAction({ sessionId: 's-unseen-busy', action: 'command', command: 'select_tab', args: { label: 'p2' } }))
    assert.equal(toP2.value.status, 200, JSON.stringify(toP2.value.body))
    const p2State = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p2' ? s : null }, { timeout: 1000, label: 'p2 selected' })
    assert.equal(p2State.navigateBusy, false, '助手打开的网页不显示正在打开')
    await sleep(250)
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.label === 'p2' && c.method === 'Page.enable').length, 0, '探测没返回前主进程不发 Page.enable')
    const away = await measureWithin(1000, '再切走', () => host.postAction({ sessionId: 's-unseen-busy', action: 'command', command: 'select_tab', args: { label: 'p1' } }))
    assert.equal(away.value.status, 200, JSON.stringify(away.value.body))
    const p1View = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p1' && s.viewId !== live.viewId ? s.viewId : null }, { timeout: 1000, label: 'p1 view' })
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === p1View), { timeout: 1000, label: 'p1 frame' })
    const typed = await measureWithin(1000, '网页一输入', () => host.postAction({ sessionId: 's-unseen-busy', action: 'input', viewId: p1View, events: [{ kind: 'insertText', text: 'p1-typed' }] }))
    assert.deepEqual(typed.value.body, { ok: true })
    // 再切回网页二并停在上面：2 秒探测不返回后继续再探，一直不显示画面；助手打开完后画面自动出来
    const startsBefore = host.calls().filter((c) => c.kind === 'start').length
    const backP2 = await host.postAction({ sessionId: 's-unseen-busy', action: 'command', command: 'select_tab', args: { label: 'p2' } })
    assert.equal(backP2.status, 200, JSON.stringify(backP2.body))
    const p2View = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p2' ? s.viewId : null }, { timeout: 1000, label: 'p2 again view' })
    await sleep(2900)
    assert.equal(events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === p2View), false, '探测没返回前不显示画面')
    assert.ok(host.calls().filter((c) => c.kind === 'start').length - startsBefore >= 2, '2 秒探测超时后会继续再探')
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.label === 'p2' && c.method === 'Page.enable').length, 0, '探测没返回前不发 Page.enable')
    const now = host.readSpaces()
    host.writeSpaces({ ...now, gotoReleased: true })
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === p2View), { timeout: 5000, label: 'p2 frame auto after assistant finished' })
    assert.ok(host.calls().some((c) => c.kind === 'cdp' && c.label === 'p2' && c.method === 'Page.enable'), '打开完后才发 Page.enable')
    events.close()
  } finally {
    const now = host.readSpaces()
    host.writeSpaces({ ...now, gotoReleased: true })
    try { assistant.child.kill() } catch {}
    await Promise.race([assistant.done, sleep(1500)])
    await host.dispose()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('已 enable 过的标签切走再切回直接 startScreencast，不重发 Page.enable', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  host.writeSpaces(spaces)
  try {
    const { events, viewId: v1 } = await liveSession(host, 's-enable-once')
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === v1), { timeout: 1500, label: 'p1 frame' })
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.label === 'p1' && c.method === 'Page.enable').length, 1)
    assert.equal((await host.postAction({ sessionId: 's-enable-once', action: 'command', command: 'select_tab', args: { label: 'p2' } })).status, 200)
    const v2 = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p2' && s.viewId !== v1 ? s.viewId : null }, { timeout: 1000, label: 'p2 view' })
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === v2), { timeout: 1500, label: 'p2 frame' })
    assert.equal((await host.postAction({ sessionId: 's-enable-once', action: 'command', command: 'select_tab', args: { label: 'p1' } })).status, 200)
    const v1b = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p1' && s.viewId !== v1 && s.viewId !== v2 ? s.viewId : null }, { timeout: 1000, label: 'p1 back view' })
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === v1b), { timeout: 1500, label: 'p1 frame back' })
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.label === 'p1' && c.method === 'Page.enable').length, 1, '已 enable 过不重发')
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})


test('交还前提前结束导航子进程：窗口还在就发一次 stopLoading，失败只记日志', { skip }, async () => {
  const root = tempRoot()
  const tmp = path.join(root, 'tmp')
  fs.mkdirSync(tmp)
  const spacesFile = path.join(root, 'spaces.json')
  const logFile = path.join(root, 'calls.log')
  fs.writeFileSync(spacesFile, JSON.stringify({
    spaces: [{ id: 7, name: 'trip', ownership: 'agent' }],
    tabs: { 7: [{ label: 'p1', title: 'A', url: 'http://x/a', active: true }] },
    hangGotoLabel: 'p1', gotoReleased: false,
  }))
  const envKeys = ['TMPDIR', 'EGO_BROWSER_PATH', 'FAKE_EGO_SPACES', 'FAKE_EGO_LOG']
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]))
  process.env.TMPDIR = tmp
  process.env.EGO_BROWSER_PATH = fakeEgo
  process.env.FAKE_EGO_SPACES = spacesFile
  process.env.FAKE_EGO_LOG = logFile
  const logs = []
  const bridge = new EgoBridge({ debug(...a) { logs.push(a.join(' ')) }, info() {}, warn() {} }, { spaceName: 'trip', frameQuality: 50, frameMaxWidth: 800, frameMaxHeight: 600, frameIntervalMs: 100 }, { spaceName: 'trip', spaceId: 7 })
  try {
    await bridge.start()
    const nav = bridge.request('navigate', { url: 'http://x/hang-handoff' }, 0)
    nav.catch(() => {})
    await waitFor(() => fs.existsSync(logFile) && fs.readFileSync(logFile, 'utf8').includes('gotoHangStarted'), { timeout: 3000, label: 'goto hung' })
    const st = JSON.parse(fs.readFileSync(spacesFile, 'utf8'))
    st.failStopLoadingOnce = true
    writeJsonFile(spacesFile, st)
    const handoff = await bridge.request('hand_off', {}, 5000)
    assert.equal(handoff, '已交还网页。')
    await waitFor(() => {
      const lines = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n') : []
      return lines.some((line) => { try { const j = JSON.parse(line); return j.kind === 'cdp' && j.method === 'Page.stopLoading' && j.label === 'p1' } catch { return false } })
    }, { timeout: 1500, label: '交还前发 stopLoading' })
    await waitFor(() => logs.some((line) => line.includes('stopLoading') && line.includes('失败')), { timeout: 1000, label: 'stopLoading 失败只记日志' })
    await waitNoNavTemp(tmp)
  } finally {
    await bridge.dispose().catch(() => {})
    for (const key of envKeys) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('从没 enable 过的标签：主进程先查历史碰到已开弹窗直接显示，不另起探测；关掉后启用取画面', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  spaces.dialogs = { 7: { type: 'alert', message: '探测带回的弹窗', trigger: 'keyDown', label: 'p2' } }
  host.writeSpaces(spaces)
  try {
    const { events, viewId: v1 } = await liveSession(host, 's-probe-dialog')
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === v1), { timeout: 1500, label: 'p1 frame' })
    // 另一个进程在 p2 上触发弹窗（fake 把打开的弹窗记在共享状态里）
    const code = "const t=await useTaskSpace(7); const p=t.page('p2'); try { await p.cdp('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter'}) } catch {}"
    const p = spawn(fakeEgo, ['nodejs', '-e', code], { env: { ...process.env, FAKE_EGO_SPACES: host.spacesFile, FAKE_EGO_LOG: host.logFile }, stdio: ['ignore', 'ignore', 'ignore'] })
    await new Promise((resolve) => p.on('close', resolve))
    const sw = await host.postAction({ sessionId: 's-probe-dialog', action: 'command', command: 'select_tab', args: { label: 'p2' } })
    assert.equal(sw.status, 200, JSON.stringify(sw.body))
    const dialog = await waitFor(() => {
      const d = [...events.res.messages()].reverse().find((m) => m.type === 'dialog' && m.dialog)?.dialog
      return d && d.message === '探测带回的弹窗' ? d : null
    }, { timeout: 2000, label: 'dialog from main info' })
    assert.equal(dialog.type, 'alert')
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.label === 'p2' && c.method === 'Page.enable').length, 0, '看到弹窗时还没启用，不另起探测')
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.label === 'p2' && c.method === 'Page.handleJavaScriptDialog').length, 0, '只显示弹窗，不自动关闭')
    const accept = await host.postAction({ sessionId: 's-probe-dialog', action: 'command', command: 'accept_dialog', args: { dialogId: dialog.id } })
    assert.equal(accept.status, 200, JSON.stringify(accept.body))
    await waitFor(() => events.res.messages().some((m) => m.type === 'dialog' && m.dialog === null), { label: 'dialog cleared' })
    const p2View = await waitFor(() => { const s = latestState(events); return s && s.selected === 'p2' ? s.viewId : null }, { timeout: 2000, label: 'p2 view' })
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === p2View), { timeout: 3000, label: 'p2 frame after dialog closed' })
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.label === 'p2' && c.method === 'Page.enable').length, 1, '关掉弹窗后正常启用一次并取画面')
    assert.equal(host.calls().filter((c) => c.kind === 'cdp' && c.label === 'p2' && c.method === 'Page.handleJavaScriptDialog').length, 0, '不自动关闭')
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

// ---------- 更正 10：等 ego 返回期间换了网页，旧网页的结果一律丢掉 ----------
function setHolds(spacesFile, holds) { writeJsonFile(`${spacesFile}.holds`, holds) }
async function waitHeld(host, name, label) {
  const before = host.calls().filter((c) => c.kind === 'held' && c.name === name && c.label === label).length
  setHolds(host.spacesFile, { [name]: label })
  await waitFor(() => host.calls().filter((c) => c.kind === 'held' && c.name === name && c.label === label).length > before, { timeout: 3000, label: `${label} 的 ${name} 被扣住` })
}
async function selectTab(host, events, sessionId, label) {
  const old = latestState(events)?.viewId
  const reply = await host.postAction({ sessionId, action: 'command', command: 'select_tab', args: { label } })
  assert.equal(reply.status, 200, JSON.stringify(reply.body))
  return await waitFor(() => { const s = latestState(events); return s && s.selected === label && s.viewId !== old ? s.viewId : null }, { timeout: 1500, label: `${label} view` })
}
function insertedTexts(calls) { return calls.filter((c) => c.kind === 'cdp' && c.method === 'Input.insertText').map((c) => `${c.label}:${c.params?.text}`) }

test('网页一的历史查询没返回时切到网页二：迟到后不回推网页一的状态，网页二输入照常', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  host.writeSpaces(spaces)
  try {
    const { events, viewId: v1 } = await liveSession(host, 's-late-history')
    await waitHeld(host, 'history', 'p1')
    const v2 = await selectTab(host, events, 's-late-history', 'p2')
    const mark = events.res.messages().length
    setHolds(host.spacesFile, {})
    await sleep(700)
    const later = events.res.messages().slice(mark).filter((m) => m.type === 'state')
    assert.deepEqual(later.filter((m) => m.state?.viewId === v1), [], '不再推网页一的状态')
    assert.equal(latestState(events).viewId, v2)
    const typed = await host.postAction({ sessionId: 's-late-history', action: 'input', viewId: v2, events: [{ kind: 'insertText', text: 'on-p2' }] })
    assert.deepEqual(typed.body, { ok: true })
    assert.deepEqual(insertedTexts(host.calls()), ['p2:on-p2'])
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

for (const wanted of ['user', 'closed']) {
  test(`网页一的历史查询没返回时进入提示页（${wanted}）：迟到后提示页不被顶掉`, { skip }, async () => {
    const root = tempRoot()
    const host = createHost(root)
    try {
      const { events } = await liveSession(host, 's-late-notice')
      await waitHeld(host, 'history', 'p1')
      const spaces = host.readSpaces()
      if (wanted === 'user') spaces.spaces[0].ownership = 'agentDelegatedToUser'
      else spaces.spaces = []
      host.writeSpaces(spaces)
      await waitFor(() => latestState(events)?.notice === wanted, { timeout: 3000, label: `notice ${wanted}` })
      const mark = events.res.messages().length
      setHolds(host.spacesFile, {})
      await sleep(700)
      const later = events.res.messages().slice(mark).filter((m) => m.type === 'state')
      assert.deepEqual(later.filter((m) => m.state?.notice !== wanted), [], '提示页没被旧网页的状态顶掉')
      assert.equal(latestState(events).notice, wanted)
      events.close()
    } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
  })
}

test('网页一的事件没返回时切到网页二，随后带回弹窗：网页二输入照常、没有多出弹窗；切回网页一能看到、能点', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  spaces.dialogs = { 7: { type: 'confirm', message: '网页一的提示', trigger: 'keyDown', label: 'p1' } }
  host.writeSpaces(spaces)
  try {
    const { events } = await liveSession(host, 's-late-events')
    const v2 = await selectTab(host, events, 's-late-events', 'p2')
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === v2), { timeout: 3000, label: 'p2 frame' })
    setHolds(host.spacesFile, { events: 'p1' })
    const v1b = await selectTab(host, events, 's-late-events', 'p1')
    await waitFor(() => host.calls().some((c) => c.kind === 'held' && c.name === 'events' && c.label === 'p1'), { label: 'p1 events 被扣住' })
    const enter = await host.postAction({ sessionId: 's-late-events', action: 'input', viewId: v1b, events: [{ kind: 'keyDown', key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' }] })
    assert.deepEqual(enter.body, { ok: true })
    const v2b = await selectTab(host, events, 's-late-events', 'p2')
    const mark = events.res.messages().length
    setHolds(host.spacesFile, {})
    await sleep(300)
    assert.deepEqual(events.res.messages().slice(mark).filter((m) => m.type === 'dialog' && m.dialog), [], '网页二上没有多出弹窗')
    const typed = await host.postAction({ sessionId: 's-late-events', action: 'input', viewId: v2b, events: [{ kind: 'insertText', text: 'on-p2' }] })
    assert.deepEqual(typed.body, { ok: true }, '网页二输入不被网页一的弹窗挡住')
    // 丢掉的弹窗事件不会再来一次：切回去靠 startScreencast 报错后查 info 补上。
    const v1c = await selectTab(host, events, 's-late-events', 'p1')
    const dialog = await waitFor(() => events.res.messages().slice(mark).find((m) => m.type === 'dialog' && m.dialog)?.dialog, { timeout: 2000, label: '切回后看到弹窗' })
    assert.equal(dialog.viewId, v1c)
    assert.equal(dialog.message, '网页一的提示')
    const accept = await host.postAction({ sessionId: 's-late-events', action: 'command', command: 'accept_dialog', args: { dialogId: dialog.id } })
    assert.equal(accept.status, 200, JSON.stringify(accept.body))
    assert.equal(host.calls().filter((c) => c.kind === 'acceptDialog' && c.label === 'p1').length, 1, '网页一收到一次')
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === v1c), { timeout: 2000, label: '关掉后画面出来' })
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('网页一的画面确认没返回时切到网页二：放开后网页二的画面没有一帧是网页一的内容', { skip }, async () => {
  const root = tempRoot()
  // 发送间隔放大到 1 秒，放开时一定还没到间隔。
  const host = createHost(root, { config: { frameIntervalMs: 1000 } })
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  host.writeSpaces(spaces)
  try {
    const { events, viewId: v1 } = await liveSession(host, 's-late-ack')
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === v1), { timeout: 3000, label: 'p1 frame' })
    await waitHeld(host, 'ack', 'p1')
    const v2 = await selectTab(host, events, 's-late-ack', 'p2')
    const mark = events.res.messages().length
    await waitFor(() => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === v2), { timeout: 4000, label: 'p2 frame' })
    // 网页二不再变化，没有自己的新画面盖掉残留的那帧。
    const now = host.readSpaces()
    now.tabs['7'].find((tab) => tab.label === 'p2').streaming = false
    host.writeSpaces(now)
    await sleep(150)
    setHolds(host.spacesFile, {})
    await sleep(1500)
    const frames = events.res.messages().slice(mark).filter((m) => m.type === 'frame' && m.data)
    assert.ok(frames.length > 0)
    for (const frame of frames) {
      assert.equal(frame.viewId, v2, '切走后不再发网页一的画面')
      assert.equal(Buffer.from(frame.data, 'base64').toString(), 'frame-7-p2', '网页二的画面不能是网页一的内容')
    }
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

async function withDirectBridge(state, fn) {
  const root = tempRoot()
  const spacesFile = path.join(root, 'spaces.json')
  const logFile = path.join(root, 'calls.log')
  fs.writeFileSync(spacesFile, JSON.stringify({
    spaces: [{ id: 7, name: 'trip', ownership: 'agent' }],
    tabs: { 7: [{ label: 'p1', title: 'A', url: 'http://x/a', active: true }, { label: 'p2', title: 'B', url: 'http://x/b', active: false }] },
    ...state,
  }))
  const env = { EGO_BROWSER_PATH: fakeEgo, FAKE_EGO_SPACES: spacesFile, FAKE_EGO_LOG: logFile }
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]))
  Object.assign(process.env, env)
  const bridge = new EgoBridge({ debug() {}, info() {}, warn() {} }, { spaceName: 'trip', frameQuality: 50, frameMaxWidth: 800, frameMaxHeight: 600, frameIntervalMs: 100 }, { spaceName: 'trip', spaceId: 7 })
  const calls = () => readCalls(logFile)
  try {
    await bridge.start()
    await waitFor(() => bridge.state?.streaming === true, { timeout: 3000, label: 'streaming' })
    await fn({ bridge, calls, spacesFile })
  } finally {
    await bridge.dispose().catch(() => {})
    for (const key of Object.keys(env)) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

for (const action of ['navigate', 'reload', 'back', 'forward']) {
  test(`${action} 在等输入送完时被取消：不启动导航子进程`, { skip }, async () => {
    await withDirectBridge({}, async ({ bridge, calls, spacesFile }) => {
      const viewId = bridge.state.viewId
      const starts = () => calls().filter((c) => c.kind === 'start').length
      const before = starts()
      const input = (text) => bridge.request('input_batch', { viewId, events: [{ kind: 'insertText', text }] }, 0).catch(() => null)
      // 第一批送完后导航开始处理，这时第二批还在送，导航停在等输入。
      const first = input('SLOW:first')
      const nav = bridge.request(action, { url: 'http://x/cancelled' }, 500).then(() => null, (error) => error)
      const second = input('WAIT_INPUT')
      assert.equal((await nav)?.code, 'timeout')
      await sleep(1000)
      assert.equal(starts(), before, '已取消就不启动子进程')
      const state = JSON.parse(fs.readFileSync(spacesFile, 'utf8'))
      state.releaseStuckInput = true
      writeJsonFile(spacesFile, state)
      await Promise.all([first, second])
      await sleep(200)
      assert.equal(starts(), before)
    })
  })
}

for (const how of ['hand_off', 'user', 'closed']) {
  test(`导航子进程迟迟不退时交还或进入提示页（${how}）：这段时间的输入不送到旧网页`, { skip }, async () => {
    await withDirectBridge({ hangGotoLabel: 'p1', gotoReleased: false, navIgnoreTerm: true }, async ({ bridge, calls, spacesFile }) => {
      const viewId = bridge.state.viewId
      bridge.request('navigate', { url: 'http://x/hang' }, 0).catch(() => {})
      await waitFor(() => calls().some((c) => c.kind === 'gotoHangStarted'), { timeout: 3000, label: 'goto hung' })
      let handOff = null
      if (how === 'hand_off') {
        handOff = bridge.request('hand_off', {}, 5000)
        handOff.catch(() => {})
      } else {
        const state = JSON.parse(fs.readFileSync(spacesFile, 'utf8'))
        if (how === 'user') state.spaces[0].ownership = 'agentDelegatedToUser'
        else state.spaces = []
        writeJsonFile(spacesFile, state)
      }
      await waitFor(() => calls().some((c) => c.kind === 'navTermIgnored'), { timeout: 3000, interval: 5, label: '子进程收到结束信号但没退' })
      const error = await bridge.request('input_batch', { viewId, events: [{ kind: 'insertText', text: 'too-late' }] }, 2000).then(() => null, (e) => e)
      assert.equal(error?.code, 'incomplete', '旧网页已经清掉，输入不送')
      if (handOff) assert.equal(await handOff, '已交还网页。')
      else await waitFor(() => bridge.state?.notice === how, { timeout: 3000, label: `notice ${how}` })
      assert.deepEqual(insertedTexts(calls()), [])
      const stops = calls().filter((c) => c.kind === 'cdp' && c.method === 'Page.stopLoading' && c.label === 'p1').length
      if (how === 'user') assert.equal(stops, 0, '用户接手的不打断')
      else await waitFor(() => calls().some((c) => c.kind === 'cdp' && c.method === 'Page.stopLoading' && c.label === 'p1'), { timeout: 2000, label: 'stopLoading' })
    })
  })
}

test('同名空间换编号重开、换网页时 tabs() 恰好失败一次：约 1 秒内换到新空间的 p1，输入只送新空间', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  try {
    const { events, viewId: oldView } = await liveSession(host, 's-reopen-tabs-fail')
    const spaces = host.readSpaces()
    spaces.spaces = [{ id: 8, name: 'trip', ownership: 'agent' }]
    spaces.tabs['8'] = [{ label: 'p1', title: 'Reopened', url: 'http://x/reopened', active: true }]
    // 第 1 次是 attachSpace，第 2 次是 switchPageFor。
    spaces.failTabsNth = { 8: 2 }
    host.writeSpaces(spaces)
    await waitFor(() => host.calls().some((c) => c.kind === 'tabsFailedNth' && c.spaceId === 8), { timeout: 3000, label: '换网页时 tabs() 失败一次' })
    const state = await waitFor(() => { const s = latestState(events); return s && s.viewId && s.viewId !== oldView && s.spaceId === 8 ? s : null }, { timeout: 1200, label: '换到新空间的网页' })
    assert.equal(state.selected, 'p1')
    assert.equal(state.info?.url, 'http://x/reopened')
    const typed = await host.postAction({ sessionId: 's-reopen-tabs-fail', action: 'input', viewId: state.viewId, events: [{ kind: 'insertText', text: 'to-new-space' }] })
    assert.deepEqual(typed.body, { ok: true })
    const inserts = host.calls().filter((c) => c.kind === 'cdp' && c.method === 'Input.insertText')
    assert.deepEqual(inserts.map((c) => [c.spaceId, c.label, c.params?.text]), [[8, 'p1', 'to-new-space']], '只送到新空间，旧空间收不到')
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('鼠标移动说明按着哪个键：左、右、中、不按，同时按几个时按左右中的先后', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  try {
    const { events, viewId } = await liveSession(host, 's-move-button')
    const cases = [[0, 'none'], [1, 'left'], [2, 'right'], [4, 'middle'], [3, 'left'], [6, 'right'], [7, 'left']]
    for (const [i, [buttons]] of cases.entries()) {
      const reply = await host.postAction({ sessionId: 's-move-button', action: 'input', viewId, events: [{ kind: 'mouseMove', x: 10 + i, y: 10, buttons }] })
      assert.deepEqual(reply.body, { ok: true })
    }
    const moves = host.calls().filter((c) => c.kind === 'cdp' && c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mouseMoved')
    assert.deepEqual(moves.map((c) => [c.params.buttons, c.params.button]), cases)
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

// ---------- 探测通过以后、Page.enable 发出时网页正好打不开 ----------
async function openWithEnableGap(sessionId, gap) {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  spaces.enableGap = { label: 'p2', pid: process.pid, ...gap }
  host.writeSpaces(spaces)
  const { events } = await liveSession(host, sessionId)
  const v2 = await selectTab(host, events, sessionId, 'p2')
  await waitFor(() => host.calls().some((c) => c.kind === 'enableGap'), { timeout: 3000, label: 'Page.enable 撞上网页打不开' })
  const close = async () => { events.close(); await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
  return { host, events, v2, close }
}
const hasFrame = (events, viewId) => events.res.messages().some((m) => m.type === 'frame' && m.data && m.viewId === viewId)
const enableTimeoutLogs = (host) => host.logs.filter((line) => /Page\.enable failed on p2 after \d+ms/.test(line))

for (const how of ['切到网页一再打字', '新建标签', '关掉这个标签']) {
  test(`探测通过后网页才打不开：${how}仍在 1 秒内`, { skip }, async () => {
    const sessionId = 's-enable-gap'
    const { host, events, close } = await openWithEnableGap(sessionId, { times: 1 })
    const command = (name, args) => host.postAction({ sessionId, action: 'command', command: name, args })
    try {
      const run = how === '新建标签' ? () => command('new_tab', {}) : how === '关掉这个标签' ? () => command('close_tab', { label: 'p2' }) : () => command('select_tab', { label: 'p1' })
      const { value } = await measureWithin(1000, how, run)
      assert.equal(value.status, 200, JSON.stringify(value.body))
      const now = await waitFor(() => { const s = latestState(events); return s && s.selected !== 'p2' ? s : null }, { timeout: 1000, label: '换到别的标签' })
      await waitFor(() => hasFrame(events, now.viewId), { timeout: 2000, label: '新标签有画面' })
      const typed = await measureWithin(1000, '打字', () => host.postAction({ sessionId, action: 'input', viewId: now.viewId, events: [{ kind: 'insertText', text: 'after-gap' }] }))
      assert.deepEqual(typed.value.body, { ok: true })
      assert.deepEqual(insertedTexts(host.calls()), [`${now.selected}:after-gap`])
      assert.deepEqual(events.res.messages().filter((m) => m.type === 'error' || m.type === 'fatal' || m.state?.phase === 'error'), [], '不报错给律师')
    } finally { await close() }
  })
}

test('Page.enable 连着超时两次、第三次才成功：画面自己出来，提示框只出现一次，输入只送一次', { skip }, async () => {
  const sessionId = 's-enable-twice'
  const { host, events, v2, close } = await openWithEnableGap(sessionId, { times: 2, forMs: 600 })
  try {
    await waitFor(() => hasFrame(events, v2), { timeout: 8000, label: '不切标签，画面自己出来' })
    assert.equal(host.calls().filter((c) => c.kind === 'enableGap').length, 2, '前两次都撞上')
    assert.equal(enableTimeoutLogs(host).length, 2, `每次超时记一条日志：${host.logs.join('\n')}`)
    assert.equal(latestState(events).viewId, v2, '没有换过网页')
    const spaces = host.readSpaces()
    spaces.dialogs = { 7: { type: 'alert', message: '恢复后的提示', trigger: 'keyDown', label: 'p2' } }
    host.writeSpaces(spaces)
    const typed = await host.postAction({ sessionId, action: 'input', viewId: v2, events: [{ kind: 'insertText', text: 'once' }, { kind: 'keyDown', key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' }] })
    assert.deepEqual(typed.body, { ok: true })
    const shown = () => events.res.messages().filter((m) => m.type === 'dialog' && m.dialog).map((m) => m.dialog)
    await waitFor(() => shown().length > 0, { timeout: 2000, label: '提示框' })
    const accept = await host.postAction({ sessionId, action: 'command', command: 'accept_dialog', args: { dialogId: shown()[0].id } })
    assert.equal(accept.status, 200, JSON.stringify(accept.body))
    await sleep(1200)
    assert.deepEqual([...new Set(shown().map((d) => d.id))].length, 1, '提示框只出现一次')
    assert.deepEqual(insertedTexts(host.calls()), ['p2:once'], '输入只送一次')
  } finally { await close() }
})

test('Page.enable 超时后网页一直没恢复：接着探测，但不再发 Page.enable', { skip }, async () => {
  const { host, events, v2, close } = await openWithEnableGap('s-enable-stuck', { times: 1 })
  try {
    const startsAtGap = host.calls().filter((c) => c.kind === 'start').length
    await sleep(3200)
    assert.ok(host.calls().filter((c) => c.kind === 'start').length - startsAtGap >= 2, '主进程没被占住，还在探测')
    assert.equal(enableTimeoutLogs(host).length, 1, 'Page.enable 只发过一次')
    assert.equal(hasFrame(events, v2), false)
  } finally { await close() }
})

test('发 Page.enable 时正好弹出提示框：照常显示、能点，点掉以后画面出来', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  spaces.enableDialog = { label: 'p2', type: 'alert', message: '刚好弹出' }
  host.writeSpaces(spaces)
  const sessionId = 's-enable-dialog'
  try {
    const { events } = await liveSession(host, sessionId)
    const v2 = await selectTab(host, events, sessionId, 'p2')
    const dialog = await waitFor(() => events.res.messages().find((m) => m.type === 'dialog' && m.dialog)?.dialog, { timeout: 3000, label: '提示框' })
    assert.equal(dialog.message, '刚好弹出')
    const accept = await host.postAction({ sessionId, action: 'command', command: 'accept_dialog', args: { dialogId: dialog.id } })
    assert.equal(accept.status, 200, JSON.stringify(accept.body))
    await waitFor(() => hasFrame(events, v2), { timeout: 4000, label: '点掉后画面出来' })
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

// ---------- 弹窗开着时换走网页，停画面会被 ego 拒绝；弹窗关掉后画面要能自己回来 ----------
for (const how of ['切走再切回，弹窗在别处关掉', '切走再切回，自己点确定', '交给用户再接回，自己点确定']) {
  test(`弹窗开着时${how}：画面自己出来，随后打字只送一次`, { skip }, async () => {
    const root = tempRoot()
    const host = createHost(root)
    const sessionId = 's-cast-active'
    const command = (name, args) => host.postAction({ sessionId, action: 'command', command: name, args })
    const change = (fn) => { const state = host.readSpaces(); fn(state); host.writeSpaces(state) }
    change((state) => {
      state.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
      state.dialogs = { 7: { type: 'alert', message: '先开着的提示', trigger: 'keyDown', label: 'p1' } }
    })
    try {
      const { events, viewId: v1 } = await liveSession(host, sessionId)
      await waitFor(() => hasFrame(events, v1), { timeout: 3000, label: 'p1 有画面' })
      assert.deepEqual((await host.postAction({ sessionId, action: 'input', viewId: v1, events: [{ kind: 'keyDown', key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' }] })).body, { ok: true })
      const dialogOn = (viewId) => events.res.messages().filter((m) => m.type === 'dialog' && m.dialog?.viewId === viewId).at(-1)?.dialog
      await waitFor(() => dialogOn(v1), { label: '弹窗出来' })
      let back
      if (how.startsWith('交给用户')) {
        change((state) => { state.spaces[0].ownership = 'agentDelegatedToUser' })
        await waitFor(() => latestState(events)?.notice === 'user', { timeout: 4000, label: '提示页' })
        assert.equal((await host.postAction({ sessionId, action: 'take_over' })).status, 200)
        back = await waitFor(() => { const s = latestState(events); return s?.selected === 'p1' && s.viewId !== v1 ? s.viewId : null }, { timeout: 3000, label: '接回 p1' })
      } else {
        await selectTab(host, events, sessionId, 'p2')
        back = await selectTab(host, events, sessionId, 'p1')
      }
      const dialog = await waitFor(() => dialogOn(back), { timeout: 3000, label: '回来后还能看到弹窗' })
      assert.equal(hasFrame(events, back), false)
      if (how.endsWith('别处关掉')) change((state) => { state.closeDialogElsewhere = 'p1' })
      else assert.equal((await command('accept_dialog', { dialogId: dialog.id })).status, 200)
      await waitFor(() => hasFrame(events, back), { timeout: 3000, label: '画面自己出来' })
      assert.deepEqual((await host.postAction({ sessionId, action: 'input', viewId: back, events: [{ kind: 'insertText', text: 'after' }] })).body, { ok: true })
      assert.deepEqual(insertedTexts(host.calls()), ['p1:after'])
      events.close()
    } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
  })
}

test('用户在 ego 窗口里打开过这个空间：侧栏的按键照样送到网页，按下和松开各一次', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const sessionId = 's-ego-window'
  const keys = [['5', 'Digit5', 53, '5'], ['h', 'KeyH', 72, 'h'], ['Backspace', 'Backspace', 8], ['Enter', 'Enter', 13, '\r'], ['ArrowLeft', 'ArrowLeft', 37]]
  const received = () => host.calls().filter((c) => c.kind === 'cdp' && c.method === 'Input.dispatchKeyEvent').map((c) => `${c.params.type} ${c.params.key}/${c.params.code}/${c.params.windowsVirtualKeyCode}/${c.params.text || ''}`)
  const wanted = keys.flatMap(([key, code, keyCode, text]) => [`${text ? 'keyDown' : 'rawKeyDown'} ${key}/${code}/${keyCode}/${text || ''}`, `keyUp ${key}/${code}/${keyCode}/`])
  const press = async (viewId) => {
    for (const [key, code, keyCode, text] of keys) {
      const reply = await host.postAction({ sessionId, action: 'input', viewId, events: [{ kind: 'keyDown', key, code, keyCode, ...(text ? { text } : {}) }, { kind: 'keyUp', key, code, keyCode }] })
      assert.deepEqual(reply.body, { ok: true })
    }
  }
  try {
    const { events, viewId } = await liveSession(host, sessionId)
    await press(viewId)
    assert.deepEqual(received(), wanted, '没打开过 ego 窗口时')
    host.writeSpaces({ ...host.readSpaces(), egoWindowShows: 7 })
    await press(viewId)
    assert.deepEqual(host.calls().filter((c) => c.kind === 'keySwallowed'), [], '没有按键被 ego 窗口拦下')
    assert.deepEqual(received(), [...wanted, ...wanted], '打开过以后每个键还是各一次')
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('按住键时用户打开了 ego 窗口、再切走标签：松开照样送到原网页', { skip }, async () => {
  const root = tempRoot()
  const host = createHost(root)
  const spaces = host.readSpaces()
  spaces.tabs['7'].push({ label: 'p2', title: 'B', url: 'http://x/b', active: false })
  host.writeSpaces(spaces)
  const sessionId = 's-ego-window-held'
  try {
    const { events, viewId } = await liveSession(host, sessionId)
    const down = await host.postAction({ sessionId, action: 'input', viewId, events: [{ kind: 'keyDown', key: 'Shift', code: 'ShiftLeft', keyCode: 16, location: 1 }] })
    assert.deepEqual(down.body, { ok: true })
    host.writeSpaces({ ...host.readSpaces(), egoWindowShows: 7 })
    await selectTab(host, events, sessionId, 'p2')
    await waitFor(() => host.calls().some((c) => c.kind === 'cdp' && c.label === 'p1' && c.params?.type === 'keyUp' && c.params.key === 'Shift'), { timeout: 2000, label: '原网页收到松开' })
    events.close()
  } finally { await host.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

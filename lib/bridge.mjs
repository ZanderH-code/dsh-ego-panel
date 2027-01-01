/**
 * ego 浏览器面板的工作进程。
 *
 * 这个文件在 `ego-browser nodejs` 里运行。CLI 运行期间不转发脚本的标准输出和标准输入，
 * 所以宿主插件先开一个本机回环端口，工作进程连回去，用按行分隔的 JSON 通信：
 * 工作进程发 hello、state、frame、dialog、response、progress、log；宿主发 init、command、busy、cancel。
 *
 * 律师只能操作眼前这个画面：每个页面视图有不可变 view（含随机实例前缀的 id），
 * 输入、弹窗、按键松开都绑定原 view；画面换了或断了，没送的丢掉，不重发、不续发、不改送。
 */
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
const configFile = globalThis.__DSH_EGO_BRIDGE_FILE__
let CONFIG = globalThis.__DSH_EGO_BRIDGE__
if (typeof configFile === 'string') {
  try {
    if (!CONFIG) CONFIG = JSON.parse(fs.readFileSync(configFile, 'utf8'))
  } finally {
    try { fs.unlinkSync(configFile) } catch { /* already gone */ }
    try { fs.rmdirSync(path.dirname(configFile)) } catch { /* not empty or gone */ }
  }
}
if (!CONFIG || typeof CONFIG.port !== 'number') {
  throw new Error('ego 浏览器面板缺少连接配置')
}
const CLI = typeof CONFIG.cli === 'string' ? CONFIG.cli : ''
const NAV_URL = new URL('./nav-child.mjs', import.meta.url).href
const NAV_RESULT_PREFIX = 'DSH_NAV_RESULT '
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const INSTANCE = crypto.randomBytes(8).toString('hex')
const PROGRESS_INTERVAL_MS = 100
let socket
let stopped = false
let initialized = false
let options = {
  spaceName: '',
  spaceId: null,
  frameQuality: 92,
  frameMaxWidth: 3200,
  frameMaxHeight: 2000,
  frameIntervalMs: 90,
}
let task = null
let space = { name: '', id: null }
let notice = null
let takenOver = false
let aiBusy = false
let frameSeq = 0
let lastFrameAt = 0
let pendingFrame = null
let streaming = false
let streamGeneration = 0
let streamView = null
let stateSignature = ''
let lastState
let stateLoopRunning = false
let queue = Promise.resolve()
let totalFramesSent = 0
let currentDialog = null
let dialogFromInfo = false
let dialogSeq = 0
let settlingDialogId = null
const cancelledCommandIds = new Set()
let knownTabLabels = null
// 唯一的当前页面视图：{ id, task, page, label, spaceId, spaceName }。
let currentView = null
let currentTabs = []
let viewSeq = 0
let dialogEventSeq = 0
const viewQueues = new Map()
const statePushRuns = new Set()
const statePushQueued = new Map()
const INPUT_QUEUE_ACTIONS = new Set(['input_batch', 'release_all'])
const NAV_COMMANDS = new Set(['navigate', 'back', 'forward', 'reload'])
const VIEW_LOCK_ACTIONS = new Set(['take_over', 'hand_off', 'new_tab', 'close_tab', 'select_tab'])
const STATE_QUERY_TIMEOUT_MS = 2000
// 探测通过到发 Page.enable 之间，网页可能刚好开始打开一个不返回的地址，这条命令会占住整个主进程（ego 自己约 15 秒才超时）。
// 真机平时最长 15 毫秒，脚本每次忙 200 毫秒的网页最长 213 毫秒；取 300 毫秒，到时当作这次没装好，下一轮轮询再探测、再装。
const PAGE_ENABLE_TIMEOUT_MS = 300
const tabNavBusy = new Map()
const activeChildren = new Set()
const navByCommandId = new Map()
const enabledTabs = new Set()
const tabProbes = new Map()
const dialogWatches = new Map()
let latestFrameSize = null
let shuttingDown = false
// 工作进程记录自己送出的按下，负责在原 page 上松开（弹窗开着时等关掉再送）。
const pressed = new Map()
// 换画面/接空间/切标签/接回/轮询/忙闲刷新共用同一把锁，避免异步结果互相覆盖；输入批次不占这把锁。
let viewLock = Promise.resolve()
function withViewLock(fn) {
  const next = viewLock.then(fn, fn)
  viewLock = next.catch(() => {})
  return next
}
function send(message) {
  if (!socket || socket.destroyed || !socket.writable) return false
  try {
    const line = `${JSON.stringify(message)}\n`
    if (message.type === 'frame' && socket.writableLength > 4 * 1024 * 1024) return false
    return socket.write(line)
  } catch {
    return false
  }
}
function log(level, ...parts) {
  send({ type: 'log', level, message: parts.map((part) => {
    try { return typeof part === 'string' ? part : JSON.stringify(part) } catch { return String(part) }
  }).join(' ') })
}
function errorInfo(error) {
  if (error && typeof error === 'object') {
    return { name: error.name || 'Error', message: error.message || String(error), code: error.code || undefined }
  }
  return { name: 'Error', message: String(error) }
}
// 真实 ego 在输入触发弹窗后对这次 Input.dispatch… 调用报的原文：事件其实已经送到网页。
function isDialogInputError(error) {
  const message = error && typeof error === 'object' ? String(error.message || '') : String(error || '')
  return /(?:a JavaScript (?:alert|confirm|prompt|beforeunload) dialog[\s\S]*?)?opened while Input\.dispatch\w+ was running; call page\.acceptDialog\(\) or page\.dismissDialog\(\) first before other page commands/i.test(message)
}
// 真实 ego 在弹窗已经打开后再发输入时报的原文：这次输入没有送到网页。
function isDialogOpenError(error) {
  const message = error && typeof error === 'object' ? String(error.message || '') : String(error || '')
  return /cannot run while[\s\S]*?dialog[\s\S]*? is open/i.test(message)
}
function sameId(a, b) {
  return a !== undefined && a !== null && b !== undefined && b !== null && String(a) === String(b)
}
function incompleteError() {
  const error = new Error('输入没有全部送到。')
  error.code = 'incomplete'
  return error
}
function dialogPayload(dialog) {
  if (!dialog) return null
  return {
    id: dialog.id,
    viewId: dialog.viewId,
    type: dialog.type,
    message: dialog.message,
    defaultPrompt: dialog.defaultPrompt,
    url: dialog.url,
  }
}
function tabTargetId(tab, spaceId = null) {
  if (tab && typeof tab.targetId === 'string' && tab.targetId) return tab.targetId
  const sid = spaceId ?? task?.spaceId ?? space.id ?? ''
  return `${sid}:${tab?.label || ''}`
}
function makeView(taskObj, page, label, targetId = '') {
  return Object.freeze({
    id: `${INSTANCE}:${++viewSeq}`,
    task: taskObj,
    page,
    label,
    targetId,
    spaceId: taskObj?.spaceId ?? space.id ?? null,
    spaceName: space.name || options.spaceName,
  })
}
function viewTargetId(view) {
  return view.targetId || tabTargetId({ label: view.label }, view.spaceId)
}
function viewBusy(view) {
  return Boolean(view && tabNavBusy.has(viewTargetId(view)))
}
function sendDialog(dialog, viewId) {
  send({ type: 'dialog', viewId: viewId ?? null, dialog: dialogPayload(dialog) })
}
function getTabs(taskArg = task) {
  if (!taskArg) return Promise.resolve([])
  return taskArg.tabs().then((tabs) => (tabs || [])
    .filter((tab) => typeof tab.label === 'string' && tab.label.length > 0)
    .map((tab) => ({
      targetId: typeof tab.targetId === 'string' ? tab.targetId : '',
      label: tab.label,
      title: tab.title || '',
      url: tab.url || '',
      active: tab.active === true,
      openedBy: tab.openedBy || 'unknown',
    })))
}
function keyIdOf(event) {
  const code = typeof event.code === 'string' && event.code ? event.code : `#${Number(event.keyCode) || 0}`
  return `${code}|${Number(event.location) || 0}`
}
function pressIdOf(event) {
  if (event.kind === 'keyDown' || event.kind === 'keyUp') return `k:${keyIdOf(event)}`
  if (event.kind === 'mouseDown' || event.kind === 'mouseUp') return `m:${String(event.button || 'left')}`
  return null
}
function releaseEventFor(event) {
  if (event.kind === 'keyDown') {
    return {
      kind: 'keyUp', key: String(event.key || ''), code: String(event.code || ''),
      keyCode: Number(event.keyCode) || 0, location: Number(event.location) || 0,
      modifiers: Number(event.modifiers) || 0,
    }
  }
  return {
    kind: 'mouseUp', x: Number(event.x) || 0, y: Number(event.y) || 0,
    button: String(event.button || 'left'), buttons: 0,
    clickCount: Math.max(1, Math.min(3, Number(event.clickCount) || 1)),
    modifiers: Number(event.modifiers) || 0,
  }
}
function pressKeyFor(view, event) {
  const base = pressIdOf(event)
  return base ? `${view.id}|${base}` : null
}
function recordPress(event, view) {
  const key = pressKeyFor(view, event)
  if (!key) return null
  const record = { key, view, release: releaseEventFor(event), pendingRelease: false }
  pressed.set(key, record)
  return record
}
function isReleaseEventKind(kind) { return kind === 'keyUp' || kind === 'mouseUp' || kind === 'mouseMove' }
function markAllPendingReleases() {
  for (const record of pressed.values()) record.pendingRelease = true
}
function markPendingReleasesForView(view) {
  for (const record of pressed.values()) if (record.view === view) record.pendingRelease = true
}
function markRemainingReleases(events, startIndex, view) {
  if (!Array.isArray(events)) return
  for (let i = startIndex; i < events.length; i += 1) {
    const event = events[i]
    if (!event || (event.kind !== 'keyUp' && event.kind !== 'mouseUp')) continue
    const key = pressKeyFor(view, event)
    const record = key ? pressed.get(key) : null
    if (record && record.view === view) record.pendingRelease = true
  }
}
function remainingOnlySilent(events, startIndex) {
  for (let i = startIndex; i < events.length; i += 1) {
    const event = events[i]
    if (!event || !isReleaseEventKind(event.kind)) return false
  }
  return true
}
async function releaseTabStillThere(view) {
  try {
    const tabs = await getTabs(view.task)
    return Array.isArray(tabs) && tabs.some((tab) => tab.label === view.label)
  } catch {
    return true
  }
}
async function sendPressedRelease(record) {
  if (currentDialog && currentDialog.view === record.view) { record.pendingRelease = true; return false }
  if (pressed.get(record.key) !== record) return false
  const removeRecord = () => { if (pressed.get(record.key) === record) pressed.delete(record.key) }
  try {
    await dispatchInputEvent(record.release, record.view.page, null)
    removeRecord()
    return true
  } catch (error) {
    if (isDialogInputError(error)) { removeRecord(); return true }
    if (isDialogOpenError(error)) { record.pendingRelease = true; return false }
    if (pressed.get(record.key) !== record) return false
    if (await releaseTabStillThere(record.view)) {
      if (pressed.get(record.key) === record) record.pendingRelease = true
      return false
    }
    removeRecord()
    return false
  }
}
const releaseTasks = new Map()
function startRelease(record) {
  if (!record.pendingRelease || pressed.get(record.key) !== record) return null
  if (releaseTasks.has(record.key)) return releaseTasks.get(record.key)
  const task = sendPressedRelease(record).catch(() => false).finally(() => {
    if (releaseTasks.get(record.key) === task) releaseTasks.delete(record.key)
  })
  releaseTasks.set(record.key, task)
  return task
}
function firePendingReleases(viewFilter = null) {
  const tasks = []
  for (const record of [...pressed.values()]) {
    if (viewFilter && record.view !== viewFilter) continue
    if (!record.pendingRelease) continue
    const task = startRelease(record)
    if (task) tasks.push(task)
  }
  return tasks
}
async function releaseAllAndWait(timeoutMs = 1000) {
  markAllPendingReleases()
  firePendingReleases()
  const tasks = [...releaseTasks.values()]
  if (tasks.length === 0) return
  await Promise.race([Promise.allSettled(tasks), sleep(timeoutMs)])
}
function discardPressedForTaskLabel(taskObj, label) {
  for (const [key, record] of pressed) {
    if (record.view.task === taskObj && record.view.label === label) pressed.delete(key)
  }
}

// 等 ego 返回期间网页可能已经换了：旧网页的弹窗事件丢掉，切回去时靠 startScreencast 报错后查 info 补上。
function applyDialogEvent(view, event) {
  if (stopped || currentView !== view) return
  if (!event || typeof event.method !== 'string') return
  if (event.method === 'Page.javascriptDialogOpening') {
    const params = event.params || {}
    dialogEventSeq += 1
    const same = currentDialog && currentDialog.view === view && dialogFromInfo
      && currentDialog.type === (params.type || 'alert')
      && currentDialog.message === (params.message || '')
      && currentDialog.defaultPrompt === (params.defaultPrompt || '')
    if (same) {
      dialogFromInfo = false
    } else {
      const dialog = {
        id: `${view.id}:d${++dialogSeq}`,
        viewId: view.id,
        view,
        type: params.type || 'alert',
        message: params.message || '',
        defaultPrompt: params.defaultPrompt || '',
        url: params.url || '',
      }
      currentDialog = dialog
      dialogFromInfo = false
      sendDialog(dialog, view.id)
    }
  } else if (event.method === 'Page.javascriptDialogClosed') {
    if (currentDialog && currentDialog.view === view) {
      dialogEventSeq += 1
      currentDialog = null
      dialogFromInfo = false
      sendDialog(null, view.id)
      firePendingReleases()
    }
  }
}
async function syncEnabledViewEvents(view) {
  let events = []
  try {
    events = await view.page.events()
  } catch (error) {
    log('debug', 'events read failed', errorInfo(error))
    return false
  }
  if (stopped || currentView !== view) return false
  if (!Array.isArray(events)) return true
  for (const event of events) {
    if (event && (event.method === 'Page.javascriptDialogOpening' || event.method === 'Page.javascriptDialogClosed')) {
      applyDialogEvent(view, event)
    } else if (event && event.method === 'Page.screencastFrame' && event.params) {
      try { await view.page.cdp('Page.screencastFrameAck', { sessionId: event.params.sessionId }) } catch { /* ignore */ }
      if (stopped || currentView !== view) return false
    }
  }
  return true
}
async function attachEnabledView(view) {
  if (!view || stopped || currentView !== view) return
  await syncEnabledViewEvents(view)
  if (currentView !== view || stopped) return
  if (!streaming || streamView !== view) void startScreencast(view)
}
function watchEnabledDialog(view) {
  if (!view || stopped || dialogWatches.has(view.id)) return
  const token = {}
  dialogWatches.set(view.id, token)
  void (async () => {
    try {
      while (!stopped && currentView === view && dialogWatches.get(view.id) === token) {
        if (!currentDialog || currentDialog.view !== view) break
        await syncEnabledViewEvents(view)
        if (!currentDialog || currentDialog.view !== view) break
        await sleep(120)
      }
    } finally {
      if (dialogWatches.get(view.id) === token) dialogWatches.delete(view.id)
    }
    if (!stopped && currentView === view && (!currentDialog || currentDialog.view !== view)) {
      if (enabledTabs.has(view.targetId)) {
        if (!streaming || streamView !== view) void startScreencast(view)
      } else {
        ensureViewReady(view, { attach: true })
      }
    }
  })()
}
async function handleDialogFromMain(view) {
  if (!view || stopped || currentView !== view) return false
  const seqAtInfo = dialogEventSeq
  try {
    const info = await view.page.info()
    if (currentView === view && !stopped && dialogEventSeq === seqAtInfo && info && info.dialog && !currentDialog) sendInfoDialog(view, info.dialog)
  } catch (error) {
    log('debug', 'dialog info failed', errorInfo(error))
  }
  await syncEnabledViewEvents(view)
  if (currentView !== view || stopped) return false
  if (currentDialog && currentDialog.view === view) {
    watchEnabledDialog(view)
    return true
  }
  return false
}

async function startScreencast(view) {
  if (!view || stopped) return
  const generation = ++streamGeneration
  streaming = true
  streamView = view
  pendingFrame = null
  const page = view.page
  const replaced = () => stopped || currentView !== view || generation !== streamGeneration
  const start = () => page.cdp('Page.startScreencast', {
    format: 'jpeg',
    quality: options.frameQuality,
    maxWidth: options.frameMaxWidth,
    maxHeight: options.frameMaxHeight,
    everyNthFrame: 1,
  })
  try {
    try {
      await start()
    } catch (error) {
      // 换走网页时弹窗开着，那次停画面会被 ego 拒绝，浏览器里其实还在取，弹窗关掉后直接开始会报这个错：先停掉再开始，只补一次。
      if (!/Screencast is already active/i.test(String(error?.message || error))) throw error
      if (replaced()) return
      await page.cdp('Page.stopScreencast')
      if (replaced()) return
      await start()
    }
    void runFrameLoop(generation, view)
  } catch (error) {
    if (generation === streamGeneration) {
      streaming = false
      streamView = null
      pendingFrame = null
    }
    if (enabledTabs.has(view.targetId) && isDialogOpenError(error)) {
      log('debug', 'startScreencast blocked by dialog', errorInfo(error))
      await handleDialogFromMain(view)
      return
    }
    log('debug', 'startScreencast failed', errorInfo(error))
  }
}

function stopScreencast() {
  streaming = false
  streamGeneration += 1
  const old = streamView
  streamView = null
  pendingFrame = null
  if (old) { void Promise.resolve().then(() => old.page.cdp('Page.stopScreencast')).catch(() => {}) }
}
async function replaceView(taskObj, page, label, { start = true, tabs = null } = {}) {
  if (!page) return null
  const old = currentView
  const list = Array.isArray(tabs) ? tabs : currentTabs
  const tab = list.find((item) => item.label === label)
  const next = makeView(taskObj, page, label, tab ? tabTargetId(tab, taskObj?.spaceId ?? space.id) : '')
  if (Array.isArray(tabs)) currentTabs = tabs
  currentView = next
  if (currentDialog && currentDialog.view !== next) {
    currentDialog = null
    dialogFromInfo = false
    sendDialog(null, next.id)
  }
  stopScreencast()
  // 不等旧页的松开/停画面/启动画面/推状态：锁里只换 view，网页回应都在锁外等。
  if (old && old !== next) { markPendingReleasesForView(old); firePendingReleases(old) }
  stateSignature = ''
  cancelProbesForView(old)
  const busy = viewBusy(next)
  if (busy) {
    if (enabledTabs.has(next.targetId)) void attachEnabledView(next)
  } else if (start) {
    ensureViewReady(next, { attach: true })
  }
  if (initialized && old !== next) sendQuickState(next, currentTabs)
  void pushState(true).catch(() => {})
  return next
}
async function clearView() {
  const old = currentView
  cancelProbesForView(old)
  currentView = null
  currentTabs = []
  if (currentDialog) {
    currentDialog = null
    dialogFromInfo = false
    sendDialog(null, null)
  }
  stopScreencast()
  if (old) { markPendingReleasesForView(old); firePendingReleases(old) }
}
async function runFrameLoop(generation, view) {
  while (streaming && generation === streamGeneration && !stopped) {
    let events = []
    try {
      events = await view.page.events()
    } catch (error) {
      if (generation === streamGeneration && !stopped) {
        log('debug', 'events read failed', errorInfo(error))
        await sleep(120)
      }
      continue
    }
    if (generation !== streamGeneration || currentView !== view) break
    let latest = null
    for (const event of events) {
      if (!event || typeof event.method !== 'string') continue
      if (event.method === 'Page.screencastFrame' && event.params) {
        latest = event.params
        try {
          await view.page.cdp('Page.screencastFrameAck', { sessionId: event.params.sessionId })
        } catch { /* target may be navigating */ }
        if (stopped || generation !== streamGeneration || currentView !== view) return
      } else if (event.method === 'Page.javascriptDialogOpening' || event.method === 'Page.javascriptDialogClosed') {
        applyDialogEvent(view, event)
      }
    }
    if (latest) pendingFrame = { viewId: view.id, params: latest }
    const now = Date.now()
    if (pendingFrame && pendingFrame.viewId !== view.id) pendingFrame = null
    if (pendingFrame && now - lastFrameAt >= options.frameIntervalMs) {
      const frame = pendingFrame.params
      pendingFrame = null
      lastFrameAt = now
      frameSeq += 1
      const data = frame.data || ''
      const deviceWidth = Number(frame.metadata?.deviceWidth)
      const deviceHeight = Number(frame.metadata?.deviceHeight)
      latestFrameSize = {
        viewId: view.id,
        width: Number.isFinite(deviceWidth) && deviceWidth > 0 ? deviceWidth : null,
        height: Number.isFinite(deviceHeight) && deviceHeight > 0 ? deviceHeight : null,
      }
      if (send({
        type: 'frame',
        viewId: view.id,
        seq: frameSeq,
        data,
        width: frame.metadata?.deviceWidth ?? null,
        height: frame.metadata?.deviceHeight ?? null,
        ts: Date.now(),
      })) totalFramesSent += 1
    }
    await sleep(Math.max(12, Math.min(40, Math.floor(options.frameIntervalMs / 2))))
  }
}
function stateComparable(state) {
  return {
    phase: state.phase, viewId: state.viewId, spaceName: state.spaceName, spaceId: state.spaceId,
    selected: state.selected, tabs: state.tabs, history: state.history, notice: state.notice,
    takenOver: state.takenOver,
    info: state.info ? { url: state.info.url, title: state.info.title, w: state.info.w, h: state.info.h, sx: state.info.sx, sy: state.info.sy } : null,
    streaming: state.streaming,
    navigateBusy: state.navigateBusy === true,
  }
}
function infoFromTabs(view, tabs) {
  if (!view) return null
  const tab = (tabs || []).find((item) => item.label === view.label)
  if (!tab) return null
  const dims = latestFrameSize && latestFrameSize.viewId === view.id ? latestFrameSize : null
  return {
    url: tab.url || '',
    title: tab.title || '',
    w: dims?.width ?? null,
    h: dims?.height ?? null,
    sx: null,
    sy: null,
  }
}
function sendQuickState(view, tabs = null) {
  if (!initialized || !view || currentView !== view) return
  const list = Array.isArray(tabs) ? tabs : currentTabs
  const state = {
    phase: 'live', viewId: view.id, spaceName: space.name || options.spaceName,
    spaceId: space.id ?? task?.spaceId ?? null, selected: view.label, tabs: list,
    info: infoFromTabs(view, list),
    history: lastState && lastState.viewId === view.id ? lastState.history ?? null : null,
    navigateBusy: viewBusy(view),
    streaming, frames: totalFramesSent,
    notice: null, takenOver, updatedAt: Date.now(),
  }
  const signature = JSON.stringify(stateComparable(state))
  stateSignature = signature
  lastState = state
  send({ type: 'state', state })
}
function parseHistory(raw) {
  if (!raw || !Array.isArray(raw.entries)) return { canGoBack: false, canGoForward: false }
  return {
    canGoBack: raw.currentIndex > 0,
    canGoForward: raw.currentIndex < raw.entries.length - 1,
  }
}
let lastHistory = { viewId: '', value: null }
async function queryHistory(view) {
  if (!view || !view.targetId) return null
  try {
    const value = parseHistory(await view.page.cdp('Page.getNavigationHistory'))
    if (currentView === view) lastHistory = { viewId: view.id, value }
    return value
  } catch {
    return lastHistory.viewId === view.id ? lastHistory.value : null
  }
}
function sendInfoDialog(view, infoDialog) {
  if (!view || currentView !== view || !infoDialog || currentDialog) return false
  const parsed = typeof infoDialog === 'object' ? infoDialog : {}
  const dialog = {
    id: `${view.id}:d${++dialogSeq}`,
    viewId: view.id,
    view,
    type: parsed.type || 'alert',
    message: parsed.message || '',
    defaultPrompt: parsed.defaultPrompt || '',
    url: parsed.url || '',
  }
  dialogEventSeq += 1
  currentDialog = dialog
  dialogFromInfo = true
  sendDialog(dialog, view.id)
  return true
}

async function buildState() {
  if (notice) {
    return {
      phase: 'live',
      viewId: currentView?.id ?? null,
      spaceName: space.name || options.spaceName,
      spaceId: space.id ?? null,
      selected: null,
      tabs: [],
      info: null,
      history: null,
      navigateBusy: false,
      streaming: false,
      frames: totalFramesSent,
      notice,
      takenOver: false,
      updatedAt: Date.now(),
    }
  }
  if (!initialized) return null
  const view = currentView
  const taskAtStart = task
  // 空间刚换、网页还没换过去：等新网页自己推状态。
  if (view && view.task !== taskAtStart) return null
  const stale = () => stopped || notice !== null || currentView !== view || task !== taskAtStart
  let tabs = []
  try {
    tabs = await getTabs(taskAtStart)
  } catch {
    tabs = lastState && view && lastState.viewId === view.id ? lastState.tabs ?? [] : []
  }
  if (stale()) return null
  if (view) currentTabs = tabs
  const info = view ? infoFromTabs(view, tabs) : null
  const history = view ? await queryHistory(view) : null
  if (stale()) return null
  return {
    phase: 'live',
    viewId: view?.id ?? null,
    spaceName: space.name || options.spaceName,
    spaceId: space.id ?? task?.spaceId ?? null,
    selected: view?.label ?? null,
    tabs,
    info,
    history,
    navigateBusy: viewBusy(view),
    streaming,
    frames: totalFramesSent,
    notice: null,
    takenOver,
    updatedAt: Date.now(),
  }
}

async function pushState(force = false) {
  if (!initialized) return null
  const key = currentView?.id ?? '__none__'
  if (statePushRuns.has(key)) {
    statePushQueued.set(key, Boolean(statePushQueued.get(key)) || Boolean(force))
    return null
  }
  statePushRuns.add(key)
  try {
    const state = await buildState()
    if (!state || stopped || state.notice !== notice || state.viewId !== (currentView?.id ?? null)) return null
    const signature = JSON.stringify(stateComparable(state))
    if (!force && signature === stateSignature) return state
    stateSignature = signature
    lastState = state
    send({ type: 'state', state })
    return state
  } finally {
    statePushRuns.delete(key)
    if (statePushQueued.has(key)) {
      const queuedForce = statePushQueued.get(key)
      statePushQueued.delete(key)
      if ((currentView?.id ?? '__none__') === key) void pushState(queuedForce).catch(() => {})
    }
  }
}
// stateLoop 每 500ms 查一次；偶发一次查询失败（ego 忙）继续重试，连续 4 次（约 2 秒）都有问题才判定断开。
const LIST_FAILURE_LIMIT = 4
let consecutiveListFailures = 0
const DISCONNECT_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ENOTCONN', 'ESHUTDOWN'])
function isEgoDisconnected(error) {
  const seen = new Set()
  let current = error
  for (let depth = 0; current && depth < 5 && !seen.has(current); depth += 1) {
    seen.add(current)
    if (current && typeof current === 'object') {
      const code = String(current.code || '').toUpperCase()
      if (DISCONNECT_CODES.has(code)) return true
      const type = String(current.name || '')
      if (DISCONNECT_CODES.has(type.toUpperCase())) return true
      current = current.cause
      continue
    }
    break
  }
  return false
}
async function listSpacesResult() {
  try {
    const spaces = await listTaskSpaces()
    consecutiveListFailures = 0
    return { ok: true, spaces: Array.isArray(spaces) ? spaces : [] }
  } catch (error) {
    log('debug', 'listTaskSpaces failed', errorInfo(error))
    return { ok: false, error }
  }
}
function exitLostEgo(reason, error) {
  const info = errorInfo(error)
  stopped = true
  void stopAllNavChildren('lost-ego').catch(() => {})
  const fallback = setTimeout(() => process.exit(1), 300)
  const finish = () => { clearTimeout(fallback); process.exit(1) }
  try {
    const line = `${JSON.stringify({ type: 'fatal', reason, error: info })}\n`
    if (!socket || socket.destroyed || !socket.writable) { finish(); return }
    socket.write(line, finish)
  } catch {
    finish()
  }
}
async function enterNotice(next, detail = {}) {
  // 先清网页、显示提示页，再等子进程退出（最坏约 1 秒），免得这段时间的输入送到已经交给用户或关掉的网页。
  await clearView()
  task = null
  knownTabLabels = null
  if (detail.space) space = { name: detail.space.name ?? options.spaceName, id: detail.space.id ?? null }
  if (notice !== next) {
    notice = next
    takenOver = false
    stateSignature = ''
    await pushState(true)
  } else if (detail.force) {
    stateSignature = ''
    await pushState(true)
  }
  await stopAllNavChildren('notice', { stopLoading: detail.stopLoading !== false })
}
async function switchPageFor(taskObj, label, { start = true } = {}) {
  if (!taskObj) throw new Error('当前没有打开网页')
  const tabs = await getTabs(taskObj)
  if (task !== taskObj) throw new Error('网页已切换，请重试。')
  if (!tabs.some((tab) => tab.label === label)) {
    throw new Error(`没有叫「${label}」的标签页。现有：${tabs.map((tab) => tab.label).join('、') || '无'}`)
  }
  const page = taskObj.page(label)
  await replaceView(taskObj, page, label, { start, tabs })
  return tabs
}
async function switchPage(label, opts = {}) {
  if (!task) throw new Error('当前没有打开网页')
  return switchPageFor(task, label, opts)
}
async function refreshSelectedPage() {
  if (!task || notice) return false
  const taskAtStart = task
  const viewAtStart = currentView
  let tabs
  try { tabs = await getTabs(taskAtStart) } catch { return false }
  if (task !== taskAtStart || currentView !== viewAtStart) return false
  if (tabs.length === 0) {
    if (currentView) {
      await clearView()
      await pushState(true).catch(() => {})
      return true
    }
    return false
  }
  if (currentView && currentView.task === taskAtStart && tabs.some((tab) => tab.label === currentView.label)) return false
  const next = tabs.find((tab) => tab.active)
    || tabs.find((tab) => tab.label === 'p1')
    || tabs[0]
  await switchPageFor(taskAtStart, next.label)
  return true
}
async function attachSpace(found) {
  let next
  try {
    next = await useTaskSpace(found.id ?? found.name)
  } catch (error) {
    log('debug', 'useTaskSpace failed', errorInfo(error))
    return false
  }
  if (!next) return false
  task = next
  space = { name: found.name ?? options.spaceName, id: found.id ?? next.spaceId ?? null }
  knownTabLabels = null
  notice = null
  const tabs = await getTabs(next).catch(() => [])
  if (task !== next) return false
  knownTabLabels = new Set(tabs.map((tab) => tab.label))
  if (tabs.length > 0) {
    const first = tabs.find((tab) => tab.active) || tabs.find((tab) => tab.label === 'p1') || tabs[0]
    await switchPageFor(next, first.label)
  } else {
    await clearView()
    await pushState(true).catch(() => {})
  }
  return true
}
async function ensureInitial() {
  let spaces
  try {
    spaces = await listTaskSpaces()
  } catch (error) {
    throw new Error(`无法读取浏览器空间列表：${error?.message || error}`)
  }
  if (!Array.isArray(spaces)) spaces = []
  const wantedName = options.spaceName
  const exact = (options.spaceId !== null && options.spaceId !== undefined
    ? spaces.find((entry) => sameId(entry.id, options.spaceId) && entry.name === wantedName)
    : null)
  const found = exact || spaces.find((entry) => entry.name === wantedName) || null
  if (!found) {
    space = { name: wantedName, id: options.spaceId ?? null }
    notice = aiBusy ? null : 'closed'
    takenOver = false
    return
  }
  space = { name: found.name ?? wantedName, id: found.id ?? null }
  if (found.ownership === 'agent') {
    const attached = await attachSpace(found)
    if (!attached) throw new Error('无法打开该浏览器空间')
    return
  }
  if (found.ownership === 'agentDelegatedToUser') {
    notice = aiBusy ? null : 'user'
    takenOver = false
    return
  }
  notice = aiBusy ? null : 'closed'
  takenOver = false
}
/** 跟随当前空间：还在就不动；关闭或交给用户时停下画面；同名重开时自动接回。 */
async function followSpace() {
  const result = await listSpacesResult()
  if (!result.ok) {
    if (isEgoDisconnected(result.error)) {
      exitLostEgo('disconnected', result.error)
      return false
    }
    consecutiveListFailures += 1
    if (consecutiveListFailures >= LIST_FAILURE_LIMIT) {
      exitLostEgo(`listTaskSpaces failed ${consecutiveListFailures} times`, result.error)
      return false
    }
    return true
  }
  const spaces = result.spaces
  const attachedId = task?.spaceId ?? space.id
  const attached = task && attachedId !== null && attachedId !== undefined
    ? spaces.find((entry) => sameId(entry.id, attachedId)) || null
    : null
  if (task && attached && attached.ownership === 'agent') {
    if (attached.name && attached.name !== space.name) {
      const oldNameElsewhere = spaces.find((entry) => entry.name === space.name && entry.ownership === 'agent' && !sameId(entry.id, attached.id))
      if (!oldNameElsewhere) {
        space.name = attached.name
        if (attached.id !== undefined && attached.id !== null) space.id = attached.id
        return true
      }
    } else {
      if (attached.id !== undefined && attached.id !== null) space.id = attached.id
      return true
    }
  }
  if (task && attached && attached.ownership === 'agentDelegatedToUser' && aiBusy) return true
  const wanted = options.spaceName
  const names = [...new Set([wanted, space.name].filter(Boolean))]
  const findAgent = (name) => spaces.find((entry) => entry.name === name && entry.ownership === 'agent') || null
  const findDelegated = (name) => spaces.find((entry) => entry.name === name && entry.ownership === 'agentDelegatedToUser') || null
  let reopened = null
  for (const name of names) { reopened = findAgent(name); if (reopened) break }
  if (reopened) {
    if (task && sameId(task.spaceId, reopened.id) && notice === null && currentView) {
      if (reopened.name && reopened.name !== space.name) space.name = reopened.name
      return true
    }
    const attachedSpace = await attachSpace(reopened)
    if (!attachedSpace) return false
    takenOver = false
    stateSignature = ''
    await pushState(true)
    return true
  }
  let delegated = null
  for (const name of names) { delegated = findDelegated(name); if (delegated) break }
  if (delegated) {
    if (aiBusy) return true
    if (notice === 'user' && sameId(space.id, delegated.id)) return false
    await enterNotice('user', { space: delegated, force: true, stopLoading: false })
    return false
  }
  if (!task && notice === null && aiBusy) return true
  if (notice === 'closed' && !task) {
    if (space.id !== null && space.id !== undefined) space.id = null
    return false
  }
  await enterNotice('closed', { force: true })
  return false
}
async function pollTabsAndAutoSwitch() {
  if (!task || notice) return
  const taskAtStart = task
  const viewAtStart = currentView
  let tabs
  try { tabs = await getTabs(taskAtStart) } catch { return }
  if (task !== taskAtStart || currentView !== viewAtStart) return
  if (knownTabLabels === null) {
    knownTabLabels = new Set(tabs.map((tab) => tab.label))
    return
  }
  const fresh = tabs.filter((tab) => !knownTabLabels.has(tab.label))
  knownTabLabels = new Set(tabs.map((tab) => tab.label))
  if (fresh.length === 0) return
  // 链接 target=_blank 新开的标签 Ego 不一定标成 active；和旧行为一致，切到新标签（新 view）。
  const foreground = fresh.find((tab) => tab.active) || fresh[fresh.length - 1]
  if (foreground && foreground.label !== currentView?.label) await switchPageFor(taskAtStart, foreground.label)
}
function afterViewPoll() {
  if (currentView && !notice && (!viewBusy(currentView) || enabledTabs.has(currentView.targetId))) ensureViewReady(currentView, { attach: false })
  void pushState(false).catch(() => {})
  if ([...pressed.values()].some((record) => record.pendingRelease)) firePendingReleases()
}
async function stateLoop() {
  if (stateLoopRunning) return
  stateLoopRunning = true
  while (!stopped) {
    await sleep(500)
    if (stopped) break
    try {
      await withViewLock(async () => {
        const active = await followSpace()
        if (!active || notice) return
        await refreshSelectedPage()
        await pollTabsAndAutoSwitch()
      })
    } catch (error) {
      log('debug', 'state poll failed', errorInfo(error))
    }
    afterViewPoll()
  }
  stateLoopRunning = false
}
// ---------- 短命网页操作子进程 ----------
function makeNavConfigFile(payload) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ego-nav-'))
  const file = path.join(dir, 'nav.json')
  fs.writeFileSync(file, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 })
  return { dir, file }
}
function cleanupNavDir(dir) {
  if (!dir) return
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
}
function parseNavResult(stdout, nonce) {
  const lines = String(stdout || '').split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]
    if (!line.startsWith(NAV_RESULT_PREFIX)) continue
    try {
      const parsed = JSON.parse(line.slice(NAV_RESULT_PREFIX.length))
      if (parsed && typeof parsed === 'object' && (parsed.nonce === nonce || parsed.nonce === null || parsed.nonce === undefined)) return parsed
    } catch { /* keep looking */ }
  }
  return null
}
function failedChildEntry(error) {
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })
  const result = Promise.reject(error)
  result.catch(() => {})
  queueMicrotask(() => resolveDone())
  return { exited: true, dir: null, child: null, done, result, stopping: false, stopReason: '' }
}
function startChildProcess(payload, { timeoutMs = 0 } = {}) {
  if (!CLI) return failedChildEntry(new Error('没有找到 ego lite 程序。'))
  const nonce = crypto.randomBytes(8).toString('hex')
  let dir = ''
  try {
    const made = makeNavConfigFile({ ...payload, parentPid: process.pid, nonce })
    dir = made.dir
    const file = made.file
    const code = `globalThis.__DSH_EGO_NAV_FILE__=${JSON.stringify(file)}; await import('${NAV_URL}')`
    const proc = spawn(CLI, ['nodejs', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let resolveDone
    let resolveResult
    let rejectResult
    const done = new Promise((resolve) => { resolveDone = resolve })
    const result = new Promise((resolve, reject) => { resolveResult = resolve; rejectResult = reject })
    result.catch(() => {})
    const entry = {
      child: proc, dir, file, nonce, stdout: '', stderr: '', exited: false, stopping: false, stopReason: '', timer: null,
      done, result,
    }
    const finish = (codeValue, signalValue, spawnError = null) => {
      if (entry.exited) return
      entry.exited = true
      if (entry.timer) { clearTimeout(entry.timer); entry.timer = null }
      activeChildren.delete(entry)
      cleanupNavDir(entry.dir)
      entry.dir = null
      if (spawnError) {
        rejectResult(new Error(`无法启动网页进程：${spawnError?.message || spawnError}`))
      } else if (entry.stopping) {
        rejectResult(new Error(entry.stopReason === 'timeout' ? '网页操作超时。' : '网页操作已取消。'))
      } else {
        const parsed = parseNavResult(entry.stdout, entry.nonce)
        if (parsed && parsed.ok === true) {
          resolveResult(parsed.value ?? null)
        } else if (parsed && parsed.ok === false) {
          const error = new Error(parsed.error?.message || '网页操作失败。')
          if (parsed.error?.code) error.code = parsed.error.code
          rejectResult(error)
        } else {
          rejectResult(new Error(`网页操作没有返回结果（${codeValue ?? signalValue ?? '未知'}）。`))
        }
      }
      resolveDone()
    }
    activeChildren.add(entry)
    proc.stdout?.on('data', (chunk) => { entry.stdout += String(chunk) })
    proc.stderr?.on('data', (chunk) => { entry.stderr += String(chunk) })
    proc.on('error', (error) => finish(null, null, error))
    proc.on('close', (codeValue, signalValue) => finish(codeValue, signalValue))
    if (timeoutMs > 0) {
      entry.timer = setTimeout(() => { void stopChildProcess(entry, 'timeout') }, timeoutMs)
      entry.timer.unref?.()
    }
    return entry
  } catch (error) {
    cleanupNavDir(dir)
    return failedChildEntry(new Error(`无法启动网页进程：${error?.message || error}`))
  }
}
async function stopChildProcess(entry, reason) {
  if (!entry) return
  if (!entry.exited) {
    entry.stopping = true
    entry.stopReason = reason || 'cancel'
    const fallback = setTimeout(() => {
      if (!entry.exited && entry.child) { try { entry.child.kill('SIGKILL') } catch { /* already gone */ } }
    }, 1000)
    fallback.unref?.()
    try { entry.child?.kill() } catch { /* already gone */ }
    await entry.done
    clearTimeout(fallback)
  }
  cleanupNavDir(entry.dir)
  entry.dir = null
}
async function stopLoadingForRecord(record) {
  if (!record || !record.page || !record.task) return
  try {
    const tabs = await getTabs(record.task)
    const exists = tabs.some((tab) => tabTargetId(tab, record.task?.spaceId ?? record.spaceId) === record.targetId || tab.label === record.label)
    if (!exists) return
  } catch (error) {
    log('debug', 'stopLoading 前查标签失败，跳过', errorInfo(error))
    return
  }
  const current = tabNavBusy.get(record.targetId)
  if (current && current !== record) return
  try {
    await record.page.cdp('Page.stopLoading')
  } catch (error) {
    log('debug', '结束导航子进程后 stopLoading 失败', errorInfo(error))
  }
}
async function stopAllNavChildren(reason = 'dispose', { stopLoading = false } = {}) {
  const navRecords = [...tabNavBusy.values()].filter((record) => record.entry && !record.entry.exited)
  for (const record of tabNavBusy.values()) record.closing = true
  cancelAllProbes()
  const entries = [...activeChildren]
  await Promise.allSettled(entries.map((entry) => stopChildProcess(entry, reason)))
  if (stopLoading) await Promise.allSettled(navRecords.map((record) => stopLoadingForRecord(record)))
  tabNavBusy.clear()
  navByCommandId.clear()
}
function cancelProbeForTarget(targetId) {
  const info = tabProbes.get(targetId)
  if (!info) return
  tabProbes.delete(targetId)
  void stopChildProcess(info.entry, 'probe-cancel').catch(() => {})
}
function cancelProbesForView(view) {
  if (!view) return
  for (const [targetId, info] of tabProbes) {
    if (info.viewId === view.id) cancelProbeForTarget(targetId)
  }
}
function cancelAllProbes() {
  for (const targetId of [...tabProbes.keys()]) cancelProbeForTarget(targetId)
}
const preparingNever = new Set()
async function prepareNeverEnabledView(view) {
  if (!view || stopped || notice || currentView !== view || enabledTabs.has(view.targetId) || viewBusy(view)) return
  if (currentDialog && currentDialog.view === view) return
  const targetId = view.targetId
  if (tabProbes.has(targetId) || preparingNever.has(view.id)) return
  preparingNever.add(view.id)
  let dialogError = false
  try {
    try {
      await view.page.cdp('Page.getNavigationHistory')
    } catch (error) {
      if (isDialogOpenError(error)) dialogError = true
    }
    if (currentView !== view || stopped || notice || enabledTabs.has(view.targetId) || viewBusy(view)) return
    if (dialogError) {
      const shown = await handleDialogFromMain(view)
      if (currentView !== view || stopped || notice || enabledTabs.has(view.targetId) || viewBusy(view)) return
      if (shown) return
    }
    if (currentView !== view || stopped || notice || enabledTabs.has(view.targetId) || viewBusy(view)) return
    if (currentDialog && currentDialog.view === view) return
    if (tabProbes.has(targetId)) return
    const seqAtInfo = dialogEventSeq
    const entry = startChildProcess({
      mode: 'infoDialog',
      spaceId: view.task?.spaceId ?? task?.spaceId ?? space.id,
      spaceName: space.name || options.spaceName,
      label: view.label,
      targetId,
    }, { timeoutMs: STATE_QUERY_TIMEOUT_MS })
    const info = { entry, viewId: view.id, targetId }
    tabProbes.set(targetId, info)
    entry.result.then(async (result) => {
      if (tabProbes.get(targetId) === info) tabProbes.delete(targetId)
      if (currentView !== view || stopped || viewBusy(view)) return
      const enableAt = Date.now()
      try {
        await view.page.cdp('Page.enable', {}, { timeout: PAGE_ENABLE_TIMEOUT_MS })
        enabledTabs.add(targetId)
      } catch (error) {
        if (isDialogOpenError(error)) {
          log('debug', 'Page.enable blocked by dialog', errorInfo(error))
          await handleDialogFromMain(view)
          return
        }
        log('debug', `Page.enable failed on ${view.label} after ${Date.now() - enableAt}ms`, errorInfo(error))
        return
      }
      if (currentView !== view || stopped || viewBusy(view)) return
      if (result && result.dialog && dialogEventSeq === seqAtInfo && !currentDialog) sendInfoDialog(view, result.dialog)
      void startScreencast(view)
    }).catch(() => {
      if (tabProbes.get(targetId) === info) tabProbes.delete(targetId)
    })
  } finally {
    preparingNever.delete(view.id)
  }
}
function ensureViewReady(view, { attach = false } = {}) {
  if (!view || stopped || notice) return
  const targetId = view.targetId
  if (enabledTabs.has(targetId)) {
    if (attach || !streaming || streamView !== view) void attachEnabledView(view)
    return
  }
  if (viewBusy(view)) return
  if (currentDialog && currentDialog.view === view) return
  if (tabProbes.has(targetId)) return
  void prepareNeverEnabledView(view)
}
function navBusyError() {
  const error = new Error('这个网页正在打开，请稍后再试。')
  error.code = 'navigation_busy'
  return error
}
async function runViewNavigation(view, action, args, commandId) {
  if (viewBusy(view)) throw navBusyError()
  let payload
  if (action === 'navigate') {
    const url = String(args.url || '').trim()
    if (!url) throw new Error('请填写要打开的网址。')
    payload = { mode: 'navigate', url, timeoutMs: Number(args.timeoutMs) || 30000 }
  } else if (action === 'reload') {
    payload = { mode: 'reload', timeoutMs: Number(args.timeoutMs) || 30000 }
  } else if (action === 'back' || action === 'forward') {
    payload = { mode: action }
  } else {
    throw new Error('不支持这个页面操作。')
  }
  const targetId = viewTargetId(view)
  cancelProbeForTarget(targetId)
  const record = { targetId, viewId: view.id, label: view.label, task: view.task, page: view.page, action, entry: null, commandId, closing: false, stopLoadingOnEnd: false }
  tabNavBusy.set(targetId, record)
  if (commandId !== undefined && commandId !== null) navByCommandId.set(commandId, record)
  if (currentView && viewTargetId(currentView) === targetId) void pushState(false).catch(() => {})
  let entry = null
  try {
    entry = startChildProcess({
      ...payload,
      spaceId: view.task?.spaceId ?? task?.spaceId ?? space.id,
      spaceName: space.name || options.spaceName,
      label: view.label,
      targetId,
      requestId: commandId ?? null,
    })
    record.entry = entry
    const result = await entry.result
    if (action === 'navigate') return { url: result?.url ?? payload.url, title: result?.title ?? '' }
    return { url: result?.url ?? '', title: result?.title ?? '' }
  } finally {
    if (record.stopLoadingOnEnd && !record.closing) await stopLoadingForRecord(record)
    if (tabNavBusy.get(targetId) === record) tabNavBusy.delete(targetId)
    if (commandId !== undefined && commandId !== null && navByCommandId.get(commandId) === record) navByCommandId.delete(commandId)
    if (!stopped && !record.closing) {
      const cur = currentView
      if (cur && viewTargetId(cur) === targetId) {
        if (!viewBusy(cur)) ensureViewReady(cur, { attach: true })
        void pushState(true).catch(() => {})
      }
    }
  }
}
async function stopNavChildrenForTab(taskObj, label) {
  const records = [...tabNavBusy.values()].filter((record) => record.task === taskObj && record.label === label)
  for (const record of records) record.closing = true
  await Promise.allSettled(records.map((record) => stopChildProcess(record.entry, 'close-tab')))
  for (const record of records) {
    if (tabNavBusy.get(record.targetId) === record) tabNavBusy.delete(record.targetId)
  }
}
async function shutdownWorker(code = 0) {
  if (shuttingDown) return
  shuttingDown = true
  stopped = true
  streaming = false
  streamGeneration += 1
  try { await stopAllNavChildren('shutdown', { stopLoading: true }) } catch { /* best effort */ }
  try { await releaseAllAndWait(1000) } catch { /* best effort */ }
  process.exit(code)
}

// ---------- 输入与操作 ----------
function currentViewInfo(viewId = currentView?.id) {
  return viewId && lastState && lastState.viewId === viewId ? lastState.info ?? null : null
}
function mousePoint(event, info = currentViewInfo()) {
  const x = Number(event.x)
  const y = Number(event.y)
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('鼠标位置无效。')
  const maxX = Number(info?.w) > 0 ? Number(info.w) : Infinity
  const maxY = Number(info?.h) > 0 ? Number(info.h) : Infinity
  return { x: Math.max(0, Math.min(maxX, x)), y: Math.max(0, Math.min(maxY, y)) }
}
function mouseButton(value) {
  return ['left', 'right', 'middle', 'back', 'forward'].includes(value) ? value : 'left'
}
// 移动时也要说明按着哪个键：只给 buttons，网页收得到移动，但浏览器不当成拖动，选不中文字。
function heldButton(buttons) {
  if (buttons & 1) return 'left'
  if (buttons & 2) return 'right'
  if (buttons & 4) return 'middle'
  return 'none'
}
function cdpModifiers(value) {
  const number = Number(value)
  return Number.isFinite(number) ? (number & 15) : 0
}
async function dispatchInputEvent(event, targetPage = currentView?.page, pageInfo = currentViewInfo()) {
  if (!event || typeof event !== 'object') throw new Error('输入内容格式不对。')
  if (!targetPage) throw incompleteError()
  const modifiers = cdpModifiers(event.modifiers)
  switch (event.kind) {
    case 'mouseMove': {
      const { x, y } = mousePoint(event, pageInfo)
      const buttons = Number(event.buttons) || 0
      await targetPage.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: heldButton(buttons), buttons, modifiers })
      return
    }
    case 'mouseDown': {
      const { x, y } = mousePoint(event, pageInfo)
      await targetPage.cdp('Input.dispatchMouseEvent', {
        type: 'mousePressed', x, y, button: mouseButton(event.button),
        buttons: Number(event.buttons) || 0,
        clickCount: Math.max(1, Math.min(3, Number(event.clickCount) || 1)),
        modifiers,
      })
      return
    }
    case 'mouseUp': {
      const { x, y } = mousePoint(event, pageInfo)
      await targetPage.cdp('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x, y, button: mouseButton(event.button),
        buttons: Number(event.buttons) || 0,
        clickCount: Math.max(1, Math.min(3, Number(event.clickCount) || 1)),
        modifiers,
      })
      return
    }
    case 'wheel': {
      const { x, y } = mousePoint(event, pageInfo)
      await targetPage.cdp('Input.dispatchMouseEvent', {
        type: 'mouseWheel', x, y, deltaX: Number(event.deltaX) || 0, deltaY: Number(event.deltaY) || 0, modifiers,
      })
      return
    }
    case 'keyDown': {
      const keyCode = Number(event.keyCode) || 0
      // 不带 nativeVirtualKeyCode：带了以后，用户在 ego 窗口里打开过这个空间，按键就到不了网页，命令却照样返回成功。松开时一样。
      const base = {
        key: String(event.key || ''), code: String(event.code || ''),
        windowsVirtualKeyCode: keyCode,
        modifiers, autoRepeat: event.autoRepeat === true, location: Number(event.location) || 0,
      }
      if (typeof event.text === 'string' && event.text.length > 0) {
        await targetPage.cdp('Input.dispatchKeyEvent', {
          type: 'keyDown', ...base, text: event.text,
          unmodifiedText: typeof event.unmodifiedText === 'string' ? event.unmodifiedText : event.text,
        })
      } else {
        await targetPage.cdp('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base })
      }
      return
    }
    case 'keyUp': {
      const keyCode = Number(event.keyCode) || 0
      await targetPage.cdp('Input.dispatchKeyEvent', {
        type: 'keyUp', key: String(event.key || ''), code: String(event.code || ''),
        windowsVirtualKeyCode: keyCode,
        modifiers, location: Number(event.location) || 0,
      })
      return
    }
    case 'insertText': {
      if (typeof event.text === 'string' && event.text.length > 0) await targetPage.cdp('Input.insertText', { text: event.text })
      return
    }
    default:
      throw new Error(`不认识的输入类型：${event.kind}`)
  }
}
async function inputBatch(viewId, events, commandId) {
  const view = currentView
  if (!view || view.id !== viewId || !Array.isArray(events)) throw incompleteError()
  const pageInfo = currentViewInfo(view.id)
  let sent = 0
  let lastProgressAt = Date.now()
  const progress = () => {
    const now = Date.now()
    if (commandId !== undefined && now - lastProgressAt >= PROGRESS_INTERVAL_MS) {
      lastProgressAt = now
      send({ type: 'progress', id: commandId, count: sent })
    }
  }
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]
    if (!event || typeof event !== 'object' || (event.viewId !== undefined && event.viewId !== viewId)) {
      markRemainingReleases(events, i, view)
      throw incompleteError()
    }
    if (currentView !== view || currentView.id !== viewId || currentDialog) {
      markRemainingReleases(events, i, view)
      throw incompleteError()
    }
    const key = pressKeyFor(view, event)
    const isPress = event.kind === 'keyDown' || event.kind === 'mouseDown'
    const isRelease = event.kind === 'keyUp' || event.kind === 'mouseUp'
    let record = null
    if (isRelease) {
      record = key ? pressed.get(key) : null
      if (!record || record.view !== view) continue
    }
    // 调用前先记下按下：只有明确报 cannot run while … is open 才知道没送到，其他错误保留记录等松开。
    if (isPress) record = recordPress(event, view)
    const removeRecord = () => { if (record && pressed.get(record.key) === record) pressed.delete(record.key) }
    try {
      await dispatchInputEvent(event, view.page, pageInfo)
      if (isRelease) removeRecord()
      sent += 1
      progress()
    } catch (error) {
      if (isDialogInputError(error)) {
        if (isPress && record) record.pendingRelease = true
        else if (isRelease) removeRecord()
        sent += 1
        progress()
        markRemainingReleases(events, i + 1, view)
        if (remainingOnlySilent(events, i + 1)) return `已发送 ${sent} 个输入。`
        throw incompleteError()
      }
      if (isDialogOpenError(error)) {
        if (isPress) removeRecord()
        else if (isRelease && record) record.pendingRelease = true
        markRemainingReleases(events, i + 1, view)
        throw incompleteError()
      }
      if (isPress && record) record.pendingRelease = true
      else if (isRelease && record) {
        if (await releaseTabStillThere(view)) {
          if (pressed.get(record.key) === record) record.pendingRelease = true
        } else removeRecord()
      }
      markRemainingReleases(events, i + 1, view)
      throw incompleteError()
    }
  }
  return `已发送 ${sent} 个输入。`
}

async function settleDialog(accept, promptText, dialogId) {
  const dialog = currentDialog
  if (!dialog || typeof dialogId !== 'string' || dialog.id !== dialogId) {
    const error = new Error('这个网页弹窗已过期。')
    error.code = 'stale_dialog'
    throw error
  }
  if (settlingDialogId !== null && settlingDialogId === dialogId) {
    const error = new Error('这个网页弹窗正在处理中。')
    error.code = 'dialog_busy'
    throw error
  }
  settlingDialogId = dialogId
  const page = dialog.view.page
  try {
    try {
      if (accept) {
        if (typeof promptText === 'string') await page.acceptDialog(promptText)
        else await page.acceptDialog()
      } else {
        await page.dismissDialog()
      }
    } catch (methodError) {
      if (!currentDialog || currentDialog.id !== dialogId) {
        const error = new Error('这个网页弹窗已过期。')
        error.code = 'stale_dialog'
        throw error
      }
      try {
        const params = { accept }
        if (accept && typeof promptText === 'string') params.promptText = promptText
        await page.cdp('Page.handleJavaScriptDialog', params)
      } catch (cdpError) {
        log('debug', 'dialog settle failed', errorInfo(methodError), errorInfo(cdpError))
        throw new Error('网页弹窗还没有处理成功，请再试一次。')
      }
    }
    if (!currentDialog || currentDialog.id !== dialogId) return
    dialogEventSeq += 1
    currentDialog = null
    dialogFromInfo = false
    sendDialog(null, currentView?.id ?? null)
    firePendingReleases()
    if (currentView && enabledTabs.has(currentView.targetId) && (!streaming || streamView !== currentView)) void startScreencast(currentView)
  } finally {
    if (settlingDialogId === dialogId) settlingDialogId = null
  }
}
async function closeTabByLabel(label) {
  if (!task) throw new Error('当前没有打开网页')
  const taskAtStart = task
  const viewAtStart = currentView
  const tabs = await getTabs(taskAtStart)
  if (task !== taskAtStart) throw new Error('网页已切换，请重试。')
  if (tabs.length <= 1) throw new Error('不能关闭最后一个标签页，请先新建标签页。')
  const target = String(label || currentView?.label || '')
  if (!tabs.some((tab) => tab.label === target)) {
    throw new Error(`没有叫「${target}」的标签页。现有：${tabs.map((tab) => tab.label).join('、') || '无'}`)
  }
  const closingTab = tabs.find((tab) => tab.label === target)
  if (closingTab) {
    const closingId = tabTargetId(closingTab, taskAtStart?.spaceId ?? space.id)
    enabledTabs.delete(closingId)
  }
  await stopNavChildrenForTab(taskAtStart, target)
  if (target !== viewAtStart?.label) {
    const closingPage = taskAtStart.page(target)
    await closingPage.close()
    discardPressedForTaskLabel(taskAtStart, target)
    stateSignature = ''
    return `已关闭标签页 ${target}。`
  }
  const index = tabs.findIndex((tab) => tab.label === target)
  const next = tabs[index + 1] || tabs[index - 1]
  const closingPage = taskAtStart.page(target)
  await closingPage.close()
  discardPressedForTaskLabel(taskAtStart, target)
  stopScreencast()
  await switchPageFor(taskAtStart, next.label)
  return `已关闭标签页 ${target}，已切换到 ${next.label}。`
}
function ensureActiveView() {
  if (!initialized) throw new Error('网页还在连接中，请稍后再试。')
  if (notice) throw new Error('当前没有可操作的网页')
  if (!currentView) throw new Error('当前没有选中的网页。')
  return currentView
}

async function createNewTab({ deferStream = false } = {}) {
  if (!initialized) throw new Error('网页还在连接中，请稍后再试。')
  if (notice || !task) throw new Error('当前没有可操作的网页')
  const taskAtStart = task
  const page = await taskAtStart.newPage()
  if (task !== taskAtStart) throw new Error('网页已切换，请重试。')
  if (knownTabLabels !== null) knownTabLabels.add(page.label)
  await switchPageFor(taskAtStart, page.label, { start: !deferStream })
  const view = currentView && currentView.label === page.label ? currentView : null
  return { page, label: page.label, view }
}
async function runAction(action, args, commandId, expectedView = null) {
  args = args || {}
  if (action === 'release_all') {
    if (expectedView) markPendingReleasesForView(expectedView)
    else markAllPendingReleases()
    firePendingReleases()
    return '已松开按键。'
  }
  if (action === 'take_over') {
    if (!initialized) throw new Error('网页还在连接中，请稍后再试。')
    const wanted = space.id ?? (space.name || options.spaceId || options.spaceName)
    if (!wanted) throw new Error('当前没有可接回的网页')
    const next = await takeOverTaskSpace(wanted)
    if (!next) throw new Error('无法接回网页')
    task = next
    const listed = await listSpacesResult()
    if (task !== next) throw new Error('网页已切换，请重试。')
    const current = listed.ok ? listed.spaces.find((entry) => sameId(entry.id, next?.spaceId) || entry.name === space.name) : null
    if (current) space = { name: current.name ?? space.name, id: current.id ?? next?.spaceId ?? space.id }
    else space = { name: space.name || options.spaceName, id: next?.spaceId ?? space.id }
    notice = null
    takenOver = true
    knownTabLabels = null
    const tabs = await getTabs(next).catch(() => [])
    if (task !== next) throw new Error('网页已切换，请重试。')
    knownTabLabels = new Set(tabs.map((tab) => tab.label))
    if (tabs.length > 0) {
      const first = tabs.find((tab) => tab.active) || tabs.find((tab) => tab.label === 'p1') || tabs[0]
      await switchPageFor(next, first.label)
    } else {
      await clearView()
      await pushState(true).catch(() => {})
    }
    return '已接回网页。'
  }
  if (action === 'hand_off') {
    if (!initialized) throw new Error('网页还在连接中，请稍后再试。')
    if (!task) return '当前没有网页。'
    if (typeof task.handOff !== 'function') throw new Error('当前网页不支持交还。')
    await clearView()
    await stopAllNavChildren('hand-off', { stopLoading: true })
    await task.handOff()
    takenOver = false
    stateSignature = ''
    await pushState(true).catch(() => {})
    return '已交还网页。'
  }
  if (action === 'input_batch') {
    return inputBatch(args.viewId, args.events, commandId)
  }
  if (action === 'close_tab') {
    ensureActiveView()
    return await closeTabByLabel(args.label)
  }
  if (action === 'accept_dialog') {
    await settleDialog(true, typeof args.promptText === 'string' ? args.promptText : undefined, args.dialogId)
    return '已确定网页弹窗。'
  }
  if (action === 'dismiss_dialog') {
    await settleDialog(false, undefined, args.dialogId)
    return '已取消网页弹窗。'
  }
  if (expectedView && currentView !== expectedView) throw new Error('网页已切换，请重试。')
  const view = ensureActiveView()
  switch (action) {
    case 'navigate':
    case 'back':
    case 'forward':
    case 'reload':
      await waitForViewInputIdle(view, 1000)
      if (cancelledCommandIds.has(commandId)) return undefined
      if (currentView !== view) throw new Error('网页已切换，请重试。')
      return await runViewNavigation(view, action, args, commandId)
    case 'select_tab': {
      if (!args.label) throw new Error('请指定要切换的标签页。')
      await switchPage(String(args.label))
      return `已切换到标签页 ${args.label}。`
    }
    default:
      throw new Error('不支持这个页面操作。')
  }
}
async function handleMessage(message, expectedView = null) {
  if (!message || typeof message !== 'object') return
  if (message.type === 'cancel') {
    if (message.id !== undefined && message.id !== null) {
      cancelledCommandIds.add(message.id)
      const record = navByCommandId.get(message.id)
      if (record?.entry) {
        record.stopLoadingOnEnd = true
        void stopChildProcess(record.entry, 'cancel').catch(() => {})
      }
    }
    return
  }
  if (message.type === 'busy') {
    aiBusy = message.busy === true
    if (!aiBusy && initialized) void stateLoopTick()
    return
  }
  if (message.type === 'init') {
    try {
      if (initialized) throw new Error('工作进程已经初始化。')
      options = { ...options, ...(message.config || {}) }
      if (typeof message.config?.busy === 'boolean') aiBusy = message.config.busy
      options.frameQuality = Math.max(30, Math.min(95, Number(options.frameQuality) || 92))
      options.frameMaxWidth = Math.max(320, Math.min(3840, Number(options.frameMaxWidth) || 3200))
      options.frameMaxHeight = Math.max(240, Math.min(2160, Number(options.frameMaxHeight) || 2000))
      options.frameIntervalMs = Math.max(50, Math.min(1000, Number(options.frameIntervalMs) || 90))
      if (!options.spaceName) throw new Error('缺少要跟随的浏览器空间名')
      await ensureInitial()
      initialized = true
      if (currentView) {
        sendQuickState(currentView)
        void pushState(true).catch(() => {})
      } else {
        await pushState(true).catch(() => {})
      }
      void stateLoop()
      send({
        type: 'response', id: message.id, ok: true,
        value: {
          viewId: currentView?.id ?? null,
          spaceId: task?.spaceId ?? space.id ?? null,
          spaceName: space.name || options.spaceName,
          selected: currentView?.label ?? null,
          notice,
        },
      })
      log('info', `bridge ready in task space "${options.spaceName}" (${space.id ?? '?'}), notice=${notice ?? 'none'}`)
    } catch (error) {
      send({ type: 'response', id: message.id, ok: false, error: errorInfo(error) })
    }
    return
  }
  if (message.type === 'command') {
    if (cancelledCommandIds.delete(message.id)) return
    const action = String(message.action)
    const locked = VIEW_LOCK_ACTIONS.has(action)
    try {
      let value
      if (action === 'new_tab') {
        const args = message.args || {}
        const created = await withViewLock(async () => {
          await waitForViewInputIdle(currentView, 1000)
          if (cancelledCommandIds.delete(message.id)) return undefined
          return await createNewTab({ deferStream: Boolean(args.url) })
        })
        if (created) {
          if (args.url && created.view && !cancelledCommandIds.has(message.id)) {
            const result = await runViewNavigation(created.view, 'navigate', { url: args.url, timeoutMs: args.timeoutMs }, message.id)
            value = { label: created.label, title: result?.title || '', url: result?.url || '' }
          } else {
            value = { label: created.label }
          }
        }
      } else {
        value = locked
          ? await withViewLock(async () => {
            await waitForViewInputIdle(currentView, 1000)
            if (cancelledCommandIds.delete(message.id)) return undefined
            return await runAction(action, message.args || {}, message.id, null)
          })
          : await runAction(action, message.args || {}, message.id, expectedView)
      }
      // 输入批次不做状态/标签查询，避免每批多三次查询；其他命令完成后刷新状态。
      if (action !== 'input_batch') void pushState(true).catch(() => {})
      send({ type: 'response', id: message.id, ok: true, value })
    } catch (error) {
      if (action !== 'input_batch') void pushState(true).catch(() => {})
      send({ type: 'response', id: message.id, ok: false, error: errorInfo(error) })
    } finally {
      cancelledCommandIds.delete(message.id)
    }
    return
  }
  if (message.type === 'ping') {
    send({ type: 'pong', id: message.id, state: lastState ? { phase: lastState.phase, selected: lastState.selected } : null })
  }
}
let ticking = null
async function stateLoopTick() {
  if (ticking || stopped) return
  ticking = (async () => {
    try {
      await withViewLock(async () => {
        const active = await followSpace()
        if (!active || notice) return
        await refreshSelectedPage()
      })
    } catch (error) {
      log('debug', 'state tick failed', errorInfo(error))
    } finally {
      ticking = null
    }
    afterViewPoll()
  })()
  await ticking
}
async function waitForViewInputIdle(view, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const pending = view ? viewQueues.get(view.id) : null
    if (!pending) return
    const left = deadline - Date.now()
    if (left <= 0) return
    await Promise.race([pending.catch(() => {}), sleep(left)])
    if (viewQueues.get(view?.id) === pending && Date.now() >= deadline) return
  }
}
function enqueue(message) {
  // busy、cancel 和弹窗操作不排输入队列；输入类命令按 view 各走一条队列；换画面命令走 viewLock。
  const bypass = message && (message.type === 'cancel'
    || (initialized && (message.type === 'busy'
      || (message.type === 'command' && (message.action === 'accept_dialog' || message.action === 'dismiss_dialog'
        || VIEW_LOCK_ACTIONS.has(String(message.action)))))))
  if (bypass) {
    void handleMessage(message).catch((error) => { log('error', 'message handler failed', errorInfo(error)) })
    return
  }
  if (message?.type === 'command' && INPUT_QUEUE_ACTIONS.has(String(message.action))) {
    const view = currentView
    const key = view?.id ?? '__none__'
    const prev = viewQueues.get(key) || Promise.resolve()
    const next = prev.then(() => handleMessage(message, view)).catch((error) => { log('error', 'message handler failed', errorInfo(error)) })
    viewQueues.set(key, next)
    next.finally(() => { if (viewQueues.get(key) === next) viewQueues.delete(key) })
    return
  }
  if (message?.type === 'command' && NAV_COMMANDS.has(String(message.action))) {
    // 导航命令只排在本 view 在途输入之后，不占全局命令队列，也不让等待子进程的 promise 堵住切标签。
    const view = currentView
    const key = view?.id ?? '__none__'
    const waitInput = viewQueues.get(key) || Promise.resolve()
    waitInput.then(() => handleMessage(message, view)).catch((error) => { log('error', 'message handler failed', errorInfo(error)) })
    return
  }
  queue = queue.then(() => handleMessage(message)).catch((error) => { log('error', 'message handler failed', errorInfo(error)) })
}
let buffer = ''
const decoder = new StringDecoder('utf8')
function connect() {
  socket = net.connect({ host: CONFIG.host || '127.0.0.1', port: CONFIG.port })
  socket.setNoDelay(true)
  socket.on('connect', () => {
    send({ type: 'hello', protocol: 1, token: CONFIG.token, pid: process.pid })
  })
  socket.on('data', (chunk) => {
    buffer += decoder.write(chunk)
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (!line.trim()) continue
      let message
      try { message = JSON.parse(line) } catch { continue }
      enqueue(message)
    }
  })
  socket.on('error', () => { /* the close event below performs cleanup */ })
  socket.on('close', () => {
    stopped = true
    streaming = false
    streamGeneration += 1
    currentView = null
    queue = Promise.resolve()
    void shutdownWorker(0)
  })
}
process.on('SIGTERM', () => { void shutdownWorker(0) })
process.on('SIGINT', () => { void shutdownWorker(0) })
connect()

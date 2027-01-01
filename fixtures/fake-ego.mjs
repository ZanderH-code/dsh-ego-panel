#!/usr/bin/env node
// 测试用的假 ego-browser：接受 `nodejs -e <code>`，在进程里提供 listTaskSpaces / useTaskSpace /
// takeOverTaskSpace 等最小接口，经回环连接运行真正的 lib/bridge.mjs。
// 状态文件路径由 FAKE_EGO_SPACES 给，调用和输入追加到 FAKE_EGO_LOG。
import fs from 'node:fs'
import path from 'node:path'

const argv = process.argv.slice(2)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const envIn = process.env
const mode = envIn.FAKE_EGO_ERROR || ''
if (mode === 'onboarding') {
  process.stderr.write('Please complete the onboarding process in the ego window.\n')
  process.exit(1)
}
if (mode === 'admin') {
  process.stderr.write('ego lite closed the connection because ego-browser is running as administrator\n')
  process.exit(1)
}
const codeIndex = argv.indexOf('-e')
if (argv[0] !== 'nodejs' || codeIndex < 0 || !argv[codeIndex + 1]) {
  process.stderr.write('fake ego: only `nodejs -e <code>` is supported\n')
  process.exit(2)
}
const code = argv[codeIndex + 1]
const isProbeProcess = code.includes('nav-child.mjs')
const spacesFile = envIn.FAKE_EGO_INTERNAL_SPACES || envIn.FAKE_EGO_SPACES
const logFile = envIn.FAKE_EGO_INTERNAL_LOG || envIn.FAKE_EGO_LOG
const listFailFileConst = envIn.FAKE_EGO_LIST_FAIL_FILE || ''
const listFailTextConst = envIn.FAKE_EGO_LIST_FAIL_TEXT || ''

function log(entry) {
  if (!logFile) return
  try { fs.appendFileSync(logFile, `${JSON.stringify({ pid: process.pid, ...entry })}\n`) } catch { /* ignore */ }
}

// 真 ego-browser 的锁按实测建模：
// - 本进程自己发起一直不返回的导航时，本进程的页面和标签命令都排队（另开进程不受影响）；
// - 别的进程在某个标签上导航未返回时，本进程查这个标签的 info/evaluate 会一直等，并占住本进程的页面命令锁；
// - 标签 tabs/newPage 和 listTaskSpaces 不在这把页面锁里，照常返回。
const gates = {
  all: { chain: Promise.resolve(), active: 0 },
  page: { chain: Promise.resolve(), active: 0 },
}
function holdGate(name, fn) {
  const g = gates[name]
  let release
  const mine = new Promise((resolve) => { release = resolve })
  const prev = g.chain
  g.chain = prev.then(() => mine)
  g.active += 1
  const run = async () => {
    try { return await fn() } finally { g.active -= 1; release() }
  }
  return prev.then(run, run)
}
async function passPageGate() {
  while (gates.page.active > 0) await gates.page.chain
}
async function passGates(levels) {
  while (gates.all.active > 0) await gates.all.chain
  if (levels.includes('page')) await passPageGate()
}
function readState() {
  try {
    return JSON.parse(fs.readFileSync(spacesFile, 'utf8'))
  } catch {
    return { spaces: [], tabs: {} }
  }
}

// 用例按需扣住某个标签的某种返回：{ history|events|ack: '标签名' }，去掉就放行。
// 单独一个文件，免得和假 ego 自己改状态文件互相覆盖。
function heldLabel(name) {
  try { return JSON.parse(fs.readFileSync(`${spacesFile}.holds`, 'utf8'))[name] || '' } catch { return '' }
}
async function passHold(name, spaceId, label) {
  if (isProbeProcess || heldLabel(name) !== label) return
  log({ kind: 'held', name, spaceId, label })
  while (heldLabel(name) === label) await sleep(10)
}

function writeState(state) {
  const temp = `${spacesFile}.${process.pid}.tmp`
  fs.writeFileSync(temp, JSON.stringify(state, null, 2))
  fs.renameSync(temp, spacesFile)
}

// 读、改、写一气做完：用例和几个假 ego 进程同时改这个文件，不加锁会把别人刚写的改回去。
// 锁是同名 .lock 目录，用例那边（host.test.mjs 的 writeJsonFile）用的是同一把；拿着锁的进程被结束时，1 秒后视为作废。
function withLock(fn) {
  const lock = `${spacesFile}.lock`
  for (;;) {
    try { fs.mkdirSync(lock); break } catch (error) {
      if (error?.code !== 'EEXIST') break // 目录已经清掉了，不用再锁
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 1000) fs.rmdirSync(lock) } catch { /* 刚好放开了 */ }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2)
    }
  }
  try { return fn() } finally { try { fs.rmdirSync(lock) } catch { /* 已作废 */ } }
}
function withState(fn) {
  return withLock(() => {
    const state = readState()
    const result = fn(state)
    writeState(state)
    return result
  })
}

function findSpace(state, wanted) {
  return state.spaces.find((space) => String(space.id) === String(wanted) || space.name === wanted) || null
}

function navKey(spaceId, label) { return `${spaceId}:${label}` }
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try { process.kill(pid, 0); return true } catch (error) { return error && error.code === 'EPERM' }
}
function activeNavigation(spaceId, label) {
  const state = readState()
  const entry = state.navigations && state.navigations[navKey(spaceId, label)]
  if (!entry) return null
  if (entry.until && Date.now() >= entry.until) return null
  if (!pidAlive(entry.pid)) {
    withState((next) => {
      if (next.navigations && next.navigations[navKey(spaceId, label)] === entry) delete next.navigations[navKey(spaceId, label)]
    })
    return null
  }
  return entry
}
function hasActiveNavigation(spaceId, label) { return Boolean(activeNavigation(spaceId, label)) }
function beginNavigation(spaceId, label, kind, url) {
  withState((state) => {
    state.navigations = state.navigations || {}
    state.navigations[navKey(spaceId, label)] = { pid: process.pid, kind, url: url || '', startedAt: Date.now() }
  })
}
function endNavigation(spaceId, label) {
  withState((state) => {
    const key = navKey(spaceId, label)
    const entry = state.navigations && state.navigations[key]
    if (entry && entry.pid === process.pid) delete state.navigations[key]
  })
}
async function waitForForeignNavigation(spaceId, label) {
  while (hasActiveNavigation(spaceId, label)) {
    const entry = activeNavigation(spaceId, label)
    if (!entry || entry.pid === process.pid) return
    await sleep(20)
  }
}

function fakeNavTimeout(kind, timeoutMs, url) {
  const label = kind === 'reload' ? 'page.reload' : kind === 'history' ? 'Page.navigateToHistoryEntry' : 'page.goto'
  const target = url ? ` the navigation to "${url}"` : ' the navigation'
  return `${label} timed out after ${timeoutMs}ms waiting for domcontentloaded;${target} had not committed and was stopped, so the Page still shows its previous document. Retry with a longer timeout.`
}
function targetIdFor(spaceId, tab) {
  return tab.targetId || `space-${spaceId}-tab-${tab.label}`
}
function ensureHistory(tab) {
  if (!Array.isArray(tab.history) || tab.history.length === 0) tab.history = [tab.url || 'about:blank']
  if (!Number.isInteger(tab.historyIndex) || tab.historyIndex < 0 || tab.historyIndex >= tab.history.length) tab.historyIndex = tab.history.length - 1
  return tab.history
}
function historyPayload(state, tab) {
  const history = ensureHistory(tab)
  const entries = history.map((url, index) => ({
    id: index + 1,
    url,
    title: index === tab.historyIndex ? (tab.title || (url === tab.url ? tab.url : '')) : url,
  }))
  return { currentIndex: tab.historyIndex, entries }
}
// 实测：取画面没停就再开始会报错；弹窗开着时停画面会被拒绝，浏览器里照旧在取。按本进程和标签记。
const casting = new Set()
function makePage(spaceId, label) {
  const labelValue = label
  const dialogState = { pending: null, emitted: false, closed: false }
  log({ kind: 'page', spaceId, label: labelValue })
  function tabNow(state) { return (state.tabs?.[String(spaceId)] || []).find((item) => item.label === labelValue) || null }
  function setOpenDialog(pending) {
    withState((state) => {
      state.openDialogs = state.openDialogs || {}
      const attached = Array.isArray(state.attachedPids?.[String(spaceId)]) ? state.attachedPids[String(spaceId)] : []
      const known = new Set(attached)
      known.add(process.pid)
      state.openDialogs[`${spaceId}:${labelValue}`] = {
        type: pending?.type || 'alert',
        message: pending?.message || '',
        defaultPrompt: pending?.defaultPrompt || '',
        knownPids: [...known],
      }
    })
  }
  function clearOpenDialog() {
    withState((state) => {
      if (state.openDialogs) delete state.openDialogs[`${spaceId}:${labelValue}`]
    })
  }
  async function settle() {
    const pending = dialogState.pending
    if (pending?.delayMs) await sleep(Number(pending.delayMs))
    if (pending?.fail === 'other') {
      pending.fail = null
      dialogState.cdpOtherError = true
      throw new Error('dialog command failed')
    }
    if (pending?.fail === 'vanished') {
      dialogState.pending = null
      dialogState.closed = true
      dialogState.emitted = false
      clearOpenDialog()
      pending.resolve()
      return false
    }
    if (pending?.second) {
      const second = { ...pending.second, resolve: null }
      second.promise = new Promise((resolve) => { second.resolve = resolve })
      dialogState.pending = second
      dialogState.closed = false
      dialogState.emitted = false
      dialogState.shownAt = Date.now()
      setOpenDialog(second)
      log({ kind: 'dialogShown', spaceId, type: second.type || 'alert', second: true })
      pending.resolve()
      const secondDelay = Number.isFinite(Number(second.settleDelayMs)) ? Number(second.settleDelayMs) : 250
      await new Promise((resolve) => setTimeout(resolve, secondDelay))
      return true
    }
    if (!pending) {
      const shared = readState().openDialogs?.[`${spaceId}:${labelValue}`]
      if (shared) { clearOpenDialog(); return true }
      return false
    }
    dialogState.pending = null
    dialogState.closed = true
    dialogState.emitted = false
    clearOpenDialog()
    pending.resolve()
    return true
  }
  async function rawCdp(method, params) {
    if (method === 'Page.getNavigationHistory') await passHold('history', spaceId, labelValue)
    if (method === 'Page.screencastFrameAck') await passHold('ack', spaceId, labelValue)
    const stateNow = readState()
    if (method === 'Page.startScreencast' && stateNow.failStartScreencastOnce) {
      withState((state) => { state.failStartScreencastOnce = false })
      throw new Error('fake startScreencast failed')
    }
    if (method === 'Input.dispatchKeyEvent' && params.type === 'keyDown' && params.key === 'F' && stateNow.failKeyDownOnce) {
      withState((state) => { state.failKeyDownOnce = false })
      throw new Error('fake keyDown failed')
    }
    if (method === 'Input.dispatchKeyEvent' && params.type === 'keyUp' && stateNow.failKeyUpOnce) {
      withState((state) => { state.failKeyUpOnce = false })
      throw new Error('fake keyUp failed')
    }
    if (stateNow.hangLabel === labelValue && (method === 'Page.stopScreencast' || (method === 'Input.dispatchKeyEvent' && params.type === 'keyUp'))) {
      return await new Promise(() => {})
    }
    if (method === 'Page.getNavigationHistory' && stateNow.hangHistoryLabel === labelValue) {
      return await new Promise(() => {})
    }
    if (method === 'Input.dispatchKeyEvent' && params.type === 'keyUp' && stateNow.delayFirstKeyUpMs > 0 && !stateNow.delayKeyUpDone) {
      withState((state) => { state.delayKeyUpDone = true })
      log({ kind: 'cdp', spaceId, label: labelValue, method, params })
      await sleep(Number(stateNow.delayFirstKeyUpMs))
      return {}
    }
    const sharedDialogNow = stateNow.openDialogs?.[`${spaceId}:${labelValue}`] || null
    const sharedKnown = sharedDialogNow && Array.isArray(sharedDialogNow.knownPids) && sharedDialogNow.knownPids.includes(process.pid)
    const knownDialog = dialogState.pending || (sharedKnown ? sharedDialogNow : null)
    if (knownDialog && method !== 'Page.handleJavaScriptDialog') {
      throw new Error(`${method} cannot run while a JavaScript ${knownDialog.type || 'alert'} dialog ("${knownDialog.message || ''}") is open; call page.acceptDialog() or page.dismissDialog() first before other page commands`)
    }
    // 实测：ego 窗口正显示着这个空间时，带 nativeVirtualKeyCode 的按键返回成功，网页却收不到；不带的照常收到。
    if (method === 'Input.dispatchKeyEvent' && params.nativeVirtualKeyCode && stateNow.egoWindowShows === spaceId) {
      log({ kind: 'keySwallowed', spaceId, label: labelValue, type: params.type, key: params.key })
      return {}
    }
    if (method === 'Page.startScreencast' && casting.has(navKey(spaceId, labelValue))) throw new Error('Page.startScreencast: Screencast is already active')
    if (method === 'Page.startScreencast') casting.add(navKey(spaceId, labelValue))
    if (method === 'Page.stopScreencast') casting.delete(navKey(spaceId, labelValue))
    log({ kind: 'cdp', spaceId, label: labelValue, method, params })
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased' && readState().failMouseUpAfterDeliver) {
      withState((state) => { state.failMouseUpAfterDeliver = false; state.failTabs = true })
      throw new Error('fake mouseUp failed after delivering')
    }
    if (method === 'Input.dispatchKeyEvent' && params.type === 'keyUp' && readState().heldKeyUpOpensDialog) {
      withState((state) => { state.heldKeyUpOpensDialog = false })
      throw new Error('a JavaScript alert dialog ("新弹窗") opened while Input.dispatchKeyEvent was running; call page.acceptDialog() or page.dismissDialog() first before other page commands')
    }
    if (method === 'Page.handleJavaScriptDialog' && dialogState.cdpNoDialog) {
      dialogState.cdpNoDialog = false
      throw new Error('No dialog is showing')
    }
    if (method === 'Page.handleJavaScriptDialog' && dialogState.cdpOtherError) {
      dialogState.cdpOtherError = false
      throw new Error('dialog command failed')
    }
    if (method === 'Page.handleJavaScriptDialog' && dialogState.pending) {
      const pending = dialogState.pending
      dialogState.pending = null
      dialogState.closed = true
      dialogState.emitted = false
      pending.resolve()
      return {}
    }
    if (method === 'Input.insertText' && params.text === 'CLOSE_TARGET') {
      withState((state) => {
        state.tabs[String(spaceId)] = (state.tabs?.[String(spaceId)] || []).filter((tab) => tab.label !== labelValue)
      })
      return {}
    }
    if (method === 'Page.stopLoading' && stateNow.failStopLoadingOnce) {
      withState((state) => { state.failStopLoadingOnce = false })
      throw new Error('fake stopLoading failed')
    }
    if (method === 'Input.insertText' && params.text === 'FAIL_INPUT') throw new Error('fake input failure')
    if (method === 'Input.insertText' && params.text === 'WAIT_INPUT') {
      while (!readState().releaseStuckInput) await sleep(20)
      return {}
    }
    if (method === 'Input.insertText' && typeof params.text === 'string' && params.text.startsWith('SLOW:')) {
      await sleep(120)
      return {}
    }
    const configured = readState().dialogs?.[String(spaceId)]
    if (configured && dialogState.pending === null && (!configured.label || configured.label === labelValue)) {
      const trigger = configured.trigger || 'mouseDownHang'
      const isKeyTrigger = trigger === 'keyDown' && method === 'Input.dispatchKeyEvent' && params.type === 'keyDown' && params.key === 'Enter'
      const isMouseUpTrigger = trigger === 'mouseUp' && method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased'
      if (isKeyTrigger || isMouseUpTrigger) {
        dialogState.pending = { ...configured, resolve: null }
        dialogState.pending.promise = new Promise((resolve) => { dialogState.pending.resolve = resolve })
        dialogState.closed = false
        dialogState.emitted = false
        dialogState.shownAt = Date.now()
        setOpenDialog(configured)
        if (Number(configured.autoCloseMs) > 0) {
          const pending = dialogState.pending
          setTimeout(() => { if (dialogState.pending === pending) { dialogState.pending = null; dialogState.closed = true; clearOpenDialog() } }, Number(configured.autoCloseMs))
        }
        log({ kind: 'dialogShown', spaceId, type: configured.type || 'alert' })
        throw new Error(`a JavaScript ${configured.type || 'alert'} dialog ("${configured.message || ''}") opened while ${method} was running; call page.acceptDialog() or page.dismissDialog() first before other page commands`)
      }
      if (trigger === 'mouseDownHang' && method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed' && !dialogState.closed) {
        dialogState.pending = { ...configured, resolve: null }
        dialogState.pending.promise = new Promise((resolve) => { dialogState.pending.resolve = resolve })
        setOpenDialog(configured)
        log({ kind: 'dialogShown', spaceId, type: configured.type || 'alert' })
        await dialogState.pending.promise
        log({ kind: 'dialogReleased', spaceId })
      }
    }
    if (method === 'Page.getNavigationHistory') {
      const tab = tabNow(readState())
      return tab ? historyPayload(readState(), tab) : { currentIndex: 0, entries: [{ id: 1, url: 'about:blank', title: '' }] }
    }
    if (method === 'Page.navigateToHistoryEntry') {
      withState((state) => {
        const tab = tabNow(state)
        if (!tab) return
        const history = ensureHistory(tab)
        const index = Math.max(0, Math.min(history.length - 1, Number(params.entryId) - 1))
        tab.historyIndex = index
        tab.url = history[index]
        tab.title = `标题 ${tab.url}`
      })
      return {}
    }
    return {}
  }
  async function rawInfo() {
    const state = readState()
    if (state.hangInfoLabel === labelValue) return await new Promise(() => {})
    if (state.infoFailLabel === labelValue) throw new Error('fake info failed')
    if (state.infoDelayLabel === labelValue && Number(state.infoDelayMs) > 0) {
      const delay = Number(state.infoDelayMs)
      log({ kind: 'infoDelayStarted', spaceId, label: labelValue, delay })
      await sleep(delay)
    }
    const tabs = state.tabs?.[String(spaceId)] || []
    const tab = tabs.find((item) => item.label === labelValue) || {}
    const result = { url: tab.url || 'http://example.test/', title: tab.title || '示例页面', w: 800, h: 600, sx: 0, sy: 0 }
    const sharedDialog = state.openDialogs?.[`${spaceId}:${labelValue}`] || null
    // 实测：弹窗开着时，新进程（探测子进程）调 info 不返回；主进程接在弹窗之前时 info 直接带回 dialog。
    if (!dialogState.pending && sharedDialog) {
      const sharedKnown = Array.isArray(sharedDialog.knownPids) && sharedDialog.knownPids.includes(process.pid)
      if (!sharedKnown) return await new Promise(() => {})
      result.dialog = { url: 'http://127.0.0.1:18123/site/dialog', frameId: 'F', message: sharedDialog.message || '', type: sharedDialog.type || 'alert', hasBrowserHandler: true, defaultPrompt: sharedDialog.defaultPrompt || '' }
    }
    const openDialog = dialogState.pending || null
    if (openDialog) {
      result.dialog = { url: 'http://127.0.0.1:18123/site/dialog', frameId: 'F', message: openDialog.message || '', type: openDialog.type || 'alert', hasBrowserHandler: true, defaultPrompt: openDialog.defaultPrompt || '' }
    }
    if (Number(state.infoDelayOnceMs) > 0) {
      const delay = Number(state.infoDelayOnceMs)
      withState((s) => { s.infoDelayOnceMs = 0 })
      log({ kind: 'infoDelayStarted', spaceId, label: labelValue, delay })
      await sleep(delay)
    }
    return result
  }
  async function waitNavigationIfOtherProcess() {
    const entry = activeNavigation(spaceId, labelValue)
    if (entry && entry.pid !== process.pid) {
      await waitForForeignNavigation(spaceId, labelValue)
    }
  }
  async function rawGoto(url, options = {}) {
    const timeoutMs = Number(options.timeout) > 0 ? Number(options.timeout) : 0
    const deadline = timeoutMs ? Date.now() + timeoutMs : 0
    const stateNow = readState()
    const genericHang = stateNow.hangNavigationLabel === labelValue
    const kindAllowed = !Array.isArray(stateNow.hangNavigationKinds) || stateNow.hangNavigationKinds.includes('goto')
    const hangs = stateNow.hangGotoLabel === labelValue || (genericHang && kindAllowed)
    log({ kind: 'goto', spaceId, label: labelValue, url, options })
    beginNavigation(spaceId, labelValue, 'goto', url)
    try {
      if (hangs) {
        log({ kind: 'gotoHangStarted', spaceId, label: labelValue, url, navKind: 'goto' })
        while (!readState().gotoReleased && !readState().navigationReleased) {
          if (deadline && Date.now() >= deadline) throw new Error(fakeNavTimeout('goto', timeoutMs, url))
          await sleep(20)
        }
        if (readState().gotoReleaseFail) throw new Error('fake goto failed')
      }
      withState((state) => {
        const tab = (state.tabs?.[String(spaceId)] || []).find((item) => item.label === labelValue)
        if (tab) {
          const history = ensureHistory(tab)
          if (tab.url !== url) {
            tab.history = history.slice(0, tab.historyIndex + 1)
            tab.history.push(url)
            tab.historyIndex = tab.history.length - 1
          }
          tab.url = url
          tab.title = `标题 ${url}`
        }
      })
      return { ok: true }
    } finally {
      endNavigation(spaceId, labelValue)
    }
  }
  async function rawReload(options = {}) {
    const timeoutMs = Number(options.timeout) > 0 ? Number(options.timeout) : 0
    const deadline = timeoutMs ? Date.now() + timeoutMs : 0
    const stateNow = readState()
    const tab = tabNow(stateNow)
    const url = tab?.url || ''
    const genericHang = stateNow.hangNavigationLabel === labelValue
    const kindAllowed = !Array.isArray(stateNow.hangNavigationKinds) || stateNow.hangNavigationKinds.includes('reload')
    const hangs = stateNow.hangReloadLabel === labelValue || (genericHang && kindAllowed)
    log({ kind: 'reload', spaceId, label: labelValue, options })
    beginNavigation(spaceId, labelValue, 'reload', url)
    try {
      if (hangs) {
        log({ kind: 'gotoHangStarted', spaceId, label: labelValue, url, navKind: 'reload' })
        while (!readState().gotoReleased && !readState().navigationReleased) {
          if (deadline && Date.now() >= deadline) throw new Error(fakeNavTimeout('reload', timeoutMs, url))
          await sleep(20)
        }
        if (readState().gotoReleaseFail) throw new Error('fake reload failed')
      }
      return {}
    } finally {
      endNavigation(spaceId, labelValue)
    }
  }
  async function rawNavigateHistoryEntry(params) {
    const stateNow = readState()
    const tab = tabNow(stateNow)
    const url = tab ? (ensureHistory(tab)[Math.max(0, Number(params.entryId) - 1)] || '') : ''
    const genericHang = stateNow.hangNavigationLabel === labelValue
    const kindAllowed = !Array.isArray(stateNow.hangNavigationKinds) || stateNow.hangNavigationKinds.includes('history')
    const hangs = stateNow.hangHistoryNavigationLabel === labelValue || (genericHang && kindAllowed)
    beginNavigation(spaceId, labelValue, 'history', url)
    try {
      if (hangs) {
        log({ kind: 'gotoHangStarted', spaceId, label: labelValue, url, navKind: 'history' })
        while (!readState().gotoReleased && !readState().navigationReleased) await sleep(20)
        if (readState().gotoReleaseFail) throw new Error('fake history navigation failed')
      }
      withState((state) => {
        const current = tabNow(state)
        if (!current) return
        const history = ensureHistory(current)
        const index = Math.max(0, Math.min(history.length - 1, Number(params.entryId) - 1))
        current.historyIndex = index
        current.url = history[index]
        current.title = `标题 ${current.url}`
      })
      return {}
    } finally {
      endNavigation(spaceId, labelValue)
    }
  }
  // enableGap: { label, times, pid, forMs }：收到 Page.enable 的那一刻网页正好打不开；forMs 到了自己恢复，不写就一直打不开。
  async function openEnableGap() {
    const dialog = readState().enableDialog
    if (!isProbeProcess && dialog?.label === labelValue) { withState((state) => { delete state.enableDialog }); setOpenDialog(dialog) }
    const gap = readState().enableGap
    if (isProbeProcess || !gap || gap.label !== labelValue || !(gap.times > 0)) return
    withState((state) => {
      state.enableGap.times -= 1
      state.navigations = state.navigations || {}
      state.navigations[navKey(spaceId, labelValue)] = { pid: gap.pid, kind: 'goto', url: '', startedAt: Date.now(), until: gap.forMs ? Date.now() + gap.forMs : 0 }
    })
    log({ kind: 'enableGap', spaceId, label: labelValue })
  }
  const api = {
    label: labelValue,
    async cdp(method, params = {}, options = {}) {
      if (method === 'Page.navigateToHistoryEntry') {
        return await holdGate('all', async () => { await passPageGate(); return await rawNavigateHistoryEntry(params) })
      }
      if (method === 'Page.enable') {
        await openEnableGap()
        const entry = activeNavigation(spaceId, labelValue)
        if (entry && entry.pid !== process.pid) {
          // 实测：网页打不开时这条命令占住整个进程，到 timeout（不带时约 15 秒）报错并放开；命令本身没有撤回，网页恢复后才执行。
          const timeoutMs = Number(options.timeout) > 0 ? Number(options.timeout) : 15000
          return await holdGate('all', async () => {
            const late = waitForForeignNavigation(spaceId, labelValue).then(() => rawCdp(method, params))
            late.catch(() => {})
            let timer
            const timedOut = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`CDP request timed out: ${method}`)), timeoutMs) })
            try { return await Promise.race([late, timedOut]) } finally { clearTimeout(timer) }
          })
        }
      }
      await passGates(['all', 'page'])
      return await rawCdp(method, params)
    },
    async events() {
      await passHold('events', spaceId, labelValue)
      const out = []
      // closeDialogElsewhere: '标签名'：提示框在别处被点掉（助手的进程，或律师在 ego 窗口里点）。
      if (!isProbeProcess && readState().closeDialogElsewhere === labelValue) {
        withState((next) => { delete next.closeDialogElsewhere })
        dialogState.pending = null
        dialogState.emitted = false
        dialogState.closed = true
        clearOpenDialog()
        out.push({ method: 'Page.javascriptDialogClosed', params: { result: true } })
      }
      const state = readState()
      if (dialogState.pending && !dialogState.emitted) {
        const cfg = state.dialogs?.[String(spaceId)]
        const openDelay = Number(cfg?.delayOpenEventMs) || 0
        if (!openDelay || Date.now() - Number(dialogState.shownAt || 0) >= openDelay) {
          dialogState.emitted = true
          const dialog = dialogState.pending
          out.push({ method: 'Page.javascriptDialogOpening', params: { type: dialog.type || 'alert', message: dialog.message || '', defaultPrompt: dialog.defaultPrompt || '', url: 'http://example.test/' } })
        }
      }
      const page = state.tabs?.[String(spaceId)]?.find((tab) => tab.label === labelValue)
      if (!page || page.streaming === false) return out
      out.push({
        method: 'Page.screencastFrame',
        params: {
          data: Buffer.from(`frame-${spaceId}-${labelValue}`).toString('base64'),
          sessionId: 1,
          metadata: { deviceWidth: 800, deviceHeight: 600 },
        },
      })
      return out
    },
    async info() {
      await passGates(['all'])
      const entry = activeNavigation(spaceId, labelValue)
      if (entry && entry.pid !== process.pid) {
        return await holdGate('page', async () => {
          await waitNavigationIfOtherProcess()
          return await rawInfo()
        })
      }
      await passGates(['page'])
      return await rawInfo()
    },
    async goto(url, options = {}) {
      return await holdGate('all', async () => { await passPageGate(); return await rawGoto(url, options) })
    },
    async reload(options = {}) {
      return await holdGate('all', async () => { await passPageGate(); return await rawReload(options) })
    },
    async waitForLoadState(state, options = {}) {
      const stateNow = readState()
      if (stateNow.hangWaitLoadStateLabel === labelValue) await new Promise(() => {})
      if (stateNow.hangWaitLoadStateForMs && Number(stateNow.hangWaitLoadStateForMs) > 0) {
        const ms = Number(stateNow.hangWaitLoadStateForMs)
        withState((s) => { s.hangWaitLoadStateForMs = 0 })
        await sleep(ms)
      }
      return {}
    },
    async evaluate(expression) {
      await passGates(['all'])
      const entry = activeNavigation(spaceId, labelValue)
      if (entry && entry.pid !== process.pid) {
        return await holdGate('page', async () => {
          await waitNavigationIfOtherProcess()
          log({ kind: 'evaluate', spaceId, label: labelValue, expression })
          return 1
        })
      }
      await passGates(['page'])
      log({ kind: 'evaluate', spaceId, label: labelValue, expression })
      return 1
    },
    async acceptDialog(text) {
      log({ kind: 'acceptDialog', spaceId, label: labelValue, text })
      return await settle(true)
    },
    async dismissDialog() {
      log({ kind: 'dismissDialog', spaceId, label: labelValue })
      return await settle(false)
    },
    async close() {
      await passGates(['all', 'page'])
      if (readState().failCloseLabel === labelValue) {
        withState((state) => { state.failCloseLabel = '' })
        throw new Error('fake close failed')
      }
      log({ kind: 'closeTab', spaceId, label: labelValue })
      withState((state) => {
        state.tabs[String(spaceId)] = (state.tabs?.[String(spaceId)] || []).filter((tab) => tab.label !== labelValue)
      })
    },
    keyboard: {
      async press(key) {
        const entry = activeNavigation(spaceId, labelValue)
        if (entry && entry.pid !== process.pid) {
          return await holdGate('all', async () => { await waitForForeignNavigation(spaceId, labelValue); return {} })
        }
        await passGates(['all', 'page'])
        log({ kind: 'keyboard', spaceId, label: labelValue, action: 'press', key })
        return {}
      },
      async type(text) {
        const entry = activeNavigation(spaceId, labelValue)
        if (entry && entry.pid !== process.pid) {
          return await holdGate('all', async () => { await waitForForeignNavigation(spaceId, labelValue); return {} })
        }
        await passGates(['all', 'page'])
        return {}
      },
      async down() { return await api.keyboard.press('') },
      async up() { return {} },
      async insertText() {},
      async paste() {},
    },
  }
  return api
}

const tabsCalls = new Map()
function makeTask(spaceId) {
  const pages = new Map()
  const pageFor = (label) => {
    if (!pages.has(label)) pages.set(label, makePage(spaceId, label))
    return pages.get(label)
  }
  const api = {
    get spaceId() { return spaceId },
    async tabs() {
      await passGates(['all'])
      const state = readState()
      if (state.failTabs) throw new Error('fake tabs failure')
      // 指定某个空间的第几次 tabs() 失败（只数主工作进程），前后都正常。
      if (!isProbeProcess) {
        const nth = (tabsCalls.get(String(spaceId)) || 0) + 1
        tabsCalls.set(String(spaceId), nth)
        if (state.failTabsNth?.[String(spaceId)] === nth) {
          log({ kind: 'tabsFailedNth', spaceId, nth })
          throw new Error('fake tabs failure')
        }
      }
      return (state.tabs?.[String(spaceId)] || []).map((tab) => ({
        targetId: targetIdFor(spaceId, tab),
        label: tab.label,
        title: tab.title || '',
        url: tab.url || '',
        active: tab.active === true,
        openedBy: tab.openedBy || 'agent',
      }))
    },
    page(label) {
      return pageFor(label)
    },
    async newPage() {
      await passGates(['all'])
      const label = withState((state) => {
        const list = (state.tabs?.[String(spaceId)] || [])
        const nextNumber = list.reduce((max, tab) => {
          const match = /^p(\d+)$/.exec(tab.label)
          return match ? Math.max(max, Number(match[1])) : max
        }, 0) + 1
        const label = `p${nextNumber}`
        const tab = { targetId: `space-${spaceId}-tab-${label}`, label, title: '新标签页', url: 'about:blank', active: true, streaming: true, history: ['about:blank'], historyIndex: 0 }
        list.push(tab)
        state.tabs[String(spaceId)] = list
        return label
      })
      log({ kind: 'newPage', spaceId, label })
      return pageFor(label)
    },
    async handOff() {
      log({ kind: 'handOff', spaceId })
      withState((state) => {
        const space = findSpace(state, spaceId)
        if (space) space.ownership = 'agentDelegatedToUser'
      })
    },
    async finish(options) {
      log({ kind: 'finish', spaceId, options })
      withState((state) => {
        state.spaces = state.spaces.filter((space) => String(space.id) !== String(spaceId))
      })
    },
  }
  return api
}

globalThis.listTaskSpaces = async () => {
  log({ kind: 'list' })
  const failFile = listFailFileConst
  if (failFile && fs.existsSync(failFile)) {
    const mode = String(fs.readFileSync(failFile, 'utf8') || '').trim()
    if (mode === 'once') {
      try { fs.unlinkSync(failFile) } catch { /* ignore */ }
      throw new Error('ego lite is busy, try again')
    }
    const custom = listFailTextConst
    const error = new Error(custom || 'connect ECONNREFUSED 127.0.0.1:1234')
    if (!custom) error.code = 'ECONNREFUSED'
    throw error
  }
  const state = readState()
  return (state.spaces || []).map((space) => ({ ...space }))
}
globalThis.useTaskSpace = async (wanted) => {
  log({ kind: 'useTaskSpace', wanted })
  const state = readState()
  const space = findSpace(state, wanted)
  if (!space) throw new Error(`Task space "${wanted}" not found`)
  if (space.ownership !== 'agent') throw new Error(`Task space "${space.name}" is not under agent control (${space.ownership})`)
  withState((s) => { s.attachedPids = s.attachedPids || {}; const k = String(space.id); const list = Array.isArray(s.attachedPids[k]) ? s.attachedPids[k] : []; if (!list.includes(process.pid)) list.push(process.pid); s.attachedPids[k] = list })
  return makeTask(space.id)
}
globalThis.takeOverTaskSpace = async (wanted) => {
  log({ kind: 'takeOverTaskSpace', wanted })
  let sid = null
  withState((s) => {
    const space = findSpace(s, wanted)
    if (!space) throw new Error(`Task space "${wanted}" not found`)
    space.ownership = 'agent'
    s.attachedPids = s.attachedPids || {}
    const k = String(space.id)
    const list = Array.isArray(s.attachedPids[k]) ? s.attachedPids[k] : []
    if (!list.includes(process.pid)) list.push(process.pid)
    s.attachedPids[k] = list
    sid = space.id
  })
  return makeTask(sid)
}
globalThis.claimTaskSpace = async (wanted) => takeOverTaskSpace(wanted)

log({ kind: 'start', argv: argv.slice(0, codeIndex + 1) })

// 模拟真实 ego-browser：新的环境变量不传进脚本；内部状态路径只留给假 ego 自己和子进程。
if (spacesFile) process.env.FAKE_EGO_INTERNAL_SPACES = spacesFile
if (logFile) process.env.FAKE_EGO_INTERNAL_LOG = logFile
for (const key of Object.keys(process.env)) {
  if (key.startsWith('FAKE_EGO_') && !key.startsWith('FAKE_EGO_INTERNAL_')) delete process.env[key]
}
delete process.env.EGO_BROWSER_PATH
delete process.env.WORKBENCH_EGO_PANEL_DATA_DIR
if (code.includes('__DSH_EGO_NAV_FILE__')) {
  const launchState = readState()
  // 子进程迟迟不退：收到结束信号也不走，等父进程强制结束。
  if (launchState.navIgnoreTerm) process.on('SIGTERM', () => { log({ kind: 'navTermIgnored' }) })
  if (launchState.navSilentOnce) {
    withState((state) => { state.navSilentOnce = false })
    process.exit(0)
  }
  if (Number(launchState.navDelayOnceMs) > 0) {
    const delay = Number(launchState.navDelayOnceMs)
    withState((state) => { state.navDelayOnceMs = 0 })
    await sleep(delay)
  }
}
try {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
  await new AsyncFunction(code)()
} catch (error) {
  process.stderr.write(`fake ego: ${error?.stack || error}\n`)
  process.exit(1)
}

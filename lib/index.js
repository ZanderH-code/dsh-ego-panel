// ego 浏览器面板的宿主一侧：
// - 监听 tools/execute，认出 AI 用的浏览器空间（命令文本、引用的脚本、命令输出的最后一行）；
// - 每个空间起一个 ego-browser nodejs 工作进程，经回环 TCP 收画面和状态；
// - 经 /dsh-ego-panel/ 下的本机接口把画面和操作转给右侧栏。
// 插件自己不建空间、不建页面；开面板本身也不启动 ego（只有会话有对应空间时才接）。
import crypto from 'node:crypto'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  analyzeSpaceCommand,
  chooseSpace,
  classifyEgoOutput,
  directEgoBrowserToolUse,
  findSpaceList,
  toolOutputText,
} from './space.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BRIDGE_ENTRY = path.join(HERE, 'bridge.mjs')
const BRIDGE_URL = pathToFileURL(BRIDGE_ENTRY).href
export const ROUTE_BASE = '/dsh-ego-panel'
export const ROUTES = Object.freeze({
  events: `${ROUTE_BASE}/events`,
  action: `${ROUTE_BASE}/action`,
  toolUse: `${ROUTE_BASE}/tool-use`,
})
const PROTOCOL_VERSION = 1
const SHELL_TOOL_NAMES = new Set(['pwsh', 'powershell', 'bash', 'shell', 'sh', 'zsh', 'cmd', 'terminal_send'])
const UI_COMMANDS = new Set([
  'navigate', 'back', 'forward', 'select_tab', 'new_tab', 'close_tab',
  'accept_dialog', 'dismiss_dialog',
])

export const inject = ['webServer']

function resolveConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const integer = (value, fallback, min, max) => {
    const number = Number(value)
    if (!Number.isFinite(number)) return fallback
    return Math.max(min, Math.min(max, Math.round(number)))
  }
  return {
    frameQuality: integer(input.frameQuality, 92, 30, 95),
    frameMaxWidth: integer(input.frameMaxWidth, 3200, 320, 3840),
    frameMaxHeight: integer(input.frameMaxHeight, 2000, 240, 2160),
    frameIntervalMs: integer(input.frameIntervalMs, 90, 50, 1000),
    handOffTimeoutMs: integer(input.handOffTimeoutMs, 30000, 1, 120000),
    reclaimTimeoutMs: integer(input.reclaimTimeoutMs, 30000, 10, 120000),
    reclaimGraceMs: integer(input.reclaimGraceMs, 2000, 0, 60000),
  }
}

function dataDirectory() {
  if (process.env.WORKBENCH_EGO_PANEL_DATA_DIR) return process.env.WORKBENCH_EGO_PANEL_DATA_DIR
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'plugins-data', 'ego-panel')
}

function safeError(error) {
  if (error && typeof error === 'object') {
    return {
      name: error.name || 'Error',
      message: error.message || String(error),
      ...(error.code ? { code: error.code } : {}),
      ...(typeof error.kind === 'string' ? { kind: error.kind } : {}),
    }
  }
  return { name: 'Error', message: String(error) }
}

function sameOrigin(req) {
  const origin = req.headers.origin
  if (!origin) return true
  if (req.headers['sec-fetch-site'] === 'cross-site') return false
  try {
    const parsed = new URL(origin)
    const host = req.headers.host || ''
    if (parsed.host === host) return true
    if (parsed.protocol === 'dsh-app:' || parsed.protocol === 'app:') return true
    if (!host) return true
    const hostUrl = new URL(`http://${host}`)
    return (parsed.port === '' || parsed.port === hostUrl.port) && parsed.hostname === hostUrl.hostname
  } catch {
    return false
  }
}

function pathIsFile(file) {
  try { return fs.statSync(file).isFile() } catch { return false }
}

/** 按技能里的顺序找 ego-browser：环境变量覆盖、PATH、用户目录、Program Files。 */
export function findEgoCli() {
  const suffix = process.platform === 'win32' ? '.exe' : ''
  const name = `ego-browser${suffix}`
  if (process.env.EGO_BROWSER_PATH && pathIsFile(process.env.EGO_BROWSER_PATH)) return process.env.EGO_BROWSER_PATH
  const pathVar = process.env.PATH || process.env.Path || ''
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) continue
    const full = path.join(dir, name)
    if (pathIsFile(full)) return full
  }
  const candidates = [
    path.join(os.homedir(), '.local', 'share', 'ego', 'active_version_dir', name),
    process.platform === 'win32'
      ? 'C:\\Program Files\\Citro Labs\\ego lite\\Application\\Current\\ego-browser.exe'
      : undefined,
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (pathIsFile(candidate)) return candidate
  }
  return null
}

function missingEgoError() {
  const error = new Error('没有找到 ego lite 程序。')
  error.kind = 'missing'
  return error
}

function kindOf(error, stderr = '') {
  if (error && typeof error === 'object' && typeof error.kind === 'string') return error.kind
  const message = error && typeof error === 'object' ? error.message || '' : String(error || '')
  return classifyEgoOutput(message) || classifyEgoOutput(stderr) || 'other'
}

/** Profile 插件数据目录里的会话 → 空间对应；写坏或读不出当作没有。 */
export class SessionStore {
  constructor(logger) {
    this.logger = logger
    this.file = path.join(dataDirectory(), 'sessions.json')
    this.loaded = false
    this.sessions = new Map()
    this.parents = new Map()
  }

  ensureLoaded() {
    if (this.loaded) return
    this.loaded = true
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      const sessions = raw && typeof raw === 'object' && raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {}
      for (const [key, value] of Object.entries(sessions)) {
        const spaceName = typeof value?.spaceName === 'string' ? value.spaceName : null
        if (!key || !spaceName) continue
        const spaceId = value.spaceId ?? null
        this.sessions.set(key, { spaceName, spaceId })
      }
      const parents = raw && typeof raw === 'object' && raw.parents && typeof raw.parents === 'object' ? raw.parents : {}
      for (const [child, parent] of Object.entries(parents)) {
        if (typeof child === 'string' && child && typeof parent === 'string' && parent) this.parents.set(child, parent)
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.logger?.warn?.(`ego-panel: 读不出会话记录（${this.file}）：${error?.message || error}`)
      }
    }
  }

  persist() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      const sessions = {}
      for (const [key, value] of this.sessions) sessions[key] = { spaceName: value.spaceName, spaceId: value.spaceId ?? null }
      const parents = {}
      for (const [child, parent] of this.parents) parents[child] = parent
      const payload = { version: 1, updatedAt: new Date().toISOString(), sessions, parents }
      const temp = `${this.file}.${process.pid}.tmp`
      fs.writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      fs.renameSync(temp, this.file)
    } catch (error) {
      this.logger?.warn?.(`ego-panel: 会话记录写不进去（${this.file}）：${error?.message || error}`)
    }
  }

  noteParent(childId, parentId) {
    if (!childId || !parentId || childId === parentId) return
    this.ensureLoaded()
    if (this.parents.get(childId) === parentId) return
    this.parents.set(childId, parentId)
    this.persist()
  }

  /** 子会话记在父会话名下；顺着父链找到真正存空间的会话。 */
  keyFor(sessionId, parentHint = null) {
    this.ensureLoaded()
    if (!sessionId && !parentHint) return null
    if (sessionId && parentHint) {
      // 同一次调用里已知父会话，直接记下。
      if (this.parents.get(sessionId) !== parentHint) {
        this.parents.set(sessionId, parentHint)
        this.persist()
      }
    }
    let key = sessionId || parentHint
    const seen = new Set()
    while (key && !seen.has(key)) {
      seen.add(key)
      const parent = this.parents.get(key)
      if (!parent) break
      key = parent
    }
    return key || null
  }

  get(key) {
    this.ensureLoaded()
    return key ? this.sessions.get(key) ?? null : null
  }

  set(key, mapping) {
    this.ensureLoaded()
    if (!key) return
    if (!mapping) {
      if (!this.sessions.has(key)) return
      this.sessions.delete(key)
      this.persist()
      return
    }
    const previous = this.sessions.get(key)
    const next = { spaceName: mapping.spaceName, spaceId: mapping.spaceId ?? null }
    if (previous && previous.spaceName === next.spaceName && String(previous.spaceId ?? '') === String(next.spaceId ?? '')) return
    this.sessions.set(key, next)
    this.persist()
  }
}

export class EgoBridge {
  constructor(logger, config, mapping, hooks = {}) {
    this.logger = logger
    this.config = {
      ...config,
      spaceName: mapping.spaceName,
      spaceId: mapping.spaceId ?? null,
    }
    this.hooks = hooks
    this.server = null
    this.socket = null
    this.candidates = new Set()
    this.child = null
    this.buffer = ''
    this.phase = 'idle'
    this.error = null
    this.state = null
    this.latestFrame = null
    this.dialog = null
    this.subscribers = new Set()
    this.pending = new Map()
    this.nextRequestId = 1
    this.readyPromise = null
    this.resolveReady = null
    this.rejectReady = null
    this.helloSeen = false
    this.helloTimeout = null
    this.stderr = ''
    this.token = null
    this.disposed = false
    this.busyCount = 0
    this.pruneTimer = null
    this.reclaimGeneration = 0
    this.lastProgressAt = 0
    this.configFile = null
    this.configDir = null
    this.fatalError = null
  }

  cleanupConfigFile() {
    const file = this.configFile
    const dir = this.configDir
    this.configFile = null
    this.configDir = null
    if (file) { try { fs.unlinkSync(file) } catch { /* already gone */ } }
    if (dir) { try { fs.rmdirSync(dir) } catch { /* not empty or gone */ } }
  }

  snapshot() {
    return {
      phase: this.phase,
      error: this.error,
      state: this.state,
      frame: this.latestFrame ? { ...this.latestFrame } : null,
      dialog: this.dialog,
    }
  }

  writeFrame(sub, frame) {
    const line = `${JSON.stringify({ type: 'frame', viewId: frame.viewId ?? null, seq: frame.seq, data: frame.data, width: frame.width, height: frame.height, ts: frame.ts })}\n`
    sub.lastFrameSeq = frame.seq
    try {
      if (!sub.res.write(line)) sub.blocked = true
    } catch {
      this.subscribers.delete(sub)
    }
  }

  sendLatestFrame(sub) {
    if (sub.blocked || !this.latestFrame) return
    if (this.latestFrame.seq === sub.lastFrameSeq) return
    this.writeFrame(sub, this.latestFrame)
  }

  broadcast(event) {
    const line = `${JSON.stringify(event)}\n`
    for (const sub of [...this.subscribers]) {
      if (event.type === 'frame') {
        // 画面可以跳帧；背压解除后补最新一帧。
        if (sub.blocked) continue
        this.writeFrame(sub, event)
        continue
      }
      // 状态、弹窗、错误等不能因为背压丢掉；照写，由底层缓冲排队。
      try {
        if (!sub.res.write(line)) sub.blocked = true
      } catch {
        this.subscribers.delete(sub)
      }
    }
  }

  subscribe(res) {
    this.cancelReclaim()
    const sub = { res, blocked: false, lastFrameSeq: 0 }
    res.on('drain', () => {
      sub.blocked = false
      this.sendLatestFrame(sub)
    })
    this.subscribers.add(sub)
    if (this.phase === 'idle' || this.phase === 'error') {
      void this.start().catch(() => {})
    } else {
      try {
        const snapshot = this.snapshot()
        sub.lastFrameSeq = snapshot.frame?.seq ?? 0
        if (!res.write(`${JSON.stringify({ type: 'snapshot', ...snapshot })}\n`)) sub.blocked = true
      } catch { /* connection already went away */ }
    }
    return sub
  }

  removeSubscriber(sub, { end = true } = {}) {
    if (!this.subscribers.has(sub)) return
    this.subscribers.delete(sub)
    if (end) {
      try { sub.res.end() } catch { /* already closed */ }
    }
  }

  async start() {
    if (this.disposed) throw new Error('ego 浏览器工作进程已停用。')
    if (this.phase === 'live') return { spaceId: this.state?.spaceId, spaceName: this.state?.spaceName, selected: this.state?.selected }
    if (this.readyPromise && !['idle', 'error'].includes(this.phase)) return this.readyPromise
    this.clearHelloTimeout()
    this.phase = 'starting'
    this.error = null
    this.dialog = null
    this.latestFrame = null
    this.helloSeen = false
    this.buffer = ''
    this.stderr = ''
    this.fatalError = null
    this.broadcast({ type: 'status', phase: 'starting', error: null, state: this.state })
    this.readyPromise = new Promise((resolve, reject) => {
      this.resolveReady = resolve
      this.rejectReady = reject
    })
    this.readyPromise.catch(() => {})
    try {
      await this.startServerAndChild()
    } catch (error) {
      this.fail(error)
      throw error
    }
    const ready = this.readyPromise
    return ready
  }

  clearHelloTimeout() {
    if (!this.helloTimeout) return
    clearTimeout(this.helloTimeout)
    this.helloTimeout = null
  }

  async startServerAndChild() {
    if (this.disposed) throw new Error('ego 浏览器工作进程已停用。')
    const cli = findEgoCli()
    if (!cli) throw missingEgoError()
    await this.ensureServer()
    if (this.disposed) throw new Error('ego 浏览器工作进程已停用。')
    this.clearCandidates()
    this.cleanupConfigFile()
    const token = crypto.randomBytes(32).toString('hex')
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ego-'))
    const configFile = path.join(configDir, 'bridge.json')
    fs.writeFileSync(configFile, JSON.stringify({
      host: '127.0.0.1',
      port: this.server.address().port,
      token,
      cli,
    }), { encoding: 'utf8', mode: 0o600 })
    this.configDir = configDir
    this.configFile = configFile
    // 令牌不放命令行：-e 里只有临时配置文件路径，工作进程读完就删；这里在启动失败时也会删。
    const code = `globalThis.__DSH_EGO_BRIDGE_FILE__=${JSON.stringify(configFile)}; await import('${BRIDGE_URL}')`
    this.token = token
    let child
    try {
      child = spawn(cli, ['nodejs', '-e', code], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, EGO_BROWSER_PATH: cli },
      })
    } catch (error) {
      this.cleanupConfigFile()
      this.token = null
      throw error
    }
    this.child = child
    child.stdout?.on('data', () => {})
    child.stderr?.on('data', (chunk) => {
      if (this.child !== child) return
      this.stderr += String(chunk)
      const hint = classifyEgoOutput(this.stderr)
      if (hint && this.phase === 'starting') {
        const error = new Error(this.stderr.trim())
        error.kind = hint
        this.fail(error)
      }
    })
    child.on('error', (error) => {
      if (this.child !== child) return
      if (error && error.code === 'ENOENT') {
        const missing = missingEgoError()
        this.fail(missing)
        return
      }
      this.fail(new Error(`启动 ego 失败：${error?.message || error}`))
    })
    child.on('exit', (code, signal) => {
      this.handleChildExit(child, code, signal)
    })
    this.helloTimeout = setTimeout(() => {
      if (this.phase === 'starting' && !this.helloSeen) {
        const error = new Error('等待 ego 连接超时。')
        const kind = classifyEgoOutput(this.stderr)
        if (kind) error.kind = kind
        this.fail(error)
      }
    }, 30000)
    this.helloTimeout.unref?.()
  }

  ensureServer() {
    if (this.server) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this.onSocket(socket))
      server.on('error', (error) => {
        if (this.server === server) this.server = null
        reject(error)
      })
      server.listen(0, '127.0.0.1', () => {
        if (this.disposed) {
          try { server.close() } catch { /* ignore */ }
          reject(new Error('ego 浏览器工作进程已停用。'))
          return
        }
        this.server = server
        this.logger?.debug?.(`ego-panel bridge server on 127.0.0.1:${server.address().port}`)
        resolve()
      })
    })
  }

  retireChild(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const timer = setTimeout(() => { try { child.kill() } catch { /* already gone */ } }, 1000)
    child.once('exit', () => clearTimeout(timer))
  }

  handleChildExit(child, code, signal) {
    if (this.disposed) return
    if (this.child !== child) return
    this.child = null
    this.cleanupConfigFile()
    if (this.phase === 'live' || this.phase === 'starting') {
      const detail = this.stderr ? `\n${this.stderr}` : ''
      this.fail(this.disconnectError(`ego 工作进程已退出（${code ?? signal ?? '未知'}）。${detail}`))
    }
  }

  disconnectError(fallbackMessage) {
    const raw = this.fatalError?.message ? String(this.fatalError.message) : ''
    const error = new Error(raw || fallbackMessage)
    if (this.fatalError?.code) error.code = this.fatalError.code
    const kind = classifyEgoOutput(this.stderr || raw)
    if (kind) error.kind = kind
    return error
  }

  handleSocketClosed(socket) {
    const wasCurrent = this.socket === socket
    if (wasCurrent) this.socket = null
    if (!wasCurrent || this.disposed) return
    if (this.phase === 'live' || this.phase === 'starting') {
      this.fail(this.disconnectError('和 ego 的连接断开了。'))
    }
  }

  clearCandidates() {
    for (const candidate of [...this.candidates]) {
      candidate.rejected = true
      try { candidate.socket.destroy() } catch { /* ignore */ }
    }
    this.candidates.clear()
  }

  onSocket(socket) {
    if (this.disposed || !this.token) {
      try { socket.destroy() } catch { /* ignore */ }
      return
    }
    // 已经有一条认证过的连接时，新连接一律销毁。
    if (this.socket && !this.socket.destroyed) {
      try { socket.destroy() } catch { /* ignore */ }
      return
    }
    // 新连接先当候选：自带缓冲和解码器，不碰 this.socket；第一行必须是令牌正确的 hello。
    socket.setNoDelay(true)
    const candidate = { socket, rejected: false, authenticated: false }
    this.candidates.add(candidate)
    let buffer = ''
    const decoder = new StringDecoder('utf8')
    const rejectCandidate = () => {
      if (candidate.authenticated) return
      candidate.rejected = true
      this.candidates.delete(candidate)
      try { socket.destroy() } catch { /* ignore */ }
    }
    const handleLine = (line) => {
      // 认证后的每一行都先核对连接还是不是这条；被 fail/reconnect 换掉后剩下的行不再处理。
      if (candidate.authenticated && this.socket !== socket) {
        candidate.rejected = true
        return false
      }
      if (!line.trim()) return true
      let message
      try { message = JSON.parse(line) } catch { rejectCandidate(); return false }
      if (!candidate.authenticated) {
        if (!message || typeof message !== 'object' || message.type !== 'hello' || message.token !== this.token) {
          rejectCandidate()
          return false
        }
        if (this.disposed || (this.socket && !this.socket.destroyed && this.socket !== socket)) {
          rejectCandidate()
          return false
        }
        candidate.authenticated = true
        this.candidates.delete(candidate)
        this.socket = socket
        this.helloSeen = true
        this.clearHelloTimeout()
        this.clearCandidates()
        void this.initializeBridge()
        return true
      }
      this.onMessage(message)
      return true
    }
    socket.on('data', (chunk) => {
      if (candidate.rejected) return
      buffer += decoder.write(chunk)
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        if (!handleLine(line)) return
      }
    })
    socket.on('error', () => {
      if (!candidate.authenticated) rejectCandidate()
    })
    socket.on('close', () => {
      if (!candidate.authenticated) {
        candidate.rejected = true
        this.candidates.delete(candidate)
        return
      }
      this.handleSocketClosed(socket)
    })
  }

  onMessage(message) {
    if (!message || typeof message !== 'object') return
    switch (message.type) {
      case 'hello': {
        // 认证在候选连接的第一行完成；这里忽略重复 hello。
        break
      }
      case 'state': {
        if (this.phase === 'starting') {
          this.phase = 'live'
          this.error = null
          const resolve = this.resolveReady
          this.resolveReady = null
          this.rejectReady = null
          this.readyPromise = null
          this.publishState(message.state)
          this.broadcast({ type: 'status', phase: 'live', error: null, state: this.state })
          resolve?.({ spaceId: message.state?.spaceId, spaceName: message.state?.spaceName, selected: message.state?.selected })
          break
        }
        this.publishState(message.state)
        break
      }
      case 'frame': {
        if (this.state?.notice) break
        this.latestFrame = { viewId: message.viewId ?? null, seq: message.seq, data: message.data, width: message.width, height: message.height, ts: message.ts }
        this.broadcast({ type: 'frame', viewId: message.viewId ?? null, seq: message.seq, data: message.data, width: message.width, height: message.height, ts: message.ts })
        break
      }
      case 'dialog': {
        this.dialog = message.dialog || null
        this.broadcast({ type: 'dialog', viewId: message.viewId ?? null, dialog: this.dialog })
        break
      }
      case 'progress': {
        const pending = this.pending.get(message.id)
        const now = Date.now()
        if (pending) pending.lastProgressAt = now
        this.lastProgressAt = now
        break
      }
      case 'response': {
        const pending = this.pending.get(message.id)
        if (!pending) break
        this.pending.delete(message.id)
        if (pending.timer) clearTimeout(pending.timer)
        if (message.ok) pending.resolve(message.value)
        else {
          const error = new Error(message.error?.message || 'ego 没有完成这次操作。')
          if (message.error?.code) error.code = message.error.code
          if (typeof message.error?.reason === 'string') error.reason = message.error.reason
          error.delivered = typeof message.error?.delivered === 'boolean' ? message.error.delivered : pending.delivered === true
          pending.reject(error)
        }
        break
      }
      case 'fatal': {
        this.fatalError = {
          name: 'Error',
          message: String(message.error?.message || '和 ego 的连接断开了。'),
          code: message.error?.code || '',
        }
        break
      }
      case 'log': {
        if (message.level === 'error') this.logger?.warn?.(`ego-panel bridge: ${message.message}`)
        else this.logger?.debug?.(`ego-panel bridge: ${message.message}`)
        break
      }
      case 'pong': break
      default: break
    }
  }

  async initializeBridge() {
    const id = this.nextRequestId++
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('ego 在 45 秒内没有完成启动。'))
      }, 45000)
      timer.unref?.()
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value) },
        reject: (error) => { clearTimeout(timer); reject(error) },
        timer,
      })
    })
    this.send({
      type: 'init',
      id,
      config: {
        spaceName: this.config.spaceName,
        spaceId: this.config.spaceId,
        busy: this.busyCount > 0,
        frameQuality: this.config.frameQuality,
        frameMaxWidth: this.config.frameMaxWidth,
        frameMaxHeight: this.config.frameMaxHeight,
        frameIntervalMs: this.config.frameIntervalMs,
      },
    })
    try {
      await ready
    } catch (error) {
      this.fail(error)
    }
  }

  publishState(state) {
    if (state?.notice) {
      this.latestFrame = null
      this.dialog = null
    } else if (this.latestFrame && this.latestFrame.viewId !== state?.viewId) {
      this.latestFrame = null
    }
    this.state = state
    this.broadcast({ type: 'state', state })
    try { this.hooks.onState?.(state) } catch { /* best effort */ }
  }

  send(message) {
    if (!this.socket || this.socket.destroyed || !this.socket.writable) return false
    try {
      // socket.write 返回 false 只表示发送缓冲满了，数据已经排队会照常送到；只要调用没抛错就算已送出。
      this.socket.write(`${JSON.stringify(message)}\n`)
      return true
    } catch {
      return false
    }
  }

  /** 通知工作进程 AI 命令是否在运行（运行期间不切到「网页已交给您」）。 */
  setBusy(busy) {
    if (busy) this.busyCount += 1
    else this.busyCount = Math.max(0, this.busyCount - 1)
    if (this.phase === 'live' || this.phase === 'starting') {
      this.send({ type: 'busy', busy: this.busyCount > 0 })
    }
  }

  timeoutFailure(timeoutMs) {
    const error = new Error(`ego 在 ${Math.round(timeoutMs / 1000)} 秒内没有回应。`)
    error.delivered = false
    error.code = 'timeout'
    return error
  }

  async waitReady(deadline, timeoutMs) {
    if (this.disposed) throw new Error('ego 浏览器工作进程已停用。')
    if (this.phase === 'live') return
    let waiting
    if (this.phase === 'idle' || this.phase === 'error') waiting = this.start()
    else if (this.phase === 'starting' && this.readyPromise) waiting = this.readyPromise
    else waiting = this.start()
    if (!deadline) { await waiting; return }
    const left = deadline - Date.now()
    if (left <= 0) throw this.timeoutFailure(timeoutMs)
    let timer = null
    try {
      await Promise.race([
        waiting,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(this.timeoutFailure(timeoutMs)), left)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async request(action, args = {}, timeoutMs = 60000, onSend = null) {
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : 0
    if (this.phase !== 'live') {
      try {
        await this.waitReady(deadline, timeoutMs)
      } catch (error) {
        if (error?.code === 'timeout') throw error
        const failure = new Error(error?.message || this.error?.message || '还没有连上 ego。')
        failure.delivered = false
        if (error?.code) failure.code = error.code
        if (error?.kind) failure.kind = error.kind
        throw failure
      }
    }
    if (this.phase !== 'live') {
      const error = new Error(this.error?.message || '还没有连上 ego。')
      error.delivered = false
      throw error
    }
    const id = this.nextRequestId++
    try { onSend?.(action) } catch { /* progress signal only */ }
    return await new Promise((resolve, reject) => {
      const entry = { resolve, reject, timer: null, delivered: false, action, lastProgressAt: Date.now() }
      const remaining = deadline ? deadline - Date.now() : 0
      if (deadline && remaining <= 0) {
        const error = this.timeoutFailure(timeoutMs)
        reject(error)
        return
      }
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id)
          // 所有带时限的命令超时后都发取消，工作进程检查后不再执行排队中的命令。
          this.send({ type: 'cancel', id })
          const error = this.timeoutFailure(timeoutMs)
          error.delivered = entry.delivered
          reject(error)
        }, deadline ? remaining : timeoutMs)
        entry.timer.unref?.()
      }
      this.pending.set(id, entry)
      this.lastProgressAt = Date.now()
      if (!this.send({ type: 'command', id, action, args })) {
        if (entry.timer) clearTimeout(entry.timer)
        this.pending.delete(id)
        const error = new Error('和 ego 的连接暂时不能发送。')
        error.delivered = false
        reject(error)
        return
      }
      entry.delivered = true
    })
  }

  hasPendingInput() {
    for (const entry of this.pending.values()) {
      if (entry.action === 'input_batch') return true
    }
    return false
  }

  cancelReclaim() {
    this.reclaimGeneration += 1
    if (this.pruneTimer) {
      clearTimeout(this.pruneTimer)
      this.pruneTimer = null
    }
  }

  beginReclaim(onDone) {
    if (this.disposed) return
    this.cancelReclaim()
    const generation = this.reclaimGeneration
    const limit = this.config.reclaimTimeoutMs || 30000
    this.lastProgressAt = Date.now()
    const step = async () => {
      if (this.disposed || generation !== this.reclaimGeneration) return
      if (this.subscribers.size > 0) return
      if (this.phase === 'live' && this.hasPendingInput() && Date.now() - this.lastProgressAt < limit) {
        this.pruneTimer = setTimeout(() => { this.pruneTimer = null; void step() }, 25)
        this.pruneTimer.unref?.()
        return
      }
      if (this.phase === 'live') {
        try { await this.request('release_all', {}, Math.min(limit, 1000)) } catch { /* timeout or disconnected */ }
      }
      if (this.disposed || generation !== this.reclaimGeneration || this.subscribers.size > 0) return
      onDone?.()
    }
    const grace = Number.isFinite(Number(this.config.reclaimGraceMs))
      ? Math.max(0, Math.min(60000, Number(this.config.reclaimGraceMs)))
      : 2000
    this.pruneTimer = setTimeout(() => { this.pruneTimer = null; void step() }, grace)
    this.pruneTimer.unref?.()
  }

  settleWaits(error) {
    this.clearHelloTimeout()
    this.clearCandidates()
    const message = error?.message || '和 ego 的连接断开了。'
    for (const [, pending] of this.pending) {
      if (pending.timer) clearTimeout(pending.timer)
      const failure = new Error(message)
      failure.delivered = pending.delivered === true
      if (error?.code) failure.code = error.code
      if (error?.kind) failure.kind = error.kind
      pending.reject(failure)
    }
    this.pending.clear()
    const reject = this.rejectReady
    this.resolveReady = null
    this.rejectReady = null
    this.readyPromise = null
    if (reject) {
      const failure = new Error(message)
      if (error?.code) failure.code = error.code
      if (error?.kind) failure.kind = error.kind
      reject(failure)
    }
  }

  fail(error) {
    const info = safeError(error)
    info.kind = kindOf(error, this.stderr)
    this.token = null
    this.cleanupConfigFile()
    this.phase = 'error'
    this.error = info
    this.dialog = null
    this.latestFrame = null
    this.state = null
    const socket = this.socket
    this.socket = null
    const child = this.child
    this.child = null
    this.settleWaits(Object.assign(new Error(info.message), { kind: info.kind }))
    this.broadcast({ type: 'status', phase: 'error', error: info, state: null })
    if (socket) { try { socket.destroy() } catch { /* ignore */ } }
    if (child) { try { child.kill() } catch { /* ignore */ } }
    this.logger?.warn?.(`ego-panel: ${info.message}`)
  }

  async reconnect() {
    if (this.disposed) throw new Error('ego 浏览器工作进程已停用。')
    this.token = null
    this.cleanupConfigFile()
    this.cancelReclaim()
    const socket = this.socket
    this.socket = null
    const child = this.child
    this.child = null
    this.settleWaits(new Error('正在重新连接 ego。'))
    this.phase = 'idle'
    this.helloSeen = false
    this.error = null
    this.dialog = null
    this.latestFrame = null
    this.state = null
    this.stderr = ''
    this.fatalError = null
    if (socket) { try { socket.destroy() } catch { /* ignore */ } }
    // 旧工作进程断开连接后最多等 1 秒自己退出（它会先松开按键），新工作进程不等它。
    this.retireChild(child)
    await this.start()
  }

  async dispose() {
    if (this.disposed) return
    this.disposed = true
    this.cancelReclaim()
    this.token = null
    this.cleanupConfigFile()
    this.settleWaits(new Error('ego 浏览器工作进程已停用。'))
    for (const sub of [...this.subscribers]) {
      try { sub.res.end() } catch { /* ignore */ }
    }
    this.subscribers.clear()
    const socket = this.socket
    this.socket = null
    const child = this.child
    this.child = null
    if (socket) { try { socket.destroy() } catch { /* ignore */ } }
    if (child) {
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise((resolve) => {
          let done = false
          const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve() }
          child.once('exit', finish)
          const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } finish() }, 1000)
        })
      }
    }
    if (this.server) {
      const server = this.server
      this.server = null
      try { server.closeAllConnections?.() } catch { /* ignore */ }
      await new Promise((resolve) => server.close(() => resolve()))
    }
  }
}

class BridgeManager {
  constructor(logger, config, store, hooks = {}) {
    this.logger = logger
    this.config = config
    this.store = store
    this.hooks = hooks
    this.bridges = new Map()
    this.takenOver = new Set()
  }

  bridgeFor(mapping) {
    const name = mapping.spaceName
    let bridge = this.bridges.get(name)
    if (!bridge || bridge.disposed) {
      bridge = new EgoBridge(this.logger, this.config, mapping, {
        onState: (state) => {
          if (state?.notice) this.takenOver.delete(name)
          this.hooks.onBridgeState?.(bridge, state)
        },
      })
      this.bridges.set(name, bridge)
    } else if (mapping.spaceId !== undefined && bridge.config.spaceId === null) {
      bridge.config.spaceId = mapping.spaceId ?? null
    }
    return bridge
  }

  peek(name) {
    return this.bridges.get(name) || null
  }


  async dispose() {
    for (const bridge of this.bridges.values()) {
      if (bridge.pruneTimer) clearTimeout(bridge.pruneTimer)
    }
    const all = [...this.bridges.values()]
    this.bridges.clear()
    await Promise.allSettled(all.map((bridge) => bridge.dispose()))
  }
}

// ---------- 宿主插件 ----------

function workingDirectoryFor(ctx, exec) {
  try {
    const service = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : null
    const dir = service?.get?.(exec?.agent?.session)
    if (typeof dir === 'string' && dir) return dir
  } catch { /* optional service */ }
  const headerCwd = exec?.agent?.session?.header?.cwd
  if (typeof headerCwd === 'string' && headerCwd) return headerCwd
  return process.cwd()
}

function readSessionId(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function queryOf(req) {
  try { return new URL(req.url || '/', 'http://127.0.0.1').searchParams } catch { return new URLSearchParams() }
}

const PARENT_ORIGINS = new Set(['subagent', 'side', 'rewind'])
function parentOf(exec) {
  const header = exec?.agent?.session?.header
  // 普通分支（包括仍带 parentSession 的旧分支）不是子会话，不能和原对话共用面板。
  if (!PARENT_ORIGINS.has(header?.origin)) return null
  return readSessionId(header?.parentSession)
}

export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const logger = typeof ctx.logger === 'function' ? ctx.logger('ego-panel') : (ctx.logger || console)
  const store = new SessionStore(logger)
  const manager = new BridgeManager(logger, config, store, {
    onBridgeState: (_bridge, state) => {
      if (state?.notice) broadcastSpaceNote(state)
    },
  })
  const streams = new Set()
  const usageStreams = new Set()
  const usedSessions = new Set()
  const sessionErrors = new Map()
  const activities = new Map()
  const usedToolSessions = new Map()
  let nextActivityId = 1

  function writeLine(res, payload) {
    try { return res.write(`${JSON.stringify(payload)}\n`) } catch { return false }
  }

  function streamsFor(key) {
    return [...streams].filter((stream) => stream.key === key)
  }

  function broadcastToKey(key, payload) {
    if (!key) return
    for (const stream of streamsFor(key)) writeLine(stream.res, payload)
  }

  function broadcastSpaceNote(state) {
    // 空间关闭/交给用户时把宿主记着的接回状态也清掉。
    if (state?.spaceName) manager.takenOver.delete(state.spaceName)
  }

  function currentActivity(key) {
    const map = activities.get(key)
    if (!map || map.size === 0) return null
    const list = [...map.values()]
    const latest = list[list.length - 1]
    return { ...latest }
  }

  function beginActivity(key, action) {
    if (!key) return null
    const id = nextActivityId++
    const map = activities.get(key) || new Map()
    const entry = { id, action: String(action || ''), at: Date.now(), busy: true }
    map.set(id, entry)
    activities.set(key, map)
    broadcastToKey(key, { type: 'activity', activity: currentActivity(key) })
    return id
  }

  function endActivity(key, id) {
    if (!key || id === null) return
    const map = activities.get(key)
    if (map) {
      map.delete(id)
      if (map.size === 0) activities.delete(key)
    }
    broadcastToKey(key, { type: 'activity', activity: currentActivity(key) })
  }

  function combinedError(key) {
    const own = sessionErrors.get(key) || null
    if (own) return own
    const mapping = store.get(key)
    const bridge = mapping ? manager.peek(mapping.spaceName) : null
    return bridge?.error || null
  }

  function setSessionError(key, error) {
    if (!key) return
    if (error) {
      const info = safeError(error)
      if (!info.kind) info.kind = classifyEgoOutput(info.message) || 'other'
      sessionErrors.set(key, info)
      broadcastToKey(key, { type: 'error', error: info })
    } else {
      if (!sessionErrors.has(key)) return
      sessionErrors.delete(key)
      broadcastToKey(key, { type: 'error', error: combinedError(key) })
    }
  }

  function sessionError(key) {
    return sessionErrors.get(key) || null
  }

  function buildSessionSnapshot(stream) {
    const key = stream.key
    const mapping = store.get(key)
    const bridge = stream.bridge
    const error = sessionError(key) || bridge?.error || null
    return {
      type: 'session',
      used: usedSessions.has(key) || Boolean(mapping),
      mapped: Boolean(mapping),
      error,
      activity: currentActivity(key),
      phase: bridge?.phase || 'idle',
      state: bridge?.state || null,
      frame: bridge?.latestFrame || null,
      dialog: bridge?.dialog || null,
    }
  }

  function notifySession(stream) {
    writeLine(stream.res, buildSessionSnapshot(stream))
  }

  function bindStream(stream) {
    const mapping = store.get(stream.key)
    if (!mapping) {
      stream.bridge = null
      stream.sub = null
      notifySession(stream)
      return
    }
    const bridge = manager.bridgeFor(mapping)
    stream.bridge = bridge
    notifySession(stream)
    stream.sub = bridge.subscribe(stream.res)
  }

  function unbindStream(stream) {
    if (!stream.bridge || !stream.sub) {
      stream.sub = null
      stream.bridge = null
      return
    }
    const bridge = stream.bridge
    bridge.removeSubscriber(stream.sub, { end: false })
    stream.sub = null
    if (bridge.subscribers.size === 0) schedulePrune(bridge)
  }

  function schedulePrune(bridge) {
    if (bridge.disposed) return
    // 最后一个订阅者离开：先等在途输入结束，再松开按键，再停工作进程；连续没有进展才按配置时限放弃。
    bridge.beginReclaim(() => {
      for (const [name, candidate] of manager.bridges) {
        if (candidate === bridge) manager.bridges.delete(name)
      }
      void bridge.dispose()
    })
  }

  function reconcileKey(key) {
    if (!key) return
    for (const stream of streamsFor(key)) {
      unbindStream(stream)
      bindStream(stream)
    }
  }

  function announceToolUse(info) {
    const sessionId = readSessionId(info?.sessionId)
    if (!sessionId) return
    const parentSessionId = readSessionId(info?.parentSessionId)
    const event = {
      type: 'tool-use',
      sessionId,
      parentSessionId,
      action: typeof info?.action === 'string' ? info.action : '',
      at: Date.now(),
    }
    usedToolSessions.set(sessionId, event)
    for (const watcher of [...usageStreams]) {
      try {
        if (!watcher.res.write(`${JSON.stringify(event)}\n`)) watcher.blocked = true
      } catch {
        usageStreams.delete(watcher)
      }
    }
  }

  function setMapping(key, mapping) {
    const previous = store.get(key)
    store.set(key, mapping)
    if (!previous || previous.spaceName !== mapping.spaceName) reconcileKey(key)
  }

  function afterToolResult(key, result, analysis = null) {
    if (!key) return
    const text = toolOutputText(result)
    const hint = classifyEgoOutput(text)
    if (hint) {
      setSessionError(key, hint === 'onboarding'
        ? { kind: 'onboarding', message: 'ego 还没完成首次设置' }
        : { kind: 'admin', message: '请关闭本程序后正常双击打开，不要用管理员身份运行' })
    }
    const spaces = findSpaceList(text)
    if (!spaces) return
    const current = store.get(key)
    const certainName = analysis && analysis.names.length === 1 && !analysis.uncertain ? analysis.names[0] : null
    const chosen = chooseSpace(spaces, current ? { id: current.spaceId ?? null, name: current.spaceName } : null, { names: certainName ? [certainName] : [] })
    if (!chosen) return
    const previousName = current?.spaceName ?? null
    setMapping(key, { spaceName: chosen.name, spaceId: chosen.id ?? null })
    if (!hint) setSessionError(key, null)
    if (previousName !== chosen.name) {
      const old = manager.bridges.get(previousName)
      if (old && old.subscribers.size === 0) schedulePrune(old)
    }
  }

  const eventsHandler = (req, res) => {
    if (req.method !== 'GET') {
      res.writeHead(405, { allow: 'GET' })
      res.end()
      return
    }
    res.writeHead(200, {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-cache, no-store, no-transform',
      'x-accel-buffering': 'no',
      connection: 'keep-alive',
    })
    const sessionId = readSessionId(queryOf(req).get('session'))
    const key = store.keyFor(sessionId)
    const stream = { res, sessionId, key, bridge: null, sub: null }
    streams.add(stream)
    bindStream(stream)
    const heartbeat = setInterval(() => {
      try { writeLine(res, { type: 'ping', t: Date.now() }) } catch { /* ignore */ }
    }, 15000)
    heartbeat.unref?.()
    const cleanup = () => {
      clearInterval(heartbeat)
      if (!streams.has(stream)) return
      streams.delete(stream)
      unbindStream(stream)
    }
    req.on('close', cleanup)
    res.on('close', cleanup)
    res.on('error', cleanup)
  }

  const toolUseHandler = (req, res) => {
    if (req.method !== 'GET') {
      res.writeHead(405, { allow: 'GET' })
      res.end()
      return
    }
    res.writeHead(200, {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-cache, no-store, no-transform',
      'x-accel-buffering': 'no',
      connection: 'keep-alive',
    })
    const watcher = { res, blocked: false }
    usageStreams.add(watcher)
    res.on('drain', () => { watcher.blocked = false })
    writeLine(res, { type: 'usage', uses: [...usedToolSessions.values()] })
    const heartbeat = setInterval(() => {
      try { if (!watcher.blocked) writeLine(res, { type: 'ping', t: Date.now() }) } catch { /* ignore */ }
    }, 20000)
    heartbeat.unref?.()
    const cleanup = () => {
      clearInterval(heartbeat)
      usageStreams.delete(watcher)
    }
    req.on('close', cleanup)
    res.on('close', cleanup)
    res.on('error', cleanup)
  }

  const actionHandler = (req, res) => {
    const writeJson = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(payload))
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' })
      res.end()
      return
    }
    if (!sameOrigin(req)) {
      writeJson(403, { ok: false, error: 'Untrusted origin.' })
      return
    }
    const chunks = []
    req.on('data', (chunk) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))) })
    req.on('end', () => {
      void (async () => {
        let payload = {}
        try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { /* handled below */ }
        if (!payload || typeof payload !== 'object') payload = {}
        const sessionId = readSessionId(payload.sessionId)
        const key = store.keyFor(sessionId)
        const mapping = store.get(key)
        const bridge = mapping ? manager.bridgeFor(mapping) : null
        try {
          if (payload.action === 'reconnect') {
            setSessionError(key, null)
            if (!mapping) {
              if (!findEgoCli()) {
                const error = missingEgoError()
                setSessionError(key, error)
              }
              writeJson(200, { ok: true })
              return
            }
            try {
              await bridge.reconnect()
            } catch {
              // 失败原因已经由工作进程的状态事件送出（没装、没引导、管理员等）。
            }
            writeJson(200, { ok: true })
            return
          }
          if (payload.action === 'release_all') {
            if (bridge && !bridge.disposed && bridge.phase === 'live') {
              try { await bridge.request('release_all', {}, 30000) } catch { /* panel is leaving */ }
            }
            writeJson(200, { ok: true })
            return
          }
          if (!bridge && payload.action !== 'input') {
            writeJson(400, { ok: false, error: '当前会话还没有对应的浏览器网页。' })
            return
          }
          if (payload.action === 'take_over') {
            const value = await bridge.request('take_over', {}, 60000)
            if (mapping) manager.takenOver.add(mapping.spaceName)
            writeJson(200, { ok: true, result: value })
            return
          }
          if (payload.action === 'reload') {
            const value = await bridge.request('reload', {}, 60000)
            writeJson(200, { ok: true, result: value })
            return
          }
          if (payload.action === 'command') {
            const command = typeof payload.command === 'string' ? payload.command : ''
            if (!UI_COMMANDS.has(command)) {
              writeJson(400, { ok: false, error: '不支持这个页面操作。' })
              return
            }
            const args = payload.args && typeof payload.args === 'object' && !Array.isArray(payload.args) ? payload.args : {}
            const timeout = ['navigate', 'back', 'forward', 'new_tab', 'close_tab'].includes(command) ? 60000 : 30000
            const value = await bridge.request(command, args, timeout)
            writeJson(200, { ok: true, result: value })
            return
          }
          if (payload.action === 'input') {
            const viewId = typeof payload.viewId === 'string' ? payload.viewId : ''
            if (!viewId || !Array.isArray(payload.events) || payload.events.length === 0) {
              writeJson(200, { ok: false, incomplete: true })
              return
            }
            // 不加条数、字数或时间上限：正常连着时照单全收，按批次 viewId 交给当前工作进程判断。
            if (!bridge || bridge.disposed || bridge.phase !== 'live') {
              writeJson(200, { ok: false, incomplete: true })
              return
            }
            try {
              await bridge.request('input_batch', { viewId, events: payload.events }, 0)
              writeJson(200, { ok: true })
            } catch {
              writeJson(200, { ok: false, incomplete: true })
            }
            return
          }
          writeJson(400, { ok: false, error: '不支持这个操作。' })
        } catch (error) {
          writeJson(500, {
            ok: false,
            error: safeError(error).message,
            ...(error?.code ? { code: error.code } : {}),
            ...(error?.delivered !== undefined ? { delivered: error.delivered } : {}),
          })
        }
      })()
    })
  }

  const routes = [
    { path: ROUTES.events, handler: eventsHandler },
    { path: ROUTES.action, handler: actionHandler },
    { path: ROUTES.toolUse, handler: toolUseHandler },
  ]

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      const disposers = routes.map((route) => ctx.webServer.register({
        kind: 'exact',
        path: route.path,
        handler: route.handler,
      }))
      return () => {
        for (const dispose of disposers) {
          try { dispose?.() } catch { /* ignore */ }
        }
      }
    }, 'ego-panel: HTTP routes')
  } else {
    for (const route of routes) ctx.webServer.register({ kind: 'exact', path: route.path, handler: route.handler })
  }

  // 监听工具执行：命令前认出空间、记活动、需要时交还；命令后读输出纠正空间并认错误提示。
  if (typeof ctx.on === 'function') {
    const off = ctx.on('tools/execute', async (exec, next) => {
      let key = null
      let activityId = null
      let spaceName = null
      let bridge = null
      let busyStarted = false
      let action = null
      let analysis = null
      const sessionId = readSessionId(exec?.agent?.id)
      const parentSessionId = parentOf(exec)
      try {
        action = directEgoBrowserToolUse(exec)
        if (action && sessionId) {
          key = store.keyFor(sessionId, parentSessionId)
          if (key) usedSessions.add(key)
          try { analysis = analyzeSpaceCommand(exec, { cwd: workingDirectoryFor(ctx, exec) }) } catch { analysis = null }
          const detected = analysis && analysis.names.length === 1 && !analysis.uncertain ? analysis.names[0] : null
          const previous = key ? store.get(key) : null
          if (key && detected) {
            setMapping(key, { spaceName: detected, spaceId: previous?.spaceName === detected ? previous.spaceId ?? null : null })
          }
          try { announceToolUse({ sessionId, parentSessionId, action }) } catch { /* best effort */ }
          if (key) {
            // 新一次运行先清掉上一轮的提示，下面的输出再决定要不要重新报。
            if (sessionError(key)?.kind !== 'missing') setSessionError(key, null)
            if (!findEgoCli()) {
              setSessionError(key, missingEgoError())
            }
            activityId = beginActivity(key, action)
            const mapping = store.get(key)
            if (mapping) {
              spaceName = mapping.spaceName
              bridge = manager.bridgeFor(mapping)
              bridge.setBusy(true)
              busyStarted = true
              // 交还规则按更正27第8条：完全认不出、含认不出的变量、或认出的名字里有当前空间都交还；明确全是别的空间才不交还。
              const recognizedNames = analysis?.names || []
              const handOffAllowed = recognizedNames.length === 0 || analysis?.dynamic === true || recognizedNames.includes(spaceName)
              if (manager.takenOver.has(spaceName) && handOffAllowed) {
                try {
                  await bridge.request('hand_off', {}, config.handOffTimeoutMs)
                  manager.takenOver.delete(spaceName)
                } catch (error) {
                  logger.warn?.(`ego-panel: 交还网页失败：${safeError(error).message}`)
                }
              }
            }
          }
        }
      } catch (error) {
        logger.debug?.(`ego-panel: 命令前处理失败：${safeError(error).message}`)
      }

      let result
      let failed = null
      try {
        result = await next()
      } catch (error) {
        failed = error
      }
      try {
        if (busyStarted && bridge) bridge.setBusy(false)
        if (activityId !== null) endActivity(key, activityId)
        if (!failed && key) {
          afterToolResult(key, result, analysis)
          const mapping = store.get(key)
          const targetBridge = mapping ? manager.peek(mapping.spaceName) : null
          const missingNowInstalled = targetBridge?.error?.kind === 'missing' && Boolean(findEgoCli())
          if (targetBridge && targetBridge.phase === 'error'
            && (targetBridge.error?.kind !== 'missing' || missingNowInstalled)
            && targetBridge.subscribers.size > 0) {
            // AI 命令刚跑过，ego 可能已经恢复；面板开着才重连一次，失败就显示新错误。
            void targetBridge.reconnect().catch((error) => {
              logger.debug?.(`ego-panel: 自动重新连接失败：${safeError(error).message}`)
            })
          }
        }
      } catch (error) {
        logger.debug?.(`ego-panel: 命令后处理失败：${safeError(error).message}`)
      }
      if (failed) throw failed
      return result
    })
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const stream of [...streams]) {
        unbindStream(stream)
        try { stream.res.end() } catch { /* ignore */ }
      }
      streams.clear()
      for (const watcher of [...usageStreams]) {
        try { watcher.res.end() } catch { /* ignore */ }
      }
      usageStreams.clear()
      usedToolSessions.clear()
      for (const bridge of manager.bridges.values()) {
        if (bridge.pruneTimer) clearTimeout(bridge.pruneTimer)
      }
      void manager.dispose()
    }, 'ego-panel: bridges')
  }
}

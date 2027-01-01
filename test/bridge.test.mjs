// 工作进程自身：同一次写入里 init(busy:true) 后面紧跟 busy:false，最终应以 busy:false 为准。
// 用假 ego 直接跑 lib/bridge.mjs（依赖 shebang，Windows 跳过）。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const fakeEgo = path.join(here, '..', 'fixtures', 'fake-ego.mjs')
const bridgeUrl = pathToFileURL(path.join(here, '..', 'lib', 'bridge.mjs')).href
const skip = process.platform === 'win32' ? '假 ego-browser 依赖 shebang，只在 Linux/macOS 跑' : false

test('同一批数据里 init(busy:true) 后紧跟 busy:false：初始化完成后按 busy:false 生效', { skip }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ego-panel-bridge-'))
  const spacesFile = path.join(root, 'spaces.json')
  fs.writeFileSync(spacesFile, JSON.stringify({
    spaces: [{ id: 7, name: 'trip', ownership: 'agentDelegatedToUser' }],
    tabs: { 7: [{ label: 'p1', title: '等待用户', url: 'http://example.test/', active: true }] },
  }))
  let child
  let server
  try {
    const states = []
    let socket
    let resolveHello
    const hello = new Promise((resolve) => { resolveHello = resolve })
    server = net.createServer((connection) => {
      socket = connection
      let buffer = ''
      connection.on('data', (chunk) => {
        buffer += chunk.toString('utf8')
        let index
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index)
          buffer = buffer.slice(index + 1)
          if (!line.trim()) continue
          let message
          try { message = JSON.parse(line) } catch { continue }
          if (message.type === 'hello') resolveHello(message)
          if (message.type === 'state') states.push(message.state)
        }
      })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    const config = JSON.stringify({ host: '127.0.0.1', port, token: 'test-token', cli: fakeEgo })
    const code = `globalThis.__DSH_EGO_BRIDGE__=${config}; await import('${bridgeUrl}')`
    child = spawn(fakeEgo, ['nodejs', '-e', code], {
      env: { ...process.env, FAKE_EGO_SPACES: spacesFile, FAKE_EGO_LOG: path.join(root, 'calls.log') },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const helloMessage = await Promise.race([
      hello,
      new Promise((_, reject) => setTimeout(() => reject(new Error('worker did not say hello')), 5000)),
    ])
    assert.equal(helloMessage.token, 'test-token')
    const init = JSON.stringify({ type: 'init', id: 1, config: { spaceName: 'trip', spaceId: 7, busy: true, frameQuality: 50, frameMaxWidth: 800, frameMaxHeight: 600, frameIntervalMs: 100 } })
    const busyOff = JSON.stringify({ type: 'busy', busy: false })
    socket.write(`${init}\n${busyOff}\n`)
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && !states.some((state) => state?.notice === 'user')) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.ok(states.some((state) => state?.notice === 'user'), `应在 busy:false 后显示交给用户，实际状态：${JSON.stringify(states.map((s) => s?.notice))}`)
  } finally {
    try { child?.kill() } catch {}
    try { server?.close() } catch {}
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('初始化之前发来的命令照旧排队：init 完成后按顺序执行，切标签到 p2', { skip }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ego-panel-bridge-init-'))
  const spacesFile = path.join(root, 'spaces.json')
  fs.writeFileSync(spacesFile, JSON.stringify({
    spaces: [{ id: 7, name: 'trip', ownership: 'agent' }],
    tabs: { 7: [{ label: 'p1', title: 'A', url: 'http://example.test/', active: true }, { label: 'p2', title: 'B', url: 'http://x/b', active: false }] },
  }))
  let child
  let server
  try {
    const states = []
    const responses = []
    let socket
    let resolveHello
    const hello = new Promise((resolve) => { resolveHello = resolve })
    server = net.createServer((connection) => {
      socket = connection
      let buffer = ''
      connection.on('data', (chunk) => {
        buffer += chunk.toString('utf8')
        let index
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index)
          buffer = buffer.slice(index + 1)
          if (!line.trim()) continue
          let message
          try { message = JSON.parse(line) } catch { continue }
          if (message.type === 'hello') resolveHello(message)
          if (message.type === 'state') states.push(message.state)
          if (message.type === 'response') responses.push(message)
        }
      })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    const config = JSON.stringify({ host: '127.0.0.1', port, token: 'test-token', cli: fakeEgo })
    const code = `globalThis.__DSH_EGO_BRIDGE__=${config}; await import('${bridgeUrl}')`
    child = spawn(fakeEgo, ['nodejs', '-e', code], {
      env: { ...process.env, FAKE_EGO_SPACES: spacesFile, FAKE_EGO_LOG: path.join(root, 'calls.log') },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    await Promise.race([
      hello,
      new Promise((_, reject) => setTimeout(() => reject(new Error('worker did not say hello')), 5000)),
    ])
    const init = JSON.stringify({ type: 'init', id: 1, config: { spaceName: 'trip', spaceId: 7, busy: false, frameQuality: 50, frameMaxWidth: 800, frameMaxHeight: 600, frameIntervalMs: 120 } })
    const command = JSON.stringify({ type: 'command', id: 2, action: 'select_tab', args: { label: 'p2' } })
    socket.write(`${init}\n${command}\n`)
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && !responses.some((r) => r.id === 2)) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.ok(responses.some((r) => r.id === 1 && r.ok === true), 'init 应先回应')
    const second = responses.find((r) => r.id === 2)
    assert.ok(second, '初始化前的命令应接着执行')
    assert.equal(second.ok, true, JSON.stringify(second))
    assert.equal(second.value, '已切换到标签页 p2。')
    assert.ok(responses.findIndex((r) => r.id === 1) < responses.findIndex((r) => r.id === 2), '按先后顺序回应')
    assert.ok(states.some((s) => s?.selected === 'p2'), '最后选中 p2')
  } finally {
    try { child?.kill() } catch {}
    try { server?.close() } catch {}
    fs.rmSync(root, { recursive: true, force: true })
  }
})

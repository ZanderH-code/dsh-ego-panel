// 插件声明、接入点、文档和文字约定。运行：node --test test/wiring.test.mjs

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (name) => readFile(path.join(pluginRoot, name), 'utf8')

test('插件包声明宿主入口、客户端入口和注入', async () => {
  const pkg = JSON.parse(await read('package.json'))
  assert.equal(pkg.name, 'dsh-ego-panel')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.main, 'lib/index.js')
  assert.equal(pkg.license, 'MIT')
  assert.equal(pkg.exports['.'].default, './lib/index.js')
  assert.equal(pkg.exports['./client'].default, './lib/client.js')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-renderer'))
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar-right'))
  const license = await read('LICENSE')
  assert.match(license, /MIT License/)
  assert.match(license, /Bo Chen/)
})

test('宿主路由带 /dsh-ego-panel/ 前缀，没有写 auth anonymous', async () => {
  const source = await read('lib/index.js')
  assert.match(source, /ROUTE_BASE = '\/dsh-ego-panel'/)
  for (const route of ['events', 'action', 'tool-use']) {
    assert.ok(source.includes(`/${route}`), route)
  }
  const { ROUTES } = await import('../lib/index.js')
  assert.deepEqual(ROUTES, {
    events: '/dsh-ego-panel/events',
    action: '/dsh-ego-panel/action',
    toolUse: '/dsh-ego-panel/tool-use',
  })
  assert.doesNotMatch(source, /auth\s*:\s*['"]anonymous['"]/)
  assert.doesNotMatch(source, /createTaskSpace\s*\(/, '插件不能新建空间')
  assert.doesNotMatch(await read('lib/bridge.mjs'), /createTaskSpace\s*\(/, '工作进程不能新建空间')
})

test('客户端入口按新包名注册，界面标签和错误文案保持中文', async () => {
  const client = await read('lib/client.js')
  assert.match(client, /id: 'dsh-ego-panel'/)
  assert.match(client, /\/dsh-ego-panel\/events/)
  assert.match(client, /ego 浏览器/)
  assert.match(client, /请关闭本程序后正常双击打开/)
})

test('第三方声明和许可文件保留上游 dsh-egolite 来源', async () => {
  const notices = await read('THIRD_PARTY_NOTICES.md')
  assert.match(notices, /dsh-egolite/)
  assert.match(notices, /2308087369\/dsh-egolite/)
  assert.match(notices, /f7d0679/)
  assert.match(notices, /1\.4\.3/)
  assert.match(notices, /MIT/)
  assert.match(notices, /Bo Chen/)
  const license = await read('LICENSE')
  assert.match(license, /MIT License/)
  assert.match(license, /Bo Chen/)
})

test('README 写清接口、接入方式和上游边界', async () => {
  const readme = await read('README.md')
  assert.match(readme, /DeepSeek Harness 0\.3\.0-rc\.5/)
  assert.match(readme, /dsh-ego-panel/)
  assert.match(readme, /dsh-egolite/)
  assert.match(readme, /@deepseek-ai\/dsh-client-ui-sidebar-right/)
  assert.match(readme, /WORKBENCH_EGO_PANEL_DATA_DIR/)
  assert.match(readme, /node --test/)
})

test('界面错误全中文，不出现 Ego Lite 和英文错误句', async () => {
  const index = await read('lib/index.js')
  const bridge = await read('lib/bridge.mjs')
  const client = await read('lib/client.js')
  for (const [name, source] of [['index.js', index], ['bridge.mjs', bridge], ['client.js', client]]) {
    assert.doesNotMatch(source, /Ego Lite/, `${name} 里还有 Ego Lite`)
  }
  for (const pattern of [
    /Cannot close the last/, /No page labelled/, /There is no previous/, /There is no forward/,
    /did not answer/, /did not finish starting/, /not writable/, /is not connected/,
    /still starting/, /Unknown input event/, /Unknown egolite action/, /Unknown action\./,
    /Unknown or disallowed/, /requires a non-empty url/, /requires label/, /requires at least one event/,
    /input_batch requires/, /Mouse input needs/, /Input event must be/, /Input dispatch failed/,
    /disconnected\./, /authentication failed\./, /bridge disposed/, /is reconnecting\./,
  ]) {
    assert.doesNotMatch(index, pattern, `index.js 还有英文错误 ${pattern}`)
    assert.doesNotMatch(bridge, pattern, `bridge.mjs 还有英文错误 ${pattern}`)
  }
  assert.doesNotMatch(client, /Request failed \(HTTP/, 'client.js 回退错误要中文')
})

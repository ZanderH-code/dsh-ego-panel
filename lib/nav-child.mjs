// 短命 ego-browser 子进程：替主工作进程完成会等网页回应的操作（导航、补查弹窗、查历史）。
// 参数由父进程写临时 JSON，路径经 -e 里的 globalThis 传入；读完立刻删文件和空目录。
// 网址不放进命令行、环境变量和日志。输出一行 DSH_NAV_RESULT 给父进程解析。
import fs from 'node:fs'
import path from 'node:path'

const RESULT_PREFIX = 'DSH_NAV_RESULT '
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let configFile = globalThis.__DSH_EGO_NAV_FILE__
let config = null
let readError = null
try {
  if (typeof configFile === 'string' && configFile) {
    const raw = fs.readFileSync(configFile, 'utf8')
    config = JSON.parse(raw)
  } else {
    readError = '缺少导航参数文件。'
  }
} catch (error) {
  readError = `读取导航参数失败：${error?.message || error}`
} finally {
  if (typeof configFile === 'string' && configFile) {
    try { fs.unlinkSync(configFile) } catch { /* already gone */ }
    try { fs.rmdirSync(path.dirname(configFile)) } catch { /* not empty or gone */ }
  }
}

let parentTimer = null
if (config && Number.isInteger(config.parentPid) && config.parentPid > 0) {
  parentTimer = setInterval(() => {
    try {
      process.kill(config.parentPid, 0)
    } catch (error) {
      if (error?.code === 'ESRCH' || error?.code === 'EINVAL') process.exit(1)
    }
  }, 500)
}

function emit(result) {
  const line = `${RESULT_PREFIX}${JSON.stringify({ ...result, nonce: config?.nonce ?? null })}\n`
  return new Promise((resolve) => {
    try {
      process.stdout.write(line, () => resolve())
    } catch {
      resolve()
    }
  })
}

function errorPayload(error) {
  if (error && typeof error === 'object') {
    return {
      message: error.message || String(error),
      name: error.name || 'Error',
      ...(error.code ? { code: error.code } : {}),
    }
  }
  return { message: String(error), name: 'Error' }
}

async function run() {
  if (readError) throw new Error(readError)
  if (!config || typeof config !== 'object') throw new Error('导航参数格式不对。')
  const mode = String(config.mode || '')
  const label = String(config.label || '')
  if (!label) throw new Error('缺少标签页名称。')
  const wanted = config.spaceId ?? config.spaceName
  if (wanted === undefined || wanted === null || wanted === '') throw new Error('缺少浏览器空间。')
  const task = await useTaskSpace(wanted)
  if (!task) throw new Error('无法打开该浏览器空间。')
  const page = task.page(label)
  if (mode === 'infoDialog') {
    try {
      const info = await page.info()
      return { dialog: info?.dialog || null }
    } catch {
      return { dialog: null }
    }
  }
  if (mode === 'navigate') {
    const timeoutMs = Number(config.timeoutMs) || 30000
    await page.goto(String(config.url || ''), { waitUntil: 'domcontentloaded', timeout: timeoutMs })
    return { url: String(config.url || ''), title: '' }
  }
  if (mode === 'reload') {
    const timeoutMs = Number(config.timeoutMs) || 30000
    await page.reload({ waitUntil: 'domcontentloaded', timeout: timeoutMs })
    return { url: '', title: '' }
  }
  if (mode === 'back' || mode === 'forward') {
    const direction = mode === 'back' ? -1 : 1
    const raw = await page.cdp('Page.getNavigationHistory')
    const index = raw.currentIndex + direction
    if (index < 0 || index >= raw.entries.length) {
      throw new Error(direction < 0 ? '没有上一页。' : '没有下一页。')
    }
    const entry = raw.entries[index]
    await page.cdp('Page.navigateToHistoryEntry', { entryId: entry.id })
    try { await page.waitForLoadState('domcontentloaded', { timeout: 12000 }) } catch { /* keep going */ }
    await sleep(200)
    return { url: entry.url || '', title: entry.title || '' }
  }
  throw new Error('不支持的导航操作。')
}

try {
  const value = await run()
  await emit({ ok: true, value })
} catch (error) {
  await emit({ ok: false, error: errorPayload(error) })
} finally {
  if (parentTimer) clearInterval(parentTimer)
}

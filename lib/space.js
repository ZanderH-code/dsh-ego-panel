// 从命令和脚本里认 AI 用的空间，以及读 ego-browser 输出最后一行。
// 只用 Node 内置模块，宿主测试和工作进程都能直接用。

const SHELL_WRAPPERS = new Set([
  'then', 'do', 'else', 'elif', 'if', 'while', 'until', '!',
  'env', 'time', 'nohup', 'command', 'exec', 'builtin',
])

function commandBasename(word) {
  const normalized = String(word).replace(/\\/g, '/')
  return normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase()
}

function isEnvironmentAssignment(word) {
  return /^(?:\$env:)?[A-Za-z_][A-Za-z0-9_:]*=/i.test(word)
}

/** Recognize a direct `ego-browser nodejs …` / `ego-browser.exe nodejs …` in command position. */
export function directEgoBrowserCommand(source) {
  if (typeof source !== 'string') return null
  return findEgoInvocations(source).length > 0 ? 'ego-browser nodejs' : null
}

const COMMAND_ARGS = [
  ['command', (exec) => true],
  ['cmd', (exec) => true],
  ['text', (exec) => exec?.name === 'terminal_send' && exec?.arguments?.submit !== false],
]

function commandTexts(exec) {
  const args = exec?.arguments
  if (!args || typeof args !== 'object') return []
  const commands = []
  for (const [field, allowed] of COMMAND_ARGS) {
    if (typeof args[field] === 'string' && allowed(exec)) commands.push(args[field])
  }
  return commands
}

export function directEgoBrowserToolUse(exec) {
  if (!exec || exec.name === 'egolite') return null
  for (const command of commandTexts(exec)) {
    const action = directEgoBrowserCommand(command)
    if (action) return action
  }
  return null
}

function decodeEscape(source, index) {
  const ch = source[index]
  const simple = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', '0': '\0' }
  if (ch in simple) return { value: simple[ch], next: index + 1 }
  if (ch === '\n') return { value: '', next: index + 1 }
  if (ch === '\r' && source[index + 1] === '\n') return { value: '', next: index + 2 }
  if (ch === 'x') {
    const hex = source.slice(index + 1, index + 3)
    if (/^[0-9a-fA-F]{2}$/.test(hex)) return { value: String.fromCharCode(parseInt(hex, 16)), next: index + 3 }
    return null
  }
  if (ch === 'u') {
    if (source[index + 1] === '{') {
      const end = source.indexOf('}', index + 2)
      const hex = end >= 0 ? source.slice(index + 2, end) : ''
      if (/^[0-9a-fA-F]+$/.test(hex)) {
        const code = parseInt(hex, 16)
        if (code <= 0x10ffff) return { value: String.fromCodePoint(code), next: end + 1 }
      }
      return null
    }
    const hex = source.slice(index + 1, index + 5)
    if (/^[0-9a-fA-F]{4}$/.test(hex)) return { value: String.fromCharCode(parseInt(hex, 16)), next: index + 5 }
    return null
  }
  return { value: ch, next: index + 1 }
}

/** Read a JS string literal starting at `start`; null when it is not a plain literal. */
function readStringLiteral(source, start) {
  const quote = source[start]
  if (quote !== '\'' && quote !== '"' && quote !== '`') return null
  let value = ''
  for (let i = start + 1; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === quote) return { value, end: i + 1 }
    if (quote === '`' && ch === '$' && source[i + 1] === '{') return null
    if (ch === '\\') {
      i += 1
      if (i >= source.length) return null
      const escaped = decodeEscape(source, i)
      if (!escaped) return null
      value += escaped.value
      i = escaped.next - 1
      continue
    }
    if (quote !== '`' && (ch === '\n' || ch === '\r')) return null
    value += ch
  }
  return null
}

function identifierAt(source, index) {
  const match = /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*/u.exec(source.slice(index))
  return match ? match[0] : null
}

const SPACE_FUNCTIONS = new Set([
  'createTaskSpace', 'useOrCreateTaskSpace', 'takeOverTaskSpace',
  'claimTaskSpace', 'useTaskSpace', 'taskSpace',
])

function skipQuoted(source, start) {
  const quote = source[start]
  for (let i = start + 1; i < source.length; i += 1) {
    if (source[i] === '\\') { i += 1; continue }
    if (source[i] === quote) return i + 1
  }
  return source.length
}

function canStartRegex(previous) {
  if (!previous) return true
  if (previous.type === 'identifier') return ['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'await', 'yield'].includes(previous.value)
  if (previous.type !== 'punctuation') return false
  return ['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', ';', '+', '-', '*', '%', '~', '^'].includes(previous.value)
}

function skipRegex(source, start) {
  let inClass = false
  for (let i = start + 1; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === '\\') { i += 1; continue }
    if (ch === '[') { inClass = true; continue }
    if (ch === ']') { inClass = false; continue }
    if (ch === '/' && !inClass) {
      i += 1
      while (i < source.length && /[a-z]/i.test(source[i])) i += 1
      return i
    }
    if (ch === '\n' || ch === '\r') return null
  }
  return null
}

function sourceTokens(source) {
  const tokens = []
  let nl = false
  const push = (token) => { tokens.push({ ...token, nlBefore: nl }); nl = false }
  for (let i = 0; i < source.length;) {
    const ch = source[i]
    if (/\s/.test(ch)) {
      if (ch === '\n' || ch === '\r') nl = true
      i += 1
      continue
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2
      while (i < source.length && source[i] !== '\n' && source[i] !== '\r') i += 1
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2)
      const stop = end < 0 ? source.length : end + 2
      if (/[\r\n]/.test(source.slice(i, stop))) nl = true
      i = stop
      continue
    }
    if (ch === '/') {
      const end = canStartRegex(tokens.at(-1)) ? skipRegex(source, i) : null
      if (end) { push({ type: 'regex', value: '' }); i = end; continue }
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const literal = readStringLiteral(source, i)
      if (literal) { push({ type: 'string', value: literal.value }); i = literal.end }
      else { push({ type: 'template', value: '' }); i = skipQuoted(source, i) }
      continue
    }
    const identifier = identifierAt(source, i)
    if (identifier) { push({ type: 'identifier', value: identifier }); i += identifier.length; continue }
    push({ type: 'punctuation', value: ch })
    i += 1
  }
  return tokens
}
function declaredLiteral(tokens, identifier) {
  for (let i = 0; i < tokens.length; i += 1) {
    const declaration = tokens[i]
    if (declaration.type !== 'identifier' || declaration.value !== 'const') continue
    if (i > 0 && (tokens[i - 1].value === '.' || tokens[i - 1].value === '?')) continue
    let j = i + 1
    while (j < tokens.length && tokens[j].type === 'identifier' && tokens[j + 1]?.value === '=') {
      const rhs = tokens[j + 2]
      const after = tokens[j + 3]
      if (tokens[j].value === identifier) {
        // 右边必须是单个完整字符串字面量；拼接、属性、函数调用或 let/var 都算不确定。
        const complete = Boolean(rhs && rhs.type === 'string' && rhs.value.trim())
          && (!after || after.nlBefore || after.value === ';' || after.value === '}' || after.value === ',')
        return complete ? rhs.value : null
      }
      if (!after || after.nlBefore || after.value === ';' || after.value === '}') break
      if (after.value !== ',') break
      j += 4
    }
  }
  return null
}
/** First space-opening call in one source; dynamic/unresolved or multiple different names return null. */
export function findSpaceNameInSource(source) {
  const result = analyzeSourceCalls(source)
  return result.names.length === 1 && !result.dynamic ? result.names[0] : null
}

function fileUrlPath(url) {
  try {
    let value = decodeURIComponent(url.replace(/^file:\/\//i, ''))
    if (/^\/[A-Za-z]:/.test(value)) value = value.slice(1)
    return value
  } catch {
    return null
  }
}

// 动态取内置模块，方便这个文件在纯函数测试里只依赖 Node。
import fs from 'node:fs'
import path from 'node:path'

function fsRead(file) {
  return fs.readFileSync(file, 'utf8')
}

function pathResolve(base, target) {
  return path.isAbsolute(target) ? target : path.resolve(base, target)
}

function commandWorkingDirectory(exec, options) {
  const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
  const fallback = typeof options?.cwd === 'string' && options.cwd
    ? options.cwd
    : (typeof args.cwd === 'string' && args.cwd ? args.cwd : process.cwd())
  const workdir = typeof args.workdir === 'string' && args.workdir ? args.workdir : ''
  if (!workdir) return fallback
  return path.isAbsolute(workdir) ? workdir : path.resolve(fallback, workdir)
}

// Shell 词法：只为了找出真正执行的 `ego-browser nodejs` 段以及它直接拿到的代码来源。
// 保留 | ; && || 换行和重定向符；heredoc 内容直接挂在 << 符上，不再当成命令重新扫描。
function lexShellCommands(source) {
  const tokens = []
  const pendingHeredocs = []
  let i = 0
  let word = ''
  let hasWord = false
  let quote = null
  let expectHereDelimiter = null
  const flushWord = () => {
    if (!hasWord) return
    const value = word
    word = ''
    hasWord = false
    if (expectHereDelimiter) {
      expectHereDelimiter.delimiter = value
      expectHereDelimiter.dash = expectHereDelimiter.value === '<<-'
      pendingHeredocs.push(expectHereDelimiter)
      expectHereDelimiter = null
      return
    }
    tokens.push({ type: 'word', value })
  }
  const pushOp = (value) => {
    flushWord()
    const token = { type: 'op', value }
    tokens.push(token)
    return token
  }
  while (i < source.length) {
    const ch = source[i]
    if (quote) {
      if (ch === quote) {
        quote = null
        i += 1
        continue
      }
      if (quote === '"' && ch === '`' && i + 1 < source.length) {
        word += source[i + 1]
        i += 2
        continue
      }
      if (quote === '"' && ch === '\\' && i + 1 < source.length) {
        // bash 双引号里 \"、\\、\$、\` 去掉反斜杠；其他反斜杠照留，Windows 路径不能坏。
        const next = source[i + 1]
        word += (next === '"' || next === '\\' || next === '$' || next === '`') ? next : ch + next
        i += 2
        continue
      }
      word += ch
      i += 1
      continue
    }
    if (ch === '\r') {
      if (source[i + 1] === '\n') { i += 1; continue }
      i += 1
      continue
    }
    if (ch === '\n') {
      flushWord()
      let pos = i + 1
      for (const h of pendingHeredocs) {
        const lines = []
        while (pos < source.length) {
          let lineEnd = source.indexOf('\n', pos)
          if (lineEnd < 0) lineEnd = source.length
          let line = source.slice(pos, lineEnd)
          if (line.endsWith('\r')) line = line.slice(0, -1)
          pos = lineEnd < source.length ? lineEnd + 1 : source.length
          const cmp = h.dash ? line.replace(/^\t+/, '') : line
          if (cmp === h.delimiter) break
          lines.push(line)
        }
        h.body = lines.length > 0 ? `${lines.join('\n')}\n` : ''
      }
      pendingHeredocs.length = 0
      tokens.push({ type: 'op', value: '\n' })
      i = pos
      continue
    }
    if (ch === ' ' || ch === '\t') { flushWord(); i += 1; continue }
    if (ch === '#' && !hasWord) {
      while (i < source.length && source[i] !== '\n' && source[i] !== '\r') i += 1
      continue
    }
    if (ch === '@' && (source[i + 1] === "'" || source[i + 1] === '"')) {
      // PowerShell here-string：@'…'@ / @"…"@，内部引号不结束整体，直到行首的 '@ / "@。
      const q = source[i + 1]
      const nl = source.indexOf('\n', i + 2)
      if (nl >= 0) {
        const after = nl + 1
        const rest = source.slice(after)
        const close = new RegExp('(^|\\r?\\n)' + q + '@').exec(rest)
        if (close) {
          const content = rest.slice(0, close.index)
          word += '@' + content + '@'
          hasWord = true
          i = after + close.index + close[1].length + 2
          continue
        }
      }
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      hasWord = true
      i += 1
      continue
    }
    if (ch === ';') { pushOp(';'); i += 1; continue }
    if (ch === '|') {
      if (source[i + 1] === '|') { pushOp('||'); i += 2 } else { pushOp('|'); i += 1 }
      continue
    }
    if (ch === '&') {
      if (source[i + 1] === '&') { pushOp('&&'); i += 2; continue }
      if (hasWord) { pushOp('&'); i += 1; continue }
      // PowerShell 的命令调用符 &：后面紧跟命令名，不当作分隔符。
      i += 1
      continue
    }
    if (ch === '(' || ch === ')' || ch === '{' || ch === '}') {
      pushOp(ch)
      i += 1
      continue
    }
    if (ch === '<') {
      const next = source[i + 1]
      if (next === '<') {
        if (source[i + 2] === '<') {
          flushWord()
          tokens.push({ type: 'op', value: '<<<' })
          i += 3
          continue
        }
        let opLen = 2
        let value = '<<'
        if (source[i + 2] === '-') { opLen = 3; value = '<<-' }
        flushWord()
        const token = { type: 'op', value }
        tokens.push(token)
        expectHereDelimiter = token
        i += opLen
        continue
      }
      flushWord()
      tokens.push({ type: 'op', value: '<' })
      i += 1
      continue
    }
    if (ch === '>') {
      flushWord()
      const value = source[i + 1] === '>' ? '>>' : '>'
      tokens.push({ type: 'op', value })
      i += value.length
      continue
    }
    if (ch === '`') {
      const next = source[i + 1]
      if (next === undefined) { i += 1; continue }
      if (next === '\n') { i += 2; continue }
      if (next === '\r' && source[i + 2] === '\n') { i += 3; continue }
      word += next
      hasWord = true
      i += 2
      continue
    }
    word += ch
    hasWord = true
    i += 1
  }
  flushWord()
  return tokens
}

// 按命令/管道切分：重定向目标在分段时绑定到对应命令，避免把重定向前后的命令混在一起。
function splitShellSegments(tokens) {
  const pipelines = []
  let pipeline = []
  let command = { words: [], files: [], heredocs: [], stdinWords: [] }
  const finishCommand = () => {
    if (command.words.length > 0 || command.files.length > 0 || command.heredocs.length > 0 || command.stdinWords.length > 0) {
      pipeline.push(command)
    }
    command = { words: [], files: [], heredocs: [], stdinWords: [] }
  }
  const finishPipeline = () => {
    finishCommand()
    if (pipeline.length > 0) pipelines.push(pipeline)
    pipeline = []
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token.type === 'word') { command.words.push(token.value); continue }
    if (token.type !== 'op') continue
    if (token.value === '|') { finishCommand(); continue }
    if (token.value === ';' || token.value === '\n' || token.value === '&&' || token.value === '||' || token.value === '&' || token.value === '(' || token.value === ')' || token.value === '{' || token.value === '}') {
      finishPipeline()
      continue
    }
    if (token.value === '<<' || token.value === '<<-') {
      command.heredocs.push(token.body || '')
      continue
    }
    if (token.value === '<') {
      if (i + 1 < tokens.length && tokens[i + 1].type === 'word') {
        command.files.push(tokens[i + 1].value)
        i += 1
      }
      continue
    }
    if (token.value === '<<<') {
      if (i + 1 < tokens.length && tokens[i + 1].type === 'word') {
        command.stdinWords.push(tokens[i + 1].value)
        i += 1
      }
      continue
    }
    // > >> 等输出重定向跳过目标词
    if (token.value === '>' || token.value === '>>') {
      if (i + 1 < tokens.length && tokens[i + 1].type === 'word') i += 1
      continue
    }
  }
  finishPipeline()
  return pipelines
}

function findEgoInvocations(commandText) {
  const invocations = []
  for (const pipeline of splitShellSegments(lexShellCommands(commandText))) {
    for (let index = 0; index < pipeline.length; index += 1) {
      const cmd = pipeline[index]
      const words = cmd.words
      let at = 0
      let wrapper = false
      while (at < words.length) {
        const word = words[at]
        if (isEnvironmentAssignment(word)) { at += 1; continue }
        const lower = commandBasename(word)
        if (SHELL_WRAPPERS.has(lower)) { wrapper = true; at += 1; continue }
        if (wrapper && lower.startsWith('-')) { at += 1; continue }
        if (lower === 'timeout') {
          wrapper = true
          at += 1
          // 跳过 timeout 的时长参数和选项
          while (at < words.length && (words[at].startsWith('-') || /^\d+(?:\.\d+)?[smhd]?$/i.test(words[at]))) at += 1
          continue
        }
        wrapper = false
        if (lower === 'ego-browser' || lower === 'ego-browser.exe') {
          if (at + 1 < words.length && words[at + 1].toLowerCase() === 'nodejs') {
            invocations.push({ args: words.slice(at + 2), files: cmd.files, heredocs: cmd.heredocs, stdinWords: cmd.stdinWords, pipeline, index })
          }
        }
        break
      }
    }
  }
  return invocations
}

function readTextFile(file, cwd) {
  try {
    const full = pathResolve(cwd, file)
    return { file: full, text: fsRead(full) }
  } catch {
    return null
  }
}

function extractImportFileUrls(source) {
  const tokens = sourceTokens(source)
  const urls = []
  for (let i = 0; i + 3 < tokens.length; i += 1) {
    const token = tokens[i]
    if (token.type !== 'identifier' || token.value !== 'import') continue
    if (i > 0 && (tokens[i - 1].value === '.' || tokens[i - 1].value === '?')) continue
    if (tokens[i + 1].value !== '(') continue
    const arg = tokens[i + 2]
    const after = tokens[i + 3]
    if (!arg || arg.type !== 'string' || !/^file:/i.test(arg.value)) continue
    if (!after || (after.value !== ')' && after.value !== ',')) continue
    urls.push(arg.value)
  }
  return [...new Set(urls)]
}
function collectEgoSources(invocation, cwd) {
  const sources = []
  const args = invocation.args || []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '-e' || arg === '--eval') {
      if (i + 1 < args.length) { sources.push(args[i + 1]); i += 1 }
      continue
    }
    if (arg.startsWith('--eval=')) sources.push(arg.slice('--eval='.length))
  }
  for (const body of invocation.heredocs || []) sources.push(body)
  for (const file of invocation.files || []) {
    const read = readTextFile(file, cwd)
    if (read) sources.push(read.text)
  }
  for (const value of invocation.stdinWords || []) sources.push(value)
  // 管道左边直接送进来的内容：PowerShell @'…'@、cat/Get-Content 文件、echo/Write-Output。
  if (invocation.index > 0) {
    const previous = invocation.pipeline[invocation.index - 1]
    const words = previous.words || []
    if (words.length === 1 && /^@[\s\S]*@$/.test(words[0])) {
      sources.push(words[0].slice(1, -1))
    } else if (words.length > 0) {
      const cmd = commandBasename(words[0])
      if (['cat', 'get-content', 'gc', 'type'].includes(cmd)) {
        const files = words.slice(1).filter((word) => !word.startsWith('-'))
        for (const file of files) {
          const read = readTextFile(file, cwd)
          if (read) sources.push(read.text)
        }
      } else if (['echo', 'write-output'].includes(cmd)) {
        const rest = words.slice(1).filter((word) => !word.startsWith('-'))
        if (rest.length > 0) sources.push(rest.join(' '))
      }
    }
  }
  // -e 或脚本里用 file:/// 引用的脚本也读出来；只跟随实际代码里的 import 或字符串地址。
  const seen = new Set()
  const expanded = []
  const queue = [...sources]
  while (queue.length > 0) {
    const source = queue.shift()
    if (typeof source !== 'string') continue
    expanded.push(source)
    for (const url of extractImportFileUrls(source)) {
      const file = fileUrlPath(url)
      if (!file || seen.has(file)) continue
      seen.add(file)
      const read = readTextFile(file, cwd)
      if (read) queue.push(read.text)
    }
  }
  return expanded
}

function analyzeSourceCalls(source) {
  if (typeof source !== 'string') return { names: [], dynamic: false, called: false }
  const tokens = sourceTokens(source)
  const names = []
  let dynamic = false
  let called = false
  for (let i = 0; i + 1 < tokens.length; i += 1) {
    const token = tokens[i]
    if (token.type !== 'identifier' || !SPACE_FUNCTIONS.has(token.value)) continue
    if (i > 0 && (tokens[i - 1].value === '.' || tokens[i - 1].value === '?')) continue
    if (tokens[i + 1].value !== '(') continue
    called = true
    const first = tokens[i + 2]
    const after = tokens[i + 3]
    // 第一个参数必须是完整的单一静态字面量（后面紧跟 , 或 )）或只以 const 绑定的单个字面量。
    if (!first || !after || (after.value !== ',' && after.value !== ')')) { dynamic = true; continue }
    if (first.type === 'string' && first.value.trim()) { names.push(first.value); continue }
    if (first.type === 'identifier') {
      const literal = declaredLiteral(tokens, first.value)
      if (literal) { names.push(literal); continue }
    }
    dynamic = true
  }
  return { names: [...new Set(names)], dynamic, called }
}
function analyzeSources(sources) {
  const names = []
  let dynamic = false
  let called = false
  for (const source of sources) {
    const result = analyzeSourceCalls(source)
    if (result.called) called = true
    if (result.dynamic) dynamic = true
    for (const name of result.names) names.push(name)
  }
  const unique = [...new Set(names)]
  return { names: unique, dynamic, uncertain: dynamic || unique.length > 1, called }
}

/** Analyze the actually executed ego-browser nodejs segments only. */
export function analyzeSpaceCommand(exec, options = {}) {
  const commands = commandTexts(exec)
  if (commands.length === 0) return { names: [], dynamic: false, uncertain: false, recognized: false, invoked: false }
  const cwd = commandWorkingDirectory(exec, options)
  const names = []
  let dynamic = false
  let uncertain = false
  let invoked = false
  let called = false
  for (const command of commands) {
    for (const invocation of findEgoInvocations(command)) {
      invoked = true
      const result = analyzeSources(collectEgoSources(invocation, cwd))
      if (result.called) called = true
      if (result.dynamic) dynamic = true
      if (result.uncertain) uncertain = true
      for (const name of result.names) names.push(name)
    }
  }
  const unique = [...new Set(names)]
  return { names: unique, dynamic, uncertain: uncertain || unique.length > 1, recognized: unique.length > 0 || uncertain || called, invoked }
}

/** Space name from the command text (only the executed ego-browser nodejs segment) and referenced script files. */
export function detectSpaceName(exec, options = {}) {
  const result = analyzeSpaceCommand(exec, options)
  return result.names.length === 1 && !result.uncertain ? result.names[0] : null
}

function splitOutsideQuotes(text, separator) {
  const parts = []
  let current = ''
  let quote = null
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote) {
      current += ch
      if (ch === '\\' && i + 1 < text.length) {
        current += text[i + 1]
        i += 1
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === separator) {
      parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  parts.push(current)
  return parts
}

/** Parse `[7 "trip" ready: p1 "Flights"; 9 "notes" finished: …]`; null when not a space list. */
export function parseSpaceLine(line) {
  if (typeof line !== 'string') return null
  const trimmed = line.trim()
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null
  const inner = trimmed.slice(1, -1).trim()
  if (!inner) return null
  const spaces = []
  for (const part of splitOutsideQuotes(inner, ';')) {
    const match = /^\s*(\d+)\s+("(?:[^"\\]|\\.)*")\s+([a-z_]+)(?:\s*:.*)?\s*$/s.exec(part)
    if (!match) return null
    let name
    try { name = JSON.parse(match[2]) } catch { return null }
    if (typeof name !== 'string') return null
    spaces.push({ id: Number(match[1]), name, state: match[3] })
  }
  return spaces.length > 0 ? spaces : null
}

/** Find the last output line that parses as a space list. */
export function findSpaceList(text) {
  if (typeof text !== 'string') return null
  const lines = text.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim()
    if (!line.startsWith('[') || !line.endsWith(']')) continue
    const parsed = parseSpaceLine(line)
    if (parsed) return parsed
  }
  return null
}

/** Pick the space to keep following from one output line. */
export function chooseSpace(spaces, current, options = {}) {
  if (!Array.isArray(spaces) || spaces.length === 0) return null
  const pick = (space) => ({ id: space.id, name: space.name })
  const alive = (space) => space.state === 'ready' || space.state === 'user_control'
  const aliveSpaces = spaces.filter(alive)
  const names = new Set((Array.isArray(options?.names) ? options.names : []).map(String))
  const sameId = (a, b) => String(a) === String(b)
  const currentExact = (space) => Boolean(current)
    && space.name === current.name
    && (current.id === undefined || current.id === null || sameId(space.id, current.id))
  if (aliveSpaces.length === 1) return pick(aliveSpaces[0])
  if (aliveSpaces.length > 1) {
    const named = aliveSpaces.filter((space) => names.has(space.name))
    if (named.length === 1) return pick(named[0])
    if (current) {
      const exact = aliveSpaces.find(currentExact)
      if (exact) return pick(exact)
      // 编号相同但名字不同：按名字重新找，不认旧编号（ego 重启会重用编号）。
      const byName = aliveSpaces.find((space) => space.name === current.name)
      if (byName) return pick(byName)
    }
    const ready = aliveSpaces.find((space) => space.state === 'ready')
    if (ready) return pick(ready)
    return pick(aliveSpaces[0])
  }
  if (current) {
    const exact = spaces.find(currentExact)
    if (exact) return pick(exact)
    const byName = spaces.find((space) => space.name === current.name)
    if (byName) return pick(byName)
  }
  return pick(spaces[0])
}

/** Text the model sees for one tool result, for finding ego-browser output. */
export function toolOutputText(result) {
  if (!result || typeof result !== 'object') return ''
  const parts = []
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  const value = result.value
  if (value && typeof value === 'object') {
    if (typeof value.stdout === 'string') parts.push(value.stdout)
    else if (value.stdout && typeof value.stdout.text === 'string') parts.push(value.stdout.text)
    if (typeof value.stderr === 'string') parts.push(value.stderr)
    else if (value.stderr && typeof value.stderr.text === 'string') parts.push(value.stderr.text)
    if (typeof value.output === 'string') parts.push(value.output)
    if (typeof value.message === 'string') parts.push(value.message)
  }
  if (result.error && typeof result.error.message === 'string') parts.push(result.error.message)
  return parts.join('\n')
}

/** Ego's setup / administrator hints in command output. */
export function classifyEgoOutput(text) {
  if (typeof text !== 'string' || !text) return null
  const lower = text.toLowerCase()
  if (lower.includes('complete the onboarding process')) return 'onboarding'
  if (lower.includes('running as administrator')) return 'admin'
  return null
}

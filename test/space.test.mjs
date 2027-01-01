// 空间识别与绪行解析：命令文本、脚本文件、处理完输出后的纠正。纯函数测试。
// 运行：node --test test/space.test.mjs

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  analyzeSpaceCommand,
  chooseSpace,
  classifyEgoOutput,
  detectSpaceName,
  directEgoBrowserCommand,
  directEgoBrowserToolUse,
  findSpaceList,
  findSpaceNameInSource,
  parseSpaceLine,
  toolOutputText,
} from '../lib/space.js'

function withTemp(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ego-panel-space-'))
  try {
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(dir, name)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, content, 'utf8')
    }
    return fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const exec = (command, extra = {}) => ({ name: 'pwsh', arguments: { command, ...extra } })

test('直接运行 ego-browser nodejs 才触发，echo 和 skill 不触发', () => {
  const real = '& "$env:USERPROFILE\\.local\\share\\ego\\active_version_dir\\ego-browser.exe" nodejs -e "await import(\'file:///C:/t/a.mjs\')"'
  assert.equal(directEgoBrowserCommand(real), 'ego-browser nodejs')
  assert.equal(directEgoBrowserCommand('ego-browser nodejs -e "1"'), 'ego-browser nodejs')
  assert.equal(directEgoBrowserCommand('ego-browser.exe nodejs -e "1"'), 'ego-browser nodejs')
  assert.equal(directEgoBrowserCommand('ego-browser skill'), null)
  assert.equal(directEgoBrowserCommand('echo "ego-browser nodejs"'), null)
  assert.equal(directEgoBrowserCommand('Write-Output `"ego-browser nodejs`"'), null)
  assert.equal(directEgoBrowserCommand('grep ego-browser nodejs file.txt'), null)
  assert.equal(directEgoBrowserCommand('node script.mjs'), null)
  assert.equal(directEgoBrowserCommand(`node <<'EOF'\nego-browser nodejs -e "1"\nEOF`), null, '别的命令 heredoc 里的文本不算')
  assert.equal(directEgoBrowserToolUse({ name: 'pwsh', arguments: { command: 'ego-browser skill' } }), null)
  assert.equal(directEgoBrowserToolUse({ name: 'pwsh', arguments: { command: 'echo "ego-browser nodejs"' } }), null)
  assert.equal(directEgoBrowserToolUse(exec(real)), 'ego-browser nodejs')
  assert.equal(directEgoBrowserToolUse({ name: 'terminal_send', arguments: { text: 'ego-browser nodejs -e "1"' } }), 'ego-browser nodejs')
  assert.equal(directEgoBrowserToolUse({ name: 'terminal_send', arguments: { text: 'ego-browser nodejs -e "1"', submit: false } }), null)
  assert.equal(directEgoBrowserToolUse({ name: 'run_code', arguments: { code: "await tools.pwsh({ command: 'ego-browser nodejs -e 1' })" } }), null)
})

test('函数名后面跟字面量，六种调用都认得', () => {
  for (const fn of ['createTaskSpace', 'useTaskSpace', 'taskSpace', 'useOrCreateTaskSpace', 'takeOverTaskSpace', 'claimTaskSpace']) {
    assert.equal(findSpaceNameInSource(`const t = await ${fn}("查询示例公司")`), '查询示例公司', fn)
    assert.equal(findSpaceNameInSource(`const t = await ${fn}('trip')`), 'trip', fn)
    assert.equal(findSpaceNameInSource(`const t = await ${fn}(\`trip\`)`), 'trip', fn)
  }
  assert.equal(findSpaceNameInSource('const t = await listTaskSpaces();'), null)
  assert.equal(findSpaceNameInSource('const taskSpace = 1; taskSpace("x")'), 'x')
  assert.equal(findSpaceNameInSource('const NAME = "trip"; useTaskSpace(getName()); useTaskSpace("later")'), null)
  assert.equal(findSpaceNameInSource(`console.log("await taskSpace('fake')")`), null)
  assert.equal(findSpaceNameInSource('// await taskSpace("comment")\nconst t = await useTaskSpace("real")'), 'real')
})

test('只支持 const 单个完整字面量；let、var、拼接、模板、属性、调用都算不确定', () => {
  assert.equal(findSpaceNameInSource('const NAME = "trip";\nconst task = await useTaskSpace(NAME);'), 'trip')
  assert.equal(findSpaceNameInSource("const A = 'x', NAME = '甲';\nawait useTaskSpace(NAME)"), '甲')
  assert.equal(findSpaceNameInSource("let NAME = '乙案专用空间'\nawait taskSpace( NAME )"), null)
  assert.equal(findSpaceNameInSource('var NAME = `笔记`; createTaskSpace(NAME)'), null)
  assert.equal(findSpaceNameInSource('const NAME = "trip";\nuseOrCreateTaskSpace(name)'), null)
  assert.equal(findSpaceNameInSource('useTaskSpace(`${NAME}`)'), null)
  assert.equal(findSpaceNameInSource("await useTaskSpace('甲' + '乙')"), null)
  assert.equal(findSpaceNameInSource("const N = '甲' + '乙'\nawait useTaskSpace(N)"), null)
  assert.equal(findSpaceNameInSource("const N = '甲'\nawait useTaskSpace(N + '乙')"), null)
  assert.equal(findSpaceNameInSource("const N = '甲'\nawait useTaskSpace(N.trim())"), null)
  assert.equal(findSpaceNameInSource("const N = { name: '甲' }\nawait useTaskSpace(N.name)"), null)
  assert.equal(findSpaceNameInSource("const N = '甲'\nawait useTaskSpace(getSpace(N))"), null)
  assert.equal(analyzeSpaceCommand(exec('ego-browser nodejs -e "const N = \'甲\' + \'乙\'; useTaskSpace(N)"')).uncertain, true)
})

test('中文名、引号和转义都还原', () => {
  assert.equal(findSpaceNameInSource('await taskSpace("带\\"引号\\"的名字")'), '带"引号"的名字')
  assert.equal(findSpaceNameInSource("await taskSpace('it\\'s trip')"), "it's trip")
  assert.equal(findSpaceNameInSource('await taskSpace("\\u4e2d\\u6587")'), '中文')
  assert.equal(findSpaceNameInSource('await taskSpace("反斜杠\\\\和换行\\n")'), '反斜杠\\和换行\n')
  const tricky = '空间 "A" \\ B'
  const literal = JSON.stringify(tricky)
  assert.equal(findSpaceNameInSource(`await useTaskSpace(${literal})`), tricky)
  assert.equal(findSpaceNameInSource(`const NAME = ${literal}; useTaskSpace(NAME)`), tricky)
})

test('heredoc 只认真正接给 ego-browser nodejs 的内容，其他命令的 heredoc 不看', () => {
  const command = `ego-browser nodejs <<'EOF'
const NAME = "heredoc-space";
const task = await createTaskSpace(NAME);
EOF`
  assert.equal(detectSpaceName(exec(command)), 'heredoc-space')
  const other = `node <<'EOF'
const NAME = "fake-space";
await useTaskSpace(NAME);
EOF`
  assert.equal(detectSpaceName(exec(other)), null)
  assert.equal(analyzeSpaceCommand(exec(other)).invoked, false)
})

test('file:/// 引用的脚本文件也会读', () => {
  withTemp({ 'work/a.mjs': 'const task = await useTaskSpace("from-file-url");\n' }, (dir) => {
    const url = `file:///${path.join(dir, 'work/a.mjs').replace(/\\/g, '/').replace(/^\//, '')}`
    const command = `ego-browser nodejs -e "await import('${url}')"`
    assert.equal(detectSpaceName(exec(command)), 'from-file-url')
  })
})

test('< 文件和相对路径按命令的工作目录解析', () => {
  withTemp({ 'scripts/run.mjs': 'const NAME = "相对路径空间";\nconst task = await taskSpace(NAME);\n' }, (dir) => {
    assert.equal(detectSpaceName(exec('ego-browser nodejs < scripts/run.mjs', { workdir: dir })), '相对路径空间')
    assert.equal(detectSpaceName(exec('ego-browser nodejs < scripts/run.mjs'), { cwd: dir }), '相对路径空间')
    assert.equal(detectSpaceName(exec('ego-browser nodejs < "./scripts/run.mjs"', { workdir: dir })), '相对路径空间')
    assert.equal(detectSpaceName(exec('ego-browser nodejs < missing.mjs', { workdir: dir })), null)
  })
})

test('命令里的 -e 字符串内容也按 JavaScript 解析，脚本文件里的普通字符串不误认', () => {
  assert.equal(detectSpaceName(exec(`ego-browser nodejs -e "await useTaskSpace('trip')"`)), 'trip')
  assert.equal(detectSpaceName(exec(`ego-browser nodejs -e "const NAME = '乙案'; await takeOverTaskSpace(NAME)"`)), '乙案')
  assert.equal(findSpaceNameInSource(`console.log("await taskSpace('fake')")`), null)
})

test('命令里没有可确认的空间时返回 null', () => {
  assert.equal(detectSpaceName(exec('echo hi')), null)
  assert.equal(detectSpaceName(exec('ego-browser nodejs -e "await listTaskSpaces()"')), null)
})

test('最后一行空间状态：编号、名字、状态和标签页都解析', () => {
  const spaces = parseSpaceLine('[7 "trip" ready: p1 "Flights", p3 "Seat map" (new from p1); 9 "notes" finished: p2 "Sign in" (user)]')
  assert.deepEqual(spaces, [
    { id: 7, name: 'trip', state: 'ready' },
    { id: 9, name: 'notes', state: 'finished' },
  ])
  assert.deepEqual(parseSpaceLine('[12 "带\\"引号\\"的空间" user_control: p1 "主页"]'), [
    { id: 12, name: '带"引号"的空间', state: 'user_control' },
  ])
  assert.deepEqual(parseSpaceLine('[3 "空" closed]'), [{ id: 3, name: '空', state: 'closed' }])
  assert.equal(parseSpaceLine('[exit code: 1]'), null)
  assert.equal(parseSpaceLine('hello'), null)
})

test('从工具输出里从下往上找空间状态行', () => {
  const text = 'some log\n[7 "trip" ready: p1 "Flights"]\n[stderr]\n[7 "trip" ready: p1 "Flights"]\n[exit code: 1]'
  assert.deepEqual(findSpaceList(text), [{ id: 7, name: 'trip', state: 'ready' }])
  assert.equal(findSpaceList('no bracket list here'), null)
  const result = { isError: false, content: [{ type: 'text', text: '[4 "甲" ready]' }], value: { stdout: { text: '[4 "甲" ready]' } } }
  assert.match(toolOutputText(result), /\[4 "甲" ready\]/)
  assert.equal(findSpaceList(toolOutputText(result))[0].name, '甲')
})

test('多个空间：当前还在且没关闭就不动，否则第一个 ready，再没有第一个 user_control', () => {
  const list = [
    { id: 7, name: 'trip', state: 'ready' },
    { id: 9, name: 'notes', state: 'user_control' },
  ]
  assert.deepEqual(chooseSpace(list, { id: 9, name: 'notes' }), { id: 9, name: 'notes' })
  assert.deepEqual(chooseSpace(list, { id: 99, name: 'other' }), { id: 7, name: 'trip' })
  assert.deepEqual(chooseSpace([{ id: 9, name: 'notes', state: 'user_control' }], { id: 1, name: 'old' }), { id: 9, name: 'notes' })
  assert.deepEqual(chooseSpace([{ id: 5, name: 'gone', state: 'finished' }, { id: 7, name: 'trip', state: 'ready' }], { id: 5, name: 'gone' }), { id: 7, name: 'trip' })
  assert.deepEqual(chooseSpace([{ id: 5, name: 'gone', state: 'finished' }], { id: 5, name: 'gone' }), { id: 5, name: 'gone' })
  assert.equal(chooseSpace([], { id: 5, name: 'gone' }), null)
})

test('命令输出里的首次设置和管理员提示能认出来', () => {
  assert.equal(classifyEgoOutput('Please complete the onboarding process in the ego window'), 'onboarding')
  assert.equal(classifyEgoOutput('ego lite closed the connection because ego-browser is running as administrator'), 'admin')
  assert.equal(classifyEgoOutput('all good'), null)
})


test('只解析真正执行的 ego-browser nodejs 段：同行 echo/普通字符串/注释里的调用不算', () => {
  const mixed = `echo "await useTaskSpace('甲')"; ego-browser nodejs -e "await useTaskSpace('乙')"`
  assert.equal(detectSpaceName(exec(mixed)), '乙')
  assert.deepEqual(analyzeSpaceCommand(exec(mixed)).names, ['乙'])
  assert.equal(detectSpaceName(exec(`echo "useTaskSpace('甲')" && echo ok`)), null)
  assert.equal(detectSpaceName(exec(`ego-browser nodejs -e "// await useTaskSpace('注释')\nconsole.log('useTaskSpace(\\'字符串\\')'); await useTaskSpace('真')"`)), '真')
  // 脚本里只认代码里的调用，不认普通字符串和注释。
  withTemp({
    'code.mjs': `// await useTaskSpace('注释')\nconst sample = "await useTaskSpace('字符串')"\nawait useTaskSpace('脚本真名')\n`,
  }, (dir) => {
    assert.equal(detectSpaceName(exec('ego-browser nodejs < code.mjs', { workdir: dir })), '脚本真名')
  })
  withTemp({
    'only-string.mjs': `const sample = "await useTaskSpace('字符串')"\n// await useTaskSpace('注释')\n`,
  }, (dir) => {
    assert.equal(detectSpaceName(exec('ego-browser nodejs < only-string.mjs', { workdir: dir })), null)
  })
})

test('管道直接接进 ego-browser nodejs 的内容才算：PowerShell here-string、cat 文件、echo', () => {
  const here = `@'\nconst NAME = "管道空间";\nawait useTaskSpace(NAME);\n'@ | ego-browser nodejs`
  assert.equal(detectSpaceName(exec(here)), '管道空间')
  const hereWithInnerQuotes = `@'\nawait useTaskSpace('单引号空间')\n'@ | ego-browser nodejs`
  assert.equal(detectSpaceName(exec(hereWithInnerQuotes)), '单引号空间')
  const doubleHere = `@"\nawait useTaskSpace("双引号空间")\n"@ | ego-browser nodejs`
  assert.equal(detectSpaceName(exec(doubleHere)), '双引号空间')
  withTemp({ 'piped.mjs': 'await useTaskSpace("猫文件空间")\n' }, (dir) => {
    assert.equal(detectSpaceName(exec('cat piped.mjs | ego-browser nodejs', { workdir: dir })), '猫文件空间')
    assert.equal(detectSpaceName(exec('Get-Content piped.mjs | ego-browser nodejs', { workdir: dir })), '猫文件空间')
  })
  assert.equal(detectSpaceName(exec(`echo "await useTaskSpace('回声空间')" | ego-browser nodejs`)), '回声空间')
  // 不接给 ego-browser 的 here-string / echo 不算。
  assert.equal(detectSpaceName(exec(`echo "await useTaskSpace('甲')"`)), null)
  assert.equal(detectSpaceName(exec(`@'\nawait useTaskSpace("甲")\n'@ | Out-Host`)), null)
})

test('命令前认出多个不同名字或参数是变量算不确定；重复同名只算一个', () => {
  const multi = analyzeSpaceCommand(exec(`ego-browser nodejs -e "await useTaskSpace('甲'); await useTaskSpace('乙')"`))
  assert.deepEqual(multi.names.sort(), ['乙', '甲'])
  assert.equal(multi.uncertain, true)
  assert.equal(detectSpaceName(exec(`ego-browser nodejs -e "await useTaskSpace('甲'); await useTaskSpace('乙')"`)), null)
  const dynamic = analyzeSpaceCommand(exec(`ego-browser nodejs -e "await useTaskSpace(NAME)"`))
  assert.equal(dynamic.uncertain, true)
  assert.equal(detectSpaceName(exec(`ego-browser nodejs -e "await useTaskSpace(NAME)"`)), null)
  assert.equal(detectSpaceName(exec(`ego-browser nodejs -e "await useTaskSpace('同名'); await taskSpace('同名')"`)), '同名')
})

test('多个空间时：只有一个活着的空间在本次命令名里就跟它；编号同名冲突按名字重新找', () => {
  const ready = (id, name) => ({ id, name, state: 'ready' })
  assert.deepEqual(chooseSpace([ready(7, '甲'), ready(9, '乙')], null, { names: ['乙'] }), { id: 9, name: '乙' })
  assert.deepEqual(chooseSpace([ready(7, '甲'), ready(9, '乙')], { id: 7, name: '甲' }, { names: ['乙'] }), { id: 9, name: '乙' })
  // 编号相同、名字不同：按名字重新找，不认旧编号。
  assert.deepEqual(
    chooseSpace([ready(7, '另一个'), ready(9, '原空间')], { id: 7, name: '原空间' }, { names: [] }),
    { id: 9, name: '原空间' },
  )
  assert.deepEqual(
    chooseSpace([ready(7, '另一个'), ready(9, '别的')], { id: 7, name: '原空间' }, { names: [] }),
    { id: 7, name: '另一个' },
  )
  // 当前还开着且编号名字都一致：多个活着且命令没指名时不动。
  assert.deepEqual(
    chooseSpace([ready(7, '原空间'), ready(9, '别的')], { id: 7, name: '原空间' }, { names: [] }),
    { id: 7, name: '原空间' },
  )
  // 只有一个是本次命令里出现过的（另一个活着但名字不同）。
  assert.deepEqual(
    chooseSpace([ready(7, '甲'), ready(9, '乙')], { id: 7, name: '甲' }, { names: ['乙'] }),
    { id: 9, name: '乙' },
  )
})

test('space.js 不再保留没人用的 shellWords 和 readReferencedScripts', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'space.js')
  const text = fs.readFileSync(file, 'utf8')
  assert.equal(/export\s+function\s+shellWords\b/.test(text), false)
  assert.equal(/export\s+function\s+readReferencedScripts\b/.test(text), false)
  assert.equal(text.includes('readReferencedScripts'), false)
  assert.equal(text.includes('shellWords'), false)
})

test('注释、普通字符串、模板文本里的假 import 不算；只认代码里的静态 import 字面量', () => {
  withTemp({ 'demo.mjs': 'await useTaskSpace("假导入空间")\n' }, (dir) => {
    const url = `file:///${path.join(dir, 'demo.mjs').replace(/\\/g, '/').replace(/^\//, '')}`
    const cases = [
      [`/* import('${url}') */\nawait useTaskSpace('真空间')`, '真空间'],
      [`// import('${url}')\nawait useTaskSpace('真空间')`, '真空间'],
      [`const s = "import('${url}')"\nawait useTaskSpace('真空间')`, '真空间'],
      [`const s = \`import('${url}')\`\nawait useTaskSpace('真空间')`, '真空间'],
      [`const s = "import('${url}')"\nconsole.log(s)`, null],
      [`const p = import('${url}' + '?x')`, null],
    ]
    for (let i = 0; i < cases.length; i += 1) {
      fs.writeFileSync(path.join(dir, `case${i}.mjs`), cases[i][0], 'utf8')
      assert.equal(detectSpaceName(exec(`ego-browser nodejs < case${i}.mjs`, { workdir: dir })), cases[i][1], `case${i}`)
    }
    fs.writeFileSync(path.join(dir, 'real.mjs'), `const p = import('${url}')\n`, 'utf8')
    assert.equal(detectSpaceName(exec('ego-browser nodejs < real.mjs', { workdir: dir })), '假导入空间')
  })
})

test('bash 双引号里的 \\" 按 bash 还原成引号；其他反斜杠照留不坏 Windows 路径', () => {
  assert.equal(detectSpaceName(exec(String.raw`ego-browser nodejs -e "await useTaskSpace(\"甲\")"`)), '甲')
  assert.equal(detectSpaceName(exec(String.raw`ego-browser nodejs -e "await useTaskSpace(\"带\\\"引号\\\"\")"`)), '带"引号"')
  assert.equal(directEgoBrowserCommand('ego-browser nodejs "C:\\dir\\run.mjs"'), 'ego-browser nodejs')
  assert.equal(detectSpaceName(exec(String.raw`ego-browser nodejs -e "const note='C:\\dir\\x'; await useTaskSpace('甲')"`)), '甲')
})

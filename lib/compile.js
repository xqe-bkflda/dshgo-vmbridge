// PocketNT Windows 持久编译会话：
//   - 启动后台编译器（bat + ps1），日志实时写 compile.log，退出码写 compile.status
//   - timeout 后回传最近 10 行日志，允许继续等待或关闭
//   - 关闭时先回传完整日志，再 taskkill 整棵进程树

import path from 'node:path'
import { COMPILER_TARGETS } from './compiler_targets.js'

export const COMPILER_PATHS = Object.fromEntries(
  Object.entries(COMPILER_TARGETS).map(([k, v]) => [k, v.check]),
)

const ZIG = COMPILER_PATHS.zig
const GO = COMPILER_PATHS.go
const RUST = COMPILER_PATHS.rust
const DOTNET = COMPILER_PATHS.dotnet
const JAVA = COMPILER_PATHS.java
const BUN = COMPILER_PATHS.bun
const DENO = COMPILER_PATHS.deno
const NODE = COMPILER_PATHS.node
const PYTHON = COMPILER_PATHS.python
const LLVM = COMPILER_PATHS['llvm-mingw']

export const COMPILERS = {
  c: { key: 'zig', label: 'Zig cc (C)', cmd: (s, o, e) => `"${ZIG}" cc -target aarch64-windows-gnu "${s}" -o "${o}"${e ? ' ' + e : ''}` },
  cpp: { key: 'zig', label: 'Zig c++ (C++)', cmd: (s, o, e) => `"${ZIG}" c++ -target aarch64-windows-gnu "${s}" -o "${o}"${e ? ' ' + e : ''}` },
  zig: { key: 'zig', label: 'Zig build-exe', cmd: (s, o, e) => `"${ZIG}" build-exe "${s}" -femit-bin="${o}" -target aarch64-windows-gnu${e ? ' ' + e : ''}` },
  go: { key: 'go', label: 'Go build', cmd: (s, o, e) => `"${GO}" build${e ? ' ' + e : ''} -o "${o}" "${s}"` },
  rs: { key: 'rust', label: 'Rustc', cmd: (s, o, e) => `"${RUST}" "${s}" -o "${o}"${e ? ' ' + e : ''}` },
  java: { key: 'java', label: 'Javac', cmd: (s, o, e) => `"${JAVA}" -d "${path.win32.dirname(o)}" "${s}"${e ? ' ' + e : ''}` },
  cs: { key: 'dotnet', label: 'C# (csc)', cmd: (s, o, e) => `"${DOTNET}" "C:\\Program Files\\dotnet\\sdk\\10.0.405\\Roslyn\\bincore\\csc.dll" /out:"${o}" "${s}"${e ? ' ' + e : ''}` },
  js: { key: 'bun', label: 'Bun build --compile', cmd: (s, o, e) => `"${BUN}" build --compile "${s}" --outfile "${o}"${e ? ' ' + e : ''}` },
  ts: { key: 'bun', label: 'Bun build --compile (TS)', cmd: (s, o, e) => `"${BUN}" build --compile "${s}" --outfile "${o}"${e ? ' ' + e : ''}` },
  m: { key: 'llvm-mingw', label: 'LLVM-MinGW Clang (ObjC)', cmd: (s, o, e) => `"${LLVM}" -target aarch64-w64-windows-gnu "${s}" -o "${o}"${e ? ' ' + e : ''}` },
  f90: { key: 'llvm-mingw', label: 'LLVM-MinGW GFortran', cmd: (s, o, e) => `"${path.win32.join(path.win32.dirname(LLVM), 'gfortran.exe')}" "${s}" -o "${o}"${e ? ' ' + e : ''}` },
}

export const LANG_BY_EXT = {
  c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', zig: 'zig',
  go: 'go', rs: 'rust', java: 'java', cs: 'cs', js: 'js', mjs: 'js', ts: 'ts',
  m: 'm', mm: 'm', f90: 'f90', f: 'f90', for: 'f90',
}

export const SESSION_DIR = 'D:\\PocketNT\\zig'
const SESSION_FILE = `${SESSION_DIR}\\compile.session.json`
const LOG_FILE = `${SESSION_DIR}\\compile.log`
  const STATUS_FILE = `${SESSION_DIR}\\compile.status`
  const BAT_FILE = `${SESSION_DIR}\\compile_run.bat`
  const WORKER_FILE = `${SESSION_DIR}\\compile_worker.ps1`

const WORKER_PS1 = `$p = Start-Process -FilePath '${BAT_FILE}' -PassThru -WindowStyle Hidden\n$p.WaitForExit()\n`

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function fsRead(api, p, max = 262144) {
  return api(`/fs?op=read&path=${encodeURIComponent(p)}&offset=0&len=${max}`, { timeoutMs: 10000 })
}

function fsWrite(api, p, text) {
  return api(`/fs?op=write&path=${encodeURIComponent(p)}`, { method: 'POST', body: Buffer.from(String(text), 'utf8'), timeoutMs: 10000 })
}

async function readLog(api, session) {
  const r = await fsRead(api, (session && session.logFile) || LOG_FILE, 262144)
  return r.ok ? r.body.toString('utf8').replace(/\r\n/g, '\n') : ''
}

function lastLines(text, n = 10) {
  const lines = String(text || '').trimEnd().split('\n')
  return lines.slice(-n).join('\n')
}

async function readSession(api) {
  const r = await fsRead(api, SESSION_FILE, 65536)
  if (!r.ok) return null
  try { return JSON.parse(r.body.toString('utf8')) } catch { return null }
}

async function readStatus(api, session) {
  const r = await fsRead(api, (session && session.statusFile) || STATUS_FILE, 1024)
  if (!r.ok) return null
  const s = r.body.toString('utf8').trim()
  return /^-?\d+$/.test(s) ? Number(s) : s || null
}

async function pidAlive(execTool, pid) {
  if (!pid) return false
  const r = await execTool.execute({ cmd: `tasklist /FI "PID eq ${pid}" /NH`, timeout: 15 })
  return !!(r.ok && String(r.out || '').includes(String(pid)))
}

async function killSession(execTool, pid) {
  if (!pid) return
  await execTool.execute({ cmd: `taskkill /PID ${pid} /T /F`, timeout: 20 })
}

async function waitFinish(api, execTool, session, timeoutSec) {
  const deadline = Date.now() + Math.max(1, Math.min(600, timeoutSec)) * 1000
  for (;;) {
    const code = await readStatus(api, session)
    if (code !== null) return { finished: true, code }
    const alive = await pidAlive(execTool, session.pid)
    if (!alive) {
      const c = await readStatus(api, session)
      return { finished: true, code: c }
    }
    if (Date.now() >= deadline) return { finished: false, code: null }
    await sleep(1000)
  }
}

function finishResult(session, code, log, echo) {
  const ok = code === 0
  const lines = [
    `Compiler: ${session.compiler}`,
    `${ok ? 'Built' : 'Build failed'}: ${session.exe}`,
    `Exit code: ${code}`,
  ]
  if (ok && echo && log.trim()) lines.push(`Build log:\n${log.trim()}`)
  if (!ok) lines.push(`Build log (last 10 lines):\n${lastLines(log, 10) || '(no output)'}`)
  return {
    ok,
    out: lines.join('\n'),
    exe: session.exe,
    compiler: session.compiler,
    code,
    log: (!ok || echo) ? log : undefined,
    done: true,
  }
}

function pendingResult(session, log) {
  const tail = lastLines(log, 10) || '(no output yet)'
  return {
    ok: false,
    pending: true,
    out: `Compilation in progress (PID ${session.pid}, ${session.compiler})\nLast 10 lines:\n${tail}\n\nTo keep waiting: continue=true, timeout=xxx (max 600)\nTo stop and get the full log: continue=close`,
    tail10: tail,
    pid: session.pid,
    exe: session.exe,
    compiler: session.compiler,
  }
}

export function createCompileTool(ctx, defineTool, api, execTool, objSchema, render) {
  ctx.tools.register(defineTool({
    name: 'vm_windows_compile',
    description: 'Compile source code in PocketNT Windows into an exe (persistent background build). Language is inferred from the extension or passed explicitly: c/cpp/zig (Zig), go, rs (Rust), java (Javac), cs (C#), js/ts (Bun), m (ObjC), f90 (LLVM-MinGW). On timeout, returns the last 10 log lines; pass continue=true to keep waiting, or continue=close to return the full log and stop the compiler. If the compiler is missing, tells you which vm_windows_deploy target to install.',
    parameters: {
      language: { type: 'string', description: 'Language: c | cpp | zig | go | rs | java | cs | js | ts | m | f90 (inferred from extension if omitted)', enum: Object.keys(COMPILERS) },
      src: { type: 'string', description: 'Windows source file path, e.g. D:\\PocketNT\\zig\\hello.c' },
      out: { type: 'string', description: 'Output path (optional; defaults to the source basename with .exe in the same directory; .class for java)' },
      args: { type: 'string', description: 'Extra compiler arguments (optional)' },
      timeout: { type: 'number', description: 'Seconds to wait, default 120, max 600' },
      echo: { type: 'boolean', description: 'Return the full build log on success too (failures and timeouts always include the log)' },
      continue: { type: 'string', description: 'true = keep waiting for the previous compilation; close = return the full log and stop the compiler (in a new task, stops the current compilation)' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 600000,
    execute: async (a) => {
      const cont = String(a.continue ?? '').trim().toLowerCase()
      const isClose = cont === 'close' || cont === 'stop' || cont === 'false'
      const isContinue = cont === 'true' || cont === 'continue' || cont === '1'
      const prev = await readSession(api)
      const timeout = Math.max(1, Math.min(600, Number(a.timeout) || 120))

      // 关闭编译：先回传完整日志，再杀掉编译器进程树
      if (isClose) {
        if (!prev) return { ok: false, error: 'No active compilation' }
        const log = await readLog(api, prev)
        const alive = await pidAlive(execTool, prev.pid)
        if (alive) await killSession(execTool, prev.pid)
        return {
          ok: true,
          closed: true,
          out: `Build stopped (PID ${prev.pid}, ${prev.compiler})\nFull build log:\n${log.trim() || '(no output)'}`,
          log,
          tail10: lastLines(log, 10),
          exe: prev.exe,
          compiler: prev.compiler,
          code: 130,
        }
      }

      // 继续编译：等待上一次会话，不重启
      if (isContinue) {
        if (!prev) return { ok: false, error: 'No compilation to continue; start one first' }
        const w = await waitFinish(api, execTool, prev, timeout)
        const log = await readLog(api, prev)
        if (w.finished) return finishResult(prev, w.code, log, a.echo)
        return pendingResult(prev, log)
      }

      // 新任务：先确认编译器已安装
      const src = String(a.src || '').trim()
      if (!src) return { ok: false, error: 'Missing source file path (src)' }
      const ext = path.extname(src.replace(/\\/g, '/')).toLowerCase().slice(1)
      const lang = String(a.language || LANG_BY_EXT[ext] || 'c').toLowerCase()
      const spec = COMPILERS[lang]
      if (!spec) return { ok: false, error: `Unsupported language: ${lang} (supported: ${Object.keys(COMPILERS).join(' / ')})` }
      const probe = await execTool.execute({ cmd: `if exist "${COMPILER_PATHS[spec.key]}" echo YES`, timeout: 15 })
      if (!(probe.ok && /YES/i.test(probe.out || ''))) {
        return {
          ok: false,
          error: 'Compiler not installed',
          hint: `Compiler not installed; run vm_windows_deploy target=${spec.key} (${COMPILER_TARGETS[spec.key]?.label || spec.key}).`,
          target: spec.key,
        }
      }

      // 新任务若已有编译进程在跑，先结束它（避免并发冲突）
      if (prev && await pidAlive(execTool, prev.pid)) await killSession(execTool, prev.pid)

      const out = String(a.out || '').trim() || (
        lang === 'java'
          ? src.replace(/\.[^.\\]+$/, '') + '.class'
          : src.replace(/\.[^.\\]+$/, '') + '.exe'
      )
      const extra = String(a.args || '').trim().replace(/[\r\n]+/g, ' ')
      const cmd = spec.cmd(src, out, extra)
      const session = {
        pid: 0, src, out, exe: out, language: lang, compiler: spec.label,
        cmd, started: new Date().toISOString(),
      }

      // 写 bat / ps1 / session，启动后台进程
      const stamp = String(Date.now())
      const statusFile = `${SESSION_DIR}\\compile.${stamp}.status`
      const logFile = `${SESSION_DIR}\\compile.${stamp}.log`
      const bat = [
        '@echo off',
        'set ZIG_GLOBAL_CACHE_DIR=D:\\PocketNT\\zig-cache',
        `(${cmd}) > "${logFile}" 2>&1`,
        'echo %ERRORLEVEL% > "' + statusFile + '"',
        '',
      ].join('\r\n')
      for (const [p, text] of [[BAT_FILE, bat], [WORKER_FILE, WORKER_PS1], [SESSION_FILE, JSON.stringify(session, null, 2)]]) {
        const r = await fsWrite(api, p, text)
        if (!r.ok) return { ok: false, error: `Failed to write build script: ${p} (${r.error || r.status})` }
      }
      session.statusFile = statusFile
      session.logFile = logFile
      // 单进程隐藏启动 cmd /c bat：PID 就是 bat 进程，taskkill /PID /T /F 能连编译器子进程一起结束。
      const startCmd = `powershell -NoProfile -Command "$p=Start-Process -FilePath 'C:\\Windows\\System32\\cmd.exe' -ArgumentList '/c','${BAT_FILE}' -PassThru -WindowStyle Hidden; Write-Output $p.Id"`
      const s = await execTool.execute({ cmd: startCmd, timeout: 30 })
      const pid = Number((s.out || '').match(/(\d+)/)?.[1] || 0)
      if (!pid) return { ok: false, error: `Failed to start build: ${s.error || s.out || 'no PID returned'}` }
      session.pid = pid
      await fsWrite(api, SESSION_FILE, JSON.stringify(session, null, 2))

      const w = await waitFinish(api, execTool, session, timeout)
      const log = await readLog(api, session)
      if (w.finished) return finishResult(session, w.code, log, a.echo)
      return pendingResult(session, log)
    },
  }))
}

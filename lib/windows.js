// PocketNT 投屏（pntview）：状态、部署、截图、输入、文件、命令、端口与密钥。
//
// 链路：
//   [插件（DSH 引擎，Node）] --HTTP--> 127.0.0.1:<port>（pntview.exe 在 PocketNT 的 Windows 侧监听）
//   pntview.exe 用 GetDC(NULL)+BitBlt 抓屏，经 ws2_32 -> AFD -> 宿主 Linux socket 开 HTTP。
//
// 端口和密钥：D:\PocketNT\pntview.conf（手机里是 /sdcard/PocketNT/pntview.conf），
// pntview.exe 启动时读取；插件每次请求前也会读同一份文件，所以 AI 直接改文件也能生效。

import fs from 'node:fs'
import { loadState, saveState } from './state.js'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { createLan } from './lan.js'
import { COMPILER_TARGETS } from './compiler_targets.js'
import { createCompileTool } from './compile.js'

export const name = 'vmbridge-windows'
export const inject = ['tools']

import { PLUGIN_DIR as DIR, PHONE_DIR, IMAGE_DIR, DOWNLOAD_DIR, OUT_DIR, TMP_DIR } from './paths.js'
const ASSETS = path.join(DIR, 'assets')
const STATE = path.join(DIR, '.state.json')
const STARTUP_DIR = path.join(PHONE_DIR, 'startup')
const CONF = path.join(PHONE_DIR, 'pntview.conf')
const DEFAULT_PORT = 8590

function randKey() {
  const bytes = [...Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16))]
  return bytes.join('')
}

function parseConf(text) {
  const out = {}
  const lines = String(text || '').split(/\r?\n/)
  // 裸数字也当端口
  if (/^\s*\d+\s*$/.test(lines.join('').trim()) && !lines.some((l) => l.includes('='))) {
    const p = parseInt(text.trim(), 10)
    if (p > 0 && p < 65536) out.port = p
    return out
  }
  for (const line of lines) {
    const i = line.indexOf('=')
    if (i < 0) continue
    const k = line.slice(0, i).trim()
    const v = line.slice(i + 1).trim()
    if (k === 'port') { const n = parseInt(v, 10); if (n > 0 && n < 65536) out.port = n }
    else if (k === 'key') out.key = v
    else if (k === 'fps') { const n = parseInt(v, 10); if (n > 0 && n <= 60) out.fps = n }
    else if (k === 'quality' || k === 'q') { const n = parseInt(v, 10); if (n > 0 && n <= 95) out.quality = n }
    else if (k === 'maxwidth' || k === 'maxw') { const n = parseInt(v, 10); if (n >= 0) out.maxwidth = n }
    else if (k === 'host') out.host = v
  }
  return out
}

function readConf() {
  try { return parseConf(fs.readFileSync(CONF, 'utf8')) } catch { return {} }
}

function writeConf(patch) {
  const cur = readConf()
  const next = { ...cur }
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || v === null || v === '') delete next[k]
    else next[k] = v
  }
  const lines = [
    `port=${next.port || DEFAULT_PORT}`,
    `key=${next.key || ''}`,
    `fps=${next.fps || 10}`,
    `quality=${next.quality || 60}`,
    `maxwidth=${next.maxwidth ?? 960}`,
    `host=${next.host || '0.0.0.0'}`,
  ]
  fs.mkdirSync(path.dirname(CONF), { recursive: true })
  fs.writeFileSync(CONF, lines.join('\n') + '\n')
  return next
}

// ---------------------------------------------------------------- HTTP to pntview

function httpGet(url, key, timeoutMs = 4000, method = 'GET', body = null) {
  return new Promise((resolve) => {
    let done = false
    const fin = (r) => { if (done) return; done = true; resolve(r) }
    try {
      const u = new URL(url)
      const hasBody = method !== 'GET' && method !== 'HEAD'
      const req = http.request({
        hostname: u.hostname, port: u.port, path: u.pathname + u.search, method,
        agent: false,
        headers: {
          'X-Pnt-Key': key || '',
          Connection: 'close',
          ...(hasBody ? { 'Content-Length': body ? Buffer.byteLength(body) : 0 } : {}),
        },
      }, (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => fin({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: Buffer.concat(chunks) }))
        res.on('error', (e) => fin({ ok: false, error: String(e?.message || e) }))
      })
      req.setTimeout(timeoutMs, () => { req.destroy(); fin({ ok: false, error: 'timeout' }) })
      req.on('error', (e) => fin({ ok: false, error: String(e?.code || e?.message || e) }))
      if (body) req.write(body)
      req.end()
    } catch (e) {
      fin({ ok: false, error: String(e?.message || e) })
    }
  })
}

let confCache = { port: DEFAULT_PORT, key: '' }
function refreshConf() {
  const c = readConf()
  confCache = c
  return c
}

// 连接地址：默认本机 127.0.0.1；跨机（电脑上的 DSH 控手机）用 state.winHost 或环境变量。
function winHost() {
  const st = loadState()
  const h = String(process.env.VMBRIDGE_WIN_HOST || st.winHost || '').trim()
  return h || '127.0.0.1'
}

function baseUrl() {
  const c = refreshConf()
  const port = c.port || (loadState().port) || DEFAULT_PORT
  return `http://${winHost()}:${port}`
}

async function api(pathAndQuery, options = {}) {
  const c = refreshConf()
  const base = `http://${winHost()}:${c.port || loadState().port || DEFAULT_PORT}`
  const r = await httpGet(base + pathAndQuery, c.key || loadState().key || '', options.timeoutMs || 5000, options.method || 'GET', options.body ?? null)
  if (r.ok) return r
  let extra = ''
  try {
    const j = JSON.parse(r.body.toString('utf8'))
    if (j && j.error) extra = j.error
  } catch {}
  let e = r.error || `HTTP ${r.status}`
  if (r.status === 401) e = '鉴权失败：密钥与 pntview.exe 不一致（检查 D:\\PocketNT\\pntview.conf）'
  return { ...r, error: extra || e }
}

async function getStatus() {
  const r = await api('/status')
  if (!r.ok) return { ok: false, error: r.error }
  try { return { ok: true, ...JSON.parse(r.body.toString('utf8')) } } catch { return { ok: false, error: 'bad json' } }
}

function inputQuery(params) {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&')
}

async function sendInput(params) {
  const r = await api(`/input?${inputQuery(params)}`)
  return { ok: r.ok, status: r.status, error: r.error }
}

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

// Report whether pntview answers, and how stale its heartbeat file is.
// (While the HTTP port is hung, the plugin has no other channel into Windows:
// pntwatch.exe in D:\\PocketNT\\startup does the actual killing and restarting.)
async function reviveIfHanging() {
  const hb = path.join(PHONE_DIR, 'pntview.conf.hb')
  let ageMs = null
  try { ageMs = Date.now() - fs.statSync(hb).mtimeMs } catch {}
  const st = await getStatus()
  if (st.ok) return { ok: true, alive: true, ageMs }
  const stale = ageMs !== null && ageMs > 15000
  const note = ageMs === null
    ? '没看到心跳文件 pntview.conf.hb（新版本 pntview 才会写）'
    : stale ? `心跳已停 ${Math.round(ageMs / 1000)} 秒，pntwatch 应会重启它` : `心跳还在（${Math.round(ageMs / 1000)} 秒前），可能只是刚才忙`
  return { ok: false, alive: false, ageMs, retry: !stale, error: `端口没有响应；${note}` }
}

async function snapTo(file) {
  const r = await api('/snap.jpg', { timeoutMs: 8000 })
  if (!r.ok || !r.body || !r.body.length) return { ok: false, error: r.error || `HTTP ${r.status}` }
  const dest = file || path.join(OUT_DIR, `snap-${stamp()}.jpg`)
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.writeFileSync(dest, r.body)
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
  let w = 0, h = 0
  try {
    const b = r.body
    for (let i = 0; i + 9 < b.length;) {
      if (b[i] !== 0xFF) { i++; continue }
      const m = b[i + 1]
      if (m >= 0xC0 && m <= 0xC3) { h = b.readUInt16BE(i + 5); w = b.readUInt16BE(i + 7); break }
      if (m >= 0xD0 && m <= 0xD9) { i += 2; continue }
      i += 2 + b.readUInt16BE(i + 2)
    }
  } catch {}
  return { ok: true, local: dest, bytes: r.body.length, w, h }
}

// Change live capture settings on the running pntview.exe (/config) and persist to conf.
async function applyConfig(patch) {
  const qs = Object.entries(patch).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&')
  if (!qs) return { ok: true }
  const r = await api(`/config?${qs}`, { timeoutMs: 4000 })
  return { ok: r.ok, error: r.error, body: r.body ? r.body.toString('utf8') : '' }
}

// ---------------------------------------------------------------- deployment

function filesInfo() {
  const list = []
  for (const [label, p] of [
    ['pntview.exe', path.join(PHONE_DIR, 'pntview.exe')],
    ['startup/pntview.exe', path.join(STARTUP_DIR, 'pntview.exe')],
    ['pntwatch.exe', path.join(PHONE_DIR, 'pntwatch.exe')],
    ['startup/pntwatch.exe', path.join(STARTUP_DIR, 'pntwatch.exe')],
    ['pntview.conf.hb', path.join(PHONE_DIR, 'pntview.conf.hb')],
    ['pntview.conf', CONF],
  ]) {
    try {
      const s = fs.statSync(p)
      list.push({ label, path: p, bytes: s.size, mtime: s.mtime.toISOString() })
    } catch {
      list.push({ label, path: p, missing: true })
    }
  }
  return list
}

function deployPntview() {
  const out = []
  try {
    fs.mkdirSync(PHONE_DIR, { recursive: true })
    for (const src of ['pntview.exe', 'pntwatch.exe']) {
      const from = path.join(ASSETS, src)
      if (!fs.existsSync(from)) { out.push(`缺资源 ${src}`); continue }
      const dst = path.join(PHONE_DIR, src)
      fs.copyFileSync(from, dst)
      out.push(`${dst} (${fs.statSync(dst).size} B)`)
    }
    // 清掉旧的 pntshell-new.exe（用户要求不再部署它）
    const stale = path.join(PHONE_DIR, 'pntshell-new.exe')
    if (fs.existsSync(stale)) {
      try { fs.unlinkSync(stale); out.push(`已删除旧文件 ${stale}`) } catch {}
    }
    // 没有配置就按当前端口写一份
    if (!fs.existsSync(CONF)) {
      const c = loadState()
      writeConf({ port: c.port || DEFAULT_PORT, key: c.key || '', fps: 10, quality: 60, maxwidth: 960 })
      out.push(`创建 ${CONF}`)
    }
    return { ok: true, copied: out }
  } catch (e) {
    return { ok: false, error: String(e?.message || e), copied: out }
  }
}

// ---------------------------------------------------------------- background jobs

const JOBS_DIR = path.join(TMP_DIR, 'jobs')
const WORKER = path.join(DIR, 'lib', 'dl_worker.mjs')
const BROWSER_URL = 'https://www.palemoon.org/download.php?mirror=eu&bits=64&type=7z'
const VLC_LIST_URL = 'https://get.videolan.org/vlc/last/winarm64/'

function ensureJobsDir() {
  try { fs.mkdirSync(JOBS_DIR, { recursive: true }) } catch {}
}

function listJobs() {
  ensureJobsDir()
  const out = []
  try {
    for (const f of fs.readdirSync(JOBS_DIR)) {
      if (!f.endsWith('.json')) continue
      try { out.push(JSON.parse(fs.readFileSync(path.join(JOBS_DIR, f), 'utf8'))) } catch {}
    }
  } catch {}
  out.sort((a, b) => String(b.started || '').localeCompare(String(a.started || '')))
  return out
}

function jobText(j) {
  if (String(j.id || '').startsWith('vm-')) return vmJobText(j)
  const lines = [
    `任务 ${j.id}  ${j.kind}  [${j.phase || '?'}]`,
    j.message || '',
    typeof j.percent === 'number' && j.percent > 0 ? `进度 ${j.percent}%` : '',
    j.total ? `${(j.bytes / 1048576).toFixed(1)} / ${(j.total / 1048576).toFixed(1)} MB` : '',
    j.speed ? `${(j.speed / 1048576).toFixed(2)} MB/s` : '',
    j.error ? `错误：${j.error}` : '',
  ].filter(Boolean)
  return lines.join('\n')
}

function startJob(kind, opts = {}) {
  ensureJobsDir()
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const jobFile = path.join(JOBS_DIR, `${id}.json`)
  const logFile = path.join(JOBS_DIR, `${id}.log`)
  const st = {
    id, kind,
    url: opts.url || '',
    dest: opts.dest || '',
    phase: 'starting',
    percent: 0,
    bytes: 0,
    total: 0,
    speed: 0,
    message: '已排队，启动后台任务…',
    error: '',
    started: new Date().toISOString(),
    updated: new Date().toISOString(),
    pid: 0,
  }
  try { fs.writeFileSync(jobFile, JSON.stringify(st, null, 2)) } catch (e) {
    return { ok: false, error: `写任务文件失败：${e?.message || e}` }
  }
  try {
    const child = spawn(process.execPath, [WORKER, jobFile, logFile], {
      detached: true, stdio: 'ignore', cwd: DIR,
    })
    child.unref()
    return { ok: true, job: st, jobFile }
  } catch (e) {
    return { ok: false, error: `启动后台任务失败：${e?.message || e}`, job: st }
  }
}

// ---------------------------------------------------------------- VM setup (APK + Windows image)

const IMG_DIR = IMAGE_DIR

function scanFiles(dir, re) {
  const out = []
  try {
    for (const f of fs.readdirSync(dir)) {
      if (re.test(f)) {
        try { out.push(path.join(dir, f) + ` (${(fs.statSync(path.join(dir, f)).size / 1048576).toFixed(1)} MB)`) } catch { out.push(path.join(dir, f)) }
      }
    }
  } catch {}
  return out
}
function findApkFiles() { return scanFiles(DOWNLOAD_DIR, /^PocketNT.*\.apk$/i) }
function findImageFiles() { return scanFiles(IMG_DIR, /\.(esd|vhdx|img)$/i) }
const VM_WORKER = path.join(DIR, 'lib', 'vm_worker.mjs')

function startVmJob(opts) {
  ensureJobsDir()
  const id = `vm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const jobFile = path.join(JOBS_DIR, `${id}.json`)
  const logFile = path.join(JOBS_DIR, `${id}.log`)
  const st = {
    id,
    kind: opts.kind || 'all',
    apkDestDir: opts.apkDestDir || DOWNLOAD_DIR,
    imageDestDir: opts.imageDestDir || IMG_DIR,
    threads: opts.threads || 32,
    phase: 'starting',
    percent: 0,
    bytes: 0,
    total: 0,
    speed: 0,
    message: '已排队，启动后台任务…',
    error: '',
    started: new Date().toISOString(),
    updated: new Date().toISOString(),
    pid: 0,
  }
  try { fs.writeFileSync(jobFile, JSON.stringify(st, null, 2)) } catch (e) {
    return { ok: false, error: `写任务文件失败：${e?.message || e}` }
  }
  try {
    const child = spawn(process.execPath, [VM_WORKER, jobFile, logFile], { detached: true, stdio: 'ignore', cwd: DIR })
    child.unref()
    return { ok: true, job: st, jobFile }
  } catch (e) {
    return { ok: false, error: `启动后台任务失败：${e?.message || e}`, job: st }
  }
}

function fmtMB(n) { return ((Number(n) || 0) / 1048576).toFixed(1) }

function vmJobText(j) {
  const parts = []
  if (j.kind === 'apk' || j.kind === 'all') {
    if (j.apkDone) parts.push(`APK ✓ ${j.apkPath}`)
    else if (j.apkTotal) parts.push(`APK ${fmtMB(j.apkBytes)} / ${fmtMB(j.apkTotal)} MB（${j.apkPercent || 0}%）`)
    else if (j.apkResolving) parts.push('APK：解析最新版本…')
  }
  if (j.kind === 'image' || j.kind === 'all') {
    if (j.imageDone) parts.push(`Windows 镜像 ✓ ${j.imagePath}`)
    else if (j.imageTotal) parts.push(`Windows 镜像 ${fmtMB(j.imageBytes)} / ${fmtMB(j.imageTotal)} MB（${j.imagePercent || 0}%）`)
    else if (j.imageResolving) parts.push('Windows 镜像：解析最新版本…')
  }
  return parts.join('；')
}

function vmJobStatusText(j, kind) {
  if (kind === 'apk') {
    const lines = [`APK 任务 ${j.id} [${j.phase}] ${j.message || ''}`]
    if (j.apkVersion) lines.push(`最新版本：${j.apkVersion}`)
    if (j.apkTotal) lines.push(`APK：${fmtMB(j.apkBytes)} / ${fmtMB(j.apkTotal)} MB（${j.apkPercent || 0}%）${j.apkDone ? ' ✓' : ''}${j.apkSpeed ? `，${(j.apkSpeed / 1048576).toFixed(2)} MB/s` : ''}`)
    if (j.error) lines.push(`错误：${j.error}`)
    if (j.apkDone) lines.push(`APK 已就绪：${j.apkPath}（可让用户点开安装）`)
    return lines.join('\n')
  }
  const lines = [`Windows 镜像任务 ${j.id} [${j.phase}] ${j.message || ''}`]
  if (j.apkVersion) lines.push(`对应版本：${j.apkVersion}`)
  if (j.imageVersion) lines.push(`镜像版本：${j.imageVersion}`)
  if (j.imageTotal) lines.push(`Windows 镜像：${fmtMB(j.imageBytes)} / ${fmtMB(j.imageTotal)} MB（${j.imagePercent || 0}%）${j.imageDone ? ' ✓' : ''}${j.imageSpeed ? `，${(j.imageSpeed / 1048576).toFixed(2)} MB/s` : ''}`)
  if (j.error) lines.push(`错误：${j.error}`)
  if (j.imageDone) lines.push(`镜像已就绪：${j.imagePath}`)
  return lines.join('\n')
}

function cancelVmJob(id, kind) {
  const jobs = listJobs().filter((j) => String(j.id || '').startsWith('vm-') && (!kind || j.kind === kind))
  const targets = id ? jobs.filter((j) => j.id === id) : jobs.filter((j) => !['done', 'error', 'cancelled'].includes(j.phase))
  const out = []
  for (const j of targets) {
    try {
      const jobFile = path.join(JOBS_DIR, `${j.id}.json`)
      const cur = JSON.parse(fs.readFileSync(jobFile, 'utf8'))
      cur.phase = 'cancelled'
      cur.cancel = true
      cur.message = '已中断'
      cur.updated = new Date().toISOString()
      fs.writeFileSync(jobFile, JSON.stringify(cur, null, 2))
      if (cur.pid) {
        try { process.kill(-cur.pid, 'SIGTERM') } catch { try { process.kill(cur.pid, 'SIGTERM') } catch {} }
      }
      // Remove only the files of the kind being cancelled, so cancelling one download
      // leaves the other one (and its completed file) intact.
      const files = []
      if (!kind || kind === 'apk') files.push(cur.apkPath, cur.apkDest)
      if (!kind || kind === 'image') files.push(cur.imagePath, cur.imageDest)
      for (const p of files) {
        if (!p) continue
        for (const f of [p, `${p}.part`]) { try { if (fs.existsSync(f)) fs.unlinkSync(f) } catch {} }
        try { fs.rmSync(`${p}.parts`, { recursive: true, force: true }) } catch {}
      }
      out.push(`已中断 ${j.id} 并删除未完成的文件`)
    } catch (e) { out.push(`中断 ${j.id} 失败：${e?.message || e}`) }
  }
  return out
}

function deployTarget(target) {
  const t = String(target || '').toLowerCase()
  if (!t || t === 'pntview' || t === 'view') return deployPntview()
  if (t === '7zip' || t === '7z') return startJob('7zip', {})
  if (COMPILER_TARGETS[t]) {
    const spec = COMPILER_TARGETS[t]
    const jobs = listJobs()
    const running = jobs.find((j) => j.kind === t && !['done', 'error', 'cancelled'].includes(j.phase))
    if (running) return { ok: true, job: running }
    return startJob(t, { ...spec, compilerKind: spec.kind, kind: t, url: spec.url, dest: spec.dest })
  }
  if (t === 'browser' || t === 'palemoon') {
    return startJob('browser', { url: BROWSER_URL, dest: path.join(PHONE_DIR, 'downloads', 'palemoon-win64.7z') })
  }
  if (t === 'vlc' || t === 'videolan') return startJob('vlc', {})
  return { ok: false, error: `不认识的 target：${target}（可用 pntview / 7zip / ${Object.keys(COMPILER_TARGETS).join(' / ')} / browser / vlc / status）` }
}

// ---------------------------------------------------------------- input (cua-style)

const VK = {
  enter: 0x0D, return: 0x0D, esc: 0x1B, escape: 0x1B, tab: 0x09, space: 0x20, ' ': 0x20,
  backspace: 0x08, bksp: 0x08, delete: 0x2E, del: 0x2E, insert: 0x2D, ins: 0x2D,
  home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22, up: 0x26, down: 0x28, left: 0x25, right: 0x27,
  arrowup: 0x26, arrowdown: 0x28, arrowleft: 0x25, arrowright: 0x27,
  ctrl: 0x11, control: 0x11, shift: 0x10, alt: 0x12, win: 0x5B, command: 0x5B, meta: 0x5B,
  capslock: 0x14, printscreen: 0x2C, pause: 0x13, menu: 0x5D, apps: 0x5D,
  '+' : 0xBB, '=': 0xBB, '-': 0xBD, '_': 0xBD, ',': 0xBC, '<': 0xBC, '.': 0xBE, '>': 0xBE,
  '/': 0xBF, '?': 0xBF, ';': 0xBA, ':': 0xBA, "'": 0xDE, '"': 0xDE, '[': 0xDB, '{': 0xDB,
  ']': 0xDD, '}': 0xDD, '\\': 0xDC, '|': 0xDC, '`': 0xC0, '~': 0xC0, '*': 0x6A,
}
for (let i = 1; i <= 24; i++) VK[`f${i}`] = 0x6F + i
for (let i = 0; i < 10; i++) VK[String(i)] = 0x30 + i
for (let i = 0; i < 26; i++) VK[String.fromCharCode(97 + i)] = 0x41 + i

function vkOf(name) {
  if (typeof name === 'number') return name
  const n = String(name || '').trim().toLowerCase()
  if (!n) return 0
  if (VK[n] !== undefined) return VK[n]
  if (/^0x[0-9a-f]+$/i.test(n)) return parseInt(n, 16)
  if (/^\d+$/.test(n)) return parseInt(n, 10)
  return 0
}

const BTN = { left: 0, l: 0, '0': 0, right: 1, r: 1, '1': 1, middle: 2, m: 2, '2': 2 }

function normalizeMods(mods) {
  if (!mods) return []
  if (typeof mods === 'string') return mods.split(/[,+\s]+/).filter(Boolean)
  return Array.isArray(mods) ? mods : []
}

async function keyDownUp(vk, prevMods) {
  const list = []
  for (const m of prevMods) list.push({ vk: vkOf(m), down: 1 })
  list.push({ vk, down: 1 })
  list.push({ vk, down: 0 })
  for (const m of prevMods.slice().reverse()) list.push({ vk: vkOf(m), down: 0 })
  for (const item of list) {
    if (!item.vk) return { ok: false, error: `不认识的按键/修饰键` }
    const r = await sendInput({ type: 'key', vk: item.vk, down: item.down })
    if (!r.ok) return r
  }
  return { ok: true }
}

// ---------------------------------------------------------------- tools

const objSchema = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    out: { type: 'string' },
    err: { type: 'string' },
    error: { type: 'string' },
  },
  additionalProperties: true,
}

function render(args, v) {
  const parts = []
  if (v && v.error) parts.push('✗ ' + v.error)
  if (v && v.screen) parts.push(String(v.screen))
  for (const k of ['out', 'err', 'detail', 'hint', 'local', 'note']) {
    const x = v && v[k]
    if (x === undefined || x === null || x === '') continue
    parts.push(typeof x === 'string' ? x : JSON.stringify(x, null, 1))
  }
  if (!parts.length) parts.push(JSON.stringify(v, null, 1))
  return [{ type: 'text', text: parts.join('\n').slice(0, 8000) }]
}

function makeTools(ctx, defineTool, lan) {
  let execTool = null
  const reg = (t) => { if (t && t.name === 'vm_windows_exec') execTool = t; ctx.tools.register(t) }

  reg(defineTool({
    name: 'vm_windows_status',
    description: '查看 PocketNT 投屏 pntview 的状态：是否在监听、屏幕/输出分辨率、帧号、端口、用户、系统、管理员等；配置在 D:\\PocketNT\\pntview.conf。第一次用 vm_windows_* 前先调它。',
    parameters: {},
    output: { schema: objSchema, render },
    timeoutMs: 30000,
    execute: async () => {
      const s = await getStatus()
      const files = filesInfo()
      const running = !!s.ok
      const conf = readConf()
      const li = lan.info()
      const lanInfo = { running: li.running, port: li.port, address: li.address, key: li.key }
      const out = {
        ok: true,
        running,
        base: baseUrl(),
        conf: CONF,
        port: conf.port || 8590,
        has_key: !!conf.key,
        w: s.w || 0, h: s.h || 0, fw: s.fw || 0, fh: s.fh || 0, gen: s.gen || 0,
        fps: s.fps || 0, q: s.q || 0, maxw: s.maxw || 0, bytes: s.bytes || 0,
        user: s.user || '', os: s.os || '', admin: s.admin ?? null,
        files,
        lan: lanInfo,
        phone_dir: PHONE_DIR,
        startup_dir: STARTUP_DIR,
        hint: running
          ? `投屏在跑（${s.user || 'user'}@${s.os || 'Windows 11 on Arm'}，端口 ${s.port || conf.port || 8590}；可运行 ARM64 / x64 / x86 32 位程序）。浏览器打开 http://127.0.0.1:${s.port || conf.port || 8590}/?key=<密钥>`
          : `没在监听。在 Windows 里双击运行 D:\\PocketNT\\pntwatch.exe，它会自动启动 pntview.exe；之后随桌面自启动。改端口后需重启 pntview.exe 生效。`,
      }
      if (!running && s.error) out.error = s.error
      return out
    },
  }))

  reg(defineTool({
    name: 'vm_windows_revive',
    description: '检查 pntview 是否还活着；如果它挂死（端口不响应且心跳文件 pntview.conf.hb 停止更新），结束并重新启动 Windows 里的 pntview.exe。',
    parameters: {},
    output: { schema: objSchema, render },
    timeoutMs: 40000,
    execute: async () => {
      const r = await reviveIfHanging()
      return {
        ok: !!r.ok,
        out: r.alive ? 'pntview 正常响应'
          : r.retry ? '暂时静默，再观察一次'
          : 'pntview 无响应，等 pntwatch 处理或手动重启',
        error: r.ok ? '' : (r.error || ''),
      }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_deploy',
    description: '部署到 PocketNT（不阻塞，下载/安装走后台任务，用 vm_windows_jobs 或 vm_windows_deploy target=status 看进度）。target：pntview=只把 pntview.exe+pntwatch.exe 存到 手机存储/PocketNT/（不复制 startup）；7zip=把内置 7-Zip ARM64 静默装到 Windows 的 C:\\Program Files\\7-Zip；编译器（均 ARM64 Windows 官方源，用 7-Zip 解压）：' + Object.keys(COMPILER_TARGETS).join(' / ') + '；browser=下载 PaleMoon 64 位 7z 并解压到 C:\\Program Files\\palemoon；vlc=下载 VLC 官方 winarm64 7z 并解压到 C:\\Program Files\\vlc；status=看后台任务进度。',
    parameters: {
      target: { type: 'string', description: ['pntview', '7zip', ...Object.keys(COMPILER_TARGETS), 'browser', 'vlc', 'status'].join(' | '), enum: ['pntview', '7zip', ...Object.keys(COMPILER_TARGETS), 'browser', 'vlc', 'status'] },
    },
    output: { schema: objSchema, render },
    timeoutMs: 30000,
    execute: async (a) => {
      const target = String(a?.target || 'pntview').toLowerCase()
      if (target === 'status' || target === 'jobs') {
        const jobs = listJobs()
        return {
          ok: true,
          out: jobs.length ? jobs.map(jobText).join('\n\n') : '没有后台任务记录。',
          hint: '用 vm_windows_deploy target=status 再看进度；done/error 后任务即结束。',
        }
      }
      const r = deployTarget(target)
      if (!r.ok) return { ok: false, error: r.error || '部署失败' }
      if (r.copied) {
        return {
          ok: true,
          out: r.copied.join('\n'),
          hint: '已放到 D:\\PocketNT\\。请在 Windows 里双击运行一次 D:\\PocketNT\\pntwatch.exe：它会自动拉起 pntview.exe，并把自己写入开机自启；之后每次打开 PocketNT 虚拟机随桌面自动启动。端口和密钥在 D:\\PocketNT\\pntview.conf。',
        }
      }
      const j = r.job
      return {
        ok: true,
        out: `后台任务 ${j.id}（${j.kind}）已启动：${j.message}\n结束后进度写在 ${j.id}.json`,
        hint: '不阻塞，稍后用 vm_windows_deploy target=status 查看下载/安装进度。',
        job: { id: j.id, kind: j.kind },
      }
    },
  }))

  const VM_KIND_DESC = {
    apk: {
      label: 'PocketNT APK',
      kind: 'apk',
      startOut: (j) => `已启动后台任务 ${j.id}：解析最新 PocketNT 版本并下载 APK（走 GitHub 加速站，不阻塞）。`,
      startHint: '不阻塞。用 vm_windows_apk op=status 查看进度；完成后告诉用户 APK 已就绪并说明路径，让用户点开安装。中断并删文件用 vm_windows_apk op=cancel。',
    },
    image: {
      label: 'Windows 11 镜像（简体中文）',
      kind: 'image',
      startOut: (j) => `已启动后台任务 ${j.id}：解析最新 PocketNT 版本并后台下载对应的 Windows 11 简体中文镜像（${j.threads} 线程，不阻塞）。`,
      startHint: '不阻塞。用 vm_windows_image op=status 查看进度；完成后告诉用户镜像已就绪及其路径。中断并删文件用 vm_windows_image op=cancel。',
    },
  }

  function vmTool(tag) {
    const cfg = VM_KIND_DESC[tag]
    return defineTool({
      name: tag === 'apk' ? 'vm_windows_apk' : 'vm_windows_image',
      description: `只下载 ${cfg.label}（独立于另一个下载工具，可单独启动、查进度、中断）。后台解析最新 PocketNT 版本并下载，不阻塞主线程。op=start 启动，op=status 查看进度（可给 id），op=cancel 中断并删除未完成的文件（可给 id，不给就中断全部进行中的本类任务）。`,
      parameters: {
        op: { type: 'string', description: 'start | status | cancel，默认 start' },
        id: { type: 'string', description: '任务 id（status/cancel 时可指定）' },
        threads: { type: 'number', description: '下载线程数（image 默认 32，apk 默认 6）' },
      },
      output: { schema: objSchema, render },
      timeoutMs: 30000,
      execute: async (a) => {
        const op = String(a?.op || 'start').toLowerCase()
        if (op === 'start') {
          const r = startVmJob({ kind: cfg.kind, threads: Number(a?.threads) || (tag === 'image' ? 32 : 6) })
          if (!r.ok) return { ok: false, error: r.error }
          return {
            ok: true,
            out: cfg.startOut(r.job),
            hint: cfg.startHint,
            job: { id: r.job.id, kind: r.job.kind },
          }
        }
        if (op === 'status') {
          const jobs = listJobs().filter((j) => String(j.id || '').startsWith('vm-') && j.kind === cfg.kind)
          const list = a?.id ? jobs.filter((j) => j.id === a.id) : jobs
          if (!list.length) return { ok: true, out: `没有 ${cfg.label} 下载任务。` }
          const out = list.map((j) => vmJobStatusText(j, cfg.kind)).join('\n\n')
          return { ok: true, out }
        }
        if (op === 'cancel') {
          const out = cancelVmJob(a?.id ? String(a.id) : '', cfg.kind)
          return { ok: true, out: out.join('\n') || '没有进行中的任务。' }
        }
        return { ok: false, error: `不认识的 op：${op}` }
      },
    })
  }

  reg(vmTool('apk'))
  reg(vmTool('image'))

  reg(defineTool({
    name: 'vm_windows_help',
    description: '获取给用户的 PocketNT 环境准备指引（英文）。当用户提到 PocketNT、虚拟机、Windows 镜像、APK，或不知道要下载什么时先调这个，然后按返回的指引让用户选择：自己下载 APK/镜像，还是让你（AI）调用 vm_windows_apk / vm_windows_image 后台下载。还列出了可以让 AI 帮忙安装的软件（7-Zip、PaleMoon、VLC）。',
    parameters: {},
    output: { schema: objSchema, render },
    timeoutMs: 10000,
    execute: async () => {
      const hasApk = findApkFiles()
      const hasImage = findImageFiles()
      const text = [
        'PocketNT needs two downloads before it can boot its Windows 11 on Arm VM:',
        '  1. the PocketNT APK (installable Android app)',
        '  2. the matching Windows 11 on Arm Chinese image (.esd)',
        '',
        'The guest is Windows 11 on Arm, and it supports 32-bit and 64-bit programs:',
        '  - ARM64 runs natively (fastest; prefer it when available).',
        "  - x64 runs through Windows 11 on Arm's own Prism translator (supported since PocketNT 0.2.0).",
        "  - 32-bit x86 also runs (translated by Windows 11 on Arm); use ARM64 when available for best speed.",
        'When writing or compiling a program for this Windows, ARM64, x64 and x86 are all valid.',
        'Pick ARM64 for speed, or x64 when the toolchain or dependency is easier;',
        'do NOT assume the guest is ARM64-only and do NOT force an ARM64 exe just because the OS is ARM64.',
        'Also note: Settings, the Store, the Start menu and the taskbar are packaged (UWP/XAML) apps',
        'and are NOT supported. Use vm_windows_exec / registry / control-panel tools for system configuration.',
        '',
        'Ask the user which of these they want to handle themselves, and offer these four choices (use one line each, in the user language):',
        '  A. "I will download both the APK and the image myself"',
        '     -> do NOT download anything; only call vm_windows_deploy pntview to copy pntview.exe and pntwatch.exe into D:\\PocketNT\\.',
        '  B. "I will download the APK myself, you download the image"',
        '     -> call vm_windows_deploy pntview, then vm_windows_image op=start; report progress with vm_windows_image op=status.',
        '  C. "I will download the image myself, you download the APK"',
        '     -> call vm_windows_deploy pntview, then vm_windows_apk op=start; report progress with vm_windows_apk op=status.',
        '  D. "You download both for me"',
        '     -> call vm_windows_deploy pntview, then vm_windows_apk op=start and vm_windows_image op=start (both run in the background, non-blocking).',
        '',
        'Both downloads are background jobs: use op=status to check progress and op=cancel to stop and delete partial files. Never block the chat while downloading.',
        'Where files go: APK -> /sdcard/Download/DSH-Go/, image -> /sdcard/Download/PocketNT/.',
        'After the APK finishes, tell the user it is ready to install; after the image finishes, tell the user to import it when PocketNT asks on first launch.',
        'After vm_windows_deploy pntview, remind the user to double-click D:\\PocketNT\\pntwatch.exe once inside Windows; the watchdog starts pntview.exe and registers itself for autostart.',
        '',
        'Other things the AI can install on request:',
        '  - 7-Zip  -> vm_windows_deploy 7zip',
        '  - PaleMoon browser -> vm_windows_deploy browser',
        '  - VLC player -> vm_windows_deploy vlc',
        '  - any other Windows software -> download and run the installer via vm_windows_exec / vm_windows_run / browser control',
        '',
        'Current local state:',
        `  APK files found: ${hasApk.length ? hasApk.join(', ') : 'none'}`,
        `  Image files found: ${hasImage.length ? hasImage.join(', ') : 'none'}`,
      ].join('\n')
      return { ok: true, out: text }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_jobs',
    description: '查看后台任务（vm_windows_deploy 的下载/解压/安装，以及 vm_windows_apk / vm_windows_image 的下载）进度：百分比、速度、阶段、错误。',
    parameters: { id: { type: 'string', description: '可选：只看某个任务 id' } },
    output: { schema: objSchema, render },
    timeoutMs: 15000,
    execute: async (a) => {
      const id = String(a?.id || '').trim()
      const jobs = listJobs().filter((j) => !id || j.id === id)
      return {
        ok: true,
        out: jobs.length ? jobs.map(jobText).join('\n\n') : '没有后台任务记录。',
      }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_snap',
    description: '抓一帧 PocketNT 屏幕截图（JPEG），默认保存到 /tmp/pntview/snap-日期时间.jpg。可选 maxwidth/quality 临时改截取尺寸（写入 pntview.conf 并实时生效，可用 vm_windows_config 恢复；maxwidth=0 表示原始分辨率）。',
    parameters: {
      save: { type: 'string', description: '保存路径（默认 /tmp/pntview/snap-YYYYMMDD-HHMMSS.jpg）' },
      maxwidth: { type: 'number', description: '截图最大宽度，可选；0 为原始分辨率' },
      quality: { type: 'number', description: 'JPEG 画质 1-95，可选' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 30000,
    execute: async (a) => {
      const live = {}
      if (a.maxwidth !== undefined) live.maxwidth = Math.max(0, Math.min(4096, Math.round(Number(a.maxwidth) || 0)))
      if (a.quality !== undefined) live.quality = Math.min(95, Math.max(1, Math.round(Number(a.quality) || 60)))
      if (Object.keys(live).length) {
        const c = await applyConfig(live)
        if (c.ok) {
          const cur = readConf()
          writeConf({ ...cur, ...live })
        }
      }
      const r = await snapTo(a.save)
      if (!r.ok) return { ok: false, error: r.error }
      return { ok: true, local: r.local, w: r.w, h: r.h, bytes: r.bytes, note: `截图 ${r.w}x${r.h}，${r.bytes} 字节` }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_tap',
    description: '在 PocketNT 屏幕上点击（x/y 为 Windows 屏幕坐标，左上角 0,0）。支持 mouseButton：left（默认）/ right / middle；clickCount：1 单击（默认）或 2 双击；holdMs 按住毫秒；modifiers 如 ["ctrl"]；也兼容 btn: 0/1/2 旧写法。',
    parameters: {
      x: { type: 'number', description: '横坐标（屏幕像素）', required: true },
      y: { type: 'number', description: '纵坐标（屏幕像素）', required: true },
      mouseButton: { type: 'string', enum: ['left', 'right', 'middle'], description: '鼠标按键，默认 left' },
      clickCount: { type: 'number', description: '1 单击 / 2 双击，默认 1' },
      holdMs: { type: 'number', description: '按下与抬起之间的毫秒，默认 0' },
      modifiers: { type: 'array', items: { type: 'string' }, description: '修饰键，如 ["ctrl"]' },
      btn: { type: 'number', description: '旧写法：0 左 / 1 右 / 2 中' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 30000,
    execute: async (a) => {
      const b = BTN[String(a.mouseButton || '').toLowerCase()]
      const btn = b !== undefined ? b : (typeof a.btn === 'number' ? a.btn : 0)
      const count = a.clickCount === 2 ? 2 : 1
      const hold = Math.max(0, Math.min(5000, Number(a.holdMs) || 0))
      const mods = normalizeMods(a.modifiers).map(vkOf).filter(Boolean)
      const mv = await sendInput({ type: 'move', x: a.x, y: a.y })
      if (!mv.ok) return { ok: false, error: mv.error }
      for (const m of mods) {
        const r = await sendInput({ type: 'key', vk: m, down: 1 })
        if (!r.ok) return { ok: false, error: r.error }
      }
      let ok = true, error = ''
      for (let i = 0; i < count; i++) {
        const d = await sendInput({ type: 'down', x: a.x, y: a.y, btn })
        if (hold) await new Promise((r) => setTimeout(r, hold))
        const u = await sendInput({ type: 'up', x: a.x, y: a.y, btn })
        if (!d.ok || !u.ok) { ok = false; error = d.error || u.error || ''; break }
        if (i + 1 < count) await new Promise((r) => setTimeout(r, 60))
      }
      for (const m of mods.slice().reverse()) await sendInput({ type: 'key', vk: m, down: 0 })
      return { ok, out: `点击 (${a.x},${a.y}) 按键=${btn} 次数=${count}${hold ? ` 按住${hold}ms` : ''}${mods.length ? ` 修饰=${a.modifiers}` : ''}`, error }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_move',
    description: '移动 PocketNT 屏幕上的鼠标指针到 x/y。',
    parameters: {
      x: { type: 'number', description: '横坐标', required: true },
      y: { type: 'number', description: '纵坐标', required: true },
    },
    output: { schema: objSchema, render },
    timeoutMs: 20000,
    execute: async (a) => {
      const r = await sendInput({ type: 'move', x: a.x, y: a.y })
      return { ok: r.ok, out: `移到 (${a.x},${a.y})`, error: r.error || '' }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_wheel',
    description: '在 PocketNT 屏幕 x/y 处滚轮：d 为滚轮增量，正数向上、负数向下（一格 120）。h 为横向滚轮增量（正数向右），可选。',
    parameters: {
      x: { type: 'number', description: '横坐标', required: true },
      y: { type: 'number', description: '纵坐标', required: true },
      d: { type: 'number', description: '滚轮增量，默认 120' },
      h: { type: 'number', description: '横向滚轮增量（可选）' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 20000,
    execute: async (a) => {
      const r = await sendInput({ type: 'wheel', x: a.x, y: a.y, d: a.d || 120 })
      let e = r.error
      if (r.ok && a.h) {
        const r2 = await sendInput({ type: 'hwheel', x: a.x, y: a.y, d: a.h })
        e = r2.error || ''
      }
      return { ok: r.ok, out: `滚轮 (${a.x},${a.y}) d=${a.d || 120}${a.h ? ` h=${a.h}` : ''}`, error: e || '' }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_drag',
    description: '在 PocketNT 屏幕上拖动：从 (fromX,fromY) 拖到 (toX,toY)，durationMs 默认 300ms，steps 默认 12 步，mouseButton 默认 left。',
    parameters: {
      fromX: { type: 'number', description: '起点 x', required: true },
      fromY: { type: 'number', description: '起点 y', required: true },
      toX: { type: 'number', description: '终点 x', required: true },
      toY: { type: 'number', description: '终点 y', required: true },
      durationMs: { type: 'number', description: '耗时毫秒，默认 300' },
      mouseButton: { type: 'string', enum: ['left', 'right', 'middle'], description: '默认 left' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 30000,
    execute: async (a) => {
      const btn = BTN[String(a.mouseButton || '').toLowerCase()] ?? 0
      const dur = Math.max(30, Math.min(5000, Number(a.durationMs) || 300))
      const steps = Math.max(1, Math.min(60, Number(a.steps) || 12))
      const mv = await sendInput({ type: 'move', x: a.fromX, y: a.fromY })
      if (!mv.ok) return { ok: false, error: mv.error }
      const d = await sendInput({ type: 'down', x: a.fromX, y: a.fromY, btn })
      if (!d.ok) return { ok: false, error: d.error }
      for (let i = 1; i <= steps; i++) {
        const t = i / steps
        const x = Math.round(a.fromX + (a.toX - a.fromX) * t)
        const y = Math.round(a.fromY + (a.toY - a.fromY) * t)
        const r = await sendInput({ type: 'move', x, y })
        await new Promise((r) => setTimeout(r, Math.max(1, Math.round(dur / steps))))
        if (!r.ok) return { ok: false, error: r.error }
      }
      const u = await sendInput({ type: 'up', x: a.toX, y: a.toY, btn })
      return { ok: u.ok, out: `拖动 (${a.fromX},${a.fromY}) → (${a.toX},${a.toY})`, error: u.error || '' }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_key',
    description: '按一个键或组合键。key 用名字（Enter/Esc/Tab/Backspace/Delete/Space/方向键/F1-F12/字母/数字/ctrl/shift/alt/win 等）或数字虚拟键码；modifiers 如 ["ctrl"] 组合。direction 可选 down/up 只发按下或抬起；不填则按一下。',
    parameters: {
      key: { oneOf: [{ type: 'string' }, { type: 'number' }], description: '按键名或虚拟键码，如 "Enter"、"ctrl"、"0x41"' },
      vk: { type: 'number', description: '直接给 Windows 虚拟键码（旧写法）' },
      modifiers: { type: 'array', items: { type: 'string' }, description: '修饰键，如 ["ctrl", "shift"]' },
      direction: { type: 'string', enum: ['down', 'up'], description: '只按下/抬起，配合 down 旧写法' },
      down: { type: 'number', description: '旧写法：1 按下 / 0 抬起' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 20000,
    execute: async (a) => {
      const vk = typeof a.vk === 'number' && !a.key ? a.vk : vkOf(a.key)
      if (!vk) return { ok: false, error: `不认识的按键：${a.key}` }
      const mods = normalizeMods(a.modifiers).map(vkOf).filter(Boolean)
      if (a.direction === 'down' || a.direction === 'up' || a.down === 0 || a.down === 1) {
        const dirDown = a.direction ? a.direction === 'down' : a.down !== 0
        const r = await sendInput({ type: 'key', vk, down: dirDown ? 1 : 0 })
        return { ok: r.ok, out: `键 ${vk} ${dirDown ? '按下' : '抬起'}`, error: r.error || '' }
      }
      if (!mods.length) {
        const d = await sendInput({ type: 'key', vk, down: 1 })
        await new Promise((r) => setTimeout(r, 30))
        const u = await sendInput({ type: 'key', vk, down: 0 })
        return { ok: d.ok && u.ok, out: `键 ${vk}`, error: d.error || u.error || '' }
      }
      const r = await keyDownUp(vk, a.modifiers)
      return { ok: r.ok, out: `组合键 ${a.modifiers.join('+')}+${a.key}`, error: r.error || '' }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_text',
    description: '往 PocketNT 当前焦点窗口输入一段文字（Unicode 逐字发送），换行符会被拆成 Enter 键。',
    parameters: {
      text: { type: 'string', description: '要输入的文字', required: true },
    },
    output: { schema: objSchema, render },
    timeoutMs: 30000,
    execute: async (a) => {
      const s = String(a.text || '')
      if (!s) return { ok: false, error: '没有文字' }
      const parts = s.split(/(\r?\n|\t)/)
      let ok = true, error = ''
      for (const part of parts) {
        if (!part) continue
        if (part === '\t') {
          const d = await sendInput({ type: 'key', vk: 9, down: 1 })
          const u = await sendInput({ type: 'key', vk: 9, down: 0 })
          if (!d.ok || !u.ok) { ok = false; error = d.error || u.error; break }
          continue
        }
        if (part === '\n' || part === '\r\n') {
          const d = await sendInput({ type: 'key', vk: 13, down: 1 })
          const u = await sendInput({ type: 'key', vk: 13, down: 0 })
          if (!d.ok || !u.ok) { ok = false; error = d.error || u.error; break }
          continue
        }
        const r = await sendInput({ type: 'text', s: part })
        if (!r.ok) { ok = false; error = r.error; break }
      }
      return { ok, out: `已输入 ${s.length} 字符`, error }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_exec',
    description: '在 PocketNT 的 Windows 里执行一条 cmd 命令并返回输出（cmd.exe /c，无窗口）。timeout 秒默认 30，cwd 可选。',
    parameters: {
      cmd: { type: 'string', description: '要执行的命令', required: true },
      timeout: { type: 'number', description: '超时秒数，默认 30' },
      cwd: { type: 'string', description: '工作目录（可选）' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 120000,
    execute: async (a) => {
      const cmd = String(a.cmd || '')
      if (!cmd) return { ok: false, error: '没有命令' }
      const timeout = Math.max(1, Math.min(600, Number(a.timeout) || 30))
      const qs = `op=exec&cmd=${encodeURIComponent(cmd)}&timeout=${timeout}${a.cwd ? `&cwd=${encodeURIComponent(a.cwd)}` : ''}`
      const r = await api(`/exec?${qs}`, { timeoutMs: (timeout + 10) * 1000, method: 'POST' })
      if (!r.ok) return { ok: false, error: r.error || `HTTP ${r.status}` }
      try {
        const j = JSON.parse(r.body.toString('utf8'))
        return {
          ok: !!j.ok, out: j.out || '', code: j.code, timedOut: j.timedOut,
          note: `退出码 ${j.code}${j.timedOut ? '（超时被终止）' : ''}，耗时 ${j.ms}ms${j.truncated ? '，输出已截断' : ''}`,
        }
      } catch { return { ok: false, error: 'bad json' } }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_upload',
    description: '把手机上的一个文件导入到 PocketNT 的 Windows 路径（例如 C:\\Users\\user\\Desktop\\a.txt 或 D:\\PocketNT\\a.txt）。',
    parameters: {
      local: { type: 'string', description: '手机本地文件路径（如 /sdcard/Download/a.txt）', required: true },
      remote: { type: 'string', description: 'Windows 目标路径', required: true },
    },
    output: { schema: objSchema, render },
    // 大文件上传可能以分钟计；不能沿用 2 分钟，否则几个 GB 会先被客户端超时打断。
    timeoutMs: 30 * 60 * 1000,
    execute: async (a) => {
      let body
      try { body = fs.readFileSync(a.local) } catch (e) { return { ok: false, error: `读不到本地文件：${e?.message || e}` } }
      const r = await api(`/fs?op=write&path=${encodeURIComponent(a.remote)}`, { method: 'POST', body, timeoutMs: 30 * 60 * 1000 })
      if (!r.ok) return { ok: false, error: r.error || `HTTP ${r.status}` }
      return { ok: true, out: `已导入 ${body.length} B → ${a.remote}` }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_download',
    description: '从 PocketNT 的 Windows 路径导出一个文件到手机本地路径（默认 /tmp/pntview/ 下同名文件）。',
    parameters: {
      remote: { type: 'string', description: 'Windows 源路径', required: true },
      local: { type: 'string', description: '手机本地保存路径（可选）' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 30 * 60 * 1000,
    execute: async (a) => {
      const r = await api(`/fs?op=read&path=${encodeURIComponent(a.remote)}`, { timeoutMs: 30 * 60 * 1000 })
      if (!r.ok) return { ok: false, error: r.error || `HTTP ${r.status}` }
      const dest = a.local || path.join(OUT_DIR, path.basename(a.remote.replace(/\\/g, '/')))
      try {
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        fs.writeFileSync(dest, r.body)
      } catch (e) { return { ok: false, error: String(e?.message || e) } }
      return { ok: true, local: dest, bytes: r.body.length, out: `已导出 ${r.body.length} B → ${dest}` }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_proc',
    description: '查看 PocketNT 的 Windows 进程列表（PID、内存、启动时间）或结束进程。op=list 列出（可按名字过滤），op=kill 结束进程（给 pid 或 name，name 会结束所有同名进程）。',
    parameters: {
      op: { type: 'string', description: 'list | kill，默认 list' },
      filter: { type: 'string', description: '过滤进程名（list 时可选）' },
      pid: { type: 'number', description: '要结束的 PID（kill 时用）' },
      name: { type: 'string', description: '要结束的进程名，如 notepad.exe（kill 时用，会结束所有同名进程）' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 30000,
    execute: async (a) => {
      const op = String(a.op || 'list').toLowerCase()
      const qs = op === 'kill'
        ? `op=kill${a.pid !== undefined ? `&pid=${encodeURIComponent(a.pid)}` : ''}${a.name ? `&name=${encodeURIComponent(a.name)}` : ''}`
        : `op=list${a.filter ? `&filter=${encodeURIComponent(a.filter)}` : ''}`
      const r = await api(`/proc?${qs}`, { timeoutMs: 20000 })
      if (!r.ok) return { ok: false, error: r.error || `HTTP ${r.status}` }
      let j
      try { j = JSON.parse(r.body.toString('utf8')) } catch { return { ok: false, error: 'bad json' } }
      if (op === 'kill') {
        const lines = (j.results || []).map((x) => `${x.ok ? '✓' : '✗'} ${x.name || ''} (PID ${x.pid})${x.ok ? '' : ` 失败 ${x.error}`}`)
        return { ok: !!j.ok, killed: j.killed, results: j.results, out: lines.join('\n') || '没有匹配的进程' }
      }
      const items = (j.items || []).map((x) => ({
        pid: x.pid, name: x.name, ppid: x.ppid,
        mem_kb: x.mem ? Math.round(Number(x.mem) / 1024) : null, started: x.started || '', threads: x.threads,
      }))
      const lines = items.map((x) => `${String(x.pid).padStart(6)}  ${x.name.padEnd(24)} ${x.mem_kb != null ? String(x.mem_kb).padStart(8) + ' KB' : '         -'}  ${x.started}`)
      return { ok: true, items, out: `进程 ${items.length} 个\n${lines.join('\n')}` }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_run',
    description: '在 PocketNT 的 Windows 里启动一个程序或文件，不等它结束就返回（可用 vm_windows_proc 看进程）。path 可以是 exe、bat、cmd、任意文件（用 ShellExecute 和文件关联打开）。',
    parameters: {
      path: { type: 'string', description: '要运行的程序或文件路径，如 D:\\PocketNT\\pntview.exe', required: true },
      args: { type: 'string', description: '传给程序的参数（可选）' },
      cwd: { type: 'string', description: '工作目录（可选）' },
      wait: { type: 'boolean', description: 'true 则等它结束并返回退出码（默认 false）' },
      timeout: { type: 'number', description: 'wait=true 时最长等待秒数，默认 30' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 120000,
    execute: async (a) => {
      const p = String(a.path || '').trim()
      if (!p) return { ok: false, error: '没有给路径' }
      const qsa = new URLSearchParams()
      qsa.set('op', 'run')
      qsa.set('path', p)
      if (a.args) qsa.set('args', String(a.args))
      if (a.cwd) qsa.set('cwd', String(a.cwd))
      if (a.wait) { qsa.set('wait', '1'); qsa.set('timeout', String(Math.max(1, Math.min(600, Number(a.timeout) || 30)))) }
      const r = await api(`/fs?${qsa.toString()}`, { timeoutMs: (a.wait ? ((Number(a.timeout) || 30) + 10) : 15) * 1000 })
      if (!r.ok) return { ok: false, error: r.error || `HTTP ${r.status}` }
      try {
        const j = JSON.parse(r.body.toString('utf8'))
        return { ok: !!j.ok, pid: j.pid, code: j.code, timedOut: j.timedOut, out: j.ok ? (a.wait ? `已运行并结束，退出码 ${j.code}${j.timedOut ? '（超时被终止）' : ''}` : `已启动，PID ${j.pid}`) : '', error: j.error || '' }
      } catch { return { ok: false, error: 'bad json' } }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_zip',
    description: '在 PocketNT 的 Windows 里压缩/解压。op=zip 把文件或目录打进 zip；op=unzip 解压 zip 到目标目录；op=list 列出 zip 内容。op=unzip 检测到 Windows 装了 7-Zip 时自动改用 7z.exe（避免 tar.exe 解压大包漏文件），否则用 Windows 自带的 tar.exe 并提醒文件可能不完整。',
    parameters: {
      op: { type: 'string', description: 'zip | unzip | list，默认 zip' },
      src: { type: 'string', description: 'zip/list：要压缩的源路径（文件或目录）；unzip：zip 文件路径', required: true },
      dest: { type: 'string', description: 'zip：输出 zip 路径；unzip：解压到的目录', required: true },
      format: { type: 'string', description: '压缩格式（可选），默认 zip；也可以 tar、7z 等' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 180000,
    execute: async (a) => {
      const op = String(a.op || 'zip').toLowerCase()
      const src = String(a.src || '').trim()
      const dest = String(a.dest || '').trim()
      if (!src || !dest) return { ok: false, error: 'src 和 dest 都要给' }
      const fmt = String(a.format || 'zip').replace(/[^a-z0-9]/gi, '') || 'zip'
      const fmtFlag = fmt === 'zip' ? 'zip' : fmt === '7z' ? '7zip' : fmt
      let cmd
      let note = ''
      if (op === 'unzip') {
        const probe = await execTool.execute({ cmd: 'if exist "C:\\Program Files\\7-Zip\\7z.exe" echo YES', timeout: 15 })
        if (probe.ok && /YES/i.test(probe.out || '')) {
          cmd = `if not exist "${dest}" mkdir "${dest}" & call "C:\\Program Files\\7-Zip\\7z.exe" x "${src}" -o"${dest}" -y`
          note = '已使用 7-Zip 解压。'
        } else {
          cmd = `if not exist "${dest}" mkdir "${dest}" & tar -x -f "${src}" -C "${dest}"`
          note = '提醒：未检测到 7-Zip，用的是 Windows 自带 tar.exe，解压大包可能漏文件导致不完整。可以叫用户安装：vm_windows_deploy target=7zip。'
        }
      } else if (op === 'zip') {
        cmd = `tar -a -c -f "${dest}" --format=${fmtFlag} -C "${src}" .`
      } else if (op === 'list') {
        cmd = `tar -t -f "${src}"`
      } else {
        return { ok: false, error: '不认识的操作，用 zip / unzip / list' }
      }
      const r = await execTool.execute({ cmd, timeout: 150 })
      if (!r.ok) return { ok: false, error: r.error || r.out || '失败' }
      return { ok: true, out: r.out || (op === 'zip' ? `已压缩到 ${dest}` : op === 'unzip' ? `已解压到 ${dest}` : ''), note, code: r.code }
    },
  }))

  createCompileTool(ctx, defineTool, api, execTool, objSchema, render)

  const DEPLOY_TARGETS = ['pntview', '7zip', ...Object.keys(COMPILER_TARGETS), 'browser', 'vlc', 'status']

  reg(defineTool({
    name: 'vm_windows_ls',
    description: '列出 PocketNT 的 Windows 目录内容（例如 C:\\Users\\user 或 D:\\）。',
    parameters: {
      path: { type: 'string', description: 'Windows 目录路径', required: true },
    },
    output: { schema: objSchema, render },
    timeoutMs: 30000,
    execute: async (a) => {
      const r = await api(`/fs?op=list&path=${encodeURIComponent(a.path)}`)
      if (!r.ok) return { ok: false, error: r.error || `HTTP ${r.status}` }
      try {
        const j = JSON.parse(r.body.toString('utf8'))
        const lines = (j.items || []).map((it) => `${it.dir ? '[D]' : '   '} ${it.name}${it.dir ? '' : `  ${it.size}`}`)
        return { ok: true, out: lines.join('\n') || '（空目录）', note: `${(j.items || []).length} 项` }
      } catch { return { ok: false, error: 'bad json' } }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_delete',
    description: '删除 PocketNT 的 Windows 文件或空目录（D:\\ 或 C:\\ 下的路径）。',
    parameters: {
      path: { type: 'string', description: '要删除的 Windows 路径', required: true },
    },
    output: { schema: objSchema, render },
    timeoutMs: 30000,
    execute: async (a) => {
      const r = await api(`/fs?op=delete&path=${encodeURIComponent(a.path)}`)
      if (!r.ok) return { ok: false, error: r.error || `HTTP ${r.status}` }
      return { ok: true, out: `已删除 ${a.path}` }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_read',
    description: '读取 PocketNT 的 Windows 文本文件（默认最多 256KB，可用 offset/len 分段）。',
    parameters: {
      path: { type: 'string', description: 'Windows 文件路径', required: true },
      offset: { type: 'number', description: '起始字节偏移，默认 0' },
      len: { type: 'number', description: '读取字节数，默认全部（最大 256KB）' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 30000,
    execute: async (a) => {
      const len = Math.max(0, Math.min(262144, Number(a.len) || 262144))
      const qs = `op=read&path=${encodeURIComponent(a.path)}${a.offset ? `&offset=${a.offset}` : ''}&len=${len}`
      const r = await api(`/fs?${qs}`)
      if (!r.ok) return { ok: false, error: r.error || `HTTP ${r.status}` }
      return { ok: true, out: r.body.toString('utf8').slice(0, 6000), note: `${r.body.length} 字节` }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_write',
    description: '在 PocketNT 的 Windows 里写文本文件（覆盖写入）。',
    parameters: {
      path: { type: 'string', description: 'Windows 文件路径', required: true },
      content: { type: 'string', description: '文件内容', required: true },
    },
    output: { schema: objSchema, render },
    timeoutMs: 30000,
    execute: async (a) => {
      const body = Buffer.from(String(a.content ?? ''), 'utf8')
      const r = await api(`/fs?op=write&path=${encodeURIComponent(a.path)}`, { method: 'POST', body })
      if (!r.ok) return { ok: false, error: r.error || `HTTP ${r.status}` }
      return { ok: true, out: `已写入 ${body.length} B → ${a.path}` }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_config',
    description: '查看或修改 PocketNT 投屏配置（端口、密钥、fps、画质、maxwidth 截图最大宽度）。fps/quality/maxwidth 会立刻通知正在运行的 pntview.exe 生效并写回 pntview.conf；端口/密钥需要重启 pntview.exe。',
    parameters: {
      port: { type: 'number', description: '新端口（1-65535），可选' },
      key: { type: 'string', description: '新密钥（至少 8 个字符），可选；留空则不动' },
      fps: { type: 'number', description: '帧率 1-60，可选' },
      quality: { type: 'number', description: 'JPEG 画质 1-95，可选' },
      maxwidth: { type: 'number', description: '最大宽度（0 表示原始分辨率），可选' },
      host: { type: 'string', description: 'pntview 监听地址（0.0.0.0 局域网可连 / 127.0.0.1 仅本机 / 指定网卡 IP），写入 pntview.conf，重启 pntview.exe 生效' },
      remote_host: { type: 'string', description: '插件连接 pntview 用的地址（本机 127.0.0.1；电脑上的 DSH 填手机局域网 IP）' },
      regenerate_key: { type: 'boolean', description: 'true 则重新生成 32 位随机密钥' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 20000,
    execute: async (a) => {
      const patch = {}
      if (a.port !== undefined) {
        const p = Number(a.port)
        if (!Number.isInteger(p) || p < 1 || p > 65535) return { ok: false, error: '端口必须是 1-65535 的整数' }
        patch.port = p
      }
      if (a.key) {
        if (String(a.key).length < 8) return { ok: false, error: '密钥至少 8 个字符' }
        patch.key = String(a.key).trim()
      }
      if (a.regenerate_key) patch.key = randKey()
      if (a.fps !== undefined) patch.fps = Math.min(60, Math.max(1, Number(a.fps) || 10))
      if (a.quality !== undefined) patch.quality = Math.min(95, Math.max(1, Number(a.quality) || 60))
      if (a.maxwidth !== undefined) patch.maxwidth = Math.max(0, Number(a.maxwidth) || 0)
      if (a.host) {
        const h = String(a.host).trim()
        if (h !== '0.0.0.0' && h !== '*' && !/^\d{1,3}(\.\d{1,3}){3}$/.test(h) && h !== 'localhost') return { ok: false, error: '监听地址不对：填 0.0.0.0 / 127.0.0.1 / 局域网 IP' }
        patch.host = h
      }
      if (a.remote_host !== undefined) {
        const rh = String(a.remote_host || '').trim()
        const st0 = loadState()
        st0.winHost = rh || ''
        saveState(st0)
      }
      let conf = readConf()
      const changed = Object.keys(patch).length > 0
      let live = { ok: false }
      let liveOnly = false
      if (changed) {
        const livePatch = {}
        if (patch.fps !== undefined) livePatch.fps = patch.fps
        if (patch.quality !== undefined) livePatch.quality = patch.quality
        if (patch.maxwidth !== undefined) livePatch.maxwidth = patch.maxwidth
        liveOnly = Object.keys(livePatch).length === 0
        if (!liveOnly) live = await applyConfig(livePatch)
        conf = writeConf(patch)
        const st = loadState()
        if (conf.key) st.key = conf.key
        if (conf.port) st.port = conf.port
        saveState(st)
      }
      const liveNote = changed
        ? (liveOnly ? '端口/密钥已写入 pntview.conf，重启 pntview.exe 后生效。'
          : live.ok ? '已实时生效并写入 pntview.conf。'
          : '已写入 pntview.conf；pntview.exe 当前未连接，重启后生效。')
        : '读取自 pntview.conf。'
      return {
        ok: true,
        out: `port=${conf.port || DEFAULT_PORT}\nhost=${conf.host || '0.0.0.0'}\nremote=${winHost()}\nkey=${conf.key ? conf.key.slice(0, 4) + '…（已隐藏）' : '（空，pntview 启动时自动生成）'}\nfps=${conf.fps || 10}\nquality=${conf.quality || 60}\nmaxwidth=${conf.maxwidth ?? 960}`,
        hint: liveNote,
      }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_lan',
    description: '把 PocketNT 投屏转发到局域网（0.0.0.0）。返回访问地址和一次性密钥：每次启动插件生成新密钥，局域网设备打开链接先输密钥才能看画面。操作：on 开启 / off 关闭 / status 查看。',
    parameters: {
      action: { type: 'string', description: 'on | off | status，默认 status' },
      port: { type: 'number', description: '局域网端口（可选，默认 8591）' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 20000,
    execute: async (a) => {
      const act = (a.action || 'status').toLowerCase()
      if (act === 'off') {
        lan.stop()
        return { ok: true, out: '局域网转发已关闭' }
      }
      if (act === 'on' || !lan.state.running) {
        if (act === 'on' && a.port) {
          const p = Math.round(Number(a.port) || 0)
          if (!(p >= 1 && p <= 65535)) return { ok: false, error: '端口必须是 1-65535 的整数' }
          if (lan.state.running) lan.stop()
          lan.state.port = p
        }
        if (act === 'on' || !lan.state.running) await lan.start()
      }
      const info = lan.info()
      if (!info.running) return { ok: false, error: info.error || '局域网服务没有起来', port: info.port }
      return {
        ok: true,
        out: `已开启 http://${info.address || '<本机>'}:${info.port}/\n密钥：${info.key}`,
        port: info.port,
        key: info.key,
        address: info.address,
        urls: info.urls,
        addresses: info.addresses,
      }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_lan_key',
    description: '读取局域网转发当前密钥和地址（不重新生成）。每次启动插件都会换新密钥；用这个拿最新密钥。',
    parameters: {},
    output: { schema: objSchema, render },
    timeoutMs: 10000,
    execute: async () => {
      const info = lan.info()
      if (!info.running) return { ok: false, error: '局域网转发没开；用 vm_windows_lan action=on 开启' }
      return { ok: true, out: `密钥：${info.key}\n地址：http://${info.address || '<本机>'}:${info.port}/`, port: info.port, key: info.key, address: info.address, urls: info.urls }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_log',
    description: '读 PocketNT 的 pntview 日志尾部（D:\\PocketNT\\pntview.log，即 /sdcard/PocketNT/pntview.log）。',
    parameters: {
      lines: { type: 'number', description: '最后几行，默认 40' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 20000,
    execute: async (a) => {
      const p = path.join(PHONE_DIR, 'pntview.log')
      try {
        const s = fs.readFileSync(p, 'utf8').trimEnd().split('\n')
        const n = Math.max(1, Math.min(a.lines || 40, 400))
        return { ok: true, out: s.slice(-n).join('\n'), note: `共 ${s.length} 行` }
      } catch (e) {
        return { ok: false, error: '没有日志文件（pntview 还没跑过，或旧版本）' }
      }
    },
  }))

  // ---- pntview 新端点：/sysinfo /registry /windows /net /proc tree /strings /clipboard ----

  reg(defineTool({
    name: 'vm_windows_sysinfo',
    description: 'Read PocketNT Windows system info: op=env (all environment variables as a JSON object), op=disks (drive letter/type/total/free GB), op=net (hostname + all IPv4/IPv6), op=uptime (ms since boot).',
    parameters: { op: { type: 'string', description: 'env | disks | net | uptime', enum: ['env', 'disks', 'net', 'uptime'] } },
    output: { schema: objSchema, render },
    timeoutMs: 20000,
    execute: async (a) => {
      const op = String(a.op || 'env')
      const r = await api(`/sysinfo?op=${encodeURIComponent(op)}`, { timeoutMs: 15000 })
      if (!r.ok) return { ok: false, error: r.error }
      try {
        const j = JSON.parse(r.body.toString('utf8'))
        if (op === 'disks') return { ok: true, out: (j.disks || []).map((d) => `${d.drive} ${d.totalGB}G total / ${d.freeGB}G free`).join('\n'), disks: j.disks }
        if (op === 'net') return { ok: true, out: `${j.host}\n${(j.ips || []).join('\n')}`, host: j.host, ips: j.ips }
        if (op === 'uptime') return { ok: true, out: `uptime ${(j.uptimeMs / 3600000).toFixed(1)}h`, uptimeMs: j.uptimeMs }
        return { ok: true, env: j.env || j, out: JSON.stringify(j.env || j, null, 1).slice(0, 4000) }
      } catch { return { ok: false, error: 'bad json' } }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_registry',
    description: 'Read/write/delete PocketNT Windows registry values. op=read: path=HKLM\\... (root HKLM/HKCU/HKCR/HKU), no name = enumerate all values of the key, name given = read one (REG_SZ/EXPAND_SZ/DWORD/QWORD/BINARY). op=write: type=sz|expand_sz|dword|qword|binary. op=enum: enumerate subkey names of the key. op=delete: with name deletes the value, without name deletes the whole key subtree.',
    parameters: {
      op: { type: 'string', description: 'read | enum | write | delete', enum: ['read', 'enum', 'write', 'delete'] },
      path: { type: 'string', description: 'Registry key path, e.g. HKCU\\Environment or HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run', required: true },
      name: { type: 'string', description: 'Value name (optional for read/delete)' },
      value: { type: 'string', description: 'Value to write (required for write)' },
      type: { type: 'string', description: 'Value type for write: sz | expand_sz | dword | qword | binary' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 20000,
    execute: async (a) => {
      if (!a.path) return { ok: false, error: 'registry path required' }
      const q = inputQuery({ op: a.op || 'read', path: a.path, name: a.name, value: a.value, type: a.type })
      const r = await api(`/registry?${q}`, { timeoutMs: 15000 })
      if (!r.ok) return { ok: false, error: r.error, out: r.body ? r.body.toString('utf8').slice(0, 500) : '' }
      const text = r.body.toString('utf8')
      try {
        const j = JSON.parse(text)
        return { ok: true, ...j, out: text.slice(0, 4000) }
      } catch { return { ok: true, out: text.slice(0, 4000) } }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_windows',
    description: 'Operate on PocketNT Windows top-level windows. op=list (enumerate hwnd/pid/visible/title/class/rect; pid optional), op=move (x,y,w,h; negative keeps original), op=top (on=1/0), op=show (mode=hide|min|max|restore|show), op=close (WM_CLOSE), op=title (text=new title), op=msg (forge window message: msg=0x0111 WM_COMMAND, wp=control/menu id, lp=0, post=0 for SendMessage), op=msglist (common message constants).',
    parameters: {
      op: { type: 'string', description: 'list | move | top | show | close | title | msg | msglist', enum: ['list', 'move', 'top', 'show', 'close', 'title', 'msg', 'msglist'] },
      hwnd: { type: 'string', description: 'Target window handle, e.g. 0x10007 (required except list)' },
      pid: { type: 'string', description: 'Filter by pid (op=list only)' },
      x: { type: 'number', description: 'move: new x' },
      y: { type: 'number', description: 'move: new y' },
      w: { type: 'number', description: 'move: new width' },
      h: { type: 'number', description: 'move: new height' },
      on: { type: 'number', description: 'top: 1 = topmost, 0 = cancel' },
      mode: { type: 'string', description: 'show: hide | min | max | restore | show', enum: ['hide', 'min', 'max', 'restore', 'show'] },
      text: { type: 'string', description: 'title: new window title' },
      msg: { type: 'string', description: 'msg: message code hex, e.g. 0x0111 WM_COMMAND' },
      wp: { type: 'string', description: 'msg: WPARAM (control id or menu id)' },
      lp: { type: 'string', description: 'msg: LPARAM' },
      post: { type: 'number', description: 'msg: 1 = PostMessage (default), 0 = SendMessage (sync)' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 20000,
    execute: async (a) => {
      let q = inputQuery({ op: a.op || 'list', pid: a.pid, x: a.x, y: a.y, w: a.w, h: a.h, on: a.on, mode: a.mode, text: a.text, msg: a.msg, wp: a.wp, lp: a.lp, post: a.post })
      if (a.hwnd) q += (q ? '&' : '') + 'hwnd=' + encodeURIComponent(a.hwnd)
      const r = await api(`/windows?${q}`, { timeoutMs: 15000 })
      if (!r.ok) return { ok: false, error: r.error }
      const text = r.body.toString('utf8')
      try {
        const j = JSON.parse(text)
        if (j.windows) return { ok: true, windows: j.windows, out: j.windows.map((w) => `${w.hwnd} pid=${w.pid}${w.visible ? '' : ' (hidden)'} [${w.class}] ${w.title} ${JSON.stringify(w.rect)}`).join('\n').slice(0, 6000) }
        return { ok: true, ...j, out: text.slice(0, 2000) }
      } catch { return { ok: true, out: text.slice(0, 2000) } }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_net',
    description: 'PocketNT Windows networking. op=tcp / op=udp: extended connection tables with pid/process name/state per row. op=capture: HTTP capture proxy — start=1&port=8899 starts (plain HTTP logged with method/URL/first 8 headers and forwarded; HTTPS logged at CONNECT/SNI level only), op2=fetch returns the ring buffer (500 entries), start=0 stops.',
    parameters: {
      op: { type: 'string', description: 'tcp | udp | capture', enum: ['tcp', 'udp', 'capture'] },
      port: { type: 'number', description: 'capture: proxy listen port (default 8899)' },
      start: { type: 'number', description: 'capture: 1 start, 0 stop' },
      op2: { type: 'string', description: 'capture: fetch the log', enum: ['fetch'] },
    },
    output: { schema: objSchema, render },
    timeoutMs: 30000,
    execute: async (a) => {
      const q = inputQuery({ op: a.op || 'tcp', port: a.port, start: a.start, op2: a.op2 })
      const r = await api(`/net?${q}`, { timeoutMs: 25000 })
      if (!r.ok) return { ok: false, error: r.error }
      const text = r.body.toString('utf8')
      try {
        const j = JSON.parse(text)
        if (j.rows) return { ok: true, rows: j.rows, out: j.rows.slice(0, 60).map((x) => `${x.proto} ${x.local} -> ${x.remote} ${x.state} pid=${x.pid} ${x.name}`).join('\n') }
        return { ok: true, ...j, out: text.slice(0, 6000) }
      } catch { return { ok: true, out: text.slice(0, 6000) } }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_proctree',
    description: 'PocketNT Windows process tree: nested {pid,ppid,name,depth,children}. Pass root=<process name or pid> to show only that subtree; orphan processes (parent not in table) also become roots.',
    parameters: { root: { type: 'string', description: 'Optional process name or pid to scope the tree' } },
    output: { schema: objSchema, render },
    timeoutMs: 20000,
    execute: async (a) => {
      const q = inputQuery({ op: 'tree', root: a.root })
      const r = await api(`/proc?${q}`, { timeoutMs: 15000 })
      if (!r.ok) return { ok: false, error: r.error }
      const text = r.body.toString('utf8')
      let out = text.slice(0, 6000)
      try {
        const j = JSON.parse(text)
        const lines = []
        const walk = (n, d) => { lines.push('  '.repeat(d) + `${n.pid} ${n.name} (ppid ${n.ppid})`); (n.children || []).forEach((c) => walk(c, d + 1)) }
        ;(j.tree || []).forEach((n) => walk(n, 0))
        if (lines.length) out = lines.join('\n').slice(0, 6000)
      } catch {}
      return { ok: true, out }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_strings',
    description: 'Search process memory for literal strings in PocketNT Windows. pattern (required), enc=ascii (default) or u16 (UTF-16LE), pid to target another process (default pntview itself), base to restrict to one region. Returns hit addresses (max 200). Reads memory in 1MB blocks; large targets are slow.',
    parameters: {
      pattern: { type: 'string', description: 'Literal text to search for', required: true },
      pid: { type: 'number', description: 'Target process pid (optional; default is pntview itself)' },
      enc: { type: 'string', description: 'ascii (default) | u16', enum: ['ascii', 'u16'] },
      base: { type: 'string', description: 'Restrict search to region starting at this hex address, e.g. 0x7ff600000000' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 120000,
    execute: async (a) => {
      if (!a.pattern) return { ok: false, error: 'pattern required' }
      const q = inputQuery({ pid: a.pid, enc: a.enc, base: a.base }) + (inputQuery({ pid: a.pid, enc: a.enc, base: a.base }) ? '&' : '') + 'pattern=' + encodeURIComponent(a.pattern)
      const r = await api(`/strings?${q}`, { timeoutMs: 110000 })
      if (!r.ok) return { ok: false, error: r.error }
      const text = r.body.toString('utf8')
      try {
        const j = JSON.parse(text)
        const hits = j.addresses || j.hits || []
        return { ok: true, hits, count: hits.length, out: hits.length ? hits.join('\n') : 'no hits' }
      } catch { return { ok: true, out: text.slice(0, 4000) } }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_clipboard',
    description: 'Read or write the PocketNT Windows clipboard: op=get returns UTF-16 text; op=set writes text (pass text= or POST body).',
    parameters: {
      op: { type: 'string', description: 'get | set', enum: ['get', 'set'] },
      text: { type: 'string', description: 'Text to write (op=set)' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 15000,
    execute: async (a) => {
      const op = String(a.op || 'get')
      const q = `op=${encodeURIComponent(op)}` + (op === 'set' && a.text ? `&text=${encodeURIComponent(a.text)}` : '')
      const r = await api(`/clipboard?${q}`, { timeoutMs: 10000 })
      if (!r.ok) return { ok: false, error: r.error }
      const text = r.body.toString('utf8')
      try {
        const j = JSON.parse(text)
        return { ok: true, text: j.text ?? '', out: op === 'get' ? (j.text || '(empty)') : 'clipboard set' }
      } catch { return { ok: true, out: text.slice(0, 2000) } }
    },
  }))

  // ---- 追加批次：/fs watch、/inject 注入全家桶、/persist 持久化 ----

  reg(defineTool({
    name: 'vm_windows_fs_watch',
    description: 'Watch a PocketNT Windows directory for file changes (ReadDirectoryChangesW, ring 1000 events). op=start&dir=D:\\PocketNT&filter=*.save&subtree=1 to start; op2=fetch[&clear=1] to read events; op=stop to stop.',
    parameters: {
      op: { type: 'string', description: 'start | stop | fetch', enum: ['start', 'stop', 'fetch'] },
      dir: { type: 'string', description: 'Directory to watch (required for start)' },
      filter: { type: 'string', description: 'Wildcard filter, e.g. *.save' },
      subtree: { type: 'number', description: '1 = include subdirectories' },
      op2: { type: 'string', description: 'fetch = read events', enum: ['fetch'] },
      clear: { type: 'number', description: 'fetch: 1 = clear events after reading' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 15000,
    execute: async (a) => {
      let q = 'op=watch&' + inputQuery({ dir: a.dir, filter: a.filter, subtree: a.subtree, op2: a.op2, clear: a.clear })
      if (a.op === 'stop') q = 'op=watch&start=0'
      else if (a.op === 'start') q += (q.endsWith('&') ? '' : '&') + 'start=1'
      else if (a.op === 'fetch' && !a.op2) q += '&op2=fetch'
      const r = await api(`/fs?${q}`, { timeoutMs: 12000 })
      if (!r.ok) return { ok: false, error: r.error }
      const text = r.body.toString('utf8')
      try {
        const j = JSON.parse(text)
        return { ok: true, ...j, out: j.events ? j.events.join('\n').slice(0, 6000) : text.slice(0, 1500) }
      } catch { return { ok: true, out: text.slice(0, 1500) } }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_inject',
    description: 'PocketNT Windows process memory and injection toolkit over /inject. op=modules|threads|read|write|alive|scan|pointerderef|dllinject|hookinfo|timehook|status|free; default op injects shellcode (hex or raw data) via VirtualAllocEx + WriteProcessMemory + QueueUserAPC. pid is required for all ops. scan supports mode=first|filter|reset, type=int8|int16|int32|int64|float|double, cond=eq|ne|lt|gt|le|ge. timehook supports addr=gtickfrozen&value=N (0..65535) or addr=0x...&data=<hex>.',
    parameters: {
      op: { type: 'string', description: 'modules | threads | read | write | alive | scan | pointerderef | dllinject | hookinfo | timehook | status | free | (empty=shellcode)' },
      pid: { type: 'number', description: 'Target process id', required: true },
      tid: { type: 'number', description: 'Optional target thread id for APC injection' },
      addr: { type: 'string', description: 'Hex address, e.g. 0x7ff600001000; for timehook also gtick or gtickfrozen' },
      size: { type: 'number', description: 'read: byte count (1..1048576)' },
      enc: { type: 'string', description: 'read: hex | b64', enum: ['hex', 'b64'] },
      data: { type: 'string', description: 'write / timehook: hex bytes' },
      shellcode: { type: 'string', description: 'Default op: hex shellcode' },
      base: { type: 'string', description: 'pointerderef: base hex address; free: region base' },
      off: { type: 'string', description: 'pointerderef: comma-separated offsets, e.g. 0x1C,0x14' },
      dll: { type: 'string', description: 'dllinject: Windows path to DLL' },
      mode: { type: 'string', description: 'scan: first | filter | reset', enum: ['first', 'filter', 'reset'] },
      type: { type: 'string', description: 'scan: int8 | int16 | int32 | int64 | float | double', enum: ['int8', 'int16', 'int32', 'int64', 'float', 'double'] },
      cond: { type: 'string', description: 'scan: eq | ne | lt | gt | le | ge', enum: ['eq', 'ne', 'lt', 'gt', 'le', 'ge'] },
      value: { type: 'string', description: 'scan: target numeric value; timehook gtickfrozen: constant 0..65535' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 120000,
    execute: async (a) => {
      if (!a.pid) return { ok: false, error: 'pid is required' }
      const q = inputQuery({ op: a.op, pid: a.pid, tid: a.tid, addr: a.addr, size: a.size, enc: a.enc, data: a.data, shellcode: a.shellcode, base: a.base, off: a.off, dll: a.dll, mode: a.mode, type: a.type, cond: a.cond, value: a.value })
      const r = await api(`/inject?${q}`, { timeoutMs: 110000 })
      if (!r.ok) return { ok: false, error: r.error }
      const text = r.body.toString('utf8')
      try {
        const j = JSON.parse(text)
        let out = text.slice(0, 6000)
        if (j.modules) out = j.modules.map((m) => `${m.base} +${m.size} ${m.name}`).join('\n').slice(0, 6000)
        else if (j.threads) out = JSON.stringify(j.threads).slice(0, 6000)
        else if (j.pages) out = j.pages.map((p) => `${p.base} +${p.size} prot=${p.protect}`).join('\n').slice(0, 6000)
        else if (j.addrs) out = 'found ' + j.found + '\n' + j.addrs.join('\n')
        return { ok: true, ...j, out }
      } catch { return { ok: true, out: text.slice(0, 6000) } }
    },
  }))

  reg(defineTool({
    name: 'vm_windows_persist',
    description: 'PocketNT Windows autorun and persistence primitives over /persist. op=runlist (enumerate HKCU/HKLM Run, IFEO Debugger, AppInit_DLLs), run (name=T&cmd=D:\\x.exe, hive=hklm optional), run-clear, ifeo (exe=notepad.exe&debugger=loader.exe), ifeo-clear, appinit (dll=D:\\x.dll), appinit-clear, hijack (target=version.dll returns proxy DLL template).',
    parameters: {
      op: { type: 'string', description: 'runlist | run | run-clear | ifeo | ifeo-clear | appinit | appinit-clear | hijack' },
      name: { type: 'string', description: 'Run value name' },
      cmd: { type: 'string', description: 'Run command line' },
      hive: { type: 'string', description: 'run: hklm or hkcu (default)', enum: ['hkcu', 'hklm'] },
      exe: { type: 'string', description: 'IFEO: target executable name' },
      debugger: { type: 'string', description: 'IFEO: debugger command line' },
      dll: { type: 'string', description: 'appinit: DLL path' },
      target: { type: 'string', description: 'hijack: system DLL to proxy, default version.dll' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 20000,
    execute: async (a) => {
      const q = inputQuery({ op: a.op || 'runlist', name: a.name, cmd: a.cmd, hive: a.hive, exe: a.exe, debugger: a.debugger, dll: a.dll, target: a.target })
      const r = await api(`/persist?${q}`, { timeoutMs: 15000 })
      if (!r.ok) return { ok: false, error: r.error }
      const text = r.body.toString('utf8')
      try {
        const j = JSON.parse(text)
        if (j.autoruns) return { ok: true, ...j, out: Object.entries(j.autoruns).map(([k, v]) => `${k}: ${v}`).join('\n').slice(0, 6000) }
        return { ok: true, ...j, out: text.slice(0, 6000) }
      } catch { return { ok: true, out: text.slice(0, 6000) } }
    },
  }))

  // ---- 隐藏手机环境：注册表伪装（Dell OptiPlex 7090 + 随机 DESKTOP-D 机器名）----

  reg(defineTool({
    name: 'vm_windows_spoof',
    description: 'Hide the phone environment in the PocketNT Windows VM by rewriting registry fingerprints: BIOS key (11 values) and SystemInformation mirror (3 values) become a Dell OptiPlex 7090, machine name (5 places) becomes DESKTOP-D plus four random digits regenerated on each apply. op=apply turns the switch on (creates D:\\PocketNT\\.spoo marker, backs up original values to .spoo.bak on first run, applies immediately) and the same rewrite runs automatically every time pntview.exe starts while the marker exists; op=off removes the marker; op=restore writes the backed-up originals back and removes marker + backup; op=status shows how many values currently match the spoof and lists mismatches.',
    parameters: {
      op: { type: 'string', description: 'apply | on | off | restore | status', enum: ['apply', 'on', 'off', 'restore', 'status'] },
    },
    output: { schema: objSchema, render },
    timeoutMs: 30000,
    execute: async (a) => {
      const q = inputQuery({ op: a.op || 'status' })
      const r = await api(`/spoo?${q}`, { timeoutMs: 25000 })
      if (!r.ok) return { ok: false, error: r.error }
      const text = r.body.toString('utf8')
      try {
        const j = JSON.parse(text)
        let out = text.slice(0, 1200)
        if (j.diffs) {
          const lines = Object.entries(j.diffs).map(([k, v]) => `${k} = ${v}`)
          out = `marker=${j.marker ? 'on' : 'off'} matched=${j.matched} mismatched=${j.mismatched}` + (lines.length ? '\n' + lines.join('\n').slice(0, 4000) : ' (all spoofed)')
        } else if (j.restored !== undefined) out = `restored ${j.restored} values, marker removed`
        return { ok: true, ...j, out }
      } catch { return { ok: true, out: text.slice(0, 1500) } }
    },
  }))

  // ---- /api：直接调用 Win32 API（pntview 进程内）----

  reg(defineTool({
    name: 'vm_windows_api',
    description: 'Call Win32 APIs directly inside the pntview process over /api. op=probe resolves a function address without calling (safe check), op=list enumerates DLL exports with optional prefix filter (max 300), op=call (default) actually invokes dll!func with up to 8 args typed int|long|hex|str|buf|bool (str auto-converts UTF-8 to UTF-16 pointer, buf allocates from hex bytes). Returns the raw 64-bit return value in ret. No SEH protection: bad pointers crash pntview (watchdog restarts it). APIs needing output buffers require a buf arg for the pointer. UI calls like MessageBoxW block until dismissed.',
    parameters: {
      op: { type: 'string', description: 'probe | list | call (default call)', enum: ['probe', 'list', 'call'] },
      dll: { type: 'string', description: 'DLL name, e.g. user32.dll, kernel32.dll (default kernel32.dll)' },
      func: { type: 'string', description: 'Function name; required for probe and call' },
      args: { type: 'string', description: 'Comma-separated typed args, e.g. int:0,str:hello,str:title,int:0 (max 8)' },
      prefix: { type: 'string', description: 'list: filter exports by prefix' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 60000,
    execute: async (a) => {
      const q = inputQuery({ op: a.op, dll: a.dll, prefix: a.prefix, args: a.args }) + (inputQuery({ op: a.op, dll: a.dll, prefix: a.prefix, args: a.args }) ? '&' : '') + (a.func ? 'func=' + encodeURIComponent(a.func) : '')
      const r = await api(`/api?${q}`, { timeoutMs: 55000 })
      if (!r.ok) return { ok: false, error: r.error }
      const text = r.body.toString('utf8')
      try {
        const j = JSON.parse(text)
        if (j.exports) return { ok: true, count: j.count, exports: j.exports, out: j.exports.slice(0, 120).join(', ') }
        if (j.ret !== undefined) return { ok: true, ...j, out: `${j.dll}!${j.func}(${j.args ?? 0} args) -> ret=${j.ret}` }
        return { ok: true, ...j, out: text.slice(0, 2000) }
      } catch { return { ok: true, out: text.slice(0, 2000) } }
    },
  }))
  reg(defineTool({
    name: 'vm_windows_uninstall',
    description: 'Geek/RID-style uninstaller for PocketNT Windows. op=list: enumerate installed programs across HKLM/HKCU x 64/32 Uninstall views (SystemComponent excluded), each with id/name/version/publisher/installLocation/uninstallString/msi. op=scan&id=...: find leftover files and registry keys (install dir, AppData/ProgramData name-matched dirs, SOFTWARE keys, Run values and services started from the folder). op=delete&target=dir:path|file:path|reg:path|run_value:hive:name: delete one leftover. op=uninstall&id=...: run the quiet uninstaller (QuietUninstallString > UninstallString + /S > msiexec /x /qn, waits up to 120 s) - irreversible, confirm with the user first.',
    parameters: {
      op: { type: 'string', description: 'list | scan | delete | uninstall', enum: ['list', 'scan', 'delete', 'uninstall'] },
      id: { type: 'string', description: 'Program id from op=list, e.g. HKLM:64:7-Zip' },
      target: { type: 'string', description: 'delete: kind:path, e.g. dir:D:\\Apps\\Foo, file:D:\\x.txt, reg:HKLM:64:SOFTWARE\\Foo, run_value:HKCU:FooStart' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 150000,
    execute: async (a) => {
      const q = inputQuery({ op: a.op || 'list', id: a.id, target: a.target })
      const r = await api(`/uninstall?${q}`, { timeoutMs: 140000 })
      if (!r.ok) return { ok: false, error: r.error }
      const text = r.body.toString('utf8')
      try {
        const j = JSON.parse(text)
        if (j.apps) return { ok: true, apps: j.apps, out: j.apps.map((x) => `${x.id} | ${x.name} ${x.version || ''} ${x.publisher || ''}${x.msi ? ' (msi)' : ''}`).join('\n').slice(0, 8000) }
        if (j.leftovers) return { ok: true, ...j, out: j.leftovers.length ? j.leftovers.map((x) => `${x.kind}: ${x.path} [${x.evidence}${x.certain ? '' : ', uncertain'}]`).join('\n').slice(0, 8000) : 'no leftovers' }
        if (j.items) return { ok: true, ...j, out: j.items.map((x) => `${x.kind || x.type || ''}: ${x.path || x.name || JSON.stringify(x)}`).join('\n').slice(0, 8000) }
        return { ok: true, ...j, out: text.slice(0, 4000) }
      } catch { return { ok: true, out: text.slice(0, 6000) } }
    },
  }))
}

// ---------------------------------------------------------------- plugin entry

function pickPort(event) {
  const v = event && event.value
  if (v == null) return ''
  if (typeof v === 'string' || typeof v === 'number') return v
  if (typeof v !== 'object') return ''
  const cands = [
    v.data && v.data.port, v.port, v['data.port'],
    v.data && v.data['data.port'], v.value, v.text,
  ]
  for (const c of cands) if (c !== undefined && c !== null && c !== '') return c
  const flat = []
  const walk = (o, d) => {
    if (d > 3 || o == null) return
    if (typeof o !== 'object') { flat.push(o); return }
    for (const k of Object.keys(o)) walk(o[k], d + 1)
  }
  walk(v, 0)
  return flat.find((x) => /^\s*[\d\uff10-\uff19]{1,5}\s*$/.test(String(x))) || flat[0] || ''
}

function savePort(raw) {
  let s = String(raw == null ? '' : raw).normalize('NFKC').replace(/[\s\u3000]+/g, '').trim()
  let host = ''
  const hm = s.match(/^([\w.\-]+):(\d{1,5})$/)
  if (hm) { host = hm[1]; s = hm[2] }
  else if (/^\d{1,5}$/.test(s)) host = ''
  else return { ok: false, error: `端口不对：收到 ${JSON.stringify(String(raw ?? ''))}` }
  const p = parseInt(s, 10)
  if (p < 1 || p > 65535) return { ok: false, error: `端口超出范围：${p}` }
  const st = loadState()
  const cur = readConf()
  st.port = p
  st.winHost = host
  if (!st.key) st.key = cur.key || randKey()
  saveState(st)
  const conf = writeConf({ port: p, key: st.key })
  return { ok: true, port: p, host, addr: `${host || '127.0.0.1'}:${p}`, conf }
}

export function createWindowsTools(ctx, defineTool, lan) {
  makeTools(ctx, defineTool, lan)
}

export { createLan, savePort, readConf, refreshConf, baseUrl, getStatus, filesInfo, winHost }

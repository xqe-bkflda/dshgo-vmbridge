// 后台 worker：一键安装 AndVM APK / Android 17 系统镜像
// 用法：node android_worker.mjs <jobFile> [logFile]
// 多线程分片下载（断点续传），进度写回 jobFile，绝不阻塞主进程。
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { DOWNLOAD_DIR } from './paths.js'

const jobFile = process.argv[2]
const logFile = process.argv[3] || `${jobFile}.log`
let state = {}
try { state = JSON.parse(fs.readFileSync(jobFile, 'utf8')) } catch {}

function log(msg) {
  try { fs.appendFileSync(logFile, `${new Date().toISOString()} ${msg}\n`) } catch {}
}
function save(patch) {
  Object.assign(state, patch, { pid: process.pid, updated: new Date().toISOString() })
  const text = JSON.stringify(state, null, 2)
  try { fs.writeFileSync(`${jobFile}.tmp`, text); fs.renameSync(`${jobFile}.tmp`, jobFile) }
  catch { try { fs.writeFileSync(jobFile, text) } catch {} }
}
function cancelled() {
  try {
    const j = JSON.parse(fs.readFileSync(jobFile, 'utf8'))
    return j.phase === 'cancelled' || j.cancel === true
  } catch { return false }
}

function curlText(url, headers = [], maxTime = 25) {
  return new Promise((resolve) => {
    const args = ['-sS', '-L', '--max-time', String(maxTime)]
    for (const h of headers) args.push('-H', h)
    args.push(url)
    const p = spawn('curl', args)
    let out = '', err = ''
    p.stdout.on('data', (d) => { out += d })
    p.stderr.on('data', (d) => { err += d })
    p.on('close', (code) => resolve({ ok: code === 0, out, err }))
    p.on('error', (e) => resolve({ ok: false, out: '', err: e.message }))
  })
}

async function fetchJson(urls) {
  for (const u of urls) {
    const r = await curlText(u, ['User-Agent: VMBridge-DSH', 'Accept: application/vnd.github+json'])
    if (!r.ok) continue
    try { return { data: JSON.parse(r.out), url: u } } catch {}
  }
  return null
}

const ACCELS = [
  (u) => `https://v6.gh-proxy.org/${u}`,
  (u) => `https://ghproxy.net/${u}`,
  (u) => `https://gh-proxy.com/${u}`,
]

function probe(url) {
  return new Promise((resolve) => {
    const p = spawn('curl', ['-sS', '-L', '-r', '0-0', '-D', '-', '-o', '/dev/null', '--max-time', '25', url])
    let out = '', finalUrl = ''
    p.stdout.on('data', (d) => { out += d })
    p.on('close', () => {
      const range = out.match(/content-range:\s*bytes\s+\d+-\d+\/(\d+)/i)
      const l = [...out.matchAll(/content-length:\s*(\d+)/gi)].pop()
      const total = range ? Number(range[1]) : (l ? Number(l[1]) : 0)
      const loc = [...out.matchAll(/^location:\s*(.+)$/gim)].pop()
      resolve({ total, finalUrl: loc ? loc[1].trim() : url })
    })
    p.on('error', () => resolve({ total: 0, finalUrl: url }))
  })
}

async function resolveAndvmApk() {
  // andvm.cn/app 总是 302 到最新版的加速链接；也备 GitHub API 解析最新 release
  const r = await curlText('https://andvm.cn/app', ['User-Agent: Mozilla/5.0'], 20)
  const direct = (r.out.match(/location:\s*(https?:\/\/\S+)/i) || [])[1] || ''
  const api = 'https://api.github.com/repos/AndVM-Dev/AndVM/releases/latest'
  const got = await fetchJson([api, ...ACCELS.map((a) => a(api))])
  const tag = got?.data?.tag_name || 'latest'
  const asset = (got?.data?.assets || []).find((a) => /\.apk$/i.test(a.name))
  const ghUrl = asset?.browser_download_url || `https://github.com/AndVM-Dev/AndVM/releases/latest/download/AndVM-release.apk`
  const candidates = [direct, ghUrl, ...ACCELS.map((a) => a(ghUrl))].filter(Boolean)
  for (const u of candidates) {
    const p = await probe(u)
    if (p.total > 1000000) return { url: p.finalUrl || u, total: p.total, tag, name: 'AndVM-release.apk' }
  }
  throw new Error('解析 AndVM APK 下载地址失败（andvm.cn/app 与 GitHub 均不可达）')
}

async function resolveAndroid17() {
  const api = 'https://api.github.com/repos/AndVM-Dev/ROM/releases/tags/AndVM'
  const got = await fetchJson([api, ...ACCELS.map((a) => a(api))])
  let asset = (got?.data?.assets || []).find((a) => /Android17.*arm64.*\.zip$/i.test(a.name))
  const name = asset?.name || 'AndVM-Lite-Android17-arm64-V1.0-20261009.zip'
  const ghUrl = asset?.browser_download_url || `https://github.com/AndVM-Dev/ROM/releases/download/AndVM/${name}`
  const candidates = [`https://v6.gh-proxy.org/${ghUrl}`, ghUrl, ...ACCELS.slice(1).map((a) => a(ghUrl))]
  for (const u of candidates) {
    const p = await probe(u)
    if (p.total > 10000000) return { url: p.finalUrl || u, total: p.total, tag: 'AndVM', name }
  }
  throw new Error('解析 Android 17 系统镜像下载地址失败')
}

async function multiDownload(url, dest, { threads = 32, label = '', totalHint = 0, onProgress = null } = {}) {
  let total = Number(totalHint || 0)
  if (!total) total = await probe(url).then((r) => r.total)
  if (!total) throw new Error('拿不到文件大小')
  const segDir = `${dest}.parts`
  fs.mkdirSync(segDir, { recursive: true })
  const n = Math.max(1, Math.min(threads, 64))
  const segSize = Math.ceil(total / n)
  const segs = []
  for (let i = 0; i < n; i++) {
    const a = i * segSize
    const b = Math.min(total - 1, a + segSize - 1)
    if (a > b) break
    segs.push({ a, b, file: path.join(segDir, `seg-${i}`), proc: null })
  }
  let speedT = Date.now(), speedB = 0, speed = 0, failed = null
  const segBytes = () => segs.reduce((s, x) => s + (fs.existsSync(x.file) ? fs.statSync(x.file).size : 0), 0)
  const launch = (s) => {
    const have = fs.existsSync(s.file) ? fs.statSync(s.file).size : 0
    if (have >= s.b - s.a + 1) return Promise.resolve()
    const from = s.a + have
    return new Promise((resolve) => {
      const args = ['-sS', '-L', '--retry', '8', '--retry-delay', '2', '--retry-all-errors',
        '--connect-timeout', '20', '--speed-time', '30', '--speed-limit', '1024',
        '-r', `${from}-${s.b}`, '-o', s.file, '--append', url]
      const p = spawn('curl', args)
      s.proc = p
      let err = ''
      p.stderr.on('data', (d) => { err += d })
      p.on('close', (code) => {
        s.proc = null
        if (cancelled()) return resolve()
        if (code !== 0) { failed = `${label}分片失败(code ${code})：${err.trim().slice(0, 200)}`; return resolve() }
        const size = fs.existsSync(s.file) ? fs.statSync(s.file).size : 0
        if (size < s.b - s.a + 1) { failed = `${label}分片不完整 ${size}/${s.b - s.a + 1}`; return resolve() }
        resolve()
      })
      p.on('error', (e) => { failed = `${label}启动 curl 失败：${e.message}`; resolve() })
    })
  }
  const timer = setInterval(() => {
    const done = segBytes()
    const now = Date.now()
    if (now - speedT >= 1000) { speed = Math.round((done - speedB) / ((now - speedT) / 1000)); speedT = now; speedB = done }
    if (cancelled()) { for (const s of segs) { if (s.proc) { try { s.proc.kill('SIGTERM') } catch {} } } return }
    if (onProgress) onProgress(done, total, Math.round(done / total * 1000) / 10, speed)
  }, 1000)
  if (onProgress) onProgress(segBytes(), total, Math.round(segBytes() / total * 1000) / 10, 0)
  try { await Promise.all(segs.map((s) => launch(s))) } finally { clearInterval(timer) }
  if (cancelled()) {
    try { fs.rmSync(segDir, { recursive: true, force: true }) } catch {}
    try { fs.rmSync(dest, { force: true }) } catch {}
    throw new Error('cancelled')
  }
  if (failed) throw new Error(failed)
  const fd = fs.openSync(dest, 'w')
  try {
    for (const s of segs) { const buf = fs.readFileSync(s.file); fs.writeSync(fd, buf, 0, buf.length) }
    fs.fsyncSync(fd)
  } finally { fs.closeSync(fd) }
  const size = fs.statSync(dest).size
  if (size !== total) throw new Error(`大小不一致 ${size}/${total}`)
  try { fs.rmSync(segDir, { recursive: true, force: true }) } catch {}
  return total
}

async function main() {
  const kind = String(state.kind || 'andvm')
  log(`worker start kind=${kind} pid=${process.pid}`)
  save({ phase: 'resolving', error: '', message: '解析下载地址…', percent: 0 })
  const target = kind === 'android17' ? await resolveAndroid17() : await resolveAndvmApk()
  const destDir = state.destDir || DOWNLOAD_DIR
  fs.mkdirSync(destDir, { recursive: true })
  const dest = path.join(destDir, target.name)
  const threads = kind === 'android17' ? Math.min(64, Math.max(1, Number(state.threads || 32))) : Math.min(32, Math.max(1, Number(state.threads || 8)))
  save({ url: target.url, tag: target.tag, name: target.name, dest, destDir, total: target.total, threads, bytes: 0, percent: 0, phase: 'downloading', message: '后台下载中…' })
  log(`${target.name} ${target.url} total=${target.total} threads=${threads}`)
  if (fs.existsSync(dest) && fs.statSync(dest).size === target.total) {
    save({ phase: 'done', bytes: target.total, percent: 100, message: `已存在：${dest}` })
    return
  }
  await multiDownload(target.url, dest, {
    threads,
    label: target.name + ' ',
    totalHint: target.total,
    onProgress: (done, total, percent, speed) => save({ phase: 'downloading', bytes: done, total, percent, speed, message: '后台下载中…' }),
  })
  save({ phase: 'done', bytes: fs.statSync(dest).size, percent: 100, speed: 0, message: `下载完成：${dest}` })
  log('worker done')
}

main().catch((e) => {
  const msg = String(e?.message || e)
  log(`ERROR ${e?.stack || msg}`)
  if (msg === 'cancelled') save({ phase: 'cancelled', message: '已中断' })
  else save({ phase: 'error', error: msg, message: `失败：${msg}` })
  process.exitCode = 1
})

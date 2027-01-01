// Background worker for pnt_apk / pnt_image: resolves the latest PocketNT release, downloads
// the APK (through GitHub accelerators) and the matching Windows 11 image
// (multi-connection, resumable) using curl, without blocking the plugin loop.
// Progress is written to the job JSON file.
// Usage: node vm_worker.mjs <jobFile> <logFile>
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { DOWNLOAD_DIR, IMAGE_DIR } from './paths.js'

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
  try {
    fs.writeFileSync(`${jobFile}.tmp`, text)
    fs.renameSync(`${jobFile}.tmp`, jobFile)
  } catch {
    try { fs.writeFileSync(jobFile, text) } catch {}
  }
}
function cancelled() {
  try {
    const j = JSON.parse(fs.readFileSync(jobFile, 'utf8'))
    return j.phase === 'cancelled' || j.cancel === true
  } catch { return false }
}

// ---------------------------------------------------------------- curl helpers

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

function probeSize(url) {
  return new Promise((resolve) => {
    const p = spawn('curl', ['-sS', '-L', '-r', '0-0', '-D', '-', '-o', '/dev/null', '--max-time', '25', url])
    let out = ''
    p.stdout.on('data', (d) => { out += d })
    p.on('close', () => {
      const m = out.match(/content-range:\s*bytes\s+\d+-\d+\/(\d+)/i)
      if (m) return resolve(Number(m[1]))
      const l = [...out.matchAll(/content-length:\s*(\d+)/gi)].pop()
      resolve(l ? Number(l[1]) : 0)
    })
    p.on('error', () => resolve(0))
  })
}

const ACCELS = [
  (u) => `https://ghproxy.net/${u}`,
  (u) => `https://gh-proxy.com/${u}`,
]

async function pickUrl(urls) {
  for (const u of urls) {
    const total = await probeSize(u)
    if (total > 0) return { url: u, total }
  }
  return { url: urls[0], total: 0 }
}

// ---------------------------------------------------------------- latest release

async function fetchJson(urls) {
  for (const u of urls) {
    const r = await curlText(u, ['User-Agent: PocketNT-DSH', 'Accept: application/vnd.github+json'])
    if (!r.ok) continue
    try { return { data: JSON.parse(r.out), url: u } } catch {}
  }
  return null
}

async function resolveLatest() {
  const api = 'https://api.github.com/repos/everettjf/PocketNT/releases/latest'
  const urls = [api, ...ACCELS.map((a) => a(api))]
  const got = await fetchJson(urls)
  if (!got) throw new Error('获取最新 PocketNT 版本失败（GitHub API 不可达）')
  const rel = got.data
  log(`latest release ${rel.tag_name} via ${got.url}`)
  const apk = (rel.assets || []).find((a) => /\.apk$/i.test(a.name))
  if (!apk) throw new Error(`最新版本 ${rel.tag_name} 没有 APK 资产`)
  return { tag: rel.tag_name, apkName: apk.name, apkUrl: apk.browser_download_url }
}

async function resolveImage(tag) {
  const pathInRepo = 'app/src/com/pocketnt/app/WindowsImage.java'
  const api = `https://api.github.com/repos/everettjf/PocketNT/contents/${pathInRepo}?ref=${encodeURIComponent(tag)}`
  const urls = [api, ...ACCELS.map((a) => a(api))]
  let src = ''
  const got = await fetchJson(urls)
  if (got && got.data && got.data.content) {
    src = Buffer.from(String(got.data.content).replace(/\s+/g, ''), 'base64').toString('utf8')
  }
  if (!src) {
    const raw = `https://raw.githubusercontent.com/everettjf/PocketNT/${encodeURIComponent(tag)}/${pathInRepo}`
    for (const u of [raw, ...ACCELS.map((a) => a(raw))]) {
      const r = await curlText(u, [], 25)
      if (r.ok && r.out.includes('class WindowsImage')) { src = r.out; break }
    }
  }
  if (!src) throw new Error(`拿不到 ${tag} 的 WindowsImage.java，无法解析镜像地址`)
  const version = (src.match(/static final String VERSION\s*=\s*"([^"]+)"/) || [])[1]
  const server = (src.match(/SERVER\s*=\s*"([^"]+)"/) || [])[1]
  const build = (src.match(/BUILD_26H2\s*=\s*"([^"]+)"/) || [])[1]
  // 0.2.5+ 的构造参数：VERSION, BUILD_26H2, "zh", 显示名, 文件名片段, id, culture, size, sha256, x86
  const re = /new WindowsImage\(VERSION,\s*BUILD_26H2,\s*"zh",\s*"([^"]+)",\s*"([^"]+)",\s*"([0-9a-fA-F-]+)",\s*"([^"]+)",\s*(\d+)L,\s*"([0-9a-fA-F]+)"/
  const m = src.match(re)
  if (!version || !server || !build || !m) throw new Error('解析 WindowsImage.java 失败（找不到中文镜像定义）')
  const fileStem = m[2], id = m[3], culture = m[4], size = Number(m[5]), sha256 = m[6]
  return {
    version,
    url: `${server}${id}/${build}${culture}.esd`,
    size,
    sha256,
    name: `Windows11-${version}-Arm64-${fileStem}.esd`,
  }
}

// ---------------------------------------------------------------- multi-threaded download

// One curl process per segment; segments are concatenated into dest at the end.
async function multiDownload(url, dest, { threads = 32, label = '', totalHint = 0, onProgress = null } = {}) {
  let total = Number(totalHint || 0)
  if (!total) total = await probeSize(url)
  if (!total) throw new Error('拿不到文件大小')
  const segDir = `${dest}.parts`
  fs.mkdirSync(segDir, { recursive: true })
  const n = Math.max(1, Math.min(threads, 32))
  const segSize = Math.ceil(total / n)
  const segs = []
  for (let i = 0; i < n; i++) {
    const a = i * segSize
    const b = Math.min(total - 1, a + segSize - 1)
    if (a > b) break
    segs.push({ a, b, file: path.join(segDir, `seg-${i}`), proc: null })
  }
  let speedT = Date.now(), speedB = 0, speed = 0
  let failed = null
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
        if (code !== 0) { failed = `${label}分片失败（code ${code}）：${err.trim().slice(0, 200)}`; return resolve() }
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
    if (cancelled()) {
      for (const s of segs) { if (s.proc) { try { s.proc.kill('SIGTERM') } catch {} } }
      return
    }
    if (onProgress) onProgress(done, total, Math.round(done / total * 1000) / 10, speed)
  }, 1000)
  if (onProgress) onProgress(segBytes(), total, Math.round(segBytes() / total * 1000) / 10, 0)
  try {
    await Promise.all(segs.map((s) => launch(s)))
  } finally {
    clearInterval(timer)
  }
  if (cancelled()) {
    try { fs.rmSync(segDir, { recursive: true, force: true }) } catch {}
    try { fs.rmSync(dest, { force: true }) } catch {}
    throw new Error('cancelled')
  }
  if (failed) throw new Error(failed)
  const fd = fs.openSync(dest, 'w')
  try {
    for (const s of segs) {
      const buf = fs.readFileSync(s.file)
      fs.writeSync(fd, buf, 0, buf.length)
    }
    fs.fsyncSync(fd)
  } finally { fs.closeSync(fd) }
  const size = fs.statSync(dest).size
  if (size !== total) throw new Error(`大小不一致 ${size}/${total}`)
  try { fs.rmSync(segDir, { recursive: true, force: true }) } catch {}
  return total
}

// ---------------------------------------------------------------- main

async function main() {
  const kind = String(state.kind || 'apk')
  log(`worker start kind=${kind} pid=${process.pid}`)
  save({ phase: 'starting', error: '', message: '解析最新版本…', apkResolving: kind === 'apk' || kind === 'all', imageResolving: kind === 'image' || kind === 'all' })
  const rel = await resolveLatest()
  save({ apkVersion: rel.tag })

  if (kind === 'apk' || kind === 'all') {
    const destDir = state.apkDestDir || DOWNLOAD_DIR
    const dest = path.join(destDir, rel.apkName)
    save({ apkPath: dest, apkResolving: false })
    if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
      save({ apkDone: true, apkBytes: fs.statSync(dest).size, apkTotal: fs.statSync(dest).size, apkPercent: 100, message: `APK 已存在：${dest}` })
    } else {
      const urls = [rel.apkUrl, ...ACCELS.map((a) => a(rel.apkUrl))]
      const picked = await pickUrl(urls)
      save({ apkUrl: picked.url, apkTotal: picked.total, apkBytes: 0, apkPercent: 0, phase: 'downloading', message: 'APK 下载中…' })
      log(`apk ${picked.url} total=${picked.total}`)
      await multiDownload(picked.url, dest, {
        threads: Math.min(6, Number(state.threads || 32)),
        label: 'APK ',
        totalHint: picked.total,
        onProgress: (done, total, percent, speed) => save({
          phase: 'downloading', apkBytes: done, apkTotal: total, apkPercent: percent, apkSpeed: speed,
          message: 'APK 下载中…',
        }),
      })
      save({ apkDone: true, apkPath: dest, apkBytes: fs.statSync(dest).size, apkTotal: fs.statSync(dest).size, apkPercent: 100, apkSpeed: 0, message: `APK 下载完成：${dest}` })
    }
  }

  if (kind === 'image' || kind === 'all') {
    const destDir = state.imageDestDir || IMAGE_DIR
    const img = await resolveImage(rel.tag)
    const dest = path.join(destDir, img.name)
    save({ imagePath: dest, imageTotal: img.size, imageResolving: false, imageVersion: img.version })
    if (fs.existsSync(dest) && fs.statSync(dest).size === img.size) {
      save({ imageDone: true, imageBytes: img.size, imagePercent: 100, message: `镜像已存在：${dest}` })
    } else {
      const urls = [img.url]
      const picked = await pickUrl(urls)
      save({ imageUrl: picked.url, imageBytes: 0, imagePercent: 0, phase: 'downloading', message: 'Windows 镜像 下载中…' })
      log(`image ${picked.url} total=${picked.total || img.size}`)
      await multiDownload(picked.url, dest, {
        threads: Number(state.threads || 32),
        label: 'Windows 镜像 ',
        totalHint: img.size,
        onProgress: (done, total, percent, speed) => save({
          phase: 'downloading', imageBytes: done, imageTotal: total, imagePercent: percent, imageSpeed: speed,
          message: 'Windows 镜像 下载中…',
        }),
      })
      save({ imageDone: true, imagePath: dest, imageBytes: fs.statSync(dest).size, imagePercent: 100, imageSpeed: 0, message: `镜像下载完成：${dest}` })
    }
  }
  save({ phase: 'done', percent: 100, message: state.message || '完成' })
  log('worker done')
}

main().catch((e) => {
  const msg = String(e?.message || e)
  log(`ERROR ${e?.stack || msg}`)
  if (msg === 'cancelled') save({ phase: 'cancelled', message: '已中断' })
  else save({ phase: 'error', error: msg, message: `失败：${msg}` })
  process.exitCode = 1
})

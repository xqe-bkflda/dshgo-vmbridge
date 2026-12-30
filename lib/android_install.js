// Android 一键安装工具：AndVM APK 与 Android 17 系统镜像后台多线程下载
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'

const DIR = process.env.VMBRIDGE_DIR || '/root/.dsh/dsh-go/plugins/dshgo-vmbridge'
const JOBS = path.join(DIR, 'jobs')
const WORKER = path.join(DIR, 'lib', 'android_worker.mjs')
const DEFAULT_DEST = '/sdcard/Download/DSH-Go'
const MAX_THREADS = { andvm: 32, android17: 64 }

function objSchema() {
  return { type: 'object', properties: { ok: { type: 'boolean' }, out: { type: 'string' }, error: { type: 'string' } }, additionalProperties: true }
}
function render(args, v) {
  const p = []
  if (v && v.error) p.push('✗ ' + v.error)
  for (const k of ['out', 'hint', 'detail']) { const x = v && v[k]; if (x) p.push(typeof x === 'string' ? x : JSON.stringify(x, null, 1)) }
  return [{ type: 'text', text: (p.join('\n') || JSON.stringify(v, null, 1)).slice(0, 8000) }]
}

function listJobs(kind) {
  try { fs.mkdirSync(JOBS, { recursive: true }) } catch {}
  let files = []
  try { files = fs.readdirSync(JOBS).filter((f) => f.endsWith('.json')) } catch {}
  return files.map((f) => {
    try { return JSON.parse(fs.readFileSync(path.join(JOBS, f), 'utf8')) } catch { return null }
  }).filter((j) => j && (!kind || j.kind === kind)).sort((a, b) => String(b.started || '').localeCompare(String(a.started || '')))
}

function jobText(j) {
  const pct = j.percent != null ? `${j.percent}%` : '—'
  const bytes = j.bytes != null ? formatSize(j.bytes) : '—'
  const total = j.total != null ? formatSize(j.total) : '—'
  const speed = j.speed ? formatSize(j.speed) + '/s' : ''
  return `${j.id}  [${j.kind}]  ${j.phase || '?'}  ${pct}  ${bytes}/${total} ${speed}\n  目标: ${j.dest || j.destDir || '—'}  线程: ${j.threads || '—'}\n  ${j.message || ''}${j.error ? '\n  错误: ' + j.error : ''}`
}

function formatSize(n) {
  n = Number(n || 0)
  if (n < 1024) return `${n} B`
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB'
  if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB'
  return (n / 1073741824).toFixed(2) + ' GB'
}

function cancelJobs(kind, id) {
  const out = []
  for (const j of listJobs(kind)) {
    if (id && j.id !== id) continue
    if (j.phase === 'done' || j.phase === 'cancelled') continue
    const file = path.join(JOBS, `${j.id}.json`)
    try {
      const cur = JSON.parse(fs.readFileSync(file, 'utf8'))
      cur.phase = 'cancelled'
      cur.cancel = true
      cur.message = '已中断'
      fs.writeFileSync(file, JSON.stringify(cur, null, 2))
    } catch {}
    try { if (j.pid) process.kill(j.pid, 'SIGTERM') } catch {}
    try { if (j.dest) fs.rmSync(`${j.dest}.parts`, { recursive: true, force: true }) } catch {}
    out.push(`已中断 ${j.id}`)
  }
  return out
}

function startJob({ kind, threads, destDir, label }) {
  const cap = MAX_THREADS[kind] || 32
  const n = Math.max(1, Math.min(cap, Number(threads) || (kind === 'android17' ? 32 : 8)))
  const dir = String(destDir || DEFAULT_DEST).trim()
  const id = `${kind}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`
  const file = path.join(JOBS, `${id}.json`)
  const job = {
    id, kind, threads: n, destDir: dir,
    phase: 'starting', percent: 0, started: new Date().toISOString(),
    message: '准备中…',
  }
  try {
    fs.mkdirSync(JOBS, { recursive: true })
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(file, JSON.stringify(job, null, 2))
    const log = fs.openSync(path.join(JOBS, `${id}.log`), 'a')
    const p = spawn(process.execPath, [WORKER, file, path.join(JOBS, `${id}.log`)], { detached: true, stdio: ['ignore', log, log] })
    p.unref()
    try { fs.closeSync(log) } catch {}
    return { ok: true, job: { ...job, pid: p.pid } }
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
}

export function createAndroidInstallTools(ctx, defineTool) {
  const specs = {
    andvm: {
      name: 'vm_android_install_andvm',
      label: 'AndVM（Android 虚拟机）APK',
      desc: '一键后台下载安装 AndVM（Android 虚拟机）APK。AI 调用即启动，不阻塞主进程；可通过 andvm.cn/app 动态解析最新版，支持设置线程数（最高 32）和保存目录，用 op=status 查看进度，op=cancel 中断。',
    },
    android17: {
      name: 'vm_android_install_android17',
      label: 'Android 17 系统镜像',
      desc: '一键后台下载 Android 17 系统镜像（AndVM-Lite-Android17-arm64）。AI 调用即启动，不阻塞主进程；支持设置线程数（最高 64）和保存位置，用 op=status 查看进度，op=cancel 中断。',
    },
  }
  for (const [kind, spec] of Object.entries(specs)) {
    ctx.tools.register(defineTool({
      name: spec.name,
      description: spec.desc,
      parameters: {
        op: { type: 'string', description: 'start | status | cancel，默认 start', enum: ['start', 'status', 'cancel'] },
        id: { type: 'string', description: '任务 id（status/cancel 时可指定）' },
        threads: { type: 'number', description: `下载线程数（1-${MAX_THREADS[kind]}）` },
        destDir: { type: 'string', description: `保存目录，默认 ${DEFAULT_DEST}` },
      },
      output: { schema: objSchema(), render },
      timeoutMs: 30000,
      execute: async (a) => {
        const op = String(a?.op || 'start').toLowerCase()
        if (op === 'status') {
          const list = listJobs(kind).filter((j) => !a?.id || j.id === a.id)
          return { ok: true, out: list.length ? list.map(jobText).join('\n\n') : `没有 ${spec.label} 下载任务。` }
        }
        if (op === 'cancel') {
          const out = cancelJobs(kind, a?.id)
          return { ok: true, out: out.join('\n') || '没有进行中的任务。' }
        }
        if (op === 'start') {
          const threads = a?.threads != null ? Number(a.threads) : undefined
          if (threads != null && (!Number.isFinite(threads) || threads < 1 || threads > MAX_THREADS[kind])) {
            return { ok: false, error: `线程数需在 1-${MAX_THREADS[kind]} 之间` }
          }
          const r = startJob({ kind, threads, destDir: a?.destDir })
          if (!r.ok) return { ok: false, error: r.error }
          return {
            ok: true,
            out: `已启动后台任务 ${r.job.id}：下载 ${spec.label}（${r.job.threads} 线程，保存到 ${r.job.destDir}），不阻塞主进程。`,
            hint: `用 ${spec.name} op=status 查看进度，op=cancel 中断。下载完成后让用户自行打开安装。`,
            job: { id: r.job.id, kind, threads: r.job.threads, destDir: r.job.destDir },
          }
        }
        return { ok: false, error: `不认识的 op：${op}` }
      },
    }))
  }
}

export { listJobs, jobText, cancelJobs, startJob }

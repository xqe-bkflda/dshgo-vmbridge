// dshgo-vmbridge · 虚拟机桥 v2.0.0
// Android 虚拟机（adb） + PocketNT Windows 11 虚拟机（投屏）
// 统一面板，分区清晰；工具统一 vm_android_* / vm_windows_*。

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { createAndroidTools, devices, devicesAny, persist } from './android.js'
import { createAndroidLan } from './android_lan.js'
import { createAndroidInstallTools, listJobs as listAndroidJobs, startJob } from './android_install.js'
import { createWindowsTools, createLan, savePort, readConf, refreshConf, getStatus } from './windows.js'

export const name = 'dshgo-vmbridge'
export const inject = ['tools']

const DIR = process.env.VMBRIDGE_DIR || '/root/.dsh/dsh-go/plugins/dshgo-vmbridge'
const PHONE_DIR = process.env.VMBRIDGE_PHONE_DIR || '/sdcard/PocketNT'
const DEFAULT_PORT = 8590

function loadState() {
  try { return JSON.parse(fs.readFileSync(path.join(DIR, '.state.json'), 'utf8')) } catch { return {} }
}

let winLan = null
let andLan = null

function field(event, key) {
  const v = event && event.value
  if (v == null) return ''
  if (typeof v === 'string' || typeof v === 'number') return String(v)
  if (typeof v !== 'object') return ''
  const cands = [v.data && v.data[key], v[key], v['data.' + key], v.value, v.text]
  for (const c of cands) if (c !== undefined && c !== null && c !== '') return String(c)
  return ''
}

function activeSerials() {
  return devicesAny().filter((d) => d.state === 'device').map((d) => d.serial)
}

function fmtSize(n) {
  n = Number(n || 0)
  if (n < 1024) return `${n} B`
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB'
  if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB'
  return (n / 1073741824).toFixed(2) + ' GB'
}

function downloadSection() {
  const jobs = listAndroidJobs()
  const lines = jobs.slice(0, 4).map((j) => {
    const p = j.percent != null ? `${j.percent}%` : '—'
    return `${j.kind === 'android17' ? 'Android 17' : 'AndVM'} · ${j.phase || '?'} · ${p} · ${fmtSize(j.bytes || 0)}/${fmtSize(j.total || 0)} · ${j.threads || '—'}线程 · ${j.message || ''}`
  })
  return lines.length ? lines.join('\n') : '暂无下载任务。AI 可调用 vm_android_install_andvm / vm_android_install_android17 后台下载。'
}

function makePanel(ctx) {
  ctx.dshGo.panel('vmbridge', {
    view: () => ({
      v: 2,
      type: 'stack',
      title: '虚拟机桥',
      children: [
        { type: 'text', text: { $: 'data.androidText' }, tone: 'muted' },
        { type: 'list', items: { $: 'data.androidDevices' } },
        { type: 'text', text: { $: 'data.androidLan' }, tone: 'muted' },
        { type: 'actions', items: [
          { label: 'Android 局域网', action: 'android_lan' },
          { label: '扫描 adb', action: 'android_scan' },
        ] },
        { type: 'text', text: { $: 'data.windowsText' }, tone: 'muted' },
        { type: 'form', submitLabel: '保存 Windows 端口', submit: 'windows_port', children: [
          { type: 'textField', label: '端口', bind: 'data.winPort', placeholder: '8590', required: true, value: { $: 'data.winPort' } },
        ] },
        { type: 'text', text: { $: 'data.windowsLan' }, tone: 'muted' },
        { type: 'actions', items: [
          { label: 'Windows 局域网', action: 'windows_lan' },
          { label: '刷新', action: 'refresh' },
        ] },
        { type: 'text', text: { $: 'data.downloads' }, tone: 'muted' },
        { type: 'actions', items: [
          { label: '下载 AndVM APK', action: 'dl_andvm' },
          { label: '下载 Android 17', action: 'dl_android17' },
        ] },
      ],
    }),
    data: (scope, emit) => {
      let stop = false
      const tick = async () => {
        if (stop) return
        const live = devicesAny()
        const online = activeSerials()
        const conf = refreshConf()
        const st = await getStatus()
        const al = andLan ? andLan.info() : { running: false }
        const wl = winLan ? winLan.info() : { running: false }
        const model = {
          androidText: `Android 虚拟机 · 已注册 ${live.length} 台 · 在线 ${online.length} 台 · adb ${process.env.ADB_BIN || 'adb'}`,
          androidDevices: live.map((d) => {
            const m = online.includes(d.serial)
            return {
              title: d.name ? `${d.name}  ${d.serial}` : d.serial,
              subtitle: m ? '在线' : '离线',
              trailing: m ? '●' : '○',
            }
          }),
          androidLan: al.running ? `Android 局域网：${al.addresses?.[0]?.address || '—'}:${al.port} · 密钥 ${al.key} · 浏览器打开 /?k=<密钥>` : 'Android 局域网：未开启',
          windowsText: `PocketNT Windows · ${st.ok ? `在线（${st.user || 'user'} / ${st.os || 'Windows 11'}，端口 ${st.port || conf.port || DEFAULT_PORT}）` : '未连接（在 Windows 里运行 D:\\PocketNT\\pntwatch.exe）'}`,
          winPort: String(conf.port || loadState().port || DEFAULT_PORT),
          windowsLan: wl.running ? `Windows 局域网：${wl.address || '—'}:${wl.port} · 密钥 ${wl.key}` : 'Windows 局域网：未开启',
          downloads: downloadSection(),
        }
        emit(model)
      }
      tick()
      const timer = setInterval(tick, 3000)
      return () => { stop = true; clearInterval(timer) }
    },
    actions: {
      android_scan: async () => {
        const { scanAdb } = await import('./android.js')
        const found = await scanAdb()
        for (const addr of found) {
          if (!devices.some((d) => d.serial === addr)) devices.push({ name: '', serial: addr, lastUsed: Date.now() })
        }
        persist()
        return { refresh: true, toast: found.length ? `扫到并登记 ${found.length} 个 adb 端口` : '没扫到 adb 端口' }
      },
      android_lan: () => {
        const i = andLan ? andLan.info() : null
        if (!i || !i.running) return { toast: 'Android 局域网服务未启动', refresh: true }
        const url = i.urls?.[0] || ''
        return { copy: url, toast: url ? '已复制 Android 局域网链接' : '没有可用局域网地址', refresh: true }
      },
      windows_lan: () => {
        const i = winLan ? winLan.info() : null
        if (!i || !i.running) return { toast: 'Windows 局域网服务未启动', refresh: true }
        const url = i.urls?.[0] || ''
        return { copy: url, toast: url ? '已复制 Windows 局域网链接' : '没有可用局域网地址', refresh: true }
      },
      windows_port: (scope, event) => {
        const r = savePort(field(event, 'winPort'))
        return { refresh: true, toast: r.ok ? `已保存端口 ${r.port}，重启 pntview.exe 生效` : (r.error || '端口不对').slice(0, 60) }
      },
      dl_andvm: () => {
        const running = listAndroidJobs('andvm').some((j) => j.phase === 'downloading' || j.phase === 'resolving' || j.phase === 'starting')
        if (running) return { toast: 'AndVM 已在后台下载中', refresh: true }
        const r = startJob({ kind: 'andvm' })
        return { refresh: true, toast: r.ok ? `已启动后台下载 ${r.job.id}` : (r.error || '启动失败').slice(0, 60) }
      },
      dl_android17: () => {
        const running = listAndroidJobs('android17').some((j) => j.phase === 'downloading' || j.phase === 'resolving' || j.phase === 'starting')
        if (running) return { toast: 'Android 17 已在后台下载中', refresh: true }
        const r = startJob({ kind: 'android17' })
        return { refresh: true, toast: r.ok ? `已启动后台下载 ${r.job.id}` : (r.error || '启动失败').slice(0, 60) }
      },
      refresh: () => ({ refresh: true, toast: '已刷新' }),
    },
  })
}

export function apply(ctx) {
  let dts = null
  try {
    const req = createRequire('/opt/dsh/node_modules/@deepseek-ai/dsh-tools/package.json')
    dts = req('/opt/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js')
  } catch {}

  winLan = createLan({
    port: 8591,
    getUpstream: () => {
      const c = readConf()
      return { port: c.port || loadState().port || DEFAULT_PORT, key: c.key || loadState().key || '' }
    },
  })
  winLan.start()

  andLan = createAndroidLan({ port: 8592, getDevices: activeSerials })
  andLan.start()

  ctx.effect?.(() => () => {
    try { winLan.stop() } catch {}
    try { andLan.stop() } catch {}
  })

  if (dts && typeof dts.defineTool === 'function') {
    createAndroidTools(ctx, dts.defineTool)
    createAndroidInstallTools(ctx, dts.defineTool)
    createWindowsTools(ctx, dts.defineTool, winLan)
  }

  ctx.inject(['dshGo'], (ctx) => makePanel(ctx))
}

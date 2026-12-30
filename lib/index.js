// dshgo-vmbridge · 虚拟机桥 v2.0.5
// Android 虚拟机（adb） + PocketNT Windows 11 虚拟机（投屏）
// 只注册 AI 工具；下载 AndVM / Android 17 由专门的工具完成，不占面板。

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { createAndroidTools, devices, devicesAny, persist, setActive, markUsed, adb } from './android.js'
import { createAndroidLan } from './android_lan.js'
import { createAndroidInstallTools } from './android_install.js'
import { createWindowsTools, createLan, savePort, readConf, refreshConf, getStatus } from './windows.js'

export const name = 'dshgo-vmbridge'
export const inject = ['tools']

const DIR = process.env.VMBRIDGE_DIR || '/root/.dsh/dsh-go/plugins/dshgo-vmbridge'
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
  const cands = [v.data && v.data[key], v[key], v['data.' + key], v.data && v.data['data.' + key], v.value, v.text]
  for (const c of cands) if (c !== undefined && c !== null && c !== '') return String(c)
  const flat = []
  const walk = (o, d) => {
    if (d > 4 || o == null) return
    if (typeof o !== 'object') { flat.push(o); return }
    for (const k of Object.keys(o)) walk(o[k], d + 1)
  }
  walk(v, 0)
  return String(flat.find((x) => /^\s*[\d\uff10-\uff19]{1,5}\s*$/.test(String(x))) ?? flat[0] ?? '')
}

function activeSerials() {
  return devicesAny().filter((d) => d.state === 'device').map((d) => d.serial)
}

function makePanel(ctx) {
  ctx.dshGo.panel('vmbridge', {
    view: (scope, caps) => {
      const en = String(caps && caps.locale || '').startsWith('en')
      const t = (zh, e) => en ? e : zh
      return {
        v: 2,
        type: 'stack',
        title: t('虚拟机桥', 'VM Bridge'),
        accent: 'teal',
        children: [
          { type: 'text', text: 'AndVM Android', style: { size: 'title', weight: 'bold' } },
          { type: 'keyValue', items: [
            [t('权限', 'Root'), { $: 'data.andRoot' }],
            [t('端口', 'Port'), { $: 'data.adbPort' }],
          ] },
          { type: 'form', submitLabel: t('保存端口', 'Save port'), submit: 'android_port', children: [
            { type: 'textField', label: t('adb 端口', 'adb port'), bind: 'data.adbPort',
              placeholder: '56103', required: true, value: { $: 'data.adbPort' } },
          ] },
          { type: 'actions', items: [
            { label: t('复制局域网观看链接', 'Copy LAN view link'), action: 'android_lan', icon: 'copy' },
            { label: t('刷新', 'Refresh'), action: 'android_refresh', icon: 'refresh' },
          ] },
          { type: 'text', text: t('PocketNT Windows', 'PocketNT Windows'), style: { size: 'title', weight: 'bold' } },
          { type: 'keyValue', items: [
            [t('状态', 'Status'), { $: 'data.winStatus' }],
            [t('用户 / 系统', 'User / OS'), { $: 'data.winUser' }],
            [t('端口', 'Port'), { $: 'data.winPortText' }],
            [t('局域网', 'LAN'), { $: 'data.winLan' }],
          ] },
          { type: 'form', submitLabel: t('保存端口', 'Save port'), submit: 'windows_port', children: [
            { type: 'textField', label: t('pntview 端口', 'pntview port'), bind: 'data.winPort',
              placeholder: '8590', required: true, value: { $: 'data.winPort' } },
          ] },
          { type: 'actions', items: [
            { label: t('复制局域网观看链接', 'Copy LAN view link'), action: 'windows_lan', icon: 'copy' },
            { label: t('刷新', 'Refresh'), action: 'refresh', icon: 'refresh' },
          ] },
          { type: 'callout', tone: 'info', text: t(
            '局域网链接带本次启动生成的随机密钥；Android 与 Windows 的链接分别复制。安装 AndVM / Android 17 可直接交给 AI 调用对应工具。',
            'LAN links carry a random key regenerated on each start. Copy Android and Windows links separately. Ask the AI to call the install tools for AndVM / Android 17.',
          ) },
        ],
      }
    },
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
        let andRoot = '—'
        const cur = online[0]
        if (cur) {
          try {
            const r = adb(['-s', cur, 'shell', 'su -c id'], 8)
            andRoot = /uid=0/.test(r.out || '') ? 'root' : '非 root'
          } catch { andRoot = '—' }
        }
        emit({
          andRoot,
          winStatus: st.ok ? '在线' : '未连接',
          winUser: st.ok ? `${st.user || 'user'} / ${st.os || 'Windows 11'}` : '—',
          winPortText: String(conf.port || loadState().port || DEFAULT_PORT),
          winPort: String(conf.port || loadState().port || DEFAULT_PORT),
          adbPort: String(cur ? cur.split(':').pop() : (loadState().serial || '').split(':').pop() || ''),
          winLan: wl.running ? '已开启' : '未开启',
        })
      }
      tick()
      const timer = setInterval(tick, 3000)
      return () => { stop = true; clearInterval(timer) }
    },
    actions: {
      android_port: (scope, event) => {
        const raw = field(event, 'adbPort').normalize('NFKC').replace(/[\s\u3000]+/g, '').trim()
        const m = raw.match(/(?::|^)(\d{1,5})$/)
        const port = m ? m[1] : raw
        if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
          return { refresh: true, toast: `端口不对：收到 ${JSON.stringify(String(raw)).slice(0, 40)}` }
        }
        const serial = `127.0.0.1:${Number(port)}`
        const old = devices.find((d) => d.serial === serial)
        if (old) old.lastUsed = Date.now()
        else devices.push({ name: '', serial, lastUsed: Date.now() })
        setActive(serial)
        markUsed(serial)
        persist()
        adb(['disconnect', serial], 8)
        adb(['connect', serial], 15)
        return { refresh: true, toast: `已保存并连接 adb 端口 ${Number(port)}` }
      },
      android_refresh: async () => {
        const { scanAdb } = await import('./android.js')
        const found = await scanAdb()
        for (const addr of found) {
          if (!devices.some((d) => d.serial === addr)) devices.push({ name: '', serial: addr, lastUsed: Date.now() })
        }
        persist()
        return { refresh: true, toast: found.length ? `扫到 ${found.length} 个 adb 端口` : '已刷新' }
      },
      android_lan: () => {
        const i = andLan ? andLan.info() : null
        if (!i || !i.running) return { toast: 'Android 局域网服务未启动', refresh: true }
        const url = i.urls?.[0] || ''
        return { copy: url, toast: url ? '已复制局域网观看链接' : '没有可用局域网地址', refresh: true }
      },
      windows_lan: () => {
        const i = winLan ? winLan.info() : null
        if (!i || !i.running) return { toast: 'Windows 局域网服务未启动', refresh: true }
        const url = i.urls?.[0] || ''
        return { copy: url, toast: url ? '已复制局域网观看链接' : '没有可用局域网地址', refresh: true }
      },
      windows_port: (scope, event) => {
        const r = savePort(field(event, 'winPort'))
        return { refresh: true, toast: r.ok ? `已保存端口 ${r.port}，重启 pntview.exe 生效` : (r.error || '端口不对').slice(0, 60) }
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

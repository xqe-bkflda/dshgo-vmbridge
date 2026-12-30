// dshgo-vmbridge 完全体：Android 虚拟机（adb）+ PocketNT Windows 虚拟机（投屏），
// 一个插件、一个面板、统一 vm_android_* / vm_windows_* 工具命名。

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { createAndroidTools, devicesAny, resolveSerial, adb, scanAdb } from './android.js'
import { androidPanelParts, androidPanelActions, getAndroidPanelState } from './android_panel.js'
import { createWindowsTools, createLan, savePort, readConf, refreshConf, baseUrl, getStatus, filesInfo } from './windows.js'

export const name = 'dshgo-vmbridge'
export const inject = ['tools']

const DIR = process.env.VMBRIDGE_DIR || '/root/.dsh/dsh-go/plugins/dshgo-vmbridge'
const PHONE_DIR = process.env.VMBRIDGE_PHONE_DIR || '/sdcard/PocketNT'
const DEFAULT_PORT = 8590

function loadState() {
  try { return JSON.parse(fs.readFileSync(path.join(DIR, '.state.json'), 'utf8')) } catch { return {} }
}

let winPortSeed = String(readConf().port || loadState().port || DEFAULT_PORT)

function pickPort(event) {
  const v = event && event.value
  if (v == null) return ''
  if (typeof v === 'string' || typeof v === 'number') return String(v)
  if (typeof v !== 'object') return ''
  const cands = [v.data && v.data.port, v.port, v['data.port'], v.value, v.text]
  for (const c of cands) if (c !== undefined && c !== null && c !== '') return c
  return ''
}

let currentLan = null

const winPanelActions = {
  refresh: () => {
    winPortSeed = String(readConf().port || loadState().port || DEFAULT_PORT)
    return { refresh: true, toast: '已刷新' }
  },
  setport: (scope, event) => {
    const r = savePort(pickPort(event))
    if (!r.ok) return { toast: r.error.slice(0, 60), refresh: true }
    winPortSeed = String(r.port)
    return { refresh: true, toast: `已保存端口 ${r.port}，重启 pntview.exe 生效` }
  },
  copykey: (scope, event, caps) => {
    const li = currentLan ? currentLan.info() : { running: false }
    if (!li.running) return { toast: '局域网转发没开' }
    const url = li.urls?.[0] || `http://${li.address || '127.0.0.1'}:${li.port}/?k=${li.key}`
    return { copy: url, toast: '已复制链接地址' }
  },
}

function makePanel(ctx, lan) {
  currentLan = lan
  const { panelSelected, panelEnRef } = getAndroidPanelState()
  ctx.dshGo.panel('vmbridge', {
    v: 2,
    type: 'stack',
    title: (caps) => String(caps && caps.locale || '').startsWith('en') ? 'VM Bridge' : '虚拟机桥 · 完全体',
    view: (scope, caps) => {
      const en = String(caps && caps.locale || '').startsWith('en')
      panelEnRef.v = en
      return {
        v: 2,
        type: 'stack',
        title: en ? 'VM Bridge (Android + PocketNT Windows)' : '虚拟机桥（Android + PocketNT Windows）',
        children: [
          { type: 'text', text: en ? 'Android VM (adb)' : 'Android 虚拟机（adb）', tone: 'muted' },
          ...androidPanelParts.view(scope, caps).children,
          { type: 'text', text: en ? 'PocketNT Windows (pntview)' : 'PocketNT Windows 投屏', tone: 'muted' },
          { type: 'keyValue', items: [
            [en ? 'User' : '用户名', { $: 'data.user' }],
            [en ? 'Port' : '端口', { $: 'data.port' }],
            [en ? 'OS' : '系统', { $: 'data.os' }],
            [en ? 'Admin' : '管理员', { $: 'data.admin' }],
          ] },
          { type: 'form', submitLabel: en ? 'Connect & save' : '连接并保存', submit: 'windows_setport', children: [
            { type: 'textField', label: en ? 'Port (can ask AI to change)' : '端口设置(可以叫ai帮你改)', bind: 'data.port',
              placeholder: '8590', required: true, value: { $: 'data.port' } },
          ] },
          { type: 'text', text: en ? 'LAN forward (new key each start)' : '局域网转发（每次启动换密钥）', tone: 'muted' },
          { type: 'keyValue', items: [
            [en ? 'Address' : '地址', { $: 'data.lanUrl' }],
            [en ? 'Key' : '密钥', { $: 'data.lanKey' }],
          ] },
          { type: 'actions', items: [
            { label: en ? 'Copy link' : '复制链接地址', action: 'windows_copykey' },
            { label: en ? 'Refresh' : '刷新', action: 'windows_refresh' },
          ] },
          { type: 'text', text: { $: 'data.hint' }, tone: 'muted' },
        ],
      }
    },
    data: (scope, emit, caps) => {
      const en = String(caps && caps.locale || '').startsWith('en')
      panelEnRef.v = en
      let stop = false
      let lastSig = null
      let androidEmit = null
      const androidData = androidPanelParts.data
      // reuse Android data tick with a shim emit that prefixes its keys
      const androidShim = (m) => { androidEmit = m; emit(m) }
      const stopAndroid = androidData(scope, androidShim, caps)
      const tick = async () => {
        if (stop) return
        const s = await getStatus()
        const conf = refreshConf()
        const p = conf.port || loadState().port || DEFAULT_PORT
        if (s.ok && s.port) winPortSeed = String(s.port)
        else if (String(p) !== winPortSeed && !s.ok) winPortSeed = String(p)
        const admin = s.ok ? (s.admin ? (en ? 'yes' : '有') : (en ? 'no' : '无')) : '—'
        const li = currentLan ? currentLan.info() : { running: false }
        const model = {
          ...(androidEmit || {}),
          user: s.ok ? (s.user || 'user') : '—',
          port: winPortSeed,
          os: s.ok ? (s.os || 'Windows 11') : '—',
          admin,
          lanUrl: li.running ? `http://${li.address || '<本机>'}:${li.port}/` : '未开启',
          lanKey: li.running ? li.key : '—',
          hint: s.ok
            ? (en ? 'Port and key live in D:\\PocketNT\\pntview.conf. Changing port needs restarting pntview.exe.' : '端口和密钥在 D:\\PocketNT\\pntview.conf；改端口后重启 Windows 里的 pntview.exe 生效。')
            : (en ? 'Offline. Run D:\\PocketNT\\pntwatch.exe inside Windows once; it starts pntview.exe and autostarts from then on.' : '未连接。在 Windows 里双击运行一次 D:\\PocketNT\\pntwatch.exe，它会自动启动 pntview.exe，之后随桌面自启动。'),
        }
        const sig = JSON.stringify(model)
        if (sig === lastSig) return
        lastSig = sig
        emit(model)
      }
      tick()
      const timer = setInterval(tick, 4000)
      return () => { stop = true; clearInterval(timer); try { stopAndroid && stopAndroid() } catch {} }
    },
    actions: {
      ...Object.fromEntries(Object.entries(androidPanelActions).map(([k, v]) => [`android_${k}`, v])),
      ...Object.fromEntries(Object.entries(winPanelActions).map(([k, v]) => [`windows_${k}`, v])),
    },
  })
}

export function apply(ctx) {
  let dts = null
  try {
    const req = createRequire('/opt/dsh/node_modules/@deepseek-ai/dsh-tools/package.json')
    dts = req('/opt/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js')
  } catch {}

  const lan = createLan({
    port: 8591,
    getUpstream: () => {
      const c = readConf()
      return { port: c.port || loadState().port || DEFAULT_PORT, key: c.key || loadState().key || '' }
    },
  })
  lan.start()
  ctx.effect?.(() => () => { try { lan.stop() } catch {} })

  if (dts && typeof dts.defineTool === 'function') {
    createAndroidTools(ctx, dts.defineTool)
    createWindowsTools(ctx, dts.defineTool, lan)
  }

  ctx.inject(['dshGo'], (ctx) => makePanel(ctx, lan))
}

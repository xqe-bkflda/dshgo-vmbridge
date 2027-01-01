// dshgo-vmbridge · 虚拟机桥
// Android 虚拟机（adb） + PocketNT Windows 11 虚拟机（投屏）
// 既跑在 DSH Go（原生面板），也跑在 DSH 本体（Web 设置页 + 工具）。

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { PLUGIN_DIR as DIR } from './paths.js'
import { createAndroidTools, devices, devicesAny, persist, setActive, markUsed, adb } from './android.js'
import { createAndroidLan } from './android_lan.js'
import { createAndroidInstallTools } from './android_install.js'
import { createWindowsTools, createLan, savePort, readConf, refreshConf, getStatus, winHost } from './windows.js'
import { compactTools } from './compact.js'

export const name = 'dshgo-vmbridge'
export const inject = ['tools']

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

// 面板/路由输入的 adb 地址：纯端口 → 127.0.0.1:端口；host:端口原样保留（局域网无线调试）。
function parseAdbAddr(raw) {
  const s = String(raw == null ? '' : raw).normalize('NFKC').replace(/[\s\u3000]+/g, '').trim()
  if (!s) return ''
  const m = s.match(/^(.*):(\d{1,5})$/)
  if (m) {
    const host = m[1] || '127.0.0.1'
    const port = Number(m[2])
    if (port < 1 || port > 65535) return ''
    if (!/^[\w.\-]+$/.test(host)) return ''
    return `${host}:${port}`
  }
  if (/^\d{1,5}$/.test(s)) {
    const port = Number(s)
    if (port < 1 || port > 65535) return ''
    return `127.0.0.1:${port}`
  }
  return ''
}

function activeSerials() {
  return devicesAny().filter((d) => d.state === 'device').map((d) => d.serial)
}

// 解析宿主自带的 @deepseek-ai/dsh-tools。DSH Go 装在 /opt/dsh，DSH 本体装在任意位置，
// 所以先按环境变量 / 插件目录 / profile 目录找，再退回 /opt/dsh。
function resolveDefineTool() {
  const bases = []
  if (process.env.DSH_INSTALL_DIR) bases.push(process.env.DSH_INSTALL_DIR)
  if (process.env.DSH_PROFILE_DIR) bases.push(process.env.DSH_PROFILE_DIR)
  let p = DIR
  for (let i = 0; i < 6 && p && p !== path.dirname(p); i++) { bases.push(p); p = path.dirname(p) }
  bases.push('/opt/dsh/node_modules/@deepseek-ai/dsh')
  const seen = new Set()
  for (const b of bases) {
    if (!b || seen.has(b)) continue
    seen.add(b)
    try {
      const req = createRequire(path.join(b, 'package.json'))
      const m = req('@deepseek-ai/dsh-tools')
      if (m && typeof m.defineTool === 'function') return m.defineTool
    } catch {}
    try {
      const req = createRequire(path.join(b, 'package.json'))
      const m = req('@deepseek-ai/dsh-tools/lib/index.js')
      if (m && typeof m.defineTool === 'function') return m.defineTool
    } catch {}
  }
  return null
}

function makeAndroidLanTool(defineTool) {
  const objSchema = { type: 'object', properties: { ok: { type: 'boolean' }, out: { type: 'string' }, error: { type: 'string' } }, additionalProperties: true }
  const render = (args, v) => [{ type: 'text', text: (v && (v.out || v.error)) ? String(v.out || v.error).slice(0, 4000) : JSON.stringify(v, null, 1).slice(0, 4000) }]
  return defineTool({
    name: 'vm_android_lan',
    description: '把 Android 虚拟机投屏/输入转发到局域网（0.0.0.0，默认 8592）。返回带随机密钥的访问链接：局域网设备打开先输密钥才能看画面、点击、输入；每次启动插件换新密钥。action: on 开启 / off 关闭 / status 查看。',
    parameters: {
      action: { type: 'string', description: 'on | off | status，默认 status' },
      port: { type: 'number', description: '局域网端口（可选，默认 8592）' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 20000,
    execute: async (a) => {
      const act = String(a.action || 'status').toLowerCase()
      if (!andLan) return { ok: false, error: 'Android 局域网服务未初始化' }
      if (act === 'off') {
        andLan.stop()
        return { ok: true, out: 'Android 局域网转发已关闭' }
      }
      if (act === 'on' && a.port) {
        const n = Math.round(Number(a.port) || 0)
        if (!(n >= 1 && n <= 65535)) return { ok: false, error: '端口必须是 1-65535 的整数' }
        if (andLan.state.running) andLan.stop()
        andLan.state.port = n
      }
      if (act === 'on' || !andLan.state.running) await andLan.start()
      const info = andLan.info()
      if (!info.running) return { ok: false, error: info.error || 'Android 局域网服务没有起来', port: info.port }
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
  })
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
            [t('地址', 'Address'), { $: 'data.adbPort' }],
            [t('局域网', 'LAN'), { $: 'data.andLan' }],
          ] },
          { type: 'form', submitLabel: t('保存端口', 'Save port'), submit: 'android_port', children: [
            { type: 'textField', label: t('adb 地址（端口或 IP:端口）', 'adb host:port'), bind: 'data.adbPort',
              placeholder: '56103 或 192.168.1.36:38881', required: true, value: { $: 'data.adbPort' } },
          ] },
          { type: 'actions', items: [
            { label: t('复制局域网观看链接', 'Copy LAN view link'), action: 'android_lan', icon: 'copy' },
            { label: t('刷新', 'Refresh'), action: 'android_refresh', icon: 'refresh' },
          ] },
          { type: 'text', text: t('PocketNT Windows', 'PocketNT Windows'), style: { size: 'title', weight: 'bold' } },
          { type: 'keyValue', items: [
            [t('状态', 'Status'), { $: 'data.winStatus' }],
            [t('用户 / 系统', 'User / OS'), { $: 'data.winUser' }],
            [t('地址', 'Address'), { $: 'data.winPortText' }],
            [t('局域网', 'LAN'), { $: 'data.winLan' }],
          ] },
          { type: 'form', submitLabel: t('保存地址', 'Save address'), submit: 'windows_port', children: [
            { type: 'textField', label: t('pntview 地址（端口或 IP:端口）', 'pntview host:port'), bind: 'data.winPort',
              placeholder: '8590 / 192.168.1.36:8590', required: true, value: { $: 'data.winPort' } },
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
        const online = activeSerials()
        const conf = refreshConf()
        const st = await getStatus()
        const wl = winLan ? winLan.info() : { running: false }
        const al = andLan ? andLan.info() : { running: false }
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
          andLan: al.running ? '已开启' : '未开启',
          winStatus: st.ok ? '在线' : '未连接',
          winUser: st.ok ? `${st.user || 'user'} / ${st.os || 'Windows 11'}` : '—',
          winPortText: `${winHost()}:${conf.port || loadState().port || DEFAULT_PORT}`,
          winPort: `${winHost()}:${conf.port || loadState().port || DEFAULT_PORT}`,
          adbPort: String(cur || loadState().serial || ''),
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
        const serial = parseAdbAddr(raw)
        if (!serial) {
          return { refresh: true, toast: `地址不对：收到 ${JSON.stringify(String(raw)).slice(0, 40)}` }
        }
        const old = devices.find((d) => d.serial === serial)
        if (old) old.lastUsed = Date.now()
        else devices.push({ name: '', serial, lastUsed: Date.now() })
        setActive(serial)
        markUsed(serial)
        persist()
        adb(['disconnect', serial], 8)
        adb(['connect', serial], 15)
        return { refresh: true, toast: `已保存并连接 adb ${serial}` }
      },
      android_lan: () => {
        const i = andLan ? andLan.info() : null
        if (!i || !i.running) return { toast: 'Android 局域网服务未启动', refresh: true }
        const url = i.urls?.[0] || ''
        return { copy: url, toast: url ? '已复制 Android 局域网观看链接' : '没有可用局域网地址', refresh: true }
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
      windows_lan: () => {
        const i = winLan ? winLan.info() : null
        if (!i || !i.running) return { toast: 'Windows 局域网服务未启动', refresh: true }
        const url = i.urls?.[0] || ''
        return { copy: url, toast: url ? '已复制局域网观看链接' : '没有可用局域网地址', refresh: true }
      },
      windows_port: (scope, event) => {
        const r = savePort(field(event, 'winPort'))
        return { refresh: true, toast: r.ok ? `已保存地址 ${r.addr}${r.host ? '，重启 pntview.exe 生效' : ''}` : (r.error || '端口不对').slice(0, 60) }
      },
      refresh: () => ({ refresh: true, toast: '已刷新' }),
    },
  })
}

// DSH 本体的 Web 设置页接口：同源、仅 owner 可访问。
function registerWebRoutes(ctx) {
  const json = (res, code, obj) => {
    res.statusCode = code
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(JSON.stringify(obj))
  }
  const ownerOnly = (peer) => !(peer && peer.principal && peer.principal.kind && peer.principal.kind !== 'owner')

  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'prefix',
      path: '/api/dshgo-vmbridge',
      auth: 'required',
      handler: async (req, res, peer) => {
        if (!ownerOnly(peer)) return json(res, 403, { error: 'owner-only' })
        try {
          const u = new URL(req.url ?? '/', 'http://127.0.0.1')
          const sub = u.pathname.slice('/api/dshgo-vmbridge'.length) || '/'
          if (sub === '/status' && (req.method === 'GET' || req.method === 'HEAD')) {
            const online = activeSerials()
            const conf = refreshConf()
            const st = await getStatus()
            const wl = winLan ? winLan.info() : { running: false }
            const al = andLan ? andLan.info() : { running: false }
            let andRoot = '—'
            const cur = online[0]
            if (cur) {
              try {
                const r = adb(['-s', cur, 'shell', 'su -c id'], 8)
                andRoot = /uid=0/.test(r.out || '') ? 'root' : '非 root'
              } catch { andRoot = '—' }
            }
            return json(res, 200, {
              android: {
                root: andRoot,
                addr: String(cur || loadState().serial || ''),
                port: String(cur ? cur.split(':').pop() : (loadState().serial || '').split(':').pop() || ''),
                devices: devices.length,
                lan: { running: !!al.running, port: al.port, urls: al.urls || [], error: al.error || '' },
              },
              windows: {
                ok: !!st.ok,
                status: st.ok ? '在线' : '未连接',
                user: st.ok ? `${st.user || 'user'} / ${st.os || 'Windows 11'}` : '—',
                port: String(conf.port || loadState().port || DEFAULT_PORT),
                host: conf.host || '0.0.0.0',
                remote: winHost(),
                addr: `${winHost()}:${conf.port || loadState().port || DEFAULT_PORT}`,
                lan: { running: !!wl.running, port: wl.port, urls: wl.urls || [], error: wl.error || '' },
              },
            })
          }
          if (sub === '/android/port' && req.method === 'POST') {
            const addr = u.searchParams.get('addr') || u.searchParams.get('port') || ''
            const serial = parseAdbAddr(addr)
            if (!serial) return json(res, 400, { error: '地址不对' })
            const old = devices.find((d) => d.serial === serial)
            if (old) old.lastUsed = Date.now()
            else devices.push({ name: '', serial, lastUsed: Date.now() })
            setActive(serial)
            markUsed(serial)
            persist()
            adb(['disconnect', serial], 8)
            adb(['connect', serial], 15)
            return json(res, 200, { ok: true, port: Number(serial.split(':').pop()), addr: serial })
          }
          if (sub === '/windows/port' && req.method === 'POST') {
            const r = savePort(u.searchParams.get('addr') || u.searchParams.get('port') || '')
            return json(res, r.ok ? 200 : 400, r.ok ? { ok: true, port: r.port, host: r.host, addr: r.addr } : { error: r.error || '端口不对' })
          }
          if (sub === '/refresh' && req.method === 'POST') {
            const { scanAdb } = await import('./android.js')
            const found = await scanAdb()
            for (const addr of found) {
              if (!devices.some((d) => d.serial === addr)) devices.push({ name: '', serial: addr, lastUsed: Date.now() })
            }
            persist()
            return json(res, 200, { ok: true, found: found.length })
          }
          return json(res, 404, { error: 'not-found' })
        } catch (e) {
          return json(res, 500, { error: String(e?.message || e) })
        }
      },
    }), 'dshgo-vmbridge: web panel api')
  })
}

export function apply(ctx) {
  const defineTool = resolveDefineTool()

  winLan = createLan({
    port: 8591,
    getUpstream: () => {
      const c = readConf()
      return { host: winHost(), port: c.port || loadState().port || DEFAULT_PORT, key: c.key || loadState().key || '' }
    },
  })
  winLan.start()

  andLan = createAndroidLan({ port: 8592, getDevices: activeSerials })
  andLan.start()

  ctx.effect?.(() => () => {
    try { winLan.stop() } catch {}
    try { andLan.stop() } catch {}
  })

  if (defineTool) {
    // 先收集全部细粒度工具，再合并成 18 个分组工具，减少模型上下文占用
    const collected = []
    const capture = {
      ...ctx,
      tools: { ...ctx.tools, register: (t) => { collected.push(t) } },
    }
    createAndroidTools(capture, defineTool)
    createAndroidInstallTools(capture, defineTool)
    createWindowsTools(capture, defineTool, winLan)
    collected.push(makeAndroidLanTool(defineTool))
    for (const t of compactTools(ctx, defineTool, collected)) ctx.tools.register(t)
  }

  registerWebRoutes(ctx)

  ctx.inject(['dshGo'], (ctx) => makePanel(ctx))
}

// 虚拟机控制（纯 adb）：面板里可注册多个 adb 端口，插件直接 adb 驱动一台或多台 AndVM 虚拟机。
//
// 链路：
//   [插件] --adb (fork-server 127.0.0.1:5037)--> 127.0.0.1:<端口> --> guest adbd
//
// 端口每次重启 AndVM 都会变：看 AndVM → 调试 → 「本机地址 127.0.0.1:NNNNN」。
// 可以注册多个命名端点；每个 vm_* 工具都接受可选 device 参数（名字 / serial / 端口）。
// 只有一个设备时行为跟以前完全一样；多个时默认操控最后使用的那个，并在结果里列出可选端口。
//
// 截图例外：虚拟机里 gralloc mapper 缺失，screencap 一律 Aborted（root 也一样）。
// 靠 Shot App（插件目录自带 Shot.apk）用无障碍 takeScreenshot() 出图，
// 广播：am broadcast -a com.dsh.shot.SHOT -p com.dsh.shot --es path <唯一路径>

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { execFile, execFileSync } from 'node:child_process'

export const name = 'dshgo-vmbridge'

// cordis 靠这个数组把服务注入进 apply 的 ctx；不写就拿不到 ctx.tools
export const inject = ['tools']

const DIR = process.env.VMBRIDGE_DIR || '/root/.dsh/dsh-go/plugins/local-vmbridge'
const STATE = path.join(DIR, '.state.json')
const ADB = process.env.ADB_BIN || 'adb'

// ---------------------------------------------------------------- 设备注册表

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE, 'utf8')) } catch { return {} }
}
function saveState(s) {
  try { fs.writeFileSync(STATE, JSON.stringify(s, null, 2)) } catch {}
}

function normDev(x) {
  if (typeof x === 'string') return { name: '', serial: x, lastUsed: 0 }
  if (x && x.serial) {
    return { name: String(x.name || ''), serial: String(x.serial), lastUsed: Number(x.lastUsed || 0) }
  }
  return null
}

const _st = loadState()
let devices = []
{
  const raw = Array.isArray(_st.devices) ? _st.devices.map(normDev).filter(Boolean) : []
  // 迁移旧格式：只有 serial 字段
  const seed = raw.length ? raw : (_st.serial ? [{ name: '', serial: String(_st.serial), lastUsed: 0 }] : [])
  const seen = new Set()
  devices = seed.filter((d) => { if (seen.has(d.serial)) return false; seen.add(d.serial); return true })
}
let active = String(_st.active || _st.serial || (devices[0] && devices[0].serial) || '')

function persist() { saveState({ devices, active, serial: active }) }

/** 端口/名字/serial → 规范 serial */
function toSerial(v) {
  let s = String(v == null ? '' : v).normalize('NFKC').replace(/[\s\u3000]+/g, '').trim()
  if (!s) return ''
  if (/^\d+$/.test(s)) return `127.0.0.1:${s}`
  return s
}
function findDevice(v) {
  const s = toSerial(v)
  if (!s) return null
  return devices.find((d) => d.serial === s || d.name === s)
    || devices.find((d) => d.serial.endsWith(':' + s)) || null
}
function deviceNames() {
  return devices.map((d) => (d.name ? `${d.name}=${d.serial}` : d.serial)).join('、')
}
/** 解析工具里的 device 参数 → 实际 serial */
function resolveSerial(device) {
  const given = device !== undefined && device !== null && device !== ''
  if (!devices.length) {
    const s = toSerial(given ? device : active)
    if (!s) throw new Error('还没设置 adb 端口。面板里填 AndVM → 调试 → 本机地址的端口，点「连接并保存」。')
    return s
  }
  if (given) {
    const hit = findDevice(device)
    if (hit) return hit.serial
    const s = toSerial(device)
    if (s && /^[\w.\-]+:\d+$/.test(s)) return s // 允许临时未注册的地址
    throw new Error(`找不到设备「${device}」。已注册：${deviceNames()}`)
  }
  if (active && devices.some((d) => d.serial === active)) return active
  active = devices[devices.length - 1].serial
  persist()
  return active
}
function markUsed(serial) {
  const d = devices.find((x) => x.serial === serial)
  if (d) d.lastUsed = Date.now()
  active = serial
  persist()
}
/** 多设备且未显式指定时的提示：仍用最后使用的设备，但把可选端口说清楚 */
function deviceHint(device) {
  const given = device !== undefined && device !== null && device !== ''
  if (devices.length < 2 || given) return ''
  return `当前操控 ${active}（最后使用的设备）；共 ${devices.length} 台，可用 device 指定：${deviceNames()}`
}
async function resolveDevicesArg(arg) {
  if (Array.isArray(arg) && arg.length) return arg.map(resolveSerial)
  if (devices.length) return devices.map((d) => d.serial)
  return [resolveSerial(undefined)]
}

// ---------------------------------------------------------------- adb

function adbEnv() {
  const e = { ...process.env, ADB_MDNS: '0' }
  if (!e.HOME) e.HOME = '/root'
  if (!e.ANDROID_SDK_ROOT && !e.ANDROID_HOME) e.ANDROID_SDK_ROOT = '/root/android-sdk'
  return e
}

/** 同步跑 adb，永不抛 */
function adb(args, timeoutSec = 30) {
  try {
    const out = execFileSync(ADB, args, {
      timeout: timeoutSec * 1000, encoding: 'utf8', env: adbEnv(),
      maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { ok: true, out: String(out || ''), code: 0 }
  } catch (e) {
    return {
      ok: false,
      out: String((e && e.stdout) || ''),
      err: String((e && e.stderr) || (e && e.message) || e),
      code: e && typeof e.status === 'number' ? e.status : -1,
    }
  }
}

function adbAsync(args, timeoutSec = 60) {
  return new Promise((res) => {
    execFile(ADB, args, {
      timeout: timeoutSec * 1000, encoding: 'utf8', env: adbEnv(),
      maxBuffer: 64 * 1024 * 1024,
    }, (e, stdout, stderr) => res({
      ok: !e,
      out: String(stdout || ''),
      err: String(stderr || (e && e.message) || ''),
      code: e ? (typeof e.code === 'number' ? e.code : -1) : 0,
    }))
  })
}

function devicesAny() {
  const r = adb(['devices'])
  const list = []
  for (const line of String(r.out || '').split('\n').slice(1)) {
    const m = line.trim().match(/^(\S+)\s+(\S+)$/)
    if (m) list.push({ serial: m[1], state: m[2] })
  }
  return list
}

/** 确保 serial 可用；不可用就试着连一次 */
async function ensure(device) {
  let serial = resolveSerial(device)
  const cur = devicesAny().find((d) => d.serial === serial)
  if (cur && cur.state === 'device') return serial
  adb(['connect', serial], 15)
  await new Promise((r) => setTimeout(r, 1200))
  const again = devicesAny().find((d) => d.serial === serial)
  if (again && again.state === 'device') return serial
  if (again && again.state === 'unauthorized') {
    throw new Error(`${serial} 还没授权：在 AndVM 的画面里点「允许 USB 调试」（勾一律允许）`)
  }
  if (again && again.state === 'offline') {
    adb(['disconnect', serial], 8)
    await new Promise((r) => setTimeout(r, 400))
    adb(['connect', serial], 15)
    await new Promise((r) => setTimeout(r, 1500))
    const third = devicesAny().find((d) => d.serial === serial)
    if (third && third.state === 'device') return serial
    throw new Error(`${serial} 是 offline：AndVM 里把「启用 ADB」关掉再开，端口可能变，重填一次`)
  }
  throw new Error(`连不上 ${serial}：检查 AndVM → 调试 → 本机地址的端口是否变了`)
}

try { fs.mkdirSync(path.join(os.tmpdir(), 'vmbridge'), { recursive: true }) } catch {}

// ---------------------------------------------------------------- shell

function quote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`
}

async function shellOf(sh, timeoutSec = 60, device) {
  const s = await ensure(device)
  const r = await adbAsync(['-s', s, 'shell', sh], timeoutSec)
  return { out: r.out, err: r.err, code: r.ok ? 0 : (r.code || 1), su: false }
}

/** 用 root 跑（Magisk）；su 不通就退回普通 shell */
async function root(sh, timeoutSec = 60, device) {
  const s = await ensure(device)
  const r = await adbAsync(['-s', s, 'shell', `su -c ${quote(sh)}`], timeoutSec)
  const all = (r.out || '') + (r.err || '')
  if (r.ok || !/inaccessible|not found|Permission denied|su: /i.test(all)) {
    return { out: r.out, err: r.err, code: r.ok ? 0 : (r.code || 1), su: true }
  }
  const p = await adbAsync(['-s', s, 'shell', sh], timeoutSec)
  return { out: p.out, err: p.err, code: p.ok ? 0 : (p.code || 1), su: false }
}

/** 扫本机 32768-60999，找正在听 TCP 的端口，逐个试 adb connect */
async function scanAdb() {
  const net = await import('node:net')
  const probe = (port, ms = 60) => new Promise((res) => {
    const sock = new net.Socket()
    let done = false
    const fin = (ok) => { if (done) return; done = true; sock.destroy(); res(ok) }
    sock.setTimeout(ms)
    sock.once('connect', () => fin(true))
    sock.once('timeout', () => fin(false))
    sock.once('error', () => fin(false))
    sock.connect(port, '127.0.0.1')
  })
  const ports = []
  for (let p = 32768; p <= 60999; p++) ports.push(p)
  let i = 0
  const listening = []
  await Promise.all(Array.from({ length: 1000 }, async () => {
    while (i < ports.length) {
      const p = ports[i++]
      if (await probe(p)) listening.push(p)
    }
  }))
  const hits = []
  for (const p of listening) {
    const addr = `127.0.0.1:${p}`
    if (devicesAny().some((d) => d.serial === addr && d.state === 'device')) { hits.push(addr); continue }
    const c = adb(['connect', addr], 8)
    if (/connected to/i.test(String(c.out || '') + String(c.err || ''))) hits.push(addr)
    else adb(['disconnect', addr], 4)
  }
  const withDevice = hits.filter((a) => {
    const d = devicesAny().find((x) => x.serial === a)
    return d && d.state !== 'absent'
  })
  return withDevice.length ? withDevice : hits
}

// ---------------------------------------------------------------- 截图（Shot App）

// 虚拟机里 gralloc mapper 缺失，shell/root 的 screencap 一律 Aborted。
// 让 Shot App 用 AccessibilityService.takeScreenshot() 出图，写入唯一路径避免多设备/并发冲突。
const SHOT_PKG = 'com.dsh.shot'
const SHOT_SVC = 'com.dsh.shot/com.dsh.shot.ShotService'
const SHOT_DIR = '/data/user/0/com.dsh.shot/files'

let shotReady = {}   // serial -> true/false，缓存每台设备的 Shot 可用性

const SHOT_APK = path.join(DIR, 'Shot.apk')

function shotPath(serial) {
  // 每台设备、每次请求一个唯一文件，避免互相覆盖
  const tag = String(serial).replace(/[^0-9a-zA-Z]/g, '_')
  return `${SHOT_DIR}/shot-${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}.png`
}

/** 装上 Shot（插件目录里带了一份） */
async function installShot(device) {
  if (!fs.existsSync(SHOT_APK)) return { ok: false, err: '插件目录里没有 Shot.apk' }
  const s = await ensure(device)
  const remote = '/data/local/tmp/Shot.apk'
  const push = await adbAsync(['-s', s, 'push', SHOT_APK, remote], 120)
  if (!push.ok) return { ok: false, err: 'push 失败 ' + (push.err || '') }
  const r = await root(`pm install -r -g ${remote}`, 180, device)
  const all = ((r.out || '') + (r.err || '')).trim()
  return { ok: /Success/.test(all), out: all }
}

/** 确认 Shot 装好且无障碍已连上；缺了自动装、没连上自动启用 */
async function ensureShot(force = false, device) {
  const s = await ensure(device)
  if (!force && shotReady[s] === true) return true
  const p = await root(`pm list packages ${SHOT_PKG}`, 30, device)
  if (!String(p.out || '').includes(SHOT_PKG)) {
    const ins = await installShot(device)
    if (!ins.ok) { shotReady[s] = false; return false }
    await new Promise((r) => setTimeout(r, 1500))
  }
  const d = await root('dumpsys accessibility | grep -A2 "Bound services"', 30, device)
  const bound = String(d.out || '')
  if (!bound.includes(SHOT_PKG)) {
    await root(`settings put secure enabled_accessibility_services ${SHOT_SVC}; `
      + 'settings put secure accessibility_enabled 1', 30, device)
    await new Promise((r) => setTimeout(r, 2500))
    const d2 = await root('dumpsys accessibility | grep -A2 "Bound services"', 30, device)
    if (!String(d2.out || '').includes(SHOT_PKG)) { shotReady[s] = false; return false }
  }
  shotReady[s] = true
  return true
}

/** 让 Shot 截一张，返回 { ok, path, size, ms, err }，path 是 guest 上的唯一文件 */
async function takeShot(timeoutMs = 25000, device) {
  const s = await ensure(device)
  const ok = await ensureShot(false, device)
  if (!ok) return { ok: false, err: 'Shot App 没装或无障碍没启用（调 vm_shot_setup 修一下）' }
  const priv = shotPath(s)
  const t0 = Date.now()
  await root(`am broadcast -a com.dsh.shot.SHOT -p ${SHOT_PKG} --es path ${priv}`, 30, device)
  let size = 0
  while (Date.now() - t0 < timeoutMs) {
    const r = await root(`stat -c %s ${priv} 2>/dev/null`, 15, device)
    const n = parseInt(String(r.out || '').trim(), 10)
    if (n > 1000) { size = n; break }
    await new Promise((r2) => setTimeout(r2, 250))
  }
  if (!size) return { ok: false, ms: Date.now() - t0, err: '等不到截图（Shot 的无障碍可能被系统回收了）' }
  return { ok: true, path: priv, size, ms: Date.now() - t0 }
}

// ---------------------------------------------------------------- 屏幕

let lastScreenW = 0
let lastScreenH = 0
let lastNodes = {}

function unesc(s) {
  return String(s || '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
}

function currentFocus(device) {
  const s = resolveSerial(device)
  const r = adb(['-s', s, 'shell',
    'dumpsys window | grep -E "mCurrentFocus|mFocusedApp"'], 20)
  const t = String(r.out || '')
  const m = t.match(/mCurrentFocus=Window\{[0-9a-f]+ u\d+ ([\w.]+)\/([\w.$]+)/)
  return { raw: t.trim(), pkg: m ? m[1] : '', activity: m ? m[2] : '' }
}

/** 读 UI 树：uiautomator dump（root 跑最稳） */
function dumpUi(limit = 150, device) {
  const s = resolveSerial(device)
  const remote = `/data/local/tmp/vm-ui-${String(s).replace(/[^0-9a-zA-Z]/g, '_')}.xml`
  let xml = ''
  const tries = [
    `su -c 'uiautomator dump ${remote} >/dev/null 2>&1; cat ${remote}'`,
    `uiautomator dump ${remote} >/dev/null 2>&1; cat ${remote}`,
  ]
  for (const cmd of tries) {
    const r = adb(['-s', s, 'shell', cmd], 45)
    xml = String(r.out || '')
    if (xml.includes('<hierarchy')) break
  }
  if (!xml.includes('<hierarchy')) return { nodes: [], via: 'none', w: lastScreenW, h: lastScreenH }
  const nodes = []
  const re = /<node\b([^>]*)\/?>/g
  let m
  while ((m = re.exec(xml)) && nodes.length < limit) {
    const a = m[1]
    const get = (k) => {
      const mm = a.match(new RegExp(k + '="([^"]*)"'))
      return mm ? mm[1] : ''
    }
    const text = unesc(get('text'))
    const desc = unesc(get('content-desc'))
    const cls = get('class')
    const id = get('resource-id')
    const clickable = get('clickable') === 'true'
    if (!text && !desc && !clickable && !id) continue
    nodes.push({
      text, desc, id: id.split('/').pop(), cls: cls.split('.').pop(),
      bounds: get('bounds'), clickable,
      enabled: get('enabled') !== 'false',
    })
  }
  let w = 0, h = 0
  const bre = /\[(\d+),(\d+)\]\[(\d+),(\d+)\]/g
  let b
  while ((b = bre.exec(xml))) {
    w = Math.max(w, +b[3]); h = Math.max(h, +b[4])
  }
  if (w) { lastScreenW = w; lastScreenH = h }
  return { nodes, via: 'uiautomator', w: lastScreenW, h: lastScreenH }
}

function fmtNode(n, i) {
  const label = (n.text || n.desc || '').replace(/\s+/g, ' ').trim()
  const parts = [`[${i}]`]
  if (label) parts.push(label.length > 24 ? label.slice(0, 24) + '…' : label)
  else if (n.id) parts.push(`#${n.id}`)
  else parts.push(n.cls || '?')
  if (n.clickable) parts.push('可点')
  const m = String(n.bounds || '').match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/)
  if (m) parts.push(`@${Math.round((+m[1] + +m[3]) / 2)},${Math.round((+m[2] + +m[4]) / 2)}`)
  return parts.join(' ')
}

function renderScreen(ui, cur, serial) {
  const nodes = (ui && ui.nodes) || []
  const lines = []
  const dim = ui && ui.w ? `${ui.w}x${ui.h}` : ''
  lines.push(`[${serial}] 屏幕${dim ? ' ' + dim : ''}${cur && cur.pkg ? '  ' + cur.pkg + '/' + cur.activity : ''}（via ${(ui && ui.via) || '?'}）`)
  let n = 0
  const kept = []
  for (const node of nodes) {
    lines.push(fmtNode(node, ++n))
    kept.push(node)
  }
  lastNodes[serial] = kept
  if (!n) lines.push('（这一屏没有可读元素）')
  return lines.join('\n')
}

async function afterAction(extra, device) {
  try {
    const s = resolveSerial(device)
    const ui = dumpUi(150, device)
    const cur = currentFocus(device)
    return { ...extra, serial: s, screen: renderScreen(ui, cur, s), hint: deviceHint(device) }
  } catch (e) {
    return { ...extra, screen_note: `读屏失败: ${(e && e.message) || e}` }
  }
}

// ---------------------------------------------------------------- 工具

const objSchema = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    out: { type: 'string' },
    err: { type: 'string' },
    screen: { type: 'string' },
    error: { type: 'string' },
    hint: { type: 'string' },
    serial: { type: 'string' },
  },
  additionalProperties: true,
}

const deviceParam = {
  device: { type: 'string', description: '要操控哪台虚拟机：名字 / serial / 端口。只有一个设备时可省略；多个时默认最后使用的那台。' },
}

function render(args, v) {
  const parts = []
  if (v && v.screen) parts.push(String(v.screen))
  if (v && v.screen_note) parts.push('⚠ ' + v.screen_note)
  if (v && v.error) parts.push('✗ ' + v.error)
  for (const k of ['out', 'err', 'detail', 'file', 'apps', 'hint', 'note', 'guest_hint', 'launched', 'raw', 'devices']) {
    const x = v && v[k]
    if (x === undefined || x === null || x === '') continue
    parts.push(typeof x === 'string' ? x : JSON.stringify(x, null, 1))
  }
  if (!parts.length) parts.push(JSON.stringify(v, null, 1))
  return [{ type: 'text', text: parts.join('\n').slice(0, 8000) }]
}

const dbgFile = '/tmp/vmbridge-boot.log'
function dbg(msg) {
  const line = `${new Date().toISOString()} ${msg}\n`
  try { fs.appendFileSync(dbgFile, line) } catch {}
}

// 单个设备操作包一层：记录 serial、附上多设备提示
function withDevice(v, device, serial) {
  const hint = deviceHint(device)
  return { ...v, ...(serial ? { serial } : {}), ...(hint ? { hint: (v && v.hint ? v.hint + '\n' : '') + hint } : {}) }
}

/** 批量执行：并发跑每个 serial，逐台汇总，单个失败不影响其他 */
async function batch(serials, fn) {
  const results = await Promise.all(serials.map(async (serial) => {
    try {
      const v = await fn(serial)
      return { serial, ...v }
    } catch (e) {
      return { serial, ok: false, error: String((e && e.message) || e) }
    }
  }))
  return results
}

function makeTools(ctx, defineTool) {
  const reg = (t) => { ctx.tools.register(t) }

  reg(defineTool({
    name: 'vm_status',
    description: '查看虚拟机 adb 状态：当前端口、device/offline/unauthorized、guest 系统版本、su root 有没有。第一次用 vm_* 前先调它。多设备时可用 device 指定。',
    parameters: { device: { type: 'string', description: '可选：目标设备（名字/端口/serial）。多设备时指定；不填用最后使用的那台。' } },
    output: { schema: objSchema, render },
    timeoutMs: 60000,
    execute: async (a) => {
      const dev = devicesAny()
      let ver = null, rootOk = null, err = null, cur = ''
      try {
        cur = await ensure(a.device)
        ver = adb(['-s', cur, 'shell', 'getprop ro.build.version.release'], 15).out.trim()
        rootOk = /uid=0/.test(adb(['-s', cur, 'shell', 'su -c id'], 15).out || '')
      } catch (e) { err = e.message }
      const out = {
        ok: !err, serial: cur || '', root: rootOk, release: ver || '',
        devices: dev,
        registered: devices.map((d) => ({ name: d.name, serial: d.serial, active: d.serial === active })),
        hint: err
          ? '面板里填 AndVM → 调试 → 「本机地址」的端口（每次重启都会变），点「连接并保存」再试。'
          : (deviceHint(a.device) || (rootOk
            ? '可以直接用 vm_shell / vm_screenshot / vm_tap 了。'
            : 'adb 通了但 su 没拿到 root —— 去 Magisk 里给 shell 授权。')),
      }
      if (err) out.error = String(err)
      return out
    },
  }))

  reg(defineTool({
    name: 'vm_devices',
    description: '列出所有已注册的 adb 设备端点及其在线状态、当前默认设备。想批量操作前先看有哪些设备。',
    parameters: {},
    output: { schema: objSchema, render },
    timeoutMs: 60000,
    execute: async () => {
      const live = devicesAny()
      const list = devices.map((d) => {
        const m = live.find((x) => x.serial === d.serial)
        return { name: d.name, serial: d.serial, state: m ? m.state : 'absent', active: d.serial === active }
      })
      return {
        ok: true, count: devices.length, active,
        devices: list,
        hint: devices.length ? '批量工具不填 devices 就对全部设备执行。' : '还没有注册设备，先用 vm_connect_adb 添加。',
      }
    },
  }))

  reg(defineTool({
    name: 'vm_connect_adb',
    description: '填虚拟机的 adb 地址并连上（AI 用这个设置 adb 接口）。可以注册多个命名端点：给 name 就记住名字，之后工具用 device=名字 操控它。地址看 AndVM → 调试 → 「本机地址 127.0.0.1:NNNNN」，端口每次重启都变。不给地址则自动扫描。',
    parameters: {
      addr: { type: 'string', description: 'HOST:PORT 或只写 PORT，例如 127.0.0.1:56103 或 56103' },
      host: { type: 'string', description: '主机，默认 127.0.0.1' },
      port: { type: 'number', description: '端口（和 addr 二选一）' },
      name: { type: 'string', description: '可选：给这个端点起个名字，之后用 device=名字 操控' },
      scan: { type: 'boolean', description: '扫描 32768-60999 找出正在听 adb 的端口（约 60 秒）' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 180000,
    execute: async (a) => {
      let raw = String(a.addr || '').trim()
      if (!raw && a.port) raw = `${a.host || '127.0.0.1'}:${a.port}`
      if (!raw && a.host && !a.port) raw = String(a.host).trim()

      if (!raw || a.scan) {
        const found = await scanAdb()
        if (!found.length) {
          return {
            ok: false, scanned: true,
            error: '扫 32768-60999 没找到在听的 adb 端口',
            hint: '确认 AndVM 里这台虚拟机在跑、配置 → 调试 → 「启用 ADB」开着；然后从 AndVM 调试页抄「本机地址」填进来。',
          }
        }
        raw = found[0]
      }

      if (/^\d+$/.test(raw)) raw = `127.0.0.1:${raw}`
      if (!/^[\w.\-]+:\d+$/.test(raw)) return { ok: false, error: '看不懂这个地址: ' + raw }

      // 注册/更新端点
      const nm = String(a.name || '').trim()
      const old = devices.find((d) => d.serial === raw)
      if (old) { if (nm) old.name = nm }
      else devices.push({ name: nm, serial: raw, lastUsed: Date.now() })
      active = raw
      persist()

      adb(['disconnect', raw], 8)
      const c = adb(['connect', raw], 20)
      await new Promise((r) => setTimeout(r, 1200))
      let dev = devicesAny().find((d) => d.serial === raw)
      if (!dev || dev.state === 'offline') {
        await new Promise((r) => setTimeout(r, 1800))
        dev = devicesAny().find((d) => d.serial === raw)
      }
      const state = (dev && dev.state) || 'absent'
      return {
        ok: state === 'device', serial: raw, name: nm, state,
        out: (c.out || c.err || '').trim(),
        registered: devices.map((d) => (d.name ? `${d.name}=${d.serial}` : d.serial)),
        hint: state === 'device' ? `连上了，设为默认设备。已注册 ${devices.length} 台。`
          : state === 'unauthorized' ? '在 AndVM 画面里点「允许 USB 调试」（勾一律允许），再调一次。'
            : state === 'offline' ? 'offline：AndVM 里把「启用 ADB」关掉再开，端口可能变，重新填一次。'
              : '连不上：确认 AndVM 里「启用 ADB」开着、端口没变。',
      }
    },
  }))

  reg(defineTool({
    name: 'vm_shell',
    description: '在虚拟机里跑 shell 命令（默认 su root）。装软件、改设置、查文件都用它。多设备时可用 device 指定。',
    parameters: { sh: { type: 'string', required: true, description: '要执行的命令' }, su: { type: 'boolean', description: '用 su（默认 true）' }, timeout: { type: 'number', description: '超时秒数，默认 60' }, ...deviceParam },
    output: { schema: objSchema, render },
    timeoutMs: 600000,
    execute: async (a) => {
      const r = a.su === false
        ? await shellOf(a.sh, a.timeout || 60, a.device)
        : await root(a.sh, a.timeout || 60, a.device)
      return withDevice({ ok: r.code === 0, out: r.out, err: r.err, code: r.code, su: r.su }, a.device, resolveSerial(a.device))
    },
  }))

  reg(defineTool({
    name: 'vm_screenshot',
    description: '给虚拟机截屏，图存到本机（默认 /sdcard/Download/DSH-Go/vm-shot.png），返回宽高和字节数。多设备时可用 device 指定。',
    parameters: { save: { type: 'string', description: '本机保存路径' }, ...deviceParam },
    output: { schema: objSchema, render },
    timeoutMs: 120000,
    execute: async (a) => {
      const s = await ensure(a.device)
      const shot = await takeShot(25000, a.device)
      if (!shot.ok) return withDevice({ ok: false, error: shot.err, elapsed_ms: shot.ms }, a.device, s)
      const remote = `/data/local/tmp/vm-shot-${String(s).replace(/[^0-9a-zA-Z]/g, '_')}.png`
      const mv = await root(`cp ${shot.path} ${remote} && chmod 644 ${remote}`, 30, a.device)
      await root(`rm -f ${shot.path}`, 20, a.device) // 用完清掉 guest 上的唯一文件
      if (mv.code !== 0) return withDevice({ ok: false, error: '把图搬到 /data/local/tmp 失败', out: mv.out, err: mv.err }, a.device, s)
      const dest = a.save || `/sdcard/Download/DSH-Go/vm-shot-${String(s).replace(/[^0-9a-zA-Z]/g, '_')}.png`
      try { fs.mkdirSync(path.dirname(dest), { recursive: true }) } catch {}
      const pull = await adbAsync(['-s', s, 'pull', remote, dest], 120)
      if (!pull.ok) return withDevice({ ok: false, error: '拉回本机失败', out: pull.out, err: pull.err }, a.device, s)
      let size = 0
      try { size = fs.statSync(dest).size } catch {}
      let w = 0, h = 0
      try {
        const b = Buffer.alloc(24)
        const fd = fs.openSync(dest, 'r'); fs.readSync(fd, b, 0, 24, 0); fs.closeSync(fd)
        if (b.slice(1, 4).toString() === 'PNG') { w = b.readUInt32BE(16); h = b.readUInt32BE(20) }
      } catch {}
      return withDevice({ ok: true, local: dest, remote, bytes: size, w, h }, a.device, s)
    },
  }))

  reg(defineTool({
    name: 'vm_screen',
    description: '看虚拟机当前屏幕：带编号的元素列表，[编号] 只在本屏有效，直接传给 vm_tap 的 id 参数。主要观察工具。多设备时可用 device 指定。',
    parameters: { ...deviceParam },
    output: { schema: objSchema, render },
    timeoutMs: 120000,
    execute: async (a) => {
      const s = await ensure(a.device)
      const ui = dumpUi(150, a.device)
      const cur = currentFocus(a.device)
      return withDevice({ ok: true, via: ui.via, count: (lastNodes[s] || []).length, serial: s, screen: renderScreen(ui, cur, s) }, a.device, s)
    },
  }))

  reg(defineTool({
    name: 'vm_ui',
    description: '同上但返回原始节点数组（要结构化数据时用）。多设备时可用 device 指定。',
    parameters: { limit: { type: 'number', description: '最多几个节点，默认 150' }, ...deviceParam },
    output: { schema: objSchema, render },
    timeoutMs: 120000,
    execute: async (a) => {
      const s = await ensure(a.device)
      const ui = dumpUi(a.limit || 150, a.device)
      return withDevice({ ok: true, via: ui.via, w: ui.w, h: ui.h, count: ui.nodes.length, nodes: ui.nodes }, a.device, s)
    },
  }))

  reg(defineTool({
    name: 'vm_tap',
    description: '点屏幕：传 id（vm_screen 里的编号）或 x/y 坐标。点完自动返回新屏幕。多设备时可用 device 指定。',
    parameters: { id: { type: 'number', description: 'vm_screen 里的元素编号' }, x: { type: 'number', description: '横坐标' }, y: { type: 'number', description: '纵坐标' }, ...deviceParam },
    output: { schema: objSchema, render },
    timeoutMs: 120000,
    execute: async (a) => {
      await ensure(a.device)
      const s = resolveSerial(a.device)
      let x = a.x, y = a.y, target = null
      if (a.id) {
        const n = (lastNodes[s] || [])[a.id - 1]
        if (!n) return { ok: false, error: `没有编号 ${a.id}，先调 vm_screen(device=...)`, serial: s }
        const m = String(n.bounds || '').match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/)
        if (!m) return { ok: false, error: `编号 ${a.id} 没有坐标`, serial: s }
        x = Math.round((+m[1] + +m[3]) / 2)
        y = Math.round((+m[2] + +m[4]) / 2)
        target = (n.text || n.desc || n.id || n.cls || '').slice(0, 40)
      }
      if (x === undefined || y === undefined) return { ok: false, error: '给 id 或 x/y', serial: s }
      const r = await root(`input tap ${x} ${y}`, 30, a.device)
      return afterAction({ ok: r.code === 0, via: 'input tap', xy: `${x},${y}`, target, err: r.err || '' }, a.device)
    },
  }))

  reg(defineTool({
    name: 'vm_click',
    description: '按文字点：找屏幕上含这段文字的元素，点它的中心。多设备时可用 device 指定。',
    parameters: { text: { type: 'string', required: true, description: '要点的文字' }, exact: { type: 'boolean', description: '完全匹配（默认包含即可）' }, ...deviceParam },
    output: { schema: objSchema, render },
    timeoutMs: 120000,
    execute: async (a) => {
      await ensure(a.device)
      const s = resolveSerial(a.device)
      const ui = dumpUi(150, a.device)
      const q = String(a.text || '')
      const hit = ui.nodes.find((n) => {
        const t = ((n.text || '') + ' ' + (n.desc || '')).trim()
        return a.exact ? t === q : t.includes(q)
      })
      if (!hit) return { ok: false, error: `屏幕上没有「${q}」`, serial: s, screen: renderScreen(ui, currentFocus(a.device), s) }
      const m = String(hit.bounds || '').match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/)
      if (!m) return { ok: false, error: `「${q}」没有坐标`, serial: s }
      const x = Math.round((+m[1] + +m[3]) / 2), y = Math.round((+m[2] + +m[4]) / 2)
      const r = await root(`input tap ${x} ${y}`, 30, a.device)
      return afterAction({ ok: r.code === 0, via: 'find+tap', xy: `${x},${y}`, target: q }, a.device)
    },
  }))

  reg(defineTool({
    name: 'vm_swipe',
    description: '滑动：直线传 x1/y1/x2/y2；折线传 points（JSON 数组字符串）。滑完自动返回新屏幕。多设备时可用 device 指定。',
    parameters: { x1: { type: 'number' }, y1: { type: 'number' }, x2: { type: 'number' }, y2: { type: 'number' }, ms: { type: 'number', description: '时长毫秒，默认 300' }, points: { type: 'string', description: '折线点位 JSON，如 [[540,1800],[540,900]]' }, ...deviceParam },
    output: { schema: objSchema, render },
    timeoutMs: 120000,
    execute: async (a) => {
      await ensure(a.device)
      const ms = a.ms || 300
      if (a.points) {
        let pts
        try { pts = JSON.parse(a.points) } catch { return { ok: false, error: 'points 不是合法 JSON' } }
        if (!Array.isArray(pts) || pts.length < 2) return { ok: false, error: 'points 至少两个点' }
        let ok = true
        for (let i = 1; i < pts.length; i++) {
          const r = await root(`input swipe ${pts[i - 1][0]} ${pts[i - 1][1]} ${pts[i][0]} ${pts[i][1]} ${Math.max(80, Math.round(ms / (pts.length - 1)))}`, 30, a.device)
          if (r.code !== 0) ok = false
        }
        return afterAction({ ok, via: 'input swipe x' + (pts.length - 1), points: pts }, a.device)
      }
      if ([a.x1, a.y1, a.x2, a.y2].some((v) => v === undefined)) return { ok: false, error: '给 x1/y1/x2/y2 或 points' }
      const r = await root(`input swipe ${a.x1} ${a.y1} ${a.x2} ${a.y2} ${ms}`, 30, a.device)
      return afterAction({ ok: r.code === 0, via: 'input swipe', from: `${a.x1},${a.y1}`, to: `${a.x2},${a.y2}` }, a.device)
    },
  }))

  reg(defineTool({
    name: 'vm_key',
    description: '按系统键：back / home / recents / notifications / enter / power / volume_up / volume_down，或直接写 keyevent 数字。多设备时可用 device 指定。',
    parameters: { key: { type: 'string', required: true, description: '键名或数字' }, ...deviceParam },
    output: { schema: objSchema, render },
    timeoutMs: 120000,
    execute: async (a) => {
      await ensure(a.device)
      const map = { back: 4, home: 3, recents: 187, notifications: 83, enter: 66, menu: 82, power: 26, volume_up: 24, volume_down: 25 }
      const k = map[String(a.key).toLowerCase()] !== undefined ? map[String(a.key).toLowerCase()] : a.key
      const r = await root(`input keyevent ${k}`, 30, a.device)
      return afterAction({ ok: r.code === 0, key: String(k) }, a.device)
    },
  }))

  reg(defineTool({
    name: 'vm_text',
    description: '往当前聚焦的输入框输入文字（input text）。submit=true 输完按回车。多设备时可用 device 指定。',
    parameters: { text: { type: 'string', required: true }, submit: { type: 'boolean' }, ...deviceParam },
    output: { schema: objSchema, render },
    timeoutMs: 120000,
    execute: async (a) => {
      await ensure(a.device)
      const esc = String(a.text).replace(/([\\"'`$&|;<>()*?~\[\]{}!#])/g, '\\$1').replace(/ /g, '%s')
      const r = await root(`input text ${quote(esc)}`, 30, a.device)
      if (a.submit) await root('input keyevent 66', 20, a.device)
      return afterAction({ ok: r.code === 0, sent: a.text }, a.device)
    },
  }))

  reg(defineTool({
    name: 'vm_current',
    description: '看当前前台是哪个 App / Activity。多设备时可用 device 指定。',
    parameters: { ...deviceParam },
    output: { schema: objSchema, render },
    timeoutMs: 60000,
    execute: async (a) => {
      await ensure(a.device)
      const c = currentFocus(a.device)
      return withDevice({ ok: true, pkg: c.pkg, activity: c.activity, raw: c.raw }, a.device, resolveSerial(a.device))
    },
  }))

  reg(defineTool({
    name: 'vm_activity',
    description: '看 Activity 栈顶（TopResumedActivity）。多设备时可用 device 指定。',
    parameters: { ...deviceParam },
    output: { schema: objSchema, render },
    timeoutMs: 60000,
    execute: async (a) => {
      const s = await ensure(a.device)
      const r = adb(['-s', s, 'shell',
        'dumpsys activity activities | grep -E "TopResumedActivity|mResumedActivity" | head -4'], 25)
      return withDevice({ ok: r.ok, out: r.out.trim(), err: r.err }, a.device, s)
    },
  }))

  reg(defineTool({
    name: 'vm_apps',
    description: '列出虚拟机里装的应用（可按关键字过滤）。多设备时可用 device 指定。',
    parameters: { filter: { type: 'string' }, ...deviceParam },
    output: { schema: objSchema, render },
    timeoutMs: 120000,
    execute: async (a) => {
      const s = await ensure(a.device)
      const r = adb(['-s', s, 'shell', 'pm list packages'], 60)
      let list = String(r.out || '').split('\n').map((l) => l.replace(/^package:/, '').trim()).filter(Boolean)
      if (a.filter) list = list.filter((p) => p.includes(a.filter))
      return withDevice({ ok: true, count: list.length, apps: list.slice(0, 400) }, a.device, s)
    },
  }))

  reg(defineTool({
    name: 'vm_start',
    description: '启动一个 App（包名，可选 activity）。多设备时可用 device 指定。',
    parameters: { pkg: { type: 'string', required: true }, activity: { type: 'string' }, ...deviceParam },
    output: { schema: objSchema, render },
    timeoutMs: 120000,
    execute: async (a) => {
      await ensure(a.device)
      const r = a.activity
        ? await root(`am start -n ${a.pkg}/${a.activity}`, 40, a.device)
        : await root(`monkey -p ${a.pkg} -c android.intent.category.LAUNCHER 1`, 40, a.device)
      return afterAction({ ok: r.code === 0, out: r.out, err: r.err }, a.device)
    },
  }))

  reg(defineTool({
    name: 'vm_install_apk',
    description: '把本机 APK 装进虚拟机：adb push → pm install -r -g -d → 装前后包集合差集反查包名。多设备时可用 device 指定。批量装到多台请用 vm_batch_install。',
    parameters: { local: { type: 'string', required: true }, grant: { type: 'boolean' }, launch: { type: 'boolean' }, ...deviceParam },
    output: { schema: objSchema, render },
    timeoutMs: 600000,
    execute: async (a) => {
      const s = await ensure(a.device)
      if (!fs.existsSync(a.local)) return { ok: false, error: '本机没有这个文件: ' + a.local, serial: s }
      return withDevice(await installOne(s, a.local, a, a.device), a.device, s)
    },
  }))

  reg(defineTool({
    name: 'vm_uninstall_apk',
    description: '从虚拟机卸载 App。系统应用自动退到 pm uninstall --user 0。多设备时可用 device 指定。',
    parameters: { pkg: { type: 'string', required: true }, keep_data: { type: 'boolean' }, ...deviceParam },
    output: { schema: objSchema, render },
    timeoutMs: 180000,
    execute: async (a) => {
      const s = await ensure(a.device)
      const cmd = `pm uninstall ${a.keep_data ? '-k ' : ''}${a.pkg}`
      const r = await root(cmd, 120, a.device)
      let all = ((r.out || '') + (r.err || '')).trim()
      if (!/Success/.test(all)) {
        const r2 = await root(`pm uninstall --user 0 ${a.pkg}`, 120, a.device)
        all += '\n' + (((r2.out || '') + (r2.err || '')).trim())
      }
      return withDevice({ ok: /Success/.test(all), pkg: a.pkg, cmd, out: all }, a.device, s)
    },
  }))

  reg(defineTool({
    name: 'vm_apk_info',
    description: '看一个已装 App 的路径、大小、版本、安装时间。多设备时可用 device 指定。',
    parameters: { pkg: { type: 'string', required: true }, ...deviceParam },
    output: { schema: objSchema, render },
    timeoutMs: 120000,
    execute: async (a) => {
      const s = await ensure(a.device)
      const p = adb(['-s', s, 'shell', `pm path ${a.pkg}`], 30)
      const apk = String(p.out || '').replace(/^package:/m, '').trim().split('\n')[0]
      const d = adb(['-s', s, 'shell',
        `dumpsys package ${a.pkg} | grep -E "versionName|versionCode|firstInstallTime|lastUpdateTime"`], 30)
      const f = apk ? adb(['-s', s, 'shell', `ls -l ${apk}`], 20) : { out: '' }
      return withDevice({ ok: !!apk, pkg: a.pkg, apk, detail: String(d.out || '').trim(), file: String(f.out || '').trim() }, a.device, s)
    },
  }))

  reg(defineTool({
    name: 'vm_file_pull',
    description: '把虚拟机里的文件拉到本机，默认存 /sdcard/Download/DSH-Go/。多设备时可用 device 指定。',
    parameters: { remote: { type: 'string', required: true }, local: { type: 'string' }, ...deviceParam },
    output: { schema: objSchema, render },
    timeoutMs: 300000,
    execute: async (a) => {
      const s = await ensure(a.device)
      const dest = a.local || `/sdcard/Download/DSH-Go/${path.basename(a.remote)}`
      try { fs.mkdirSync(path.dirname(dest), { recursive: true }) } catch {}
      const r = await adbAsync(['-s', s, 'pull', a.remote, dest], 280)
      let size = 0
      try { size = fs.statSync(dest).size } catch {}
      return withDevice({ ok: r.ok, remote: a.remote, local: dest, bytes: size, out: r.out.trim(), err: r.err }, a.device, s)
    },
  }))

  reg(defineTool({
    name: 'vm_file_push',
    description: '把本机文件推到虚拟机里。多设备时可用 device 指定。',
    parameters: { local: { type: 'string', required: true }, remote: { type: 'string', required: true }, ...deviceParam },
    output: { schema: objSchema, render },
    timeoutMs: 300000,
    execute: async (a) => {
      const s = await ensure(a.device)
      if (!fs.existsSync(a.local)) return { ok: false, error: '本机没有这个文件: ' + a.local, serial: s }
      const r = await adbAsync(['-s', s, 'push', a.local, a.remote], 280)
      let size = 0
      try { size = fs.statSync(a.local).size } catch {}
      return withDevice({ ok: r.ok, local: a.local, remote: a.remote, size, out: r.out.trim(), err: r.err }, a.device, s)
    },
  }))

  reg(defineTool({
    name: 'vm_shot_setup',
    description: '装好/修好虚拟机里的截图 App（Shot）：装 APK、启用无障碍、自检一次出图。device 指定单台；devices 是 JSON 数组字符串则批量给多台装（不填=全部已注册设备）。',
    parameters: {
      reinstall: { type: 'boolean' },
      devices: { type: 'string', description: '可选：目标设备 JSON 数组字符串，如 ["整机1","整机2"]。给了就批量装；不给就看 device（单台）' },
      ...deviceParam,
    },
    output: { schema: objSchema, render },
    timeoutMs: 600000,
    execute: async (a) => {
      const setupOne = async (dev) => {
        const s = await ensure(dev)
        let inst = { ok: true }
        if (a.reinstall) inst = await installShot(dev)
        else {
          const p = await root(`pm list packages ${SHOT_PKG}`, 30, dev)
          if (!String(p.out || '').includes(SHOT_PKG)) inst = await installShot(dev)
          if (inst.ok) await new Promise((r) => setTimeout(r, 1000))
        }
        if (!inst.ok) return { ok: false, error: '装 Shot 失败', out: inst.out || inst.err || '', serial: s }
        shotReady[s] = false
        const on = await ensureShot(true, dev)
        const shot = on ? await takeShot(25000, dev) : { ok: false, err: '无障碍没连上' }
        if (shot.ok) await root(`rm -f ${shot.path}`, 20, dev)
        return {
          ok: on && shot.ok, installed: true, a11y: on, serial: s,
          shot: shot.ok ? `出图 ${shot.size} 字节 / ${shot.ms}ms` : '',
          error: on ? (shot.ok ? '' : shot.err || '') : '无障碍没启上：去虚拟机 设置→无障碍 手动打开 Shot',
        }
      }
      // 批量模式：给了 devices 就对多台执行
      if (a.devices) {
        let list
        try { list = await resolveDevicesArg(JSON.parse(a.devices)) }
        catch (e) { return { ok: false, error: 'devices 解析失败: ' + e.message } }
        const results = await batch(list, (serial) => setupOne(serial))
        return {
          ok: results.every((r) => r.ok), total: results.length,
          succeeded: results.filter((r) => r.ok).length, results,
          hint: '以后 vm_screenshot / vm_batch_screenshot 会用 Shot 出图。',
        }
      }
      // 单台模式：行为跟以前完全一样
      const s = await ensure(a.device)
      const v = await setupOne(a.device)
      return withDevice({ ...v, hint: '以后 vm_screenshot / vm_batch_screenshot 会用 Shot 出图。' }, a.device, s)
    },
  }))

  reg(defineTool({
    name: 'vm_shots',
    description: '连续截几张图（看动画/加载），存到本机目录。多设备时可用 device 指定。',
    parameters: { count: { type: 'number' }, interval: { type: 'number' }, dir: { type: 'string' }, ...deviceParam },
    output: { schema: objSchema, render },
    timeoutMs: 300000,
    execute: async (a) => {
      const s = await ensure(a.device)
      const n = Math.min(Math.max(a.count || 3, 1), 10)
      const gap = Math.max(a.interval || 800, 200)
      const dir = a.dir || '/sdcard/Download/DSH-Go/shots'
      try { fs.mkdirSync(dir, { recursive: true }) } catch {}
      const files = []
      for (let i = 0; i < n; i++) {
        const shot = await takeShot(25000, a.device)
        if (!shot.ok) { if (i === 0) return withDevice({ ok: false, error: shot.err, count: 0, dir }, a.device, s); continue }
        const remote = `/data/local/tmp/vm-shot-${String(s).replace(/[^0-9a-zA-Z]/g, '_')}-${i}.png`
        await root(`cp ${shot.path} ${remote} && chmod 644 ${remote}`, 30, a.device)
        await root(`rm -f ${shot.path}`, 20, a.device)
        const dest = path.join(dir, `shot-${String(s).replace(/[^0-9a-zA-Z]/g, '_')}-${String(i + 1).padStart(2, '0')}.png`)
        const p = await adbAsync(['-s', s, 'pull', remote, dest], 60)
        if (p.ok) files.push(dest)
        if (i < n - 1) await new Promise((r) => setTimeout(r, gap))
      }
      return withDevice({ ok: files.length > 0, count: files.length, dir, out: files.join('\n') }, a.device, s)
    },
  }))

  // ------------------------------------------------------------ 批量工具

  reg(defineTool({
    name: 'vm_batch_install',
    description: '批量在多台虚拟机安装同一个本机 APK：并发 push + pm install，逐台汇总结果。devices 不填就装到全部已注册设备。',
    parameters: {
      local: { type: 'string', required: true, description: '本机 APK 路径' },
      devices: { type: 'string', description: '目标设备列表，JSON 数组字符串，如 ["vm1","vm2"] 或 ["127.0.0.1:56103"]。不填=全部已注册设备' },
      grant: { type: 'boolean', description: '装时给全部权限（默认 true）' },
      launch: { type: 'boolean', description: '装完直接启动' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 600000,
    execute: async (a) => {
      if (!fs.existsSync(a.local)) return { ok: false, error: '本机没有这个文件: ' + a.local }
      let list
      try { list = await resolveDevicesArg(a.devices ? JSON.parse(a.devices) : undefined) }
      catch (e) { return { ok: false, error: 'devices 解析失败: ' + e.message } }
      const results = await batch(list, (serial) => installOne(serial, a.local, a))
      return { ok: results.every((r) => r.ok), total: results.length, succeeded: results.filter((r) => r.ok).length, results }
    },
  }))

  reg(defineTool({
    name: 'vm_batch_tap',
    description: '同时控制多台虚拟机点击同一个按钮：给 x/y 坐标，或给文字自动在每台设备上找并点。devices 不填=全部已注册设备。',
    parameters: {
      x: { type: 'number' }, y: { type: 'number' },
      text: { type: 'string', description: '按文字点（和 x/y 二选一）' },
      exact: { type: 'boolean' },
      devices: { type: 'string', description: '目标设备 JSON 数组字符串，不填=全部' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 180000,
    execute: async (a) => {
      let list
      try { list = await resolveDevicesArg(a.devices ? JSON.parse(a.devices) : undefined) }
      catch (e) { return { ok: false, error: 'devices 解析失败: ' + e.message } }
      if (a.x === undefined || a.y === undefined) {
        if (!a.text) return { ok: false, error: '给 x/y 或 text' }
        // 每台设备各自按文字定位
        const results = await batch(list, async (serial) => {
          await ensure(serial)
          const ui = dumpUi(150, serial)
          const q = String(a.text)
          const hit = ui.nodes.find((n) => {
            const t = ((n.text || '') + ' ' + (n.desc || '')).trim()
            return a.exact ? t === q : t.includes(q)
          })
          if (!hit) return { ok: false, error: '屏幕上没有「' + q + '」' }
          const m = String(hit.bounds || '').match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/)
          if (!m) return { ok: false, error: '没有坐标' }
          const x = Math.round((+m[1] + +m[3]) / 2), y = Math.round((+m[2] + +m[4]) / 2)
          const r = await root(`input tap ${x} ${y}`, 30, serial)
          return { ok: r.code === 0, xy: `${x},${y}` }
        })
        return { ok: results.every((r) => r.ok), total: results.length, results }
      }
      const results = await batch(list, async (serial) => {
        await ensure(serial)
        const r = await root(`input tap ${a.x} ${a.y}`, 30, serial)
        return { ok: r.code === 0, xy: `${a.x},${a.y}`, err: r.err }
      })
      return { ok: results.every((r) => r.ok), total: results.length, results }
    },
  }))

  reg(defineTool({
    name: 'vm_batch_screenshot',
    description: '同时截取每台虚拟机的图片，各自存到本机唯一文件（serial 区分），不会互相覆盖。devices 不填=全部已注册设备。',
    parameters: {
      dir: { type: 'string', description: '本机目录，默认 /sdcard/Download/DSH-Go/batch-shots' },
      devices: { type: 'string', description: '目标设备 JSON 数组字符串，不填=全部' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 300000,
    execute: async (a) => {
      let list
      try { list = await resolveDevicesArg(a.devices ? JSON.parse(a.devices) : undefined) }
      catch (e) { return { ok: false, error: 'devices 解析失败: ' + e.message } }
      const dir = a.dir || '/sdcard/Download/DSH-Go/batch-shots'
      try { fs.mkdirSync(dir, { recursive: true }) } catch {}
      const results = await batch(list, async (serial) => {
        const shot = await takeShot(25000, serial)
        if (!shot.ok) return { ok: false, error: shot.err }
        const tag = String(serial).replace(/[^0-9a-zA-Z]/g, '_')
        const remote = `/data/local/tmp/vm-batch-${tag}.png`
        const mv = await root(`cp ${shot.path} ${remote} && chmod 644 ${remote}`, 30, serial)
        await root(`rm -f ${shot.path}`, 20, serial)
        if (mv.code !== 0) return { ok: false, error: '搬图失败' }
        const dest = path.join(dir, `shot-${tag}.png`)
        const p = await adbAsync(['-s', serial, 'pull', remote, dest], 90)
        if (!p.ok) return { ok: false, error: '拉回失败', err: p.err }
        let bytes = 0
        try { bytes = fs.statSync(dest).size } catch {}
        return { ok: true, file: dest, bytes }
      })
      return { ok: results.every((r) => r.ok), total: results.length, dir, results }
    },
  }))

  reg(defineTool({
    name: 'vm_batch_shell',
    description: '同时在多台虚拟机跑同一条 shell 命令，逐台汇总输出。devices 不填=全部已注册设备。',
    parameters: {
      sh: { type: 'string', required: true, description: '要执行的命令' },
      su: { type: 'boolean', description: '用 su root（默认 true）' },
      timeout: { type: 'number' },
      devices: { type: 'string', description: '目标设备 JSON 数组字符串，不填=全部' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 600000,
    execute: async (a) => {
      let list
      try { list = await resolveDevicesArg(a.devices ? JSON.parse(a.devices) : undefined) }
      catch (e) { return { ok: false, error: 'devices 解析失败: ' + e.message } }
      const results = await batch(list, async (serial) => {
        const r = a.su === false ? await shellOf(a.sh, a.timeout || 60, serial) : await root(a.sh, a.timeout || 60, serial)
        return { ok: r.code === 0, out: r.out, err: r.err, code: r.code }
      })
      return { ok: results.every((r) => r.ok), total: results.length, results }
    },
  }))
}

/** 单台安装的实现，vm_install_apk 和 vm_batch_install 共用 */
async function installOne(serial, local, a, device) {
  const base = path.basename(local)
  const remote = `/data/local/tmp/${base}`
  try { await root(`rm -f ${remote}`, 20, device || serial) } catch {}
  const push = await adbAsync(['-s', serial, 'push', local, remote], 300)
  if (!push.ok) return { ok: false, error: 'adb push 失败', serial, out: push.out, err: push.err }
  await root(`chmod 644 ${remote}`, 20, device || serial)
  const parse = (t) => new Set(String(t || '').split('\n').map((l) => l.replace(/^package:/, '').trim()).filter(Boolean))
  const before = parse(adb(['-s', serial, 'shell', 'pm list packages'], 60).out)
  const grant = a.grant !== false ? '-g ' : ''
  const inst = await root(`pm install -r ${grant}-d ${remote}`, 300, device || serial)
  const all = ((inst.out || '') + (inst.err || '')).trim()
  const ok = /Success/.test(all)
  const after = parse(adb(['-s', serial, 'shell', 'pm list packages'], 60).out)
  const added = [...after].filter((p) => !before.has(p))
  const pkg = added.length === 1 ? added[0] : null
  let launched = null
  if (a.launch && pkg) launched = (await root(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`, 40, device || serial)).out.trim()
  let size = 0
  try { size = fs.statSync(local).size } catch {}
  return { ok, serial, local, remote, size, pkg, pkg_all: added, out: all, ...(launched ? { launched } : {}) }
}

// ---------------------------------------------------------------- 插件入口

export function apply(ctx) {
  dbg('apply() 开始')
  let dts = null
  try {
    const req = createRequire('/opt/dsh/node_modules/@deepseek-ai/dsh-tools/package.json')
    dts = req('/opt/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js')
  } catch (e) {
    dbg(`同步 require dsh-tools 失败: ${(e && e.message) || e}`)
  }
  if (dts && typeof dts.defineTool === 'function') {
    try {
      makeTools(ctx, dts.defineTool)
      dbg('vm_* 工具全部注册成功（同步）')
    } catch (e) {
      dbg(`工具注册失败: ${(e && e.message) || e}`)
    }
  } else {
    dbg('dsh-tools 不可用，工具没注册')
  }

  // 从 form 提交的 event.value 里把端口/名字掏出来，容忍各种形态
  function pickField(event, key) {
    const v = event && event.value
    if (v == null) return ''
    if (typeof v === 'string' || typeof v === 'number') return key === 'port' ? v : ''
    if (typeof v !== 'object') return ''
    const cands = key === 'port'
      ? [v.data && v.data.port, v.port, v['data.port'], v.data && v.data['data.port'], v.value, v.text]
      : [v.data && v.data.name, v.name, v['data.name'], v.data && v.data['data.name']]
    for (const c of cands) if (c !== undefined && c !== null && c !== '') return c
    if (key === 'port') {
      const flat = []
      const walk = (o, d) => {
        if (d > 3 || o == null) return
        if (typeof o !== 'object') { flat.push(o); return }
        for (const k of Object.keys(o)) walk(o[k], d + 1)
      }
      walk(v, 0)
      return flat.find((x) => /^\s*[\d\uff10-\uff19]{1,5}\s*$/.test(String(x))) || flat[0] || ''
    }
    return ''
  }

  function normalizePort(raw) {
    let s = String(raw == null ? '' : raw).normalize('NFKC').replace(/[\s\u3000]+/g, '').trim()
    const m = s.match(/(?::|^)(\d{1,5})$/)
    if (m) s = `127.0.0.1:${m[1]}`
    return s
  }

  // 面板的共享状态：view/data/actions 三个闭包都要用，提到同一层
  let panelSelected = active
  let panelEn = false

  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.panel('vmbridge', {
      view: (scope, caps) => {
        panelEn = String(caps && caps.locale || '').startsWith('en')
        const en = panelEn
        return {
          v: 2,
          type: 'stack',
          title: en ? 'VM Bridge (adb)' : '虚拟机桥（adb）',
          children: [
            { type: 'text', text: { $: 'data.summary' }, tone: 'muted' },
            { type: 'list', items: { $: 'data.deviceItems' } },
            { type: 'text', text: { $: 'data.selectedHint' }, tone: 'muted' },
            { type: 'form', submitLabel: en ? 'Add / connect' : '添加并连接', submit: 'addport', children: [
              { type: 'textField', label: en ? 'ADB port' : 'ADB 端口', bind: 'data.port',
                placeholder: '56103', required: true, value: { $: 'data.port' } },
              { type: 'textField', label: en ? 'Name (optional)' : '名字（可选）', bind: 'data.name',
                placeholder: en ? 'e.g. phone-1' : '如：整机1', value: { $: 'data.name' } },
            ] },
            { type: 'actions', items: [
              { label: en ? 'Set default' : '设为默认', action: 'setdefault' },
              { label: en ? 'Remove' : '移除选中', action: 'remove' },
              { label: en ? 'Refresh' : '刷新', action: 'refresh' },
              { label: en ? 'Scan' : '扫描', action: 'scan' },
            ] },
            { type: 'text', text: { $: 'data.hint' }, tone: 'muted' },
          ],
        }
      },
      data: (scope, emit, caps) => {
        panelEn = String(caps && caps.locale || '').startsWith('en')
        const en = panelEn
        let stop = false
        let lastSig = null
        let lastInput = { port: '', name: '' }
        const tick = () => {
          if (stop) return
          const live = devicesAny()
          const deviceItems = devices.map((d) => {
            const m = live.find((x) => x.serial === d.serial)
            const title = (d.name ? d.name + '  ' : '') + d.serial
            return {
              title,
              subtitle: `${m ? m.state : 'absent'}${d.serial === active ? (en ? ' · default' : ' · 默认') : ''}`,
              trailing: d.serial === active ? (en ? 'active' : '当前') : '',
              action: { id: 'select', args: { serial: d.serial } },
            }
          })
          const me = live.find((x) => x.serial === active)
          let os = '—', rootTxt = '—'
          if (me && me.state === 'device') {
            const v = adb(['-s', active, 'shell', 'getprop ro.build.version.release'], 10).out.trim()
            if (v) os = 'Android ' + v
            rootTxt = /uid=0/.test(adb(['-s', active, 'shell', 'su -c id'], 10).out || '')
              ? (en ? 'yes' : '有') : (en ? 'no' : '无')
          }
          const model = {
            summary: `${en ? 'Devices' : '设备'} ${devices.length}  ·  ${en ? 'Default' : '默认'} ${active || '—'}  ·  OS ${os}  ·  root ${rootTxt}`,
            deviceItems,
            selectedHint: panelSelected
              ? (en ? 'Selected' : '已选中') + ': ' + panelSelected
              : (en ? 'Tap a row to select it.' : '点一行选中它，再设默认/移除。'),
            port: lastInput.port, name: lastInput.name,
            hint: devices.length < 2
              ? (en ? 'Add more ports to control several VMs at once.' : '再加几个端口，就能同时操控多台虚拟机。')
              : (en ? 'AI tools: pass device=<name or port>, or use vm_batch_*.' : 'AI 工具用 device=<名字或端口> 指定；批量用 vm_batch_* 系列。'),
          }
          const sig = JSON.stringify({ ...model, port: '', name: '' })
          if (sig === lastSig) return
          lastSig = sig
          emit(model)
        }
        tick()
        const timer = setInterval(tick, 3000)
        return () => { stop = true; clearInterval(timer) }
      },
      actions: {
        select: (scope, event) => {
          const v = event && event.value
          const s = v && (v.serial || (v.args && v.args.serial))
          if (!s) return {}
          panelSelected = s
          return { refresh: true, toast: (panelEn ? 'Selected' : '已选中') + ' ' + s }
        },
        addport: async (scope, event) => {
          const rawPort = pickField(event, 'port')
          const rawName = pickField(event, 'name')
          const pv = rawPort && typeof rawPort === 'object' && rawPort.port !== undefined ? rawPort.port : rawPort
          const serial = normalizePort(pv)
          if (!/^[\w.\-]+:\d{1,5}$/.test(String(serial))) {
            return { toast: (panelEn ? 'Bad port' : '端口不对') + ': ' + JSON.stringify(String(pv)), refresh: true }
          }
          const nm = String(rawName == null ? '' : rawName).trim()
          const old = devices.find((d) => d.serial === serial)
          if (old) { if (nm) old.name = nm }
          else devices.push({ name: nm, serial, lastUsed: Date.now() })
          active = serial
          panelSelected = serial
          markUsed(serial)
          adb(['disconnect', serial], 8)
          adb(['connect', serial], 15)
          await new Promise((r) => setTimeout(r, 1200))
          const dev = devicesAny().find((d) => d.serial === serial)
          return {
            refresh: true,
            toast: dev && dev.state === 'device'
              ? `${panelEn ? 'Connected' : '已连上'} ${serial}${nm ? ' (' + nm + ')' : ''}`
              : `${serial} → ${(dev && dev.state) || (panelEn ? 'unreachable' : '连不上')}`,
          }
        },
        setdefault: () => {
          if (!panelSelected) return { toast: panelEn ? 'Select a row first' : '先选一行' }
          active = panelSelected
          markUsed(panelSelected)
          return { refresh: true, toast: `${panelEn ? 'Default' : '默认'}: ${panelSelected}` }
        },
        remove: () => {
          if (!panelSelected) return { toast: panelEn ? 'Select a row first' : '先选一行' }
          const gone = panelSelected
          devices = devices.filter((d) => d.serial !== gone)
          if (active === gone) active = devices.length ? devices[devices.length - 1].serial : ''
          panelSelected = active
          persist()
          adb(['disconnect', gone], 8)
          return { refresh: true, toast: `${panelEn ? 'Removed' : '已移除'} ${gone}` }
        },
        refresh: () => ({ refresh: true, toast: panelEn ? 'Refreshed' : '已刷新' }),
        scan: async () => {
          const found = await scanAdb()
          if (found.length) {
            for (const addr of found) {
              if (!devices.some((d) => d.serial === addr)) devices.push({ name: '', serial: addr, lastUsed: Date.now() })
            }
            persist()
            return { refresh: true, toast: `${panelEn ? 'Found' : '找到'} ${found.length} ${panelEn ? 'device(s)' : '台'}` }
          }
          return { toast: panelEn ? 'No adb port found' : '没扫到 adb 端口' }
        },
      },
    })
  })
}

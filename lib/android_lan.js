// Android 虚拟机局域网转发：把本机 adb 端口代理到 0.0.0.0:<lanPort>，
// 每次插件启动随机密钥，局域网设备需带 ?k=<key> 才能连。
// 同时提供 /stream?serial=<serial> 的 MJPEG 画面（走本机 screencap），
// 以及 /adb?serial=<serial> 的原始 TCP 转发（用于远程 adb connect）。
// 密钥只放 URL / Cookie，不写进日志或落盘。

import http from 'node:http'
import net from 'node:net'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { lanAddresses } from './lan.js'

const COOKIE = 'vm_android_lan'
const MAX_TRIES = 20

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest()
  const hb = crypto.createHash('sha256').update(String(b)).digest()
  return crypto.timingSafeEqual(ha, hb)
}
function cookieOf(req, name) {
  const h = req.headers.cookie || ''
  for (const part of h.split(';')) {
    const i = part.indexOf('=')
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim())
  }
  return ''
}
function sendJson(res, code, obj) {
  const b = Buffer.from(JSON.stringify(obj))
  try { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': b.length }); res.end(b) } catch {}
}
function sendHtml(res, code, body) {
  try { res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) }); res.end(body) } catch {}
}

const GATE_HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Android 虚拟机 · 输入密钥</title><style>
html,body{margin:0;height:100%;background:#111;color:#eee;font:15px system-ui,sans-serif}
#box{min-height:100%;display:flex;flex-direction:column;gap:12px;align-items:center;justify-content:center;padding:24px;box-sizing:border-box}
#k{width:min(320px,80vw);padding:10px 12px;border-radius:8px;border:1px solid #555;background:#222;color:#eee;font-size:16px}
button{padding:10px 18px;border-radius:8px;border:1px solid #555;background:#333;color:#eee;font-size:16px}
.t{color:#aaa;font-size:13px;text-align:center;max-width:320px;line-height:1.6}
</style></head><body><div id="box"><div>Android 虚拟机</div>
<input id="k" placeholder="输入密钥" autocomplete="off" autocapitalize="off" spellcheck="false">
<button id="go">进入</button><div class="t">密钥在 DSH「虚拟机桥」面板 → Android 局域网 → 复制链接地址。每次启动插件都会换新密钥。</div></div>
<script>var go=function(){var v=document.getElementById('k').value.trim();if(v)location.href='/?k='+encodeURIComponent(v);};
document.getElementById('go').onclick=go;document.getElementById('k').addEventListener('keydown',function(e){if(e.key==='Enter')go();});</script></body></html>`

const VIEWER_HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<title>Android 虚拟机</title><style>
html,body{margin:0;height:100%;background:#000;overflow:hidden;font:14px system-ui,sans-serif;color:#eee}
#wrap{position:fixed;inset:0;display:flex;align-items:center;justify-content:center}
#scr{width:100%;height:100%;object-fit:contain;display:block;touch-action:none;user-select:none;-webkit-user-select:none}
#off{position:fixed;inset:0;display:none;align-items:center;justify-content:center;text-align:center;padding:24px;box-sizing:border-box;color:#bbb}
#top{position:fixed;left:0;right:0;top:0;display:flex;gap:6px;align-items:center;padding:6px;background:rgba(0,0,0,.55);flex-wrap:wrap}
#top select,#top button,#top input{padding:6px 8px;border-radius:4px;border:1px solid #666;background:#222;color:#eee;font-size:13px}
</style></head><body><div id="top">
<select id="dev"></select><button id="go">应用</button>
<button id="home">Home</button><button id="back">Back</button><button id="rec">Recents</button>
<input id="tx" placeholder="输入文字"><button id="send">Send</button>
</div><div id="wrap"><img id="scr" alt="screen"></div><div id="off">未连接 Android 虚拟机…</div>
<script>
(function(){
var img=document.getElementById('scr'),off=document.getElementById('off'),dev=document.getElementById('dev'),busy=false;
function api(q){fetch('/input?'+q).catch(function(){});}
function refresh(){
 fetch('/devices').then(function(r){return r.json();}).then(function(d){
  var cur=dev.value, list=d.devices||[];
  dev.innerHTML=list.map(function(x){return '<option value="'+encodeURIComponent(x)+'">'+x+'</option>';}).join('');
  if(list.indexOf(cur)>=0)dev.value=cur;
 }).catch(function(){});
}
function cur(){return dev.value;}
function play(){img.style.visibility='visible';off.style.display='none';img.src='/stream?serial='+encodeURIComponent(cur())+'&t='+Date.now();}
function boot(){
 if(busy)return;busy=true;
 fetch('/status?serial='+encodeURIComponent(cur()),{cache:'no-store'}).then(function(r){if(!r.ok)throw new Error('HTTP '+r.status);return r.json();})
 .then(function(){busy=false;play();}).catch(function(){off.style.display='flex';img.style.visibility='hidden';busy=false;setTimeout(boot,1500);});
}
img.onerror=function(){off.style.display='flex';img.style.visibility='hidden';setTimeout(boot,1200);};
document.getElementById('go').onclick=function(){refresh();boot();};
document.getElementById('home').onclick=function(){api('key=home&serial='+encodeURIComponent(cur()));};
document.getElementById('back').onclick=function(){api('key=back&serial='+encodeURIComponent(cur()));};
document.getElementById('rec').onclick=function(){api('key=recents&serial='+encodeURIComponent(cur()));};
function sendText(){var v=document.getElementById('tx').value;if(!v)return;api('text='+encodeURIComponent(v)+'&serial='+encodeURIComponent(cur()));document.getElementById('tx').value='';}
document.getElementById('send').onclick=sendText;
document.getElementById('tx').addEventListener('keydown',function(e){if(e.key==='Enter'){e.preventDefault();sendText();}});
refresh();boot();
})();
</script></body></html>`

export function createAndroidLan({ port = 8592, getDevices }) {
  const key = crypto.randomBytes(16).toString('hex')
  const state = { key, port, running: false, error: '', startedAt: Date.now() }
  let server = null

  function upstreamOf(u) {
    const list = (typeof getDevices === 'function' ? getDevices() : []) || []
    const want = u.searchParams.get('serial') || ''
    const serial = list.find((s) => s === want) || list[0] || ''
    return serial
  }

  function adbOut(serial, args, ms = 15000) {
    return new Promise((resolve) => {
      const p = spawn('adb', ['-s', serial, ...args])
      let out = Buffer.alloc(0), err = ''
      const t = setTimeout(() => { try { p.kill('SIGKILL') } catch {} }, ms)
      p.stdout.on('data', (d) => { out = Buffer.concat([out, d]) })
      p.stderr.on('data', (d) => { err += d })
      p.on('close', (code) => { clearTimeout(t); resolve({ ok: code === 0, out, err }) })
      p.on('error', (e) => { clearTimeout(t); resolve({ ok: false, out, err: e.message }) })
    })
  }

  async function handleStream(req, res, u) {
    const serial = upstreamOf(u)
    if (!serial) return sendJson(res, 502, { ok: false, error: '没有在线 adb 设备' })
    res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=ANDVMFRAME', 'Cache-Control': 'no-store' })
    let alive = true
    const stop = () => { alive = false }
    req.on('close', stop)
    res.on('close', stop)
    let busy = false
    const tick = async () => {
      if (!alive || busy) return
      busy = true
      try {
        const r = await adbOut(serial, ['exec-out', 'screencap', '-p'], 12000)
        if (!alive) return
        if (r.ok && r.out.length > 100) {
          res.write(`--ANDVMFRAME\r\nContent-Type: image/png\r\nContent-Length: ${r.out.length}\r\n\r\n`)
          res.write(r.out)
          res.write('\r\n')
        } else {
          res.write(`--ANDVMFRAME\r\nContent-Type: text/plain\r\n\r\nwaiting (${(r.err || 'adb error').trim().slice(0, 80)})\r\n`)
        }
      } catch (e) {
        if (alive) { try { res.write(`--ANDVMFRAME\r\nContent-Type: text/plain\r\n\r\n${String(e?.message || e)}\r\n`) } catch {} }
      } finally { busy = false }
    }
    tick()
    const timer = setInterval(tick, 250)
    req.on('close', () => clearInterval(timer))
    res.on('close', () => clearInterval(timer))
  }

  function handleAdb(req, res, u) {
    const serial = upstreamOf(u)
    if (!serial) return sendJson(res, 502, { ok: false, error: '没有在线 adb 设备' })
    const host = '127.0.0.1'
    const port = Number(serial.split(':').pop()) || 5555
    const sock = net.connect(port, host, () => {
      try { res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' }) } catch { sock.destroy(); return }
      sock.pipe(res)
      req.pipe(sock)
    })
    sock.on('error', (e) => { if (!res.headersSent) sendJson(res, 502, { ok: false, error: String(e?.message || e) }); else { try { res.destroy() } catch {} } })
    req.on('close', () => { try { sock.destroy() } catch {} })
    res.on('close', () => { try { sock.destroy() } catch {} })
  }

  function handler(req, res) {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { ok: false, error: '只支持 GET' })
      const u = new URL(req.url, 'http://lan.local')
      const pathname = u.pathname
      const qkey = u.searchParams.get('k') || ''
      if (qkey && safeEqual(qkey, key)) {
        res.writeHead(302, { 'Set-Cookie': COOKIE + '=' + key + '; Path=/; Max-Age=604800; HttpOnly; SameSite=Lax', Location: '/', 'Cache-Control': 'no-store' })
        res.end()
        return
      }
      const ck = cookieOf(req, COOKIE)
      const authed = !!ck && safeEqual(ck, key)
      if (pathname === '/' || pathname === '/index.html') return sendHtml(res, 200, authed ? VIEWER_HTML : GATE_HTML)
      if (!authed) return sendJson(res, 401, { ok: false, error: '需要密钥' })
      if (pathname === '/devices') return sendJson(res, 200, { ok: true, devices: (typeof getDevices === 'function' ? getDevices() : []) || [] })
      if (pathname === '/status') {
        const serial = upstreamOf(u)
        return sendJson(res, 200, { ok: !!serial, serial, port: state.port, key: state.key })
      }
      if (pathname === '/stream') return handleStream(req, res, u)
      if (pathname === '/adb') return handleAdb(req, res, u)
      if (pathname === '/input') {
        const serial = upstreamOf(u)
        if (!serial) return sendJson(res, 502, { ok: false, error: '没有在线 adb 设备' })
        const keyArg = u.searchParams.get('key')
        const textArg = u.searchParams.get('text')
        const args = ['-s', serial, 'shell', 'input']
        if (keyArg) args.push('keyevent', String(keyArg))
        else if (textArg) args.push('text', textArg.replace(/\s+/g, '%s'))
        else return sendJson(res, 400, { ok: false, error: '缺少 key 或 text' })
        return adbOut(serial, args.slice(3)).then((r) => sendJson(res, r.ok ? 200 : 502, { ok: r.ok, err: r.err }))
      }
      return sendJson(res, 404, { ok: false, error: 'not found' })
    } catch (e) {
      try { sendJson(res, 500, { ok: false, error: String(e?.message || e) }) } catch {}
    }
  }

  function listenAt(p) {
    return new Promise((resolve, reject) => {
      const s = http.createServer(handler)
      s.on('error', (e) => { try { s.close() } catch {}; reject(e) })
      s.listen(p, '0.0.0.0', () => { s.removeAllListeners('error'); try { s.unref() } catch {}; resolve(s) })
    })
  }

  async function start() {
    if (server) return info()
    let lastErr = null
    for (let i = 0; i < MAX_TRIES; i++) {
      try {
        server = await listenAt(state.port + i)
        state.port = state.port + i
        state.running = true
        state.error = ''
        state.startedAt = Date.now()
        return info()
      } catch (e) {
        lastErr = e
        if (e && e.code === 'EADDRINUSE') continue
        break
      }
    }
    state.error = String(lastErr?.message || lastErr || 'listen failed')
    state.running = false
    return info()
  }

  function stop() {
    if (server) { try { server.close() } catch {}; try { server.closeAllConnections?.() } catch {}; server = null }
    state.running = false
    return info()
  }

  function info() {
    const addrs = lanAddresses().map((a) => ({ name: a.name, address: a.address, url: `http://${a.address}:${state.port}/` }))
    return {
      running: state.running,
      port: state.port,
      key: state.key,
      address: addrs[0]?.address || '',
      urls: addrs.map((a) => `http://${a.address}:${state.port}/?k=${key}`),
      addresses: addrs,
      error: state.error,
    }
  }

  return { state, start, stop, info, key }
}

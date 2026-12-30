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
html,body{margin:0;height:100%;background:#000;overflow:hidden;font:13px system-ui,sans-serif;color:#eee}
#wrap{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;overflow:hidden}
#scr{max-width:none;max-height:none;object-fit:contain;display:block;touch-action:none;user-select:none;-webkit-user-select:none;transform-origin:center center}
#off{position:fixed;inset:0;display:none;align-items:center;justify-content:center;text-align:center;padding:24px;box-sizing:border-box;color:#bbb}
.bar{position:fixed;left:0;right:0;display:flex;gap:5px;align-items:center;padding:5px;background:rgba(0,0,0,.72);flex-wrap:wrap;z-index:3}
#top{top:0}#bar{bottom:0}
.bar select,.bar button,.bar input{padding:5px 7px;border-radius:5px;border:1px solid #5a5a5a;background:#20242a;color:#eee;font-size:12px}
#panel{position:fixed;right:8px;top:38px;display:none;z-index:4;padding:8px;background:rgba(18,22,28,.94);border:1px solid #3a424e;border-radius:8px;flex-direction:column;gap:6px;min-width:170px}
#panel.on{display:flex}
#panel label{display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:12px;color:#cdd}
#panel select{width:96px;padding:4px;border-radius:4px;border:1px solid #555;background:#222;color:#eee}
</style></head><body>
<div class="bar" id="top">
<select id="dev"></select><button id="go">应用</button>
<button id="home">Home</button><button id="back">Back</button><button id="rec">Recents</button>
<button id="set">⚙ 画质</button><button id="zm">−</button><button id="zp">+</button><button id="zf">适应</button><span id="sz" style="color:#9ab;min-width:32px"></span>
</div>
<div id="panel">
<label>帧率<select id="fps"><option>3</option><option>5</option><option>10</option><option>15</option><option>20</option></select></label>
<label>画质<select id="q"><option value="30">低 30</option><option value="50">中 50</option><option value="70">高 70</option><option value="90">极高 90</option></select></label>
<label>分辨率<select id="mw"><option value="480">480</option><option value="640">640</option><option value="960">960</option><option value="0">原始</option></select></label>
<button id="apply">应用画质</button>
</div>
<div id="wrap"><img id="scr" alt="screen"></div><div id="off">未连接 Android 虚拟机…</div>
<div class="bar" id="bar">
<input id="tx" placeholder="输入文字"><button id="send">Send</button>
<button id="kb">⌨</button><button id="whu">Wheel+</button><button id="whd">Wheel-</button>
</div>
<script>
(function(){
var SW=0,SH=0,Z=1,img=document.getElementById('scr'),off=document.getElementById('off'),dev=document.getElementById('dev'),busy=false;
function api(q){fetch('/input?'+q).catch(function(){});}
function cur(){return dev.value;}
function refresh(){
 fetch('/devices').then(function(r){return r.json();}).then(function(d){
  var c=cur(),list=d.devices||[];
  dev.innerHTML=list.map(function(x){return '<option value="'+encodeURIComponent(x)+'">'+x+'</option>';}).join('');
  if(list.indexOf(c)>=0)dev.value=c;
 }).catch(function(){});
}
function fit(){var r=img.getBoundingClientRect();return Math.min(r.width/SW,r.height/SH)||1;}
function zoom(z){Z=Math.max(0.5,Math.min(4,z));img.style.transform='scale('+Z+')';document.getElementById('sz').textContent=Math.round(Z*100)+'%';}
function pos(e){var s=fit()*Z,r=img.getBoundingClientRect();var ox=r.left+(r.width-SW*s)/2,oy=r.top+(r.height-SH*s)/2;
 var x=Math.round((e.clientX-ox)/s),y=Math.round((e.clientY-oy)/s);return [Math.max(0,Math.min(SW-1,x)),Math.max(0,Math.min(SH-1,y))];}
var lx=0,ly=0,drag=null,lastMove=0,downAt=0;
img.addEventListener('contextmenu',function(e){e.preventDefault();});
img.addEventListener('pointerdown',function(e){
 e.preventDefault();try{img.setPointerCapture(e.pointerId);}catch(_){}
 var p=pos(e);lx=p[0];ly=p[1];downAt=Date.now();drag={};
 api('down&x='+lx+'&y='+ly+'&serial='+encodeURIComponent(cur()));
});
img.addEventListener('pointermove',function(e){
 if(!drag)return;var p=pos(e);if(p[0]===lx&&p[1]===ly)return;lx=p[0];ly=p[1];
 var now=Date.now();if(now-lastMove>=40){lastMove=now;api('move&x='+lx+'&y='+ly+'&serial='+encodeURIComponent(cur()));}
});
function up(){if(!drag)return;drag=null;
 api(downAt&&Date.now()-downAt<250?'tap':'up&x='+lx+'&y='+ly)+'&serial='+encodeURIComponent(cur());
}
img.addEventListener('pointerup',up);img.addEventListener('pointercancel',up);
img.addEventListener('dblclick',function(){zoom(Z>1?1:2);});
document.getElementById('zp').onclick=function(){zoom(Z+0.5);};
document.getElementById('zm').onclick=function(){zoom(Z-0.5);};
document.getElementById('zf').onclick=function(){zoom(1);};
var panel=document.getElementById('panel');
document.getElementById('set').onclick=function(){panel.classList.toggle('on');};
document.getElementById('apply').onclick=function(){
 var q='fps='+document.getElementById('fps').value+'&quality='+document.getElementById('q').value+'&maxwidth='+document.getElementById('mw').value;
 fetch('/config?'+q,{cache:'no-store'}).then(function(r){return r.json();}).then(function(){panel.classList.remove('on');play();}).catch(function(){});
};
document.getElementById('go').onclick=function(){refresh();boot();};
document.getElementById('home').onclick=function(){api('key=home&serial='+encodeURIComponent(cur()));};
document.getElementById('back').onclick=function(){api('key=back&serial='+encodeURIComponent(cur()));};
document.getElementById('rec').onclick=function(){api('key=recents&serial='+encodeURIComponent(cur()));};
function sendText(){var v=document.getElementById('tx').value;if(!v)return;api('text='+encodeURIComponent(v)+'&serial='+encodeURIComponent(cur()));document.getElementById('tx').value='';}
document.getElementById('send').onclick=sendText;
document.getElementById('tx').addEventListener('keydown',function(e){if(e.key==='Enter'){e.preventDefault();sendText();}});
document.getElementById('kb').onclick=function(){var b=document.getElementById('bar');b.style.display=b.style.display==='none'?'flex':'none';};
document.getElementById('whu').onclick=function(){api('swipe&x=540&y=1200&x2=540&y2=500&serial='+encodeURIComponent(cur()));};
document.getElementById('whd').onclick=function(){api('swipe&x=540&y=500&x2=540&y2=1200&serial='+encodeURIComponent(cur()));};
function play(){img.style.visibility='visible';off.style.display='none';img.src='/stream?serial='+encodeURIComponent(cur())+'&fps='+document.getElementById('fps').value+'&w='+document.getElementById('mw').value+'&q='+document.getElementById('q').value+'&t='+Date.now();}
function boot(){
 if(busy)return;busy=true;
 fetch('/status?serial='+encodeURIComponent(cur()),{cache:'no-store'}).then(function(r){if(!r.ok)throw new Error('HTTP '+r.status);return r.json();})
 .then(function(s){SW=s.w||720;SH=s.h||1280;document.getElementById('sz').textContent=Math.round(Z*100)+'%';busy=false;play();})
 .catch(function(){off.style.display='flex';img.style.visibility='hidden';busy=false;setTimeout(boot,1500);});
}
img.onerror=function(){off.style.display='flex';img.style.visibility='hidden';setTimeout(boot,1200);};
refresh();boot();
})();
</script></body></html>`

export function createAndroidLan({ port = 8592, getDevices }) {
  const key = crypto.randomBytes(16).toString('hex')
  const state = { key, port, running: false, error: '', startedAt: Date.now() }
  let server = null
  const cfg = { fps: 8, quality: 70, maxwidth: 640 }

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
    const fps = Math.max(1, Math.min(20, Number(u.searchParams.get('fps') || cfg.fps) || cfg.fps))
    const maxw = u.searchParams.get('w') !== null ? Math.max(0, Math.min(1440, Number(u.searchParams.get('w')) || 0)) : cfg.maxwidth
    const quality = Math.max(10, Math.min(95, Number(u.searchParams.get('q') || cfg.quality) || cfg.quality))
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
          let payload = r.out
          if (maxw > 0 || quality < 95) {
            const vf = (maxw > 0 ? 'scale=-2:' + Math.min(maxw, 1440) + ':flags=fast_bilinear,' : '') + 'format=yuvj420p'
            const ff = spawn('ffmpeg', ['-loglevel', 'error', '-f', 'image2pipe', '-vcodec', 'png', '-i', 'pipe:0', '-vf', vf, '-q:v', String(Math.max(2, Math.round((100 - quality) / 5))), '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'])
            const t = setTimeout(() => { try { ff.kill('SIGKILL') } catch {} }, 8000)
            const chunks = []
            ff.stdout.on('data', (d) => chunks.push(d))
            ff.stderr.on('data', () => {})
            ff.on('close', () => { clearTimeout(t); const jpg = Buffer.concat(chunks); if (jpg.length > 100) {
              try { res.write(`--ANDVMFRAME\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpg.length}\r\n\r\n`); res.write(jpg); res.write('\r\n') } catch {}
            } })
            ff.on('error', () => { clearTimeout(t); try { res.write(`--ANDVMFRAME\r\nContent-Type: image/png\r\nContent-Length: ${r.out.length}\r\n\r\n`); res.write(r.out); res.write('\r\n') } catch {} })
            ff.stdin.end(r.out)
          } else {
            res.write(`--ANDVMFRAME\r\nContent-Type: image/png\r\nContent-Length: ${r.out.length}\r\n\r\n`)
            res.write(r.out)
            res.write('\r\n')
          }
        }
      } catch (e) {
        if (alive) { try { res.write(`--ANDVMFRAME\r\nContent-Type: text/plain\r\n\r\n${String(e?.message || e)}\r\n`) } catch {} }
      } finally { busy = false }
    }
    tick()
    const timer = setInterval(tick, Math.max(60, Math.round(1000 / fps)))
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
      if (pathname === '/config') {
        for (const [k, min, max] of [['fps', 1, 20], ['quality', 10, 95], ['maxwidth', 0, 1440]]) {
          if (u.searchParams.get(k) !== null) cfg[k] = Math.max(min, Math.min(max, Number(u.searchParams.get(k)) || cfg[k]))
        }
        return sendJson(res, 200, { ok: true, ...cfg })
      }
      if (pathname === '/status') {
        const serial = upstreamOf(u)
        return sendJson(res, 200, { ok: !!serial, serial, port: state.port, w: 720, h: 1280, ...cfg })
      }
      if (pathname === '/stream') return handleStream(req, res, u)
      if (pathname === '/adb') return handleAdb(req, res, u)
      if (pathname === '/input') {
        const serial = upstreamOf(u)
        if (!serial) return sendJson(res, 502, { ok: false, error: '没有在线 adb 设备' })
        const q = u.searchParams
        const args = ['-s', serial, 'shell', 'input']
        if (q.get('key')) args.push('keyevent', String(q.get('key')))
        else if (q.get('text')) args.push('text', q.get('text').replace(/\s+/g, '%s'))
        else if (q.get('tap')) args.push('tap', q.get('x') || '0', q.get('y') || '0')
        else if (q.get('down')) args.push('swipe', q.get('x') || '0', q.get('y') || '0', q.get('x') || '0', q.get('y') || '0', '60')
        else if (q.get('move')) args.push('swipe', q.get('x') || '0', q.get('y') || '0', q.get('x') || '0', q.get('y') || '0', '10')
        else if (q.get('up')) args.push('swipe', q.get('x') || '0', q.get('y') || '0', q.get('x') || '0', q.get('y') || '0', '10')
        else if (q.get('swipe')) args.push('swipe', q.get('x') || '540', q.get('y') || '1000', q.get('x2') || '540', q.get('y2') || '400', '300')
        else return sendJson(res, 400, { ok: false, error: '缺少操作参数' })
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

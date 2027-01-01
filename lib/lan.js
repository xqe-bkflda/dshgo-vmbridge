// 局域网转发：把 pntview（127.0.0.1:<port>）的投屏转发到 0.0.0.0:<lanPort>，
// 每次插件启动生成一个新密钥，局域网里的设备必须带密钥才能看。
// 只放行白名单路径（/、/stream、/snap.jpg、/input、/status），不把 pntview 的密钥暴露给局域网。

import os from 'node:os'
import http from 'node:http'
import crypto from 'node:crypto'

const COOKIE = 'pnt_lan'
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
    if (i < 0) continue
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim())
  }
  return ''
}

function scoreAddr(name, addr) {
  let s = 0
  if (/^192\.168\./.test(addr)) s += 30
  else if (/^10\./.test(addr)) s += 20
  else if (/^172\.(1[6-9]|2\d|3[01])\./.test(addr)) s += 20
  else s += 5
  if (/^(wlan|wifi|ap|eth)/i.test(name)) s += 50
  if (/^169\.254\./.test(addr)) s -= 100
  return s
}

export function lanAddresses() {
  const out = []
  let ifs = {}
  try { ifs = os.networkInterfaces() } catch {}
  for (const [name, list] of Object.entries(ifs)) {
    for (const a of list || []) {
      if (!a || a.family !== 'IPv4' || a.internal) continue
      out.push({ name, address: a.address, score: scoreAddr(name, a.address) })
    }
  }
  out.sort((x, y) => y.score - x.score)
  return out
}

const GATE_HTML = `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<title>PocketNT 投屏 · 输入密钥</title>
<style>
html,body{margin:0;height:100%;background:#111;color:#eee;font:15px system-ui,sans-serif}
#box{min-height:100%;display:flex;flex-direction:column;gap:12px;align-items:center;justify-content:center;padding:24px;box-sizing:border-box}
#box input{width:min(320px,80vw);padding:10px 12px;border-radius:8px;border:1px solid #555;background:#222;color:#eee;font-size:16px}
#box button{padding:10px 18px;border-radius:8px;border:1px solid #555;background:#333;color:#eee;font-size:16px}
#box .t{color:#aaa;font-size:13px;text-align:center;max-width:320px;line-height:1.6}
</style></head>
<body><div id="box">
<div>PocketNT 投屏</div>
<input id="k" placeholder="输入密钥" autocomplete="off" autocapitalize="off" spellcheck="false">
<button id="go">进入</button>
<div class="t">密钥在 DSH 里打开「PocketNT 投屏」插件面板，点「复制链接地址」拿到。每次启动插件都会换新密钥。</div>
</div>
<script>
var go=function(){var v=document.getElementById('k').value.trim();if(!v)return;location.href='/?k='+encodeURIComponent(v);};
document.getElementById('go').onclick=go;
document.getElementById('k').addEventListener('keydown',function(e){if(e.key==='Enter')go();});
</script></body></html>`

const VIEWER_HTML = `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<title>PocketNT 投屏</title>
<style>
html,body{margin:0;height:100%;background:#000;overflow:hidden;font:13px system-ui,sans-serif;color:#eee}
#stage{position:fixed;inset:0;overflow:hidden;touch-action:none}
#canvas{position:absolute;left:0;top:0;transform-origin:0 0;transform:translate3d(0,0,0) scale(1);will-change:transform;touch-action:none}
#scr{display:block;touch-action:none;user-select:none;-webkit-user-select:none;background:#000;max-width:none;max-height:none;-webkit-user-drag:none}
#off{position:fixed;inset:0;display:none;align-items:center;justify-content:center;color:#bbb;font-size:15px;text-align:center;padding:24px;box-sizing:border-box}
.bar{position:fixed;left:0;right:0;display:flex;gap:5px;padding:5px;background:rgba(0,0,0,.72);flex-wrap:wrap;align-items:center;z-index:3}
#top{top:0}
#bar{bottom:0}
.bar select,.bar input,.bar button{padding:5px 7px;border-radius:5px;border:1px solid #5a5a5a;background:#20242a;color:#eee;font-size:12px}
.bar input{flex:1 1 100px;min-width:60px}
.bar button{cursor:pointer}
#panel{position:fixed;right:8px;top:38px;display:none;z-index:4;padding:8px;background:rgba(18,22,28,.94);border:1px solid #3a424e;border-radius:8px;flex-direction:column;gap:6px;min-width:170px}
#panel.on{display:flex}
#panel label{display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:12px;color:#cdd}
#panel select{width:96px;padding:4px;border-radius:4px;border:1px solid #555;background:#222;color:#eee}
</style></head>
<body>
<div id="stage"><div id="canvas"><img id="scr" alt="screen" draggable="false"></div></div>
<div id="off">未连接 Windows 投屏…</div>
<div class="bar" id="top">
<button id="set">⚙ 画质</button>
<button id="zm">−</button><button id="zp">+</button><button id="zf">适应</button>
<span id="sz" style="color:#9ab;min-width:32px"></span>
<button id="kb">⌨</button>
</div>
<div id="panel">
<label>帧率<select id="fps"><option>5</option><option>10</option><option>15</option><option>20</option><option>30</option></select></label>
<label>画质<select id="q"><option value="30">低 30</option><option value="50">中 50</option><option value="70">高 70</option><option value="90">极高 90</option></select></label>
<label>分辨率<select id="mw"><option value="640">640</option><option value="960">960</option><option value="1280">1280</option><option value="0">原始</option></select></label>
<button id="apply">应用画质</button>
</div>
<div class="bar" id="bar">
<input id="tx" placeholder="text" autocomplete="off">
<button id="send">Send</button>
<button data-vk="13">Enter</button><button data-vk="27">Esc</button><button data-vk="8">Bksp</button><button data-vk="9">Tab</button><button data-vk="91">Win</button>
<button id="rc">RClick</button><button id="whu">Wheel+</button><button id="whd">Wheel-</button>
</div>
<script>
(function(){
var SW=1280,SH=800,Z=1,TX=0,TY=0,booting=false;
var img=document.getElementById('scr'),stage=document.getElementById('stage'),canvas=document.getElementById('canvas'),off=document.getElementById('off');
function get(q){fetch('/input?'+q).catch(function(){});}
function fit(){return SW>0&&SH>0?(Math.min(stage.clientWidth/SW,stage.clientHeight/SH)||1):1;}
function clamp(){
 var f=fit()*Z, w=SW*f, h=SH*f, vw=stage.clientWidth, vh=stage.clientHeight;
 var mx=Math.max(0,(w-vw)/2), my=Math.max(0,(h-vh)/2);
 TX=Math.max(-mx,Math.min(mx,TX));
 TY=Math.max(-my,Math.min(my,TY));
}
function apply(){
 var f=fit()*Z, ox=(stage.clientWidth-SW*f)/2+TX, oy=(stage.clientHeight-SH*f)/2+TY;
 canvas.style.transform='translate3d('+ox+'px,'+oy+'px,0) scale('+f+')';
 document.getElementById('sz').textContent=Math.round(Z*100)+'%';
}
function pos(e){
 var f=fit()*Z, ox=(stage.clientWidth-SW*f)/2+TX, oy=(stage.clientHeight-SH*f)/2+TY;
 var x=Math.round((e.clientX-ox)/f), y=Math.round((e.clientY-oy)/f);
 return [Math.max(0,Math.min(SW-1,x)),Math.max(0,Math.min(SH-1,y))];
}
function setZoom(z,anchor){
 z=Math.max(1,Math.min(5,z));
 var f0=fit()*Z, f1=fit()*z;
 var cx=anchor?anchor[0]:stage.clientWidth/2, cy=anchor?anchor[1]:stage.clientHeight/2;
 var vx=(cx-stage.clientWidth/2-TX)/f0, vy=(cy-stage.clientHeight/2-TY)/f0;
 Z=z;TX=cx-stage.clientWidth/2-vx*f1;TY=cy-stage.clientHeight/2-vy*f1;
 clamp();apply();
}
var lx=0,ly=0,drag=null,winDown=false,lastMove=0,pan=null,pts=[],pinchD=0;
function releaseWin(x,y){if(winDown){get('type=up&x='+x+'&y='+y+'&btn=0');winDown=false;}}
function clickAt(x,y,btn){
 get('type=move&x='+x+'&y='+y);
 get('type=down&x='+x+'&y='+y+'&btn='+btn);
 setTimeout(function(){get('type=up&x='+x+'&y='+y+'&btn='+btn);},60);
}
stage.addEventListener('contextmenu',function(e){e.preventDefault();});
stage.addEventListener('dblclick',function(e){e.preventDefault();e.stopPropagation();});
document.addEventListener('gesturestart',function(e){e.preventDefault();});
stage.addEventListener('pointerdown',function(e){
 e.preventDefault();
 try{stage.setPointerCapture(e.pointerId);}catch(_){}
 if(e.pointerType==='touch'){
  pts.push({id:e.pointerId,x:e.clientX,y:e.clientY});
  if(pts.length>=2){
   releaseWin(lx,ly);drag=null;
   var cx=0,cy=0,i;
   for(i=0;i<pts.length;i++){cx+=pts[i].x;cy+=pts[i].y;}
   cx/=pts.length;cy/=pts.length;
   pan={x:cx,y:cy};
   pinchD=Math.hypot(pts[0].x-pts[1].x,pts[0].y-pts[1].y)||0;
   return;
  }
  if(pan)return;
 }
 if(e.button===2){var p2=pos(e);lx=p2[0];ly=p2[1];clickAt(lx,ly,1);return;}
 if(e.button===1){var p1=pos(e);lx=p1[0];ly=p1[1];clickAt(lx,ly,2);return;}
 if(e.pointerType==='mouse'&&e.button!==0)return;
 var p=pos(e);lx=p[0];ly=p[1];
 drag={id:e.pointerId,sx:e.clientX,sy:e.clientY,tx:TX,ty:TY,lx:lx,ly:ly,moved:false};
});
stage.addEventListener('pointermove',function(e){
 if(e.pointerType==='touch'){
  var found=false;
  for(var i=0;i<pts.length;i++){if(pts[i].id===e.pointerId){pts[i].x=e.clientX;pts[i].y=e.clientY;found=true;}}
  if(pts.length>=2){
   e.preventDefault();
   var cx=0,cy=0,j;for(j=0;j<pts.length;j++){cx+=pts[j].x;cy+=pts[j].y;}cx/=pts.length;cy/=pts.length;
   if(pan){
    var d=Math.hypot(pts[0].x-pts[1].x,pts[0].y-pts[1].y)||pinchD||1;
    if(pinchD>0)setZoom(Z*d/pinchD,[cx,cy]);
    pinchD=d;
    TX+=cx-pan.x;TY+=cy-pan.y;pan.x=cx;pan.y=cy;
    clamp();apply();
   }
   return;
  }
  if(pan||!found)return;
 }
 if(!drag||drag.id!==e.pointerId)return;
 var dx=e.clientX-drag.sx,dy=e.clientY-drag.sy;
 if(!drag.moved&&(Math.abs(dx)>6||Math.abs(dy)>6)){
  drag.moved=true;
  if(Z<=1.01){
   get('type=move&x='+drag.lx+'&y='+drag.ly);
   get('type=down&x='+drag.lx+'&y='+drag.ly+'&btn=0');
   winDown=true;
  }
 }
 if(drag.moved&&Z>1.01){TX=drag.tx+dx;TY=drag.ty+dy;clamp();apply();return;}
 var p=pos(e);lx=p[0];ly=p[1];
 if(winDown||p[0]!==drag.lx||p[1]!==drag.ly||e.pointerType==='mouse'){
  var now=Date.now();
  if(now-lastMove>=25){lastMove=now;drag.lx=p[0];drag.ly=p[1];get('type=move&x='+lx+'&y='+ly);}
 }
});
function up(e){
 if(e.pointerType==='touch'){
  pts=pts.filter(function(p){return p.id!==e.pointerId;});
  if(pts.length<2){pan=null;pinchD=0;}
  if(pts.length>0){releaseWin(lx,ly);return;}
 }
 if(!drag||drag.id!==e.pointerId)return;
 var d=drag;drag=null;
 if(d.moved){
  if(winDown){var pm=pos(e);lx=pm[0];ly=pm[1];get('type=move&x='+lx+'&y='+ly);releaseWin(lx,ly);}
  return;
 }
 releaseWin(lx,ly);
 var p=pos(e);lx=p[0];ly=p[1];
 clickAt(lx,ly,0);
}
stage.addEventListener('pointerup',up);
stage.addEventListener('pointercancel',function(e){
 if(e.pointerType==='touch'){pts=pts.filter(function(p){return p.id!==e.pointerId;});if(pts.length<2){pan=null;pinchD=0;}}
 releaseWin(lx,ly);drag=null;
});
document.getElementById('zp').onclick=function(){setZoom(Z+0.5);};
document.getElementById('zm').onclick=function(){setZoom(Z-0.5);};
document.getElementById('zf').onclick=function(){Z=1;TX=0;TY=0;clamp();apply();};
var panel=document.getElementById('panel');
document.getElementById('set').onclick=function(){panel.classList.toggle('on');};
document.getElementById('apply').onclick=function(){
 var q='fps='+document.getElementById('fps').value+'&quality='+document.getElementById('q').value+'&maxwidth='+document.getElementById('mw').value;
 fetch('/config?'+q,{cache:'no-store'}).then(function(r){return r.json();}).then(function(){panel.classList.remove('on');play();}).catch(function(){});
};
var tx=document.getElementById('tx');
function sendText(){var v=tx.value;if(!v)return;get('type=text&s='+encodeURIComponent(v));tx.value='';}
document.getElementById('send').onclick=sendText;
tx.addEventListener('keydown',function(e){if(e.key==='Enter'){e.preventDefault();sendText();}});
Array.prototype.forEach.call(document.querySelectorAll('button[data-vk]'),function(b){b.onclick=function(){var vk=b.dataset.vk;get('type=key&vk='+vk+'&down=1');setTimeout(function(){get('type=key&vk='+vk+'&down=0');},30);};});
document.getElementById('rc').onclick=function(){get('type=down&x='+lx+'&y='+ly+'&btn=1');get('type=up&x='+lx+'&y='+ly+'&btn=1');};
document.getElementById('whu').onclick=function(){get('type=wheel&x='+lx+'&y='+ly+'&d=120');};
document.getElementById('whd').onclick=function(){get('type=wheel&x='+lx+'&y='+ly+'&d=-120');};
document.getElementById('kb').onclick=function(){var b=document.getElementById('bar');b.style.display=b.style.display==='none'?'flex':'none';};
img.onerror=function(){off.style.display='flex';img.style.visibility='hidden';setTimeout(boot,1200);};
function play(){img.style.visibility='visible';off.style.display='none';img.src='/stream?t='+Date.now();}
function boot(){
 if(booting)return;booting=true;
 fetch('/status',{cache:'no-store'}).then(function(r){if(!r.ok)throw new Error('HTTP '+r.status);return r.json();}).then(function(s){
    SW=s.w||1280;SH=s.h||800;
    img.style.width=SW+'px';img.style.height=SH+'px';
    document.getElementById('sz').textContent=Math.round(Z*100)+'%';
    if(s.fps)document.getElementById('fps').value=String(Math.min(30,s.fps));
    if(s.q)document.getElementById('q').value=String(s.q);
    if(s.maxw!==undefined)document.getElementById('mw').value=String(s.maxw);
    booting=false;clamp();apply();play();
  }).catch(function(){off.style.display='flex';img.style.visibility='hidden';booting=false;setTimeout(boot,1500);});
}
window.addEventListener('resize',function(){clamp();apply();});
img.style.width=SW+'px';img.style.height=SH+'px';clamp();apply();
boot();
})();
</script></body></html>`

function sendHtml(res, code, body) {
  res.writeHead(code, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

function sendJson(res, code, obj) {
  const b = Buffer.from(JSON.stringify(obj))
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': b.length,
  })
  res.end(b)
}

export function createLan({ port = 8591, getUpstream }) {
  // 每次创建（= 每次插件启动）都换一个新密钥，不落盘。
  const key = crypto.randomBytes(16).toString('hex')
  const state = { key, port, running: false, error: '', startedAt: Date.now() }
  let server = null

  function proxy(req, res, path) {
    const up = getUpstream() || {}
    const upPort = up.port || 8590
    const upHost = up.host || '127.0.0.1'
    const upKey = up.key || ''
    const isStream = path.indexOf('/stream') === 0
    const headers = { 'X-Pnt-Key': upKey }
    let preq
    try {
      preq = http.request({ host: upHost, port: upPort, path, method: 'GET', headers }, (pres) => {
        const h = { 'Content-Type': pres.headers['content-type'] || 'application/octet-stream', 'Cache-Control': 'no-store' }
        if (pres.headers['content-length']) h['Content-Length'] = pres.headers['content-length']
        res.writeHead(pres.statusCode || 502, h)
        pres.pipe(res)
        pres.on('error', () => { try { res.destroy() } catch {} })
      })
    } catch (e) {
      sendJson(res, 502, { ok: false, error: 'invald upstream: ' + String(e?.message || e) })
      return
    }
    if (!isStream) preq.setTimeout(12000, () => preq.destroy(new Error('upstream timeout')))
    preq.on('error', (e) => {
      if (!res.headersSent) sendJson(res, 502, { ok: false, error: '投屏未连接：' + String(e?.message || e) })
      else { try { res.destroy() } catch {} }
    })
    res.on('close', () => { try { preq.destroy() } catch {} })
    preq.end()
  }

  function handler(req, res) {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { ok: false, error: '只支持 GET' })
      const u = new URL(req.url, 'http://lan.local')
      const pathname = u.pathname
      const qkey = u.searchParams.get('k') || ''
      if (qkey && safeEqual(qkey, key)) {
        res.writeHead(302, {
          'Set-Cookie': COOKIE + '=' + key + '; Path=/; Max-Age=604800; HttpOnly; SameSite=Lax',
          Location: '/',
          'Cache-Control': 'no-store',
        })
        res.end()
        return
      }
      const ck = cookieOf(req, COOKIE)
      const authed = !!ck && safeEqual(ck, key)
      if (pathname === '/' || pathname === '/index.html') {
        if (!authed) return sendHtml(res, 200, GATE_HTML)
        return sendHtml(res, 200, VIEWER_HTML)
      }
      if (!authed) return sendJson(res, 401, { ok: false, error: '需要密钥' })
      if (pathname === '/status' || pathname === '/stream' || pathname === '/snap.jpg' || pathname === '/input' || pathname === '/config') {
        return proxy(req, res, pathname + u.search)
      }
      return sendJson(res, 404, { ok: false, error: 'not found' })
    } catch (e) {
      try { sendJson(res, 500, { ok: false, error: String(e?.message || e) }) } catch {}
    }
  }

  function listenAt(p) {
    return new Promise((resolve, reject) => {
      const s = http.createServer(handler)
      s.on('error', (e) => { try { s.close() } catch {} ; reject(e) })
      s.listen(p, '0.0.0.0', () => { s.removeAllListeners('error'); try { s.unref() } catch {} ; resolve(s) })
    })
  }

  async function start() {
    if (server) return info()
    const base = state.port || port
    let lastErr = null
    for (let i = 0; i < MAX_TRIES; i++) {
      try {
        server = await listenAt(base + i)
        state.port = base + i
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
    if (server) {
      try { server.close() } catch {}
      try { server.closeAllConnections?.() } catch {}
      server = null
    }
    state.running = false
    return info()
  }

  function urls() {
    const out = lanAddresses().map((a) => `http://${a.address}:${state.port}/?k=${key}`)
    return out
  }

  function info() {
    const addrs = lanAddresses().map((a) => ({ name: a.name, address: a.address, url: `http://${a.address}:${state.port}/` }))
    return {
      running: state.running,
      port: state.port,
      key: state.key,
      address: addrs[0]?.address || '',
      urls: urls(),
      addresses: addrs,
      error: state.error,
    }
  }

  return { state, start, stop, info, key }
}

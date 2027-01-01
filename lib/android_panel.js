import { devices, active, setActive, markUsed, persist, adb, devicesAny, scanAdb } from './android.js'

  // 从 form 提交的 event.value 里把端口/名字掏出来，容忍各种形态
  function pickField(event, key) {
    const v = event && event.value
    if (v == null) return ''
    if (typeof v === 'string' || typeof v === 'number') return key === 'port' ? v : ''
    if (typeof v !== 'object') return ''
    const cands = key === 'port'
      ? [v.data && v.data.adbPort, v.adbPort, v['data.adbPort'], v.data && v.data.port, v.port, v['data.port'], v.value, v.text]
      : [v.data && v.data.adbName, v.adbName, v['data.adbName'], v.data && v.data.name, v.name, v['data.name']]
    for (const c of cands) if (c !== undefined && c !== null && c !== '') return c
    if (key === 'port') {
      const flat = []
      const walk = (o, d) => {
        if (d > 3 || o == null) return
        if (typeof o !== 'object') { flat.push(o); return }
        for (const k of Object.keys(o)) walk(o[k], d + 1)
      }
      walk(v, 0)
      return flat.find((x) => /^\s*(?:[\w.\-]+:)?[\d\uff10-\uff19]{1,5}\s*$/.test(String(x))) || flat[0] || ''
    }
    return ''
  }

  function normalizePort(raw) {
    let s = String(raw == null ? '' : raw).normalize('NFKC').replace(/[\s\u3000]+/g, '').trim()
    if (/^\d{1,5}$/.test(s)) s = `127.0.0.1:${s}`
    return s
  }

  // 面板的共享状态：view/data/actions 三个闭包都要用，提到同一层
  let panelSelected = active
  const panelEnRef = { v: false }

export function getAndroidPanelState() { return { panelSelected, panelEnRef } }

export const androidPanelParts = {

      view: (scope, caps) => {
        panelEnRef.v = String(caps && caps.locale || '').startsWith('en')
        const en = panelEnRef.v
        return {
          v: 2,
          type: 'stack',
          title: en ? 'VM Bridge (adb)' : '虚拟机桥（adb）',
          children: [
            { type: 'text', text: { $: 'data.androidSummary' }, tone: 'muted' },
            { type: 'list', items: { $: 'data.androidDeviceItems' } },
            { type: 'text', text: { $: 'data.androidSelectedHint' }, tone: 'muted' },
            { type: 'form', submitLabel: en ? 'Add / connect' : '添加并连接', submit: 'android_addport', children: [
              { type: 'textField', label: en ? 'ADB address (port or IP:port)' : 'ADB 地址（端口或 IP:端口）', bind: 'data.adbPort',
                placeholder: '56103 / 192.168.1.36:38881', required: true, value: { $: 'data.adbPort' } },
              { type: 'textField', label: en ? 'Name (optional)' : '名字（可选）', bind: 'data.adbName',
                placeholder: en ? 'e.g. phone-1' : '如：整机1', value: { $: 'data.adbName' } },
            ] },
            { type: 'actions', items: [
              { label: en ? 'Set default' : '设为默认', action: 'android_setdefault' },
              { label: en ? 'Remove' : '移除选中', action: 'android_remove' },
              { label: en ? 'Refresh' : '刷新', action: 'android_refresh' },
              { label: en ? 'Scan' : '扫描', action: 'android_scan' },
            ] },
            { type: 'text', text: { $: 'data.androidHint' }, tone: 'muted' },
          ],
        }
      },
      data: (scope, emit, caps) => {
        panelEnRef.v = String(caps && caps.locale || '').startsWith('en')
        const en = panelEnRef.v
        let stop = false
        let lastSig = null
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
              action: { id: 'android_select', args: { serial: d.serial } },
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
            androidSummary: `${en ? 'Devices' : '设备'} ${devices.length}  ·  ${en ? 'Default' : '默认'} ${active || '—'}  ·  OS ${os}  ·  root ${rootTxt}`,
            androidDeviceItems: deviceItems,
            androidSelectedHint: panelSelected
              ? (en ? 'Selected' : '已选中') + ': ' + panelSelected
              : (en ? 'Tap a row to select it.' : '点一行选中它，再设默认/移除。'),
            androidHint: devices.length < 2
              ? (en ? 'Add more ports to control several VMs at once.' : '再加几个端口，就能同时操控多台虚拟机。')
              : (en ? 'AI tools: pass device=<name or port>, or use vm_batch_*.' : 'AI 工具用 device=<名字或端口> 指定；批量用 vm_batch_* 系列。'),
          }
          const sig = JSON.stringify({ ...model, adbPort: '', adbName: '' })
          if (sig === lastSig) return
          lastSig = sig
          emit(model)
        }
        tick()
        const timer = setInterval(tick, 3000)
        return () => { stop = true; clearInterval(timer) }
}

}

export const androidPanelActions = {
        select: (scope, event) => {
          const v = event && event.value
          const s = v && (v.serial || (v.args && v.args.serial))
          if (!s) return {}
          panelSelected = s
          return { refresh: true, toast: (panelEnRef.v ? 'Selected' : '已选中') + ' ' + s }
        },
        addport: async (scope, event) => {
          const rawPort = pickField(event, 'port')
          const rawName = pickField(event, 'adbName')
          const pv = rawPort && typeof rawPort === 'object' && rawPort.port !== undefined ? rawPort.port : rawPort
          const serial = normalizePort(pv)
          if (!/^[\w.\-]+:\d{1,5}$/.test(String(serial))) {
            return { toast: (panelEnRef.v ? 'Bad port' : '端口不对') + ': ' + JSON.stringify(String(pv)), refresh: true }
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
              ? `${panelEnRef.v ? 'Connected' : '已连上'} ${serial}${nm ? ' (' + nm + ')' : ''}`
              : `${serial} → ${(dev && dev.state) || (panelEnRef.v ? 'unreachable' : '连不上')}`,
          }
        },
        setdefault: () => {
          if (!panelSelected) return { toast: panelEnRef.v ? 'Select a row first' : '先选一行' }
          setActive(panelSelected)
          markUsed(panelSelected)
          return { refresh: true, toast: `${panelEnRef.v ? 'Default' : '默认'}: ${panelSelected}` }
        },
        remove: () => {
          if (!panelSelected) return { toast: panelEnRef.v ? 'Select a row first' : '先选一行' }
          const gone = panelSelected
          devices = devices.filter((d) => d.serial !== gone)
          if (active === gone) active = devices.length ? devices[devices.length - 1].serial : ''
          panelSelected = active
          persist()
          adb(['disconnect', gone], 8)
          return { refresh: true, toast: `${panelEnRef.v ? 'Removed' : '已移除'} ${gone}` }
        },
        refresh: () => ({ refresh: true, toast: panelEnRef.v ? 'Refreshed' : '已刷新' }),
        scan: async () => {
          const found = await scanAdb()
          if (found.length) {
            for (const addr of found) {
              if (!devices.some((d) => d.serial === addr)) devices.push({ name: '', serial: addr, lastUsed: Date.now() })
            }
            persist()
            return { refresh: true, toast: `${panelEnRef.v ? 'Found' : '找到'} ${found.length} ${panelEnRef.v ? 'device(s)' : '台'}` }
          }
          return { toast: panelEnRef.v ? 'No adb port found' : '没扫到 adb 端口' }
        },
}

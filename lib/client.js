// DSH 本体 Web 设置页：虚拟机桥状态 + 端口 + 局域网链接。
// 同源调用宿主路由 /api/dshgo-vmbridge/*（仅 owner 可访问）。
window.__ModuleLoader__.load({
  id: 'dshgo-vmbridge',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const ns = 'settings.vmbridge'
    const zh = {
      nav: '虚拟机桥',
      title: '虚拟机桥',
      intro: 'Android（adb）与 PocketNT Windows 投屏状态。工具由 AI 调用；这里只做状态查看、端口保存和局域网链接复制。',
      android: 'AndVM Android',
      windows: 'PocketNT Windows',
      root: 'Root',
      port: '地址',
      devices: '已注册设备',
      lan: '局域网',
      on: '已开启',
      off: '未开启',
      save: '保存',
      saved: '已保存',
      refresh: '刷新',
      copy: '复制链接',
      copied: '已复制',
      loading: '读取中…',
      failed: '读取失败：{error}',
      unavailable: '当前宿主没有提供 Web 设置槽位。',
      lanHint: '局域网链接带本次启动生成的随机密钥，重启插件后会换。',
      offline: '未连接',
      online: '在线',
      status: '状态',
      user: '用户 / 系统',
      badAddr: '地址不对（端口或 IP:端口）',
    }
    const en = {
      nav: 'VM Bridge',
      title: 'VM Bridge',
      intro: 'Android (adb) and PocketNT Windows status. Tools are called by the AI; this page shows status, saves ports and copies LAN links.',
      android: 'AndVM Android',
      windows: 'PocketNT Windows',
      root: 'Root',
      port: 'Address',
      devices: 'Devices',
      lan: 'LAN',
      on: 'On',
      off: 'Off',
      save: 'Save',
      saved: 'Saved',
      refresh: 'Refresh',
      copy: 'Copy link',
      copied: 'Copied',
      loading: 'Loading…',
      failed: 'Load failed: {error}',
      unavailable: 'The host provides no Web settings slot.',
      lanHint: 'LAN links carry a random key regenerated on each plugin start.',
      offline: 'Offline',
      online: 'Online',
      status: 'Status',
      user: 'User / OS',
      badAddr: 'Bad address (port or IP:port)',
    }

    const box = { padding: '10px 12px', borderRadius: 10, background: 'var(--dsw-alias-bg-secondary, rgba(128,128,128,0.08))', marginBottom: 12 }
    const row = { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', fontSize: 13, marginBottom: 8 }
    const label = { fontSize: 12, opacity: 0.65, minWidth: 74 }
    const input = {
      width: 190, boxSizing: 'border-box', padding: '6px 8px', borderRadius: 8,
      border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.4))',
      background: 'var(--dsw-alias-bg-input, transparent)', color: 'var(--dsw-alias-label-primary, inherit)', font: 'inherit',
    }
    const btn = {
      padding: '6px 12px', borderRadius: 8, border: '0.5px solid var(--dsw-alias-border-l3, rgba(128,128,128,0.45))',
      background: 'var(--dsw-alias-bg-secondary, rgba(128,128,128,0.14))',
      color: 'var(--dsw-alias-label-primary, inherit)', font: 'inherit', fontSize: 12, cursor: 'pointer',
    }
    const linkStyle = { color: 'var(--dsw-alias-text-link, #3b82f6)', wordBreak: 'break-all', fontSize: 12 }

    function Card({ t }) {
      const [state, setState] = React.useState({ loading: true, error: '', data: null })
      const [ports, setPorts] = React.useState({ android: '', windows: '' })  // 实际存的是地址（端口或 IP:端口）
      const [toast, setToast] = React.useState('')
      const timer = React.useRef(null)

      const load = React.useCallback(async () => {
        try {
          const r = await fetch('/api/dshgo-vmbridge/status', { headers: { accept: 'application/json' } })
          if (!r.ok) throw new Error('HTTP ' + r.status)
          const data = await r.json()
          setState({ loading: false, error: '', data })
        } catch (e) {
          setState(prev => ({ ...prev, loading: false, error: String(e && e.message || e) }))
        }
      }, [])

      React.useEffect(() => {
        void load()
        timer.current = setInterval(() => { void load() }, 3000)
        return () => { if (timer.current) clearInterval(timer.current) }
      }, [load])

      React.useEffect(() => {
        const d = state.data
        if (!d) return
        setPorts(prev => ({
          android: prev.android === '' ? String(d.android && (d.android.addr || d.android.port) || '') : prev.android,
          windows: prev.windows === '' ? String(d.windows && (d.windows.addr || d.windows.port) || '') : prev.windows,
        }))
      }, [state.data])

      const save = async (which) => {
        const addr = String(which === 'android' ? ports.android : ports.windows).trim()
        const ok = /^\d{1,5}$/.test(addr) || /^[\w.\-]+:\d{1,5}$/.test(addr)
        if (!ok) { setToast(t('badAddr')); return }
        try {
          const r = await fetch('/api/dshgo-vmbridge/' + which + '/port?addr=' + encodeURIComponent(addr), { method: 'POST' })
          const body = await r.json().catch(() => ({}))
          if (!r.ok) throw new Error(body.error || ('HTTP ' + r.status))
          setToast(t('saved'))
          void load()
        } catch (e) {
          setToast(String(e && e.message || e))
        }
      }

      const copy = async (url) => {
        if (!url) return
        try {
          await navigator.clipboard.writeText(url)
          setToast(t('copied'))
        } catch {
          setToast(url)
        }
      }

      if (state.loading) return h('div', { style: { padding: 8, opacity: 0.7 } }, t('loading'))
      const d = state.data || {}
      const a = d.android || {}
      const w = d.windows || {}
      const al = a.lan || {}
      const wl = w.lan || {}

      const section = (key, title, body) => h('div', { key, style: box },
        h('div', { style: { fontWeight: 600, fontSize: 13, marginBottom: 10 } }, title),
        ...body)

      const portRow = (which, value) => h('div', { style: row },
        h('span', { style: label }, t('port')),
        h('input', {
          style: input, value, inputMode: 'text',
          onChange: e => setPorts(prev => ({ ...prev, [which]: e.target.value })),
        }),
        h('button', { type: 'button', style: btn, onClick: () => void save(which) }, t('save')),
      )

      const lanRow = (lan) => h('div', { style: { ...row, alignItems: 'flex-start' } },
        h('span', { style: label }, t('lan')),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', { style: { marginBottom: 4 } }, lan.running ? t('on') : t('off')),
          lan.running && lan.urls && lan.urls.length
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                ...lan.urls.map((u, i) => h('div', { key: i, style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
                  h('a', { href: u, target: '_blank', rel: 'noreferrer', style: linkStyle }, u),
                  h('button', { type: 'button', style: btn, onClick: () => void copy(u) }, t('copy')),
                )))
            : (lan.error ? h('div', { style: { fontSize: 12, opacity: 0.7 } }, String(lan.error)) : null),
        ))

      return h('div', { style: { maxWidth: 760, padding: '4px 4px 40px' } },
        h('h2', { style: { margin: '0 0 6px', fontSize: 20 } }, t('title')),
        h('p', { style: { margin: '0 0 12px', fontSize: 13, opacity: 0.75, lineHeight: 1.6 } }, t('intro')),
        state.error ? h('div', { style: { color: 'var(--dsw-alias-text-danger, #d64545)', fontSize: 12, marginBottom: 10 } }, t('failed', { error: state.error })) : null,
        toast ? h('div', { style: { fontSize: 12, opacity: 0.75, marginBottom: 8 } }, toast) : null,
        section('android', t('android'), [
          h('div', { key: 's', style: row },
            h('span', { style: label }, t('root')),
            h('span', {}, String(a.root || '—')),
            h('span', { style: { ...label, minWidth: 0, marginLeft: 12 } }, t('devices')),
            h('span', {}, String(a.devices || 0)),
          ),
          h(React.Fragment, { key: 'p' }, portRow('android', ports.android)),
          h(React.Fragment, { key: 'l' }, lanRow(al)),
        ]),
        section('windows', t('windows'), [
          h('div', { key: 's', style: row },
            h('span', { style: label }, t('status')),
            h('span', {}, w.ok ? t('online') : t('offline')),
            h('span', { style: { ...label, minWidth: 0, marginLeft: 12 } }, t('user')),
            h('span', {}, String(w.user || '—')),
          ),
          h(React.Fragment, { key: 'p' }, portRow('windows', ports.windows)),
          h(React.Fragment, { key: 'l' }, lanRow(wl)),
        ]),
        h('div', { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
          h('button', { type: 'button', style: btn, onClick: () => void load() }, t('refresh')),
          h('span', { style: { fontSize: 12, opacity: 0.6 } }, t('lanHint')),
        ),
      )
    }

    return {
      name: 'dshgo-vmbridge-client',
      inject: ['slots', 'locale'],
      apply(ctx) {
        try {
          ctx.effect(() => ctx.locale.register(ns, { zh, en }), 'dshgo-vmbridge: settings copy')
          const t = ctx.locale.bind(ns)
          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: 'vmbridge',
            order: 431,
            label: () => t('nav'),
            inject: () => ({ t }),
          }, Card))
        } catch (error) {
          console.error('[dshgo-vmbridge] settings page failed to register:', error)
        }
      },
    }
  },
})

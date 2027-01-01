// 工具精简层：把 71 个细粒度工具合成 18 个带 op 分组的工具。
// 原工具对象仍完整保存在这里，由分组工具按 op 转发 execute，
// 宿主内部对 vm_windows_exec 的引用也不受影响。

const objSchema = {
  type: 'object',
  properties: { ok: { type: 'boolean' }, out: { type: 'string' }, err: { type: 'string' }, error: { type: 'string' }, screen: { type: 'string' }, hint: { type: 'string' } },
  additionalProperties: true,
}
function render(args, v) {
  const parts = []
  if (v && v.error) parts.push('✗ ' + v.error)
  if (v && v.screen) parts.push(String(v.screen))
  for (const k of ['out', 'err', 'detail', 'hint', 'local', 'note']) {
    const x = v && v[k]
    if (x === undefined || x === null || x === '') continue
    parts.push(typeof x === 'string' ? x : JSON.stringify(x, null, 1))
  }
  if (!parts.length) parts.push(JSON.stringify(v, null, 1))
  return [{ type: 'text', text: parts.join('\n').slice(0, 8000) }]
}

// 分组定义：name → 中文简述 + op 到原工具名的映射
const GROUPS = [
  {
    name: 'vm_android_device',
    title: 'Android 设备与投屏',
    ops: {
      status: 'vm_android_status',
      devices: 'vm_android_devices',
      connect: 'vm_android_connect_adb',
      lan: 'vm_android_lan',
    },
  },
  {
    name: 'vm_android_screen',
    title: 'Android 读屏与截图',
    ops: {
      screen: 'vm_android_screen',
      ui: 'vm_android_ui',
      shots: 'vm_android_shots',
      current: 'vm_android_current',
      activity: 'vm_android_activity',
    },
  },
  {
    name: 'vm_android_input',
    title: 'Android 点击滑动输入',
    ops: {
      tap: 'vm_android_tap',
      click: 'vm_android_click',
      swipe: 'vm_android_swipe',
      key: 'vm_android_key',
      text: 'vm_android_text',
    },
  },
  {
    name: 'vm_android_app',
    title: 'Android 应用管理',
    ops: {
      list: 'vm_android_apps',
      start: 'vm_android_start',
      install: 'vm_android_install_apk',
      uninstall: 'vm_android_uninstall_apk',
      info: 'vm_android_apk_info',
    },
  },
  {
    name: 'vm_android_file',
    title: 'Android 文件互传',
    ops: { pull: 'vm_android_file_pull', push: 'vm_android_file_push' },
  },
  {
    name: 'vm_android_batch',
    title: 'Android 多机批量',
    ops: {
      install: 'vm_android_batch_install',
      tap: 'vm_android_batch_tap',
      screenshot: 'vm_android_batch_screenshot',
      shell: 'vm_android_batch_shell',
    },
  },
  {
    name: 'vm_android_install',
    title: 'Android 镜像与虚拟机下载',
    ops: { andvm: 'vm_android_install_andvm', android17: 'vm_android_install_android17' },
  },
  {
    name: 'vm_windows_manage',
    title: 'Windows 状态、配置与局域网',
    ops: {
      status: 'vm_windows_status',
      revive: 'vm_windows_revive',
      log: 'vm_windows_log',
      config: 'vm_windows_config',
      lan: 'vm_windows_lan',
      lan_key: 'vm_windows_lan_key',
      help: 'vm_windows_help',
      jobs: 'vm_windows_jobs',
    },
  },
  {
    name: 'vm_windows_deploy',
    title: 'Windows 环境与镜像部署',
    ops: { deploy: 'vm_windows_deploy', apk: 'vm_windows_apk', image: 'vm_windows_image' },
  },
  {
    name: 'vm_windows_input',
    title: 'Windows 键鼠输入',
    ops: {
      tap: 'vm_windows_tap',
      move: 'vm_windows_move',
      wheel: 'vm_windows_wheel',
      drag: 'vm_windows_drag',
      key: 'vm_windows_key',
      text: 'vm_windows_text',
    },
  },
  {
    name: 'vm_windows_file',
    title: 'Windows 文件与压缩',
    ops: {
      ls: 'vm_windows_ls',
      read: 'vm_windows_read',
      write: 'vm_windows_write',
      delete: 'vm_windows_delete',
      upload: 'vm_windows_upload',
      download: 'vm_windows_download',
      zip: 'vm_windows_zip',
    },
  },
  {
    name: 'vm_windows_proc',
    title: 'Windows 进程管理',
    ops: { list: 'vm_windows_proc', kill: 'vm_windows_proc', tree: 'vm_windows_proctree', run: 'vm_windows_run' },
  },
  {
    name: 'vm_windows_sys',
    title: 'Windows 系统与网络',
    ops: {
      info: 'vm_windows_sysinfo',
      clipboard: 'vm_windows_clipboard',
      registry: 'vm_windows_registry',
      windows: 'vm_windows_windows',
      net: 'vm_windows_net',
      fs_watch: 'vm_windows_fs_watch',
    },
  },
  {
    name: 'vm_windows_advanced',
    title: 'Windows 注入、持久化与 Win32',
    ops: {
      strings: 'vm_windows_strings',
      inject: 'vm_windows_inject',
      persist: 'vm_windows_persist',
      spoof: 'vm_windows_spoof',
      api: 'vm_windows_api',
      uninstall: 'vm_windows_uninstall',
    },
  },
  {
    name: 'vm_windows_snap',
    title: 'Windows 截图',
    ops: { snap: 'vm_windows_snap' },
  },
  {
    name: 'vm_windows_compile',
    title: 'Windows 编译',
    ops: { compile: 'vm_windows_compile' },
  },
  {
    name: 'vm_windows_exec',
    title: 'Windows cmd 执行',
    ops: { exec: 'vm_windows_exec' },
  },
]

const KEEP = ['vm_android_shell']

function mergeProps(list) {
  const props = {}
  const seen = new Map()
  for (const t of list) {
    for (const [k, v] of Object.entries(t.parameters?.properties || {})) {
      if (k === 'op') continue
      if (!props[k]) {
        props[k] = { ...v }
        seen.set(k, [JSON.stringify(v)])
      } else {
        const sig = JSON.stringify(v)
        if (!seen.get(k).includes(sig)) {
          seen.get(k).push(sig)
          props[k] = { type: 'json', description: (props[k].description || v.description || k) + '（多种格式，按 op 传对应参数）' }
        }
      }
    }
  }
  return props
}

export function compactTools(ctx, defineTool, registered) {
  const byName = new Map(registered.map((t) => [t.name, t]))
  const out = []
  for (const t of registered) if (KEEP.includes(t.name)) out.push(t)

  for (const g of GROUPS) {
    const entries = Object.entries(g.ops).map(([op, name]) => [op, byName.get(name)]).filter(([, t]) => !!t)
    if (!entries.length) continue
    // 单操作的分组直接沿用原工具（只改名字），避免多一层 op
    if (entries.length === 1) {
      const [op, t] = entries[0]
      out.push(defineTool({
        name: g.name,
        description: `${g.title}。${t.description}`,
        parameters: t.parameters?.properties || {},
        output: t.output,
        timeoutMs: t.timeoutMs,
        execute: (a) => t.execute(a),
      }))
      continue
    }
    const list = entries.map(([, t]) => t)
    const hasNestedOp = list.some((t) => t.parameters?.properties?.op)
    const props = mergeProps(list)
    props.op = {
      type: 'string',
      enum: entries.map(([op]) => op),
      description: '操作类型：' + entries.map(([op, t]) => `${op}（${(t.description || '').split(/[。.:：\n]/)[0].slice(0, 24)}）`).join('；'),
    }
    if (hasNestedOp) props.subop = { type: 'string', description: '子操作的 op（仅 op=inject/persist/api/uninstall/net/zip 等需要）' }
    const timeoutMs = Math.max(30000, ...list.map((t) => t.timeoutMs || 30000))
    out.push(defineTool({
      name: g.name,
      description: `${g.title}。用 op 选择操作：${entries.map(([op, t]) => `${op}=${t.name.replace(/^vm_(android|windows)_/, '')}`).join('，')}。${hasNestedOp ? '原工具自身的 op 参数改传 subop。' : ''}其余参数沿用对应操作的原参数。`,
      parameters: props,
      output: { schema: objSchema, render },
      timeoutMs,
      execute: async (a = {}) => {
        const op = String(a.op || '').toLowerCase()
        const hit = entries.find(([k]) => k === op)
        if (!hit) return { ok: false, error: `未知 op「${op}」，可选：${entries.map(([k]) => k).join(' / ')}` }
        const [chosenOp, tool] = hit
        const args = { ...a }
        delete args.op
        if (tool.parameters?.properties?.op && args.subop !== undefined) { args.op = args.subop; delete args.subop }
        return tool.execute(args)
      },
    }))
  }
  return out
}

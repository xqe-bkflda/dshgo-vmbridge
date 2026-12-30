// Android 与 Windows 两边共享同一份 .state.json，写操作必须读-合并-写，避免互相覆盖。
import fs from 'node:fs'
import path from 'node:path'

const DIR = process.env.VMBRIDGE_DIR || '/root/.dsh/dsh-go/plugins/dshgo-vmbridge'
const STATE = path.join(DIR, '.state.json')

export function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE, 'utf8')) }
  catch {
    for (const old of ['/root/.dsh/dsh-go/plugins/local-vmbridge/.state.json',
                       '/root/.dsh/dsh-go/plugins/dshgo-pntview/.state.json']) {
      try {
        const v = JSON.parse(fs.readFileSync(old, 'utf8'))
        if (v && (Array.isArray(v.devices) || v.serial || v.port)) {
          saveState(v)
          return v
        }
      } catch {}
    }
    return {}
  }
}

export function saveState(patch) {
  try {
    const cur = loadState()
    const next = { ...cur, ...patch }
    fs.writeFileSync(STATE, JSON.stringify(next, null, 2))
    return next
  } catch {}
}

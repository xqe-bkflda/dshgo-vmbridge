// 路径解析：插件装在哪都能跑（DSH Go 的 proot / 桌面 / DSH Web 本体）。
// 可用环境变量覆盖：VMBRIDGE_DIR、VMBRIDGE_PHONE_DIR、VMBRIDGE_DOWNLOAD_DIR、VMBRIDGE_IMAGE_DIR、VMBRIDGE_OUT_DIR。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const PLUGIN_DIR = process.env.VMBRIDGE_DIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const HAS_SDCARD = fs.existsSync('/sdcard')
export const PHONE_DIR = process.env.VMBRIDGE_PHONE_DIR || (HAS_SDCARD ? '/sdcard/PocketNT' : path.join(os.homedir(), '.dsh', 'vmbridge', 'pocketnt'))
export const DOWNLOAD_DIR = process.env.VMBRIDGE_DOWNLOAD_DIR || (HAS_SDCARD ? '/sdcard/Download/DSH-Go' : path.join(os.homedir(), '.dsh', 'vmbridge', 'downloads'))
export const IMAGE_DIR = process.env.VMBRIDGE_IMAGE_DIR || (HAS_SDCARD ? '/sdcard/Download/PocketNT' : path.join(os.homedir(), '.dsh', 'vmbridge', 'images'))
export const OUT_DIR = process.env.VMBRIDGE_OUT_DIR || (HAS_SDCARD ? '/sdcard/Download/DSH-Go' : path.join(os.tmpdir(), 'vmbridge'))
export const TMP_DIR = path.join(os.tmpdir(), 'vmbridge')

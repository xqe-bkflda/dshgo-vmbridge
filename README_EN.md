# dshgo-vmbridge · VM Bridge

![version](https://img.shields.io/badge/version-v2.0.8-blueviolet.svg)
![license](https://img.shields.io/badge/license-MIT-green.svg)
![dsh-go](https://img.shields.io/badge/dsh--go-plugin-teal.svg)

One plugin controls both **AndVM Android VMs** (via `adb`, `vm_android_*`) and **PocketNT Windows 11 on Arm** (via `pntview` HTTP, `vm_windows_*`), with a single unified panel and 57 tools.

> A local plugin for the [DSH Go](https://github.com/xqe-bkflda) phone app — not a Cordis bundle, not a desktop plugin.
> The phone has no root, so this uses **AndVM** to boot a Magisk-rooted Android 12. The plugin runs in DSH's proot Ubuntu and drives Android over `adb` and Windows over HTTP.

```
[AI model] → vm_android_* / vm_windows_* tools → [dshgo-vmbridge (proot Ubuntu)]
   ├─ adb (127.0.0.1:5037 fork-server) → 127.0.0.1:<port> → AndVM guest adbd
   └─ HTTP (X-Pnt-Key) → 127.0.0.1:8590 → pntview.exe (Windows 11 on Arm)
```

## Unified panel

**AndVM Android**
- `Root`: root / non-root / —
- `Port`: active adb port
- `adb port` input + **Save port** (1–65535, full-width digits and nested form values accepted, auto `adb connect`)
- **Refresh**: scan and register online adb ports

**PocketNT Windows**
- `Status`, `User / OS`, `Port`, `LAN`
- `pntview port` input + **Save port**
- **Copy LAN view link** + **Refresh**

> LAN links carry a random key regenerated at each plugin start. Android LAN viewing has been removed; only Windows provides a browser viewer.

## Requirements

1. **AndVM** ([andvm.cn/app](https://andvm.cn/app)): boot a VM, enable ADB in Settings → Debug, note `127.0.0.1:NNNNN` (changes on every restart).
2. **Magisk root** inside the VM: grant **Shell** in Magisk → Superuser. Root shell and Shot setup need it; `vm_android_shell` falls back to non-root if `su` fails.
3. **Shot.apk** (bundled): AndVM's image lacks the `gralloc mapper`, so `screencap` aborts. Shot uses `AccessibilityService.takeScreenshot()` instead. Run `vm_android_shot_setup()`.
4. **PocketNT Windows**: `pntview.exe` / `pntwatch.exe` under `D:\PocketNT`, default port 8590.

## Install

```bash
dsh plugin --profile web add dshgo-vmbridge
# or
curl -fsSL https://raw.githubusercontent.com/xqe-bkflda/dshgo-vmbridge/main/install.sh | sh
```

Then **Settings → Engine → Restart engine** in the app and open the **VM Bridge** panel.

## Quick start

```
vm_android_status()                  # check adb state first
# enter the AndVM debug port in the panel and tap Save port, or:
vm_android_connect_adb(scan=true)
vm_android_shot_setup()              # install Shot and self-test capture
vm_android_screen()                  # numbered element list
vm_android_tap(id=3)
vm_android_shell(sh="dumpsys battery | grep level")

vm_windows_status()                  # Windows side
vm_windows_snap()
```

## Tools (58)

- **Android (29)**: `vm_android_status`, `vm_android_devices`, `vm_android_connect_adb`, `vm_android_screen`, `vm_android_ui`, `vm_android_screenshot`, `vm_android_shots`, `vm_android_current`, `vm_android_activity`, `vm_android_tap`, `vm_android_click`, `vm_android_swipe`, `vm_android_key`, `vm_android_text`, `vm_android_apps`, `vm_android_start`, `vm_android_install_apk`, `vm_android_uninstall_apk`, `vm_android_apk_info`, `vm_android_shell`, `vm_android_file_push`, `vm_android_file_pull`, `vm_android_shot_setup`, `vm_android_batch_install`, `vm_android_batch_tap`, `vm_android_batch_screenshot`, `vm_android_batch_shell`, `vm_android_install_andvm`, `vm_android_install_android17`.
- **Windows (35)**: `vm_windows_status`, `vm_windows_revive`, `vm_windows_deploy`, `vm_windows_apk`, `vm_windows_image`, `vm_windows_help`, `vm_windows_jobs`, `vm_windows_snap`, `vm_windows_tap`, `vm_windows_move`, `vm_windows_wheel`, `vm_windows_drag`, `vm_windows_key`, `vm_windows_text`, `vm_windows_exec`, `vm_windows_upload`, `vm_windows_download`, `vm_windows_proc`, `vm_windows_run`, `vm_windows_compile`, `vm_windows_zip`, `vm_windows_ls`, `vm_windows_delete`, `vm_windows_read`, `vm_windows_write`, `vm_windows_config`, `vm_windows_lan`, `vm_windows_lan_key`, `vm_windows_log`.

Each single-VM tool accepts an optional `device` (name / port / serial). Omit it for a single VM, or to target the last-used VM when several are registered.

## LAN viewer (Windows)

- Listens on `0.0.0.0:8591` (auto-increments if busy), random key per start, never written to disk.
- Quality controls: **fps** (5–30), **quality** (30/50/70/90), **resolution** (640 / 960 / 1280 / native), applied live via `/config`.
- **Zoom** (`−` / `+` / Fit, double-click for 2×), with pointer coordinates inverse-scaled so clicks stay accurate.
- Full input: `⌨` toggle bottom bar, right-click, wheel, Enter/Esc/Bksp/Tab/Win.
- Whitelist only: `/`, `/stream`, `/snap.jpg`, `/input`, `/config`, `/status`. The local `pntview` key is never exposed.

## Android one-click downloads

`vm_android_install_andvm` (1–32 threads) and `vm_android_install_android17` (1–64 threads) resolve signed URLs and download in a background worker to `/sdcard/Download/DSH-Go` with `op=start|status|cancel`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Can't connect to `127.0.0.1:NNNNN` | AndVM restarted; enter the new port or tap Refresh |
| `unauthorized` | Accept USB debugging in the VM, check "Always allow" |
| `Root: non-root` | Magisk → Superuser → grant Shell |
| Screenshot fails | `vm_android_shot_setup(reinstall=true)` or enable Shot accessibility manually |
| Windows offline | `vm_windows_revive()`, or `vm_windows_deploy(target="pntview")` |
| Panel unchanged after update | Restart engine (running engine caches old modules) |

### Compiler deployment & persistent builds

`vm_windows_deploy target=<compiler>` installs 11 deduplicated ARM64 Windows official compiler toolchains, downloading and extracting them (7-Zip for zip):
`zig`, `go`, `rust`, `dotnet`, `java`, `node`, `python`, `bun`, `deno`, `llvm-mingw`, `msys2`.
`vm_windows_zip op=unzip` uses 7-Zip when available, otherwise falls back to `tar.exe` and warns that large archives may be incomplete.

`vm_windows_compile` runs a persistent background build: on `timeout` it returns the last 10 log lines, `continue=true, timeout=xxx` keeps waiting on the same process, and `continue=close` returns the full log and stops the compiler (in a new task, it stops the current build).

### System & process (new pntview endpoints)

`vm_windows_sysinfo` (env / disks / net / uptime), `vm_windows_registry` (read/write/delete, HKLM/HKCU/HKCR/HKU), `vm_windows_windows` (list/move/top/show/close/title), `vm_windows_net` (TCP/UDP connection tables + HTTP capture proxy), `vm_windows_proctree` (process tree), `vm_windows_strings` (string search in target process memory, ascii/u16), `vm_windows_clipboard` (read/write). Requires the new pntview.exe (306688 bytes, since 2026-12-31).

## License

MIT — see [LICENSE](LICENSE).

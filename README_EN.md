# dshgo-vmbridge · VM Bridge

![version](https://img.shields.io/badge/version-v2.7.0-blueviolet.svg)
![license](https://img.shields.io/badge/license-MIT-green.svg)
![dsh-go](https://img.shields.io/badge/dsh--go-plugin-teal.svg)

One plugin takes over both virtual machines on your phone: **AndVM Android** + **PocketNT Windows 11 on Arm**. 18 grouped AI tools, a unified native panel, key-protected LAN viewing, and cross-host control from a desktop DSH.

Not a Cordis bundle and not a desktop plugin. The phone itself has no root, so AndVM runs a rooted Android guest; the plugin runs inside DSH's proot Ubuntu, drives Android through adb, and drives PocketNT Windows through HTTP to `pntview.exe`.

```text
                 ┌──────────────────────────────────────┐
  Desktop DSH ──►│  dshgo-vmbridge (phone proot Ubuntu)  │
  LAN IP:port    │  Android: adb  │  Windows: HTTP      │
                 └───────┬────────────────┬─────────────┘
                         ▼                ▼
                  AndVM Android     PocketNT Windows 11
                  (Magisk root)     (pntview.exe)
```

## Highlights

- **Cross-host control**: both Android and Windows accept `IP:port`. Install the same plugin on a desktop DSH, point it at the phone's LAN addresses, and drive both VMs from the computer.
- **18 grouped tools**: the original 71 fine-grained tools are grouped by function, each selected with `op`, cutting model context overhead without losing any capability.
- **Dual panel**: DSH Go native panel + DSH Web settings section, bilingual, with live status, address saving and one-click LAN link copy.
- **Key-protected LAN viewing**: both Windows and Android streams can be forwarded to the LAN with a random key regenerated on each plugin start, never written to disk.

## Quick start

```bash
dsh plugin --profile web add dshgo-vmbridge
```

Then **Settings → Engine → Restart engine** and open the "VM Bridge" panel. Or use the one-line installer:

```bash
curl -fsSL https://raw.githubusercontent.com/xqe-bkflda/dshgo-vmbridge/main/install.sh | sh
```

Just tell the AI:

```text
Check Android status
Take a screenshot
Check Windows streaming
```

Tool call examples (18 grouped tools, `op` selects the operation):

```js
vm_android_device(op="status")
vm_android_device(op="connect", addr="192.168.1.36:38881", name="lan")
vm_android_screen(op="screen")
vm_android_input(op="tap", id=3)
vm_android_shell(sh="dumpsys battery | grep level")
vm_windows_manage(op="status")
vm_windows_file(op="read", path="D:\\PocketNT\\pntview.conf")
vm_windows_exec(cmd="ver")
```

## Cross-host control (desktop DSH → phone VMs)

Enable LAN access on the phone:

| Side | How | What to enter |
|---|---|---|
| AndVM Android | Settings → Debug → Enable ADB wireless debugging; debug page shows `IP:port` (changes on reboot) | `vm_android_device(op="connect", addr="192.168.1.36:38881")` or the Android address field in the panel |
| PocketNT Windows | `host=0.0.0.0` in `pntview.conf` (default in newer builds), port 8590 | `vm_windows_manage(op="config", host="0.0.0.0", remote_host="192.168.1.36")` or the Windows address field in the panel |

Install the same version of the plugin on the desktop DSH and enter those two addresses. Every `vm_*` tool accepts `device` (name, port or `IP:port`) to pick a target; use `vm_android_batch` for multi-VM operations.

`vm_windows_config` has two host settings:

- `host`: written to `D:\PocketNT\pntview.conf`, controls which interface `pntview.exe` binds (default `0.0.0.0`, or a specific local IP).
- `remote_host`: stored in plugin state, controls which address the plugin connects to (`127.0.0.1` on the same host; the phone's LAN IP from a desktop; overridable with `VMBRIDGE_WIN_HOST`).

## Tool list (18)

### Android (8)

| Tool | op | Purpose |
|---|---|---|
| `vm_android_shell` | — | Arbitrary sh command, defaults to `su root`, falls back to plain shell |
| `vm_android_device` | `status` `devices` `connect` `lan` | adb status, device registry, connect address, Android LAN viewer |
| `vm_android_screen` | `screen` `ui` `shots` `current` `activity` | Numbered element tree, raw nodes, burst shots, foreground app, top Activity |
| `vm_android_input` | `tap` `click` `swipe` `key` `text` | Tap by id/coordinates/text, straight and polyline swipe, system keys, typing |
| `vm_android_app` | `list` `start` `install` `uninstall` `info` | List apps, launch, install APK, uninstall, inspect version/path/size |
| `vm_android_file` | `pull` `push` | Transfer files between host and guest |
| `vm_android_batch` | `install` `tap` `screenshot` `shell` | Multi-VM batch install, tap, screenshot, shell |
| `vm_android_install` | `andvm` `android17` | Background multi-threaded download of AndVM APK and Android 17 image |

Screenshots use `adb -s <serial> exec-out screencap -p` and write the PNG binary straight back to the host, with no file on the guest. `scale` / `format` / `quality` transcode on the host with zero dependencies (`node:zlib`).

### Windows (10)

| Tool | op | Purpose |
|---|---|---|
| `vm_windows_exec` | — | Run cmd without a window |
| `vm_windows_snap` | — | Capture a JPEG frame with optional size/quality |
| `vm_windows_compile` | — | Persistent background compile (11 toolchains: zig/go/rust/dotnet/java/bun...) |
| `vm_windows_manage` | `status` `revive` `log` `config` `lan` `lan_key` `help` `jobs` | Stream status, watchdog, logs, config, LAN, background jobs |
| `vm_windows_deploy` | `deploy` `apk` `image` | Deploy pntview, download PocketNT APK and Windows 11 image |
| `vm_windows_input` | `tap` `move` `wheel` `drag` `key` `text` | Mouse click/move/wheel/drag, key chords, Unicode typing |
| `vm_windows_file` | `ls` `read` `write` `delete` `upload` `download` `zip` | Directory listing, text I/O, delete, host transfer, zip/unzip |
| `vm_windows_proc` | `list` `kill` `tree` `run` | Process list, kill, parent-child tree, launch program |
| `vm_windows_sys` | `info` `clipboard` `registry` `windows` `net` `fs_watch` | System info and disks, clipboard, registry, windows, connection table, dir watch |
| `vm_windows_advanced` | `strings` `inject` `persist` `spoof` `api` `uninstall` | Process memory and injection, persistence, environment spoof, Win32 API, uninstaller |

Nested-`op` tools (such as `vm_windows_config`, `vm_windows_registry`, `vm_windows_api`, `vm_windows_inject`) take their original `op` in `subop`:

```js
vm_windows_sys(op="info", subop="disks")
vm_windows_sys(op="registry", subop="read", path="HKCU\\Environment")
vm_windows_advanced(op="api", subop="probe", dll="user32.dll", func="MessageBoxW")
```

### Capability details

- **Injection and memory** (`vm_windows_advanced(op="inject")`): module/thread enumeration, memory read/write, CE-style value scanning, pointer chains, shellcode and DLL injection, hookinfo, timehook.
- **Persistence and watching** (`op="persist"`, `vm_windows_sys(op="fs_watch")`): Run keys, IFEO Debugger, AppInit_DLLs, proxy DLL template, `ReadDirectoryChangesW`.
- **Hide the phone environment** (`op="spoof"`): rewrites 19 registry values to Dell OptiPlex 7090 with a random DESKTOP-D + 4-digit name; `D:\PocketNT\.spoo` is the switch, re-applied on every pntview.exe start, backed up to `.spoo.bak`.
- **Win32 API / uninstaller** (`op="api"` / `op="uninstall"`): probe / list / call DLL exports; Geek-style uninstaller with leftover scan, deletion and quiet uninstall.

## Prerequisites

### AndVM Android

Install AndVM (`com.lerist.andvm`) and boot into the system. Settings → Debug → Enable ADB. Enter the `127.0.0.1:NNNNN` (or `IP:NNNNN` for wireless debugging) address from the debug page in the panel; it changes on every reboot. The plugin only drives the VM; ask the AI to call `vm_android_install(op="andvm")` to download it.

### Magisk root

`vm_android_shell` defaults to `su -c`. In Magisk → Superuser, grant Shell. Falls back to a plain shell when `su` is unavailable.

### PocketNT Windows

Install PocketNT's Windows 11 on Arm environment. On boot, `pntview.exe` starts with `pntwatch.exe`, default port 8590, config at `D:\PocketNT\pntview.conf` (including `host=0.0.0.0`). If it hangs, call `vm_windows_manage(op="revive")`, or redeploy with `vm_windows_deploy(op="deploy", target="pntview")`.

Newer `pntview.exe` (380928 bytes) adds `host=` and `PNTVIEW_HOST` for LAN binding.

## LAN viewing

Click "Copy LAN viewing link" in the panel and open the keyed URL in a browser on the same LAN. Windows listens on `0.0.0.0:8591` (auto-increments if occupied), Android on `0.0.0.0:8592`; keys are random per plugin start and never written to disk.

The viewer supports fps 5–30, quality 30/50/70/90, resolution 640 / 960 / 1280 / native, zoom with coordinate remapping, full mouse and keyboard, and a collapsible bottom bar. Only whitelisted paths are exposed; pntview's local key is never leaked.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Cannot connect to `127.0.0.1:NNNNN` | AndVM changed its port after reboot. Enter the new port in the panel or let the AI scan |
| `unauthorized` | Tap "Allow USB debugging" on the VM screen and check "Always allow" |
| `offline` | Toggle Enable ADB off and on in AndVM |
| root: no | Magisk → Superuser → grant Shell |
| Screenshot fails | Verify adb is online and `screencap -p` produces a PNG |
| Windows offline | `vm_windows_manage(op="revive")`; wait for `pntwatch.exe` to restart it |
| Code changes not applied | Settings → Engine → Restart engine (running engine caches old modules) |

## Source layout

| Path | Role |
|---|---|
| `lib/index.js` | Panel assembly, Web routes, LAN proxy startup |
| `lib/compact.js` | 71 → 18 tool grouping layer |
| `lib/android.js` | Android tools and adb fork-server chain |
| `lib/android_install.js` / `android_worker.mjs` | AndVM and Android 17 chunked downloader |
| `lib/android_panel.js` / `android_lan.js` | Android panel and LAN viewer |
| `lib/windows.js` / `compile.js` / `lan.js` | Windows tools, persistent build, stream proxy |
| `lib/img.js` | Host-side PNG decode / downscale / PNG & JPEG encode |
| `lib/paths.js` / `state.js` | Path resolution and shared state migration |
| `test/` | `node --test` unit tests |
| `assets/` | `pntview.exe`, `pntwatch.exe`, 7-Zip ARM64 |

## License

MIT

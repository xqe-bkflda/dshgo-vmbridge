# dshgo-vmbridge · VM Bridge

![version](https://img.shields.io/badge/version-v2.8.2-blueviolet.svg)
![license](https://img.shields.io/badge/license-MIT-green.svg)
![dsh-go](https://img.shields.io/badge/dsh--go-plugin-teal.svg)

**A DSH Go plugin on your phone that lets the AI drive the two virtual machines on that same phone.**

- **AndVM Android** (with Magisk root) — read the screen, tap, type, install apps, run root commands, take screenshots
- **PocketNT Windows 11 on Arm** — watch the stream, mouse and keyboard, cmd, files, compiling, processes and memory

The main scenario is **DSH on the phone controlling the VMs on the phone** — zero setup, works right after install. A desktop DSH can also take over the phone's VMs over the LAN (see "Cross-host control").

Not a Cordis bundle and not a desktop plugin. The phone itself has no root, so AndVM runs a rooted Android guest; the plugin runs inside DSH's proot Ubuntu, drives Android through adb, and drives PocketNT Windows through HTTP to `pntview.exe`.

```text
        ┌───────────────────────────────────────────────┐
        │            Phone (Android)                    │
        │  ┌─────────────────────────────────────────┐  │
        │  │  DSH Go → proot Ubuntu → dshgo-vmbridge │  │
        │  │        │ adb              │ HTTP         │  │
        │  │        ▼                  ▼              │  │
        │  │  AndVM Android     PocketNT Windows 11  │  │
        │  └─────────────────────────────────────────┘  │
        └───────────────────────────────────────────────┘
                  ▲ Optional: desktop DSH joins over LAN
```

## Up and running

1. Install the plugin and restart the engine:

```bash
dsh plugin --profile web add dshgo-vmbridge
```

Then **Settings → Engine → Restart engine** and open the "VM Bridge" panel. Or use the one-line installer:

```bash
curl -fsSL https://raw.githubusercontent.com/xqe-bkflda/dshgo-vmbridge/main/install.sh | sh
```

2. Tell the AI one sentence:

```text
Set up AndVM and PocketNT for me
```

The AI calls `vm_android_install` to download the AndVM APK and Android 17 image, and `vm_windows_deploy` to download the PocketNT APK and Windows 11 image — multi-threaded in the background, non-blocking, polled with `subop="status"`, and it tells you where each file lands. Once installed, just say "enable ADB and connect" or "deploy pntview".

3. After that, just talk to the AI — no commands to memorize:

```text
Check Android status
Take a screenshot
Open Settings in Android and read the battery level
Check Windows streaming
Run ver in Windows
```

## Tools (18 groups, pick an operation with op)

The original 71 fine-grained tools are grouped by function into 18, each selected with `op` — much smaller model context, none of the capability lost.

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

```js
vm_android_device(op="status")
vm_android_screen(op="screen")          // numbered element tree
vm_android_input(op="tap", id=3)        // tap element 3
vm_android_input(op="text", text="hello")
vm_android_shell(sh="dumpsys battery | grep level")
```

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

```js
vm_windows_manage(op="status")
vm_windows_snap()
vm_windows_input(op="tap", x=100, y=100)
vm_windows_exec(cmd="ver")
vm_windows_file(op="read", path="D:\\PocketNT\\pntview.conf")
```

Nested-`op` tools (such as `vm_windows_config`, `vm_windows_registry`, `vm_windows_api`, `vm_windows_inject`) take their original `op` in `subop`:

```js
vm_windows_sys(op="info", subop="disks")
vm_windows_sys(op="registry", subop="read", path="HKCU\\Environment")
vm_windows_advanced(op="api", subop="probe", dll="user32.dll", func="MessageBoxW")
```

### Windows capability details

- **Injection and memory** (`op="inject"`): module/thread enumeration, memory read/write, CE-style value scanning, pointer chains, shellcode and DLL injection, hookinfo, timehook.
- **Persistence and watching** (`op="persist"`, `op="fs_watch"`): Run keys, IFEO Debugger, AppInit_DLLs, proxy DLL template, `ReadDirectoryChangesW`.
- **Hide the phone environment** (`op="spoof"`): rewrites 19 registry values to Dell OptiPlex 7090 with a random DESKTOP-D + 4-digit name; `D:\PocketNT\.spoo` is the switch, re-applied on every pntview.exe start, backed up to `.spoo.bak`.
- **Win32 API / uninstaller** (`op="api"` / `op="uninstall"`): probe / list / call DLL exports; Geek-style uninstaller with leftover scan, deletion and quiet uninstall.

## Panel

The "VM Bridge" panel has an AndVM Android section and a PocketNT Windows section, bilingual, showing live connection status, permissions, addresses and LAN state, with address inputs, save, refresh and copy-LAN-link.

- DSH Go native panel (`dshGo`)
- DSH Web settings section (`settings.section`, `lib/client.js`)

LAN links carry a random key generated on each plugin start, never written to disk.

## Cross-host control (optional: desktop DSH → phone VMs)

Not needed by default. Use it when a desktop DSH should take over the VMs on the phone:

| Side | Enable on the phone | Enter on the desktop |
|---|---|---|
| AndVM Android | Settings → Debug → Enable ADB wireless debugging; debug page shows `IP:port` (changes on reboot) | `vm_android_device(op="connect", addr="192.168.1.36:38881")` or the Android address field in the panel |
| PocketNT Windows | `host=0.0.0.0` in `pntview.conf` (default in newer builds), port 8590 | `vm_windows_manage(op="config", host="0.0.0.0", remote_host="192.168.1.36")` or the Windows address field in the panel |

Install the same version of the plugin on the desktop DSH and enter those two addresses. Every `vm_*` tool accepts `device` (name, port or `IP:port`) to pick a target; use `vm_android_batch` for multi-VM operations.

`vm_windows_config` has two host settings:

- `host`: written to `D:\PocketNT\pntview.conf`, controls which interface `pntview.exe` binds (default `0.0.0.0`, or a specific local IP).
- `remote_host`: stored in plugin state, controls which address the plugin connects to (`127.0.0.1` on the same host; the phone's LAN IP from a desktop; overridable with `VMBRIDGE_WIN_HOST`).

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
| Download stuck / want progress | Ask the AI "where is the AndVM download at" / "is the PocketNT image done"; it polls with `subop="status"` |
| Cancel a download | Ask the AI "cancel the AndVM download" / "cancel the Windows image download"; it uses `subop="cancel"` and cleans partial chunks |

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

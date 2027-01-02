# dshgo-vmbridge · VM Bridge

![version](https://img.shields.io/badge/version-v2.8.3-blueviolet.svg)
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

The original 71 fine-grained tools are grouped by function into 18, each selected with `op` — much smaller model context, none of the capability lost. Every tool, `op` and common parameter is listed below.

> Tools whose originals had a nested `op` (`vm_windows_config`, `vm_windows_registry`, `vm_windows_api`, `vm_windows_inject`, `vm_windows_persist`, `vm_windows_uninstall`, `vm_windows_zip`, `vm_windows_sysinfo`, `vm_windows_net`, `vm_windows_windows`, `vm_windows_fs_watch`, `vm_windows_clipboard`, `vm_android_install_andvm`, `vm_android_install_android17`, `vm_windows_apk`, `vm_windows_image`) pass that original `op` in `subop`.

### Android (8)

#### `vm_android_shell`
Run any sh command inside the VM (defaults to `su root`) — install software, change settings, inspect files. Params: `sh`, `su` (default true), `timeout` (default 60 s), `device` (name / serial / port; omit for the last used device).

#### `vm_android_device` — adb status, registry, connect, LAN viewer

| `op` | Purpose | Main params |
|---|---|---|
| `status` | adb state: current port, device/offline/unauthorized, guest version, su root available. Call before other `vm_*` tools | `device` |
| `devices` | List registered adb endpoints with online state and default device. Check before batch operations | — |
| `connect` | Register and connect an adb address. Give `name` to remember it and use `device=name` later. Address comes from AndVM → Debug → local address `127.0.0.1:NNNNN` (changes on reboot); omit address to auto-scan | `addr` or `host`+`port`, `name`, `scan` |
| `lan` | Forward the Android VM screen/input to the LAN (0.0.0.0, default 8592) with a random key | `action`=`on`/`off`/`status`, `port` |

#### `vm_android_screen` — screen reading and screenshots

| `op` | Purpose | Main params |
|---|---|---|
| `screen` | Numbered element list of the current screen; `[number]` is valid for this screen only and goes straight into `vm_android_input(op="tap", id=N)`. Primary observation tool | `device` |
| `ui` | Same as above but returns the raw node array for structured use | `limit`, `device` |
| `shots` | Burst screenshots to inspect animations/loading, saved to a host directory | `count`, `interval`, `dir`, `device` |
| `current` | Current foreground app / Activity | `device` |
| `activity` | Top of the Activity stack (TopResumedActivity) | `device` |

Screenshots use `adb -s <serial> exec-out screencap -p` and write the PNG binary straight back to the host (default `/sdcard/Download/DSH-Go/vm-shot-<device>.png`). `vm_android_screenshot`, `vm_android_shots` and `vm_android_batch_screenshot` all accept `scale` (0–1), `format` (png/jpeg) and `quality` (1–100, default 80), which transcode on the host only when set (`lib/img.js`, zero dependencies).

#### `vm_android_input` — tap, swipe, key, type

| `op` | Purpose | Main params |
|---|---|---|
| `tap` | Tap by `id` (from `screen`) or `x`/`y` coordinates; returns the new screen | `id` or `x`,`y`, `device` |
| `click` | Tap the center of the element containing `text` | `text`, `exact`, `device` |
| `swipe` | Straight swipe via `x1/y1/x2/y2`, polyline via `points` (JSON array string); returns the new screen | `x1`,`y1`,`x2`,`y2`, `ms`, `points`, `device` |
| `key` | System key: `back` / `home` / `recents` / `notifications` / `enter` / `power` / `volume_up` / `volume_down`, or a keyevent number | `key`, `device` |
| `text` | Type into the focused input (`input text`); `submit=true` presses Enter | `text`, `submit`, `device` |

#### `vm_android_app` — app management

| `op` | Purpose | Main params |
|---|---|---|
| `list` | List installed apps, optionally filtered by `filter` | `filter`, `device` |
| `start` | Launch an app (package, optional `activity`) | `pkg`, `activity`, `device` |
| `install` | Install a local APK: `adb push` → `pm install -r -g -d` → diff package sets to find the name | `local`, `grant`, `launch`, `device` |
| `uninstall` | Uninstall an app; system apps fall back to `pm uninstall --user 0` | `pkg`, `keep_data`, `device` |
| `info` | Inspect an installed app's path, size, version and install time | `pkg`, `device` |

#### `vm_android_file` — file transfer

| `op` | Purpose | Main params |
|---|---|---|
| `pull` | Pull a file from the VM to the host (default `/sdcard/Download/DSH-Go/`) | `remote`, `local`, `device` |
| `push` | Push a host file into the VM | `local`, `remote`, `device` |

#### `vm_android_batch` — multi-VM batch

| `op` | Purpose | Main params |
|---|---|---|
| `install` | Install the same local APK on many VMs concurrently, per-device summary | `local`, `devices`, `grant`, `launch` |
| `tap` | Tap the same button on many VMs by `x`/`y` or `text` (found on each device) | `x`,`y` or `text`, `exact`, `devices` |
| `screenshot` | Screenshot each VM to a unique host file (serial-distinguished) | `dir`, `devices` |
| `shell` | Run the same shell command on many VMs, per-device summary | `sh`, `su`, `timeout`, `devices` |

Omit `devices` for all registered devices.

#### `vm_android_install` — VM and image downloads

| `op` | `subop` | Purpose | Main params |
|---|---|---|---|
| `andvm` | `start` / `status` / `cancel` | Background multi-threaded download of the AndVM APK (resolves latest via andvm.cn/app, up to 32 threads) | `threads`, `destDir`, `id` |
| `android17` | `start` / `status` / `cancel` | Background multi-threaded download of the Android 17 image (AndVM-Lite-Android17-arm64, up to 64 threads) | `threads`, `destDir`, `id` |

Non-blocking; `cancel` removes incomplete chunks.

### Windows (10)

#### `vm_windows_exec`
Run one cmd command in PocketNT Windows without a window (`cmd.exe /c`). Params: `cmd`, `timeout` (default 30 s), `cwd`.

#### `vm_windows_snap`
Capture one JPEG frame, saved to `/tmp/pntview/snap-YYYYMMDD-HHMMSS.jpg` by default. Params: `save`, `maxwidth` (0 = native), `quality` (1–95); temporary size changes apply live.

#### `vm_windows_compile`
Compile source into an exe with persistent background builds. Language inferred or set via `language`: `c`/`cpp`/`zig` (Zig), `go`, `rs` (Rust), `java` (Javac), `cs` (C#), `js`/`ts` (Bun), `m` (ObjC), `f90` (LLVM-MinGW). Params: `src`, `out`, `args`, `timeout` (default 120, max 600), `echo`, `continue` (`true` keep waiting / `close` return full log and stop). On timeout returns the last 10 log lines; missing toolchains are reported with the `vm_windows_deploy` target to install.

#### `vm_windows_manage` — status, config, LAN

| `op` | Purpose | Main params |
|---|---|---|
| `status` | pntview listening state, screen/output resolution, frame number, port, user, OS, admin, config path | — |
| `revive` | Check liveness; if hung (port unresponsive and `pntview.conf.hb` stale), kill and restart `pntview.exe` | — |
| `log` | Tail `D:\PocketNT\pntview.log` (`/sdcard/PocketNT/pntview.log`) | `lines` |
| `config` | View/modify port, key, fps, quality, maxwidth, host, remote_host; fps/quality/maxwidth apply live, port/key require restart | `port`, `key`, `fps`, `quality`, `maxwidth`, `host`, `remote_host`, `regenerate_key` |
| `lan` | Forward PocketNT streaming to the LAN (0.0.0.0), returns keyed URL | `action`=`on`/`off`/`status`, `port` |
| `lan_key` | Read current LAN key and address without regenerating | — |
| `help` | PocketNT setup guide: what to download and how to let the AI install software | — |
| `jobs` | Background job progress: percent, speed, stage, errors | `id` |

#### `vm_windows_deploy` — deployment and downloads

| `op` | `subop` | Purpose | Main params |
|---|---|---|---|
| `deploy` | — | Deploy to PocketNT (background, non-blocking). `target`: `pntview` copies `pntview.exe`+`pntwatch.exe` to `phone/PocketNT/`; `7zip` silently installs 7-Zip ARM64; 11 compilers `zig` / `go` / `rust` / `dotnet` / `java` / `node` / `python` / `bun` / `deno` / `llvm-mingw` / `msys2`; `browser` (PaleMoon), `vlc`; `status` shows job progress | `target` |
| `apk` | `start` / `status` / `cancel` | Download only the PocketNT APK (latest version via GitHub mirror) | `threads`, `id` |
| `image` | `start` / `status` / `cancel` | Download only the simplified-Chinese Windows 11 image (default 32 threads) | `threads`, `id` |

#### `vm_windows_input` — mouse and keyboard

| `op` | Purpose | Main params |
|---|---|---|
| `tap` | Click on the PocketNT screen (x/y in Windows coordinates, origin 0,0); supports left/right/middle, double-click, hold, modifier keys | `x`,`y`, `mouseButton`, `clickCount`, `holdMs`, `modifiers`, `btn` |
| `move` | Move pointer to x/y | `x`,`y` |
| `wheel` | Scroll at x/y; `d` positive up / negative down (120 per notch), `h` horizontal | `x`,`y`, `d`, `h` |
| `drag` | Drag from `(fromX,fromY)` to `(toX,toY)` | `fromX`,`fromY`,`toX`,`toY`, `durationMs` (300), `mouseButton` |
| `key` | Press a key or chord (`Enter`/`Esc`/`Tab`/`Backspace`/`Delete`/`Space`/arrows/F1-F12/letters/digits/ctrl/shift/alt/win) or numeric VK; `direction`=`down`/`up` sends press or release only | `key`, `vk`, `modifiers`, `direction`, `down` |
| `text` | Type Unicode text into the focused window (newlines become Enter) | `text` |

#### `vm_windows_file` — files and archives

| `op` | `subop` | Purpose | Main params |
|---|---|---|---|
| `ls` | — | List a Windows directory (`C:\Users\user`, `D:\`, ...) | `path` |
| `read` | — | Read a text file (up to 256 KB, `offset`/`len` paging) | `path`, `offset`, `len` |
| `write` | — | Write a text file (overwrite) | `path`, `content` |
| `delete` | — | Delete a file or empty directory under `D:\` or `C:\` | `path` |
| `upload` | — | Import a phone file to a Windows path (e.g. `C:\Users\user\Desktop\a.txt`) | `local`, `remote` |
| `download` | — | Export a Windows file to the phone (default `/tmp/pntview/` same basename) | `remote`, `local` |
| `zip` | `zip` / `unzip` / `list` | Archive, extract or list zip contents. Uses `7z.exe` when 7-Zip is installed, otherwise Windows `tar.exe` | `src`, `dest`, `format` |

#### `vm_windows_proc` — processes

| `op` | `subop` | Purpose | Main params |
|---|---|---|---|
| `list` | — | List processes (PID, memory, start time), optional `filter` | `filter` |
| `kill` | — | Kill by `pid` or `name` (all same-name processes) | `pid`, `name` |
| `tree` | — | Parent-child process tree `{pid,ppid,name,depth,children}`, optional `root` subtree | `root` |
| `run` | — | Launch a program or file via ShellExecute, returns without waiting | `path`, `args`, `cwd`, `wait`, `timeout` |

#### `vm_windows_sys` — system, registry, windows, networking

| `op` | `subop` | Purpose | Main params |
|---|---|---|---|
| `info` | `env` / `disks` / `net` / `uptime` | All environment variables / drive letters with total & free GB / hostname & IPv4 IPv6 / uptime | — |
| `clipboard` | `get` / `set` | Read or write the Windows clipboard (UTF-16 text) | `text` |
| `registry` | `read` / `write` / `enum` / `delete` | HKLM/HKCU/HKCR/HKU values, types `sz`/`expand_sz`/`dword`/`qword`/`binary`; omit `name` to enumerate all values | `path`, `name`, `value`, `type` |
| `windows` | `list` / `move` / `top` / `show` / `close` / `title` / `msg` / `msglist` | Enumerate top-level windows (hwnd/pid/visible/title/class/rect), move, topmost, show/hide/min/max/restore, WM_CLOSE, rename, forge window messages | `hwnd`, `pid`, `x`,`y`,`w`,`h`, `on`, `mode`, `text`, `msg`, `wp`, `lp`, `post` |
| `net` | `tcp` / `udp` / `capture` | TCP/UDP extended connection tables with pid/process name; `capture` is an HTTP proxy (`start=1&port=8899`, `op2=fetch` reads a 500-entry ring, `start=0` stops; HTTPS only logs CONNECT/SNI) | `port`, `start`, `op2` |
| `fs_watch` | `start` / `fetch` / `stop` | `ReadDirectoryChangesW` directory watcher (1000-event ring) | `dir`, `filter`, `subtree`, `op2`, `clear` |

#### `vm_windows_advanced` — memory, injection, persistence, Win32

| `op` | `subop` | Purpose | Main params |
|---|---|---|---|
| `strings` | — | Search process memory for ASCII or UTF-16LE literals, up to 200 hit addresses; `pid` defaults to pntview | `pattern`, `pid`, `enc`, `base` |
| `inject` | `modules` / `threads` / `read` / `write` / `alive` / `scan` / `pointerderef` / `dllinject` / `hookinfo` / `timehook` / `status` / `free` | Process memory and injection toolkit: default injects shellcode via `VirtualAllocEx` + `WriteProcessMemory` + `QueueUserAPC`; `scan` takes `mode=first\|filter\|reset`, `type=int8\|int16\|int32\|int64\|float\|double`, `cond=eq\|ne\|lt\|gt\|le\|ge`; `timehook` takes `addr=gtickfrozen&value=N` or `addr=0x...&data=<hex>` | `pid` (required), `tid`, `addr`, `size`, `data`, `shellcode`, `off`, `dll`, `mode`, `type`, `cond`, `value`, `base` |
| `persist` | `runlist` / `run` / `run-clear` / `ifeo` / `ifeo-clear` / `appinit` / `appinit-clear` / `hijack` | Autorun primitives: enumerate/write Run keys, IFEO Debugger, AppInit_DLLs; `hijack` returns a proxy DLL template | `name`, `cmd`, `hive`, `exe`, `debugger`, `dll`, `target` |
| `spoof` | `apply` / `off` / `restore` / `status` | Hide the phone environment: 19 registry values become Dell OptiPlex 7090 with a random DESKTOP-D + 4-digit name; `apply` creates `D:\PocketNT\.spoo` and backs up originals to `.spoo.bak`, re-applied on every pntview.exe start | `op` |
| `api` | `probe` / `list` / `call` | Call Win32 DLL exports inside pntview: `probe` resolves an address safely, `list` enumerates exports (`prefix` filter, max 300), `call` invokes with up to 8 typed `int`/`long`/`hex`/`str`/`buf`/`bool` args returning 64-bit `ret`. No SEH: bad pointers crash pntview (watchdog restarts) | `dll`, `func`, `args`, `prefix` |
| `uninstall` | `list` / `scan` / `delete` / `uninstall` | Geek/RID-style uninstaller: list installed programs, scan leftovers, delete a leftover, quiet uninstall (`QuietUninstallString` > `UninstallString + /S` > `msiexec /x /qn`, irreversible — confirm with the user) | `id`, `target` |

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

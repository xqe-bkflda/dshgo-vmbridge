# dshgo-vmbridge · VM Bridge

![version](https://img.shields.io/badge/version-v2.6.0-blueviolet.svg)
![license](https://img.shields.io/badge/license-MIT-green.svg)
![dsh-go](https://img.shields.io/badge/dsh--go-plugin-teal.svg)

One plugin controls both the AndVM Android virtual machine and the PocketNT Windows 11 virtual machine on your phone. 71 AI tools plus a unified panel: 29 for Android, 42 for Windows.

This is a local phone-side plugin for DSH Go, not a Cordis bundle and not a desktop plugin. The phone itself has no root, so AndVM runs a rooted Android guest; the plugin runs inside DSH's proot Ubuntu, drives Android through adb, and drives PocketNT Windows through HTTP to pntview.exe.

## What we can do

### Android virtual machine (AndVM)

| Capability | Details |
|---|---|
| Connection self-healing | Check adb status and online devices, scan and register ports automatically. AndVM changes its port on every reboot; save the port in the panel or let the AI scan once |
| Screen reading | Numbered element tree, raw node array, screenshot to file, burst shots to inspect animations, current foreground app and top Activity |
| Interaction | Tap by element id or text, coordinate tap, straight and polyline swipe, system keys and keyevent, type into the focused input |
| App management | List installed apps, launch, install, uninstall, inspect path, size, version and install time |
| Root shell | Run any sh command inside the guest, defaulting to su root and falling back to plain shell when su fails |
| Files | Push and pull files between the host and the guest |
| Multi-device batch | Install the same APK, take screenshots, run the same shell command, or tap the same button on many VMs at once |
| Screenshot | Pulls PNG over adb via `exec-out screencap -p` (binary, no guest file), supports downscale / JPEG; validates that output is PNG and reports the adb error if the image's screencap fails |
| One-click downloads | Background multi-threaded download of the AndVM APK and the Android 17 system image, with progress query and cancel |

### Windows virtual machine (PocketNT Windows 11 on Arm)

| Capability | Details |
|---|---|
| Status and self-healing | Check streaming status, resolution, frame number, port, user, system and admin flag; restart a hung pntview or redeploy pntview.exe |
| Screen and input | Capture a JPEG frame, click and double-click, move pointer, wheel, drag, keys and chords, Unicode character-by-character typing |
| Command execution | Run cmd without a window, launch a program or file with optional exit-code wait |
| Processes | List processes, kill by name, process tree with parent-child relations and root filtering |
| Files | List directories, read and write text, delete, import/export between Windows and the phone, zip and unzip (uses 7z.exe when 7-Zip is installed) |
| Compilers and builds | One-click deploy of 11 official ARM64 Windows toolchains: zig, go, rust, dotnet, java, node, python, bun, deno, llvm-mingw, msys2; persistent background compile with tail logs, continue waiting or close |
| System info | Enumerate all environment variables, disk size and free space, hostname and all IPv4/IPv6 addresses, uptime |
| Registry | Enumerate, read, write and delete values under HKLM, HKCU, HKCR and HKU, supporting sz, expand_sz, dword, qword and binary |
| Window management | Enumerate top-level windows (handle, pid, visibility, class, title, rect), move, set or clear topmost, hide/minimize/maximize/restore, WM_CLOSE, rename title |
| Networking | Extended TCP/UDP connection tables with pid and process name, HTTP capture proxy (plain HTTP logs method and URL and forwards; HTTPS logs CONNECT/SNI) |
| Memory and clipboard | Search literal ASCII or UTF-16LE strings in a target process's memory and return hit addresses; read and write the Windows clipboard |
| Display config and LAN viewing | Change port, key, fps, quality and max screenshot width, generate a random key; forward the stream to the LAN with a one-time access key |
| Process injection and memory | Enumerate target modules and threads, read/write memory, CE-style value scanning, pointer chains, shellcode and DLL injection, hookinfo function-head dump, timehook to freeze time or patch any address |
| Persistence and file watching | Enumerate and write Run keys, IFEO Debugger, AppInit_DLLs, proxy DLL template; ReadDirectoryChangesW directory watching |
| Hide the phone environment | One-click spoof of 19 registry values to Dell OptiPlex 7090 plus a random DESKTOP-D + 4-digit computer name; D:\PocketNT\.spoo marker is the switch, re-applied on every pntview.exe start, backed up to .spoo.bak with one-click restore |
| Win32 API and uninstall | probe / list / call direct Win32 DLL exports; Geek-style uninstaller with program list, leftover scan, deletion and quiet uninstall |

### Unified panel

The VM Bridge panel has an AndVM Android section and a PocketNT Windows section, bilingual, showing live connection status, permissions, ports and LAN state.

The Android section shows root permission and current adb address, with an address input (port or IP:port), save/connect and scan refresh.

The Windows section shows pntview status, user and system, address and LAN state, with an address input (port or IP:port), save address, copy LAN viewing link and refresh.

LAN links carry a random key generated on each plugin start and never written to disk. Android LAN viewing was removed; only Windows provides a web viewer.

## Path

AI calls vm_android_* or vm_windows_* tools into dshgo-vmbridge running in proot Ubuntu.

Android branch: adb fork-server (127.0.0.1:5037) to 127.0.0.1:port or IP:port (AndVM wireless debugging) to the AndVM guest adbd.

Windows branch: HTTP with X-Pnt-Key to 127.0.0.1:8590 or IP:8590 (cross-host) to pntview.exe on Windows.

## Quick start

1. Ask the AI for Android status: vm_android_status
2. Enter the port shown on the AndVM debug page in the panel and click save port, or ask the AI to scan: vm_android_connect_adb(scan=true)
3. Screenshot: vm_android_screenshot (adb screencap)
4. Read and interact: vm_android_screen, vm_android_tap(id=3), vm_android_shell(sh="dumpsys battery | grep level")
5. Windows side: vm_windows_status, vm_windows_snap

## Prerequisites

### AndVM Android

Install AndVM (com.lerist.andvm) and boot into the system. In the guest go to Settings → Debug → Enable ADB. The local address 127.0.0.1:NNNNN on the debug page is the port, and it changes on every reboot. The plugin only drives the VM; it does not provide one. Ask the AI to call vm_android_install_andvm to download it.

### Magisk root

vm_android_shell defaults to su -c. Go to Magisk → Superuser → grant Shell. When su fails the tools fall back to a plain shell.

### Screenshots

Screenshots run `adb -s <serial> exec-out screencap -p` and write the PNG binary straight back to the host, with no file on the guest. The tool checks that the output is a PNG and reports the adb error if the image's screencap is unavailable.

### PocketNT Windows

Install PocketNT's Windows 11 on Arm environment. pntview.exe starts automatically alongside pntwatch.exe on boot, default port 8590, config at D:\PocketNT\pntview.conf. If it hangs, call vm_windows_revive or vm_windows_deploy(target="pntview").

The new pntview.exe (380416 bytes, since 2027-01-01) provides endpoints for registry, forged window messages (op=msg / msglist), system info, process tree, connection tables, memory string search, clipboard, directory watching, a full process-injection toolkit (memory read/write, CE-style scanning, pointer chains, shellcode and DLL injection, GetTickCount64 time-freeze hook) autorun persistence (Run keys / IFEO / AppInit_DLLs / proxy DLL template), phone-environment spoofing (/spoo), direct Win32 API calls (/api) and a Geek-style uninstaller (/uninstall).

## Install

dsh plugin --profile web add dshgo-vmbridge

Or use the one-liner to pull the latest from GitHub:

curl -fsSL https://raw.githubusercontent.com/xqe-bkflda/dshgo-vmbridge/main/install.sh | sh

Then in the App go to Settings → Engine → Restart Engine and open the VM Bridge panel. Editing plugin code without taking effect also requires an engine restart, since the running engine caches old modules.

## Tool list

71 tools total: 29 Android, 42 Windows.

### Android (29)

| Category | Tools |
|---|---|
| Connection | vm_android_status, vm_android_devices, vm_android_connect_adb |
| Observation | vm_android_screen, vm_android_ui, vm_android_screenshot, vm_android_shots, vm_android_current, vm_android_activity |
| Interaction | vm_android_tap, vm_android_click, vm_android_swipe, vm_android_key, vm_android_text |
| Apps | vm_android_apps, vm_android_start, vm_android_install_apk, vm_android_uninstall_apk, vm_android_apk_info |
| Shell and files | vm_android_shell, vm_android_file_push, vm_android_file_pull |
| Batch | vm_android_batch_install, vm_android_batch_tap, vm_android_batch_screenshot, vm_android_batch_shell |
| Downloads | vm_android_install_andvm, vm_android_install_android17 |

Every single-device tool accepts an optional device parameter (name, port or serial) to choose a target; omit it to use the last used device.

### Windows (42)

| Category | Tools |
|---|---|
| Status and deployment | vm_windows_status, vm_windows_revive, vm_windows_deploy, vm_windows_help, vm_windows_jobs, vm_windows_apk, vm_windows_image |
| Screen and input | vm_windows_snap, vm_windows_tap, vm_windows_move, vm_windows_wheel, vm_windows_drag, vm_windows_key, vm_windows_text |
| Commands and processes | vm_windows_exec, vm_windows_run, vm_windows_proc, vm_windows_proctree, vm_windows_log, vm_windows_compile |
| Files | vm_windows_ls, vm_windows_read, vm_windows_write, vm_windows_delete, vm_windows_upload, vm_windows_download, vm_windows_zip |
| System and network | vm_windows_config, vm_windows_lan, vm_windows_lan_key, vm_windows_sysinfo, vm_windows_registry, vm_windows_windows, vm_windows_net, vm_windows_strings, vm_windows_clipboard, vm_windows_inject, vm_windows_persist, vm_windows_fs_watch, vm_windows_api, vm_windows_spoof, vm_windows_uninstall |

### Process injection and persistence

vm_windows_inject performs the full memory toolkit on a target process: enumerate modules and threads, read and write memory, CE-style value scanning (first / filter / reset), pointer-chain dereference, shellcode and DLL injection via APC, committed-page listing, region release, hookinfo function-head dump, and timehook to freeze the target's time or patch any address.

vm_windows_persist enumerates and writes autoruns: HKCU/HKLM Run keys, IFEO Debugger, AppInit_DLLs, and returns a compilable proxy DLL source template.

vm_windows_fs_watch watches a directory with ReadDirectoryChangesW, with wildcard filter, subtree option and a 1000-event ring.

### Phone spoofing, Win32 API and uninstall

vm_windows_spoof op=apply rewrites 19 registry values to Dell OptiPlex 7090: 11 BIOS values, 3 SystemInformation mirror values and 5 computer-name entries (each apply generates a random DESKTOP-D plus 4 digits). Original values are backed up to D:\PocketNT\.spoo.bak before the first apply, and op=restore writes them back and clears the switch. The switch is the D:\PocketNT\.spoo marker file: op=on creates it and applies immediately, op=off removes it, and pntview.exe re-applies on every start when the marker exists.

vm_windows_api calls Win32 DLL exports directly: op=probe resolves a function address, op=list enumerates exports with optional prefix filter, op=call passes int, long, hex, str, buf and bool arguments (up to 8).

vm_windows_uninstall is a Geek/RID-style uninstaller: op=list enumerates installed programs across four Uninstall views (SystemComponent excluded), op=scan finds leftovers (InstallLocation, AppData/ProgramData, four SOFTWARE views, Run values, services), op=delete removes one dir:, file:, reg: or run_value: target, and op=uninstall runs the quiet uninstaller (QuietUninstallString > UninstallString + /S > msiexec /x /qn).

## Cross-host control (DSH on a PC controlling the phone VMs)

The plugin runs both in DSH Go and in DSH on a PC. Addresses accept a plain port or IP:port:

- Android: enable wireless debugging in AndVM and put its LAN address (e.g. `192.168.1.36:38881`) in the Android address field, or call `vm_android_connect_adb(addr="192.168.1.36:38881")`.
- Windows: pntview.exe listens on `0.0.0.0` (`host=0.0.0.0` in `pntview.conf`, also settable via `vm_windows_config(host=...)`); put `192.168.1.36:8590` in the Windows address field, or set `VMBRIDGE_WIN_HOST=192.168.1.36`.
- The LAN viewing proxy forwards to the configured upstream host instead of a hard-coded 127.0.0.1.

## LAN viewing

Click copy LAN viewing link in the panel to get a keyed URL, then open it in a browser on the same LAN.

The service listens on 0.0.0.0:8591 (auto-increments if occupied), with a random key generated on every start and never written to disk. The viewer supports fps 5-30, quality 30/50/70/90 and resolution 640 / 960 / 1280 / native, applied live to pntview.exe through /config. Zoom supports minus, plus and fit, double-click for 2x, and click coordinates are remapped after zooming. Full mouse and keyboard are included with a collapsible bottom bar, right click, wheel and Enter, Esc, Bksp, Tab and Win. Only the whitelist paths /, /stream, /snap.jpg, /input, /config and /status are allowed, and pntview's local key is never exposed.

## Android one-click downloads

vm_android_install_andvm downloads the AndVM APK in the background, resolving the latest version dynamically from andvm.cn/app, with 1-32 threads.

vm_android_install_android17 downloads the Android 17 system image in the background with 1-64 threads.

Default destination is /sdcard/Download/DSH-Go. op=start launches, op=status checks progress, op=cancel aborts and cleans partial chunks. A separate worker keeps the main process unblocked.

## Screenshot compression (scale / format / quality)

By default vm_android_screenshot stores the PNG from screencap untouched (no re-encode). Pass scale or format to transcode on the host:

| Param | Type | Default | Notes |
|---|---|---|---|
| scale | number | 1 | Downscale factor, 0 < scale ≤ 1, e.g. 0.5 halves width and height |
| format | string | png | png or jpeg (jpg is an alias) |
| quality | number | 80 | JPEG quality 1-100; ignored for png |

```js
vm_android_screenshot(scale=0.5)                  // 720x1600 -> 360x800, still PNG
vm_android_screenshot(format="jpeg", quality=80)  // JPEG, saved as .jpg by default
vm_android_screenshot(scale=0.5, format="jpeg", quality=60)
```

Transcoding happens on the host (lib/img.js, zero dependencies, node:zlib only): PNG decode, area-average downscale, then PNG or baseline JPEG (4:2:0) encoding. The result adds format and scale, quality for JPEG, and orig_bytes / orig_w / orig_h when converted. With neither scale nor format the output stays byte-identical to before.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Cannot connect to 127.0.0.1:NNNNN | AndVM changed its port after reboot. Copy the new port from the debug page into the panel, or click refresh |
| unauthorized | Tap Allow USB Debugging on the guest screen and check Always allow |
| offline | Toggle Enable ADB off and on inside AndVM |
| Permission: non-root | Magisk → Superuser → grant Shell |
| Screenshot fails | Make sure adb is online and the guest's `screencap -p` produces a PNG; the error carries the adb output |
| Windows not connected | vm_windows_revive; if heartbeat stopped wait for pntwatch.exe to relaunch it, or vm_windows_deploy(target="pntview") |
| Panel unchanged after edit | App → Settings → Engine → Restart Engine (the running engine caches old modules) |

## Source layout

lib/index.js assembles the panel and starts the Windows LAN proxy.

lib/android.js holds the 28 Android tools over the adb fork-server path.

lib/android_install.js holds the AndVM and Android 17 download tools.

lib/android_worker.mjs is the multi-threaded chunk download worker.

lib/windows.js holds the 39 Windows tools over the pntview HTTP path.

lib/lan.js is the Windows LAN proxy and viewer HTML.

lib/state.js handles shared state and legacy migration.

lib/img.js is the host-side image helper: PNG decode, area-average downscale and PNG / baseline JPEG encoding for vm_android_screenshot scale and format.

test/ holds the unit tests (node --test).

assets contains pntview.exe, pntwatch.exe and 7-Zip ARM64.

## License

MIT

# dshgo-vmbridge · VM Bridge (Full)

One plugin controls both Android VMs (AndVM via adb, `vm_android_*`) and PocketNT Windows 11 on Arm (via pntview HTTP, `vm_windows_*`), with a single unified panel and 55 tools.

# dshgo-vmbridge

**DSH Go plugin** · Let an AI agent drive an **AndVM** Android emulator on your phone: read the screen, tap buttons, type, run root shell commands, install APKs, take screenshots.

> A local plugin for the [DSH Go](https://github.com/xqe-bkflda) phone app — not a Cordis bundle, not a desktop plugin.

Your phone has no root, so this uses **AndVM** (an AVF-based, rootless Android VM) to boot a Magisk-rooted Android 12 instance. The plugin runs inside DSH's proot Ubuntu and drives that VM over `adb`.

```
[AI model]
   ↓ calls vm_android_* tools
[local-vmbridge plugin]   ← runs in DSH Go's proot Ubuntu
   ↓ adb (127.0.0.1:5037 fork-server)
   ├── [127.0.0.1:<port A>] → VM A   ← Magisk root, Shot.apk
   ├── [127.0.0.1:<port B>] → VM B   ← Magisk root, Shot.apk
   └── [127.0.0.1:<port C>] → VM C   ← Magisk root, Shot.apk
```

Multiple AndVM instances can be registered at once. Each keeps its own adb port and Shot.apk; the bridge targets one at a time via `device`, or all of them through the `vm_android_batch_*` tools. Ports change on every AndVM restart.

## Requirements (both are mandatory)

### 1. AndVM

- Download and install [AndVM](https://andvm.cn/app) (package `com.lerist.andvm`), create and boot a VM
- Inside the VM: **Settings → Debug → enable ADB**
- The debug page shows a **local address `127.0.0.1:NNNNN`** — note the port, it **changes on every restart**

![A booted AndVM desktop](docs/vm-desktop.jpg)

> The plugin only drives the VM; it does not provide one.

### 2. Magisk root

The plugin's root shell, `su`, and accessibility setup all need root inside the VM. Use **Magisk** to root the AndVM Android:

- Official repo: [github.com/topjohnwu/Magisk](https://github.com/topjohnwu/Magisk) (package `com.topjohnwu.magisk`) — download only from the official GitHub page, avoid unknown builds
- Open Magisk → Home, confirm **Zygisk: Enabled** and **Ramdisks: Yes**, and the version matches (31.1 / 31100 below)
- Magisk → Superuser → grant **Shell**, otherwise `vm_android_shell` root commands fail

![Magisk install state](docs/magisk-installed.jpg)

### 3. Shot.apk (inside the VM)

**Why it's needed**: the AndVM image has no `gralloc mapper` registered (`/vendor/etc/vintf/manifest.xml` is an empty read-only mount), so `screencap` aborts with `gralloc-mapper is missing` and produces 0-byte files — under both shell and root. `/dev/graphics/` and `/dev/fb*` don't exist, and swapping libc++ via `LD_PRELOAD` is rejected by the linker namespace.

The only working path is in-app `AccessibilityService.takeScreenshot()` (API 30+), which bypasses gralloc entirely. `Shot.apk` is a 17 KB helper that does exactly that.

**Install (either way)**:

```bash
# Option A — let the plugin do it (recommended)
vm_android_shot_setup()                                   # single registered VM
vm_android_shot_setup(devices='["整机1","整机2"]')   # or set up several at once
# pushes Shot.apk → pm install -r -g → enables accessibility → self-tests a capture

# Option B — manual
adb -s 127.0.0.1:<port> install -r -g Shot.apk
adb -s 127.0.0.1:<port> shell "su -c 'settings put secure enabled_accessibility_services com.dsh.shot/com.dsh.shot.ShotService; settings put secure accessibility_enabled 1'"
```

Then confirm **Settings → Accessibility → Shot** shows *enabled*.

![Shot accessibility connected](docs/shot-enabled.jpg)

## What's new

- **v1.2**: DSH 0.3.0 compatibility — `engines.dsh` widened to `>=0.2.1-rc.2 <1.0.0-0` (0.2.x still supported).
- **v1.1 (multi-instance)**:

- **Multiple VMs**: endpoint registry supports several AndVM instances at once; target one with `device` (name / port / serial). Single-VM behavior is unchanged.
- **Batch tools**: added `vm_android_devices` + `vm_android_batch_install / tap / screenshot / shell` to drive all instances together; `vm_android_shot_setup` supports batch install too.
- **Panel management**: add/remove endpoints, rename, set default, scan ports from the VM Bridge panel — shared registry with the tools.
- **Screenshot collisions fixed**: unique `shot-<serial>-<timestamp>-<random>.png` paths plus a serialize lock inside Shot.apk — no overwrites across instances, bursts, or concurrent calls.

## Install the plugin

```bash
cp -r dshgo-vmbridge "$DSH_HOME/dsh-go/plugins/local-vmbridge"
dsh plugin --profile web add "$DSH_HOME/dsh-go/plugins/local-vmbridge"
```

Restart the engine from the app: **sidebar → Engine → Restart engine**.

## Getting started (multiple VMs)

```
1. vm_android_connect_adb(port=40777, name="vm1")   # register a named endpoint
2. vm_android_connect_adb(port=56103, name="vm2")   # register a second one
3. vm_android_devices()                             # list registered endpoints & default
4. vm_android_status(device="vm1")                  # target a specific VM
5. vm_android_shot_setup(device="vm1")              # install Shot on each VM
6. vm_android_screen(device="vm1")                  # read the screen
```

With a single VM you never need `device` — behavior is identical to before.
`vm_android_connect_adb` accepts `port` (e.g. `40777`), `addr` (`127.0.0.1:40777`), or `scan=true` (auto-discover running adb ports).

## Tools (27 total)

Every **single-VM** tool takes an optional `device` (name / port / serial). With one VM, omit it. With several, omitting it targets the last-used VM and the result's `hint` lists the available ports.

| Group | Tools |
|---|---|
| Connection | `vm_android_status`, `vm_android_devices`, `vm_android_connect_adb` |
| Screen | `vm_android_screen`, `vm_android_ui`, `vm_android_screenshot`, `vm_android_shots`, `vm_android_current`, `vm_android_activity` |
| Input | `vm_android_tap`, `vm_android_click`, `vm_android_swipe`, `vm_android_key`, `vm_android_text` |
| Apps | `vm_android_apps`, `vm_android_start`, `vm_android_install_apk`, `vm_android_uninstall_apk`, `vm_android_apk_info` |
| Shell / file | `vm_android_shell`, `vm_android_file_push`, `vm_android_file_pull`, `vm_android_shot_setup` |
| Batch | `vm_android_batch_install`, `vm_android_batch_tap`, `vm_android_batch_screenshot`, `vm_android_batch_shell` |

### Batch tools (drive several VMs at once)

`devices` is a JSON array string of names or ports; omit it to target all registered VMs. Each VM's result is reported separately — one failure doesn't stop the others.

```
vm_android_batch_install(local="/sdcard/Download/app.apk")
vm_android_batch_tap(text="OK", devices='["vm1","vm2","vm3"]')
vm_android_batch_screenshot()                          # shot-<serial>.png, no collisions
vm_android_batch_shell(sh="dumpsys battery | grep level")
```

**Screenshot collisions** are avoided two ways: the plugin writes each capture to a unique `shot-<serial>-<timestamp>-<random>.png` path and deletes it after reading; the Shot.apk itself serializes `takeScreenshot` requests with a global lock (Android only allows one at a time). Each VM runs its own Shot.apk.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `gralloc-mapper is missing` | `screencap` can't work in AndVM | install Shot.apk, use `vm_android_screenshot` |
| `Connection reset by peer` | AndVM restarted, port changed | `vm_android_connect_adb` with the new port, or `scan=true` |
| `device unauthorized` | ADB prompt not accepted | open the VM screen and accept |
| `adb: cannot connect` | fork-server not running | `vm_android_connect_adb` then check `vm_android_status` |
| Can't find a device | not registered / stale port | `vm_android_devices()` to list, `vm_android_connect_adb(scan=true)` to rediscover |

## License

MIT — see [LICENSE](LICENSE).

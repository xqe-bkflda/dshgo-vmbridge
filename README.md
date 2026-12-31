# dshgo-vmbridge · 虚拟机桥

![version](https://img.shields.io/badge/version-v2.0.8-blueviolet.svg)
![license](https://img.shields.io/badge/license-MIT-green.svg)
![dsh-go](https://img.shields.io/badge/dsh--go-plugin-teal.svg)

一个插件，同时操控 **AndVM Android 虚拟机**和 **PocketNT Windows 11 虚拟机**。57 个 AI 工具 + 一个统一面板。

> [DSH Go](https://github.com/xqe-bkflda) 的**手机端本地插件**（不是 Cordis bundle，也不是桌面端插件）。
> 手机本身没有 root，靠 AndVM 开一台带 Magisk root 的 Android 12；插件跑在 DSH 的 proot Ubuntu 里，用 `adb` 驱动 Android，用 HTTP 驱动 PocketNT Windows 的 `pntview.exe`。

## 目录

- [核心能力](#核心能力)
- [统一面板](#统一面板)
- [快速开始](#快速开始)
- [环境准备](#环境准备)
- [安装](#安装)
- [工具清单](#工具清单)
- [局域网观看](#局域网观看)
- [Android 一键下载](#android-一键下载)
- [排障](#排障)
- [源码结构](#源码结构)

## 核心能力

| 平台 | 能力 |
|---|---|
| 🤖 AndVM Android | 看屏幕、点/滑/输入、管应用、root shell、批量操控多台、无障碍截图、一键下载 AndVM / Android 17 |
| 🖥️ PocketNT Windows | 截图、鼠标键盘输入、cmd 执行、进程/文件管理、投屏配置、局域网加密观看 |

链路：

```
[AI 模型] → vm_android_* / vm_windows_* 工具 → [dshgo-vmbridge（proot Ubuntu）]
   ├─ adb (127.0.0.1:5037 fork-server) → 127.0.0.1:<端口> → AndVM guest adbd
   └─ HTTP (X-Pnt-Key) → 127.0.0.1:8590 → pntview.exe (Windows 11 on Arm)
```

## 统一面板

「虚拟机桥」面板分两段，中英双语：

**AndVM Android**
- `权限`：root / 非 root / —
- `端口`：当前 adb 端口
- `adb 端口` 输入框 + 「保存端口」（支持 1–65535，全角数字与嵌套表单值自动兼容，保存即 `adb connect`）
- 「刷新」：扫描并登记在线 adb 端口

**PocketNT Windows**
- `状态`、`用户 / 系统`、`端口`、`局域网`
- `pntview 端口` 输入框 + 「保存端口」
- 「复制局域网观看链接」+「刷新」

> 局域网链接带每次插件启动生成的随机密钥。Android 局域网观看已移除，仅 Windows 提供网页观看。

## 快速开始

```bash
# 1. 让 AI 查 Android 状态（第一次先调它）
vm_android_status()

# 2. 面板里填 AndVM 调试页显示的端口，点「保存端口」
#    或者让 AI 自动扫：
vm_android_connect_adb(scan=true)

# 3. 装 Shot.apk 并自检截图
vm_android_shot_setup()

# 4. 读屏幕 / 操作
vm_android_screen()
vm_android_tap(id=3)
vm_android_shell(sh="dumpsys battery | grep level")

# 5. Windows 侧
vm_windows_status()
vm_windows_snap()
```

## 环境准备

### 1. AndVM 虚拟机（Android 侧）

- 装 [AndVM](https://andvm.cn/app)（包名 `com.lerist.andvm`），开机进系统
- 虚拟机内：**设置 → 调试 → 启用 ADB**
- 调试页会显示「本机地址 `127.0.0.1:NNNNN`」——这个端口**每次重启都会变**

> 插件只负责驱动，不提供虚拟机。也可以让 AI 调 `vm_android_install_andvm` 下载。

### 2. Magisk root

`vm_android_shell` 的默认 `su -c`、Shot 无障碍配置都需要虚拟机内 root。Magisk → 超级用户 → 给「Shell」授权。su 不通时工具会自动退回普通 shell。

### 3. Shot.apk（截图必需）

AndVM 镜像缺 `gralloc mapper`，`screencap` 会直接 abort。Shot.apk（17 KB）用无障碍 `takeScreenshot()` 绕过 gralloc。

```bash
# 让插件装（推荐）：push → pm install → 启用无障碍 → 自检出图
vm_android_shot_setup()
vm_android_shot_setup(devices='["整机1","整机2"]')   # 多台一起装
```

### 4. PocketNT Windows（Windows 侧）

- [PocketNT](https://andvm.cn/app) 的 Windows 11 on Arm 环境，开机后 `pntview.exe` 自动随 `pntwatch.exe` 启动
- 默认端口 8590，配置在 `D:\PocketNT\pntview.conf`
- 挂了可以调 `vm_windows_revive()`，或 `vm_windows_deploy(target="pntview")` 重新部署

## 安装

```bash
dsh plugin --profile web add dshgo-vmbridge
```

或者一键脚本（从 GitHub 拉最新版）：

```bash
curl -fsSL https://raw.githubusercontent.com/xqe-bkflda/dshgo-vmbridge/main/install.sh | sh
```

装完在 App 里 **设置 → 引擎 → 重启引擎**，打开「虚拟机桥」面板。

## 工具清单

共 **57 个**：`vm_android_*` 29 个 + `vm_windows_*` 28 个。

### Android（29）

| 类别 | 工具 |
|---|---|
| 连接 | `vm_android_status`, `vm_android_devices`, `vm_android_connect_adb` |
| 观察 | `vm_android_screen`, `vm_android_ui`, `vm_android_screenshot`, `vm_android_shots`, `vm_android_current`, `vm_android_activity` |
| 操作 | `vm_android_tap`, `vm_android_click`, `vm_android_swipe`, `vm_android_key`, `vm_android_text` |
| App | `vm_android_apps`, `vm_android_start`, `vm_android_install_apk`, `vm_android_uninstall_apk`, `vm_android_apk_info` |
| Shell / 文件 | `vm_android_shell`, `vm_android_file_push`, `vm_android_file_pull`, `vm_android_shot_setup` |
| 批量 | `vm_android_batch_install`, `vm_android_batch_tap`, `vm_android_batch_screenshot`, `vm_android_batch_shell` |
| 下载 | `vm_android_install_andvm`, `vm_android_install_android17`（纯 AI 工具，不占面板） |

每个单机工具都接受可选 `device`（名字 / 端口 / serial），多实例时用来指定目标；不填用最后使用的那台。

### Windows（35）

| 类别 | 工具 |
|---|---|
| 状态与部署 | `vm_windows_status`, `vm_windows_revive`, `vm_windows_deploy`, `vm_windows_help`, `vm_windows_jobs`, `vm_windows_apk`, `vm_windows_image` |
| 屏幕与输入 | `vm_windows_snap`, `vm_windows_tap`, `vm_windows_move`, `vm_windows_wheel`, `vm_windows_drag`, `vm_windows_key`, `vm_windows_text` |
| 命令与进程 | `vm_windows_exec`, `vm_windows_run`, `vm_windows_proc`, `vm_windows_log`, `vm_windows_compile` |
| 文件 | `vm_windows_ls`, `vm_windows_read`, `vm_windows_write`, `vm_windows_delete`, `vm_windows_upload`, `vm_windows_download`, `vm_windows_zip` |
| 配置与网络 | `vm_windows_config`, `vm_windows_lan`, `vm_windows_lan_key`, `vm_windows_sysinfo`, `vm_windows_registry`, `vm_windows_windows`, `vm_windows_net`, `vm_windows_proctree`, `vm_windows_strings`, `vm_windows_clipboard` |

### 系统与进程（pntview 新端点）

`vm_windows_sysinfo`（env / disks / net / uptime）、`vm_windows_registry`（读写删注册表，HKLM/HKCU/HKCR/HKU）、`vm_windows_windows`（枚举/移动/置顶/显示/关闭/改标题）、`vm_windows_net`（TCP/UDP 连接表 + HTTP 抓包代理）、`vm_windows_proctree`（进程树）、`vm_windows_strings`（目标进程内存字符串搜索，ascii/u16）、`vm_windows_clipboard`（读写剪贴板）。需要新版 pntview.exe（306688 字节，2026-12-31 起）。

### 编译器部署与持久编译

`vm_windows_deploy target=<编译器>` 支持 11 个 ARM64 Windows 官方源，自动下载并解压（zip 用 7-Zip）：
`zig`、`go`、`rust`、`dotnet`、`java`、`node`、`python`、`bun`、`deno`、`llvm-mingw`、`msys2`。
`vm_windows_zip op=unzip` 检测到 7-Zip 时自动用 7z.exe，否则用 tar.exe 并提醒文件可能不完整。

`vm_windows_compile` 是持久后台编译：`timeout` 到后回传最近 10 行日志，传 `continue=true, timeout=xxx` 等待原进程继续，传 `continue=close` 回传完整日志并结束编译器（新任务里传则直接结束当前编译）。

## 局域网观看

面板点「复制局域网观看链接」拿到带密钥的 URL，在同一局域网的浏览器打开。

- 服务监听 `0.0.0.0:8591`（端口占用时自动顺延），密钥每次启动随机生成，不落盘
- 观看页支持：**帧率**（5–30）、**画质**（30/50/70/90）、**分辨率**（640 / 960 / 1280 / 原始），通过 `/config` 实时调 `pntview.exe`
- 支持 **缩放**（`−` / `+` / 适应，双击放大 2 倍），缩放后点击坐标自动反算
- 完整鼠标键盘：`⌨` 收起/展开底栏，右键、滚轮、Enter/Esc/Bksp/Tab/Win 全有
- 只放行白名单路径 `/`、`/stream`、`/snap.jpg`、`/input`、`/config`、`/status`，不暴露 pntview 本地密钥

## Android 一键下载

| 工具 | 说明 |
|---|---|
| `vm_android_install_andvm(op?, id?, threads?, destDir?)` | 后台下载 AndVM APK；从 andvm.cn/app 动态解析最新版，线程 1–32 |
| `vm_android_install_android17(op?, id?, threads?, destDir?)` | 后台下载 Android 17 镜像；线程 1–64 |

默认存 `/sdcard/Download/DSH-Go`。`op=start` 启动、`op=status` 查进度、`op=cancel` 中断并清理未完成分片。独立 worker，不阻塞主进程。

## 排障

| 症状 | 处理 |
|---|---|
| 连不上 `127.0.0.1:NNNNN` | AndVM 重启后端口变了。抄调试页新端口填进面板，或点「刷新」 |
| `unauthorized` | 虚拟机画面点「允许 USB 调试」，勾「一律允许」 |
| `offline` | AndVM 里把「启用 ADB」关掉再开 |
| `权限：非 root` | Magisk → 超级用户 → 给「Shell」授权 |
| 截图失败 | `vm_android_shot_setup(reinstall=true)`；还不行去 设置 → 无障碍 手动开 Shot |
| Windows 未连接 | `vm_windows_revive()`；心跳停了等 `pntwatch.exe` 自动拉起，或 `vm_windows_deploy(target="pntview")` |
| 改完面板没变化 | App → 设置 → 引擎 → 重启引擎（运行中的引擎缓存旧模块） |

## 源码结构

```
lib/index.js            面板装配 + Windows 局域网代理启动
lib/android.js          29 个 Android 工具，adb fork-server 链路
lib/android_install.js  AndVM / Android 17 下载工具
lib/android_worker.mjs  多线程分片下载 worker
lib/windows.js          28 个 Windows 工具，pntview HTTP 链路
lib/lan.js              Windows 局域网代理 + 观看页 HTML
lib/state.js            共享状态与旧版迁移
assets/                 pntview.exe / pntwatch.exe / 7-Zip ARM64
Shot.apk                无障碍截图助手
```

## License

[MIT](LICENSE)

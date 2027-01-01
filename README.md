# dshgo-vmbridge · 虚拟机桥

![version](https://img.shields.io/badge/version-v2.6.0-blueviolet.svg)
![license](https://img.shields.io/badge/license-MIT-green.svg)
![dsh-go](https://img.shields.io/badge/dsh--go-plugin-teal.svg)

一个插件，同时操控手机上的 AndVM Android 虚拟机和 PocketNT Windows 11 虚拟机。71 个 AI 工具加一个统一面板，Android 侧 29 个，Windows 侧 42 个。

这是 DSH Go 的手机端本地插件，不是 Cordis bundle，也不是桌面端插件。手机本身没有 root，靠 AndVM 开一台带 Magisk root 的 Android；插件跑在 DSH 的 proot Ubuntu 里，用 adb 驱动 Android，用 HTTP 驱动 PocketNT Windows 的 pntview.exe。

## 我们能干什么

### Android 虚拟机（AndVM）

| 能力 | 说明 |
|---|---|
| 连接自愈 | 看 adb 状态和在线设备列表，扫描并自动登记端口；AndVM 每次重启端口都会变，面板保存端口或让 AI 扫一遍就能接上 |
| 读屏 | 带编号的屏幕元素树、原始节点数组、截屏存盘、连续截多张看动画、看当前前台 App 与 Activity 栈顶 |
| 操作 | 按元素编号或文字点击、坐标点击、直线与折线滑动、系统键与 keyevent、往聚焦输入框打字 |
| 管应用 | 列已装 App、启动、安装、卸载、查路径大小版本安装时间 |
| root shell | 在虚拟机里跑任意 sh 命令，默认走 su root，su 不通自动退回普通 shell |
| 文件 | 本机与虚拟机之间推拉文件 |
| 多机批量 | 一次给多台虚拟机装同一个 APK、截屏、跑同一条 shell、点同一个按钮 |
| 截图 | 通过 adb 直接 `exec-out screencap -p` 二进制拉回 PNG（支持缩小/转 JPEG），自动检测输出是否为 PNG；不依赖装在 guest 里的 App |
| 一键下载 | 后台多线程下载 AndVM APK 和 Android 17 系统镜像，支持查进度和中断 |

### Windows 虚拟机（PocketNT Windows 11 on Arm）

| 能力 | 说明 |
|---|---|
| 状态与自愈 | 看投屏状态、分辨率、帧号、端口、用户、系统、管理员；pntview 挂死时自动重启，也能重新部署 pntview.exe |
| 屏幕与输入 | 抓 JPEG 帧、鼠标点击与双击、移动指针、滚轮、拖动、按键与组合键、Unicode 逐字输入 |
| 命令执行 | cmd 无窗口执行、启动程序或文件并可选等待退出码 |
| 进程 | 列进程、按名结束、看进程树（含父子关系与 root 过滤） |
| 文件 | 列目录、读写文本、删文件、Windows 与手机之间导入导出、压缩解压（检测到 7-Zip 走 7z.exe） |
| 编译器与编译 | 一键部署 11 个 ARM64 Windows 官方编译器：zig、go、rust、dotnet、java、node、python、bun、deno、llvm-mingw、msys2；持久后台编译，超时回传尾部日志，可继续等待或结束 |
| 系统信息 | 查全部环境变量、磁盘容量与剩余空间、主机名与全部 IPv4/IPv6、开机时长 |
| 注册表 | HKLM、HKCU、HKCR、HKU 下枚举、读、写、删键值，支持 sz、expand_sz、dword、qword、binary |
| 窗口管理 | 枚举顶层窗口（句柄、pid、可见性、类名、标题、矩形）、移动、置顶与取消、隐藏最小化最大化还原、WM_CLOSE 关闭、改标题 |
| 网络 | TCP/UDP 扩展连接表（带 pid 和进程名）、HTTP 抓包代理（明文 HTTP 记录方法与 URL 并转发，HTTPS 记录 CONNECT/SNI） |
| 内存与剪贴板 | 在目标进程内存里搜 ascii 或 UTF-16LE 字符串并返回命中地址；读写 Windows 剪贴板 |
| 投屏配置与局域网观看 | 调端口、密钥、fps、画质、最大截图宽度、生成随机密钥；把投屏转发到局域网并给一次性访问密钥 |
| 进程注入与内存 | 枚举目标模块线程、读写内存、CE 式数值扫描、指针链解引用、shellcode 与 DLL 注入、hookinfo 读函数头、timehook 冻结时间或任意地址打补丁 |
| 持久化与文件监视 | Run 键、IFEO Debugger、AppInit_DLLs 自启动列举与写入、代理 DLL 模板；ReadDirectoryChangesW 目录文件监视 |
| 隐藏手机环境 | 一键把 BIOS 与 SystemInformation 伪装成 Dell OptiPlex 7090、机器名改为 DESKTOP-D+四位随机数；D:\PocketNT\.spoo 标记文件作开关，exe 每次启动自动执行，备份到 .spoo.bak 并支持一键恢复 |
| Win32 API 与卸载 | probe / list / call 直接调 Win32 DLL 导出；Geek 式卸载器列举已装程序、扫描残留、删残留、静默卸载 |

### 统一面板

虚拟机桥面板分 AndVM Android 和 PocketNT Windows 两段，中英双语，实时显示连接状态、权限、端口和局域网开关。

Android 段显示 root 权限、当前 adb 地址，提供地址输入框（端口或 IP:端口）和保存连接、扫描刷新按钮。

Windows 段显示 pntview 状态、用户与系统、地址、局域网状态，提供地址输入框（端口或 IP:端口）和保存地址、复制局域网观看链接、刷新按钮。

局域网链接带每次插件启动生成的随机密钥，不落盘。Android 局域网观看已移除，仅 Windows 提供网页观看。

## 链路

AI 模型调用 vm_android_* 或 vm_windows_* 工具，进入跑在 proot Ubuntu 里的 dshgo-vmbridge。

Android 分支：adb fork-server（127.0.0.1:5037）连到 127.0.0.1:端口或 IP:端口（AndVM 无线调试），再进 AndVM guest adbd。

Windows 分支：带 X-Pnt-Key 的 HTTP 请求到 127.0.0.1:8590 或 IP:8590（跨机），进 Windows 里的 pntview.exe。

## 快速开始

1. 让 AI 查 Android 状态：vm_android_status
2. 面板里填 AndVM 调试页显示的端口点保存端口，或者让 AI 扫：vm_android_connect_adb(scan=true)
3. 截图：vm_android_screenshot（走 adb screencap）
4. 读屏与操作：vm_android_screen、vm_android_tap(id=3)、vm_android_shell(sh="dumpsys battery | grep level")
5. Windows 侧：vm_windows_status、vm_windows_snap

## 环境准备

### AndVM Android

装 AndVM（包名 com.lerist.andvm）并开机进系统。虚拟机内到 设置 → 调试 → 启用 ADB，调试页显示的本机地址 127.0.0.1:NNNNN 就是端口，每次重启都会变。插件只负责驱动，不提供虚拟机，也可以让 AI 调 vm_android_install_andvm 下载。

### Magisk root

vm_android_shell 默认走 su -c。到 Magisk → 超级用户 → 给 Shell 授权。su 不通时工具会自动退回普通 shell。

### 截图

截图直接走 `adb -s <serial> exec-out screencap -p`，PNG 以二进制写回本机，不在 guest 里落文件。返回前会检查输出确实是 PNG；若镜像的 screencap 不可用，工具会明确报错。

### PocketNT Windows

装 PocketNT 的 Windows 11 on Arm 环境，开机后 pntview.exe 自动随 pntwatch.exe 启动，默认端口 8590，配置在 D:\PocketNT\pntview.conf。挂了可以调 vm_windows_revive，或 vm_windows_deploy(target="pntview") 重新部署。

新版 pntview.exe（380416 字节，2027-01-01 起）提供注册表、窗口消息伪造（op=msg / msglist）、系统信息、进程树、连接表、内存字符串搜索、剪贴板、文件监视、进程注入全家桶（读写内存、CE 式扫描、指针链、shellcode 与 DLL 注入、GetTickCount64 时间冻结 hook）、自启动持久化（Run 键 / IFEO / AppInit_DLLs / 代理 DLL 模板）、隐藏手机环境（/spoo）、Win32 API 直调（/api）、Geek 式卸载器（/uninstall）这些端点。

## 安装

dsh plugin --profile web add dshgo-vmbridge

或者一键脚本从 GitHub 拉最新版：

curl -fsSL https://raw.githubusercontent.com/xqe-bkflda/dshgo-vmbridge/main/install.sh | sh

装完在 App 里到 设置 → 引擎 → 重启引擎，打开虚拟机桥面板。改完插件代码没生效也要重启引擎，运行中的引擎会缓存旧模块。

## 工具清单

共 71 个，Android 29 个，Windows 42 个。

### Android（29）

| 类别 | 工具 |
|---|---|
| 连接 | vm_android_status, vm_android_devices, vm_android_connect_adb |
| 观察 | vm_android_screen, vm_android_ui, vm_android_screenshot, vm_android_shots, vm_android_current, vm_android_activity |
| 操作 | vm_android_tap, vm_android_click, vm_android_swipe, vm_android_key, vm_android_text |
| App | vm_android_apps, vm_android_start, vm_android_install_apk, vm_android_uninstall_apk, vm_android_apk_info |
| Shell 与文件 | vm_android_shell, vm_android_file_push, vm_android_file_pull |
| 批量 | vm_android_batch_install, vm_android_batch_tap, vm_android_batch_screenshot, vm_android_batch_shell |
| 下载 | vm_android_install_andvm, vm_android_install_android17 |

每个单机工具都接受可选 device 参数（名字、端口或 serial），多实例时用来指定目标，不填用最后使用的那台。

### Windows（42）

| 类别 | 工具 |
|---|---|
| 状态与部署 | vm_windows_status, vm_windows_revive, vm_windows_deploy, vm_windows_help, vm_windows_jobs, vm_windows_apk, vm_windows_image |
| 屏幕与输入 | vm_windows_snap, vm_windows_tap, vm_windows_move, vm_windows_wheel, vm_windows_drag, vm_windows_key, vm_windows_text |
| 命令与进程 | vm_windows_exec, vm_windows_run, vm_windows_proc, vm_windows_proctree, vm_windows_log, vm_windows_compile |
| 文件 | vm_windows_ls, vm_windows_read, vm_windows_write, vm_windows_delete, vm_windows_upload, vm_windows_download, vm_windows_zip |
| 系统与网络 | vm_windows_config, vm_windows_lan, vm_windows_lan_key, vm_windows_sysinfo, vm_windows_registry, vm_windows_windows, vm_windows_net, vm_windows_strings, vm_windows_clipboard, vm_windows_inject, vm_windows_persist, vm_windows_fs_watch, vm_windows_api, vm_windows_spoof, vm_windows_uninstall |

### 进程注入与持久化

vm_windows_inject 在目标进程上做全套内存操作：枚举模块与线程、读写内存、CE 式数值扫描（first / filter / reset）、指针链解引用、shellcode 与 DLL 注入（APC）、查看提交页、释放区域、hookinfo 读函数头、timehook 冻结目标进程时间或任意地址打补丁。

vm_windows_persist 列举与写入自启动：HKCU/HKLM Run 键、IFEO Debugger、AppInit_DLLs，并返回可编译的代理 DLL 源码模板。

vm_windows_fs_watch 用 ReadDirectoryChangesW 监视目录文件变化，支持通配符过滤、含子目录、环形 1000 条事件。

### 隐藏手机环境、Win32 API 与卸载

vm_windows_spoof 的 op=apply 把 19 处注册表值伪装成 Dell OptiPlex 7090：BIOS 主键 11 值、SystemInformation 镜像 3 值、机器名 5 处（每次随机 DESKTOP-D 加四位数字）。首次 apply 前把原值备份到 D:\PocketNT\.spoo.bak，op=restore 一键写回并清掉开关；op=status 看哪些值还没伪装。开关是 D:\PocketNT\.spoo 标记文件，op=on 建标记并立即执行，op=off 摘标记，pntview.exe 每次启动检测到标记就自动重新伪装。

vm_windows_api 直接调 Win32 DLL 导出：op=probe 查函数地址、op=list 列导出（可按 prefix 过滤）、op=call 传 int、long、hex、str、buf、bool 类型参数（最多 8 个）。

vm_windows_uninstall 是 Geek/RID 式卸载器：op=list 四视图枚举已装程序（排除 SystemComponent），op=scan 扫残留文件与注册表（InstallLocation、AppData/ProgramData、SOFTWARE 四视图键、Run 值、服务项），op=delete 按 dir:、file:、reg:、run_value: 删单项，op=uninstall 静默卸载（QuietUninstallString > UninstallString + /S > msiexec /x /qn）。

## 跨机控制（电脑上的 DSH 控手机虚拟机）

插件既跑在 DSH Go，也跑在电脑上的 DSH 本体。地址支持「端口」和「IP:端口」两种写法：

- Android：在 AndVM 里开启「无线调试」，把显示的局域网地址（如 `192.168.1.36:38881`）填进 Android 地址框或让 AI 调 `vm_android_connect_adb(addr="192.168.1.36:38881")`。
- Windows：pntview.exe 监听 `0.0.0.0`（`pntview.conf` 里 `host=0.0.0.0`，也可用 `vm_windows_config(host=...)` 改），Windows 地址框填 `192.168.1.36:8590`，或用环境变量 `VMBRIDGE_WIN_HOST=192.168.1.36`。
- 局域网观看代理会按配置的上游地址转发，不再写死 127.0.0.1。

## 局域网观看

面板点复制局域网观看链接，拿到带密钥的 URL，在同一局域网的浏览器打开。

服务监听 0.0.0.0:8591（端口占用时自动顺延），密钥每次启动随机生成，不落盘。观看页支持帧率 5–30、画质 30/50/70/90、分辨率 640 / 960 / 1280 / 原始，通过 /config 实时调 pntview.exe。支持缩放（减号、加号、适应，双击放大 2 倍），缩放后点击坐标自动反算。完整鼠标键盘都有，底栏可收起，右键、滚轮、Enter、Esc、Bksp、Tab、Win 齐全。只放行白名单路径 /、/stream、/snap.jpg、/input、/config、/status，不暴露 pntview 本地密钥。

## Android 一键下载

vm_android_install_andvm 后台下载 AndVM APK，从 andvm.cn/app 动态解析最新版，线程 1–32。

vm_android_install_android17 后台下载 Android 17 镜像，线程 1–64。

默认存 /sdcard/Download/DSH-Go。op=start 启动，op=status 查进度，op=cancel 中断并清理未完成分片。独立 worker，不阻塞主进程。

## 截图压缩（scale / format / quality）

vm_android_screenshot 默认把 screencap 拉回来的 PNG 原样存到本机（不重新编码）。传了 scale 或 format 才会在宿主端转码：

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| scale | number | 1 | 缩小倍率，0 < scale ≤ 1，例如 0.5 宽高各减半 |
| format | string | png | png 或 jpeg（jpg 同义） |
| quality | number | 80 | JPEG 质量 1~100，format=png 时忽略 |

```js
vm_android_screenshot(scale=0.5)                  // 720x1600 → 360x800，仍是 PNG
vm_android_screenshot(format="jpeg", quality=80)  // 压成 JPEG，默认存成 .jpg
vm_android_screenshot(scale=0.5, format="jpeg", quality=60)
```

转码在宿主端完成（lib/img.js，零依赖，只用 node:zlib）：PNG 解码 → 区域平均缩小 → PNG 或基线 JPEG（4:2:0）编码。返回里会多 format、scale，JPEG 还有 quality，转码过的还会带 orig_bytes、orig_w、orig_h。不传 scale 和 format 时结果与以前逐字节一致。

## 排障

| 症状 | 处理 |
|---|---|
| 连不上 127.0.0.1:NNNNN | AndVM 重启后端口变了。抄调试页新端口填进面板，或点刷新 |
| unauthorized | 虚拟机画面点允许 USB 调试，勾一律允许 |
| offline | AndVM 里把启用 ADB 关掉再开 |
| 权限：非 root | Magisk → 超级用户 → 给 Shell 授权 |
| 截图失败 | 确认 adb 在线且 guest 的 `screencap -p` 能出 PNG；报错里会带 adb 输出的原因 |
| Windows 未连接 | vm_windows_revive；心跳停了等 pntwatch.exe 自动拉起，或 vm_windows_deploy(target="pntview") |
| 改完面板没变化 | App → 设置 → 引擎 → 重启引擎（运行中的引擎缓存旧模块） |

## 源码结构

lib/index.js 面板装配与 Windows 局域网代理启动。

lib/android.js 28 个 Android 工具，adb fork-server 链路。

lib/android_install.js AndVM 与 Android 17 下载工具。

lib/android_worker.mjs 多线程分片下载 worker。

lib/windows.js 39 个 Windows 工具，pntview HTTP 链路。

lib/lan.js Windows 局域网代理与观看页 HTML。

lib/state.js 共享状态与旧版迁移。

lib/img.js 宿主端 PNG 解码 / 区域平均缩小 / PNG 与基线 JPEG 编码，给 vm_android_screenshot 的 scale、format 用。

test/ 单元测试（node --test）。

assets 目录放 pntview.exe、pntwatch.exe、7-Zip ARM64。

## License

MIT

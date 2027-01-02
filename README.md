# dshgo-vmbridge · 虚拟机桥

![version](https://img.shields.io/badge/version-v2.8.3-blueviolet.svg)
![license](https://img.shields.io/badge/license-MIT-green.svg)
![dsh-go](https://img.shields.io/badge/dsh--go-plugin-teal.svg)

**手机上装个 DSH Go 插件，就能让 AI 直接操控手机里的两台虚拟机。**

- **AndVM Android**（带 Magisk root）—— 读屏、点击、打字、装 App、跑 root 命令、截屏
- **PocketNT Windows 11 on Arm** —— 看投屏、键鼠输入、cmd、文件、编译、进程与内存

主场景是**手机上的 DSH 控制手机上的虚拟机**，零配置，装完就能用。也支持电脑上的 DSH 通过局域网接管手机里的虚拟机（见「跨机控制」）。

不是 Cordis bundle，也不是桌面端插件。手机本身没有 root，靠 AndVM 开一台带 Magisk 的 Android；插件跑在 DSH 的 proot Ubuntu 里，用 adb 驱动 Android，用 HTTP 驱动 Windows 里的 `pntview.exe`。

```text
        ┌───────────────────────────────────────────────┐
        │            手机（Android）                     │
        │  ┌─────────────────────────────────────────┐  │
        │  │  DSH Go → proot Ubuntu → dshgo-vmbridge │  │
        │  │        │ adb              │ HTTP         │  │
        │  │        ▼                  ▼              │  │
        │  │  AndVM Android     PocketNT Windows 11  │  │
        │  └─────────────────────────────────────────┘  │
        └───────────────────────────────────────────────┘
                  ▲ 可选：电脑上的 DSH 经局域网接入
```

## 装完就能用

1. 装插件，重启引擎：

```bash
dsh plugin --profile web add dshgo-vmbridge
```

装完到 **设置 → 引擎 → 重启引擎**，打开「虚拟机桥」面板。或者一键脚本：

```bash
curl -fsSL https://raw.githubusercontent.com/xqe-bkflda/dshgo-vmbridge/main/install.sh | sh
```

2. 对 AI 说一句话：

```text
帮我把 AndVM 和 PocketNT 装好
```

AI 会自己调 `vm_android_install` 下载 AndVM APK 和 Android 17 镜像，调 `vm_windows_deploy` 下载 PocketNT APK 和 Windows 11 镜像，后台多线程、不阻塞对话，用 `subop="status"` 查进度，下完告诉你文件存哪。装完虚拟机再让它「启用 ADB 并连上」「部署 pntview」即可。

3. 之后直接对 AI 说话就行，不用记命令：

```text
看一下 Android 状态
截个图
在 Android 里打开设置，把电池电量读出来
看看 Windows 投屏
在 Windows 里跑一下 ver
```

## 工具（18 个分组，op 选操作）

原来 71 个细粒度工具按功能合成 18 个，每个用 `op` 选具体操作，模型上下文占用降一大截，能力一个没少。下面把每个工具、每个 `op` 和常用参数列全。

> 带嵌套 `op` 的原工具（`vm_windows_config`、`vm_windows_registry`、`vm_windows_api`、`vm_windows_inject`、`vm_windows_persist`、`vm_windows_uninstall`、`vm_windows_zip`、`vm_windows_sysinfo`、`vm_windows_net`、`vm_windows_windows`、`vm_windows_fs_watch`、`vm_windows_clipboard`、`vm_android_install_andvm`、`vm_android_install_android17`、`vm_windows_apk`、`vm_windows_image`）统一用 `subop` 传原工具自己的 `op`。

### Android（8 个）

#### `vm_android_shell`
在虚拟机里跑 shell 命令（默认 `su root`），装软件、改设置、查文件都用它。

| 参数 | 说明 |
|---|---|
| `sh` | 要执行的命令 |
| `su` | 用 su（默认 true） |
| `timeout` | 超时秒数，默认 60 |
| `device` | 目标虚拟机：名字 / serial / 端口，多设备时指定 |

#### `vm_android_device` — adb 状态、设备注册表、连接、局域网观看

| `op` | 说明 | 主要参数 |
|---|---|---|
| `status` | 查看虚拟机 adb 状态：当前端口、device/offline/unauthorized、guest 系统版本、su root 有没有。第一次用 `vm_*` 前先调它 | `device` |
| `devices` | 列出所有已注册的 adb 设备端点及在线状态、当前默认设备。批量操作前先看有哪些设备 | — |
| `connect` | 填 adb 地址并连上（AI 用这个设置 adb 接口）。可以给 `name` 记住名字，之后工具用 `device=名字` 操控它。地址看 AndVM → 调试 → 「本机地址 127.0.0.1:NNNNN」，端口每次重启都变；不给地址则自动扫描 | `addr` / `host`+`port`、`name`、`scan` |
| `lan` | 把 Android 虚拟机投屏/输入转发到局域网（0.0.0.0，默认 8592），返回带随机密钥的访问链接 | `action`=`on`/`off`/`status`、`port` |

#### `vm_android_screen` — 读屏与截图

| `op` | 说明 | 主要参数 |
|---|---|---|
| `screen` | 看虚拟机当前屏幕：带编号的元素列表，`[编号]` 只在本屏有效，直接传给 `vm_android_input(op="tap", id=N)`。主要观察工具 | `device` |
| `ui` | 同上但返回原始节点数组（要结构化数据时用） | `limit`、`device` |
| `shots` | 连续截几张图（看动画/加载），存到本机目录 | `count`、`interval`、`dir`、`device` |
| `current` | 看当前前台是哪个 App / Activity | `device` |
| `activity` | 看 Activity 栈顶（TopResumedActivity） | `device` |

截图走 `adb -s <serial> exec-out screencap -p`，PNG 二进制直回本机，不在 guest 落文件；默认存到 `/sdcard/Download/DSH-Go/vm-shot-<设备>.png`。`vm_android_screenshot`、`vm_android_shots`、`vm_android_batch_screenshot` 都支持 `scale`（0~1 缩小）、`format`（png/jpeg）、`quality`（1~100，默认 80），传了才在宿主端转码（`lib/img.js`，零依赖）。

#### `vm_android_input` — 点击、滑动、按键、输入

| `op` | 说明 | 主要参数 |
|---|---|---|
| `tap` | 点屏幕：传 `id`（`screen` 里的编号）或 `x`/`y` 坐标，点完自动返回新屏幕 | `id` 或 `x`,`y`、`device` |
| `click` | 按文字点：找屏幕上含这段文字的元素，点它的中心 | `text`、`exact`、`device` |
| `swipe` | 滑动：直线传 `x1/y1/x2/y2`，折线传 `points`（JSON 数组字符串），滑完自动返回新屏幕 | `x1`,`y1`,`x2`,`y2`、`ms`、`points`、`device` |
| `key` | 按系统键：`back` / `home` / `recents` / `notifications` / `enter` / `power` / `volume_up` / `volume_down`，或直接写 keyevent 数字 | `key`、`device` |
| `text` | 往当前聚焦的输入框输入文字（`input text`），`submit=true` 输完按回车 | `text`、`submit`、`device` |

#### `vm_android_app` — 应用管理

| `op` | 说明 | 主要参数 |
|---|---|---|
| `list` | 列出虚拟机里装的应用，可按 `filter` 关键字过滤 | `filter`、`device` |
| `start` | 启动一个 App（包名，可选 `activity`） | `pkg`、`activity`、`device` |
| `install` | 把本机 APK 装进虚拟机：`adb push` → `pm install -r -g -d` → 装前后包集合差集反查包名 | `local`、`grant`、`launch`、`device` |
| `uninstall` | 从虚拟机卸载 App，系统应用自动退到 `pm uninstall --user 0` | `pkg`、`keep_data`、`device` |
| `info` | 看一个已装 App 的路径、大小、版本、安装时间 | `pkg`、`device` |

#### `vm_android_file` — 文件互传

| `op` | 说明 | 主要参数 |
|---|---|---|
| `pull` | 把虚拟机里的文件拉到本机，默认存 `/sdcard/Download/DSH-Go/` | `remote`、`local`、`device` |
| `push` | 把本机文件推到虚拟机里 | `local`、`remote`、`device` |

#### `vm_android_batch` — 多机批量

| `op` | 说明 | 主要参数 |
|---|---|---|
| `install` | 批量在多台虚拟机安装同一个本机 APK：并发 push + pm install，逐台汇总结果 | `local`、`devices`、`grant`、`launch` |
| `tap` | 同时控制多台虚拟机点击同一个按钮：给 `x`/`y` 坐标，或给 `text` 自动在每台设备上找并点 | `x`,`y` 或 `text`、`exact`、`devices` |
| `screenshot` | 同时截取每台虚拟机的图片，各自存到本机唯一文件（serial 区分），不会覆盖 | `dir`、`devices` |
| `shell` | 同时在多台虚拟机跑同一条 shell 命令，逐台汇总输出 | `sh`、`su`、`timeout`、`devices` |

`devices` 不填 = 全部已注册设备。

#### `vm_android_install` — 一键下载虚拟机与镜像

| `op` | `subop` | 说明 | 主要参数 |
|---|---|---|---|
| `andvm` | `start` / `status` / `cancel` | 后台多线程下载 AndVM APK（通过 andvm.cn/app 动态解析最新版，最高 32 线程） | `threads`、`destDir`、`id` |
| `android17` | `start` / `status` / `cancel` | 后台多线程下载 Android 17 系统镜像（AndVM-Lite-Android17-arm64，最高 64 线程） | `threads`、`destDir`、`id` |

`start` 不阻塞主进程，`status` 查进度，`cancel` 中断并清理未完成分片。

### Windows（10 个）

#### `vm_windows_exec`
在 PocketNT 的 Windows 里执行一条 cmd 命令并返回输出（`cmd.exe /c`，无窗口）。参数：`cmd`、`timeout`（默认 30 秒）、`cwd`。

#### `vm_windows_snap`
抓一帧 PocketNT 屏幕截图（JPEG），默认保存到 `/tmp/pntview/snap-日期时间.jpg`。可选 `save`、`maxwidth`（0 为原始分辨率）、`quality`（1–95）；临时改的尺寸会实时生效。

#### `vm_windows_compile`
在 PocketNT Windows 里把源码编译成 exe，持久后台编译。语言按扩展名推断或 `language` 指定：`c`/`cpp`/`zig`(Zig)、`go`、`rs`(Rust)、`java`(Javac)、`cs`(C#)、`js`/`ts`(Bun)、`m`(ObjC)、`f90`(LLVM-MinGW)。超时回传最后 10 行日志，参数：`src`、`out`、`args`、`timeout`（默认 120，最大 600）、`echo`、`continue`（`true` 继续等 / `close` 回传完整日志并结束）。编译器缺失时会提示用 `vm_windows_deploy` 装哪个。

#### `vm_windows_manage` — 投屏状态、配置、局域网

| `op` | 说明 | 主要参数 |
|---|---|---|
| `status` | 看 pntview 是否监听、屏幕/输出分辨率、帧号、端口、用户、系统、管理员、配置路径 | — |
| `revive` | 检查 pntview 是否还活着；挂死（端口不响应且 `pntview.conf.hb` 心跳停了）就结束并重启 `pntview.exe` | — |
| `log` | 读 `D:\PocketNT\pntview.log`（即 `/sdcard/PocketNT/pntview.log`）尾部 | `lines` |
| `config` | 查看或修改投屏配置（端口、密钥、fps、画质、maxwidth、host、remote_host）；fps/quality/maxwidth 立即生效并写回 conf，端口/密钥需重启 pntview | `port`、`key`、`fps`、`quality`、`maxwidth`、`host`、`remote_host`、`regenerate_key` |
| `lan` | 把 PocketNT 投屏转发到局域网（0.0.0.0），返回访问地址和一次性密钥 | `action`=`on`/`off`/`status`、`port` |
| `lan_key` | 读局域网转发当前密钥和地址（不重新生成），每次启动插件换新密钥 | — |
| `help` | 获取 PocketNT 环境准备指引，说明该下什么、怎么让 AI 帮忙装软件 | — |
| `jobs` | 查看后台任务（下载/解压/安装）进度：百分比、速度、阶段、错误 | `id` |

#### `vm_windows_deploy` — 环境部署与下载

| `op` | `subop` | 说明 | 主要参数 |
|---|---|---|---|
| `deploy` | — | 部署到 PocketNT（后台任务，不阻塞）。`target`：`pntview` 把 `pntview.exe`+`pntwatch.exe` 放到 `手机存储/PocketNT/`；`7zip` 静默装 7-Zip ARM64；11 个编译器 `zig` / `go` / `rust` / `dotnet` / `java` / `node` / `python` / `bun` / `deno` / `llvm-mingw` / `msys2`；`browser`(PaleMoon)、`vlc`；`status` 看进度 | `target` |
| `apk` | `start` / `status` / `cancel` | 只下载 PocketNT APK（解析最新版，走 GitHub 加速站） | `threads`、`id` |
| `image` | `start` / `status` / `cancel` | 只下载 Windows 11 简体中文镜像（默认 32 线程） | `threads`、`id` |

#### `vm_windows_input` — 键鼠输入

| `op` | 说明 | 主要参数 |
|---|---|---|
| `tap` | 在 PocketNT 屏幕上点击（x/y 为 Windows 屏幕坐标，左上角 0,0），支持左右中键、双击、按住、组合修饰键 | `x`,`y`、`mouseButton`、`clickCount`、`holdMs`、`modifiers`、`btn` |
| `move` | 移动鼠标指针到 x/y | `x`,`y` |
| `wheel` | 在 x/y 处滚轮，`d` 正数向上负数向下（一格 120），`h` 横向滚轮 | `x`,`y`、`d`、`h` |
| `drag` | 从 `(fromX,fromY)` 拖到 `(toX,toY)` | `fromX`,`fromY`,`toX`,`toY`、`durationMs`(默认 300)、`mouseButton` |
| `key` | 按一个键或组合键：`Enter`/`Esc`/`Tab`/`Backspace`/`Delete`/`Space`/方向键/F1-F12/字母数字/ctrl/shift/alt/win，或数字虚拟键码；`direction`=`down`/`up` 只发按下或抬起 | `key`、`vk`、`modifiers`、`direction`、`down` |
| `text` | 往当前焦点窗口输入一段文字（Unicode 逐字发送），换行符拆成 Enter 键 | `text` |

#### `vm_windows_file` — 文件与压缩

| `op` | `subop` | 说明 | 主要参数 |
|---|---|---|---|
| `ls` | — | 列出 Windows 目录内容（如 `C:\Users\user` 或 `D:\`） | `path` |
| `read` | — | 读取文本文件（默认最多 256KB，可用 `offset`/`len` 分段） | `path`、`offset`、`len` |
| `write` | — | 写文本文件（覆盖写入） | `path`、`content` |
| `delete` | — | 删除文件或空目录（`D:\` 或 `C:\` 下） | `path` |
| `upload` | — | 把手机上的文件导入到 Windows 路径（如 `C:\Users\user\Desktop\a.txt`） | `local`、`remote` |
| `download` | — | 从 Windows 路径导出文件到手机本地（默认 `/tmp/pntview/` 下同名） | `remote`、`local` |
| `zip` | `zip` / `unzip` / `list` | 压缩、解压或列出 zip 内容。装了 7-Zip 时解压自动走 `7z.exe`，否则用系统 `tar.exe` | `src`、`dest`、`format` |

#### `vm_windows_proc` — 进程管理

| `op` | `subop` | 说明 | 主要参数 |
|---|---|---|---|
| `list` | — | 列出进程（PID、内存、启动时间），可按 `filter` 过滤 | `filter` |
| `kill` | — | 结束进程，给 `pid` 或 `name`（`name` 结束所有同名进程） | `pid`、`name` |
| `tree` | — | 父子进程树 `{pid,ppid,name,depth,children}`，`root` 只看某棵子树 | `root` |
| `run` | — | 启动程序或文件（ShellExecute + 文件关联），不等结束就返回 | `path`、`args`、`cwd`、`wait`、`timeout` |

#### `vm_windows_sys` — 系统、注册表、窗口、网络

| `op` | `subop` | 说明 | 主要参数 |
|---|---|---|---|
| `info` | `env` / `disks` / `net` / `uptime` | 全部环境变量 / 盘符容量剩余 / 主机名与 IPv4 IPv6 / 开机时长 | — |
| `clipboard` | `get` / `set` | 读写 Windows 剪贴板（UTF-16 文本） | `text` |
| `registry` | `read` / `write` / `enum` / `delete` | HKLM/HKCU/HKCR/HKU 下枚举与读写删键值，支持 `sz`/`expand_sz`/`dword`/`qword`/`binary`；不给 `name` 枚举该键下所有值 | `path`、`name`、`value`、`type` |
| `windows` | `list` / `move` / `top` / `show` / `close` / `title` / `msg` / `msglist` | 枚举顶层窗口（hwnd/pid/可见性/标题/类名/矩形）、移动、置顶、隐藏最小化最大化还原、WM_CLOSE 关闭、改标题、伪造窗口消息 | `hwnd`、`pid`、`x`,`y`,`w`,`h`、`on`、`mode`、`text`、`msg`、`wp`、`lp`、`post` |
| `net` | `tcp` / `udp` / `capture` | TCP/UDP 扩展连接表（带 pid 和进程名）；`capture` 是 HTTP 抓包代理（`start=1&port=8899` 启动，`op2=fetch` 读 500 条环形缓冲，`start=0` 停止；HTTPS 只记 CONNECT/SNI） | `port`、`start`、`op2` |
| `fs_watch` | `start` / `fetch` / `stop` | `ReadDirectoryChangesW` 监视目录变化（1000 条环形缓冲） | `dir`、`filter`、`subtree`、`op2`、`clear` |

#### `vm_windows_advanced` — 内存、注入、持久化与 Win32

| `op` | `subop` | 说明 | 主要参数 |
|---|---|---|---|
| `strings` | — | 在目标进程内存里搜字面串（ASCII 或 UTF-16LE），返回最多 200 个命中地址；`pid` 默认 pntview 自身 | `pattern`、`pid`、`enc`、`base` |
| `inject` | `modules` / `threads` / `read` / `write` / `alive` / `scan` / `pointerderef` / `dllinject` / `hookinfo` / `timehook` / `status` / `free` | 进程内存与注入工具箱：默认注入 shellcode（`VirtualAllocEx` + `WriteProcessMemory` + `QueueUserAPC`）；`scan` 支持 `mode=first\|filter\|reset`、`type=int8\|int16\|int32\|int64\|float\|double`、`cond=eq\|ne\|lt\|gt\|le\|ge`；`timehook` 支持 `addr=gtickfrozen&value=N` 或 `addr=0x...&data=<hex>` | `pid`（必填）、`tid`、`addr`、`size`、`data`、`shellcode`、`off`、`dll`、`mode`、`type`、`cond`、`value`、`base` |
| `persist` | `runlist` / `run` / `run-clear` / `ifeo` / `ifeo-clear` / `appinit` / `appinit-clear` / `hijack` | 自启动与持久化：列举/写入 Run 键、IFEO Debugger、AppInit_DLLs；`hijack` 返回代理 DLL 模板 | `name`、`cmd`、`hive`、`exe`、`debugger`、`dll`、`target` |
| `spoof` | `apply` / `off` / `restore` / `status` | 隐藏手机环境：19 处注册表值伪装成 Dell OptiPlex 7090，机器名随机 DESKTOP-D+四位数字；`apply` 创建 `D:\PocketNT\.spoo` 开关并备份原值到 `.spoo.bak`，每次 pntview.exe 启动自动执行 | `op` |
| `api` | `probe` / `list` / `call` | 在 pntview 进程内直调 Win32 DLL 导出：`probe` 只解析地址（安全），`list` 列导出（可按 `prefix` 过滤，最多 300），`call` 真正调用（最多 8 个 `int`/`long`/`hex`/`str`/`buf`/`bool` 参数，返回 64 位 `ret`）。无 SEH 保护，坏指针会让 pntview 崩溃（看门狗会重启） | `dll`、`func`、`args`、`prefix` |
| `uninstall` | `list` / `scan` / `delete` / `uninstall` | Geek/RID 式卸载器：列举已装程序、扫描残留文件与注册表、删单条残留、静默卸载（`QuietUninstallString` > `UninstallString + /S` > `msiexec /x /qn`，不可逆，先与用户确认） | `id`、`target` |

## 面板

「虚拟机桥」面板分 AndVM Android 和 PocketNT Windows 两段，中英双语，实时显示连接状态、权限、地址和局域网开关，提供地址输入、保存、刷新、复制局域网观看链接。

- DSH Go 原生面板（`dshGo`）
- DSH 本体 Web 设置页（`settings.section`，`lib/client.js`）

局域网链接带每次插件启动生成的随机密钥，不落盘。

## 跨机控制（可选：电脑 DSH → 手机虚拟机）

默认不需要。想让电脑上的 DSH 接管手机里的虚拟机时再用：

| 端 | 手机上怎么开 | 电脑上填什么 |
|---|---|---|
| AndVM Android | 设置 → 调试 → 启用 ADB 无线调试，调试页显示 `IP:端口`（重启会变） | `vm_android_device(op="connect", addr="192.168.1.36:38881")` 或面板 Android 地址框 |
| PocketNT Windows | `pntview.conf` 里 `host=0.0.0.0`（新版默认），端口 8590 | `vm_windows_manage(op="config", host="0.0.0.0", remote_host="192.168.1.36")` 或面板 Windows 地址框 |

电脑上的 DSH 装同一版插件，把上面两个地址填进去。所有 `vm_*` 工具都接受 `device` 参数（名字、端口或 `IP:端口`）指定目标，多机批量用 `vm_android_batch`。

`vm_windows_config` 的两个 host 参数区别：

- `host`：写进 `D:\PocketNT\pntview.conf`，决定 `pntview.exe` 监听哪个网卡（默认 `0.0.0.0`，可写指定网卡 IP）。
- `remote_host`：写进插件状态，决定插件连哪个地址（同机 `127.0.0.1`，跨机填手机局域网 IP；也可用环境变量 `VMBRIDGE_WIN_HOST` 覆盖）。

## 局域网观看

面板点「复制局域网观看链接」，拿到带密钥的 URL，同一局域网的浏览器打开。Windows 服务监听 `0.0.0.0:8591`（占用顺延），Android 监听 `0.0.0.0:8592`，密钥每次启动随机生成不落盘。

观看页支持帧率 5–30、画质 30/50/70/90、分辨率 640 / 960 / 1280 / 原始，缩放（减号、加号、适应、双击 2 倍）后点击坐标自动反算；完整鼠标键盘，底栏可收起。只放行白名单路径，不暴露 `pntview` 本地密钥。

## 排障

| 症状 | 处理 |
|---|---|
| 连不上 `127.0.0.1:NNNNN` | AndVM 重启后端口变了，抄调试页新端口填进面板，或让 AI 扫描 |
| `unauthorized` | 虚拟机画面点「允许 USB 调试」，勾一律允许 |
| `offline` | AndVM 里把启用 ADB 关掉再开 |
| root：非 root | Magisk → 超级用户 → 给 Shell 授权 |
| 截图失败 | 确认 adb 在线且 guest 的 `screencap -p` 能出 PNG |
| Windows 未连接 | `vm_windows_manage(op="revive")`；心跳停了等 `pntwatch.exe` 拉起 |
| 改完代码没生效 | 设置 → 引擎 → 重启引擎（运行中的引擎缓存旧模块） |
| 下载卡住 / 想看进度 | 对 AI 说「AndVM 下载到哪了」「PocketNT 镜像下载好了吗」，它用 `subop="status"` 查 |
| 要中断下载 | 对 AI 说「取消 AndVM 下载」「取消 Windows 镜像下载」，它用 `subop="cancel"` 并清理未完成分片 |

## 源码结构

| 路径 | 作用 |
|---|---|
| `lib/index.js` | 面板装配、Web 路由、局域网代理启动 |
| `lib/compact.js` | 71 → 18 工具合并层 |
| `lib/android.js` | Android 工具与 adb fork-server 链路 |
| `lib/android_install.js` / `android_worker.mjs` | AndVM 与 Android 17 分片下载 |
| `lib/android_panel.js` / `android_lan.js` | Android 面板与局域网观看 |
| `lib/windows.js` / `compile.js` / `lan.js` | Windows 工具、持久编译、投屏代理 |
| `lib/img.js` | 宿主端 PNG 解码 / 缩小 / PNG 与 JPEG 编码 |
| `lib/paths.js` / `state.js` | 路径解析与共享状态迁移 |
| `test/` | `node --test` 单元测试 |
| `assets/` | `pntview.exe`、`pntwatch.exe`、7-Zip ARM64 |

## License

MIT

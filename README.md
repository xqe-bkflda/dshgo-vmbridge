# dshgo-vmbridge · 虚拟机桥

![version](https://img.shields.io/badge/version-v2.8.2-blueviolet.svg)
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

原来 71 个细粒度工具按功能合成 18 个，每个用 `op` 选具体操作，模型上下文占用降一大截，能力一个没少。

### Android（8 个）

| 工具 | op | 说明 |
|---|---|---|
| `vm_android_shell` | — | 任意 sh 命令，默认 `su root`，su 不通退回普通 shell |
| `vm_android_device` | `status` `devices` `connect` `lan` | adb 状态、设备注册表、连地址、Android 局域网观看 |
| `vm_android_screen` | `screen` `ui` `shots` `current` `activity` | 编号元素树、原始节点、连续截图、前台 App、Activity 栈顶 |
| `vm_android_input` | `tap` `click` `swipe` `key` `text` | 编号/坐标/文字点击、直线与折线滑动、系统键、输入文字 |
| `vm_android_app` | `list` `start` `install` `uninstall` `info` | 列应用、启动、装 APK、卸载、查版本路径大小 |
| `vm_android_file` | `pull` `push` | 虚拟机与本机互传文件 |
| `vm_android_batch` | `install` `tap` `screenshot` `shell` | 多机批量装包、点击、截图、跑 shell |
| `vm_android_install` | `andvm` `android17` | 后台多线程下载 AndVM APK 与 Android 17 镜像 |

```js
vm_android_device(op="status")
vm_android_screen(op="screen")          // 带编号的元素树
vm_android_input(op="tap", id=3)        // 点编号 3
vm_android_input(op="text", text="你好")
vm_android_shell(sh="dumpsys battery | grep level")
```

截图走 `adb -s <serial> exec-out screencap -p`，PNG 二进制直回本机，不在 guest 落文件；截图工具传 `scale` / `format` / `quality` 可在宿主端缩小或转 JPEG（零依赖，`node:zlib`）。

### Windows（10 个）

| 工具 | op | 说明 |
|---|---|---|
| `vm_windows_exec` | — | 无窗口 cmd 执行 |
| `vm_windows_snap` | — | 抓一帧 JPEG 屏幕截图，可选尺寸画质 |
| `vm_windows_compile` | — | 持久后台编译（zig/go/rust/dotnet/java/bun 等 11 个工具链） |
| `vm_windows_manage` | `status` `revive` `log` `config` `lan` `lan_key` `help` `jobs` | 投屏状态、保活、日志、配置、局域网、后台任务 |
| `vm_windows_deploy` | `deploy` `apk` `image` | 部署 pntview、下载 PocketNT APK 与 Windows 11 镜像 |
| `vm_windows_input` | `tap` `move` `wheel` `drag` `key` `text` | 鼠标点击移动滚轮拖动、组合键、Unicode 逐字输入 |
| `vm_windows_file` | `ls` `read` `write` `delete` `upload` `download` `zip` | 列目录、读写删、手机互传、压缩解压 |
| `vm_windows_proc` | `list` `kill` `tree` `run` | 进程列表、结束、父子进程树、启动程序 |
| `vm_windows_sys` | `info` `clipboard` `registry` `windows` `net` `fs_watch` | 系统信息与磁盘、剪贴板、注册表、窗口管理、连接表、目录监视 |
| `vm_windows_advanced` | `strings` `inject` `persist` `spoof` `api` `uninstall` | 进程内存与注入、自启动持久化、伪装环境、Win32 API 直调、卸载器 |

```js
vm_windows_manage(op="status")
vm_windows_snap()
vm_windows_input(op="tap", x=100, y=100)
vm_windows_exec(cmd="ver")
vm_windows_file(op="read", path="D:\\PocketNT\\pntview.conf")
```

带嵌套 `op` 的原工具（如 `vm_windows_config`、`vm_windows_registry`、`vm_windows_api`、`vm_windows_inject`）用 `subop` 传原工具自身的 `op`：

```js
vm_windows_sys(op="info", subop="disks")
vm_windows_sys(op="registry", subop="read", path="HKCU\\Environment")
vm_windows_advanced(op="api", subop="probe", dll="user32.dll", func="MessageBoxW")
```

### Windows 能力细节

- **进程注入与内存**（`op="inject"`）：枚举模块线程、读写内存、CE 式数值扫描、指针链解引用、shellcode 与 DLL 注入、hookinfo 读函数头、timehook 冻结时间或任意地址打补丁。
- **持久化与文件监视**（`op="persist"`、`op="fs_watch"`）：Run 键、IFEO Debugger、AppInit_DLLs、代理 DLL 模板；`ReadDirectoryChangesW` 监视目录变化。
- **隐藏手机环境**（`op="spoof"`）：把 19 处注册表值伪装成 Dell OptiPlex 7090，机器名随机 DESKTOP-D+四位数字；`D:\PocketNT\.spoo` 作开关，exe 启动自动执行，备份 `.spoo.bak` 可一键恢复。
- **Win32 API / 卸载**（`op="api"` / `op="uninstall"`）：probe / list / call 直调 DLL 导出；Geek 式卸载器列举、扫残留、删残留、静默卸载。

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

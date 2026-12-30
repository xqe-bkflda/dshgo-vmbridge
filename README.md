# dshgo-vmbridge · 虚拟机桥

一个插件同时控制两种虚拟机，统一面板 + 统一 `vm_android_*` / `vm_windows_*` 工具命名：

- **Android 虚拟机（AndVM）**：adb 链路，27 个 `vm_android_*` 工具（状态/端口注册/屏幕/UI 树/点击/输入/root shell/APK/文件/批量/Shot 截图）
- **PocketNT Windows 11 on Arm**：pntview HTTP 投屏链路，28 个 `vm_windows_*` 工具（状态/部署/截图/输入/命令/文件/进程/下载安装/局域网转发）

升级自旧版 `dshgo-vmbridge` 或 `dshgo-pntview` 时，`.state.json` 会自动迁移，adb 端口和 PocketNT 端口/密钥不丢。

<div align="center">
  <img src="assets/banner.png" alt="dshgo-vmbridge" width="100%">
</div>

<h1 align="center">dshgo-vmbridge</h1>

<p align="center">
  <b>让 AI 直接操控手机里的 Android 虚拟机</b><br>
  看屏幕 · 点按钮 · 敲键盘 · 跑 root shell · 装 APK · 截图
</p>

<p align="center">
  <a href="README_EN.md">English</a>
  ·
  <a href="#quickstart">快速开始</a>
  ·
  <a href="#tools">工具清单</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/license-MIT-yellow.svg" alt="license">
  <img src="https://img.shields.io/badge/version-v2.0.0-blueviolet.svg" alt="version">
  <img src="https://img.shields.io/badge/platform-DSH%20Go%20%7C%20Android-2ea44f.svg" alt="platform">
  <img src="https://img.shields.io/badge/tools-27-orange.svg" alt="tools">
</p>

> [DSH Go](https://github.com/xqe-bkflda) 的**手机端本地插件**（不是 Cordis 插件，也不是桌面端插件）。
> 手机本身没 root —— 靠 [AndVM](https://andvm.cn/app) 开一台带 Magisk root 的 Android 12，插件跑在 DSH 的 proot Ubuntu 里，用 `adb` 驱动它，把能力注册成 AI 能直接调用的工具。

![Shot 在 AndVM 里截出的 Android 12 抽屉页](screenshot.png)

---

## 目录

- [它是什么](#overview)
- [核心能力](#features)
- [工作原理](#how)
- [快速开始](#quickstart)
- [环境准备](#prepare)
  - [1. AndVM 虚拟机](#prepare-andvm)
  - [2. Magisk root](#prepare-magisk)
  - [3. Shot.apk（截图必装）](#prepare-shot)
- [安装插件](#install)
- [工具清单](#tools)
  - [批量工具](#batch)
- [排障](#troubleshoot)
- [源码结构](#structure)
- [License](#license)

---

<a id="overview"></a>

## 它是什么

一句话：**给 AI 一双"手"和一双"眼睛"，去操作你手机里的一台 Android 虚拟机。**

AI 模型通过 `vm_android_*` 工具发指令，插件在 DSH 的 proot Ubuntu 里用 `adb` 把指令送到 AndVM 里的 Android 12。于是 AI 能自己看界面、点按钮、打字、装应用、跑 root 命令、截图 —— 全程不用你手动碰手机。

典型用途：让 AI 帮你操作某个 App、批量在多台虚拟机里做同一件事、自动化重复点击、跑需要 root 的调试命令。

<a id="features"></a>

## 核心能力

| 能力 | 说明 |
|---|---|
| 🖥️ **看屏幕** | `vm_android_screen` 返回带编号的元素列表，`vm_android_screenshot` 存真图 |
| 👆 **点/滑/输入** | 按编号、坐标或文字点击；直线/折线滑动；打字与系统键 |
| 📦 **管应用** | 列出、启动、安装、卸载、查信息 |
| 🌱 **root shell** | `vm_android_shell` 默认走 `su -c`，su 不通自动退回普通 shell |
| 📸 **截图** | 用无障碍 `takeScreenshot` 绕过 AndVM 的 gralloc 缺陷 |
| 🤖 **多实例 + 批量** | 同时连多台 AndVM，一条命令并发操作全部 |

> **v2.0.0 更新**：兼容 DSH 0.3.0（`engines.dsh` 放宽到 `>=0.2.1-rc.2 <1.0.0-0`，保留 0.2.x 兼容）。
> **v1.1 更新**：多虚拟机（命名端点 / 默认设备）+ 4 个批量工具 + 面板管理端点 + 截图防冲突。单台用户行为完全不变。

<a id="how"></a>

## 工作原理

```
AI 模型
  │  调用 vm_android_* 工具（device=<名字/端口> 指定目标；批量工具一次操作全部）
  ▼
local-vmbridge 插件（DSH Go 的 proot Ubuntu）
  │  设备注册表 .state.json：devices[] + active（最后使用的）
  │  adb fork-server 127.0.0.1:5037
  ├── 127.0.0.1:<端口A> ─┐
  ├── 127.0.0.1:<端口B> ─┼── 可同时连多台 AndVM 实例
  └── 127.0.0.1:<端口C> ─┘   ← 每次重启 AndVM 端口都会变
         │
 每台 AndVM 里的 Android 12（Magisk root）
  ├── Shot.apk  ← 无障碍截图，每台都要装；截图串行 + 唯一文件名，互不冲突
  └── 被 AI 操作的各种 App
```

**多实例**：面板里能注册多个命名端口，设默认、移除、扫描；`vm_android_connect_adb(name=...)` 也能注册。
所有单个工具都接受可选 `device`（名字 / 端口 / serial）：只有一台时不填就能用，行为跟以前一样；
多台时默认操控**最后使用的那台**，返回里会列出可选端口。批量工具一次并发操作多台。

---

<a id="quickstart"></a>

## 快速开始

已经装好 AndVM + Magisk + 插件的话，三步就能动起来：

```text
1. vm_android_connect_adb(port=40777, name="整机1")   # 填 AndVM 调试页显示的端口
2. vm_android_shot_setup(device="整机1")              # 每台装一次截图 App
3. vm_android_screen(device="整机1")                  # 看当前屏幕（带编号的元素列表）
```

只有一台虚拟机时全程**不用带 `device`**。
紧接着可以用 `vm_android_tap(id=3)` 点第 3 个元素 —— 操作完会自动重读屏幕，不用再调 `vm_android_screen`。

<details>
<summary>多实例示例（展开）</summary>

```text
1. vm_android_connect_adb(port=40777, name="整机1")   # 注册一台
2. vm_android_connect_adb(port=56103, name="整机2")   # 再注册一台
3. vm_android_devices()                              # 看注册了几台、哪台是默认
4. vm_android_status(device="整机1")                 # 确认 state=device、root=true
5. vm_android_shot_setup(device="整机1")             # 每台都装一次截图 App
6. vm_android_screen(device="整机1")                 # 看屏幕
```

`vm_android_connect_adb` 填法：

| 参数 | 例子 | 说明 |
|---|---|---|
| `port` / `addr` | `40777` / `127.0.0.1:40777` | 端口自动补 `127.0.0.1:` |
| `name` | `整机1` | 给端点起名，之后 `device=整机1` 操控它 |
| `scan` | `true` | 自动扫 32768–60999 找在听的 adb，把找到的都注册进来 |

面板里也能加端口、改名、设默认、移除、扫描，跟工具共用同一份注册表。

</details>

---

<a id="prepare"></a>

## 环境准备

三项都是**必需品**：AndVM 提供虚拟机，Magisk 提供 root，Shot.apk 提供截图。

<a id="prepare-andvm"></a>

### 1. AndVM 虚拟机

- 下载并安装 [AndVM](https://andvm.cn/app)（包名 `com.lerist.andvm`），创建并启动一台虚拟机
- 在虚拟机里打开 **配置 → 调试 → 启用 ADB**
- 记下调试页显示的「**本机地址 127.0.0.1:NNNNN**」—— 这个端口**每次重启虚拟机都会变**

![一台启动好的 AndVM 桌面](docs/vm-desktop.jpg)

> 没有 AndVM 就用不了：插件只负责驱动，不提供虚拟机。

<a id="prepare-magisk"></a>

### 2. Magisk root（给虚拟机提权）

插件的 root shell、`su`、无障碍设置都要虚拟机里有 root。用 **Magisk（面具）** 给 AndVM 里的 Android 提权：

- 官方仓库：[github.com/topjohnwu/Magisk](https://github.com/topjohnwu/Magisk)（包名 `com.topjohnwu.magisk`）—— 只从官方 GitHub 页面下载，别装来路不明的包
- 装好打开 Magisk → 首页，确认 **Zygisk 启用、Ramdisks 是**，版本号对得上（下图 31.1 / 31100）
- Magisk → 超级用户 → 给「**Shell**」授权，不然 `vm_android_shell` 的 root 命令会失败

![Magisk 装机状态](docs/magisk-installed.jpg)

<a id="prepare-shot"></a>

### 3. Shot.apk（截图用，虚拟机里必装）

**为什么需要**：AndVM 里 `gralloc mapper` 没注册（`/vendor/etc/vintf/manifest.xml` 是只读空挂载，改不了），
`screencap` 无论 shell 还是 root 都直接 `gralloc-mapper is missing` + `Aborted`，产出 0 字节文件。
`/dev/graphics/`、`/dev/fb*` 都不存在，`LD_PRELOAD` 换 libc++ 会被 linkage namespace 拒绝。
唯一可行的路是应用内 `AccessibilityService.takeScreenshot()`（API 30+），于是写了个 17 KB 的 Shot App 专门干这事。

**安装**（二选一）：

```bash
# A. 让插件自己装（推荐）：push → pm install → 启用无障碍 → 自检出图
vm_android_shot_setup(reinstall=true)

# B. 手动
adb -s 127.0.0.1:<端口> install -r -g Shot.apk
adb -s 127.0.0.1:<端口> shell "su -c 'settings put secure enabled_accessibility_services com.dsh.shot/com.dsh.shot.ShotService; settings put secure accessibility_enabled 1'"
```

装完去虚拟机 **设置 → 无障碍 → Shot** 确认是「已开启」。`Shot.apk` 在仓库根目录，插件目录里也带了一份。

![Shot 无障碍已连接](docs/shot-enabled.jpg)

---

<a id="install"></a>

## 安装插件

```bash
# 1. 放进 dsh-go 插件目录
cp -r dshgo-vmbridge "$DSH_HOME/dsh-go/plugins/local-vmbridge"

# 2. 装进 DSH profile
dsh plugin --profile web add "$DSH_HOME/dsh-go/plugins/local-vmbridge"

# 3. 重启引擎（App → 设置 → 引擎 → 重启）
```

也可以把本目录软链到 `$DSH_HOME/dsh-go/plugins/local-vmbridge` 再执行第 2 步。
装好后会话里会出现「**虚拟机桥**」面板，功能页也能找到。

> 不想手动？仓库根目录有 `install.sh`，一行装好：
> `curl -fsSL https://raw.githubusercontent.com/xqe-bkflda/dshgo-vmbridge/main/install.sh | sh`

---

<a id="tools"></a>

## 工具清单（27 个）

所有**单个设备**工具都有可选 `device` 参数（名字 / 端口 / serial）。
一台设备省略即可；多台设备省略 = 最后使用的那台，返回里 `hint` 会列出可选端口。批量工具见[下一节](#batch)。

| 分类 | 工具 | 作用 |
|---|---|---|
| 🔌 连接 | `vm_android_status` | adb 状态：端口、device/offline/unauthorized、系统版本、su root；上手先调它 |
| 🔌 连接 | `vm_android_devices` | 列出所有已注册端点、在线状态、哪台是默认 |
| 🔌 连接 | `vm_android_connect_adb` | 注册并连接端点，可给 `name`；`scan=true` 自动扫端口 |
| 👀 观察 | `vm_android_screen` | **主观察工具**，带编号的元素列表，`[3]` 这样的编号直接给 `vm_android_tap` |
| 👀 观察 | `vm_android_ui` | 原始 UI 节点，要结构化数据时用 |
| 👀 观察 | `vm_android_screenshot` | 截图存到本机，返回宽高和字节数 |
| 👀 观察 | `vm_android_shots` | 连拍几张，看动画 / 加载 |
| 👀 观察 | `vm_android_current` | 当前前台 App / Activity |
| 👀 观察 | `vm_android_activity` | Activity 栈顶 |
| ✋ 操作 | `vm_android_tap` | 按编号或坐标点 |
| ✋ 操作 | `vm_android_click` | 按文字点，自动找可点父节点 |
| ✋ 操作 | `vm_android_swipe` | 直滑或折线（`points=[[x,y],…]`） |
| ✋ 操作 | `vm_android_key` | 系统键：back / home / recents / notifications / enter / power / 音量 |
| ✋ 操作 | `vm_android_text` | 往聚焦输入框打字，`submit=true` 顺带回车 |
| 📦 App | `vm_android_apps` | 列已装应用，可按关键字过滤 |
| 📦 App | `vm_android_start` | 启动 App，可选 activity |
| 📦 App | `vm_android_install_apk` | 装本机 APK：push → `pm install -r -g -d` → 差集反查包名 |
| 📦 App | `vm_android_uninstall_apk` | 卸载，系统应用自动退到 `--user 0` |
| 📦 App | `vm_android_apk_info` | 路径、大小、版本、安装时间 |
| 🌱 Shell / 文件 | `vm_android_shell` | 跑命令，默认 `su -c` root，su 不通自动退回普通 shell |
| 🌱 Shell / 文件 | `vm_android_file_push` / `vm_android_file_pull` | 推 / 拉文件 |
| 📸 截图 | `vm_android_shot_setup` | 装 / 修 Shot：装 APK、启用无障碍、自检出图 |

> `vm_android_tap` / `vm_android_click` / `vm_android_swipe` / `vm_android_key` / `vm_android_text` / `vm_android_start` 执行完都会**自动重读屏幕**，返回新的 `screen`，不用再调一次 `vm_android_screen`。

<a id="batch"></a>

### 批量工具（同时操控多台实例）

四个 `vm_android_batch_*` 工具并发操作多台虚拟机，每台单独汇总结果，一台失败不影响其他台。
`devices` 是 JSON 数组字符串（名字或端口），不填 = 全部已注册设备。

| 工具 | 作用 |
|---|---|
| `vm_android_batch_install(local, devices?, grant?, launch?)` | 批量给多台装同一个本机 APK |
| `vm_android_batch_tap(x, y, devices?)` 或 `vm_android_batch_tap(text, devices?)` | 同时点多台上的同一坐标，或各自按文字找按钮点 |
| `vm_android_batch_screenshot(dir?, devices?)` | 同时截多台，各自存成 `shot-<serial>.png`，不会互相覆盖 |
| `vm_android_batch_shell(sh, devices?, su?)` | 同时在多台跑同一条命令，逐台汇总输出 |

```bash
# 给全部已注册设备装 APK
vm_android_batch_install(local="/sdcard/Download/app.apk")

# 同时点三台上的「确认」按钮
vm_android_batch_tap(text="确认", devices='["整机1","整机2","整机3"]')

# 同时截三台，图片分别存到 batch-shots/shot-127_0_0_1_56103.png 等
vm_android_batch_screenshot()

# 同时查所有设备的电量
vm_android_batch_shell(sh="dumpsys battery | grep level")
```

**截图为什么不冲突**

- **插件侧**：每次截图用 `shot-<serial>-<时间戳>-<随机数>.png` 唯一路径，多设备 / 连拍 / 并发互不覆盖；截完即从 guest 删掉。
- **APK 侧**：`ShotService` 里 `takeScreenshot` 加了全局串行锁 —— Android 一次只容许一个截图请求，并发会互相挤掉；现在请求排队执行。`ShotReceiver` 没给路径时也改用唯一文件名。
- 每台虚拟机各装一份 Shot.apk，实例之间本来隔离；上面的锁解决的是**同一台内**并发请求的冲突。

---

<a id="troubleshoot"></a>

## 排障

| 症状 | 处理 |
|---|---|
| 连不上 `127.0.0.1:NNNNN` | AndVM 重启后端口变了。去调试页抄新端口，或 `vm_android_connect_adb(scan=true)` |
| `unauthorized` | 在虚拟机画面点「允许 USB 调试」，勾「一律允许」 |
| `offline` | AndVM 里把「启用 ADB」关掉再开；端口可能变 |
| `root: false` | Magisk → 超级用户 → 给「Shell」授权 |
| 截图失败：无障碍没连上 | `vm_android_shot_setup(device=..., reinstall=true)`；还不行去 设置 → 无障碍 手动开 Shot |
| 等不到截图 | 无障碍被系统回收了（`am force-stop` 会杀掉），`vm_android_shot_setup(device=...)` 重新拉起 |
| 找不到设备 | `vm_android_devices()` 看已注册列表；名字 / 端口 / serial 都能给 `device` |
| 工具列表里没有 `vm_android_*` | `dsh plugin --profile web list` 看有没有 `local-vmbridge`，然后重启引擎 |

<details>
<summary>已知取舍（展开）</summary>

- 截图慢：无障碍 `takeScreenshot` 一次 3–6 秒，但 `screencap` 在这台虚拟机里根本不工作
- 截图带状态栏：`takeScreenshot` 拿到的是整屏
- 无障碍与 `am force-stop` 互斥：force-stop `com.dsh.shot` 之后要重新启用
- 只测过 AndVM：`127.0.0.1:PORT` 是 AndVM 调试页给的形态，别的模拟器改 `addr` 也许能连，没测过

</details>

---

<a id="structure"></a>

## 源码结构

```
dshgo-vmbridge/
├── README.md / README_EN.md   # 中英文说明
├── assets/banner.png          # 顶部横幅
├── install.sh                 # 一行安装脚本
├── CONTRIBUTING.md
├── screenshot.png             # vm_android_screenshot 实际输出（示例图）
├── docs/                      # 截图：AndVM 桌面、Magisk、Shot 无障碍
│   ├── vm-desktop.jpg
│   ├── magisk-installed.jpg
│   └── shot-enabled.jpg
├── package.json               # dshGo 清单：面板 + 工具
├── cordis.patch.yml           # cordis 注入声明
├── Shot.apk                   # 虚拟机截图 App，直接装
├── lib/
│   └── index.js               # 插件主文件：27 个工具（含 4 个批量）+ 面板
└── app/                       # Shot App 源码
    ├── AndroidManifest.xml
    ├── build.sh               # aarch64 上可用的构建脚本
    ├── res/
    │   ├── values/strings.xml
    │   └── xml/shot_a11y.xml
    └── src/com/dsh/shot/
        ├── Main.java           # 极简界面 + Activity 触发入口
        ├── ShotReceiver.java   # 广播触发入口
        └── ShotService.java    # takeScreenshot 出图
```

<details>
<summary>在手机上重新编译 Shot.apk（展开）</summary>

```bash
cd app && bash build.sh
# → Shot.apk
```

`build.sh` 的注释里记了 aarch64 上踩过的坑：必须用系统 `/usr/bin/aapt2`（SDK 里那个是 x86-64），
`-I` 指 `/usr/share/android-framework-res/framework-res.apk`（不是 `android.jar`），
`d8` / `apksigner` 用 `java -jar` 跑。

</details>

---

<a id="license"></a>

## License

[MIT](LICENSE)

---

## PocketNT Windows 工具（`vm_windows_*`，28 个）

| 类别 | 工具 |
|---|---|
| 状态与部署 | `vm_windows_status`, `vm_windows_revive`, `vm_windows_deploy`, `vm_windows_help`, `vm_windows_jobs`, `vm_windows_apk`, `vm_windows_image` |
| 屏幕与输入 | `vm_windows_snap`, `vm_windows_tap`, `vm_windows_move`, `vm_windows_wheel`, `vm_windows_drag`, `vm_windows_key`, `vm_windows_text` |
| 命令与进程 | `vm_windows_exec`, `vm_windows_run`, `vm_windows_proc`, `vm_windows_log` |
| 文件 | `vm_windows_ls`, `vm_windows_read`, `vm_windows_write`, `vm_windows_delete`, `vm_windows_upload`, `vm_windows_download`, `vm_windows_zip` |
| 配置与网络 | `vm_windows_config`, `vm_windows_lan`, `vm_windows_lan_key` |

## 安装

```bash
dsh plugin --profile web add dshgo-vmbridge
```

或者curl：

```bash
curl -fsSL https://raw.githubusercontent.com/xqe-bkflda/dshgo-vmbridge/main/install.sh | sh
```

装完重启引擎，打开「虚拟机桥 · 完全体」面板：上半是 Android adb 设备列表，下半是 PocketNT Windows 状态与端口/局域网转发。

---

## Android 一键安装（v2.0.0 新增）

| 工具 | 说明 |
|---|---|
| `vm_android_install_andvm(op?, id?, threads?, destDir?)` | 后台下载 AndVM（Android 虚拟机）APK；从 andvm.cn/app 动态解析最新版，线程上限 32，默认存 `/sdcard/Download/DSH-Go` |
| `vm_android_install_android17(op?, id?, threads?, destDir?)` | 后台下载 Android 17 系统镜像（AndVM-Lite-Android17-arm64）；线程上限 64，默认存 `/sdcard/Download/DSH-Go` |

`op=start` 启动，`op=status` 查看进度（百分比/速度/线程/路径），`op=cancel` 中断并清理未完成分片。下载走独立后台 worker，不阻塞主进程。

## 局域网转发（v2.0.0 新增）

- Android 局域网：`vm_android_lan` 模块把在线 adb 设备转发到 `0.0.0.0:8592`，带随机密钥；浏览器打开 `/?k=<密钥>` 可看 MJPEG 画面并点击 Home/Back/Recents/输入文字，`/adb` 可转发原始 adb 端口。
- Windows 局域网：`vm_windows_lan` 转发 pntview 到 `0.0.0.0:8591`，同样密钥保护。
- 两个链接都可在「虚拟机桥」面板一键复制。

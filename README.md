<div align="center">
  <img src="assets/banner.png" alt="dshgo-vmbridge" width="100%">
</div>

<p align="right">
  <a href="README_EN.md">English</a> · <b>中文</b>
</p>

<p align="center">
[![Plugin](https://img.shields.io/badge/DSH--Go%20plugin-2A3B52?style=flat-square&logo=github&logoColor=white)](https://github.com/xqe-bkflda/dsh-go-market)
  [![License](https://img.shields.io/badge/license-MIT-3DDC84?style=flat-square)](LICENSE)
  [![Stars](https://img.shields.io/github/stars/xqe-bkflda/dshgo-vmbridge?style=flat-square&color=8FA5BA)](https://github.com/xqe-bkflda/dshgo-vmbridge/stargazers)
</p>

### **一行安装**

```bash
curl -fsSL https://raw.githubusercontent.com/xqe-bkflda/dshgo-vmbridge/main/install.sh | sh
```

# dshgo-vmbridge

**DSH Go 手机端插件** · 让 AI 直接操控 [AndVM](https://andvm.cn/app) 里的 Android 虚拟机：看屏幕、点按钮、敲键盘、跑 root shell、装 APK、截图。

> [DSH Go](https://github.com/xqe-bkflda) 的本地插件（**不是** Cordis 插件，也不是桌面端插件）。手机本身没 root，靠 AndVM 开一台带 Magisk root 的 Android 12；插件跑在 DSH 的 proot Ubuntu 里，用 `adb` 驱动它，把能力注册成 AI 能直接调用的工具。

![Shot 在 AndVM 里截出的 Android 12 抽屉页](screenshot.png)

---

## 工作原理

```
AI 模型
  │ 调用 vm_* 工具
local-vmbridge 插件（DSH Go 的 proot Ubuntu）
  │ adb fork-server 127.0.0.1:5037
127.0.0.1:<AndVM 调试端口>   ← 每次重启 AndVM 都会变
  │
AndVM 里的 Android 12（Magisk root）
  ├── Shot.apk   ← 无障碍截图，虚拟机里必须装
  └── 被 AI 操作的各种 App
```

---

## 一、准备环境

### 1. AndVM 虚拟机

- 下载并安装 [AndVM](https://andvm.cn/app)（包名 `com.lerist.andvm`），创建并启动一台虚拟机
- 在虚拟机里打开 **配置 → 调试 → 启用 ADB**
- 记下调试页显示的「**本机地址 127.0.0.1:NNNNN**」——这个端口**每次重启虚拟机都会变**

没有 AndVM 就用不了：插件只负责驱动，不提供虚拟机。

### 2. Shot.apk（截图用，虚拟机里必装）

**为什么需要**：AndVM 里 `gralloc mapper` 没注册（`/vendor/etc/vintf/manifest.xml` 是只读空挂载，改不了），
`screencap` 无论 shell 还是 root 都直接 `gralloc-mapper is missing` + `Aborted`，产出 0 字节文件。
`/dev/graphics/`、`/dev/fb*` 都不存在，`LD_PRELOAD` 换 libc++ 会被 linkage namespace 拒绝。
唯一可行的路是应用内 `AccessibilityService.takeScreenshot()`（API 30+），于是写了个 17KB 的 Shot App 专门干这事。

**安装**（二选一）：

```bash
# A. 让插件自己装（推荐）：push → pm install → 启用无障碍 → 自检出图
vm_shot_setup(reinstall=true)

# B. 手动
adb -s 127.0.0.1:<端口> install -r -g Shot.apk
adb -s 127.0.0.1:<端口> shell "su -c 'settings put secure enabled_accessibility_services com.dsh.shot/com.dsh.shot.ShotService; settings put secure accessibility_enabled 1'"
```

装完去虚拟机 **设置 → 无障碍 → Shot** 确认是「已开启」。`Shot.apk` 在仓库根目录，插件目录里也带了一份。

---

## 二、安装插件

用上面的「一行安装」最省事。手动安装：

```bash
# 1. 放进 dsh-go 插件目录
cp -r dshgo-vmbridge "$DSH_HOME/dsh-go/plugins/local-vmbridge"

# 2. 装进 DSH profile
dsh plugin --profile web add "$DSH_HOME/dsh-go/plugins/local-vmbridge"

# 3. 重启引擎（App → 设置 → 引擎 → 重启）
```

也可以把本目录软链到 `$DSH_HOME/dsh-go/plugins/local-vmbridge` 再执行第 2 步。装好后会话里会出现「**虚拟机桥**」面板，功能页也能找到。

---

## 三、第一次用

```
1. vm_connect_adb(port=40777)   # 填 AndVM 调试页的端口，只填数字也行
2. vm_status()                  # 确认 state=device、root=true
3. vm_shot_setup()              # 装/修截图 App，自检一次出图
4. vm_screen()                  # 看当前屏幕（带编号的元素列表）
```

`vm_connect_adb` 三种填法：

| 参数 | 例子 | 说明 |
|---|---|---|
| `port` | `40777` | 最省事，自动补 `127.0.0.1:` |
| `addr` | `127.0.0.1:40777` | 完整地址 |
| `scan` | `true` | 自动扫 32768–60999 找在听的 adb（约 60–90 秒），端口懒得抄时用 |

---

## 四、工具清单（22 个）

| 分类 | 工具 | 作用 |
|---|---|---|
| 连接 | `vm_status` | 端口、device/offline/unauthorized、系统版本、su root；上手先调它 |
| 连接 | `vm_connect_adb` | 设置 adb 地址并连接（`addr` / `host`+`port` / `scan`） |
| 观察 | `vm_screen` | **主观察工具**，带编号的元素列表，`[3]` 这样的编号直接给 `vm_tap` |
| 观察 | `vm_ui` | 原始 UI 节点，要结构化数据时用 |
| 观察 | `vm_screenshot` | 截图存到本机，返回宽高和字节数 |
| 观察 | `vm_shots` | 连拍几张，看动画/加载 |
| 观察 | `vm_current` | 当前前台 App / Activity |
| 观察 | `vm_activity` | Activity 栈顶 |
| 操作 | `vm_tap` | 按编号或坐标点 |
| 操作 | `vm_click` | 按文字点，自动找可点父节点 |
| 操作 | `vm_swipe` | 直滑或折线（`points=[[x,y],…]`） |
| 操作 | `vm_key` | 系统键：back / home / recents / notifications / enter / power / 音量 |
| 操作 | `vm_text` | 往聚焦输入框打字，`submit=true` 顺带回车 |
| App | `vm_apps` | 列已装应用，可按关键字过滤 |
| App | `vm_start` | 启动 App，可选 activity |
| App | `vm_install_apk` | 装本机 APK：push → `pm install -r -g -d` → 差集反查包名 |
| App | `vm_uninstall_apk` | 卸载，系统应用自动退到 `--user 0` |
| App | `vm_apk_info` | 路径、大小、版本、安装时间 |
| Shell / 文件 | `vm_shell` | 跑命令，默认 `su -c` root，su 不通自动退回普通 shell |
| Shell / 文件 | `vm_file_push` / `vm_file_pull` | 推 / 拉文件 |
| 截图 | `vm_shot_setup` | 装/修 Shot：装 APK、启用无障碍、自检出图 |

> `vm_tap` / `vm_click` / `vm_swipe` / `vm_key` / `vm_text` / `vm_start` 执行完都会**自动重读屏幕**，返回新的 `screen`，不用再调一次 `vm_screen`。

---

## 五、典型用法

```
你：看下虚拟机现在是什么界面
AI：vm_screen()
    → 屏幕 720x1600  com.android.launcher3/.QuickstepLauncher（via accessibility）
      [1] 搜索 可点 @360,164
      [2] 设置 可点 @494,334

你：打开设置，把 WLAN 关掉
AI：vm_tap(id=2)              → 设置页打开，附带新屏幕
    vm_click(text="网络和互联网")
    vm_screen()               → 看到 WLAN 那行是 [5]
    vm_tap(id=5)
    vm_click(text="关闭")
```

---

## 六、排障

| 症状 | 处理 |
|---|---|
| 连不上 `127.0.0.1:NNNNN` | AndVM 重启后端口变了。去调试页抄新端口，或 `vm_connect_adb(scan=true)` |
| `unauthorized` | 在虚拟机画面点「允许 USB 调试」，勾「一律允许」 |
| `offline` | AndVM 里把「启用 ADB」关掉再开；端口可能变 |
| `root: false` | Magisk → 超级用户 → 给「Shell」授权 |
| 截图失败：无障碍没连上 | `vm_shot_setup(reinstall=true)`；还不行去 设置→无障碍 手动开 Shot |
| 等不到截图 | 无障碍被系统回收了（`am force-stop` 会杀掉），`vm_shot_setup()` 重新拉起 |
| 工具列表里没有 `vm_*` | `dsh plugin --profile web list` 看有没有 `local-vmbridge`，然后重启引擎 |

**已知取舍**

- 截图慢：无障碍 `takeScreenshot` 一次 3–6 秒，但 `screencap` 在这台虚拟机里根本不工作
- 截图带状态栏：`takeScreenshot` 拿到的是整屏
- 无障碍与 `am force-stop` 互斥：force-stop `com.dsh.shot` 之后要重新启用
- 只测过 AndVM：`127.0.0.1:PORT` 是 AndVM 调试页给的形态，别的模拟器改 `addr` 也许能连，没测过

---

## 七、源码结构

```
dshgo-vmbridge/
├── README.md / README_EN.md   # 中英文说明
├── assets/banner.png          # 顶部横幅
├── install.sh                 # 一行安装脚本
├── CONTRIBUTING.md
├── screenshot.png             # vm_screenshot 实际输出（示例图）
├── package.json               # dshGo 清单：面板 + 工具
├── cordis.patch.yml           # cordis 注入声明
├── Shot.apk                   # 虚拟机截图 App，直接装
├── lib/
│   └── index.js               # 插件主文件：22 个工具 + 面板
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

### 在手机上重新编译 Shot.apk

```bash
cd app && bash build.sh
# → Shot.apk
```

`build.sh` 的注释里记了 aarch64 上踩过的坑：必须用系统 `/usr/bin/aapt2`（SDK 里那个是 x86-64），
`-I` 指 `/usr/share/android-framework-res/framework-res.apk`（不是 `android.jar`），
`d8` / `apksigner` 用 `java -jar` 跑。

---

## License

MIT

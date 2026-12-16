<div align="center">
  <img src="assets/banner.png" alt="dshgo-vmbridge" width="100%">
</div>

# dshgo-vmbridge

**DSH Go 手机端插件** · 让 AI 直接操控 [AndVM](https://andvm.cn/app) 里的 Android 虚拟机：看屏幕、点按钮、敲键盘、跑 root shell、装 APK、截图。

> [DSH Go](https://github.com/xqe-bkflda) 的本地插件（**不是** Cordis 插件，也不是桌面端插件）。手机本身没 root，靠 AndVM 开一台带 Magisk root 的 Android 12；插件跑在 DSH 的 proot Ubuntu 里，用 `adb` 驱动它，把能力注册成 AI 能直接调用的工具。

![Shot 在 AndVM 里截出的 Android 12 抽屉页](screenshot.png)

---

## 本次更新（v1.1 · 多实例）

- **多虚拟机**：端点注册表支持同时连多台 AndVM，用名字 / 端口 / serial 指定 `device`；单台时行为完全不变
- **批量工具**：新增 `vm_devices` + `vm_batch_install / tap / screenshot / shell`，一次操作所有实例，`vm_shot_setup` 也支持批量装
- **面板管理**：虚拟机桥面板可增删端点、改名、设默认、扫端口，跟工具共用注册表
- **截图防冲突**：每张图用 `shot-<serial>-<时间戳>-<随机>.png` 唯一路径，Shot.apk 内给 `takeScreenshot` 加串行锁，多实例 / 连拍 / 并发互不覆盖

---

## 工作原理

```
AI 模型
  │ 调用 vm_* 工具（device=<名字/端口> 指定目标；批量工具一次操作全部）
local-vmbridge 插件（DSH Go 的 proot Ubuntu）
  │ 设备注册表 .state.json：devices[] + active（最后使用的）
  │ adb fork-server 127.0.0.1:5037
  ├── 127.0.0.1:<端口A> ─┐
  ├── 127.0.0.1:<端口B> ─┼── 可同时连多台 AndVM 实例
  └── 127.0.0.1:<端口C> ─┘   ← 每次重启 AndVM 端口都会变
        │
每台 AndVM 里的 Android 12（Magisk root）
  ├── Shot.apk   ← 无障碍截图，每台都要装；截图串行 + 唯一文件名，互不冲突
  └── 被 AI 操作的各种 App
```

**多实例**：面板里能注册多个命名端口，设默认、移除、扫描；`vm_connect_adb(name=...)` 也能注册。
所有单个工具都接受可选 `device`（名字 / 端口 / serial）：只有一个设备时不填就能用，行为跟以前一样；
多个设备时默认操控**最后使用的那台**，并在返回里列出可选端口。批量工具一次并发操作多台。

---

## 一、准备环境

### 1. AndVM 虚拟机

- 下载并安装 [AndVM](https://andvm.cn/app)（包名 `com.lerist.andvm`），创建并启动一台虚拟机
- 在虚拟机里打开 **配置 → 调试 → 启用 ADB**
- 记下调试页显示的「**本机地址 127.0.0.1:NNNNN**」——这个端口**每次重启虚拟机都会变**

![一台启动好的 AndVM 桌面](docs/vm-desktop.jpg)

没有 AndVM 就用不了：插件只负责驱动，不提供虚拟机。

### 2. Magisk root（给虚拟机提权）

插件的 root shell、`su`、无障碍设置都要虚拟机里有 root。用 **Magisk（面具）** 给 AndVM 里的 Android 提权：

- 官方仓库：[github.com/topjohnwu/Magisk](https://github.com/topjohnwu/Magisk)（包名 `com.topjohnwu.magisk`）——只从官方 GitHub 页面下载，别装来路不明的包
- 装好打开 Magisk → 首页，确认 **Zygisk 启用、Ramdisks 是**，版本号对得上（下图 31.1 / 31100）
- Magisk → 超级用户 → 给「**Shell**」授权，不然 `vm_shell` 的 root 命令会失败

![Magisk 装机状态](docs/magisk-installed.jpg)

### 3. Shot.apk（截图用，虚拟机里必装）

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

![Shot 无障碍已连接](docs/shot-enabled.jpg)

---

## 二、安装插件

手动安装：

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
1. vm_connect_adb(port=40777, name="整机1")  # 填端口；name 可选，注册成命名端点
2. vm_connect_adb(port=56103, name="整机2")  # 再注册一台，就支持多实例了
3. vm_devices()                             # 看注册了几台、哪台是默认
4. vm_status(device="整机1")                # 指定设备确认 state=device、root=true
5. vm_shot_setup(device="整机1")            # 每台都装一次截图 App
6. vm_screen(device="整机1")                # 看当前屏幕（带编号的元素列表）
```

只有一台时全程不用带 `device`，跟老版本一模一样。

`vm_connect_adb` 填法：

| 参数 | 例子 | 说明 |
|---|---|---|
| `port` / `addr` | `40777` / `127.0.0.1:40777` | 端口自动补 `127.0.0.1:` |
| `name` | `整机1` | 给端点起名，之后 `device=整机1` 操控它 |
| `scan` | `true` | 自动扫 32768–60999 找在听的 adb，把找到的都注册进来 |

面板里也能加端口、改名、设默认、移除、扫描，跟工具共用同一份注册表。

---

## 四、工具清单（27 个）

所有**单个设备**工具都有可选 `device` 参数（名字 / 端口 / serial）。
一台设备：省略即可；多台设备：省略=最后使用的那台，返回里 `hint` 会列出可选端口。批量工具见下一节。

| 分类 | 工具 | 作用 |
|---|---|---|
| 连接 | `vm_status` | adb 状态：端口、device/offline/unauthorized、系统版本、su root；上手先调它 |
| 连接 | `vm_devices` | 列出所有已注册端点、在线状态、哪台是默认 |
| 连接 | `vm_connect_adb` | 注册并连接端点，可给 `name`；`scan=true` 自动扫端口 |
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

### 批量工具（同时操控多台实例）

四个 `vm_batch_*` 工具并发操作多台虚拟机，每台单独汇总结果，一台失败不影响其他台。
`devices` 是 JSON 数组字符串（名字或端口），不填=全部已注册设备。

| 工具 | 作用 |
|---|---|
| `vm_batch_install(local, devices?, grant?, launch?)` | 批量给多台装同一个本机 APK |
| `vm_batch_tap(x, y, devices?)` 或 `vm_batch_tap(text, devices?)` | 同时点多台上的同一坐标，或各自按文字找按钮点 |
| `vm_batch_screenshot(dir?, devices?)` | 同时截多台，各自存成 `shot-<serial>.png`，不会互相覆盖 |
| `vm_batch_shell(sh, devices?, su?)` | 同时在多台跑同一条命令，逐台汇总输出 |

```
# 给全部已注册设备装 APK
vm_batch_install(local="/sdcard/Download/app.apk")

# 同时点三台上的「确认」按钮
vm_batch_tap(text="确认", devices='["整机1","整机2","整机3"]')

# 同时截三台，图片分别存到 batch-shots/shot-127_0_0_1_56103.png 等
vm_batch_screenshot()

# 同时查所有设备的电量
vm_batch_shell(sh="dumpsys battery | grep level")
```

### 截图不冲突

- **插件侧**：每次截图用 `shot-<serial>-<时间戳>-<随机数>.png` 唯一路径，多设备/连拍/并发互不覆盖；截完即从 guest 删掉。
- **APK 侧**：`ShotService` 里 `takeScreenshot` 加了全局串行锁——Android 一次只容许一个截图请求，并发会互相挤掉；现在请求排队执行。`ShotReceiver` 没给路径时也改用唯一文件名。
- 每台虚拟机各装一份 Shot.apk，实例之间本来隔离；上面的锁解决的是**同一台内**并发请求的冲突。

---

## 五、排障

| 症状 | 处理 |
|---|---|
| 连不上 `127.0.0.1:NNNNN` | AndVM 重启后端口变了。去调试页抄新端口，或 `vm_connect_adb(scan=true)` |
| `unauthorized` | 在虚拟机画面点「允许 USB 调试」，勾「一律允许」 |
| `offline` | AndVM 里把「启用 ADB」关掉再开；端口可能变 |
| `root: false` | Magisk → 超级用户 → 给「Shell」授权 |
| 截图失败：无障碍没连上 | `vm_shot_setup(device=..., reinstall=true)`；还不行去 设置→无障碍 手动开 Shot |
| 等不到截图 | 无障碍被系统回收了（`am force-stop` 会杀掉），`vm_shot_setup(device=...)` 重新拉起 |
| 找不到设备 | `vm_devices()` 看已注册列表；名字/端口/serial 都能给 `device` |
| 工具列表里没有 `vm_*` | `dsh plugin --profile web list` 看有没有 `local-vmbridge`，然后重启引擎 |

**已知取舍**

- 截图慢：无障碍 `takeScreenshot` 一次 3–6 秒，但 `screencap` 在这台虚拟机里根本不工作
- 截图带状态栏：`takeScreenshot` 拿到的是整屏
- 无障碍与 `am force-stop` 互斥：force-stop `com.dsh.shot` 之后要重新启用
- 只测过 AndVM：`127.0.0.1:PORT` 是 AndVM 调试页给的形态，别的模拟器改 `addr` 也许能连，没测过

---

## 六、源码结构

```
dshgo-vmbridge/
├── README.md / README_EN.md   # 中英文说明
├── assets/banner.png          # 顶部横幅
├── install.sh                 # 一行安装脚本
├── CONTRIBUTING.md
├── screenshot.png             # vm_screenshot 实际输出（示例图）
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

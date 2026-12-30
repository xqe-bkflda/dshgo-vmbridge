# 构建 pntview.exe / pntwatch.exe

用 Zig 交叉编译到 ARM64 Windows（GNU 目标）：

```bash
cd assets
ZIG=/opt/python/lib/python3.12/site-packages/ziglang/zig

$ZIG c++ -std=c++20 \
  -target aarch64-windows-gnu \
  -O2 -s \
  -fno-exceptions -fno-rtti \
  -municode -Wl,--subsystem,windows \
  -o pntview.exe pntview.cpp \
  -lws2_32 -luser32 -lgdi32 -ladvapi32 -lshell32

$ZIG c++ -std=c++20 \
  -target aarch64-windows-gnu \
  -O2 -s \
  -fno-exceptions -fno-rtti \
  -municode -Wl,--subsystem,windows \
  -o pntwatch.exe pntwatch.cpp \
  -lkernel32 -lshell32
```

产物：

- `assets/pntview.exe`：AArch64 Windows GUI，默认监听 `127.0.0.1:8590`，无控制台窗口。
- `assets/pntwatch.exe`：AArch64 Windows GUI 看门狗，按 `pntview.conf.hb` 的修改时间判断卡死。

编译后执行 `pnt_deploy pntview`，把两个 exe 复制到 `/sdcard/PocketNT/`。

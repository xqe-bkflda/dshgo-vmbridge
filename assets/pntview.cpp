// pntview: a PocketNT guest program (ARM64 Windows) that captures the desktop with GDI and serves
// it over HTTP as Motion JPEG (multipart/x-mixed-replace), plus snapshots, remote input,
// keystroke auth, command execution and file operations.
//
// Build (zig, target aarch64-windows-gnu):
//   zig c++ -std=c++20 -target aarch64-windows-gnu -O2 -s -fno-exceptions -fno-rtti
//       -o pntview.exe pntview.cpp -lws2_32 -luser32 -lgdi32 -ladvapi32
//
// Run inside PocketNT (Explorer double-click or autostart via D:\PocketNT\startup).
// Config file (read at startup): pntview.conf next to the exe (the startup copy uses the parent
// folder, i.e. D:\PocketNT\pntview.conf):
//   port=8590
//   key=<32 hex chars; generated if missing>
//   fps=10
//   quality=60
//   maxwidth=960
// Overrides: argv [port] [fps] [quality] [maxwidth], env PNTVIEW_PORT/FPS/Q/MAXW.
// All endpoints except "/" need key: header X-Pnt-Key or query ?key=.

#define WIN32_LEAN_AND_MEAN
#define _CRT_SECURE_NO_WARNINGS
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <shellapi.h>
#include <shlobj.h>
#include <shobjidl.h>
#include <tlhelp32.h>
#include <psapi.h>

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cstdint>
#include <cstdarg>
#include <string>
#include <vector>
#include <map>
#include <algorithm>

#include "jpeg_encoder.h"

// ---- logging: a GUI program has no console, so lines go to a file next to the exe ----
static std::wstring exe_dir_w() {
    wchar_t path[MAX_PATH] = {};
    DWORD n = GetModuleFileNameW(nullptr, path, MAX_PATH);
    std::wstring s(path, n);
    size_t slash = s.find_last_of(L"\\/");
    return slash == std::wstring::npos ? std::wstring(L".") : s.substr(0, slash);
}

static std::wstring exe_dir_w();

static void pnt_log(const char *fmt, ...);

// ---- autostart ------------------------------------------------------------------------------
// Only the watchdog goes on autostart: pntview itself is started (and restarted) by
// pntwatch, so the user just has to run pntwatch.exe once. PocketNT 0.2.5+ runs the Run
// keys after the desktop is up; older shells use startup folders instead.
static bool run_value_matches(HKEY key, const wchar_t *name, const std::wstring &want) {
    wchar_t buf[2 * MAX_PATH] = {};
    DWORD bytes = sizeof buf, type = 0;
    if (RegQueryValueExW(key, name, nullptr, &type, reinterpret_cast<BYTE *>(buf), &bytes) != ERROR_SUCCESS) return false;
    if (type != REG_SZ && type != REG_EXPAND_SZ) return false;
    return _wcsicmp(buf, want.c_str()) == 0;
}

static void ensure_autostart() {
    std::wstring dir = exe_dir_w();
    std::wstring ldir = dir;
    for (auto &c : ldir) c = static_cast<wchar_t>(towlower(c));
    if (ldir.size() >= 8 && ldir.compare(ldir.size() - 8, 8, L"\\startup") == 0)
        dir = dir.substr(0, dir.size() - 8);
    HKEY key = nullptr;
    if (RegCreateKeyExW(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Run", 0,
                        nullptr, 0, KEY_QUERY_VALUE | KEY_SET_VALUE, nullptr, &key, nullptr) != ERROR_SUCCESS ||
        !key)
        return;
    // Older builds registered pntview itself; drop that so only the watchdog owns autostart.
    RegDeleteValueW(key, L"PocketNTView");
    std::wstring watch = dir + L"\\pntwatch.exe";
    if (GetFileAttributesW(watch.c_str()) != INVALID_FILE_ATTRIBUTES) {
        std::wstring wview = L"\"" + watch + L"\"";
        if (!run_value_matches(key, L"PocketNTWatch", wview)) {
            if (RegSetValueExW(key, L"PocketNTWatch", 0, REG_SZ,
                               reinterpret_cast<const BYTE *>(wview.c_str()),
                               static_cast<DWORD>((wview.size() + 1) * sizeof(wchar_t))) == ERROR_SUCCESS)
                pnt_log("autostart added: %S", watch.c_str());
        }
    }
    RegCloseKey(key);
}

static std::string w2u(const std::wstring &w) {
    if (w.empty()) return {};
    int n = WideCharToMultiByte(CP_UTF8, 0, w.c_str(), static_cast<int>(w.size()), nullptr, 0, nullptr, nullptr);
    std::string o(static_cast<size_t>(n > 0 ? n : 0), '\0');
    if (n > 0) WideCharToMultiByte(CP_UTF8, 0, w.c_str(), static_cast<int>(w.size()), o.data(), n, nullptr, nullptr);
    return o;
}

static std::wstring u2w(const std::string &s) {
    if (s.empty()) return {};
    int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), nullptr, 0);
    std::wstring o(static_cast<size_t>(n > 0 ? n : 0), L'\0');
    if (n > 0) MultiByteToWideChar(CP_UTF8, 0, s.c_str(), static_cast<int>(s.size()), o.data(), n);
    return o;
}

static void pnt_log(const char *fmt, ...) {
    char line[2048];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(line, sizeof line, fmt, ap);
    va_end(ap);
    std::wstring lp = exe_dir_w() + L"\\pntview.log";
    FILE *f = _wfopen(lp.c_str(), L"a");
    if (f) {
        SYSTEMTIME t;
        GetLocalTime(&t);
        fprintf(f, "%04d-%02d-%02d %02d:%02d:%02d %s\n", t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond, line);
        fclose(f);
    }
}

// ---- configuration ------------------------------------------------------------------------

static int g_port = 8590;
static int g_fps = 10;
static int g_quality = 60;
static int g_maxw = 960;
static std::string g_key;

static std::wstring conf_path() {
    std::wstring d = exe_dir_w();
    std::wstring lower = d;
    for (auto &c : lower) c = static_cast<wchar_t>(towlower(c));
    // The autostarted copy lives in D:\PocketNT\startup; its config is the parent's.
    if (lower.size() >= 8 && lower.compare(lower.size() - 8, 8, L"\\startup") == 0) {
        d = d.substr(0, d.size() - 8);
    }
    return d + L"\\pntview.conf";
}

static std::string make_key() {
    uint64_t x = static_cast<uint64_t>(GetTickCount64()) ^
                 (static_cast<uint64_t>(GetCurrentProcessId()) << 32) ^
                 static_cast<uint64_t>(GetCurrentThreadId()) ^ 0x9E3779B97F4A7C15ull;
    LARGE_INTEGER q;
    QueryPerformanceCounter(&q);
    x ^= static_cast<uint64_t>(q.QuadPart);
    std::string o;
    o.reserve(32);
    for (int i = 0; i < 32; ++i) {
        x += 0x9E3779B97F4A7C15ull;
        uint64_t z = x;
        z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ull;
        z = (z ^ (z >> 27)) * 0x94D049BB133111EBull;
        z ^= z >> 31;
        o.push_back("0123456789abcdef"[static_cast<int>((z >> (i % 15 * 4)) & 15)]);
    }
    return o;
}

static bool read_conf(int &port, std::string &key, int &fps, int &q, int &maxw, bool &had_file) {
    had_file = false;
    std::wstring p = conf_path();
    FILE *f = _wfopen(p.c_str(), L"rb");
    if (!f) return false;
    had_file = true;
    char buf[4096];
    size_t n = fread(buf, 1, sizeof buf - 1, f);
    fclose(f);
    buf[n] = 0;
    std::string all(buf, n);
    // A bare number is tolerated too.
    {
        std::string t = all;
        while (!t.empty() && (t.back() == '\n' || t.back() == '\r' || t.back() == ' ' || t.back() == '\t')) t.pop_back();
        bool digits = !t.empty();
        for (char c : t) if (c < '0' || c > '9') { digits = false; break; }
        if (digits) {
            int v = atoi(t.c_str());
            if (v > 0 && v < 65536) port = v;
            return true;
        }
    }
    size_t pos = 0;
    while (pos < all.size()) {
        size_t e = all.find('\n', pos);
        std::string line = all.substr(pos, e == std::string::npos ? std::string::npos : e - pos);
        pos = e == std::string::npos ? all.size() : e + 1;
        while (!line.empty() && (line.back() == '\r' || line.back() == ' ')) line.pop_back();
        size_t eq = line.find('=');
        if (eq == std::string::npos) continue;
        std::string k = line.substr(0, eq), v = line.substr(eq + 1);
        while (!k.empty() && (k.front() == ' ' || k.front() == '\t')) k.erase(k.begin());
        while (!v.empty() && (v.front() == ' ' || v.front() == '\t')) v.erase(v.begin());
        if (k == "port") { int x = atoi(v.c_str()); if (x > 0 && x < 65536) port = x; }
        else if (k == "key") key = v;
        else if (k == "fps") { int x = atoi(v.c_str()); if (x > 0 && x <= 60) fps = x; }
        else if (k == "quality") { int x = atoi(v.c_str()); if (x > 0 && x <= 95) q = x; }
        else if (k == "maxwidth") { int x = atoi(v.c_str()); if (x >= 0) maxw = x; }
    }
    return true;
}

static void write_conf_vals(int port, const std::string &key, int fps, int q, int maxw) {
    std::wstring p = conf_path();
    FILE *f = _wfopen(p.c_str(), L"wb");
    if (!f) {
        pnt_log("cannot write %s", w2u(p).c_str());
        return;
    }
    fprintf(f, "port=%d\nkey=%s\nfps=%d\nquality=%d\nmaxwidth=%d\n", port, key.c_str(), fps, q, maxw);
    fclose(f);
}

static void write_conf() {
    write_conf_vals(g_port, g_key, g_fps, g_quality, g_maxw);
}

static std::string json_esc(const std::string &s) {
    std::string o;
    o.reserve(s.size() + 16);
    for (unsigned char c : s) {
        switch (c) {
            case '"': o += "\\\""; break;
            case '\\': o += "\\\\"; break;
            case '\n': o += "\\n"; break;
            case '\r': o += "\\r"; break;
            case '\t': o += "\\t"; break;
            default:
                if (c < 0x20) {
                    char b[8];
                    snprintf(b, sizeof b, "\\u%04x", c);
                    o += b;
                } else {
                    o.push_back(static_cast<char>(c));
                }
        }
    }
    return o;
}

static bool utf8_valid(const std::string &s) {
    size_t i = 0;
    while (i < s.size()) {
        unsigned char c = static_cast<unsigned char>(s[i]);
        int n = 0;
        if (c < 0x80) n = 0;
        else if ((c & 0xE0) == 0xC0) n = 1;
        else if ((c & 0xF0) == 0xE0) n = 2;
        else if ((c & 0xF8) == 0xF0) n = 3;
        else return false;
        if (i + n >= s.size() && n) return false;
        for (int k = 1; k <= n; ++k)
            if ((static_cast<unsigned char>(s[i + k]) & 0xC0) != 0x80) return false;
        i += n + 1;
    }
    return true;
}

// ---- latest frame, shared between capture and clients ------------------------------------

static SRWLOCK g_lock = SRWLOCK_INIT;
static SRWLOCK g_input_lock = SRWLOCK_INIT;
static std::vector<uint8_t> g_jpeg;
static unsigned g_gen = 0;
static int g_sw = 0, g_sh = 0, g_fw = 0, g_fh = 0;

// ---- capture thread ------------------------------------------------------------------------

static volatile LONG g_accepts = 0, g_active = 0, g_thread_fail = 0;

// Written by the accept loop itself: if the loop stops running, this stops moving and pntwatch restarts us.
static unsigned long long g_last_hb = 0, g_last_stats = 0;
static void heartbeat_and_stats() {
    ULONGLONG now = GetTickCount64();
    if (now - g_last_hb >= 2000) {
        g_last_hb = now;
        std::wstring p = conf_path() + L".hb";
        std::wstring tmp = p + L".tmp";
        FILE *f = _wfopen(tmp.c_str(), L"wb");
        if (f) {
            fprintf(f, "%llu\n", now);
            fclose(f);
            MoveFileExW(tmp.c_str(), p.c_str(), MOVEFILE_REPLACE_EXISTING);
        }
    }
    if (now - g_last_stats >= 60000) {
        if (g_last_stats) pnt_log("stats: accepts=%ld active=%ld thread_fail=%ld", g_accepts, g_active, g_thread_fail);
        g_last_stats = now;
    }
}

static DWORD WINAPI capture_thread(void *) {
    HDC screen = GetDC(nullptr);
    if (!screen) screen = GetDC(GetDesktopWindow());
    HDC mem = CreateCompatibleDC(nullptr);
    HBITMAP bm = nullptr, old = nullptr;
    void *bits = nullptr;
    int w = 0, h = 0;
    std::vector<uint8_t> scaled;
    for (;;) {
        int sw = GetSystemMetrics(SM_CXSCREEN);
        int sh = GetSystemMetrics(SM_CYSCREEN);
        if (sw <= 0 || sh <= 0) {
            Sleep(100);
            continue;
        }
        if (sw != w || sh != h || !bm) {
            BITMAPINFO bi;
            memset(&bi, 0, sizeof bi);
            bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
            bi.bmiHeader.biWidth = sw;
            bi.bmiHeader.biHeight = -sh;  // top-down
            bi.bmiHeader.biPlanes = 1;
            bi.bmiHeader.biBitCount = 32;
            bi.bmiHeader.biCompression = BI_RGB;
            void *p = nullptr;
            HBITMAP nb = CreateDIBSection(mem, &bi, DIB_RGB_COLORS, &p, nullptr, 0);
            if (!nb || !p) {
                if (nb) DeleteObject(nb);
                Sleep(200);
                continue;
            }
            if (old) SelectObject(mem, old);
            if (bm) DeleteObject(bm);
            old = static_cast<HBITMAP>(SelectObject(mem, nb));
            bm = nb;
            bits = p;
            w = sw;
            h = sh;
        }
        BOOL ok = BitBlt(mem, 0, 0, w, h, screen, 0, 0, SRCCOPY);
        GdiFlush();
        if (ok) {
            int ow = w, oh = h;
            if (g_maxw > 0 && ow > g_maxw) {
                oh = static_cast<int>((static_cast<long long>(oh) * g_maxw + ow / 2) / ow);
                ow = g_maxw;
            }
            if (oh < 1) oh = 1;
            const uint8_t *src = static_cast<const uint8_t *>(bits);
            if (ow != w || oh != h) {
                scaled = pj::downscale_bgrx(src, w, h, ow, oh);
                src = scaled.data();
            }
            std::vector<uint8_t> jpeg = pj::encode_bgrx(src, ow, oh, g_quality);
            AcquireSRWLockExclusive(&g_lock);
            g_jpeg.swap(jpeg);
            g_fw = ow;
            g_fh = oh;
            g_sw = w;
            g_sh = h;
            g_gen++;
            ReleaseSRWLockExclusive(&g_lock);
        }
        int ms = 1000 / (g_fps > 0 ? g_fps : 1);
        if (ms < 1) ms = 1;
        Sleep(static_cast<DWORD>(ms));
    }
}

// ---- HTTP helpers ---------------------------------------------------------------------------

static bool send_buf(SOCKET s, const char *p, size_t n) {
    while (n) {
        int k = send(s, p, static_cast<int>(n > 65536 ? 65536 : n), 0);
        if (k <= 0) return false;
        p += k;
        n -= static_cast<size_t>(k);
    }
    return true;
}

static bool send_str(SOCKET s, const std::string &x) {
    return send_buf(s, x.data(), x.size());
}

static void reply(SOCKET s, int code, const char *type, const std::string &body) {
    const char *reason = code == 200 ? "OK" : code == 401 ? "Unauthorized" : code == 404 ? "Not Found" : "Error";
    char h[300];
    snprintf(h, sizeof h,
             "HTTP/1.1 %d %s\r\nContent-Type: %s\r\nContent-Length: %llu\r\n"
             "Cache-Control: no-store\r\nConnection: close\r\n\r\n",
             code, reason, type, static_cast<unsigned long long>(body.size()));
    if (!send_str(s, h)) return;
    send_str(s, body);
}

static void reply_json_err(SOCKET s, int code, const std::string &msg) {
    reply(s, code, "application/json; charset=utf-8", std::string("{\"ok\":false,\"error\":\"") + json_esc(msg) + "\"}");
}

static std::string url_decode(const std::string &s) {
    std::string o;
    o.reserve(s.size());
    auto hex = [](char c) -> int {
        if (c >= '0' && c <= '9') return c - '0';
        if (c >= 'a' && c <= 'f') return c - 'a' + 10;
        if (c >= 'A' && c <= 'F') return c - 'A' + 10;
        return -1;
    };
    for (size_t i = 0; i < s.size(); ++i) {
        char c = s[i];
        if (c == '+') {
            o.push_back(' ');
        } else if (c == '%' && i + 2 < s.size()) {
            int a = hex(s[i + 1]), b = hex(s[i + 2]);
            if (a >= 0 && b >= 0) {
                o.push_back(static_cast<char>((a << 4) | b));
                i += 2;
            } else {
                o.push_back(c);
            }
        } else {
            o.push_back(c);
        }
    }
    return o;
}

static bool param(const std::string &q, const char *name, std::string &out) {
    size_t start = 0;
    for (;;) {
        size_t amp = q.find('&', start);
        std::string kv = q.substr(start, amp == std::string::npos ? std::string::npos : amp - start);
        size_t eq = kv.find('=');
        std::string k = kv.substr(0, eq);
        std::string v = eq == std::string::npos ? "" : kv.substr(eq + 1);
        if (k == name) {
            out = url_decode(v);
            return true;
        }
        if (amp == std::string::npos) break;
        start = amp + 1;
    }
    return false;
}

static int param_int(const std::string &q, const char *name, int def) {
    std::string v;
    if (!param(q, name, v)) return def;
    return static_cast<int>(strtol(v.c_str(), nullptr, 10));
}

struct HttpReq {
    std::string method, target, path, query, body;
    std::map<std::string, std::string> headers;
};

static bool key_equal(const std::string &a, const std::string &b) {
    if (a.size() != b.size() || a.empty()) return false;
    unsigned char d = 0;
    for (size_t i = 0; i < a.size(); ++i) d |= static_cast<unsigned char>(a[i] ^ b[i]);
    return d == 0;
}

static bool authorized(const HttpReq &req) {
    if (g_key.empty()) return false;
    auto it = req.headers.find("x-pnt-key");
    if (it != req.headers.end() && key_equal(it->second, g_key)) return true;
    std::string k;
    if (param(req.query, "key", k) && key_equal(k, g_key)) return true;
    return false;
}

// ---- input forwarding -----------------------------------------------------------------------

static void send_mouse(int sx, int sy, int action, int btn, int wheel_delta) {
    int sw = GetSystemMetrics(SM_CXSCREEN);
    int sh = GetSystemMetrics(SM_CYSCREEN);
    if (sw < 1) sw = 1;
    if (sh < 1) sh = 1;
    if (sx < 0) sx = 0;
    if (sy < 0) sy = 0;
    if (sx > sw - 1) sx = sw - 1;
    if (sy > sh - 1) sy = sh - 1;
    long long ax = (static_cast<long long>(sx) * 65536 + sw / 2) / sw;
    long long ay = (static_cast<long long>(sy) * 65536 + sh / 2) / sh;
    if (ax > 65535) ax = 65535;
    if (ay > 65535) ay = 65535;
    INPUT in{};
    in.type = INPUT_MOUSE;
    in.mi.dx = static_cast<LONG>(ax);
    in.mi.dy = static_cast<LONG>(ay);
    in.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE;
    if (action == 1 || action == 2) {  // down / up
        DWORD f;
        if (btn == 1) f = action == 1 ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
        else if (btn == 2) f = action == 1 ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
        else f = action == 1 ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
        in.mi.dwFlags |= f;
    } else if (action == 3) {  // wheel
        in.mi.dwFlags |= MOUSEEVENTF_WHEEL;
        in.mi.mouseData = static_cast<DWORD>(wheel_delta);
    } else if (action == 4) {  // horizontal wheel
        in.mi.dwFlags |= MOUSEEVENTF_HWHEEL;
        in.mi.mouseData = static_cast<DWORD>(wheel_delta);
    }
    AcquireSRWLockExclusive(&g_input_lock);
    SendInput(1, &in, sizeof(INPUT));
    ReleaseSRWLockExclusive(&g_input_lock);
}

static void send_button(int btn, bool down) {
    INPUT in{};
    in.type = INPUT_MOUSE;
    if (btn == 1) in.mi.dwFlags = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
    else if (btn == 2) in.mi.dwFlags = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
    else in.mi.dwFlags = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
    AcquireSRWLockExclusive(&g_input_lock);
    SendInput(1, &in, sizeof(INPUT));
    ReleaseSRWLockExclusive(&g_input_lock);
}

static void send_key(int vk, bool down) {
    INPUT in{};
    in.type = INPUT_KEYBOARD;
    in.ki.wVk = static_cast<WORD>(vk);
    in.ki.wScan = 0;
    in.ki.dwFlags = down ? 0 : KEYEVENTF_KEYUP;
    AcquireSRWLockExclusive(&g_input_lock);
    SendInput(1, &in, sizeof(INPUT));
    ReleaseSRWLockExclusive(&g_input_lock);
}

static std::vector<wchar_t> utf8_to_utf16(const std::string &s) {
    std::vector<wchar_t> out;
    size_t i = 0;
    while (i < s.size()) {
        unsigned char c = static_cast<unsigned char>(s[i]);
        unsigned cp = 0;
        int extra = 0;
        if (c < 0x80) {
            cp = c;
            extra = 0;
        } else if ((c & 0xE0) == 0xC0) {
            cp = c & 0x1F;
            extra = 1;
        } else if ((c & 0xF0) == 0xE0) {
            cp = c & 0x0F;
            extra = 2;
        } else if ((c & 0xF8) == 0xF0) {
            cp = c & 0x07;
            extra = 3;
        } else {
            ++i;
            continue;
        }
        if (i + static_cast<size_t>(extra) >= s.size()) {
            break;
        }
        bool ok = true;
        for (int k = 1; k <= extra; ++k) {
            unsigned char b = static_cast<unsigned char>(s[i + k]);
            if ((b & 0xC0) != 0x80) {
                ok = false;
                break;
            }
            cp = (cp << 6) | (b & 0x3F);
        }
        if (!ok) {
            ++i;
            continue;
        }
        i += static_cast<size_t>(extra) + 1;
        if (cp > 0x10FFFF) {
            continue;
        } else if (cp > 0xFFFF) {
            cp -= 0x10000;
            out.push_back(static_cast<wchar_t>(0xD800 + (cp >> 10)));
            out.push_back(static_cast<wchar_t>(0xDC00 + (cp & 0x3FF)));
        } else if (cp > 0) {
            out.push_back(static_cast<wchar_t>(cp));
        }
    }
    return out;
}

static void send_text(const std::string &s) {
    std::string clipped = s.size() > 8192 ? s.substr(0, 8192) : s;
    std::vector<wchar_t> w = utf8_to_utf16(clipped);
    AcquireSRWLockExclusive(&g_input_lock);
    for (wchar_t ch : w) {
        INPUT in[2]{};
        in[0].type = INPUT_KEYBOARD;
        in[0].ki.wScan = static_cast<WORD>(ch);
        in[0].ki.dwFlags = KEYEVENTF_UNICODE;
        in[1].type = INPUT_KEYBOARD;
        in[1].ki.wScan = static_cast<WORD>(ch);
        in[1].ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
        SendInput(2, in, sizeof(INPUT));
    }
    ReleaseSRWLockExclusive(&g_input_lock);
}

static void do_input(const std::string &q) {
    std::string type;
    if (!param(q, "type", type)) return;
    int x = param_int(q, "x", 0);
    int y = param_int(q, "y", 0);
    if (type == "move") {
        send_mouse(x, y, 0, 0, 0);
    } else if (type == "down") {
        send_mouse(x, y, 1, param_int(q, "btn", 0), 0);
    } else if (type == "up") {
        send_mouse(x, y, 2, param_int(q, "btn", 0), 0);
    } else if (type == "mdown") {
        send_button(param_int(q, "btn", 0), true);
    } else if (type == "mup") {
        send_button(param_int(q, "btn", 0), false);
    } else if (type == "wheel") {
        send_mouse(x, y, 3, 0, param_int(q, "d", 120));
    } else if (type == "hwheel") {
        send_mouse(x, y, 4, 0, param_int(q, "d", 120));
    } else if (type == "key") {
        int vk = param_int(q, "vk", 0);
        int down = param_int(q, "down", 1);
        if (vk > 0 && vk < 256) send_key(vk, down != 0);
    } else if (type == "text") {
        std::string s;
        if (param(q, "s", s)) send_text(s);
    }
}

// ---- command execution and file operations --------------------------------------------------

static std::string bytes_to_utf8(const std::string &raw) {
    if (raw.empty() || utf8_valid(raw)) return raw;
    int n = MultiByteToWideChar(CP_OEMCP, 0, raw.c_str(), static_cast<int>(raw.size()), nullptr, 0);
    if (n <= 0) return raw;
    std::wstring w(static_cast<size_t>(n), L'\0');
    MultiByteToWideChar(CP_OEMCP, 0, raw.c_str(), static_cast<int>(raw.size()), w.data(), n);
    return w2u(w);
}

static std::string wide_to_utf8_ansi(const wchar_t *w, int len) {
    std::wstring s(w, static_cast<size_t>(len));
    return w2u(s);
}

static void do_exec(SOCKET s, const std::string &q, const HttpReq &req) {
    std::string cmd;
    param(q, "cmd", cmd);
    if (cmd.empty() && req.body.size() && req.method == "POST") cmd = req.body;
    if (cmd.empty()) {
        reply_json_err(s, 400, "cmd is required");
        return;
    }
    int timeout_sec = param_int(q, "timeout", 30);
    if (timeout_sec < 1) timeout_sec = 1;
    if (timeout_sec > 600) timeout_sec = 600;
    std::string cwd_utf8;
    param(q, "cwd", cwd_utf8);
    std::wstring cwd = cwd_utf8.empty() ? exe_dir_w() : u2w(cwd_utf8);
    if (GetFileAttributesW(cwd.c_str()) == INVALID_FILE_ATTRIBUTES) cwd = exe_dir_w();

    wchar_t tmpdir[MAX_PATH] = {};
    GetTempPathW(MAX_PATH, tmpdir);
    if (!tmpdir[0]) wcscpy(tmpdir, (exe_dir_w() + L"\\").c_str());
    wchar_t tmp[MAX_PATH] = {};
    swprintf(tmp, MAX_PATH, L"%spntexec_%llu_%lu.out", tmpdir, static_cast<unsigned long long>(GetTickCount64()),
             static_cast<unsigned long>(GetCurrentThreadId()));

    SECURITY_ATTRIBUTES sa{};
    sa.nLength = sizeof sa;
    sa.bInheritHandle = TRUE;
    HANDLE hOut = CreateFileW(tmp, GENERIC_WRITE | GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa,
                              CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (hOut == INVALID_HANDLE_VALUE) {
        reply_json_err(s, 500, "cannot create temp output file");
        return;
    }
    HANDLE hIn = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, 0, nullptr);
    STARTUPINFOW si{};
    si.cb = sizeof si;
    si.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_HIDE;
    si.hStdInput = hIn;
    si.hStdOutput = hOut;
    si.hStdError = hOut;
    PROCESS_INFORMATION pi{};
    std::wstring wcmd = L"cmd.exe /c " + u2w(cmd);
    std::vector<wchar_t> cmdline(wcmd.begin(), wcmd.end());
    cmdline.push_back(0);
    ULONGLONG t0 = GetTickCount64();
    BOOL started = CreateProcessW(nullptr, cmdline.data(), nullptr, nullptr, TRUE,
                                  CREATE_NO_WINDOW, nullptr, cwd.c_str(), &si, &pi);
    DWORD err = started ? 0 : GetLastError();
    bool timed_out = false;
    DWORD code = 0;
    if (started) {
        DWORD wr = WaitForSingleObject(pi.hProcess, static_cast<DWORD>(timeout_sec) * 1000);
        if (wr == WAIT_TIMEOUT) {
            timed_out = true;
            TerminateProcess(pi.hProcess, 0xFFFFFFFF);
            WaitForSingleObject(pi.hProcess, 3000);
        }
        GetExitCodeProcess(pi.hProcess, &code);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
    }
    ULONGLONG ms = GetTickCount64() - t0;
    CloseHandle(hOut);
    if (hIn != INVALID_HANDLE_VALUE) CloseHandle(hIn);
    if (!started) {
        DeleteFileW(tmp);
        char m[64];
        snprintf(m, sizeof m, "CreateProcess failed, error %lu", err);
        reply_json_err(s, 500, m);
        return;
    }
    // Read output from the temp file.
    std::string out;
    bool truncated = false;
    HANDLE hR = CreateFileW(tmp, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, 0, nullptr);
    if (hR != INVALID_HANDLE_VALUE) {
        LARGE_INTEGER sz{};
        if (GetFileSizeEx(hR, &sz) && sz.QuadPart > 0) {
            const size_t kMax = 262144;
            if (sz.QuadPart > static_cast<LONGLONG>(kMax)) {
                truncated = true;
                LARGE_INTEGER pos;
                pos.QuadPart = sz.QuadPart - static_cast<LONGLONG>(kMax);
                SetFilePointerEx(hR, pos, nullptr, FILE_BEGIN);
            }
            DWORD total = truncated ? static_cast<DWORD>(kMax) : static_cast<DWORD>(sz.QuadPart);
            out.resize(total);
            DWORD got = 0;
            if (total && ReadFile(hR, out.data(), total, &got, nullptr)) out.resize(got);
            else out.clear();
        }
        CloseHandle(hR);
    }
    DeleteFileW(tmp);
    out = bytes_to_utf8(out);
    std::string j = std::string("{\"ok\":true,\"started\":true,\"code\":") + std::to_string(code) +
                    ",\"timedOut\":" + (timed_out ? "true" : "false") +
                    ",\"truncated\":" + (truncated ? "true" : "false") +
                    ",\"ms\":" + std::to_string(ms) +
                    ",\"out\":\"" + json_esc(out) + "\"}";
    reply(s, 200, "application/json; charset=utf-8", j);
}

static void do_fs(SOCKET s, const std::string &q, const HttpReq &req) {
    std::string op, path_utf8;
    param(q, "op", op);
    param(q, "path", path_utf8);
    if (op.empty()) op = "stat";
    if (path_utf8.empty()) {
        reply_json_err(s, 400, "path is required");
        return;
    }
    std::wstring path = u2w(path_utf8);
    if (op == "stat") {
        WIN32_FILE_ATTRIBUTE_DATA fd{};
        if (!GetFileAttributesExW(path.c_str(), GetFileExInfoStandard, &fd)) {
            reply_json_err(s, 404, "not found");
            return;
        }
        unsigned long long size = (static_cast<unsigned long long>(fd.nFileSizeHigh) << 32) | fd.nFileSizeLow;
        bool dir = (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
        char j[512];
        snprintf(j, sizeof j, "{\"ok\":true,\"path\":\"%s\",\"dir\":%s,\"size\":%llu}",
                 json_esc(path_utf8).c_str(), dir ? "true" : "false", size);
        reply(s, 200, "application/json; charset=utf-8", j);
        return;
    }
    if (op == "list") {
        std::wstring dir = path;
        while (!dir.empty() && (dir.back() == L'\\' || dir.back() == L'/')) dir.pop_back();
        std::wstring pattern = dir + L"\\*";
        WIN32_FIND_DATAW fd{};
        HANDLE h = FindFirstFileW(pattern.c_str(), &fd);
        if (h == INVALID_HANDLE_VALUE) {
            reply_json_err(s, 404, "cannot list directory");
            return;
        }
        std::string items;
        bool first = true;
        do {
            std::wstring name(fd.cFileName);
            if (name == L"." || name == L"..") continue;
            unsigned long long size = (static_cast<unsigned long long>(fd.nFileSizeHigh) << 32) | fd.nFileSizeLow;
            bool isdir = (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
            if (!first) items += ",";
            first = false;
            char j[1024];
            snprintf(j, sizeof j, "{\"name\":\"%s\",\"dir\":%s,\"size\":%llu}",
                     json_esc(w2u(name)).c_str(), isdir ? "true" : "false", size);
            items += j;
        } while (FindNextFileW(h, &fd));
        FindClose(h);
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"path\":\"") + json_esc(path_utf8) + "\",\"items\":[" + items + "]}");
        return;
    }
    if (op == "read") {
        HANDLE h = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
                               OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (h == INVALID_HANDLE_VALUE) {
            reply_json_err(s, 404, "cannot open file");
            return;
        }
        LARGE_INTEGER sz{};
        GetFileSizeEx(h, &sz);
        std::string sv;
        unsigned long long offset = param(q, "offset", sv) ? strtoull(sv.c_str(), nullptr, 10) : 0;
        unsigned long long limit = param(q, "len", sv) ? strtoull(sv.c_str(), nullptr, 10) : 0;
        if (offset > static_cast<unsigned long long>(sz.QuadPart)) offset = static_cast<unsigned long long>(sz.QuadPart);
        unsigned long long avail = static_cast<unsigned long long>(sz.QuadPart) - offset;
        if (limit == 0 || limit > avail) limit = avail;
        LARGE_INTEGER pos;
        pos.QuadPart = static_cast<LONGLONG>(offset);
        SetFilePointerEx(h, pos, nullptr, FILE_BEGIN);
        std::string data;
        data.resize(static_cast<size_t>(limit));
        DWORD got = 0;
        if (limit && !ReadFile(h, data.data(), static_cast<DWORD>(limit), &got, nullptr)) data.clear();
        else data.resize(got);
        CloseHandle(h);
        reply(s, 200, "application/octet-stream", data);
        return;
    }
    if (op == "run") {
        std::string args_utf8, cwd_utf8;
        param(q, "args", args_utf8);
        param(q, "cwd", cwd_utf8);
        bool wait = false;
        std::string ws;
        if (param(q, "wait", ws) && (ws == "1" || ws == "true")) wait = true;
        int timeout_sec = param_int(q, "timeout", 30);
        if (timeout_sec < 1) timeout_sec = 1;
        if (timeout_sec > 600) timeout_sec = 600;
        std::wstring wargs = u2w(args_utf8);
        std::wstring wcwd = cwd_utf8.empty() ? L"" : u2w(cwd_utf8);
        SHELLEXECUTEINFOW sei{};
        sei.cbSize = sizeof sei;
        sei.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_FLAG_NO_UI;
        sei.lpVerb = L"open";
        sei.lpFile = path.c_str();
        sei.lpParameters = wargs.empty() ? nullptr : wargs.c_str();
        sei.lpDirectory = wcwd.empty() ? nullptr : wcwd.c_str();
        sei.nShow = SW_SHOWNORMAL;
        ULONGLONG t0 = GetTickCount64();
        BOOL ok = ShellExecuteExW(&sei);
        DWORD err = ok ? 0 : GetLastError();
        if (!ok || !sei.hProcess) {
            char m[80];
            snprintf(m, sizeof m, "run failed, error %lu", static_cast<unsigned long>(err));
            reply_json_err(s, 500, m);
            return;
        }
        DWORD pid = GetProcessId(sei.hProcess);
        DWORD code = 0;
        bool timed_out = false;
        if (wait) {
            DWORD wr = WaitForSingleObject(sei.hProcess, static_cast<DWORD>(timeout_sec) * 1000);
            if (wr == WAIT_TIMEOUT) {
                timed_out = true;
                TerminateProcess(sei.hProcess, 0xFFFFFFFF);
                WaitForSingleObject(sei.hProcess, 3000);
            }
            GetExitCodeProcess(sei.hProcess, &code);
        }
        CloseHandle(sei.hProcess);
        ULONGLONG ms = GetTickCount64() - t0;
        char j[256];
        snprintf(j, sizeof j, "{\"ok\":true,\"pid\":%lu,\"code\":%lu,\"timedOut\":%s,\"ms\":%llu}",
                 static_cast<unsigned long>(pid), static_cast<unsigned long>(code),
                 timed_out ? "true" : "false", static_cast<unsigned long long>(ms));
        reply(s, 200, "application/json; charset=utf-8", j);
        return;
    }
    if (op == "write") {
        HANDLE h = CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (h == INVALID_HANDLE_VALUE) {
            reply_json_err(s, 500, "cannot write file");
            return;
        }
        size_t off = 0;
        bool ok = true;
        while (off < req.body.size()) {
            DWORD wr = 0;
            DWORD chunk = static_cast<DWORD>(std::min<size_t>(req.body.size() - off, 1 << 20));
            if (!WriteFile(h, req.body.data() + off, chunk, &wr, nullptr) || wr == 0) {
                ok = false;
                break;
            }
            off += wr;
        }
        CloseHandle(h);
        if (!ok) {
            reply_json_err(s, 500, "write failed");
            return;
        }
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"path\":\"") + json_esc(path_utf8) + "\",\"size\":" + std::to_string(req.body.size()) + "}");
        return;
    }
    if (op == "delete") {
        DWORD attr = GetFileAttributesW(path.c_str());
        if (attr == INVALID_FILE_ATTRIBUTES) {
            reply_json_err(s, 404, "not found");
            return;
        }
        BOOL ok;
        if (attr & FILE_ATTRIBUTE_DIRECTORY) ok = RemoveDirectoryW(path.c_str());
        else ok = DeleteFileW(path.c_str());
        if (!ok) {
            char m[64];
            snprintf(m, sizeof m, "delete failed, error %lu", GetLastError());
            reply_json_err(s, 500, m);
            return;
        }
        reply(s, 200, "application/json; charset=utf-8", "{\"ok\":true}");
        return;
    }
    if (op == "mkdir") {
        // Create the directory and missing parents.
        std::wstring cur;
        for (size_t i = 0; i <= path.size(); ++i) {
            if (i == path.size() || path[i] == L'\\' || path[i] == L'/') {
                if (i > 0 && !cur.empty() && cur.back() != L':') {
                    if (GetFileAttributesW(cur.c_str()) == INVALID_FILE_ATTRIBUTES) CreateDirectoryW(cur.c_str(), nullptr);
                }
                if (i == path.size()) break;
            }
            cur.push_back(path[i]);
        }
        if (GetFileAttributesW(path.c_str()) == INVALID_FILE_ATTRIBUTES) {
            reply_json_err(s, 500, "mkdir failed");
            return;
        }
        reply(s, 200, "application/json; charset=utf-8", "{\"ok\":true}");
        return;
    }
    if (op == "rename") {
        std::string to_utf8;
        param(q, "to", to_utf8);
        if (to_utf8.empty()) {
            reply_json_err(s, 400, "to is required");
            return;
        }
        if (!MoveFileExW(path.c_str(), u2w(to_utf8).c_str(), MOVEFILE_REPLACE_EXISTING)) {
            char m[64];
            snprintf(m, sizeof m, "rename failed, error %lu", GetLastError());
            reply_json_err(s, 500, m);
            return;
        }
        reply(s, 200, "application/json; charset=utf-8", "{\"ok\":true}");
        return;
    }
    reply_json_err(s, 400, "unknown op");
}

// ---- page ------------------------------------------------------------------------------------

static std::string make_html(const std::string &key) {
    int sw, sh;
    AcquireSRWLockShared(&g_lock);
    sw = g_sw;
    sh = g_sh;
    ReleaseSRWLockShared(&g_lock);
    if (sw <= 0 || sh <= 0) {
        sw = GetSystemMetrics(SM_CXSCREEN);
        sh = GetSystemMetrics(SM_CYSCREEN);
    }
    if (sw <= 0) sw = 1280;
    if (sh <= 0) sh = 800;
    std::string h = R"HTML(<!doctype html>
<html><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<title>PocketNT Screen</title>
<style>
html,body{margin:0;height:100%;background:#000;overflow:hidden;font:14px system-ui,sans-serif}
#view{position:fixed;inset:0;display:flex;align-items:center;justify-content:center}
#scr{width:100%;height:100%;object-fit:contain;display:block;touch-action:none;user-select:none;-webkit-user-select:none;background:#000}
#bar{position:fixed;left:0;right:0;bottom:0;display:flex;gap:6px;padding:6px;background:rgba(0,0,0,.55);flex-wrap:wrap}
#bar input{flex:1 1 120px;min-width:60px;padding:6px;border-radius:4px;border:1px solid #666;background:#222;color:#eee}
#bar button{padding:6px 10px;border-radius:4px;border:1px solid #666;background:#333;color:#eee}
#gate{position:fixed;inset:0;display:none;flex-direction:column;gap:10px;align-items:center;justify-content:center;background:#111;color:#eee}
#gate input{padding:8px;border-radius:4px;border:1px solid #555;background:#222;color:#eee;font-size:16px}
#gate button{padding:8px 16px;border-radius:4px;border:1px solid #555;background:#333;color:#eee;font-size:16px}
</style></head>
<body>
<div id="view"><img id="scr" alt="screen"></div>
<div id="bar">
<input id="tx" placeholder="text" autocomplete="off">
<button id="send">Send</button>
<button data-vk="13">Enter</button><button data-vk="27">Esc</button><button data-vk="8">Bksp</button><button data-vk="9">Tab</button>
<button id="rc">RClick</button><button id="whu">Wheel+</button><button id="whd">Wheel-</button>
</div>
<div id="gate">
<div>需要密钥 / Key required</div>
<input id="keyin" placeholder="key" autocomplete="off">
<button id="go">OK</button>
</div>
<script>
const SW=__SW__, SH=__SH__, KEY=__KEY__;
const img=document.getElementById('scr');
const withKey=(u)=>KEY?(u+(u.includes('?')?'&':'?')+'key='+encodeURIComponent(KEY)):u;
const get=(q)=>{fetch(withKey('/input?'+q)).catch(()=>{});};
if(KEY){ img.src=withKey('/stream'); } else {
 document.getElementById('view').style.display='none'; document.getElementById('bar').style.display='none';
 const g=document.getElementById('gate'); g.style.display='flex';
 const go=()=>{const k=document.getElementById('keyin').value.trim(); if(!k)return; location.href='/?key='+encodeURIComponent(k);};
 document.getElementById('go').onclick=go;
 document.getElementById('keyin').addEventListener('keydown',e=>{if(e.key==='Enter')go();});
}
let lx=Math.round(SW/2), ly=Math.round(SH/2), drag=null, lastMove=0;
function pos(e){const r=img.getBoundingClientRect();const s=Math.min(r.width/SW,r.height/SH)||1;const ox=r.left+(r.width-SW*s)/2,oy=r.top+(r.height-SH*s)/2;let x=Math.round((e.clientX-ox)/s),y=Math.round((e.clientY-oy)/s);return [Math.max(0,Math.min(SW-1,x)),Math.max(0,Math.min(SH-1,y))];}
img.addEventListener('contextmenu',e=>e.preventDefault());
img.addEventListener('pointerdown',e=>{
 e.preventDefault();
 try{img.setPointerCapture(e.pointerId);}catch(_){}
 const [x,y]=pos(e); lx=x; ly=y;
 if(e.button===2){get(`type=down&x=${x}&y=${y}&btn=1`);get(`type=up&x=${x}&y=${y}&btn=1`);return;}
 if(e.button===1){get(`type=down&x=${x}&y=${y}&btn=2`);get(`type=up&x=${x}&y=${y}&btn=2`);return;}
 drag={}; get(`type=move&x=${x}&y=${y}`); get(`type=down&x=${x}&y=${y}&btn=0`);
});
img.addEventListener('pointermove',e=>{
 if(!drag)return; const [x,y]=pos(e); if(x===lx&&y===ly)return; lx=x;ly=y;
 const now=Date.now(); if(now-lastMove>=30){lastMove=now;get(`type=move&x=${x}&y=${y}`);}
});
function up(e){ if(!drag)return; drag=null; const [x,y]=pos(e); lx=x;ly=y; get(`type=move&x=${x}&y=${y}`); get(`type=up&x=${x}&y=${y}&btn=0`); }
img.addEventListener('pointerup',up);
img.addEventListener('pointercancel',up);
const tx=document.getElementById('tx');
function sendText(){ const v=tx.value; if(!v)return; get('type=text&s='+encodeURIComponent(v)); tx.value=''; }
document.getElementById('send').onclick=sendText;
tx.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault(); sendText();}});
document.querySelectorAll('button[data-vk]').forEach(b=>{b.onclick=()=>{const vk=b.dataset.vk; get(`type=key&vk=${vk}&down=1`); setTimeout(()=>get(`type=key&vk=${vk}&down=0`),30);};});
document.getElementById('rc').onclick=()=>{get(`type=down&x=${lx}&y=${ly}&btn=1`);get(`type=up&x=${lx}&y=${ly}&btn=1`);};
document.getElementById('whu').onclick=()=>get(`type=wheel&x=${lx}&y=${ly}&d=120`);
document.getElementById('whd').onclick=()=>get(`type=wheel&x=${lx}&y=${ly}&d=-120`);
let poll=0;
img.onerror=()=>{ if(poll) return; poll=setInterval(()=>{img.src=withKey('/snap.jpg?t='+Date.now());},200); };
</script>
</body></html>
)HTML";
    auto replace_all = [](std::string &s, const char *from, const std::string &to) {
        size_t n = strlen(from), pos = 0;
        while ((pos = s.find(from, pos)) != std::string::npos) {
            s.replace(pos, n, to);
            pos += to.size();
        }
    };
    replace_all(h, "__SW__", std::to_string(sw));
    replace_all(h, "__SH__", std::to_string(sh));
    replace_all(h, "__KEY__", key.empty() ? "''" : std::string("\"") + json_esc(key) + "\"");
    return h;
}

// ---- streaming endpoints --------------------------------------------------------------------

static void stream_mjpeg(SOCKET s) {
    DWORD tv = 10000;
    setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, reinterpret_cast<const char *>(&tv), sizeof tv);
    const char *hdr =
        "HTTP/1.1 200 OK\r\nContent-Type: multipart/x-mixed-replace; boundary=pntframe\r\n"
        "Cache-Control: no-store\r\nPragma: no-cache\r\nConnection: close\r\n\r\n";
    if (!send_buf(s, hdr, strlen(hdr))) return;
    unsigned last = 0;
    for (;;) {
        unsigned gen;
        std::vector<uint8_t> jpg;
        AcquireSRWLockShared(&g_lock);
        gen = g_gen;
        jpg = g_jpeg;
        ReleaseSRWLockShared(&g_lock);
        if (gen == 0 || gen == last) {
            Sleep(5);
            continue;
        }
        last = gen;
        char part[160];
        int n = snprintf(part, sizeof part,
                         "--pntframe\r\nContent-Type: image/jpeg\r\nContent-Length: %llu\r\n\r\n",
                         static_cast<unsigned long long>(jpg.size()));
        if (n <= 0) return;
        if (!send_buf(s, part, static_cast<size_t>(n)) ||
            !send_buf(s, reinterpret_cast<const char *>(jpg.data()), jpg.size()) ||
            !send_buf(s, "\r\n", 2))
            return;
    }
}

static void send_snapshot(SOCKET s) {
    unsigned gen = 0;
    std::vector<uint8_t> jpg;
    ULONGLONG deadline = GetTickCount64() + 3000;
    for (;;) {
        AcquireSRWLockShared(&g_lock);
        gen = g_gen;
        jpg = g_jpeg;
        ReleaseSRWLockShared(&g_lock);
        if (gen != 0 || GetTickCount64() > deadline) break;
        Sleep(10);
    }
    if (gen == 0 || jpg.empty()) {
        reply(s, 404, "text/plain", "no frame yet");
        return;
    }
    char h[260];
    int n = snprintf(h, sizeof h,
                     "HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\nContent-Length: %llu\r\n"
                     "Cache-Control: no-store\r\nConnection: close\r\n\r\n",
                     static_cast<unsigned long long>(jpg.size()));
    if (!send_buf(s, h, static_cast<size_t>(n))) return;
    send_buf(s, reinterpret_cast<const char *>(jpg.data()), jpg.size());
}

static std::string status_json() {
    int sw, sh, fw, fh;
    unsigned gen;
    size_t bytes;
    AcquireSRWLockShared(&g_lock);
    sw = g_sw; sh = g_sh; fw = g_fw; fh = g_fh; gen = g_gen; bytes = g_jpeg.size();
    ReleaseSRWLockShared(&g_lock);

    std::string user = "user";
    wchar_t un[256] = {};
    DWORD unlen = 256;
    if (GetUserNameW(un, &unlen)) user = w2u(un);

    std::string os = "Windows 11";
    OSVERSIONINFOW vi{};
    vi.dwOSVersionInfoSize = sizeof vi;
    if (GetVersionExW(&vi)) {
        if (vi.dwMajorVersion == 10 && vi.dwMinorVersion == 0) {
            os = vi.dwBuildNumber >= 22000 ? "Windows 11" : "Windows 10";
        } else {
            char b[64];
            snprintf(b, sizeof b, "Windows %lu.%lu", vi.dwMajorVersion, vi.dwMinorVersion);
            os = b;
        }
    }

    bool admin = false;
    HANDLE tok = nullptr;
    if (OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &tok)) {
        DWORD el = 0, sz = 0;
        if (GetTokenInformation(tok, TokenElevation, &el, sizeof el, &sz)) admin = el != 0;
        CloseHandle(tok);
    }

    std::string weekly;
    struct tm tmv{};
    SYSTEMTIME st;
    GetLocalTime(&st);
    char wd[64];
    const char *days[] = {"Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"};
    snprintf(wd, sizeof wd, "%s", days[st.wDayOfWeek]);
    weekly = wd;

    char j[768];
    snprintf(j, sizeof j,
             "{\"ok\":true,\"w\":%d,\"h\":%d,\"fw\":%d,\"fh\":%d,\"gen\":%u,"
             "\"fps\":%d,\"q\":%d,\"maxw\":%d,\"bytes\":%llu,"
             "\"port\":%d,\"user\":\"%s\",\"os\":\"%s\",\"admin\":%s,\"weekday\":\"%s\"}",
             sw, sh, fw, fh, gen, g_fps, g_quality, g_maxw, static_cast<unsigned long long>(bytes),
             g_port, json_esc(user).c_str(), json_esc(os).c_str(), admin ? "true" : "false", weekly.c_str());
    return j;
}

static void do_config(SOCKET s, const std::string &q) {
    std::string v;
    bool changed = false;
    if (param(q, "fps", v)) { int x = atoi(v.c_str()); if (x >= 1 && x <= 60) { g_fps = x; changed = true; } }
    if (param(q, "quality", v)) { int x = atoi(v.c_str()); if (x >= 1 && x <= 95) { g_quality = x; changed = true; } }
    if (param(q, "maxwidth", v)) { int x = atoi(v.c_str()); if (x >= 0) { g_maxw = x; changed = true; } }
    if (changed) {
        // Keep the port/key that are on disk now: the plugin may have changed them
        // in pntview.conf while this process is still serving the old port.
        int fport = g_port;
        std::string fkey = g_key;
        {
            int d1 = 0, d2 = 0, d3 = 0;
            bool hf = false;
            if (read_conf(fport, fkey, d1, d2, d3, hf)) {
                if (fport < 1 || fport > 65535) fport = g_port;
                if (fkey.size() < 8) fkey = g_key;
            }
        }
        write_conf_vals(fport, fkey, g_fps, g_quality, g_maxw);
        pnt_log("config updated: fps=%d quality=%d maxwidth=%d", g_fps, g_quality, g_maxw);
        // Make the next snapshot reflect the new size right away.
        AcquireSRWLockExclusive(&g_lock);
        g_jpeg.clear();
        g_gen = 0;
        g_fw = g_fh = 0;
        ReleaseSRWLockExclusive(&g_lock);
    }
    char body[256];
    snprintf(body, sizeof body,
             "{\"ok\":true,\"fps\":%d,\"quality\":%d,\"maxwidth\":%d,\"port\":%d}",
             g_fps, g_quality, g_maxw, g_port);
    reply(s, 200, "application/json; charset=utf-8", body);
}

// ---- process list / control ---------------------------------------------------------------

static std::string win_time_str(FILETIME ft) {
    FILETIME l{};
    SYSTEMTIME u{};
    if (!FileTimeToLocalFileTime(&ft, &l) || !FileTimeToSystemTime(&l, &u)) return "";
    char b[48];
    snprintf(b, sizeof b, "%04u-%02u-%02u %02u:%02u:%02u",
             u.wYear, u.wMonth, u.wDay, u.wHour, u.wMinute, u.wSecond);
    return b;
}

static void do_proc(SOCKET s, const std::string &q, const HttpReq &req) {
    std::string op;
    param(q, "op", op);
    if (op.empty()) op = "list";

    if (op == "list") {
        std::string flt;
        param(q, "filter", flt);
        std::string f;
        for (char c : flt) f.push_back(static_cast<char>(tolower(static_cast<unsigned char>(c))));
        bool want_mem = true;
        std::string items;
        bool first = true;
        HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == INVALID_HANDLE_VALUE) {
            reply_json_err(s, 500, "CreateToolhelp32Snapshot failed");
            return;
        }
        PROCESSENTRY32W pe{};
        pe.dwSize = sizeof pe;
        if (Process32FirstW(snap, &pe)) {
            do {
                std::string name = w2u(pe.szExeFile);
                std::string lname = name;
                for (char &c : lname) c = static_cast<char>(tolower(static_cast<unsigned char>(c)));
                if (!f.empty() && lname.find(f) == std::string::npos) continue;
                DWORD pid = pe.th32ProcessID;
                std::string mem;
                std::string started;
                if (want_mem && pid != 0) {
                    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
                    if (!h) h = OpenProcess(PROCESS_QUERY_INFORMATION, FALSE, pid);
                    if (h) {
                        PROCESS_MEMORY_COUNTERS_EX mc{};
                        if (K32GetProcessMemoryInfo(h, reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&mc), sizeof mc)) {
                            char b[32];
                            snprintf(b, sizeof b, "%llu", static_cast<unsigned long long>(mc.WorkingSetSize));
                            mem = b;
                        }
                        FILETIME ct{}, et{}, kt{}, ut{};
                        if (GetProcessTimes(h, &ct, &et, &kt, &ut)) started = win_time_str(ct);
                        CloseHandle(h);
                    }
                }
                if (!first) items += ",";
                first = false;
                char j[1024];
                snprintf(j, sizeof j, "{\"pid\":%lu,\"ppid\":%lu,\"name\":\"%s\",\"threads\":%lu,\"mem\":\"%s\",\"started\":\"%s\"}",
                         static_cast<unsigned long>(pid), static_cast<unsigned long>(pe.th32ParentProcessID),
                         json_esc(name).c_str(), static_cast<unsigned long>(pe.cntThreads),
                         mem.c_str(), started.c_str());
                items += j;
            } while (Process32NextW(snap, &pe));
        }
        CloseHandle(snap);
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"items\":[") + items + "]}");
        return;
    }

    if (op == "kill") {
        std::string pid_s, name;
        param(q, "pid", pid_s);
        param(q, "name", name);
        if (pid_s.empty() && name.empty()) {
            reply_json_err(s, 400, "pid or name is required");
            return;
        }
        bool force = true;
        std::string fs;
        if (param(q, "force", fs) && (fs == "0" || fs == "false")) force = false;
        std::string done;
        int killed = 0;
        auto kill_one = [&](DWORD pid, const std::string &nm) {
            if (pid == 0 || pid == 4 || pid == GetCurrentProcessId()) return;
            HANDLE h = OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
            DWORD err = h ? 0 : GetLastError();
            if (!h && force) {
                HANDLE qh = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
                (void)qh;
                h = OpenProcess(PROCESS_TERMINATE, FALSE, pid);
                err = h ? 0 : GetLastError();
            }
            bool ok = false;
            if (h) {
                ok = TerminateProcess(h, 1) != 0;
                if (!ok) err = GetLastError();
                CloseHandle(h);
            }
            char b[256];
            snprintf(b, sizeof b, "{\"pid\":%lu,\"name\":\"%s\",\"ok\":%s,\"error\":%lu}",
                     static_cast<unsigned long>(pid), json_esc(nm).c_str(), ok ? "true" : "false",
                     static_cast<unsigned long>(ok ? 0 : err));
            if (!done.empty()) done += ",";
            done += b;
            if (ok) ++killed;
        };
        if (!pid_s.empty()) {
            DWORD pid = static_cast<DWORD>(strtoul(pid_s.c_str(), nullptr, 10));
            kill_one(pid, name);
        } else {
            std::string lname = name;
            for (char &c : lname) c = static_cast<char>(tolower(static_cast<unsigned char>(c)));
            HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if (snap != INVALID_HANDLE_VALUE) {
                PROCESSENTRY32W pe{};
                pe.dwSize = sizeof pe;
                if (Process32FirstW(snap, &pe)) {
                    do {
                        std::string exe = w2u(pe.szExeFile);
                        std::string lexe = exe;
                        for (char &c : lexe) c = static_cast<char>(tolower(static_cast<unsigned char>(c)));
                        if (lexe == lname) kill_one(pe.th32ProcessID, exe);
                    } while (Process32NextW(snap, &pe));
                }
                CloseHandle(snap);
            }
        }
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":") + (killed > 0 ? "true" : "false") + ",\"killed\":" + std::to_string(killed) + ",\"results\":[" + done + "]}");
        return;
    }

    reply_json_err(s, 400, "unknown op");
}

static void handle_request(SOCKET s, HttpReq &req) {
    const std::string &path = req.path;
    const std::string &query = req.query;
    if (path == "/" || path == "/index.html") {
        bool ok = authorized(req);
        reply(s, 200, "text/html; charset=utf-8", make_html(ok ? g_key : ""));
        return;
    }
    if (!authorized(req)) {
        reply(s, 401, "application/json; charset=utf-8",
              "{\"ok\":false,\"error\":\"unauthorized: send X-Pnt-Key header or ?key=\"}");
        return;
    }
    if (path == "/status") {
        reply(s, 200, "application/json; charset=utf-8", status_json());
    } else if (path == "/stream") {
        stream_mjpeg(s);
    } else if (path == "/snap.jpg") {
        send_snapshot(s);
    } else if (path == "/input") {
        do_input(query);
        reply(s, 200, "text/plain", "ok");
    } else if (path == "/exec") {
        do_exec(s, query, req);
    } else if (path == "/fs") {
        do_fs(s, query, req);
    } else if (path == "/proc") {
        do_proc(s, query, req);
    } else if (path == "/config") {
        do_config(s, query);
    } else {
        reply(s, 404, "text/plain", "not found");
    }
}

static DWORD WINAPI client_thread(void *arg) {
    SOCKET s = static_cast<SOCKET>(reinterpret_cast<uintptr_t>(arg));
    InterlockedIncrement(&g_active);
    // The listening socket is non-blocking; an accepted socket can inherit FIONBIO and then the
    // first recv returns WSAEWOULDBLOCK before the request arrives, which this loop reads as EOF
    // and closes without replying (shows up as random ECONNRESET on the client). Force blocking.
    u_long blocking = 0;
    ioctlsocket(s, FIONBIO, &blocking);
    // SO_RCVTIMEO is a per-recv timeout on Windows: it does not bound the whole upload.
    // Reset it whenever bytes arrive, so a slow multi-GB body keeps going.
    auto arm_recv = [&]() {
        DWORD tv = 5000;
        setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char *>(&tv), sizeof tv);
    };
    arm_recv();
    int no = 1;
    setsockopt(s, IPPROTO_TCP, TCP_NODELAY, reinterpret_cast<const char *>(&no), sizeof no);
    std::string data;
    char buf[8192];
    size_t hdr_end = std::string::npos, content_len = 0;
    for (;;) {
        int k = recv(s, buf, sizeof buf, 0);
        if (k <= 0) break;
        arm_recv();
        data.append(buf, static_cast<size_t>(k));
        if (hdr_end == std::string::npos) {
            hdr_end = data.find("\r\n\r\n");
            if (hdr_end != std::string::npos) {
                std::string head = data.substr(0, hdr_end);
                size_t pos = 0;
                while (pos < head.size()) {
                    size_t e = head.find("\r\n", pos);
                    std::string line = head.substr(pos, e == std::string::npos ? std::string::npos : e - pos);
                    pos = e == std::string::npos ? head.size() : e + 2;
                    size_t c = line.find(':');
                    if (c == std::string::npos) continue;
                    std::string hn = line.substr(0, c);
                    for (auto &ch : hn) ch = static_cast<char>(tolower(static_cast<unsigned char>(ch)));
                    std::string hv = line.substr(c + 1);
                    while (!hv.empty() && (hv.front() == ' ' || hv.front() == '\t')) hv.erase(hv.begin());
                    if (hn == "content-length") content_len = static_cast<size_t>(strtoull(hv.c_str(), nullptr, 10));
                }
            } else if (data.size() > 65536) {
                break;
            }
        }
        if (hdr_end != std::string::npos) {
            size_t total = hdr_end + 4 + content_len;
            if (data.size() >= total) break;
        }
    }
    if (hdr_end != std::string::npos) {
        HttpReq req;
        std::string head = data.substr(0, hdr_end);
        size_t first_e = head.find("\r\n");
        std::string first = head.substr(0, first_e);
        size_t sp1 = first.find(' ');
        size_t sp2 = sp1 == std::string::npos ? std::string::npos : first.find(' ', sp1 + 1);
        if (sp1 != std::string::npos) {
            req.method = first.substr(0, sp1);
            req.target = sp2 == std::string::npos ? first.substr(sp1 + 1) : first.substr(sp1 + 1, sp2 - sp1 - 1);
        }
        size_t pos = first_e == std::string::npos ? head.size() : first_e + 2;
        while (pos < head.size()) {
            size_t e = head.find("\r\n", pos);
            std::string line = head.substr(pos, e == std::string::npos ? std::string::npos : e - pos);
            pos = e == std::string::npos ? head.size() : e + 2;
            size_t c = line.find(':');
            if (c == std::string::npos) continue;
            std::string hn = line.substr(0, c);
            for (auto &ch : hn) ch = static_cast<char>(tolower(static_cast<unsigned char>(ch)));
            std::string hv = line.substr(c + 1);
            while (!hv.empty() && (hv.front() == ' ' || hv.front() == '\t')) hv.erase(hv.begin());
            req.headers[hn] = hv;
        }
        size_t qm = req.target.find('?');
        if (qm != std::string::npos) {
            req.path = req.target.substr(0, qm);
            req.query = req.target.substr(qm + 1);
        } else {
            req.path = req.target;
        }
        size_t body_start = hdr_end + 4;
        if (data.size() > body_start) {
            size_t n = data.size() - body_start;
            req.body = data.substr(body_start, std::min(n, content_len ? content_len : n));
        }
        handle_request(s, req);
    }
    closesocket(s);
    InterlockedDecrement(&g_active);
    return 0;
}

// ---- main -------------------------------------------------------------------------------------

int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR, int) {
    bool had_conf = false;
    bool need_write = false;
    if (read_conf(g_port, g_key, g_fps, g_quality, g_maxw, had_conf)) {
        pnt_log("config: %s", w2u(conf_path()).c_str());
    }
    int argc = 0;
    LPWSTR *wargv = CommandLineToArgvW(GetCommandLineW(), &argc);
    char **argv = nullptr;
    if (wargv && argc > 0) {
        argv = static_cast<char **>(calloc(static_cast<size_t>(argc), sizeof(char *)));
        for (int i = 0; i < argc; ++i) {
            int need = WideCharToMultiByte(CP_UTF8, 0, wargv[i], -1, nullptr, 0, nullptr, nullptr);
            if (need <= 0) continue;
            argv[i] = static_cast<char *>(malloc(static_cast<size_t>(need)));
            WideCharToMultiByte(CP_UTF8, 0, wargv[i], -1, argv[i], need, nullptr, nullptr);
        }
    }
    if (argc > 1 && argv && argv[1]) g_port = atoi(argv[1]);
    if (argc > 2 && argv && argv[2]) g_fps = atoi(argv[2]);
    if (argc > 3 && argv && argv[3]) g_quality = atoi(argv[3]);
    if (argc > 4 && argv && argv[4]) g_maxw = atoi(argv[4]);
    if (wargv) LocalFree(wargv);
    if (const char *e = getenv("PNTVIEW_PORT")) g_port = atoi(e);
    if (const char *e = getenv("PNTVIEW_FPS")) g_fps = atoi(e);
    if (const char *e = getenv("PNTVIEW_Q")) g_quality = atoi(e);
    if (const char *e = getenv("PNTVIEW_MAXW")) g_maxw = atoi(e);
    if (g_key.empty() || g_key.size() < 8) { g_key = make_key(); need_write = true; }
    if (g_port < 1 || g_port > 65535) g_port = 8590;
    if (g_fps < 1 || g_fps > 60) g_fps = 10;
    if (g_quality < 1 || g_quality > 95) g_quality = 60;
    if (g_maxw < 0) g_maxw = 0;
    if (!had_conf) need_write = true;
    if (need_write) {
        write_conf();
        pnt_log("created config %s (port %d)", w2u(conf_path()).c_str(), g_port);
    }

    ensure_autostart();

    WSADATA wsa;
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) {
        pnt_log("WSAStartup failed");
        return 1;
    }
    SOCKET ls = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (ls == INVALID_SOCKET) {
        pnt_log("socket failed: %d", WSAGetLastError());
        return 1;
    }
    // Winsock sockets are inheritable by default on Windows. pnt_exec starts cmd.exe with
    // handle inheritance, so without this every child would hold a copy of the listening
    // socket and keep the port bound after pntview exits (bind 10048 forever).
    SetHandleInformation(reinterpret_cast<HANDLE>(ls), HANDLE_FLAG_INHERIT, 0);
    int on = 1;
    setsockopt(ls, SOL_SOCKET, SO_REUSEADDR, reinterpret_cast<const char *>(&on), sizeof on);
    sockaddr_in addr;
    memset(&addr, 0, sizeof addr);
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_ANY);
    addr.sin_port = htons(static_cast<u_short>(g_port));
    // Retry for a few seconds: a just-killed old instance may still hold the port.
    bool bound = false;
    for (int attempt = 0; attempt < 20; ++attempt) {
        if (bind(ls, reinterpret_cast<sockaddr *>(&addr), sizeof addr) == 0) {
            bound = true;
            break;
        }
        int err = WSAGetLastError();
        if (attempt == 0) pnt_log("bind %d failed: %d (retrying)", g_port, err);
        Sleep(500);
    }
    if (!bound) {
        pnt_log("bind %d gave up", g_port);
        return 1;
    }
    if (listen(ls, 16) != 0) {
        pnt_log("listen failed: %d", WSAGetLastError());
        return 1;
    }
    HANDLE cap = CreateThread(nullptr, 0, capture_thread, nullptr, 0, nullptr);
    if (cap) CloseHandle(cap);
    pnt_log("listening: http://127.0.0.1:%d/  (fps=%d q=%d maxw=%d)", g_port, g_fps, g_quality, g_maxw);
    // A non-blocking accept loop: it cannot be left waiting on a listen request that never comes back.
    u_long nonblock = 1;
    ioctlsocket(ls, FIONBIO, &nonblock);
    for (;;) {
        heartbeat_and_stats();
        SOCKET c = accept(ls, nullptr, nullptr);
        if (c == INVALID_SOCKET) {
            Sleep(10);
            continue;
        }
        g_accepts++;
        SetHandleInformation(reinterpret_cast<HANDLE>(c), HANDLE_FLAG_INHERIT, 0);
        HANDLE t = CreateThread(nullptr, 0, client_thread,
                                reinterpret_cast<void *>(static_cast<uintptr_t>(c)), 0, nullptr);
        if (t) CloseHandle(t);
        else { g_thread_fail++; pnt_log("CreateThread failed: %lu", GetLastError()); closesocket(c); }
    }
}

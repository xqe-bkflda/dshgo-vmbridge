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
//   host=0.0.0.0   (listen address; 127.0.0.1 for loopback only, LAN IP or 0.0.0.0 for LAN)
// Overrides: argv [port] [fps] [quality] [maxwidth], env PNTVIEW_PORT/FPS/Q/MAXW/HOST.
// All endpoints except "/" need key: header X-Pnt-Key or query ?key=.

#define WIN32_LEAN_AND_MEAN
#define _CRT_SECURE_NO_WARNINGS
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <iphlpapi.h>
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
#include <functional>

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

// ---- shortcuts ------------------------------------------------------------------------------
// Desktop + both Start Menu folders get "pntview.lnk" and "pntwatch.lnk" the first time the
// viewer starts inside PocketNT, so the user can launch them without browsing D:.

static bool lnk_matches(const std::wstring &lnk, const std::wstring &target) {
    IShellLinkW *psl = nullptr;
    HRESULT hr = CoCreateInstance(CLSID_ShellLink, nullptr, CLSCTX_INPROC_SERVER, IID_IShellLinkW,
                                  reinterpret_cast<void **>(&psl));
    if (FAILED(hr) || !psl) return false;
    bool ok = false;
    IPersistFile *pf = nullptr;
    if (SUCCEEDED(psl->QueryInterface(IID_IPersistFile, reinterpret_cast<void **>(&pf))) && pf) {
        if (SUCCEEDED(pf->Load(lnk.c_str(), STGM_READ))) {
            wchar_t buf[MAX_PATH * 2] = {};
            if (SUCCEEDED(psl->GetPath(buf, MAX_PATH, nullptr, 0)) && _wcsicmp(buf, target.c_str()) == 0) ok = true;
        }
        pf->Release();
    }
    psl->Release();
    return ok;
}

static void ensure_lnk(const std::wstring &lnk, const std::wstring &target, const std::wstring &workdir) {
    if (lnk_matches(lnk, target)) return;
    IShellLinkW *psl = nullptr;
    if (FAILED(CoCreateInstance(CLSID_ShellLink, nullptr, CLSCTX_INPROC_SERVER, IID_IShellLinkW,
                                reinterpret_cast<void **>(&psl))) || !psl) return;
    psl->SetPath(target.c_str());
    psl->SetWorkingDirectory(workdir.c_str());
    IPersistFile *pf = nullptr;
    if (SUCCEEDED(psl->QueryInterface(IID_IPersistFile, reinterpret_cast<void **>(&pf))) && pf) {
        pf->Save(lnk.c_str(), TRUE);
        pf->Release();
    }
    psl->Release();
}

static void create_shortcuts() {
    wchar_t exeW[MAX_PATH] = {};
    DWORD n = GetModuleFileNameW(nullptr, exeW, MAX_PATH);
    if (!n) return;
    std::wstring exe(exeW, n);
    std::wstring dir = exe_dir_w();
    std::wstring watch = dir + L"\\pntwatch.exe";
    bool haveWatch = GetFileAttributesW(watch.c_str()) != INVALID_FILE_ATTRIBUTES;
    int folders[3] = { CSIDL_DESKTOPDIRECTORY, CSIDL_PROGRAMS, CSIDL_COMMON_PROGRAMS };
    for (int csidl : folders) {
        wchar_t fol[MAX_PATH] = {};
        if (FAILED(SHGetFolderPathW(nullptr, csidl, nullptr, 0, fol))) continue;
        std::wstring f(fol);
        ensure_lnk(f + L"\\pntview.lnk", exe, dir);
        if (haveWatch) ensure_lnk(f + L"\\pntwatch.lnk", watch, dir);
    }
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
static std::string g_host = "0.0.0.0";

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

static bool read_conf(int &port, std::string &key, int &fps, int &q, int &maxw, std::string &host, bool &had_file) {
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
        else if (k == "host" && !v.empty()) host = v;
    }
    return true;
}

static void write_conf_vals(int port, const std::string &key, int fps, int q, int maxw, const std::string &host) {
    std::wstring p = conf_path();
    FILE *f = _wfopen(p.c_str(), L"wb");
    if (!f) {
        pnt_log("cannot write %s", w2u(p).c_str());
        return;
    }
    fprintf(f, "port=%d\nkey=%s\nfps=%d\nquality=%d\nmaxwidth=%d\nhost=%s\n", port, key.c_str(), fps, q, maxw, host.c_str());
    fclose(f);
}

static void write_conf() {
    write_conf_vals(g_port, g_key, g_fps, g_quality, g_maxw, g_host);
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
        FILE *f = _wfopen(p.c_str(), L"wb");
        if (f) {
            fprintf(f, "%llu\n", now);
            fclose(f);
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
        if (limit > (256ull << 20)) limit = 256ull << 20;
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
             "\"port\":%d,\"host\":\"%s\",\"user\":\"%s\",\"os\":\"%s\",\"admin\":%s,\"weekday\":\"%s\"}",
             sw, sh, fw, fh, gen, g_fps, g_quality, g_maxw, static_cast<unsigned long long>(bytes),
             g_port, json_esc(g_host).c_str(), json_esc(user).c_str(), json_esc(os).c_str(), admin ? "true" : "false", weekly.c_str());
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
        std::string fhost = g_host;
        {
            int d1 = 0, d2 = 0, d3 = 0;
            bool hf = false;
            if (read_conf(fport, fkey, d1, d2, d3, fhost, hf)) {
                if (fport < 1 || fport > 65535) fport = g_port;
                if (fkey.size() < 8) fkey = g_key;
                if (fhost.empty()) fhost = g_host;
            }
        }
        write_conf_vals(fport, fkey, g_fps, g_quality, g_maxw, fhost);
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

// ---- inject: shellcode injection into a running PocketNT guest process -----------------------
// Uses the classic chain NtOpenProcess / NtAllocateVirtualMemory / NtWriteVirtualMemory /
// NtProtectVirtualMemory / NtQueueApcThread. Target may be self or a child; PocketNT's kernel
// handles remote memory via process_vm_writev internally, no kernel driver involved.
//
// GET /inject?pid=1234&shellcode=506e74...    (hex string, even length)
// POST /inject?pid=1234                       (raw binary body)
// GET /inject?op=status&pid=1234              (page list: base/size/protect/state)
// GET /inject?op=free&pid=1234&base=0x...     (free a previously allocated region)

static std::string hex_to_bytes(const std::string &hex) {
    std::string out;
    auto nib = [](char c) -> int {
        if (c >= '0' && c <= '9') return c - '0';
        if (c >= 'a' && c <= 'f') return c - 'a' + 10;
        if (c >= 'A' && c <= 'F') return c - 'A' + 10;
        return -1;
    };
    if (hex.size() & 1) return out;
    for (size_t i = 0; i + 1 < hex.size(); i += 2) {
        int hi = nib(hex[i]), lo = nib(hex[i + 1]);
        if (hi < 0 || lo < 0) return std::string();
        out.push_back(static_cast<char>((hi << 4) | lo));
    }
    return out;
}

// ---- scan session & remote helpers shared by /inject ----------------------------------------

struct ScanState {
    std::mutex m;
    std::vector<uintptr_t> addrs;
};
static ScanState g_scan;

static int val_size(const std::string &t) {
    if (t == "int8") return 1;
    if (t == "int16") return 2;
    if (t == "int32" || t == "float") return 4;
    return 8; // int64, double
}

static bool buf_to_val(const unsigned char *p, const std::string &t, double &out) {
    if (t == "int8") { int8_t v; memcpy(&v, p, 1); out = v; }
    else if (t == "int16") { int16_t v; memcpy(&v, p, 2); out = v; }
    else if (t == "int32") { int32_t v; memcpy(&v, p, 4); out = v; }
    else if (t == "int64") { int64_t v; memcpy(&v, p, 8); out = static_cast<double>(v); }
    else if (t == "float") { float v; memcpy(&v, p, 4); out = v; }
    else { double v; memcpy(&v, p, 8); out = v; }
    return true;
}

static bool cmp_val(double a, double b, const std::string &cond) {
    if (cond == "lt") return a < b;
    if (cond == "gt") return a > b;
    if (cond == "le") return a <= b;
    if (cond == "ge") return a >= b;
    if (cond == "ne") return a != b;
    return a == b;
}

static HANDLE pick_thread(DWORD pid, DWORD tid_pref) {
    if (tid_pref) {
        HANDLE t = OpenThread(THREAD_SET_CONTEXT, FALSE, tid_pref);
        if (t) return t;
    }
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
    if (snap == INVALID_HANDLE_VALUE) return nullptr;
    THREADENTRY32 te{};
    te.dwSize = sizeof te;
    HANDLE out = nullptr;
    if (Thread32First(snap, &te)) {
        do {
            if (te.th32OwnerProcessID == pid) {
                out = OpenThread(THREAD_SET_CONTEXT, FALSE, te.th32ThreadID);
                if (out) break;
            }
        } while (Thread32Next(snap, &te));
    }
    CloseHandle(snap);
    return out;
}

static uintptr_t remote_module_base(HANDLE h, const char *suffix_lower) {
    HMODULE hmods[512];
    DWORD needed = 0;
    if (!EnumProcessModulesEx(h, hmods, sizeof hmods, &needed, LIST_MODULES_ALL)) return 0;
    int cnt = static_cast<int>(needed / sizeof(HMODULE));
    if (cnt > 512) cnt = 512;
    size_t n = strlen(suffix_lower);
    for (int i = 0; i < cnt; ++i) {
        wchar_t name[MAX_PATH];
        DWORD ln = GetModuleFileNameExW(h, hmods[i], name, MAX_PATH);
        std::string u = w2u(std::wstring(name, ln));
        for (char &c : u) c = static_cast<char>(tolower(static_cast<unsigned char>(c)));
        if (u.size() >= n && u.compare(u.size() - n, n, suffix_lower) == 0) {
            MODULEINFO mi{};
            if (GetModuleInformation(h, hmods[i], &mi, sizeof mi))
                return reinterpret_cast<uintptr_t>(mi.lpBaseOfDll);
        }
    }
    return 0;
}

// Resolve an export of a DLL mapped in another process: parse the remote PE headers and
// export directory through ReadProcessMemory, then return base + rva of the function.
static uintptr_t remote_proc_addr(HANDLE h, uintptr_t base, const char *name) {
    unsigned char hdr[4096];
    SIZE_T got = 0;
    if (!ReadProcessMemory(h, reinterpret_cast<LPCVOID>(base), hdr, sizeof hdr, &got) || got < 0x400) return 0;
    if (hdr[0] != 'M' || hdr[1] != 'Z') return 0;
    DWORD e = *(const DWORD *)(hdr + 0x3C);
    if (e + 248 > sizeof hdr || hdr[e] != 'P' || hdr[e + 1] != 'E') return 0;
    WORD opt = static_cast<WORD>(e + 24);
    WORD magic = *(const WORD *)(hdr + opt);
    DWORD exp_rva = 0, size_of_image = 0;
    if (magic == 0x20b) {
        size_of_image = *(const DWORD *)(hdr + opt + 56);
        exp_rva = *(const DWORD *)(hdr + opt + 112);
    } else if (magic == 0x10b) {
        size_of_image = *(const DWORD *)(hdr + opt + 56);
        exp_rva = *(const DWORD *)(hdr + opt + 96);
    } else return 0;
    if (!exp_rva || !size_of_image || size_of_image > (32u << 20)) return 0;
    std::vector<unsigned char> img(size_of_image);
    if (!ReadProcessMemory(h, reinterpret_cast<LPCVOID>(base), img.data(), size_of_image, &got) ||
        got < static_cast<SIZE_T>(exp_rva) + 40) return 0;
    // The target image is already mapped at `base`, so RVA == offset from base.
    // ReadProcessMemory(base..base+size_of_image) gives us a flat image where every
    // RVA is directly an index into img — no file-offset translation needed. The old
    // rva2off applied on-disk `raw` offsets, which are wrong for mapped images and
    // made every remote export lookup fail (LoadLibraryW / timehook / gtickfrozen).
    auto rva2off = [&](DWORD rva) -> DWORD {
        return (rva < size_of_image) ? rva : 0;
    };
    DWORD d = rva2off(exp_rva);
    if (!d || d + 40 > img.size()) return 0;
    DWORD nNames = *(const DWORD *)(img.data() + d + 24);
    DWORD funcsR = *(const DWORD *)(img.data() + d + 28);
    DWORD namesR = *(const DWORD *)(img.data() + d + 32);
    DWORD ordsR = *(const DWORD *)(img.data() + d + 36);
    DWORD fOff = rva2off(funcsR), nOff = rva2off(namesR), oOff = rva2off(ordsR);
    if (!fOff || !nOff || !oOff) return 0;
    std::string lname = name;
    for (char &c : lname) c = static_cast<char>(tolower(static_cast<unsigned char>(c)));
    for (DWORD i = 0; i < nNames; ++i) {
        if (nOff + (i + 1) * 4 > img.size()) break;
        DWORD nameR = *(const DWORD *)(img.data() + nOff + i * 4);
        DWORD no = rva2off(nameR);
        if (!no || no + 64 > img.size()) continue;
        const char *s = reinterpret_cast<const char *>(img.data() + no);
        size_t len = 0;
        while (len < 64 && s[len]) ++len;
        std::string cur(s, len);
        for (char &c : cur) c = static_cast<char>(tolower(static_cast<unsigned char>(c)));
        if (cur == lname) {
            if (oOff + (i + 1) * 2 > img.size() || fOff + (i + 1) * 4 > img.size()) return 0;
            WORD ord = *(const WORD *)(img.data() + oOff + i * 2);
            DWORD fRva = *(const DWORD *)(img.data() + fOff + static_cast<DWORD>(ord) * 4);
            return base + fRva;
        }
    }
    return 0;
}

// ---- windows & clipboard ---------------------------------------------------------------------

struct WinEnumCtx {
    DWORD pid;
    bool all;
    std::string out;
    int n;
};

static BOOL CALLBACK enum_win_cb(HWND hwnd, LPARAM lp) {
    WinEnumCtx *ctx = reinterpret_cast<WinEnumCtx *>(lp);
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    if (!ctx->all && pid != ctx->pid) return TRUE;
    wchar_t title[256] = {}, cls[256] = {};
    GetWindowTextW(hwnd, title, 256);
    GetClassNameW(hwnd, cls, 256);
    bool vis = IsWindowVisible(hwnd) != 0;
    RECT r{};
    GetWindowRect(hwnd, &r);
    char line[768];
    snprintf(line, sizeof line,
             "{\"hwnd\":\"0x%llx\",\"pid\":%lu,\"visible\":%s,\"title\":\"%s\",\"class\":\"%s\",\"rect\":[%ld,%ld,%ld,%ld]}",
             static_cast<unsigned long long>(reinterpret_cast<uintptr_t>(hwnd)), pid, vis ? "true" : "false",
             json_esc(w2u(title)).c_str(), json_esc(w2u(cls)).c_str(),
             static_cast<long>(r.left), static_cast<long>(r.top),
             static_cast<long>(r.right), static_cast<long>(r.bottom));
    if (!ctx->out.empty()) ctx->out += ",";
    ctx->out += line;
    if (++ctx->n >= 256) return FALSE;
    return TRUE;
}

static void do_windows(SOCKET s, const std::string &q) {
    std::string op;
    param(q, "op", op);
    if (op.empty()) op = "list";

    if (op == "list") {
        WinEnumCtx ctx{};
        ctx.pid = static_cast<DWORD>(param_int(q, "pid", 0));
        ctx.all = ctx.pid == 0;
        EnumWindows(enum_win_cb, reinterpret_cast<LPARAM>(&ctx));
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"windows\":[") + ctx.out + "]}");
        return;
    }

    if (op == "msglist") {
        reply(s, 200, "application/json; charset=utf-8",
              "{\"ok\":true,\"common\":{"
              "\"WM_COMMAND\":\"0x0111 (wp=control id or menu id)\","
              "\"WM_SYSCOMMAND\":\"0x0112 (wp=SC_MINIMIZE 0xF020, SC_MAXIMIZE 0xF030, SC_CLOSE 0xF060)\","
              "\"WM_KEYDOWN\":\"0x0100 (wp=vk, lp=scan|flags)\","
              "\"WM_CHAR\":\"0x0102 (wp=char)\","
              "\"WM_CLOSE\":\"0x0010\",\"WM_QUIT\":\"0x0012\","
              "\"WM_TIMER\":\"0x0113\",\"WM_PAINT\":\"0x000F\"}}");
        return;
    }

    std::string hstr;
    param(q, "hwnd", hstr);
    uintptr_t hwnd_v = strtoull(hstr.c_str(), nullptr, 0);
    HWND hwnd = reinterpret_cast<HWND>(hwnd_v);
    if (!hwnd || !IsWindow(hwnd)) {
        reply_json_err(s, 400, "hwnd is required (get one from op=list)");
        return;
    }

    if (op == "move") {
        int x = param_int(q, "x", -1), y = param_int(q, "y", -1);
        int w = param_int(q, "w", -1), h2 = param_int(q, "h", -1);
        RECT r{};
        GetWindowRect(hwnd, &r);
        if (x < 0) x = r.left;
        if (y < 0) y = r.top;
        if (w <= 0) w = r.right - r.left;
        if (h2 <= 0) h2 = r.bottom - r.top;
        BOOL ok = SetWindowPos(hwnd, nullptr, x, y, w, h2, SWP_NOZORDER | SWP_NOACTIVATE);
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":") + (ok ? "true" : "false") + "}");
        return;
    }
    if (op == "top") {
        BOOL on = param_int(q, "on", 1) != 0;
        BOOL ok = SetWindowPos(hwnd, on ? HWND_TOPMOST : HWND_NOTOPMOST, 0, 0, 0, 0,
                               SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":") + (ok ? "true" : "false") + "}");
        return;
    }
    if (op == "show") {
        std::string mode;
        param(q, "mode", mode);
        int cmd = SW_SHOW;
        if (mode == "hide") cmd = SW_HIDE;
        else if (mode == "min") cmd = SW_MINIMIZE;
        else if (mode == "max") cmd = SW_MAXIMIZE;
        else if (mode == "restore") cmd = SW_RESTORE;
        ShowWindow(hwnd, cmd);
        reply(s, 200, "application/json; charset=utf-8", "{\"ok\":true}");
        return;
    }
    if (op == "close") {
        PostMessageW(hwnd, WM_CLOSE, 0, 0);
        reply(s, 200, "application/json; charset=utf-8", "{\"ok\":true}");
        return;
    }
    if (op == "title") {
        std::string t;
        param(q, "text", t);
        std::wstring w = u2w(t);
        BOOL ok = SetWindowTextW(hwnd, w.c_str());
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":") + (ok ? "true" : "false") + "}");
        return;
    }
    // msg: forge a window message. ?op=msg&hwnd=0x..&msg=0x0111&wp=10000&lp=0[&post=1]
    // msg=0x0111 (WM_COMMAND) wp=ID clicks a menu/button without touching the mouse.
    if (op == "msg") {
        std::string mstr, wpstr, lpstr;
        param(q, "msg", mstr);
        param(q, "wp", wpstr);
        param(q, "lp", lpstr);
        UINT m = static_cast<UINT>(strtoul(mstr.c_str(), nullptr, 0));
        WPARAM wp = static_cast<WPARAM>(strtoull(wpstr.c_str(), nullptr, 0));
        LPARAM lp = static_cast<LPARAM>(strtoull(lpstr.c_str(), nullptr, 0));
        if (!m) {
            reply_json_err(s, 400, "msg is required (0x..), e.g. msg=0x0111 WM_COMMAND");
            return;
        }
        bool post = param_int(q, "post", 1) != 0;
        BOOL ok = post ? PostMessageW(hwnd, m, wp, lp) : SendMessageW(hwnd, m, wp, lp);
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":") + (ok ? "true" : "false") +
              ",\"msg\":\"0x" + mstr + "\",\"posted\":" + (post ? "true" : "false") + "}");
        return;
    }
    reply_json_err(s, 400, "unknown op, use list/move/top/show/close/title/msg/msglist");
}

// ---- keyboard ------------------------------------------------------------------------------

static void do_keyboard(SOCKET s, const std::string &q) {
    std::string op;
    param(q, "op", op);
    if (op.empty()) op = "text";
    if (op == "text") {
        std::string t;
        param(q, "text", t);
        if (t.empty()) {
            reply_json_err(s, 400, "text is required");
            return;
        }
        std::wstring w = u2w(t);
        // send as unicode: for each char, KEYDOWN then KEYUP with UNICODE flag
        for (wchar_t c : w) {
            INPUT in[2] = {};
            in[0].type = INPUT_KEYBOARD;
            in[0].ki.wScan = static_cast<WORD>(c);
            in[0].ki.dwFlags = KEYEVENTF_UNICODE;
            in[1].type = INPUT_KEYBOARD;
            in[1].ki.wScan = static_cast<WORD>(c);
            in[1].ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
            SendInput(2, in, sizeof(INPUT));
            Sleep(5);
        }
        reply(s, 200, "application/json; charset=utf-8", "{\"ok\":true}");
        return;
    }
    if (op == "key") {
        // combo like "ctrl+s" or "enter"
        std::string k;
        param(q, "key", k);
        if (k.empty()) {
            reply_json_err(s, 400, "key is required");
            return;
        }
        std::vector<WORD> vks;
        bool ctrl = false, alt = false, shift = false;
        size_t pos = 0;
        bool first = true;
        while (pos < k.size()) {
            size_t e = k.find('+', pos);
            std::string part = k.substr(pos, e == std::string::npos ? std::string::npos : e - pos);
            for (auto &c : part) c = static_cast<char>(tolower(static_cast<unsigned char>(c)));
            if (part == "ctrl") ctrl = true;
            else if (part == "alt") alt = true;
            else if (part == "shift") shift = true;
            else if (part == "enter") vks.push_back(VK_RETURN);
            else if (part == "tab") vks.push_back(VK_TAB);
            else if (part == "esc") vks.push_back(VK_ESCAPE);
            else if (part == "space") vks.push_back(VK_SPACE);
            else if (part == "backspace") vks.push_back(VK_BACK);
            else if (part == "del") vks.push_back(VK_DELETE);
            else if (part == "up") vks.push_back(VK_UP);
            else if (part == "down") vks.push_back(VK_DOWN);
            else if (part == "left") vks.push_back(VK_LEFT);
            else if (part == "right") vks.push_back(VK_RIGHT);
            else if (part.size() == 1) vks.push_back(static_cast<WORD>(toupper(static_cast<unsigned char>(part[0]))));
            else if (part.size() == 5 && part.substr(0, 2) == "vk=") vks.push_back(static_cast<WORD>(strtoul(part.c_str() + 3, nullptr, 16)));
            else if (part.size() == 4 && part.substr(0, 2) == "f1") vks.push_back(VK_F1 + static_cast<WORD>(part[3] - '1'));
            pos = e == std::string::npos ? k.size() : e + 1;
            first = false;
        }
        if (vks.empty()) {
            reply_json_err(s, 400, "no key recognized");
            return;
        }
        std::vector<INPUT> seq;
        if (ctrl) { INPUT i{}; i.type = INPUT_KEYBOARD; i.ki.wVk = VK_CONTROL; seq.push_back(i); }
        if (alt) { INPUT i{}; i.type = INPUT_KEYBOARD; i.ki.wVk = VK_MENU; seq.push_back(i); }
        if (shift) { INPUT i{}; i.type = INPUT_KEYBOARD; i.ki.wVk = VK_SHIFT; seq.push_back(i); }
        for (WORD vk : vks) {
            INPUT i{};
            i.type = INPUT_KEYBOARD;
            i.ki.wVk = vk;
            seq.push_back(i);
            i.ki.dwFlags = KEYEVENTF_KEYUP;
            seq.push_back(i);
        }
        if (shift) { INPUT i{}; i.type = INPUT_KEYBOARD; i.ki.wVk = VK_SHIFT; i.ki.dwFlags = KEYEVENTF_KEYUP; seq.push_back(i); }
        if (alt) { INPUT i{}; i.type = INPUT_KEYBOARD; i.ki.wVk = VK_MENU; i.ki.dwFlags = KEYEVENTF_KEYUP; seq.push_back(i); }
        if (ctrl) { INPUT i{}; i.type = INPUT_KEYBOARD; i.ki.wVk = VK_CONTROL; i.ki.dwFlags = KEYEVENTF_KEYUP; seq.push_back(i); }
        UINT sent = SendInput(static_cast<UINT>(seq.size()), seq.data(), sizeof(INPUT));
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"sent\":") + std::to_string(sent) + "}");
        return;
    }
    reply_json_err(s, 400, "unknown op, use text/key");
}

// ---- registry ------------------------------------------------------------------------------

static void do_registry(SOCKET s, const std::string &q) {
    std::string op, path;
    param(q, "op", op);
    param(q, "path", path);
    if (op.empty()) op = "read";
    if (path.empty()) {
        reply_json_err(s, 400, "path is required (HKLM\\Software\\...)");
        return;
    }
    HKEY root = HKEY_CURRENT_USER;
    if (_strnicmp(path.c_str(), "HKLM", 4) == 0) root = HKEY_LOCAL_MACHINE;
    else if (_strnicmp(path.c_str(), "HKCR", 4) == 0) root = HKEY_CLASSES_ROOT;
    else if (_strnicmp(path.c_str(), "HKU", 3) == 0) root = HKEY_USERS;
    size_t slash = path.find('\\');
    std::string sub = slash == std::string::npos ? "" : path.substr(slash + 1);
    std::wstring wsub = u2w(sub);

    if (op == "read") {
        HKEY k;
        if (RegOpenKeyExW(root, wsub.c_str(), 0, KEY_READ, &k) != ERROR_SUCCESS) {
            reply_json_err(s, 404, "key not found");
            return;
        }
        std::string name;
        param(q, "name", name);
        std::string out;
        if (name.empty()) {
            // enumerate values
            DWORD i = 0;
            wchar_t vn[256];
            DWORD vnlen = 256, vt = 0, dsz = 0;
            for (;;) {
                vnlen = 256;
                dsz = 0;
                LONG r = RegEnumValueW(k, i++, vn, &vnlen, nullptr, &vt, nullptr, &dsz);
                if (r != ERROR_SUCCESS) break;
                std::vector<unsigned char> d(dsz ? dsz : 1);
                DWORD dsz2 = dsz;
                r = RegQueryValueExW(k, vn, nullptr, &vt, d.data(), &dsz2);
                if (r != ERROR_SUCCESS) continue;
                std::string vj = "\"\"";
                if (vt == REG_SZ || vt == REG_EXPAND_SZ) vj = "\"" + json_esc(w2u(reinterpret_cast<wchar_t *>(d.data()))) + "\"";
                else if (vt == REG_DWORD && dsz2 >= 4) vj = std::to_string(*reinterpret_cast<DWORD *>(d.data()));
                else if (vt == REG_QWORD && dsz2 >= 8) vj = std::to_string(*reinterpret_cast<unsigned long long *>(d.data()));
                else if (vt == REG_BINARY) {
                    std::string hx;
                    static const char *t2 = "0123456789abcdef";
                    for (unsigned char c : d) { hx += t2[c >> 4]; hx += t2[c & 15]; }
                    vj = "\"" + hx + "\"";
                }
                if (!out.empty()) out += ",";
                out += "\"" + json_esc(w2u(vn)) + "\":" + vj;
            }
            reply(s, 200, "application/json; charset=utf-8",
                  std::string("{\"ok\":true,\"values\":{") + out + "}}");
        } else {
            std::wstring wname = u2w(name);
            DWORD vt = 0, dsz = 0;
            if (RegQueryValueExW(k, wname.c_str(), nullptr, &vt, nullptr, &dsz) != ERROR_SUCCESS) {
                RegCloseKey(k);
                reply_json_err(s, 404, "value not found");
                return;
            }
            std::vector<unsigned char> d(dsz ? dsz : 1);
            if (RegQueryValueExW(k, wname.c_str(), nullptr, &vt, d.data(), &dsz) == ERROR_SUCCESS) {
                std::string vj = "\"\"";
                if (vt == REG_SZ || vt == REG_EXPAND_SZ) vj = "\"" + json_esc(w2u(reinterpret_cast<wchar_t *>(d.data()))) + "\"";
                else if (vt == REG_DWORD && dsz >= 4) vj = std::to_string(*reinterpret_cast<DWORD *>(d.data()));
                else if (vt == REG_QWORD && dsz >= 8) vj = std::to_string(*reinterpret_cast<unsigned long long *>(d.data()));
                else if (vt == REG_BINARY) {
                    std::string hx;
                    static const char *t2 = "0123456789abcdef";
                    for (unsigned char c : d) { hx += t2[c >> 4]; hx += t2[c & 15]; }
                    vj = "\"" + hx + "\"";
                }
                reply(s, 200, "application/json; charset=utf-8",
                      std::string("{\"ok\":true,\"name\":\"") + json_esc(name) + "\",\"type\":" +
                      std::to_string(vt) + ",\"value\":" + vj + "}");
            }
        }
        RegCloseKey(k);
        return;
    }
    if (op == "enum") {
        // enumerate subkey names of a key (for walking Uninstall etc.)
        HKEY k;
        if (RegOpenKeyExW(root, wsub.c_str(), 0, KEY_READ, &k) != ERROR_SUCCESS) {
            reply_json_err(s, 404, "key not found");
            return;
        }
        std::string out;
        DWORD i = 0;
        wchar_t sk[256];
        DWORD sklen = 256;
        while (RegEnumKeyExW(k, i++, sk, &sklen, nullptr, nullptr, nullptr, nullptr) == ERROR_SUCCESS) {
            sklen = 256;
            if (!out.empty()) out += ",";
            out += "\"" + json_esc(w2u(sk)) + "\"";
        }
        RegCloseKey(k);
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"keys\":[") + out + "]}");
        return;
    }
    if (op == "write") {
        std::string name, type, val;
        param(q, "name", name);
        param(q, "type", type);
        param(q, "value", val);
        if (type.empty()) type = "sz";
        HKEY k;
        if (RegCreateKeyExW(root, wsub.c_str(), 0, nullptr, REG_OPTION_NON_VOLATILE, KEY_SET_VALUE, nullptr, &k, nullptr) != ERROR_SUCCESS) {
            reply_json_err(s, 500, "cannot open/create key");
            return;
        }
        std::wstring wname = u2w(name);
        LONG r = ERROR_INVALID_PARAMETER;
        if (type == "sz" || type == "expand_sz") {
            std::wstring wv = u2w(val);
            r = RegSetValueExW(k, wname.c_str(), 0, type == "sz" ? REG_SZ : REG_EXPAND_SZ,
                               reinterpret_cast<const BYTE *>(wv.c_str()),
                               static_cast<DWORD>((wv.size() + 1) * sizeof(wchar_t)));
        } else if (type == "dword") {
            DWORD v = static_cast<DWORD>(strtoul(val.c_str(), nullptr, 0));
            r = RegSetValueExW(k, wname.c_str(), 0, REG_DWORD, reinterpret_cast<const BYTE *>(&v), 4);
        } else if (type == "qword") {
            unsigned long long v = strtoull(val.c_str(), nullptr, 0);
            r = RegSetValueExW(k, wname.c_str(), 0, REG_QWORD, reinterpret_cast<const BYTE *>(&v), 8);
        } else if (type == "binary") {
            std::string b = hex_to_bytes(val);
            r = RegSetValueExW(k, wname.c_str(), 0, REG_BINARY, reinterpret_cast<const BYTE *>(b.data()),
                               static_cast<DWORD>(b.size()));
        }
        RegCloseKey(k);
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":") + (r == ERROR_SUCCESS ? "true" : "false") + "}");
        return;
    }
    if (op == "delete") {
        std::string name;
        param(q, "name", name);
        HKEY k;
        if (RegOpenKeyExW(root, wsub.c_str(), 0, KEY_SET_VALUE, &k) == ERROR_SUCCESS) {
            LONG r = name.empty()
                         ? RegDeleteTreeW(k, nullptr)
                         : RegDeleteValueW(k, u2w(name).c_str());
            RegCloseKey(k);
            reply(s, 200, "application/json; charset=utf-8",
                  std::string("{\"ok\":") + (r == ERROR_SUCCESS ? "true" : "false") + "}");
        } else {
            reply_json_err(s, 500, "cannot open key");
        }
        return;
    }
    reply_json_err(s, 400, "unknown op, use read/write/delete");
}

// ---- /uninstall: Geek/RID-style uninstaller (ported from RID-Uninstaller rid-core) ----------
//
// GET /uninstall?op=list                                     installed programs
// GET /uninstall?op=uninstall&id=HKLM:64:<key>               run its uninstaller quietly
// GET /uninstall?op=scan&id=HKLM:64:<key>                    leftover files/registry
// GET /uninstall?op=delete&target=dir:<path>                 remove a leftover
//
// The list comes from the four Uninstall registry views (HKLM/HKCU x 64/32). Leftover scan
// follows RID's evidence model: the program's folder, its shortcuts, %AppData%-style data
// dirs and registry keys that match its name (or its publisher + name), autostart entries
// and services that run files from its folder. Name matching is whole-name only.

static std::string uni_key_of(const std::string &name) { return name; }

struct UniApp {
    std::string id, hive, keyname, name, version, publisher, install_location,
                uninstall_string, quiet_string, reg_path;
    bool is_32bit = false, is_msi = false, system_component = false;
    unsigned long long size_kb = 0;
};

static bool uni_reg_str(HKEY k, const wchar_t *name, std::string &out) {
    wchar_t buf[1024];
    DWORD sz = sizeof buf, vt = 0;
    if (RegQueryValueExW(k, name, nullptr, &vt, reinterpret_cast<BYTE *>(buf), &sz) != ERROR_SUCCESS
        || (vt != REG_SZ && vt != REG_EXPAND_SZ)) return false;
    out = w2u(std::wstring(buf));
    return true;
}
static bool uni_reg_dword(HKEY k, const wchar_t *name, DWORD &out) {
    DWORD sz = 4, vt = 0;
    if (RegQueryValueExW(k, name, nullptr, &vt, reinterpret_cast<BYTE *>(&out), &sz) != ERROR_SUCCESS || vt != REG_DWORD)
        return false;
    return true;
}

static void uni_collect(HKEY root, const char *hive_name, const char *sub, bool is32, std::vector<UniApp> &apps) {
    HKEY base;
    if (RegOpenKeyExW(root, u2w(sub).c_str(), 0, KEY_READ | (is32 ? KEY_WOW64_32KEY : KEY_WOW64_64KEY), &base) != ERROR_SUCCESS)
        return;
    DWORD i = 0;
    wchar_t sk[256];
    DWORD sklen = 256;
    while (RegEnumKeyExW(base, i++, sk, &sklen, nullptr, nullptr, nullptr, nullptr) == ERROR_SUCCESS) {
        sklen = 256;
        HKEY k;
        if (RegOpenKeyExW(base, sk, 0, KEY_READ | (is32 ? KEY_WOW64_32KEY : KEY_WOW64_64KEY), &k) != ERROR_SUCCESS)
            continue;
        UniApp a;
        a.hive = hive_name;
        a.keyname = w2u(sk);
        a.is_32bit = is32;
        uni_reg_str(k, L"DisplayName", a.name);
        uni_reg_str(k, L"DisplayVersion", a.version);
        uni_reg_str(k, L"Publisher", a.publisher);
        uni_reg_str(k, L"InstallLocation", a.install_location);
        uni_reg_str(k, L"UninstallString", a.uninstall_string);
        uni_reg_str(k, L"QuietUninstallString", a.quiet_string);
        uni_reg_dword(k, L"SystemComponent", *reinterpret_cast<DWORD *>(&a.system_component)); // best effort
        DWORD sysc = 0;
        uni_reg_dword(k, L"SystemComponent", sysc);
        a.system_component = sysc != 0;
        DWORD est = 0;
        if (uni_reg_dword(k, L"EstimatedSize", est)) a.size_kb = est;
        DWORD wi = 0;
        if (uni_reg_dword(k, L"WindowsInstaller", wi)) a.is_msi = wi != 0;
        if (a.is_msi) a.uninstall_string = "MsiExec.exe /X" + a.keyname;
        RegCloseKey(k);
        // The same key under WOW6432Node is a different entry only when the name differs.
        if (a.name.empty()) continue;
        std::string parent = a.name; // dedup key
        bool dup = false;
        for (auto &o : apps)
            if (o.keyname == a.keyname && o.hive == a.hive && o.is_32bit == a.is_32bit) { dup = true; break; }
        if (!dup) {
            a.id = std::string(hive_name) + ":" + (is32 ? "32" : "64") + ":" + a.keyname;
            a.reg_path = std::string(hive_name == std::string("HKLM") ? "HKEY_LOCAL_MACHINE" : "HKEY_CURRENT_USER")
                         + "\\" + sub + "\\" + a.keyname;
            apps.push_back(a);
        }
    }
    RegCloseKey(base);
}

// RID names.rs: comparison key = lower-case alphanumerics only, >= 4 chars, not generic.
static std::string uni_key_name(const std::string &s) {
    std::string r;
    for (char c : s)
        if (isalnum((unsigned char)c)) r += (char)tolower((unsigned char)c);
    return r;
}
static const char *kGeneric[] = {"update", "updater", "tools", "player", "setup", "install", "installer",
    "uninstall", "common", "config", "data", "temp", "cache", "logs", "client", "server", "driver",
    "drivers", "service", "application", "program", "programs", "windows", "microsoft", "system",
    "user", "users", "default", "desktop", "documents", "downloads", "games", "shared", "launcher", nullptr};
static bool uni_usable(const std::string &k) {
    if (k.size() < 4) return false;
    for (int i = 0; kGeneric[i]; ++i) if (k == kGeneric[i]) return false;
    return true;
}
// "TestZilla Browser" -> "testzillabrowser,testzilla": full key plus the last word, comma-joined.
// A folder must equal one of the keys whole — never a substring of the name.
static std::string uni_name_keys(const std::string &display) {
    std::string flat;
    int depth = 0;
    for (char c : display) {
        if (c == '(' || c == '[') { ++depth; continue; }
        if (c == ')' || c == ']') { --depth; continue; }
        if (depth == 0) flat += c;
    }
    std::string out, tok, first, last;
    for (size_t i = 0; i <= flat.size(); ++i) {
        if (i == flat.size() || isspace((unsigned char)flat[i])) {
            if (!tok.empty()) {
                std::string low = uni_key_name(tok);
                bool ver = !low.empty() && isdigit((unsigned char)low[0]) && low.find('.') != std::string::npos;
                if (!ver && low != "version" && low != "x64" && low != "x86" && low != "64bit" && low != "32bit") {
                    out += low;
                    if (first.empty()) first = low;
                    last = low;
                }
                tok.clear();
            }
        } else tok += flat[i];
    }
    if (!uni_usable(out)) return std::string();
    std::string keys = out;
    if (first != out && uni_usable(first)) keys += "," + first;
    if (last != out && last != first && uni_usable(last)) keys += "," + last;
    return keys;
}
static std::string uni_publisher_key(const std::string &publisher) {
    static const char *suffixes[] = {"inc", "llc", "ltd", "corp", "corporation", "co", "gmbh",
        "limited", "company", "sa", "ag", "srl", "pbc", "bv", nullptr};
    std::string out, tok;
    for (size_t i = 0; i <= publisher.size(); ++i) {
        if (i == publisher.size() || isspace((unsigned char)publisher[i]) || publisher[i] == ',') {
            if (!tok.empty()) {
                std::string k = uni_key_name(tok);
                bool suf = false;
                for (int j = 0; suffixes[j]; ++j) if (k == suffixes[j]) { suf = true; break; }
                if (!k.empty() && !suf) out += k;
                tok.clear();
            }
        } else tok += publisher[i];
    }
    return uni_usable(out) ? out : std::string();
}
static bool uni_names_program(const std::string &entry, const std::string &keys) {
    // keys is comma-joined; a folder matches when its whole name equals any key.
    if (keys.empty()) return false;
    std::string k = uni_key_name(entry);
    size_t at = 0;
    while (at <= keys.size()) {
        size_t c = keys.find(',', at);
        std::string one = keys.substr(at, c == std::string::npos ? std::string::npos : c - at);
        if (!one.empty() && k == one) return true;
        if (c == std::string::npos) break;
        at = c + 1;
    }
    return false;
}

static bool uni_dir_exists(const std::wstring &p) {
    DWORD a = GetFileAttributesW(p.c_str());
    return a != INVALID_FILE_ATTRIBUTES && (a & FILE_ATTRIBUTE_DIRECTORY);
}

static void do_uninstall(SOCKET s, const std::string &q) {
    std::string op, id, target;
    param(q, "op", op);
    param(q, "id", id);
    param(q, "target", target);
    if (op.empty()) op = "list";

    if (op == "list") {
        std::vector<UniApp> apps;
        const char *u64 = "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall";
        const char *u32 = "SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall";
        uni_collect(HKEY_LOCAL_MACHINE, "HKLM", u64, false, apps);
        uni_collect(HKEY_LOCAL_MACHINE, "HKLM", u32, true, apps);
        uni_collect(HKEY_CURRENT_USER, "HKCU", u64, false, apps);
        uni_collect(HKEY_CURRENT_USER, "HKCU", u32, true, apps);
        std::string out;
        for (auto &a : apps) {
            if (a.system_component) continue; // hidden entries out of the visible list
            if (!out.empty()) out += ",";
            char j[2048];
            snprintf(j, sizeof j,
                     "{\"id\":\"%s\",\"name\":\"%s\",\"version\":\"%s\",\"publisher\":\"%s\","
                     "\"sizeKb\":%llu,\"installLocation\":\"%s\",\"uninstallString\":\"%s\","
                     "\"quiet\":\"%s\",\"msi\":%s,\"regPath\":\"%s\"}",
                     json_esc(a.id).c_str(), json_esc(a.name).c_str(), json_esc(a.version).c_str(),
                     json_esc(a.publisher).c_str(), a.size_kb, json_esc(a.install_location).c_str(),
                     json_esc(a.uninstall_string).c_str(), json_esc(a.quiet_string).c_str(),
                     a.is_msi ? "true" : "false", json_esc(a.reg_path).c_str());
            out += j;
        }
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"apps\":[") + out + "]}");
        return;
    }

    if ((op == "scan" || op == "uninstall") && id.empty()) {
        reply_json_err(s, 400, "id is required (HKLM:64:<key>)");
        return;
    }

    // find the app by id
    UniApp app;
    bool found = false;
    if (!id.empty()) {
        std::vector<UniApp> apps;
        const char *u64 = "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall";
        const char *u32 = "SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall";
        uni_collect(HKEY_LOCAL_MACHINE, "HKLM", u64, false, apps);
        uni_collect(HKEY_LOCAL_MACHINE, "HKLM", u32, true, apps);
        uni_collect(HKEY_CURRENT_USER, "HKCU", u64, false, apps);
        uni_collect(HKEY_CURRENT_USER, "HKCU", u32, true, apps);
        for (auto &a : apps) if (a.id == id) { app = a; found = true; break; }
        if (!found) {
            reply_json_err(s, 404, "app id not found");
            return;
        }
    }

    if (op == "uninstall") {
        // kill nothing here; PocketNT has no AV locking files. Run the uninstaller.
        std::string cmd = app.quiet_string.empty() ? app.uninstall_string : app.quiet_string;
        if (cmd.empty() && !app.is_msi) {
            reply_json_err(s, 400, "no uninstall string");
            return;
        }
        // MSI: quiet via msiexec /x /qn
        if (app.is_msi) cmd = "msiexec.exe /x " + app.keyname + " /qn";
        else if (app.quiet_string.empty()) {
            // try common silent switches appended: NSIS /S, Inno /VERYSILENT, generic /S
            std::string lower = cmd; for (auto &c : lower) c = (char)tolower((unsigned char)c);
            if (lower.find("unins") != std::string::npos) cmd += " /S"; // NSIS default; Inno accepts /S as unknown-arg warning only
        }
        std::wstring wcmd = u2w(cmd);
        STARTUPINFOW si{};
        si.cb = sizeof si;
        PROCESS_INFORMATION pi{};
        // CreateProcess needs a writable command line
        std::vector<wchar_t> cl(wcmd.begin(), wcmd.end());
        cl.push_back(0);
        BOOL ok = CreateProcessW(nullptr, cl.data(), nullptr, nullptr, FALSE, 0, nullptr, nullptr, &si, &pi);
        if (!ok) {
            reply_json_err(s, 500, "cannot start uninstaller");
            return;
        }
        // wait up to 120 s for exit (uninstallers copy themselves and exit early; a job would be better)
        DWORD wr = WaitForSingleObject(pi.hProcess, 120000);
        DWORD code = 0;
        GetExitCodeProcess(pi.hProcess, &code);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"started\":\"") + json_esc(cmd) + "\",\"waited\":"
              + (wr == WAIT_TIMEOUT ? "false" : "true") + ",\"exitCode\":" + std::to_string(code)
              + ",\"next\":\"run op=scan for leftovers\"}");
        return;
    }

    if (op == "scan") {
        // RID scan.rs evidence model, simplified to what is certain:
        //  1. the program's folder (InstallLocation, or the uninstaller's folder)
        //  2. shortcuts in Start Menu / desktop whose target is in that folder
        //  3. data dirs named like the program under AppData roots / ProgramData
        //  4. registry keys SOFTWARE / SOFTWARE\WOW6432Node (HKCU+HKLM) named like it
        //  5. Run/RunOnce values and services whose ImagePath runs from the folder
        std::string keys = uni_name_keys(app.name), pubk = uni_publisher_key(app.publisher);
        std::string folder = app.install_location;
        std::string out;
        auto add = [&](const char *kind, const std::string &path, const char *evidence, bool certain) {
            if (!out.empty()) out += ",";
            char j[1200];
            snprintf(j, sizeof j, "{\"kind\":\"%s\",\"path\":\"%s\",\"evidence\":\"%s\",\"certain\":%s}",
                     kind, json_esc(path).c_str(), evidence, certain ? "true" : "false");
            out += j;
        };
        // 1. folder
        std::wstring wfolder = u2w(folder);
        if (!folder.empty() && uni_dir_exists(wfolder)) add("dir", folder, "install_location", true);
        else if (!app.uninstall_string.empty()) {
            // uninstaller folder heuristic
            size_t p = app.uninstall_string.find_last_of("\\/");
            if (p != std::string::npos && app.uninstall_string[0] == '"') {
                std::string exe = app.uninstall_string;
                if (!exe.empty() && exe[0] == '"') exe = exe.substr(1, exe.find('"', 1) - 1);
                size_t q2 = exe.find_last_of("\\/");
                if (q2 != std::string::npos) {
                    std::string dir = exe.substr(0, q2);
                    if (uni_dir_exists(u2w(dir)) && uni_names_program(dir.substr(dir.find_last_of("\\/") + 1), keys))
                        add("dir", dir, "uninstaller_folder", !folder.empty() ? false : true);
                }
            }
        }
        // 2+3. data dirs and shortcuts
        const char *roots[] = {
            "C:\\Users\\user\\AppData\\Roaming", "C:\\Users\\user\\AppData\\Local",
            "C:\\ProgramData", "C:\\Program Files\\Common Files"};
        for (const char *r : roots) {
            WIN32_FIND_DATAW fd{};
            std::wstring pat = u2w(std::string(r) + "\\*");
            HANDLE h = FindFirstFileW(pat.c_str(), &fd);
            if (h == INVALID_HANDLE_VALUE) continue;
            do {
                std::wstring nm(fd.cFileName);
                if (nm == L"." || nm == L"..") continue;
                std::string name = w2u(nm);
                std::string np = std::string(r) + "\\" + name;
                if (!(fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) continue;
                if (uni_names_program(name, keys)) add("dir", np, "name_match", true);
                else if (!pubk.empty() && uni_key_name(name) == pubk) {
                    // publisher folder: check its children
                    WIN32_FIND_DATAW fd2{};
                    HANDLE h2 = FindFirstFileW(u2w(np + "\\*").c_str(), &fd2);
                    if (h2 == INVALID_HANDLE_VALUE) continue;
                    do {
                        std::wstring n2(fd2.cFileName);
                        if (n2 == L"." || n2 == L"..") continue;
                        std::string child = w2u(n2);
                        if ((fd2.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) && uni_names_program(child, keys))
                            add("dir", np + "\\" + child, "publisher_and_name", true);
                    } while (FindNextFileW(h2, &fd2));
                    FindClose(h2);
                }
            } while (FindNextFileW(h, &fd));
            FindClose(h);
        }
        // 4. registry keys named like the program
        for (const char *hk : {"HKCU\\SOFTWARE", "HKLM\\SOFTWARE", "HKLM\\SOFTWARE\\WOW6432Node", "HKCU\\SOFTWARE\\WOW6432Node"}) {
            HKEY base;
            const char *sub = strchr(hk, '\\') + 1;
            HKEY rt = hk[0] == 'H' && hk[1] == 'K' && hk[2] == 'L' ? HKEY_LOCAL_MACHINE : HKEY_CURRENT_USER;
            if (RegOpenKeyExW(rt, u2w(sub).c_str(), 0, KEY_READ, &base) != ERROR_SUCCESS) continue;
            DWORD i = 0;
            wchar_t sk[256];
            DWORD sklen = 256;
            while (RegEnumKeyExW(base, i++, sk, &sklen, nullptr, nullptr, nullptr, nullptr) == ERROR_SUCCESS) {
                sklen = 256;
                std::string nm = w2u(sk);
                if (uni_names_program(nm, keys)) add("reg", std::string(hk) + "\\" + nm, "name_match", true);
            }
            RegCloseKey(base);
        }
        // 5. autostart + services running from the folder
        if (!folder.empty()) {
            std::string fl = folder; for (auto &c : fl) c = (char)tolower((unsigned char)c);
            for (const char *rk : {"HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run",
                                   "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run"}) {
                HKEY k;
                HKEY rt = rk[3] == 'L' ? HKEY_LOCAL_MACHINE : HKEY_CURRENT_USER;
                if (RegOpenKeyExW(rt, u2w(rk + 5).c_str(), 0, KEY_READ, &k) != ERROR_SUCCESS) continue;
                DWORD i = 0;
                wchar_t vn[256];
                DWORD vnlen = 256, vt = 0, dsz = 0;
                wchar_t data[1024];
                for (;;) {
                    vnlen = 256;
                    dsz = sizeof data;
                    if (RegEnumValueW(k, i++, vn, &vnlen, nullptr, &vt, reinterpret_cast<BYTE *>(data), &dsz) != ERROR_SUCCESS) break;
                    if (vt != REG_SZ) continue;
                    std::string v = w2u(data);
                    std::string vl = v; for (auto &c : vl) c = (char)tolower((unsigned char)c);
                    if (vl.rfind(fl, 0) == 0) add("run_value", std::string(rk) + "\\" + w2u(vn), "runs_from_folder", true);
                }
                RegCloseKey(k);
            }
            HKEY svcs;
            if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, L"SYSTEM\\CurrentControlSet\\Services", 0, KEY_READ, &svcs) == ERROR_SUCCESS) {
                DWORD i = 0;
                wchar_t sk[256];
                DWORD sklen = 256;
                while (RegEnumKeyExW(svcs, i++, sk, &sklen, nullptr, nullptr, nullptr, nullptr) == ERROR_SUCCESS) {
                    sklen = 256;
                    HKEY k;
                    if (RegOpenKeyExW(svcs, sk, 0, KEY_READ, &k) != ERROR_SUCCESS) continue;
                    wchar_t img[1024];
                    DWORD sz = sizeof img, vt = 0;
                    if (RegQueryValueExW(k, L"ImagePath", nullptr, &vt, reinterpret_cast<BYTE *>(img), &sz) == ERROR_SUCCESS && vt == REG_SZ) {
                        std::string p = w2u(img);
                        std::string pl = p; for (auto &c : pl) c = (char)tolower((unsigned char)c);
                        if (pl.rfind(fl, 0) == 0) add("service", w2u(sk), "runs_from_folder", true);
                    }
                    RegCloseKey(k);
                }
                RegCloseKey(svcs);
            }
        }
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"id\":\"") + json_esc(id) + "\",\"leftovers\":[" + out + "]}");
        return;
    }

    if (op == "delete") {
        // target=dir:<path> | file:<path> | reg:<key path> | run_value:<key>\<value> | service:<name>
        size_t c = target.find(':');
        if (c == std::string::npos) {
            reply_json_err(s, 400, "target must be kind:path");
            return;
        }
        std::string kind = target.substr(0, c), rest = target.substr(c + 1);
        if (kind == "dir" || kind == "file") {
            std::wstring wp = u2w(rest);
            DWORD a = GetFileAttributesW(wp.c_str());
            if (a == INVALID_FILE_ATTRIBUTES) {
                reply_json_err(s, 404, "target not found");
                return;
            }
            if (a & FILE_ATTRIBUTE_DIRECTORY) {
                // recursive delete
                std::wstring pat = wp + L"\\*";
                WIN32_FIND_DATAW fd{};
                HANDLE h = FindFirstFileW(pat.c_str(), &fd);
                if (h != INVALID_HANDLE_VALUE) {
                    do {
                        std::wstring nm(fd.cFileName);
                        if (nm == L"." || nm == L"..") continue;
                        std::wstring child = wp + L"\\" + nm;
                        if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
                            // recurse by building a sub-request path (simplest: RemoveDirectory fails on non-empty, so shell out)
                            std::string cmd = "cmd.exe /c rd /s /q \"" + rest + "\\" + w2u(nm) + "\"";
                            STARTUPINFOW si2{};
                            si2.cb = sizeof si2;
                            PROCESS_INFORMATION pi2{};
                            std::vector<wchar_t> cl(u2w(cmd).begin(), u2w(cmd).end());
                            cl.push_back(0);
                            if (CreateProcessW(nullptr, cl.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &si2, &pi2)) {
                                WaitForSingleObject(pi2.hProcess, 30000);
                                CloseHandle(pi2.hThread);
                                CloseHandle(pi2.hProcess);
                            }
                        } else
                            DeleteFileW(child.c_str());
                    } while (FindNextFileW(h, &fd));
                    FindClose(h);
                }
                BOOL ok = RemoveDirectoryW(wp.c_str());
                reply(s, 200, "application/json; charset=utf-8",
                      std::string("{\"ok\":") + (ok ? "true" : "false") + ",\"note\":\"dir removed (children via rd)\"}");
            } else {
                BOOL ok = DeleteFileW(wp.c_str());
                reply(s, 200, "application/json; charset=utf-8",
                      std::string("{\"ok\":") + (ok ? "true" : "false") + "}");
            }
            return;
        }
        if (kind == "reg") {
            // rest = HKLM\SOFTWARE\... or HKCU\...; full subtree delete
            HKEY rt = rest.rfind("HKLM", 0) == 0 ? HKEY_LOCAL_MACHINE : HKEY_CURRENT_USER;
            std::string sub = rest.substr(rest.find('\\') + 1);
            HKEY k;
            if (RegOpenKeyExW(rt, u2w(sub).c_str(), 0, DELETE | KEY_ENUMERATE_SUB_KEYS | KEY_QUERY_VALUE, &k) != ERROR_SUCCESS) {
                reply_json_err(s, 404, "key not found");
                return;
            }
            LONG r = RegDeleteTreeW(k, nullptr);
            RegCloseKey(k);
            reply(s, 200, "application/json; charset=utf-8",
                  std::string("{\"ok\":") + (r == ERROR_SUCCESS ? "true" : "false") + "}");
            return;
        }
        if (kind == "run_value") {
            size_t l = rest.find_last_of('\\');
            std::string key = rest.substr(0, l), val = rest.substr(l + 1);
            HKEY rt = key.rfind("HKLM", 0) == 0 ? HKEY_LOCAL_MACHINE : HKEY_CURRENT_USER;
            std::string sub = key.substr(key.find('\\') + 1);
            HKEY k;
            if (RegOpenKeyExW(rt, u2w(sub).c_str(), 0, KEY_SET_VALUE, &k) != ERROR_SUCCESS) {
                reply_json_err(s, 404, "key not found");
                return;
            }
            LONG r = RegDeleteValueW(k, u2w(val).c_str());
            RegCloseKey(k);
            reply(s, 200, "application/json; charset=utf-8",
                  std::string("{\"ok\":") + (r == ERROR_SUCCESS ? "true" : "false") + "}");
            return;
        }
        reply_json_err(s, 400, "unsupported target kind");
        return;
    }

    reply_json_err(s, 400, "unknown op, use list/uninstall/scan/delete");
}

// ---- /api: call an arbitrary Win32 API in-process -------------------------------------------
//
// GET /api?dll=user32.dll&func=MessageBoxW&args=int:0,str:Hello,str:Caption,int:0
// GET /api?dll=kernel32.dll&func=GetTickCount
// GET /api?op=probe&dll=user32.dll&func=MessageBoxW          (resolve only, no call)
// GET /api?op=list&dll=user32.dll&prefix=Show                (list exports by prefix)
//
// arg types: int (32-bit), long (64-bit), str (UTF-8 -> UTF-16 pointer, freed after),
//            wstr (literal wide), hex (pointer-sized, parses 0x..), ptr=hex (raw pointer value),
//            buf:<hex> (allocates the bytes, passes pointer, freed after)
// Strings are allocated in our own process and freed right after the call. The target API runs
// in THIS process (pntview), not in another process -- for cross-process work use /inject.

struct ApiArg {
    std::string type;
    std::string value;
};

static bool parse_api_args(const std::string &spec, std::vector<ApiArg> &out, std::string &err) {
    size_t pos = 0;
    while (pos < spec.size()) {
        size_t e = spec.find(',', pos);
        std::string part = spec.substr(pos, e == std::string::npos ? std::string::npos : e - pos);
        pos = e == std::string::npos ? spec.size() : e + 1;
        if (part.empty()) continue;
        size_t c = part.find(':');
        if (c == std::string::npos) {
            err = "arg '" + part + "' missing type, use type:value";
            return false;
        }
        ApiArg a;
        a.type = part.substr(0, c);
        a.value = part.substr(c + 1);
        for (char &ch : a.type) ch = static_cast<char>(tolower(static_cast<unsigned char>(ch)));
        out.push_back(a);
    }
    return true;
}

// Convert one arg into a 64-bit value / pointer for the call. Returns false on error.
static bool make_api_arg(const ApiArg &a, size_t idx, ULONG_PTR &out,
                         std::vector<void *> &allocs, std::string &err) {
    if (a.type == "int") {
        out = static_cast<ULONG_PTR>(static_cast<long long>(strtoll(a.value.c_str(), nullptr, 0)));
    } else if (a.type == "long") {
        out = static_cast<ULONG_PTR>(strtoll(a.value.c_str(), nullptr, 0));
    } else if (a.type == "hex") {
        out = static_cast<ULONG_PTR>(strtoull(a.value.c_str(), nullptr, 0));
    } else if (a.type == "ptr") {
        out = static_cast<ULONG_PTR>(strtoull(a.value.c_str(), nullptr, 0));
    } else if (a.type == "str" || a.type == "wstr") {
        std::wstring w = a.type == "str" ? u2w(a.value) : u2w(a.value); // both utf8->utf16
        wchar_t *p = static_cast<wchar_t *>(malloc((w.size() + 1) * sizeof(wchar_t)));
        if (!p) { err = "alloc failed for arg " + std::to_string(idx); return false; }
        memcpy(p, w.c_str(), (w.size() + 1) * sizeof(wchar_t));
        allocs.push_back(p);
        out = reinterpret_cast<ULONG_PTR>(p);
    } else if (a.type == "buf") {
        std::string bytes = hex_to_bytes(a.value);
        if (bytes.empty()) { err = "arg " + std::to_string(idx) + ": buf needs hex bytes"; return false; }
        void *p = malloc(bytes.size());
        if (!p) { err = "alloc failed for arg " + std::to_string(idx); return false; }
        memcpy(p, bytes.data(), bytes.size());
        allocs.push_back(p);
        out = reinterpret_cast<ULONG_PTR>(p);
    } else if (a.type == "bool") {
        out = (a.value == "true" || a.value == "1" || a.value == "yes") ? 1 : 0;
    } else {
        err = "unknown arg type '" + a.type + "' (int/long/hex/ptr/str/wstr/buf/bool)";
        return false;
    }
    return true;
}


// ---- hide-phone-environment: registry spoofing for "looks like a Dell OptiPlex 7090" -------
// Applied automatically on pntview startup when D:\PocketNT\.spoo fon exists; original values
// are saved to D:\PocketNT\.spoo.bak (JSON) on first apply so /spoo op=restore can undo.

struct SpoofVal { const char *path; const char *name; const char *fake; };
static const SpoofVal g_spoof[] = {
    // key 1: firmware info (BIOS key)
    {"HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS", "SystemManufacturer", "Dell Inc."},
    {"HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS", "SystemProductName", "OptiPlex 7090"},
    {"HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS", "SystemVersion", "1.0"},
    {"HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS", "SystemFamily", "OptiPlex"},
    {"HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS", "SystemSKU", "0709"},
    {"HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS", "BIOSVendor", "Dell Inc."},
    {"HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS", "BIOSVersion", "1.0.0"},
    {"HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS", "BIOSReleaseDate", "01/01/2026"},
    {"HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS", "BaseBoardManufacturer", "Dell Inc."},
    {"HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS", "BaseBoardProduct", "0709"},
    {"HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS", "BaseBoardVersion", "A00"},
    // key 2: WMI cache mirror
    {"HKLM\\SYSTEM\\CurrentControlSet\\Control\\SystemInformation", "SystemManufacturer", "Dell Inc."},
    {"HKLM\\SYSTEM\\CurrentControlSet\\Control\\SystemInformation", "SystemProductName", "OptiPlex 7090"},
    {"HKLM\\SYSTEM\\CurrentControlSet\\Control\\SystemInformation", "BIOSVersion", "1.0.0"},
    // machine name, 5 places (value is generated per apply: DESKTOP-D + 4 random digits)
    {"HKLM\\SYSTEM\\CurrentControlSet\\Control\\ComputerName\\ActiveComputerName", "ComputerName", ""},
    {"HKLM\\SYSTEM\\CurrentControlSet\\Control\\ComputerName\\ComputerName", "ComputerName", ""},
    {"HKLM\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters", "Hostname", ""},
    {"HKLM\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters", "NV Hostname", ""},
    {"HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment", "COMPUTERNAME", ""},
};

static bool spoof_open(const char *path, REGSAM access, HKEY *k) {
    HKEY root = HKEY_LOCAL_MACHINE;
    const char *sub = path;
    if (_strnicmp(path, "HKLM\\", 5) == 0) { sub = path + 5; }
    else if (_strnicmp(path, "HKCU\\", 5) == 0) { root = HKEY_CURRENT_USER; sub = path + 5; }
    else return false;
    return RegCreateKeyExW(root, u2w(sub).c_str(), 0, nullptr,
                           REG_OPTION_NON_VOLATILE, access, nullptr, k, nullptr) == ERROR_SUCCESS;
}

static std::wstring spoof_read_one(const char *path, const char *name) {
    HKEY k;
    if (!spoof_open(path, KEY_READ, &k)) return L"";
    wchar_t buf[512] = {};
    DWORD sz = sizeof buf, vt = 0;
    RegQueryValueExW(k, u2w(name).c_str(), nullptr, &vt, reinterpret_cast<BYTE *>(buf), &sz);
    RegCloseKey(k);
    return std::wstring(buf);
}

static bool spoof_write_one(const char *path, const char *name, const char *val) {
    HKEY k;
    if (!spoof_open(path, KEY_SET_VALUE, &k)) return false;
    std::wstring wv = u2w(val);
    LONG r = RegSetValueExW(k, u2w(name).c_str(), 0, REG_SZ,
                            reinterpret_cast<const BYTE *>(wv.c_str()),
                            static_cast<DWORD>((wv.size() + 1) * sizeof(wchar_t)));
    RegCloseKey(k);
    return r == ERROR_SUCCESS;
}

static std::wstring spoof_flag_path() {
    // marker file next to pntview.exe (D:\PocketNT\.spoo by default)
    wchar_t p[MAX_PATH] = {};
    DWORD n = GetModuleFileNameW(nullptr, p, MAX_PATH);
    std::wstring s(p, n);
    size_t i = s.find_last_of(L"\\/");
    return (i == std::wstring::npos ? L"." : s.substr(0, i)) + L"\\.spoo";
}

static std::string spoof_machine_name() {
    // DESKTOP-D + four random digits, regenerated on each apply so re-runs rotate the name
    char buf[32];
    snprintf(buf, sizeof buf, "DESKTOP-D%04d", (int)(rand() % 10000));
    return std::string(buf);
}

static void spoof_apply_all() {
    std::wstring flag = spoof_flag_path();
    std::wstring bak = flag + L".bak";
    bool first = GetFileAttributesW(bak.c_str()) == INVALID_FILE_ATTRIBUTES;
    std::string saved;
    int n = 0, fail = 0;
    std::string machine = spoof_machine_name();
    for (const auto &e : g_spoof) {
        std::wstring cur = spoof_read_one(e.path, e.name);
        if (first) {
            if (!saved.empty()) saved += ",";
            saved += std::string("\"") + json_esc(std::string(e.path) + "|" + std::string(e.name)) + "\":\"" + json_esc(w2u(cur)) + "\"";
        }
        const char *val = e.fake[0] ? e.fake : machine.c_str();
        if (spoof_write_one(e.path, e.name, val)) ++n; else ++fail;
    }
    if (first) {
        FILE *fp = _wfopen(bak.c_str(), L"w");
        if (fp) { fprintf(fp, "{\"saved\":{%s}}", saved.c_str()); fclose(fp); }
    }
    pnt_log("spoof applied: %d ok, %d fail (marker %s)", n, fail, w2u(flag).c_str());
}

static void spoof_startup_check() {
    // run at exe start: if the marker file exists, apply (idempotent; backups written once)
    if (GetFileAttributesW(spoof_flag_path().c_str()) != INVALID_FILE_ATTRIBUTES) spoof_apply_all();
}

// /spoo?op=status|apply|restore|on|off
static void do_spoof(SOCKET s, const std::string &q) {
    std::string op;
    param(q, "op", op);
    if (op.empty()) op = "status";
    std::wstring flag = spoof_flag_path();
    bool flagOn = GetFileAttributesW(flag.c_str()) != INVALID_FILE_ATTRIBUTES;
    if (op == "status") {
        std::string diffs;
        int same = 0, diff = 0;
        // machine-name rows have an empty fake; treat any DESKTOP-D name as spoofed
        std::string machine_prefix = "DESKTOP-D";
        for (const auto &e : g_spoof) {
            std::wstring cur = spoof_read_one(e.path, e.name);
            bool ok = e.fake[0] ? (cur == u2w(e.fake)) : (w2u(cur).rfind(machine_prefix, 0) == 0);
            (ok ? ++same : ++diff);
            if (!ok && diffs.size() < 3000) {
                if (!diffs.empty()) diffs += ",";
                diffs += std::string("\"") + json_esc(std::string(e.path) + "|" + std::string(e.name)) + "\":\"" + json_esc(w2u(cur)) + "\"";
            }
        }
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"marker\":") + (flagOn ? "true" : "false") +
              ",\"matched\":" + std::to_string(same) + ",\"mismatched\":" + std::to_string(diff) +
              ",\"diffs\":{" + diffs + "}}");
        return;
    }
    if (op == "apply" || op == "on") {
        if (!flagOn) {
            FILE *fp = _wfopen(flag.c_str(), L"w");
            if (fp) { fputs("on\n", fp); fclose(fp); }
        }
        spoof_apply_all();
        reply(s, 200, "application/json; charset=utf-8", "{\"ok\":true,\"marker\":true,\"applied\":true}");
        return;
    }
    if (op == "off") {
        if (flagOn) DeleteFileW(flag.c_str());
        reply(s, 200, "application/json; charset=utf-8", "{\"ok\":true,\"marker\":false}");
        return;
    }
    if (op == "restore") {
        std::wstring bak = flag + L".bak";
        FILE *fp = _wfopen(bak.c_str(), L"r");
        if (!fp) { reply_json_err(s, 404, "no backup file (.spoo.bak); nothing was ever spoofed"); return; }
        std::string body;
        char buf[4096];
        size_t got;
        while ((got = fread(buf, 1, sizeof buf, fp)) > 0) body.append(buf, got);
        fclose(fp);
        // minimal JSON parse of {"saved":{"path|name":"value",...}}
        size_t p = body.find("\"saved\"");
        if (p == std::string::npos) { reply_json_err(s, 500, "backup format unreadable"); return; }
        int n = 0;
        size_t i = body.find('{', p);
        while (i != std::string::npos && i + 1 < body.size()) {
            size_t kq = body.find('"', i + 1);
            if (kq == std::string::npos) break;
            size_t kq2 = body.find('"', kq + 1);
            if (kq2 == std::string::npos) break;
            std::string key = body.substr(kq + 1, kq2 - kq - 1);
            size_t colon = body.find(':', kq2);
            if (colon == std::string::npos) break;
            size_t vq = body.find('"', colon);
            if (vq == std::string::npos) break;
            size_t vq2 = vq;
            // walk escaped quotes
            for (;;) {
                vq2 = body.find('"', vq2 + 1);
                if (vq2 == std::string::npos) break;
                if (body[vq2 - 1] != '\\') break;
            }
            if (vq2 == std::string::npos) break;
            std::string val = body.substr(vq + 1, vq2 - vq - 1);
            size_t bar = key.find('|');
            if (bar != std::string::npos) {
                std::string pth = key.substr(0, bar);
                std::string nm = key.substr(bar + 1);
                // unescape json strings
                auto unesc = [](std::string t) {
                    std::string o;
                    for (size_t z = 0; z < t.size(); ++z) {
                        if (t[z] == '\\' && z + 1 < t.size()) {
                            char c = t[++z];
                            if (c == 'n') o += '\n';
                            else if (c == 't') o += '\t';
                            else if (c == 'r') o += '\r';
                            else o += c;
                        } else o += t[z];
                    }
                    return o;
                };
                spoof_write_one(unesc(pth).c_str(), unesc(nm).c_str(), unesc(val).c_str());
                ++n;
            }
            i = body.find(',', vq2);
        }
        DeleteFileW(bak.c_str());
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"restored\":") + std::to_string(n) + ",\"markerRemoved\":true}");
        return;
    }
    reply_json_err(s, 400, "unknown op, use status/apply/restore/on/off");
}


static void do_api(SOCKET s, const std::string &q, const HttpReq &req) {
    std::string op, dll, func, argstr;
    param(q, "op", op);
    param(q, "dll", dll);
    param(q, "func", func);
    param(q, "args", argstr);
    if (op.empty()) op = "call";
    if (dll.empty()) dll = "kernel32.dll";
    for (char &c : dll) c = static_cast<char>(tolower(static_cast<unsigned char>(c)));

    if (op == "list") {
        HMODULE m = GetModuleHandleW(u2w(dll).c_str());
        if (!m) m = LoadLibraryW(u2w(dll).c_str());
        if (!m) {
            char msg[128];
            snprintf(msg, sizeof msg, "cannot load %s, error %lu", dll.c_str(), GetLastError());
            reply_json_err(s, 404, msg);
            return;
        }
        // parse the PE export directory of our own module image in memory
        unsigned char *base = reinterpret_cast<unsigned char *>(m);
        IMAGE_DOS_HEADER *dos = reinterpret_cast<IMAGE_DOS_HEADER *>(base);
        IMAGE_NT_HEADERS *nt = reinterpret_cast<IMAGE_NT_HEADERS *>(base + dos->e_lfanew);
        IMAGE_DATA_DIRECTORY &dir = nt->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_EXPORT];
        std::string out;
        int n = 0;
        std::string lprefix = func;
        for (char &c : lprefix) c = static_cast<char>(tolower(static_cast<unsigned char>(c)));
        if (dir.VirtualAddress) {
            IMAGE_EXPORT_DIRECTORY *exp = reinterpret_cast<IMAGE_EXPORT_DIRECTORY *>(base + dir.VirtualAddress);
            DWORD *names = reinterpret_cast<DWORD *>(base + exp->AddressOfNames);
            for (DWORD i = 0; i < exp->NumberOfNames && n < 300; ++i) {
                const char *nm = reinterpret_cast<const char *>(base + names[i]);
                std::string cur(nm);
                for (char &c : cur) c = static_cast<char>(tolower(static_cast<unsigned char>(c)));
                if (!lprefix.empty() && cur.compare(0, lprefix.size(), lprefix) != 0) continue;
                if (!out.empty()) out += ",";
                out += "\"" + json_esc(nm) + "\"";
                ++n;
            }
        }
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"dll\":\"") + dll + "\",\"count\":" + std::to_string(n) +
              ",\"exports\":[" + out + "]}");
        return;
    }

    if (func.empty()) {
        reply_json_err(s, 400, "func is required (e.g. func=MessageBoxW)");
        return;
    }
    HMODULE m = GetModuleHandleW(u2w(dll).c_str());
    if (!m) m = LoadLibraryW(u2w(dll).c_str());
    if (!m) {
        char msg[128];
        snprintf(msg, sizeof msg, "cannot load %s, error %lu", dll.c_str(), GetLastError());
        reply_json_err(s, 404, msg);
        return;
    }
    FARPROC fp = GetProcAddress(m, func.c_str());
    if (!fp) {
        char msg[192];
        snprintf(msg, sizeof msg, "%s!%s not found (error %lu)", dll.c_str(), func.c_str(), GetLastError());
        reply_json_err(s, 404, msg);
        return;
    }
    if (op == "probe") {
        char msg[64];
        snprintf(msg, sizeof msg, "0x%llx", static_cast<unsigned long long>(reinterpret_cast<uintptr_t>(fp)));
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"dll\":\"") + dll + "\",\"func\":\"" + func +
              "\",\"addr\":\"" + msg + "\"}");
        return;
    }

    // build args
    std::vector<ApiArg> specs;
    std::string err;
    if (!parse_api_args(argstr, specs, err)) {
        reply_json_err(s, 400, err.c_str());
        return;
    }
    if (specs.size() > 8) {
        reply_json_err(s, 400, "max 8 args (ARM64/x64 reg calling convention)");
        return;
    }
    ULONG_PTR argv[8] = {};
    double fargs[8] = {};
    std::vector<void *> allocs;
    for (size_t i = 0; i < specs.size(); ++i) {
        if (specs[i].type == "float" || specs[i].type == "double") {
            fargs[i] = atof(specs[i].value.c_str());
            argv[i] = 0;
        } else if (!make_api_arg(specs[i], i, argv[i], allocs, err)) {
            for (void *p : allocs) free(p);
            reply_json_err(s, 400, err.c_str());
            return;
        }
    }

    // Free-args cleanup after the call
    auto cleanup = [&]() {
        for (void *p : allocs) free(p);
    };

    // Since we cannot portably cast a variable-arg call across ABIs, dispatch on arg count
    // using a fixed set of typed call thunks. On ARM64 (PocketNT) and x64 both, the first 8
    // integer args go in x0..x7 / rcx..r9, floats in v0..v7 / xmm0..xmm7. We ignore float args
    // for >0 mixed cases (rare); document int-like args only.
    ULONG_PTR ret = 0;
    size_t n = specs.size();
    // Dispatch on arg count using fixed typed thunks. SEH is unavailable under -fno-exceptions
    // with mingw headers here; instead the caller wraps risky calls by first probing the DLL
    // function with op=probe. Dangerous APIs (that could crash) should be avoided or tested
    // against a disposable pntview instance.
    switch (n) {
    case 0: ret = reinterpret_cast<ULONG_PTR (*)()>((void *)fp)(); break;
    case 1: ret = reinterpret_cast<ULONG_PTR (*)(ULONG_PTR)>((void *)fp)(argv[0]); break;
    case 2: ret = reinterpret_cast<ULONG_PTR (*)(ULONG_PTR, ULONG_PTR)>((void *)fp)(argv[0], argv[1]); break;
    case 3: ret = reinterpret_cast<ULONG_PTR (*)(ULONG_PTR, ULONG_PTR, ULONG_PTR)>((void *)fp)(argv[0], argv[1], argv[2]); break;
    case 4: ret = reinterpret_cast<ULONG_PTR (*)(ULONG_PTR, ULONG_PTR, ULONG_PTR, ULONG_PTR)>((void *)fp)(argv[0], argv[1], argv[2], argv[3]); break;
    case 5: ret = reinterpret_cast<ULONG_PTR (*)(ULONG_PTR, ULONG_PTR, ULONG_PTR, ULONG_PTR, ULONG_PTR)>((void *)fp)(argv[0], argv[1], argv[2], argv[3], argv[4]); break;
    case 6: ret = reinterpret_cast<ULONG_PTR (*)(ULONG_PTR, ULONG_PTR, ULONG_PTR, ULONG_PTR, ULONG_PTR, ULONG_PTR)>((void *)fp)(argv[0], argv[1], argv[2], argv[3], argv[4], argv[5]); break;
    case 7: ret = reinterpret_cast<ULONG_PTR (*)(ULONG_PTR, ULONG_PTR, ULONG_PTR, ULONG_PTR, ULONG_PTR, ULONG_PTR, ULONG_PTR)>((void *)fp)(argv[0], argv[1], argv[2], argv[3], argv[4], argv[5], argv[6]); break;
    case 8: ret = reinterpret_cast<ULONG_PTR (*)(ULONG_PTR, ULONG_PTR, ULONG_PTR, ULONG_PTR, ULONG_PTR, ULONG_PTR, ULONG_PTR, ULONG_PTR)>((void *)fp)(argv[0], argv[1], argv[2], argv[3], argv[4], argv[5], argv[6], argv[7]); break;
    }
    cleanup();

    char rb[32];
    snprintf(rb, sizeof rb, "0x%llx", static_cast<unsigned long long>(ret));
    reply(s, 200, "application/json; charset=utf-8",
          std::string("{\"ok\":true,\"dll\":\"") + dll + "\",\"func\":\"" + func +
          "\",\"args\":" + std::to_string(n) + ",\"ret\":\"" + rb + "\"}");
}



static void do_strings(SOCKET s, const std::string &q, const HttpReq &req) {
    std::string op, pattern, enc;
    param(q, "op", op);
    param(q, "pattern", pattern);
    param(q, "enc", enc);
    if (op.empty()) op = "search";
    if (op == "search") {
        if (pattern.empty()) {
            reply_json_err(s, 400, "pattern is required");
            return;
        }
        // pattern in target memory; optionally restrict to one region
        std::string bstr;
        param(q, "base", bstr);
        uintptr_t only_base = strtoull(bstr.c_str(), nullptr, 0);
        // enum regions, search in each
        HANDLE h = nullptr;
        // scan our own process or another? use /proc pid
        DWORD pid = static_cast<DWORD>(param_int(q, "pid", GetCurrentProcessId()));
        bool wide = enc == "u16" || enc == "utf16";
        std::wstring wp = u2w(pattern);
        HANDLE ph = OpenProcess(PROCESS_VM_READ, FALSE, pid);
        if (!ph) {
            reply_json_err(s, 500, "OpenProcess for read failed");
            return;
        }
        SYSTEM_INFO si{};
        GetSystemInfo(&si);
        uintptr_t addr = 0;
        MEMORY_BASIC_INFORMATION mbi{};
        std::string hits;
        int nhits = 0;
        const size_t kChunk = 1u << 20;
        std::vector<unsigned char> buf(kChunk + 4096);
        for (; addr < reinterpret_cast<uintptr_t>(si.lpMaximumApplicationAddress) && nhits < 200;) {
            if (!VirtualQueryEx(ph, reinterpret_cast<LPCVOID>(addr), &mbi, sizeof mbi)) break;
            uintptr_t base = reinterpret_cast<uintptr_t>(mbi.BaseAddress), rsize = mbi.RegionSize;
            if (only_base && base != only_base) { addr = base + rsize; continue; }
            bool readable = (mbi.State == MEM_COMMIT) && !(mbi.Protect & (PAGE_NOACCESS | PAGE_GUARD));
            if (readable && rsize >= kChunk) {
                for (uintptr_t p = base; p + kChunk <= base + rsize && nhits < 200; p += kChunk) {
                    SIZE_T got = 0;
                    if (!ReadProcessMemory(ph, reinterpret_cast<LPCVOID>(p), buf.data(), kChunk, &got) || got < 16) break;
                    if (wide) {
                        const wchar_t *w = reinterpret_cast<const wchar_t *>(buf.data());
                        size_t wn = got / 2;
                        for (size_t i = 0; i + wp.size() <= wn; ++i) {
                            if (memcmp(w + i, wp.data(), wp.size() * 2) == 0) {
                                char line[96];
                                snprintf(line, sizeof line, "\"0x%llx\",",
                                         static_cast<unsigned long long>(p + i * 2));
                                hits += line;
                                ++nhits;
                            }
                        }
                    } else {
                        const char *c = reinterpret_cast<const char *>(buf.data());
                        for (size_t i = 0; i + pattern.size() <= got; ++i) {
                            if (memcmp(c + i, pattern.data(), pattern.size()) == 0) {
                                char line[96];
                                snprintf(line, sizeof line, "\"0x%llx\",",
                                         static_cast<unsigned long long>(p + i));
                                hits += line;
                                ++nhits;
                            }
                        }
                    }
                }
            }
            addr = base + rsize;
        }
        CloseHandle(ph);
        if (!hits.empty() && hits.back() == ',') hits.pop_back();
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"pid\":") + std::to_string(pid) +
              ",\"hits\":[" + hits + "],\"count\":" + std::to_string(nhits) + "}");
        return;
    }
    reply_json_err(s, 400, "unknown op, use search");
}

// ---- capture proxy globals ------------------------------------------------------------

std::mutex g_cap_m;
std::vector<std::string> g_cap_log;
std::atomic<bool> g_cap_on{false};
std::atomic<int> g_cap_port{8899};

// Per-connection thread for the capture proxy: log the request line, headers, and short body.
// HTTP CONNECT is logged as host:port and tunneled (no decryption -- log SNI only).
static DWORD WINAPI capture_proxy_thread(void *arg) {
    SOCKET ls = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    int on = 1;
    setsockopt(ls, SOL_SOCKET, SO_REUSEADDR, reinterpret_cast<const char *>(&on), sizeof on);
    sockaddr_in a{};
    a.sin_family = AF_INET;
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    a.sin_port = htons(static_cast<u_short>(g_cap_port.load()));
    if (bind(ls, reinterpret_cast<sockaddr *>(&a), sizeof a) != 0) {
        closesocket(ls);
        return 1;
    }
    listen(ls, 16);
    SetHandleInformation(reinterpret_cast<HANDLE>(ls), HANDLE_FLAG_INHERIT, 0);
    u_long nb = 1;
    ioctlsocket(ls, FIONBIO, &nb);
    while (g_cap_on.load()) {
        SOCKET c = accept(ls, nullptr, nullptr);
        if (c == INVALID_SOCKET) { Sleep(20); continue; }
        SetHandleInformation(reinterpret_cast<HANDLE>(c), HANDLE_FLAG_INHERIT, 0);
        // read the first request
        std::string data;
        char buf[8192];
        DWORD tv = 3000;
        setsockopt(c, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char *>(&tv), sizeof tv);
        for (;;) {
            int k = recv(c, buf, sizeof buf, 0);
            if (k <= 0) break;
            data.append(buf, static_cast<size_t>(k));
            if (data.find("\r\n\r\n") != std::string::npos) break;
            if (data.size() > 65536) break;
        }
        size_t he = data.find("\r\n\r\n");
        if (he != std::string::npos) {
            std::string head = data.substr(0, he);
            size_t sp1 = head.find(' ');
            size_t sp2 = head.find(' ', sp1 + 1);
            std::string method = sp1 == std::string::npos ? "?" : head.substr(0, sp1);
            std::string target = (sp1 == std::string::npos || sp2 == std::string::npos) ? "?" : head.substr(sp1 + 1, sp2 - sp1 - 1);
            std::string entry = method + " " + target;
            // log each header line briefly
            size_t pos = 0;
            int hlines = 0;
            while ((pos = head.find("\r\n", pos)) != std::string::npos && hlines < 8) {
                ++pos;
                size_t e = head.find("\r\n", pos);
                std::string hl = head.substr(pos, e == std::string::npos ? std::string::npos : e - pos);
                if (hl.size() > 120) hl = hl.substr(0, 120) + "...";
                entry += " | " + hl;
                pos = e == std::string::npos ? head.size() : e + 2;
                ++hlines;
            }
            {
                std::lock_guard lk(g_cap_m);
                g_cap_log.push_back(entry);
                if (g_cap_log.size() > 500) g_cap_log.erase(g_cap_log.begin());
            }
        }
        // For CONNECT, tunnel to the host. Otherwise forward to the target in the request line.
        if (data.rfind("CONNECT", 0) == 0) {
            // parse host:port
            size_t sp1 = data.find(' ');
            size_t sp2 = data.find(' ', sp1 + 1);
            std::string hp = data.substr(sp1 + 1, sp2 - sp1 - 1);
            size_t colon = hp.find(':');
            std::string host = colon == std::string::npos ? hp : hp.substr(0, colon);
            u_short port = colon == std::string::npos ? 443 : static_cast<u_short>(atoi(hp.c_str() + colon + 1));
            addrinfo hints{};
            hints.ai_family = AF_INET;
            hints.ai_socktype = SOCK_STREAM;
            addrinfo *res = nullptr;
            if (getaddrinfo(host.c_str(), std::to_string(port).c_str(), &hints, &res) == 0 && res) {
                SOCKET up = socket(res->ai_family, res->ai_socktype, res->ai_protocol);
                if (connect(up, res->ai_addr, static_cast<int>(res->ai_addrlen)) == 0) {
                    send(c, "HTTP/1.1 200 Connection established\r\n\r\n", 39, 0);
                    // tunnel both ways, log nothing further (encrypted)
                    u_long nb2 = 1;
                    ioctlsocket(c, FIONBIO, &nb2);
                    ioctlsocket(up, FIONBIO, &nb2);
                    fd_set rs;
                    for (;;) {
                        FD_ZERO(&rs);
                        FD_SET(c, &rs);
                        FD_SET(up, &rs);
                        timeval tv{2, 0};
                        if (select(0, &rs, nullptr, nullptr, &tv) <= 0) {
                            if (!g_cap_on.load()) break;
                            continue;
                        }
                        char tbuf[16384];
                        if (FD_ISSET(c, &rs)) {
                            int k = recv(c, tbuf, sizeof tbuf, 0);
                            if (k <= 0) break;
                            send(up, tbuf, k, 0);
                        }
                        if (FD_ISSET(up, &rs)) {
                            int k = recv(up, tbuf, sizeof tbuf, 0);
                            if (k <= 0) break;
                            send(c, tbuf, k, 0);
                        }
                    }
                    closesocket(up);
                } else {
                    send(c, "HTTP/1.1 502 Bad Gateway\r\n\r\n", 28, 0);
                }
                freeaddrinfo(res);
            } else {
                send(c, "HTTP/1.1 502 Bad Gateway\r\n\r\n", 28, 0);
            }
        } else {
            // plain HTTP: forward the request, but the request line may have an absolute URL
            // strip scheme://host from the target if present
            std::string fwd = data;
            size_t sp1 = fwd.find(' ');
            size_t sp2 = fwd.find(' ', sp1 + 1);
            std::string tgt = fwd.substr(sp1 + 1, sp2 - sp1 - 1);
            size_t scheme = tgt.find("://");
            std::string host;
            if (scheme != std::string::npos) {
                std::string rest = tgt.substr(scheme + 3);
                size_t slash = rest.find('/');
                host = slash == std::string::npos ? rest : rest.substr(0, slash);
                tgt = slash == std::string::npos ? "/" : rest.substr(slash);
                fwd = fwd.substr(0, sp1 + 1) + tgt + fwd.substr(sp2);
            } else {
                // find Host header
                size_t hp = data.find("Host:");
                if (hp != std::string::npos) {
                    size_t he2 = data.find("\r\n", hp);
                    std::string hv = data.substr(hp + 5, he2 - hp - 5);
                    while (!hv.empty() && (hv.front() == ' ')) hv.erase(hv.begin());
                    host = hv;
                }
            }
            // connect upstream
            size_t colon = host.find(':');
            u_short port = colon == std::string::npos ? 80 : static_cast<u_short>(atoi(host.c_str() + colon + 1));
            std::string honly = colon == std::string::npos ? host : host.substr(0, colon);
            addrinfo hints{};
            hints.ai_family = AF_INET;
            hints.ai_socktype = SOCK_STREAM;
            addrinfo *res = nullptr;
            if (getaddrinfo(honly.c_str(), std::to_string(port).c_str(), &hints, &res) == 0 && res) {
                SOCKET up = socket(res->ai_family, res->ai_socktype, res->ai_protocol);
                if (connect(up, res->ai_addr, static_cast<int>(res->ai_addrlen)) == 0) {
                    send(up, fwd.data(), static_cast<int>(fwd.size()), 0);
                    // relay the response back (log a short prefix)
                    char rbuf[65536];
                    int total = 0;
                    for (;;) {
                        int k = recv(up, rbuf, sizeof rbuf, 0);
                        if (k <= 0) break;
                        send(c, rbuf, k, 0);
                        total += k;
                        if (total > (1 << 20)) break; // cap per response
                    }
                }
                closesocket(up);
                freeaddrinfo(res);
            } else {
                send(c, "HTTP/1.1 502 Bad Gateway\r\n\r\n", 28, 0);
            }
        }
        closesocket(c);
    }
    closesocket(ls);
    return 0;
}

static void ensure_capture_proxy() {
    static HANDLE cap_th = nullptr;
    if (g_cap_on.load() && !cap_th) {
        cap_th = CreateThread(nullptr, 0, capture_proxy_thread, nullptr, 0, nullptr);
    }
}

// ---- fs watch: directory change monitor (ReadDirectoryChangesW) ------------------------------

struct FsWatchState {
    std::mutex m;
    std::vector<std::string> events;
    std::atomic<bool> running{false};
    std::string dir;      // utf8
    std::string filter;   // e.g. "*.save"
    bool subtree = false;
};
static FsWatchState g_fswatch;

static DWORD WINAPI fs_watch_thread(void *) {
    std::wstring dir = u2w(g_fswatch.dir);
    HANDLE h = CreateFileW((dir).c_str(), FILE_LIST_DIRECTORY,
                           FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                           nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr);
    if (h == INVALID_HANDLE_VALUE) {
        std::lock_guard lk(g_fswatch.m);
        g_fswatch.events.push_back("[error] cannot open dir");
        return 1;
    }
    char buf[64 * 1024];
    DWORD got = 0;
    const DWORD flt = FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_LAST_WRITE |
                      FILE_NOTIFY_CHANGE_SIZE | FILE_NOTIFY_CHANGE_CREATION |
                      FILE_NOTIFY_CHANGE_DIR_NAME;
    while (g_fswatch.running.load()) {
        // ReadDirectoryChangesW blocks; start it, check running each completion.
        BOOL ok = ReadDirectoryChangesW(h, buf, sizeof buf,
                                        g_fswatch.subtree ? TRUE : FALSE, flt, &got, nullptr, nullptr);
        if (!ok) {
            std::lock_guard lk(g_fswatch.m);
            g_fswatch.events.push_back("[error] ReadDirectoryChangesW failed");
            break;
        }
        if (got == 0) { // buffer overflow
            std::lock_guard lk(g_fswatch.m);
            g_fswatch.events.push_back("[overflow]");
            continue;
        }
        auto *fn = reinterpret_cast<FILE_NOTIFY_INFORMATION *>(buf);
        for (;;) {
            std::wstring wname(fn->FileName, fn->FileNameLength / 2);
            std::string name = w2u(wname);
            bool pass = g_fswatch.filter.empty();
            if (!pass) {
                // simple *.ext match
                std::string f = g_fswatch.filter, l = name;
                for (auto &c : f) c = static_cast<char>(tolower(static_cast<unsigned char>(c)));
                for (auto &c : l) c = static_cast<char>(tolower(static_cast<unsigned char>(c)));
                if (f.front() == '*') pass = l.size() >= f.size() - 1 &&
                                            l.compare(l.size() - (f.size() - 1), f.size() - 1, f.substr(1)) == 0;
                else pass = l == f;
            }
            if (pass) {
                const char *act = fn->Action == FILE_ACTION_ADDED ? "added"
                                : fn->Action == FILE_ACTION_REMOVED ? "removed"
                                : fn->Action == FILE_ACTION_MODIFIED ? "modified"
                                : fn->Action == FILE_ACTION_RENAMED_OLD_NAME ? "renamed_old"
                                : fn->Action == FILE_ACTION_RENAMED_NEW_NAME ? "renamed_new" : "?";
                ULONGLONG t = GetTickCount64();
                std::lock_guard lk(g_fswatch.m);
                g_fswatch.events.push_back(std::string(act) + "|" + name + "|" + std::to_string(t));
                if (g_fswatch.events.size() > 1000) g_fswatch.events.erase(g_fswatch.events.begin());
            }
            if (fn->NextEntryOffset == 0) break;
            fn = reinterpret_cast<FILE_NOTIFY_INFORMATION *>(
                reinterpret_cast<char *>(fn) + fn->NextEntryOffset);
        }
    }
    CloseHandle(h);
    return 0;
}

// /fs?op=watch&dir=D:\PocketNT&filter=*.save&start=1   start watching
// /fs?op=watch&start=0                                 stop
// /fs?op=watch&op2=fetch[&clear=1]                     fetch events
static void fs_watch_op(SOCKET s, const std::string &q) {
    std::string op2;
    param(q, "op2", op2);
    if (op2 == "fetch") {
        std::lock_guard lk(g_fswatch.m);
        std::string items;
        for (auto &e : g_fswatch.events) {
            if (!items.empty()) items += ",";
            items += "\"" + json_esc(e) + "\"";
        }
        bool clear = param_int(q, "clear", 0) != 0;
        size_t n = g_fswatch.events.size();
        if (clear) g_fswatch.events.clear();
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"count\":") + std::to_string(n) +
              ",\"events\":[" + items + "]}");
        return;
    }
    std::string dir;
    param(q, "dir", dir);
    bool start = param_int(q, "start", 1) != 0;
    if (start) {
        if (dir.empty()) {
            reply_json_err(s, 400, "dir is required to start");
            return;
        }
        std::wstring wdir = u2w(dir);
        if (GetFileAttributesW(wdir.c_str()) == INVALID_FILE_ATTRIBUTES) {
            reply_json_err(s, 400, "dir does not exist");
            return;
        }
        {
            std::lock_guard lk(g_fswatch.m);
            g_fswatch.dir = dir;
            param(q, "filter", g_fswatch.filter);
            g_fswatch.subtree = param_int(q, "subtree", 0) != 0;
            g_fswatch.events.clear();
        }
        g_fswatch.running = true;
        HANDLE t = CreateThread(nullptr, 0, fs_watch_thread, nullptr, 0, nullptr);
        if (t) CloseHandle(t);
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"watching\":\"") + dir + "\"}");
    } else {
        g_fswatch.running = false;
        reply(s, 200, "application/json; charset=utf-8", "{\"ok\":true,\"stopped\":true}");
    }
}

// ---- hook helper: patch target memory with a jmp (inline hook entry stub) --------------------

// /inject?op=patch&pid&addr=0x...&data=<hex>            write bytes w/o restore (code cave style)
// /inject?op=unpatch&pid&addr=0x..&size=N               read original bytes back (needs op=read before patch!)
// /inject?op=hookinfo&pid&addr=0x..                     disassembly-lite: dump first 16 bytes hex
static void do_hookinfo(SOCKET s, HANDLE h, const std::string &q) {
    std::string astr;
    param(q, "addr", astr);
    uintptr_t addr = strtoull(astr.c_str(), nullptr, 0);
    if (!addr) {
        reply_json_err(s, 400, "addr is required");
        return;
    }
    unsigned char buf[16];
    SIZE_T got = 0;
    if (!ReadProcessMemory(h, reinterpret_cast<LPCVOID>(addr), buf, sizeof buf, &got)) {
        reply_json_err(s, 500, "ReadProcessMemory failed");
        return;
    }
    static const char *hx = "0123456789abcdef";
    std::string hex;
    for (unsigned char c : buf) { hex += hx[c >> 4]; hex += hx[c & 15]; }
    // ARM64: check common pattern signatures for guidance (bl = 0x94000000 | imm26)
    std::string hint;
    if (got >= 4) {
        uint32_t insn = static_cast<uint32_t>(buf[0]) | (static_cast<uint32_t>(buf[1]) << 8) |
                        (static_cast<uint32_t>(buf[2]) << 16) | (static_cast<uint32_t>(buf[3]) << 24);
        if ((insn >> 26) == 0x25) hint = "bl (branch-link), imm26=" + std::to_string(insn & 0x03FFFFFF);
        else if ((insn >> 24) == 0x94) hint = "bl";
        else if ((insn & 0xFF000000) == 0xD6000000) hint = "branch-register (blr/ret family)";
        else if ((insn & 0xFC000000) == 0x94000000) hint = "bl-like";
        else if ((insn & 0x1F) == 0x1F) hint = "possibly 'ret' or reg-shifted op";
        else hint = "unrecognized first insn";
    }
    reply(s, 200, "application/json; charset=utf-8",
          std::string("{\"ok\":true,\"addr\":\"") + astr + "\",\"bytes\":\"" + hex +
          "\",\"hint\":\"" + hint + "\"}");
}



// hookinfo 被路由层调用，需要 do_inject 里的 HANDLE h —— 单独放为可调用的辅助
// （在 do_inject 内部调用它，保持 do_net 之前的层次清晰）

// ---- persist: autorun primitives (IFEO / AppInit_DLLs / Run key / dll hijack template) ------

// /persist?op=ifeo&exe=notepad.exe&dll=D:\x.dll     Image File Execution Options Debugger
// /persist?op=ifeo-clear&exe=notepad.exe
// /persist?op=appinit&dll=D:\x.dll                  AppInit_DLLs (HKLM) + LoadAppInit_DLLs=1
// /persist?op=appinit-clear
// /persist?op=run&name=T&cmd=D:\x.exe               HKCU Run key
// /persist?op=run-clear&name=T
// /persist?op=runlist
// /persist?op=hijack&target=version.dll             return a proxy DLL source template
static void do_persist(SOCKET s, const std::string &q) {
    std::string op;
    param(q, "op", op);
    if (op.empty()) op = "runlist";

    if (op == "runlist") {
        // show current autoruns we know about
        std::string out;
        auto dump = [&](HKEY root, const wchar_t *sub, const char *tag) {
            HKEY k;
            if (RegOpenKeyExW(root, sub, 0, KEY_READ, &k) != ERROR_SUCCESS) return;
            DWORD i = 0;
            wchar_t vn[256];
            DWORD vnlen;
            for (;;) {
                vnlen = 256;
                DWORD vt = 0, dsz = 0;
                LONG r = RegEnumValueW(k, i++, vn, &vnlen, nullptr, &vt, nullptr, &dsz);
                if (r != ERROR_SUCCESS) break;
                std::vector<unsigned char> d(dsz ? dsz : 1);
                if (RegQueryValueExW(k, vn, nullptr, &vt, d.data(), &dsz) != ERROR_SUCCESS) continue;
                std::string vj = "\"\"";
                if (vt == REG_SZ || vt == REG_EXPAND_SZ) vj = "\"" + json_esc(w2u(reinterpret_cast<wchar_t *>(d.data()))) + "\"";
                else if (vt == REG_DWORD && dsz >= 4) vj = std::to_string(*reinterpret_cast<DWORD *>(d.data()));
                if (!out.empty()) out += ",";
                out += "\"" + std::string(tag) + ":" + json_esc(w2u(vn)) + "\":" + vj;
            }
            RegCloseKey(k);
        };
        dump(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Run", "HKCU-Run");
        dump(HKEY_LOCAL_MACHINE, L"Software\\Microsoft\\Windows\\CurrentVersion\\Run", "HKLM-Run");
        // IFEO debugger entries
        HKEY k;
        if (RegOpenKeyExW(HKEY_LOCAL_MACHINE,
                          L"Software\\Microsoft\\Windows NT\\CurrentVersion\\Image File Execution Options",
                          0, KEY_READ, &k) == ERROR_SUCCESS) {
            DWORD i = 0;
            wchar_t sk[256];
            DWORD sklen = 256;
            while (RegEnumKeyExW(k, i++, sk, &sklen, nullptr, nullptr, nullptr, nullptr) == ERROR_SUCCESS) {
                sklen = 256;
                HKEY sk2;
                if (RegOpenKeyExW(k, sk, 0, KEY_READ, &sk2) == ERROR_SUCCESS) {
                    wchar_t dbg[512] = {};
                    DWORD dsz = sizeof dbg;
                    DWORD vt = 0;
                    if (RegQueryValueExW(sk2, L"Debugger", nullptr, &vt,
                                         reinterpret_cast<BYTE *>(dbg), &dsz) == ERROR_SUCCESS && vt == REG_SZ) {
                        if (!out.empty()) out += ",";
                        out += "\"IFEO:" + json_esc(w2u(sk)) + "\":\"" + json_esc(w2u(dbg)) + "\"";
                    }
                    RegCloseKey(sk2);
                }
            }
            RegCloseKey(k);
        }
        // AppInit
        wchar_t ai[512] = {};
        DWORD dsz = sizeof ai, vt = 0, lad = 0, ladsz = 4;
        if (RegGetValueW(HKEY_LOCAL_MACHINE, L"Software\\Microsoft\\Windows NT\\CurrentVersion\\Windows",
                         L"AppInit_DLLs", RRF_RT_REG_SZ, &vt, ai, &dsz) == ERROR_SUCCESS) {
            RegGetValueW(HKEY_LOCAL_MACHINE, L"Software\\Microsoft\\Windows NT\\CurrentVersion\\Windows",
                         L"LoadAppInit_DLLs", RRF_RT_REG_DWORD, nullptr, &lad, &ladsz);
            if (!out.empty()) out += ",";
            out += std::string("\"AppInit_DLLs\":\"") + json_esc(w2u(ai)) + "\",\"LoadAppInit_DLLs\":" +
                   std::to_string(lad);
        }
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"autoruns\":{") + out + "}}");
        return;
    }

    if (op == "ifeo") {
        std::string exe, dll;
        param(q, "exe", exe);
        param(q, "dll", dll);
        if (exe.empty() || dll.empty()) {
            reply_json_err(s, 400, "exe and dll are required");
            return;
        }
        // Debugger value: "path\to\loader.exe path\to\target.exe". Use cmd as the loader to run our
        // injector first: cmd /c "start /b rundll32 dll,Entry" - but simpler: point the debugger
        // at a stub that loads the DLL then runs the real exe. For PocketNT simplicity, make the
        // Debugger value "cmd.exe /c regsvr32 /s DLL" is wrong for plain DLLs; use a loader-less
        // approach: Debugger = "D:\path\rundll32x.exe" if present, else warn.
        std::string dbg = dll + " --ifeo-target"; // placeholder: caller supplies their own loader
        param(q, "debugger", dbg);
        HKEY k;
        std::wstring keyname = L"Software\\Microsoft\\Windows NT\\CurrentVersion\\Image File Execution Options\\" + u2w(exe);
        if (RegCreateKeyExW(HKEY_LOCAL_MACHINE, keyname.c_str(), 0, nullptr,
                            REG_OPTION_NON_VOLATILE, KEY_SET_VALUE, nullptr, &k, nullptr) != ERROR_SUCCESS) {
            reply_json_err(s, 500, "cannot create IFEO key (need HKLM write)");
            return;
        }
        std::wstring wdbg = u2w(dbg);
        LONG r = RegSetValueExW(k, L"Debugger", 0, REG_SZ,
                                reinterpret_cast<const BYTE *>(wdbg.c_str()),
                                static_cast<DWORD>((wdbg.size() + 1) * sizeof(wchar_t)));
        RegCloseKey(k);
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":") + (r == ERROR_SUCCESS ? "true" : "false") +
              ",\"note\":\"the real exe path must be in the debugger value; prefix it\"}");
        return;
    }
    if (op == "ifeo-clear") {
        std::string exe;
        param(q, "exe", exe);
        if (exe.empty()) {
            reply_json_err(s, 400, "exe is required");
            return;
        }
        std::wstring keyname = L"Software\\Microsoft\\Windows NT\\CurrentVersion\\Image File Execution Options\\" + u2w(exe);
        LONG r = RegDeleteKeyW(HKEY_LOCAL_MACHINE, keyname.c_str());
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":") + (r == ERROR_SUCCESS ? "true" : "false") + "}");
        return;
    }
    if (op == "appinit") {
        std::string dll;
        param(q, "dll", dll);
        if (dll.empty()) {
            reply_json_err(s, 400, "dll is required");
            return;
        }
        HKEY k;
        if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, L"Software\\Microsoft\\Windows NT\\CurrentVersion\\Windows",
                          0, KEY_SET_VALUE, &k) != ERROR_SUCCESS) {
            reply_json_err(s, 500, "cannot open HKLM Windows key");
            return;
        }
        std::wstring w = u2w(dll);
        LONG r1 = RegSetValueExW(k, L"AppInit_DLLs", 0, REG_SZ,
                                 reinterpret_cast<const BYTE *>(w.c_str()),
                                 static_cast<DWORD>((w.size() + 1) * sizeof(wchar_t)));
        DWORD one = 1;
        LONG r2 = RegSetValueExW(k, L"LoadAppInit_DLLs", 0, REG_DWORD,
                                 reinterpret_cast<const BYTE *>(&one), 4);
        RegCloseKey(k);
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":") + (r1 == ERROR_SUCCESS && r2 == ERROR_SUCCESS ? "true" : "false") +
              ",\"note\":\"only user32-linked GUI programs load AppInit_DLLs\"}");
        return;
    }
    if (op == "appinit-clear") {
        HKEY k;
        if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, L"Software\\Microsoft\\Windows NT\\CurrentVersion\\Windows",
                          0, KEY_SET_VALUE, &k) != ERROR_SUCCESS) {
            reply_json_err(s, 500, "cannot open HKLM Windows key");
            return;
        }
        wchar_t empty[] = L"";
        RegSetValueExW(k, L"AppInit_DLLs", 0, REG_SZ, reinterpret_cast<const BYTE *>(empty), sizeof(wchar_t));
        DWORD zero = 0;
        RegSetValueExW(k, L"LoadAppInit_DLLs", 0, REG_DWORD, reinterpret_cast<const BYTE *>(&zero), 4);
        RegCloseKey(k);
        reply(s, 200, "application/json; charset=utf-8", "{\"ok\":true}");
        return;
    }
    if (op == "run") {
        std::string name, cmd, hivel;
        param(q, "name", name);
        param(q, "cmd", cmd);
        param(q, "hive", hivel);
        HKEY root = hivel == "hklm" ? HKEY_LOCAL_MACHINE : HKEY_CURRENT_USER;
        if (name.empty() || cmd.empty()) {
            reply_json_err(s, 400, "name and cmd are required");
            return;
        }
        HKEY k;
        if (RegCreateKeyExW(root, L"Software\\Microsoft\\Windows\\CurrentVersion\\Run", 0, nullptr,
                            REG_OPTION_NON_VOLATILE, KEY_SET_VALUE, nullptr, &k, nullptr) != ERROR_SUCCESS) {
            reply_json_err(s, 500, "cannot open Run key");
            return;
        }
        std::wstring wname = u2w(name), wcmd = u2w(cmd);
        LONG r = RegSetValueExW(k, wname.c_str(), 0, REG_SZ,
                                reinterpret_cast<const BYTE *>(wcmd.c_str()),
                                static_cast<DWORD>((wcmd.size() + 1) * sizeof(wchar_t)));
        RegCloseKey(k);
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":") + (r == ERROR_SUCCESS ? "true" : "false") + "}");
        return;
    }
    if (op == "run-clear") {
        std::string name, hivel;
        param(q, "name", name);
        param(q, "hive", hivel);
        HKEY root = hivel == "hklm" ? HKEY_LOCAL_MACHINE : HKEY_CURRENT_USER;
        if (name.empty()) {
            reply_json_err(s, 400, "name is required");
            return;
        }
        HKEY k;
        if (RegOpenKeyExW(root, L"Software\\Microsoft\\Windows\\CurrentVersion\\Run", 0, KEY_SET_VALUE, &k) != ERROR_SUCCESS) {
            reply_json_err(s, 500, "cannot open Run key");
            return;
        }
        LONG r = RegDeleteValueW(k, u2w(name).c_str());
        RegCloseKey(k);
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":") + (r == ERROR_SUCCESS ? "true" : "false") + "}");
        return;
    }
    if (op == "hijack") {
        // Return a ready-to-compile proxy DLL template (forward everything, run payload in DllMain).
        std::string target;
        param(q, "target", target);
        if (target.empty()) target = "version.dll";
        std::string tpl = R"PROXY(// proxy DLL: forward exports of TARGETDLL and run payload once per process
// build (zig): zig c++ -std=c++20 -target aarch64-windows-gnu -shared -O2 -s
//     -fno-exceptions -fno-rtti -o PROXYNAME proxy.cpp -luser32 -lkernel32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <string>

static void payload() {
    // your logic here; runs once when this DLL loads into a process
    // e.g. write a marker file, or spawn a thread and do work
}

static HMODULE g_real = nullptr;
static FARPROC get_real(const char *name) {
    if (!g_real) {
        char sysdir[MAX_PATH] = {};
        GetSystemDirectoryA(sysdir, MAX_PATH);
        std::string p = std::string(sysdir) + "\\TARGETDLL";
        g_real = LoadLibraryA(p.c_str());
    }
    return g_real ? GetProcAddress(g_real, name) : nullptr;
}

static DWORD WINAPI payload_th(void *) { payload(); return 0; }

BOOL WINAPI DllMain(HINSTANCE h, DWORD reason, LPVOID) {
    if (reason == DLL_PROCESS_ATTACH) {
        DisableThreadLibraryCalls(h);
        CreateThread(nullptr, 0, payload_th, nullptr, 0, nullptr);
    }
    return TRUE;
}

// ---- forwarders: add one per export the target has. Example for version.dll's GetFileVersionInfoA:
extern "C" __declspec(dllexport) BOOL __stdcall fwd_GetFileVersionInfoA(LPCSTR a, DWORD b, DWORD c, LPVOID d) {
    using F = BOOL(WINAPI*)(LPCSTR, DWORD, DWORD, LPVOID);
    static F f = nullptr;
    if (!f) f = reinterpret_cast<F>(get_real("GetFileVersionInfoA"));
    return f ? f(a, b, c, d) : FALSE;
}
// NOTE: export names must match the real DLL exactly (.def file or /EXPORT linker flags).
// Get the export list: GET /inject?op=modules then read the DLL's export table, or use
// dumpbin /exports TARGETDLL on a real Windows box.
)PROXY";
        // replace TARGETDLL placeholder
        size_t p;
        while ((p = tpl.find("TARGETDLL")) != std::string::npos) tpl.replace(p, 9, target);
        while ((p = tpl.find("PROXYNAME")) != std::string::npos) tpl.replace(p, 9, "hijack_" + target);
        reply(s, 200, "text/plain; charset=utf-8", tpl);
        return;
    }
    reply_json_err(s, 400, "unknown op, use runlist/ifeo/ifeo-clear/appinit/appinit-clear/run/run-clear/hijack");
}



// Enumerate TCP/UDP endpoints of this machine (and map pid -> exe name for the tree view).
static void do_net(SOCKET s, const std::string &q) {
    std::string op;
    param(q, "op", op);
    if (op.empty()) op = "tcp";

    if (op == "tcp" || op == "udp") {
        bool isTcp = op == "tcp";
        std::string items;
        // pid -> name map for convenience
        std::map<DWORD, std::string> names;
        {
            HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if (snap != INVALID_HANDLE_VALUE) {
                PROCESSENTRY32W pe{};
                pe.dwSize = sizeof pe;
                if (Process32FirstW(snap, &pe)) {
                    do { names[pe.th32ProcessID] = w2u(pe.szExeFile); } while (Process32NextW(snap, &pe));
                }
                CloseHandle(snap);
            }
        }
        if (isTcp) {
            std::vector<char> buf(16 * 1024 * 1024);
            DWORD size = static_cast<DWORD>(buf.size());
            for (int attempt = 0; attempt < 3; ++attempt) {
                if (GetExtendedTcpTable(buf.data(), &size, FALSE, AF_INET,
                                        TCP_TABLE_OWNER_PID_ALL, 0) == NO_ERROR) break;
                buf.resize(size * 2);
                size = static_cast<DWORD>(buf.size());
            }
            auto *t = reinterpret_cast<MIB_TCPTABLE_OWNER_PID *>(buf.data());
            for (DWORD i = 0; i < t->dwNumEntries; ++i) {
                auto &r = t->table[i];
                char lip[32], rip[32];
                DWORD l = ntohl(r.dwLocalAddr), rr = ntohl(r.dwRemoteAddr);
                snprintf(lip, sizeof lip, "%u.%u.%u.%u", (l >> 24) & 255, (l >> 16) & 255, (l >> 8) & 255, l & 255);
                snprintf(rip, sizeof rip, "%u.%u.%u.%u", (rr >> 24) & 255, (rr >> 16) & 255, (rr >> 8) & 255, rr & 255);
                const char *st = "unknown";
                switch (r.dwState) {
                    case MIB_TCP_STATE_CLOSED: st = "closed"; break;
                    case MIB_TCP_STATE_LISTEN: st = "listen"; break;
                    case MIB_TCP_STATE_SYN_SENT: st = "syn_sent"; break;
                    case MIB_TCP_STATE_SYN_RCVD: st = "syn_rcvd"; break;
                    case MIB_TCP_STATE_ESTAB: st = "established"; break;
                    case MIB_TCP_STATE_CLOSE_WAIT: st = "close_wait"; break;
                    case MIB_TCP_STATE_FIN_WAIT1: st = "fin_wait1"; break;
                    case MIB_TCP_STATE_FIN_WAIT2: st = "fin_wait2"; break;
                    case MIB_TCP_STATE_TIME_WAIT: st = "time_wait"; break;
                    case MIB_TCP_STATE_DELETE_TCB: st = "delete_tcb"; break;
                }
                char line[512];
                snprintf(line, sizeof line,
                         "{\"proto\":\"tcp\",\"local\":\"%s:%u\",\"remote\":\"%s:%u\",\"state\":\"%s\",\"pid\":%lu,\"name\":\"%s\"}",
                         lip, static_cast<unsigned>(ntohs(static_cast<u_short>(r.dwLocalPort))),
                         rip, static_cast<unsigned>(ntohs(static_cast<u_short>(r.dwRemotePort))),
                         st, static_cast<unsigned long>(r.dwOwningPid),
                         json_esc(names.count(r.dwOwningPid) ? names[r.dwOwningPid] : "").c_str());
                if (!items.empty()) items += ",";
                items += line;
            }
        } else {
            std::vector<char> buf(4 * 1024 * 1024);
            DWORD size = static_cast<DWORD>(buf.size());
            for (int attempt = 0; attempt < 3; ++attempt) {
                if (GetExtendedUdpTable(buf.data(), &size, FALSE, AF_INET,
                                        UDP_TABLE_OWNER_PID, 0) == NO_ERROR) break;
                buf.resize(size * 2);
                size = static_cast<DWORD>(buf.size());
            }
            auto *t = reinterpret_cast<MIB_UDPTABLE_OWNER_PID *>(buf.data());
            for (DWORD i = 0; i < t->dwNumEntries; ++i) {
                auto &r = t->table[i];
                char lip[32];
                DWORD l = ntohl(r.dwLocalAddr);
                snprintf(lip, sizeof lip, "%u.%u.%u.%u", (l >> 24) & 255, (l >> 16) & 255, (l >> 8) & 255, l & 255);
                char line[384];
                snprintf(line, sizeof line,
                         "{\"proto\":\"udp\",\"local\":\"%s:%u\",\"pid\":%lu,\"name\":\"%s\"}",
                         lip, static_cast<unsigned>(ntohs(static_cast<u_short>(r.dwLocalPort))),
                         static_cast<unsigned long>(r.dwOwningPid),
                         json_esc(names.count(r.dwOwningPid) ? names[r.dwOwningPid] : "").c_str());
                if (!items.empty()) items += ",";
                items += line;
            }
        }
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"rows\":[") + items + "]}");
        return;
    }

    if (op == "capture") {
        // A one-shot HTTP(S) capture proxy: start an HTTP proxy listener on a port that logs all
        // requests (method, host, path, headers, body up to a limit) into a ring buffer. Programs
        // that use this machine's proxy settings will flow through it. HTTPS shows CONNECT host.
        // ?op=capture&port=8899&start=1   start the proxy on that port
        // ?op=capture&start=0             stop it
        // ?op=capture&op2=fetch           return the captured log, optionally clearing it
        std::string op2;
        param(q, "op2", op2);
        if (op2 == "fetch") {
            extern std::mutex g_cap_m;
            extern std::vector<std::string> g_cap_log;
            std::lock_guard lk(g_cap_m);
            std::string items;
            for (auto &e : g_cap_log) {
                if (!items.empty()) items += ",";
                items += "\"" + json_esc(e) + "\"";
            }
            reply(s, 200, "application/json; charset=utf-8",
                  std::string("{\"ok\":true,\"count\":") + std::to_string(g_cap_log.size()) +
                  ",\"entries\":[" + items + "]}");
            return;
        }
        int port = param_int(q, "port", 8899);
        bool start = param_int(q, "start", 1) != 0;
        if (start) {
            extern std::atomic<bool> g_cap_on;
            extern std::atomic<int> g_cap_port;
            g_cap_port = port;
            g_cap_on = true;
            reply(s, 200, "application/json; charset=utf-8",
                  std::string("{\"ok\":true,\"proxyPort\":") + std::to_string(port) +
                  ",\"hint\":\"set system proxy to 127.0.0.1:" + std::to_string(port) +
                  ", fetch with /net?op=capture&op2=fetch\"}");
        } else {
            extern std::atomic<bool> g_cap_on;
            g_cap_on = false;
            reply(s, 200, "application/json; charset=utf-8", "{\"ok\":true,\"stopped\":true}");
        }
        return;
    }

    reply_json_err(s, 400, "unknown op, use tcp/udp/capture");
}

static void do_sysinfo(SOCKET s, const std::string &q) {
    std::string op;
    param(q, "op", op);
    if (op.empty()) op = "env";
    if (op == "env") {
        std::string out;
        LPWCH blk = GetEnvironmentStringsW();
        if (blk) {
            LPWCH p = blk;
            while (*p) {
                std::wstring w(p);
                size_t eq = w.find(L'=');
                if (eq != std::wstring::npos) {
                    if (!out.empty()) out += ",";
                    out += "\"" + json_esc(w2u(w.substr(0, eq))) + "\":\"" +
                           json_esc(w2u(w.substr(eq + 1))) + "\"";
                }
                p += w.size() + 1;
            }
            FreeEnvironmentStringsW(blk);
        }
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"env\":{") + out + "}}");
        return;
    }
    if (op == "disks") {
        std::string out;
        wchar_t drives[512] = {};
        DWORD n = GetLogicalDriveStringsW(512, drives);
        for (size_t i = 0; i < n;) {
            std::wstring d(drives + i);
            i += d.size() + 1;
            ULARGE_INTEGER total{}, free{};
            bool ok = GetDiskFreeSpaceExW(d.c_str(), &free, &total, nullptr) != 0;
            UINT dt = GetDriveTypeW(d.c_str());
            if (!out.empty()) out += ",";
            out += std::string("{\"drive\":\"") + json_esc(w2u(d)) + "\",\"type\":" +
                   std::to_string(dt) + ",\"totalGB\":" +
                   std::to_string(ok ? total.QuadPart / (1024 * 1024 * 1024) : -1) +
                   ",\"freeGB\":" +
                   std::to_string(ok ? free.QuadPart / (1024 * 1024 * 1024) : -1) + "}";
        }
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"disks\":[") + out + "]}");
        return;
    }
    if (op == "net") {
        // list adapters via GetAdaptersAddresses-ish simple approach: use getaddrinfo of local host
        char host[256] = {};
        gethostname(host, sizeof host);
        addrinfo hints{};
        hints.ai_family = AF_UNSPEC;
        hints.ai_socktype = SOCK_STREAM;
        addrinfo *res = nullptr;
        int r = getaddrinfo(host, nullptr, &hints, &res);
        std::string out;
        for (addrinfo *a = res; a; a = a->ai_next) {
            char ip[64] = {};
            if (a->ai_family == AF_INET) {
                sockaddr_in *sa = reinterpret_cast<sockaddr_in *>(a->ai_addr);
                inet_ntop(AF_INET, &sa->sin_addr, ip, sizeof ip);
            } else if (a->ai_family == AF_INET6) {
                sockaddr_in6 *sa = reinterpret_cast<sockaddr_in6 *>(a->ai_addr);
                inet_ntop(AF_INET6, &sa->sin6_addr, ip, sizeof ip);
            }
            if (ip[0]) {
                if (!out.empty()) out += ",";
                out += "\"" + std::string(ip) + "\"";
            }
        }
        if (res) freeaddrinfo(res);
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"host\":\"") + host + "\",\"ips\":[" + out + "]}");
        return;
    }
    if (op == "uptime") {
        ULONGLONG ms = GetTickCount64();
        char b[128];
        snprintf(b, sizeof b, "{\"ok\":true,\"uptimeMs\":%llu,\"uptimeH\":%llu}", ms, ms / 3600000);
        reply(s, 200, "application/json; charset=utf-8", b);
        return;
    }
    reply_json_err(s, 400, "unknown op, use env/disks/net/uptime");
}

static void do_clipboard(SOCKET s, const std::string &q, const HttpReq &req) {
    std::string op, text;
    param(q, "op", op);
    if (op.empty()) op = "get";
    if (!OpenClipboard(nullptr)) {
        reply_json_err(s, 500, "OpenClipboard failed");
        return;
    }
    if (op == "get") {
        std::string out = "{\"ok\":true,\"text\":\"\"}";
        HANDLE d = GetClipboardData(CF_UNICODETEXT);
        if (d) {
            wchar_t *w = static_cast<wchar_t *>(GlobalLock(d));
            if (w) {
                out = std::string("{\"ok\":true,\"text\":\"") + json_esc(w2u(w)) + "\"}";
                GlobalUnlock(d);
            }
        }
        CloseClipboard();
        reply(s, 200, "application/json; charset=utf-8", out);
        return;
    }
    if (op == "set") {
        param(q, "text", text);
        if (text.empty() && req.body.size() && req.method == "POST") text = req.body;
        std::wstring w = u2w(text);
        HGLOBAL g = GlobalAlloc(GMEM_MOVEABLE, (w.size() + 1) * sizeof(wchar_t));
        if (!g) {
            CloseClipboard();
            reply_json_err(s, 500, "GlobalAlloc failed");
            return;
        }
        void *p = GlobalLock(g);
        memcpy(p, w.c_str(), (w.size() + 1) * sizeof(wchar_t));
        GlobalUnlock(g);
        EmptyClipboard();
        HANDLE ok = SetClipboardData(CF_UNICODETEXT, g);
        CloseClipboard();
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":") + (ok ? "true" : "false") + "}");
        return;
    }
    CloseClipboard();
    reply_json_err(s, 400, "unknown op, use get/set");
}

static void do_inject(SOCKET s, const std::string &q, const HttpReq &req) {
    DWORD pid = static_cast<DWORD>(param_int(q, "pid", 0));
    if (!pid) {
        reply_json_err(s, 400, "pid is required");
        return;
    }
    HANDLE h = OpenProcess(PROCESS_VM_OPERATION | PROCESS_VM_WRITE | PROCESS_VM_READ, FALSE, pid);
    if (!h) {
        char m[64];
        snprintf(m, sizeof m, "OpenProcess(%lu) failed, error %lu", pid, GetLastError());
        reply_json_err(s, 500, m);
        return;
    }

    std::string op;
    param(q, "op", op);

    // modules: list the target's loaded modules (base + name, for module+offset math)
    if (op == "modules") {
        std::string mods;
        HMODULE hmods[256];
        DWORD needed = 0;
        int n = 0;
        if (EnumProcessModulesEx(h, hmods, sizeof hmods, &needed, LIST_MODULES_ALL)) {
            int cnt = static_cast<int>(needed / sizeof(HMODULE));
            if (cnt > 256) cnt = 256;
            wchar_t name[MAX_PATH];
            for (int i = 0; i < cnt; ++i) {
                MODULEINFO mi{};
                if (!GetModuleInformation(h, hmods[i], &mi, sizeof mi)) continue;
                DWORD ln = GetModuleFileNameExW(h, hmods[i], name, MAX_PATH);
                std::wstring wname(name, ln);
                std::string u = w2u(wname);
                char line[512];
                snprintf(line, sizeof line, "{\"base\":\"0x%llx\",\"size\":\"0x%llx\",\"name\":\"%s\"}",
                         static_cast<unsigned long long>(reinterpret_cast<uintptr_t>(mi.lpBaseOfDll)),
                         static_cast<unsigned long long>(mi.SizeOfImage), json_esc(u).c_str());
                if (!mods.empty()) mods += ",";
                mods += line;
                ++n;
            }
        }
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"pid\":") + std::to_string(pid) + ",\"modules\":[" + mods + "]}");
        CloseHandle(h);
        return;
    }

    // read: dump memory from the target. ?op=read&addr=0x...&size=NN[&enc=hex|b64]
    if (op == "read") {
        std::string astr, enc;
        param(q, "addr", astr);
        param(q, "enc", enc);
        uintptr_t addr = strtoull(astr.c_str(), nullptr, 0);
        int size = param_int(q, "size", 16);
        if (!addr || size <= 0 || size > (1 << 20)) {
            reply_json_err(s, 400, "addr and size (1..1048576) are required");
            CloseHandle(h);
            return;
        }
        std::vector<char> buf(static_cast<size_t>(size), 0);
        SIZE_T got = 0;
        if (!ReadProcessMemory(h, reinterpret_cast<LPCVOID>(addr), buf.data(), buf.size(), &got)) {
            char m[96];
            snprintf(m, sizeof m, "ReadProcessMemory failed, error %lu (got %zu)", GetLastError(), got);
            reply_json_err(s, 500, m);
            CloseHandle(h);
            return;
        }
        buf.resize(got);
        std::string payload;
        if (enc == "b64") {
            static const char *tbl = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
            size_t i = 0;
            while (i + 3 <= buf.size()) {
                unsigned v = (static_cast<unsigned char>(buf[i]) << 16) |
                             (static_cast<unsigned char>(buf[i + 1]) << 8) |
                             static_cast<unsigned char>(buf[i + 2]);
                payload += tbl[(v >> 18) & 63]; payload += tbl[(v >> 12) & 63];
                payload += tbl[(v >> 6) & 63]; payload += tbl[v & 63];
                i += 3;
            }
            if (i < buf.size()) {
                unsigned v = static_cast<unsigned char>(buf[i]) << 16;
                int rem = static_cast<int>(buf.size() - i);
                if (rem == 2) v |= static_cast<unsigned char>(buf[i + 1]) << 8;
                payload += tbl[(v >> 18) & 63]; payload += tbl[(v >> 12) & 63];
                payload += rem == 2 ? tbl[(v >> 6) & 63] : '=';
                payload += '=';
            }
        } else {
            static const char *hx = "0123456789abcdef";
            for (unsigned char c : buf) { payload += hx[c >> 4]; payload += hx[c & 15]; }
        }
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"pid\":") + std::to_string(pid) +
              ",\"addr\":\"" + astr + "\",\"size\":" + std::to_string(got) +
              ",\"data\":\"" + payload + "\"}");
        CloseHandle(h);
        return;
    }

    // write: patch bytes in the target. ?op=write&addr=0x...&data=<hex> (or raw POST body)
    if (op == "write") {
        std::string astr, data;
        param(q, "addr", astr);
        param(q, "data", data);
        if (data.empty() && req.body.size() && req.method == "POST") data = req.body;
        uintptr_t addr = strtoull(astr.c_str(), nullptr, 0);
        if (!addr) {
            reply_json_err(s, 400, "addr is required");
            CloseHandle(h);
            return;
        }
        std::string bytes;
        if (!data.empty() && data.find_first_not_of("0123456789abcdefABCDEF") == std::string::npos &&
            !(data.size() & 1)) {
            bytes = hex_to_bytes(data);
        } else if (req.body.size() && req.method == "POST") {
            bytes = req.body;
        }
        if (bytes.empty()) {
            reply_json_err(s, 400, "data (hex or raw POST body) is required");
            CloseHandle(h);
            return;
        }
        DWORD oldProt = 0;
        if (!VirtualProtectEx(h, reinterpret_cast<LPVOID>(addr), bytes.size(), PAGE_EXECUTE_READWRITE, &oldProt)) {
            char m[96];
            snprintf(m, sizeof m, "VirtualProtectEx failed, error %lu", GetLastError());
            reply_json_err(s, 500, m);
            CloseHandle(h);
            return;
        }
        SIZE_T written = 0;
        BOOL ok = WriteProcessMemory(h, reinterpret_cast<LPVOID>(addr), bytes.data(), bytes.size(), &written);
        DWORD werr = ok ? 0 : GetLastError();
        DWORD restore = 0;
        VirtualProtectEx(h, reinterpret_cast<LPVOID>(addr), bytes.size(), oldProt, &restore);
        if (!ok) {
            char m[96];
            snprintf(m, sizeof m, "WriteProcessMemory failed, error %lu (wrote %zu/%zu)", werr, written, bytes.size());
            reply_json_err(s, 500, m);
            CloseHandle(h);
            return;
        }
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"pid\":") + std::to_string(pid) +
              ",\"addr\":\"" + astr + "\",\"wrote\":" + std::to_string(written) + "}");
        CloseHandle(h);
        return;
    }

    // threads: list threads of the target (tid, start address)
    if (op == "threads") {
        std::string ths;
        HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
        if (snap != INVALID_HANDLE_VALUE) {
            THREADENTRY32 te{};
            te.dwSize = sizeof te;
            int n = 0;
            if (Thread32First(snap, &te)) {
                do {
                    if (te.th32OwnerProcessID != pid) continue;
                    char line[96];
                    snprintf(line, sizeof line, "{\"tid\":%lu,\"pri\":%ld}",
                             te.th32ThreadID, static_cast<long>(te.tpDeltaPri));
                    if (!ths.empty()) ths += ",";
                    ths += line;
                    if (++n >= 128) break;
                } while (Thread32Next(snap, &te));
            }
            CloseHandle(snap);
        }
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"pid\":") + std::to_string(pid) + ",\"threads\":[" + ths + "]}");
        CloseHandle(h);
        return;
    }

    // windowtext / wintitle: read the main window title of the target (sanity check it is alive)
    if (op == "alive") {
        DWORD code = 0;
        BOOL ok = GetExitCodeProcess(h, &code);
        bool alive = ok && code == STILL_ACTIVE;
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"pid\":") + std::to_string(pid) +
              ",\"alive\":" + (alive ? "true" : "false") + "}");
        CloseHandle(h);
        return;
    }

    // scan: memory scanner session (like a tiny Cheat Engine over HTTP)
    //   op=scan&mode=first|next&type=int32&cond=eq&value=100[&pid]
    //   op=scan&mode=filter&cond=eq&value=87
    //   op=scan&mode=reset
    if (op == "scan") {
        std::string mode, type, cond, vs;
        param(q, "mode", mode);
        param(q, "type", type);
        param(q, "cond", cond);
        param(q, "value", vs);
        if (mode.empty()) mode = "first";
        if (cond.empty()) cond = "eq";
        if (mode == "reset") {
            std::lock_guard lk(g_scan.m);
            g_scan.addrs.clear();
            reply(s, 200, "application/json; charset=utf-8", "{\"ok\":true,\"cleared\":true}");
            CloseHandle(h);
            return;
        }
        double val = vs.empty() ? 0.0 : atof(vs.c_str());
        int vsz = val_size(type.empty() ? "int32" : type);
        if (mode == "first") {
            std::lock_guard lk(g_scan.m);
            g_scan.addrs.clear();
            SYSTEM_INFO si{};
            GetSystemInfo(&si);
            uintptr_t addr = 0;
            MEMORY_BASIC_INFORMATION mbi{};
            const size_t kChunk = 1u << 20;
            std::vector<unsigned char> buf(kChunk);
            bool exact = cond == "eq";
            for (; addr < reinterpret_cast<uintptr_t>(si.lpMaximumApplicationAddress);) {
                if (!VirtualQueryEx(h, reinterpret_cast<LPCVOID>(addr), &mbi, sizeof mbi)) break;
                uintptr_t base = reinterpret_cast<uintptr_t>(mbi.BaseAddress), rsize = mbi.RegionSize;
                bool readable = (mbi.State == MEM_COMMIT) &&
                                !(mbi.Protect & (PAGE_NOACCESS | PAGE_GUARD));
                if (readable && rsize >= static_cast<size_t>(vsz)) {
                    for (uintptr_t p = base; p < base + rsize; p += kChunk) {
                        size_t want = kChunk;
                        if (p + want > base + rsize) want = static_cast<size_t>(base + rsize - p);
                        SIZE_T got = 0;
                        if (!ReadProcessMemory(h, reinterpret_cast<LPCVOID>(p), buf.data(), want, &got)) break;
                        if (got < static_cast<size_t>(vsz)) break;
                        for (size_t i = 0; i + static_cast<size_t>(vsz) <= got; i += 4) {
                            double v = 0;
                            buf_to_val(buf.data() + i, type.empty() ? "int32" : type, v);
                            if (cmp_val(v, val, cond)) {
                                if (exact || !vs.empty() || cond != "eq") {
                                    g_scan.addrs.push_back(p + i);
                                    if (g_scan.addrs.size() >= 65536) break;
                                }
                            }
                        }
                        if (g_scan.addrs.size() >= 65536) break;
                    }
                }
                addr = base + rsize;
                if (g_scan.addrs.size() >= 65536) break;
            }
            reply(s, 200, "application/json; charset=utf-8",
                  std::string("{\"ok\":true,\"found\":") + std::to_string(g_scan.addrs.size()) + "}");
            CloseHandle(h);
            return;
        }
        if (mode == "filter") {
            std::lock_guard lk(g_scan.m);
            std::vector<unsigned char> buf(8);
            std::vector<uintptr_t> keep;
            for (uintptr_t a : g_scan.addrs) {
                SIZE_T got = 0;
                if (!ReadProcessMemory(h, reinterpret_cast<LPCVOID>(a), buf.data(), static_cast<size_t>(vsz), &got) ||
                    got != static_cast<SIZE_T>(vsz)) continue;
                double v = 0;
                buf_to_val(buf.data(), type.empty() ? "int32" : type, v);
                if (cmp_val(v, val, cond)) keep.push_back(a);
            }
            g_scan.addrs.swap(keep);
            std::string list;
            for (size_t i = 0; i < g_scan.addrs.size() && i < 200; ++i) {
                char a[32];
                snprintf(a, sizeof a, "\"0x%llx\"", static_cast<unsigned long long>(g_scan.addrs[i]));
                if (!list.empty()) list += ",";
                list += a;
            }
            reply(s, 200, "application/json; charset=utf-8",
                  std::string("{\"ok\":true,\"found\":") + std::to_string(g_scan.addrs.size()) +
                  ",\"addrs\":[" + list + "]}");
            CloseHandle(h);
            return;
        }
        reply_json_err(s, 400, "mode must be first/next/filter/reset");
        CloseHandle(h);
        return;
    }

    // pointerderef: walk a pointer chain. ?op=pointerderef&base=0x...&off=0x1C,0x14,0x8
    if (op == "pointerderef") {
        std::string bstr, ostr;
        param(q, "base", bstr);
        param(q, "off", ostr);
        uintptr_t cur = strtoull(bstr.c_str(), nullptr, 0);
        if (!cur) {
            reply_json_err(s, 400, "base is required");
            CloseHandle(h);
            return;
        }
        std::vector<uintptr_t> offs;
        size_t pos = 0;
        while (pos < ostr.size()) {
            size_t e = ostr.find(',', pos);
            std::string part = ostr.substr(pos, e == std::string::npos ? std::string::npos : e - pos);
            offs.push_back(strtoull(part.c_str(), nullptr, 0));
            pos = e == std::string::npos ? ostr.size() : e + 1;
        }
        for (uintptr_t o : offs) {
            SIZE_T got = 0;
            uintptr_t next = 0;
            if (!ReadProcessMemory(h, reinterpret_cast<LPCVOID>(cur + o), &next, sizeof next, &got) ||
                got != sizeof next) {
                char m[96];
                snprintf(m, sizeof m, "deref failed at 0x%llx+0x%llx, error %lu",
                         static_cast<unsigned long long>(cur), static_cast<unsigned long long>(o), GetLastError());
                reply_json_err(s, 500, m);
                CloseHandle(h);
                return;
            }
            cur = next;
        }
        char out[64];
        snprintf(out, sizeof out, "0x%llx", static_cast<unsigned long long>(cur));
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"addr\":\"") + out + "\"}");
        CloseHandle(h);
        return;
    }

    // dllinject: remote LoadLibraryW. ?op=dllinject&pid&dll=D:\path\to.dll[&tid=]
    // Chain: alloc path string in target -> resolve kernel32!LoadLibraryW from the remote PE ->
    // queue an APC whose routine is LoadLibraryW with arg = path address.
    if (op == "dllinject") {
        std::string dll;
        param(q, "dll", dll);
        if (dll.empty()) {
            reply_json_err(s, 400, "dll path is required");
            CloseHandle(h);
            return;
        }
        std::wstring wpath = u2w(dll);
        DWORD attr = GetFileAttributesW(wpath.c_str());
        if (attr == INVALID_FILE_ATTRIBUTES) {
            reply_json_err(s, 400, "dll file not found on this machine");
            CloseHandle(h);
            return;
        }
        uintptr_t k32 = remote_module_base(h, "kernel32.dll");
        if (!k32) {
            reply_json_err(s, 500, "kernel32.dll not found in target");
            CloseHandle(h);
            return;
        }
        uintptr_t loadlib = remote_proc_addr(h, k32, "LoadLibraryW");
        if (!loadlib) {
            reply_json_err(s, 500, "LoadLibraryW not resolved in remote kernel32");
            CloseHandle(h);
            return;
        }
        SIZE_T pathBytes = (wpath.size() + 1) * sizeof(wchar_t);
        LPVOID remote = VirtualAllocEx(h, nullptr, pathBytes, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
        if (!remote) {
            char m[96];
            snprintf(m, sizeof m, "VirtualAllocEx failed, error %lu", GetLastError());
            reply_json_err(s, 500, m);
            CloseHandle(h);
            return;
        }
        SIZE_T written = 0;
        if (!WriteProcessMemory(h, remote, wpath.c_str(), pathBytes, &written) || written != pathBytes) {
            char m[96];
            snprintf(m, sizeof m, "WriteProcessMemory failed, error %lu", GetLastError());
            VirtualFreeEx(h, remote, 0, MEM_RELEASE);
            reply_json_err(s, 500, m);
            CloseHandle(h);
            return;
        }
        DWORD tid_pref = static_cast<DWORD>(param_int(q, "tid", 0));
        HANDLE th = pick_thread(pid, tid_pref);
        if (!th) {
            VirtualFreeEx(h, remote, 0, MEM_RELEASE);
            reply_json_err(s, 500, "no injectable thread found");
            CloseHandle(h);
            return;
        }
        BOOL queued = QueueUserAPC(reinterpret_cast<PAPCFUNC>(loadlib), th,
                                   reinterpret_cast<ULONG_PTR>(remote));
        DWORD terr = queued ? 0 : GetLastError();
        CloseHandle(th);
        char lb[32], ra[32];
        snprintf(lb, sizeof lb, "0x%llx", static_cast<unsigned long long>(loadlib));
        snprintf(ra, sizeof ra, "0x%llx", static_cast<unsigned long long>(reinterpret_cast<uintptr_t>(remote)));
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":") + (queued ? "true" : "false") +
              ",\"loadLibraryW\":\"" + lb + "\",\"pathAddr\":\"" + ra + "\"" +
              (queued ? ",\"apcQueued\":true" : "") +
              (queued ? "" : std::string(",\"error\":\"QueueUserAPC failed ") + std::to_string(terr) + "\"") +
              "}");
        if (!queued) VirtualFreeEx(h, remote, 0, MEM_RELEASE);
        CloseHandle(h);
        return;
    }

    // hookinfo: dump first 16 bytes at addr with a light ARM64/x64 hint
    if (op == "hookinfo") {
        do_hookinfo(s, h, q);
        CloseHandle(h);
        return;
    }

    // timehook: set a consistent fake GetTickCount64 base for the target by patching a
    // chosen address with bytes supplied by the caller. The kernel-side time APIs in
    // PocketNT come from its own NtQueryPerformanceCounter; a runtime patch is the only
    // external way. This endpoint just wraps op=write for ergonomics: give addr of the
    // time function (find via modules + remote_proc_addr path) and the patch bytes.
    // Typical: patch GetTickCount64's first 4 bytes with 'b ret' (ARM64 ret = C0035FD6) to
    // freeze it, or redirect to a cave that returns a constant. Use op=dllinject for logic.
    if (op == "timehook") {
        std::string astr, data;
        param(q, "addr", astr);
        param(q, "data", data);
        uintptr_t addr = strtoull(astr.c_str(), nullptr, 0);
        if ((astr != "gtick" && astr != "gtickfrozen" && !addr) ||
            (astr != "gtickfrozen" && data.empty())) {
            reply_json_err(s, 400, "addr and data(hex) are required");
            CloseHandle(h);
            return;
        }
        // resolve kernel32!GetTickCount64 automatically if addr==0xk32name
        if (astr == "gtick") {
            uintptr_t k32 = remote_module_base(h, "kernel32.dll");
            if (!k32) { reply_json_err(s, 500, "kernel32 not found"); CloseHandle(h); return; }
            addr = remote_proc_addr(h, k32, "GetTickCount64");
            if (!addr) { reply_json_err(s, 500, "GetTickCount64 not resolved"); CloseHandle(h); return; }
        }
        if (astr == "gtickfrozen") {
            // convenience: patch GetTickCount64 to immediately return a constant via
            //   ARM64: mov w0, #imm; ret   (only up to 0xFFFF constants)
            uintptr_t k32 = remote_module_base(h, "kernel32.dll");
            if (!k32) { reply_json_err(s, 500, "kernel32 not found"); CloseHandle(h); return; }
            addr = remote_proc_addr(h, k32, "GetTickCount64");
            if (!addr) { reply_json_err(s, 500, "GetTickCount64 not resolved"); CloseHandle(h); return; }
            int cval = param_int(q, "value", 1000000);
            if (cval < 0 || cval > 65535) cval = 1000000;
            uint16_t imm = static_cast<uint16_t>(cval);
            // movz w0, #imm  = 0x52800000 | (imm << 5)
            uint32_t insn = 0x52800000u | (static_cast<uint32_t>(imm) << 5);
            unsigned char patch[8] = {
                static_cast<unsigned char>(insn & 0xFF),
                static_cast<unsigned char>((insn >> 8) & 0xFF),
                static_cast<unsigned char>((insn >> 16) & 0xFF),
                static_cast<unsigned char>((insn >> 24) & 0xFF),
                0xC0, 0x03, 0x5F, 0xD6  // ret
            };
            DWORD oldP = 0;
            if (!VirtualProtectEx(h, reinterpret_cast<LPVOID>(addr), sizeof patch, PAGE_EXECUTE_READWRITE, &oldP)) {
                reply_json_err(s, 500, "VirtualProtectEx failed");
                CloseHandle(h);
                return;
            }
            SIZE_T wr = 0;
            BOOL okw = WriteProcessMemory(h, reinterpret_cast<LPVOID>(addr), patch, sizeof patch, &wr);
            DWORD rp = 0;
            VirtualProtectEx(h, reinterpret_cast<LPVOID>(addr), sizeof patch, oldP, &rp);
            char ab[32];
            snprintf(ab, sizeof ab, "0x%llx", static_cast<unsigned long long>(addr));
            reply(s, 200, "application/json; charset=utf-8",
                  std::string("{\"ok\":") + (okw ? "true" : "false") + ",\"addr\":\"" + ab +
                  "\",\"patched\":8,\"constant\":" + std::to_string(cval) + "}");
            CloseHandle(h);
            return;
        }
        std::string bytes = hex_to_bytes(data);
        if (bytes.empty()) {
            reply_json_err(s, 400, "data is not valid hex");
            CloseHandle(h);
            return;
        }
        DWORD oldP = 0;
        if (!VirtualProtectEx(h, reinterpret_cast<LPVOID>(addr), bytes.size(), PAGE_EXECUTE_READWRITE, &oldP)) {
            reply_json_err(s, 500, "VirtualProtectEx failed");
            CloseHandle(h);
            return;
        }
        SIZE_T wr = 0;
        BOOL okw = WriteProcessMemory(h, reinterpret_cast<LPVOID>(addr), bytes.data(), bytes.size(), &wr);
        DWORD rp = 0;
        VirtualProtectEx(h, reinterpret_cast<LPVOID>(addr), bytes.size(), oldP, &rp);
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":") + (okw ? "true" : "false") + ",\"wrote\":" + std::to_string(wr) + "}");
        CloseHandle(h);
        return;
    }

    // status: list committed regions of the target
    if (op == "status") {
        std::string pages;
        uintptr_t addr = 0;
        SYSTEM_INFO si{};
        GetSystemInfo(&si);
        MEMORY_BASIC_INFORMATION mbi{};
        int n = 0;
        for (; addr < reinterpret_cast<uintptr_t>(si.lpMaximumApplicationAddress) && n < 64;) {
            if (!VirtualQueryEx(h, reinterpret_cast<LPCVOID>(addr), &mbi, sizeof mbi)) break;
            if (mbi.State == MEM_COMMIT) {
                char line[160];
                snprintf(line, sizeof line, "{\"base\":\"0x%llx\",\"size\":\"0x%llx\",\"protect\":%lu,\"state\":%lu}",
                         static_cast<unsigned long long>(reinterpret_cast<uintptr_t>(mbi.BaseAddress)),
                         static_cast<unsigned long long>(mbi.RegionSize),
                         mbi.Protect, mbi.State);
                if (!pages.empty()) pages += ",";
                pages += line;
                ++n;
            }
            addr = reinterpret_cast<uintptr_t>(mbi.BaseAddress) + mbi.RegionSize;
        }
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"pid\":") + std::to_string(pid) + ",\"pages\":[" + pages + "]}");
        CloseHandle(h);
        return;
    }

    // free: release a region previously allocated
    if (op == "free") {
        std::string bstr;
        param(q, "base", bstr);
        uintptr_t base = strtoull(bstr.c_str(), nullptr, 0);
        if (!base) {
            reply_json_err(s, 400, "base is required for op=free");
            CloseHandle(h);
            return;
        }
        SIZE_T size = 0;
        BOOL ok = VirtualFreeEx(h, reinterpret_cast<LPVOID>(base), size, MEM_RELEASE);
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":") + (ok ? "true" : "false") + ",\"freed\":\"0x" + bstr + "\"}");
        CloseHandle(h);
        return;
    }

    // default: write shellcode and queue a user APC to a target thread
    std::string sc;
    param(q, "shellcode", sc);
    if (sc.empty() && req.body.size() && req.method == "POST") sc = req.body;
    if (sc.empty()) {
        reply_json_err(s, 400, "shellcode (hex or raw POST body) is required");
        CloseHandle(h);
        return;
    }
    std::string bytes;
    if (sc.size() >= 2 && !(sc.size() & 1) &&
        sc.find_first_not_of("0123456789abcdefABCDEF") == std::string::npos) {
        bytes = hex_to_bytes(sc);
    } else if (req.body.size()) {
        bytes = req.body;
    }
    if (bytes.empty()) {
        reply_json_err(s, 400, "shellcode is empty or not valid hex");
        CloseHandle(h);
        return;
    }

    // 1) allocate RW memory in the target
    LPVOID remote = VirtualAllocEx(h, nullptr, bytes.size(), MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
    if (!remote) {
        char m[96];
        snprintf(m, sizeof m, "VirtualAllocEx failed, error %lu", GetLastError());
        reply_json_err(s, 500, m);
        CloseHandle(h);
        return;
    }

    // 2) write shellcode
    SIZE_T written = 0;
    if (!WriteProcessMemory(h, remote, bytes.data(), bytes.size(), &written) || written != bytes.size()) {
        char m[96];
        snprintf(m, sizeof m, "WriteProcessMemory failed, error %lu (wrote %zu/%zu)", GetLastError(), written, bytes.size());
        VirtualFreeEx(h, remote, 0, MEM_RELEASE);
        reply_json_err(s, 500, m);
        CloseHandle(h);
        return;
    }

    // 3) make it executable
    DWORD oldProt = 0;
    if (!VirtualProtectEx(h, remote, bytes.size(), PAGE_EXECUTE_READ, &oldProt)) {
        char m[96];
        snprintf(m, sizeof m, "VirtualProtectEx failed, error %lu", GetLastError());
        VirtualFreeEx(h, remote, 0, MEM_RELEASE);
        reply_json_err(s, 500, m);
        CloseHandle(h);
        return;
    }

    // 4) queue a user APC on a target thread (executes when that thread is alertable)
    DWORD target_tid = static_cast<DWORD>(param_int(q, "tid", 0));
    HANDLE th = pick_thread(pid, target_tid);
    if (!th) {
        char m[96];
        snprintf(m, sizeof m, "no injectable thread found in pid %lu", pid);
        VirtualFreeEx(h, remote, 0, MEM_RELEASE);
        reply_json_err(s, 500, m);
        CloseHandle(h);
        return;
    }

    // APC routine: execute the shellcode. On x64 guest programs, QueueUserAPC's routine
    // receives the shellcode address as an argument in rcx; on ARM64 in x0.
    PAPCFUNC routine = reinterpret_cast<PAPCFUNC>(remote);
    ULONG_PTR apc_arg = 0;
    BOOL queued = QueueUserAPC(routine, th, apc_arg);
    DWORD terr = queued ? 0 : GetLastError();
    CloseHandle(th);
    if (!queued) {
        char m[96];
        snprintf(m, sizeof m, "QueueUserAPC failed, error %lu", terr);
        VirtualFreeEx(h, remote, 0, MEM_RELEASE);
        reply_json_err(s, 500, m);
        CloseHandle(h);
        return;
    }

    char addr_hex[32];
    snprintf(addr_hex, sizeof addr_hex, "0x%llx", static_cast<unsigned long long>(reinterpret_cast<uintptr_t>(remote)));
    reply(s, 200, "application/json; charset=utf-8",
          std::string("{\"ok\":true,\"pid\":") + std::to_string(pid) +
          ",\"size\":" + std::to_string(bytes.size()) +
          ",\"addr\":\"" + addr_hex + "\",\"apcQueued\":true}");
    CloseHandle(h);
}

static void do_proc(SOCKET s, const std::string &q, const HttpReq &req) {
    std::string op;
    param(q, "op", op);
    if (op.empty()) op = "list";

    // tree: process tree (parent -> children), optional filter on root name
    if (op == "tree") {
        struct PInfo {
            DWORD pid, ppid;
            std::string name;
        };
        std::vector<PInfo> procs;
        HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == INVALID_HANDLE_VALUE) {
            reply_json_err(s, 500, "CreateToolhelp32Snapshot failed");
            return;
        }
        PROCESSENTRY32W pe{};
        pe.dwSize = sizeof pe;
        if (Process32FirstW(snap, &pe)) {
            do {
                procs.push_back({pe.th32ProcessID, pe.th32ParentProcessID, w2u(pe.szExeFile)});
            } while (Process32NextW(snap, &pe));
        }
        CloseHandle(snap);
        std::function<std::string(DWORD, int)> build = [&](DWORD pid, int depth) -> std::string {
            std::string out;
            for (const auto &p : procs) {
                if (p.ppid != pid) continue;
                char line[512];
                snprintf(line, sizeof line, "{\"pid\":%lu,\"ppid\":%lu,\"name\":\"%s\",\"depth\":%d,",
                         static_cast<unsigned long>(p.pid), static_cast<unsigned long>(p.ppid),
                         json_esc(p.name).c_str(), depth);
                out += std::string(line) + "\"children\":[" + build(p.pid, depth + 1) + "]},";
            }
            return out;
        };
        // optional root: start from the process with that name, else from all roots (ppid not in list)
        std::string root;
        param(q, "root", root);
        std::string out;
        if (!root.empty()) {
            std::string lroot = root;
            for (auto &c : lroot) c = static_cast<char>(tolower(static_cast<unsigned char>(c)));
            for (const auto &p : procs) {
                std::string ln = p.name;
                for (auto &c : ln) c = static_cast<char>(tolower(static_cast<unsigned char>(c)));
                if (ln == lroot) {
                    char line[512];
                    snprintf(line, sizeof line, "{\"pid\":%lu,\"ppid\":%lu,\"name\":\"%s\",\"depth\":0,",
                             static_cast<unsigned long>(p.pid), static_cast<unsigned long>(p.ppid),
                             json_esc(p.name).c_str());
                    out += std::string(line) + "\"children\":[" + build(p.pid, 1) + "]},";
                }
            }
        } else {
            // all roots: processes whose parent is not in the list
            for (const auto &p : procs) {
                bool parent_known = false;
                for (const auto &q2 : procs) if (q2.pid == p.ppid) { parent_known = true; break; }
                if (parent_known) continue;
                char line[512];
                snprintf(line, sizeof line, "{\"pid\":%lu,\"ppid\":%lu,\"name\":\"%s\",\"depth\":0,",
                         static_cast<unsigned long>(p.pid), static_cast<unsigned long>(p.ppid),
                         json_esc(p.name).c_str());
                out += std::string(line) + "\"children\":[" + build(p.pid, 1) + "]},";
            }
        }
        if (!out.empty() && out.back() == ',') out.pop_back();
        reply(s, 200, "application/json; charset=utf-8",
              std::string("{\"ok\":true,\"tree\":[") + out + "]}");
        return;
    }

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
        std::string op;
        param(query, "op", op);
        if (op == "watch") fs_watch_op(s, query);
        else do_fs(s, query, req);
    } else if (path == "/proc") {
        do_proc(s, query, req);
    } else if (path == "/inject") {
        do_inject(s, query, req);
    } else if (path == "/windows") {
        do_windows(s, query);
    } else if (path == "/keyboard") {
        do_keyboard(s, query);
    } else if (path == "/clipboard") {
        do_clipboard(s, query, req);
    } else if (path == "/registry") {
        do_registry(s, query);
    } else if (path == "/uninstall") {
        do_uninstall(s, query);
    } else if (path == "/strings") {
        do_strings(s, query, req);
    } else if (path == "/api") {
        do_api(s, query, req);
    } else if (path == "/spoo") {
        do_spoof(s, query);
    } else if (path == "/sysinfo") {
        do_sysinfo(s, query);
    } else if (path == "/net") {
        do_net(s, query);
    } else if (path == "/persist") {
        do_persist(s, query);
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
    DWORD tv = 5000;
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char *>(&tv), sizeof tv);
    int no = 1;
    setsockopt(s, IPPROTO_TCP, TCP_NODELAY, reinterpret_cast<const char *>(&no), sizeof no);
    std::string data;
    char buf[8192];
    size_t hdr_end = std::string::npos, content_len = 0;
    for (;;) {
        int k = recv(s, buf, sizeof buf, 0);
        if (k <= 0) break;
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
            if (content_len > (64ull << 20)) content_len = 64ull << 20;
            total = hdr_end + 4 + content_len;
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
    if (read_conf(g_port, g_key, g_fps, g_quality, g_maxw, g_host, had_conf)) {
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
    if (const char *e = getenv("PNTVIEW_HOST")) g_host = e;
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

    srand(static_cast<unsigned>(GetTickCount64()) ^ static_cast<unsigned>(GetCurrentProcessId()));
    spoof_startup_check();

    if (SUCCEEDED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE))) {
        create_shortcuts();
        CoUninitialize();
    }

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
    if (g_host.empty() || g_host == "*" || g_host == "0.0.0.0") {
        addr.sin_addr.s_addr = htonl(INADDR_ANY);
    } else if (inet_pton(AF_INET, g_host.c_str(), &addr.sin_addr) != 1) {
        pnt_log("bad host %s, falling back to 0.0.0.0", g_host.c_str());
        g_host = "0.0.0.0";
        addr.sin_addr.s_addr = htonl(INADDR_ANY);
    }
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
    pnt_log("listening: http://%s:%d/  (fps=%d q=%d maxw=%d)", g_host.c_str(), g_port, g_fps, g_quality, g_maxw);
    // A non-blocking accept loop: it cannot be left waiting on a listen request that never comes back.
    u_long nonblock = 1;
    ioctlsocket(ls, FIONBIO, &nonblock);
    for (;;) {
        heartbeat_and_stats();
        ensure_capture_proxy();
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

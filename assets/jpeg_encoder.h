// Minimal baseline JPEG encoder (4:4:4, fixed Huffman tables).
// Header-only, portable C++17. Input: top-down BGRX pixels (4 bytes per pixel).
#pragma once
#include <cmath>
#include <cstdint>
#include <vector>
#include <algorithm>

namespace pj {

struct BitWriter {
    std::vector<uint8_t> out;
    uint32_t bits = 0;
    int nbits = 0;
    void byte(uint8_t b) {
        out.push_back(b);
        if (b == 0xFF) out.push_back(0x00);
    }
    void put(uint32_t v, int n) {
        for (int i = n - 1; i >= 0; --i) {
            bits = (bits << 1) | ((v >> i) & 1);
            if (++nbits == 8) {
                byte(static_cast<uint8_t>(bits));
                bits = 0;
                nbits = 0;
            }
        }
    }
    void flush() {
        if (nbits > 0) {
            bits = (bits << (8 - nbits)) | ((1u << (8 - nbits)) - 1);
            byte(static_cast<uint8_t>(bits & 0xFF));
            bits = 0;
            nbits = 0;
        }
    }
};

struct Huff {
    uint16_t code[256]{};
    uint8_t size[256]{};
    void build(const uint8_t* counts, const uint8_t* vals) {
        int k = 0;
        uint32_t c = 0;
        for (int len = 1; len <= 16; ++len) {
            for (int i = 0; i < counts[len - 1]; ++i) {
                uint8_t sym = vals[k++];
                code[sym] = static_cast<uint16_t>(c);
                size[sym] = static_cast<uint8_t>(len);
                ++c;
            }
            c <<= 1;
        }
    }
};

inline const uint8_t* zigzag() {
    static const uint8_t z[64] = {
        0,1,8,16,9,2,3,10,17,24,32,25,18,11,4,5,
        12,19,26,33,40,48,41,34,27,20,13,6,7,14,21,28,
        35,42,49,56,57,50,43,36,29,22,15,23,30,37,44,51,
        58,59,52,45,38,31,39,46,53,60,61,54,47,55,62,63};
    return z;
}

inline const uint8_t* lum_quant() {
    static const uint8_t q[64] = {
        16,11,10,16,24,40,51,61, 12,12,14,19,26,58,60,55,
        14,13,16,24,40,57,69,56, 14,17,22,29,51,87,80,62,
        18,22,37,56,68,109,103,77, 24,35,55,64,81,104,113,92,
        49,64,78,87,103,121,120,101, 72,92,95,98,112,100,103,99};
    return q;
}
inline const uint8_t* chrom_quant() {
    static const uint8_t q[64] = {
        17,18,24,47,99,99,99,99, 18,21,26,66,99,99,99,99,
        24,26,56,99,99,99,99,99, 47,66,99,99,99,99,99,99,
        99,99,99,99,99,99,99,99, 99,99,99,99,99,99,99,99,
        99,99,99,99,99,99,99,99, 99,99,99,99,99,99,99,99};
    return q;
}

inline const uint8_t* ac_lum_bits() {
    static const uint8_t b[16] = {0,2,1,3,3,2,4,3,5,5,4,4,0,0,1,0x7d}; return b;
}
inline const uint8_t* ac_lum_vals() {
    static const uint8_t v[162] = {
        0x01,0x02,0x03,0x00,0x04,0x11,0x05,0x12,0x21,0x31,0x41,0x06,0x13,0x51,0x61,0x07,
        0x22,0x71,0x14,0x32,0x81,0x91,0xa1,0x08,0x23,0x42,0xb1,0xc1,0x15,0x52,0xd1,0xf0,
        0x24,0x33,0x62,0x72,0x82,0x09,0x0a,0x16,0x17,0x18,0x19,0x1a,0x25,0x26,0x27,0x28,
        0x29,0x2a,0x34,0x35,0x36,0x37,0x38,0x39,0x3a,0x43,0x44,0x45,0x46,0x47,0x48,0x49,
        0x4a,0x53,0x54,0x55,0x56,0x57,0x58,0x59,0x5a,0x63,0x64,0x65,0x66,0x67,0x68,0x69,
        0x6a,0x73,0x74,0x75,0x76,0x77,0x78,0x79,0x7a,0x83,0x84,0x85,0x86,0x87,0x88,0x89,
        0x8a,0x92,0x93,0x94,0x95,0x96,0x97,0x98,0x99,0x9a,0xa2,0xa3,0xa4,0xa5,0xa6,0xa7,
        0xa8,0xa9,0xaa,0xb2,0xb3,0xb4,0xb5,0xb6,0xb7,0xb8,0xb9,0xba,0xc2,0xc3,0xc4,0xc5,
        0xc6,0xc7,0xc8,0xc9,0xca,0xd2,0xd3,0xd4,0xd5,0xd6,0xd7,0xd8,0xd9,0xda,0xe1,0xe2,
        0xe3,0xe4,0xe5,0xe6,0xe7,0xe8,0xe9,0xea,0xf1,0xf2,0xf3,0xf4,0xf5,0xf6,0xf7,0xf8,
        0xf9,0xfa};
    return v;
}
inline const uint8_t* ac_chrom_bits() {
    static const uint8_t b[16] = {0,2,1,2,4,4,3,4,7,5,4,4,0,1,2,0x77}; return b;
}
inline const uint8_t* ac_chrom_vals() {
    static const uint8_t v[162] = {
        0x00,0x01,0x02,0x03,0x11,0x04,0x05,0x21,0x31,0x06,0x12,0x41,0x51,0x07,0x61,0x71,
        0x13,0x22,0x32,0x81,0x08,0x14,0x42,0x91,0xa1,0xb1,0xc1,0x09,0x23,0x33,0x52,0xf0,
        0x15,0x62,0x72,0xd1,0x0a,0x16,0x24,0x34,0xe1,0x25,0xf1,0x17,0x18,0x19,0x1a,0x26,
        0x27,0x28,0x29,0x2a,0x35,0x36,0x37,0x38,0x39,0x3a,0x43,0x44,0x45,0x46,0x47,0x48,
        0x49,0x4a,0x53,0x54,0x55,0x56,0x57,0x58,0x59,0x5a,0x63,0x64,0x65,0x66,0x67,0x68,
        0x69,0x6a,0x73,0x74,0x75,0x76,0x77,0x78,0x79,0x7a,0x82,0x83,0x84,0x85,0x86,0x87,
        0x88,0x89,0x8a,0x92,0x93,0x94,0x95,0x96,0x97,0x98,0x99,0x9a,0xa2,0xa3,0xa4,0xa5,
        0xa6,0xa7,0xa8,0xa9,0xaa,0xb2,0xb3,0xb4,0xb5,0xb6,0xb7,0xb8,0xb9,0xba,0xc2,0xc3,
        0xc4,0xc5,0xc6,0xc7,0xc8,0xc9,0xca,0xd2,0xd3,0xd4,0xd5,0xd6,0xd7,0xd8,0xd9,0xda,
        0xe2,0xe3,0xe4,0xe5,0xe6,0xe7,0xe8,0xe9,0xea,0xf2,0xf3,0xf4,0xf5,0xf6,0xf7,0xf8,
        0xf9,0xfa};
    return v;
}

inline const Huff& huff_dc_l() {
    static Huff h = [] { static const uint8_t b[16]={0,1,5,1,1,1,1,1,1,0,0,0,0,0,0,0}; static const uint8_t v[12]={0,1,2,3,4,5,6,7,8,9,10,11}; Huff x; x.build(b,v); return x; }();
    return h;
}
inline const Huff& huff_dc_c() {
    static Huff h = [] { static const uint8_t b[16]={0,3,1,1,1,1,1,1,1,1,1,0,0,0,0,0}; static const uint8_t v[12]={0,1,2,3,4,5,6,7,8,9,10,11}; Huff x; x.build(b,v); return x; }();
    return h;
}
inline const Huff& huff_ac_l() { static Huff h = [] { Huff x; x.build(ac_lum_bits(), ac_lum_vals()); return x; }(); return h; }
inline const Huff& huff_ac_c() { static Huff h = [] { Huff x; x.build(ac_chrom_bits(), ac_chrom_vals()); return x; }(); return h; }

struct Basis {
    double b[8][8]{};
    Basis() {
        static const double pi = 3.14159265358979323846;
        for (int u = 0; u < 8; ++u)
            for (int x = 0; x < 8; ++x)
                b[u][x] = (u == 0 ? 1.0 / std::sqrt(2.0) : 1.0) * std::cos((2 * x + 1) * u * pi / 16.0) * 0.5;
    }
};

inline void scale_quant(uint8_t* dst, const uint8_t* base, int quality) {
    int scale = quality < 50 ? 5000 / quality : 200 - quality * 2;
    for (int i = 0; i < 64; ++i) {
        int v = (base[i] * scale + 50) / 100;
        dst[i] = static_cast<uint8_t>(std::clamp(v, 1, 255));
    }
}

inline void dct_block(const uint8_t src[64], double out[64], const Basis& bas) {
    double tmp[64];
    for (int y = 0; y < 8; ++y) {
        const uint8_t* row = src + y * 8;
        for (int u = 0; u < 8; ++u) {
            double s = 0;
            for (int x = 0; x < 8; ++x) s += (row[x] - 128.0) * bas.b[u][x];
            tmp[y * 8 + u] = s;
        }
    }
    for (int u = 0; u < 8; ++u) {
        for (int v = 0; v < 8; ++v) {
            double s = 0;
            for (int y = 0; y < 8; ++y) s += tmp[y * 8 + u] * bas.b[v][y];
            out[v * 8 + u] = s;
        }
    }
}

inline int category(int v) {
    v = v < 0 ? -v : v;
    int n = 0;
    while (v) { ++n; v >>= 1; }
    return n;
}

inline void enc_block(BitWriter& bw, const double coef[64], const uint8_t* q, const Huff& dc, const Huff& ac, int& prev_dc) {
    int qc[64];
    for (int i = 0; i < 64; ++i) {
        long v = std::lround(coef[i] / q[i]);
        qc[i] = static_cast<int>(std::clamp<long>(v, -1023, 1023));
    }
    const uint8_t* z = zigzag();
    int diff = qc[0] - prev_dc;
    prev_dc = qc[0];
    int cat = category(diff);
    bw.put(dc.code[cat], dc.size[cat]);
    if (cat) {
        int bits = diff > 0 ? diff : diff + (1 << cat) - 1;
        if (cat > 1 && bits == 0) bits = 0;
        bw.put(static_cast<uint32_t>(bits), cat);
    }
    int run = 0;
    for (int k = 1; k < 64; ++k) {
        int v = qc[z[k]];
        if (v == 0) { ++run; continue; }
        while (run >= 16) {
            bw.put(ac.code[0xF0], ac.size[0xF0]);
            run -= 16;
        }
        int c = category(v);
        uint8_t sym = static_cast<uint8_t>((run << 4) | c);
        bw.put(ac.code[sym], ac.size[sym]);
        int bits = v > 0 ? v : v + (1 << c) - 1;
        bw.put(static_cast<uint32_t>(bits), c);
        run = 0;
    }
    if (run) bw.put(ac.code[0x00], ac.size[0x00]);
}

inline void marker_seg(std::vector<uint8_t>& o, uint8_t marker, const std::vector<uint8_t>& body) {
    o.push_back(0xFF);
    o.push_back(marker);
    uint32_t len = static_cast<uint32_t>(body.size() + 2);
    o.push_back(static_cast<uint8_t>(len >> 8));
    o.push_back(static_cast<uint8_t>(len & 0xFF));
    o.insert(o.end(), body.begin(), body.end());
}

// Encodes BGRX pixels (width*height, top-down) to a baseline JPEG.
inline std::vector<uint8_t> encode_bgrx(const uint8_t* bgrx, int width, int height, int quality) {
    if (quality < 1) quality = 1;
    if (quality > 100) quality = 100;
    static Basis bas;
    uint8_t ql[64], qc[64];
    scale_quant(ql, lum_quant(), quality);
    scale_quant(qc, chrom_quant(), quality);

    int pw = (width + 7) & ~7, ph = (height + 7) & ~7;
    std::vector<uint8_t> Y(pw * ph), Cb(pw * ph), Cr(pw * ph);
    for (int y = 0; y < ph; ++y) {
        int sy = y < height ? y : height - 1;
        for (int x = 0; x < pw; ++x) {
            int sx = x < width ? x : width - 1;
            const uint8_t* p = bgrx + (static_cast<size_t>(sy) * width + sx) * 4;
            double B = p[0], G = p[1], R = p[2];
            double yy = 0.299 * R + 0.587 * G + 0.114 * B;
            double cb = -0.168736 * R - 0.331264 * G + 0.5 * B + 128.0;
            double cr = 0.5 * R - 0.418688 * G - 0.081312 * B + 128.0;
            int i = y * pw + x;
            Y[i] = static_cast<uint8_t>(std::clamp<int>(static_cast<int>(yy + 0.5), 0, 255));
            Cb[i] = static_cast<uint8_t>(std::clamp<int>(static_cast<int>(cb + 0.5), 0, 255));
            Cr[i] = static_cast<uint8_t>(std::clamp<int>(static_cast<int>(cr + 0.5), 0, 255));
        }
    }

    std::vector<uint8_t> o;
    o.push_back(0xFF); o.push_back(0xD8);
    // APP0 JFIF
    marker_seg(o, 0xE0, {'J','F','I','F',0,1,1,0,0,1,0,1,0,0});

    // DQT both tables
    {
        std::vector<uint8_t> body;
        body.push_back(0x00);
        const uint8_t* z = zigzag();
        for (int k = 0; k < 64; ++k) body.push_back(ql[z[k]]);
        body.push_back(0x01);
        for (int k = 0; k < 64; ++k) body.push_back(qc[z[k]]);
        marker_seg(o, 0xDB, body);
    }
    // SOF0
    {
        std::vector<uint8_t> body = {8, static_cast<uint8_t>(height >> 8), static_cast<uint8_t>(height & 0xFF),
                                     static_cast<uint8_t>(width >> 8), static_cast<uint8_t>(width & 0xFF),
                                     3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1};
        marker_seg(o, 0xC0, body);
    }
    auto dht = [&](uint8_t cls_id, const uint8_t* bits, const uint8_t* vals, int nvals) {
        std::vector<uint8_t> body;
        body.push_back(cls_id);
        for (int i = 0; i < 16; ++i) body.push_back(bits[i]);
        body.insert(body.end(), vals, vals + nvals);
        marker_seg(o, 0xC4, body);
    };
    {
        static const uint8_t dc_l_b[16] = {0,1,5,1,1,1,1,1,1,0,0,0,0,0,0,0};
        static const uint8_t dc_l_v[12] = {0,1,2,3,4,5,6,7,8,9,10,11};
        static const uint8_t dc_c_b[16] = {0,3,1,1,1,1,1,1,1,1,1,0,0,0,0,0};
        dht(0x00, dc_l_b, dc_l_v, 12);
        dht(0x10, ac_lum_bits(), ac_lum_vals(), 162);
        dht(0x01, dc_c_b, dc_l_v, 12);
        dht(0x11, ac_chrom_bits(), ac_chrom_vals(), 162);
    }
    // SOS
    {
        std::vector<uint8_t> body = {3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 63, 0};
        marker_seg(o, 0xDA, body);
    }
    BitWriter bw;
    int dc_y = 0, dc_cb = 0, dc_cr = 0;
    const Huff& hdl = huff_dc_l();
    const Huff& hac = huff_ac_l();
    const Huff& hdc = huff_dc_c();
    const Huff& hcc = huff_ac_c();
    double coef[64];
    uint8_t block[64];
    for (int by = 0; by < ph; by += 8) {
        for (int bx = 0; bx < pw; bx += 8) {
            for (int y = 0; y < 8; ++y)
                for (int x = 0; x < 8; ++x)
                    block[y * 8 + x] = Y[(by + y) * pw + bx + x];
            dct_block(block, coef, bas);
            enc_block(bw, coef, ql, hdl, hac, dc_y);

            for (int y = 0; y < 8; ++y)
                for (int x = 0; x < 8; ++x)
                    block[y * 8 + x] = Cb[(by + y) * pw + bx + x];
            dct_block(block, coef, bas);
            enc_block(bw, coef, qc, hdc, hcc, dc_cb);

            for (int y = 0; y < 8; ++y)
                for (int x = 0; x < 8; ++x)
                    block[y * 8 + x] = Cr[(by + y) * pw + bx + x];
            dct_block(block, coef, bas);
            enc_block(bw, coef, qc, hdc, hcc, dc_cr);
        }
    }
    bw.flush();
    o.insert(o.end(), bw.out.begin(), bw.out.end());
    o.push_back(0xFF); o.push_back(0xD9);
    return o;
}

// Area-average downscale of BGRX pixels. Used to make a screen small before encoding it.
inline std::vector<uint8_t> downscale_bgrx(const uint8_t* src, int w, int h, int ow, int oh) {
    std::vector<uint8_t> out(static_cast<size_t>(ow) * oh * 4, 0);
    if (ow <= 0 || oh <= 0 || w <= 0 || h <= 0) return out;
    for (int y = 0; y < oh; ++y) {
        int y0 = static_cast<int>((static_cast<long long>(y) * h) / oh);
        int y1 = static_cast<int>((static_cast<long long>(y + 1) * h) / oh);
        if (y1 <= y0) y1 = y0 + 1;
        if (y1 > h) y1 = h;
        for (int x = 0; x < ow; ++x) {
            int x0 = static_cast<int>((static_cast<long long>(x) * w) / ow);
            int x1 = static_cast<int>((static_cast<long long>(x + 1) * w) / ow);
            if (x1 <= x0) x1 = x0 + 1;
            if (x1 > w) x1 = w;
            unsigned s0 = 0, s1 = 0, s2 = 0;
            int n = 0;
            for (int yy = y0; yy < y1; ++yy) {
                const uint8_t* row = src + static_cast<size_t>(yy) * w * 4;
                for (int xx = x0; xx < x1; ++xx) {
                    const uint8_t* p = row + xx * 4;
                    s0 += p[0]; s1 += p[1]; s2 += p[2];
                    ++n;
                }
            }
            uint8_t* o = out.data() + (static_cast<size_t>(y) * ow + x) * 4;
            o[0] = static_cast<uint8_t>(s0 / (n ? n : 1));
            o[1] = static_cast<uint8_t>(s1 / (n ? n : 1));
            o[2] = static_cast<uint8_t>(s2 / (n ? n : 1));
            o[3] = 0xFF;
        }
    }
    return out;
}

}  // namespace pj

// 宿主端图像处理（零依赖，只用 node:zlib）。
// vm_android_screenshot 的 scale / format / quality 选项靠这里做：
//   decodePng  —— 解析 8 位非隔行 PNG（类型 0/2/4/6），输出 RGBA
//   downscale  —— 区域平均（box filter）缩放，颜色准确不起锯齿
//   encodePng  —— 写回 RGBA8 PNG（Sub 过滤 + zlib，一张 IDAT）
//   encodeJpeg —— 基线 JPEG：4:2:0 子采样，Annex K 量化表与 Huffman 表
// 默认路径（不改 scale/format）根本不会调到这些函数，原样返回拉回来的 PNG。

import zlib from 'node:zlib'

// ---------------------------------------------------------------- 公共小工具

function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

// ---------------------------------------------------------------- PNG 解码

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const PNG_CHANNELS = { 0: 1, 2: 3, 4: 2, 6: 4 }

/**
 * 解 PNG：支持 bitDepth=8、colorType 0/2/4/6、非隔行。
 * 返回 { width, height, data }，data 是 RGBA（每像素 4 字节，alpha 统一 255 或原值）。
 * 其他组合（调色板、16 位、隔行、灰度低位深）直接抛错，由调用方报给用户。
 */
export function decodePng(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf)
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) throw new Error('不是 PNG（文件头不对）')

  let off = 8
  let ihdr = null
  const idat = []
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off)
    const type = buf.toString('latin1', off + 4, off + 8)
    const data = buf.subarray(off + 8, off + 8 + len)
    off += 12 + len
    if (type === 'IHDR') {
      if (data.length < 13) throw new Error('PNG IHDR 太短')
      ihdr = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
        interlace: data[12],
      }
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
  }
  if (!ihdr) throw new Error('PNG 缺少 IHDR')

  const { width, height, bitDepth, colorType, interlace } = ihdr
  const channels = PNG_CHANNELS[colorType]
  if (bitDepth !== 8 || !channels || interlace !== 0) {
    throw new Error(`不支持的 PNG（bitDepth=${bitDepth}, colorType=${colorType}, interlace=${interlace}），只支持 8 位非隔行 0/2/4/6`)
  }
  if (!width || !height) throw new Error('PNG 宽高为 0')
  if (!idat.length) throw new Error('PNG 没有 IDAT')

  let raw
  try {
    raw = zlib.inflateSync(Buffer.concat(idat))
  } catch (e) {
    throw new Error('PNG IDAT 解压失败：' + ((e && e.message) || e))
  }

  const stride = width * channels
  const need = height * (stride + 1)
  if (raw.length < need) throw new Error(`PNG 像素数据不完整（${raw.length}/${need} 字节）`)

  // 逐行反过滤：None / Sub / Up / Average / Paeth
  const px = Buffer.alloc(height * stride)
  let pos = 0
  for (let y = 0; y < height; y++) {
    const ft = raw[pos++]
    const rowOff = y * stride
    const prevOff = rowOff - stride
    for (let i = 0; i < stride; i++) {
      const x = raw[pos++]
      const a = i >= channels ? px[rowOff + i - channels] : 0
      const b = y > 0 ? px[prevOff + i] : 0
      const c = y > 0 && i >= channels ? px[prevOff + i - channels] : 0
      let v
      if (ft === 0) v = x
      else if (ft === 1) v = x + a
      else if (ft === 2) v = x + b
      else if (ft === 3) v = x + ((a + b) >> 1)
      else if (ft === 4) v = x + paeth(a, b, c)
      else throw new Error(`PNG 未知的行过滤器 ${ft}`)
      px[rowOff + i] = v & 0xff
    }
  }

  // 统一转 RGBA
  if (colorType === 6) return { width, height, data: px }
  const data = Buffer.alloc(width * height * 4)
  const n = width * height
  if (colorType === 2) {
    for (let i = 0, j = 0; i < n; i++, j += 3) {
      const o = i * 4
      data[o] = px[j]; data[o + 1] = px[j + 1]; data[o + 2] = px[j + 2]; data[o + 3] = 255
    }
  } else if (colorType === 0) {
    for (let i = 0; i < n; i++) {
      const o = i * 4, g = px[i]
      data[o] = g; data[o + 1] = g; data[o + 2] = g; data[o + 3] = 255
    }
  } else { // colorType 4：灰度 + alpha
    for (let i = 0, j = 0; i < n; i++, j += 2) {
      const o = i * 4, g = px[j]
      data[o] = g; data[o + 1] = g; data[o + 2] = g; data[o + 3] = px[j + 1]
    }
  }
  return { width, height, data }
}

// ---------------------------------------------------------------- 缩小

/**
 * 区域平均缩放（box / area filter）。dw = round(w*scale)，最小 1。
 * 每个目标像素按源像素的覆盖面积加权平均 RGBA（alpha 也一起平均）。
 * scale 需要在 (0, 1]；scale=1 返回一张拷贝（调用方一般会跳过）。
 */
export function downscale(img, scale) {
  const sw = img.width, sh = img.height
  const src = img.data
  const s = Number(scale)
  if (!Number.isFinite(s) || s <= 0 || s > 1) throw new Error('scale 要在 0 到 1 之间')
  const dw = Math.max(1, Math.round(sw * s))
  const dh = Math.max(1, Math.round(sh * s))
  const out = Buffer.alloc(dw * dh * 4)
  const rx = sw / dw
  const ry = sh / dh

  for (let y = 0; y < dh; y++) {
    const sy0 = y * ry
    const sy1 = sy0 + ry
    const iy0 = Math.floor(sy0)
    const iy1 = Math.min(sh, Math.ceil(sy1))
    for (let x = 0; x < dw; x++) {
      const sx0 = x * rx
      const sx1 = sx0 + rx
      const ix0 = Math.floor(sx0)
      const ix1 = Math.min(sw, Math.ceil(sx1))
      let r = 0, g = 0, b = 0, a = 0, wsum = 0
      for (let sy = iy0; sy < iy1; sy++) {
        const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0)
        if (wy <= 0) continue
        const rowOff = sy * sw
        for (let sx = ix0; sx < ix1; sx++) {
          const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0)
          if (wx <= 0) continue
          const w = wx * wy
          const o = (rowOff + sx) * 4
          r += src[o] * w
          g += src[o + 1] * w
          b += src[o + 2] * w
          a += src[o + 3] * w
          wsum += w
        }
      }
      const d = (y * dw + x) * 4
      if (wsum > 0) {
        out[d] = Math.round(r / wsum)
        out[d + 1] = Math.round(g / wsum)
        out[d + 2] = Math.round(b / wsum)
        out[d + 3] = Math.round(a / wsum)
      }
    }
  }
  return { width: dw, height: dh, data: out }
}

// ---------------------------------------------------------------- PNG 编码

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([len, body, crc])
}

/**
 * 编码 RGBA8 PNG：一张 IHDR + 一张 IDAT（行过滤固定 Sub）+ IEND。
 * 过滤后 zlib deflate（level 6）。返回 Buffer。
 */
export function encodePng(img) {
  const { width, height, data } = img
  const stride = width * 4
  if (data.length !== stride * height) throw new Error('encodePng：data 长度跟宽高不匹配')

  // 每行前置 1 字节过滤器类型（1 = Sub）
  const raw = Buffer.alloc(height * (stride + 1))
  for (let y = 0; y < height; y++) {
    const ro = y * (stride + 1)
    raw[ro] = 1
    const so = y * stride
    for (let i = 0; i < stride; i++) {
      const left = i >= 4 ? data[so + i - 4] : 0
      raw[ro + 1 + i] = (data[so + i] - left) & 0xff
    }
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8  // bit depth
  ihdr[9] = 6  // color type RGBA
  ihdr[10] = 0 // compression
  ihdr[11] = 0 // filter method
  ihdr[12] = 0 // interlace

  const idat = zlib.deflateSync(raw, { level: 6 })
  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

// ---------------------------------------------------------------- JPEG 编码

// Annex K 量化表（自然顺序），后面会按 8x8 之字形顺序存
const QT_LUM_BASE = [
  16, 11, 10, 16, 24, 40, 51, 61,
  12, 12, 14, 19, 26, 58, 60, 55,
  14, 13, 16, 24, 40, 57, 69, 56,
  14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77,
  24, 35, 55, 64, 81, 104, 113, 92,
  49, 64, 78, 87, 103, 121, 120, 101,
  72, 92, 95, 98, 112, 100, 103, 99,
]
const QT_CHR_BASE = [
  17, 18, 24, 47, 99, 99, 99, 99,
  18, 21, 26, 66, 99, 99, 99, 99,
  24, 26, 56, 99, 99, 99, 99, 99,
  47, 66, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
]

// 之字形顺序 → 自然顺序下标（k 是之字形位置，ZZ[k] 是自然顺序下标）
const ZZ = [
  0, 1, 8, 16, 9, 2, 3, 10,
  17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34,
  27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36,
  29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63,
]

// Annex K Huffman 表：BITS（长度 1..16 各有几个码）+ HUFFVAL（按长度排好的符号）
const DC_LUM_BITS = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0]
const DC_LUM_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
const DC_CHR_BITS = [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0]
const DC_CHR_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]

const AC_LUM_BITS = [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d]
const AC_LUM_VALS = [
  0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12,
  0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07,
  0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08,
  0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0,
  0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16,
  0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
  0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39,
  0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49,
  0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59,
  0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
  0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79,
  0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
  0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98,
  0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7,
  0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6,
  0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5,
  0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4,
  0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
  0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea,
  0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
  0xf9, 0xfa,
]

const AC_CHR_BITS = [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77]
const AC_CHR_VALS = [
  0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21,
  0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71,
  0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91,
  0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0,
  0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34,
  0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26,
  0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38,
  0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48,
  0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58,
  0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68,
  0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78,
  0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
  0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96,
  0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5,
  0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4,
  0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3,
  0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2,
  0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
  0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9,
  0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
  0xf9, 0xfa,
]

// 8x8 正交 DCT 的基矩阵：B[k*8+x] = 0.5 * c(k) * cos((2x+1) k π / 16)，c(0)=1/√2
const DCT_B = (() => {
  const B = new Float64Array(64)
  for (let k = 0; k < 8; k++) {
    const ck = k === 0 ? Math.SQRT1_2 : 1
    for (let x = 0; x < 8; x++) B[k * 8 + x] = 0.5 * ck * Math.cos(((2 * x + 1) * k * Math.PI) / 16)
  }
  return B
})()

// BITS + HUFFVAL → 每个符号的码字和码长
function buildHuffman(bits, vals) {
  const code = new Uint16Array(256)
  const size = new Uint8Array(256)
  let c = 0
  let k = 0
  for (let len = 1; len <= 16; len++) {
    for (let i = 0; i < bits[len - 1]; i++) {
      const sym = vals[k++]
      code[sym] = c
      size[sym] = len
      c++
    }
    c <<= 1
  }
  return { code, size }
}

const HT_DC_LUM = buildHuffman(DC_LUM_BITS, DC_LUM_VALS)
const HT_AC_LUM = buildHuffman(AC_LUM_BITS, AC_LUM_VALS)
const HT_DC_CHR = buildHuffman(DC_CHR_BITS, DC_CHR_VALS)
const HT_AC_CHR = buildHuffman(AC_CHR_BITS, AC_CHR_VALS)

// 量化表：标准缩放 s = q<50 ? 5000/q : 200-2q，t = clamp(floor((base*s+50)/100), 1, 255)
export function scaleQuantTable(base, quality) {
  const s = quality < 50 ? 5000 / quality : 200 - 2 * quality
  const out = new Uint8Array(64)
  for (let k = 0; k < 64; k++) {
    const t = Math.floor((base[ZZ[k]] * s + 50) / 100)
    out[k] = Math.max(1, Math.min(255, t))
  }
  return out
}

// 位写入器：MSB 在前，遇到 0xFF 自动补 0x00，结束时补 1 到字节边界
class BitWriter {
  constructor(cap) {
    this.buf = Buffer.alloc(Math.max(1024, cap))
    this.n = 0
    this.acc = 0
    this.nbits = 0
  }
  ensure(extra) {
    if (this.n + extra <= this.buf.length) return
    let cap = this.buf.length * 2
    while (cap < this.n + extra) cap *= 2
    const nb = Buffer.alloc(cap)
    this.buf.copy(nb, 0, 0, this.n)
    this.buf = nb
  }
  raw(byte) {
    this.ensure(2)
    this.buf[this.n++] = byte
    if (byte === 0xff) this.buf[this.n++] = 0x00
  }
  write(code, len) {
    if (!len) return
    this.acc = (this.acc << len) | code
    this.nbits += len
    while (this.nbits >= 8) {
      this.nbits -= 8
      this.raw((this.acc >>> this.nbits) & 0xff)
    }
    this.acc &= (1 << this.nbits) - 1
  }
  flush() {
    if (this.nbits > 0) this.raw(((this.acc << (8 - this.nbits)) | ((1 << (8 - this.nbits)) - 1)) & 0xff)
    this.nbits = 0
    this.acc = 0
    return this.buf.subarray(0, this.n)
  }
}

// 数值 → 需要的附加位数（category）
function magnitudeCategory(v) {
  let a = v < 0 ? -v : v
  let c = 0
  while (a > 0) { a >>= 1; c++ }
  return c
}

// 数值 → 附加位（负数按 JPEG 规则取反码）
function magnitudeBits(v, cat) {
  return v >= 0 ? v : v + (1 << cat) - 1
}

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v }

// 8x8 二维 DCT：out = B * blk * Bᵀ（正交，结果即 JPEG 规范的 F(u,v)）
function fdct8x8(blk, tmp, out) {
  // 先行：tmp[y*8+u] = Σ_x B[u*8+x] * blk[y*8+x]
  for (let y = 0; y < 8; y++) {
    const b = y * 8
    const v0 = blk[b], v1 = blk[b + 1], v2 = blk[b + 2], v3 = blk[b + 3]
    const v4 = blk[b + 4], v5 = blk[b + 5], v6 = blk[b + 6], v7 = blk[b + 7]
    for (let u = 0; u < 8; u++) {
      const o = u * 8
      tmp[b + u] = DCT_B[o] * v0 + DCT_B[o + 1] * v1 + DCT_B[o + 2] * v2 + DCT_B[o + 3] * v3
        + DCT_B[o + 4] * v4 + DCT_B[o + 5] * v5 + DCT_B[o + 6] * v6 + DCT_B[o + 7] * v7
    }
  }
  // 再列：out[v*8+u] = Σ_y B[v*8+y] * tmp[y*8+u]
  for (let u = 0; u < 8; u++) {
    const t0 = tmp[u], t1 = tmp[8 + u], t2 = tmp[16 + u], t3 = tmp[24 + u]
    const t4 = tmp[32 + u], t5 = tmp[40 + u], t6 = tmp[48 + u], t7 = tmp[56 + u]
    for (let v = 0; v < 8; v++) {
      const o = v * 8
      out[o + u] = DCT_B[o] * t0 + DCT_B[o + 1] * t1 + DCT_B[o + 2] * t2 + DCT_B[o + 3] * t3
        + DCT_B[o + 4] * t4 + DCT_B[o + 5] * t5 + DCT_B[o + 6] * t6 + DCT_B[o + 7] * t7
    }
  }
}

function be16(v) { return [(v >> 8) & 0xff, v & 0xff] }

function segment(marker, payload) {
  const len = payload.length + 2
  return Buffer.concat([
    Buffer.from([0xff, marker, (len >> 8) & 0xff, len & 0xff]),
    Buffer.isBuffer(payload) ? payload : Buffer.from(payload),
  ])
}

/**
 * 编码基线 JPEG：4:2:0（Y 全分辨率，Cb/Cr 2x2 平均），标准 Annex K 表，
 * JFIF 1.01 APP0，SOF0 + 4 张 DHT + SOS 交错，单 scan。
 * 宽高不是 16 的倍数时用边缘像素复制补齐。
 * quality 1..100（默认 80），超出范围会 clamp，非数字按 80。
 */
export function encodeJpeg(img, quality) {
  const { width, height, data } = img
  let q = Math.round(Number(quality))
  if (!Number.isFinite(q)) q = 80
  q = clamp(q, 1, 100)

  const qtLum = scaleQuantTable(QT_LUM_BASE, q)
  const qtChr = scaleQuantTable(QT_CHR_BASE, q)

  // 补齐到 16 的倍数（边缘复制）
  const pw = (width + 15) & ~15
  const ph = (height + 15) & ~15
  const yPlane = new Uint8Array(pw * ph)
  const cw = pw >> 1
  const ch = ph >> 1
  const cbPlane = new Uint8Array(cw * ch)
  const crPlane = new Uint8Array(cw * ch)

  // 补齐后的源坐标映射（边缘像素复制），内层循环不再判断边界
  const xm = new Int32Array(pw)
  for (let x = 0; x < pw; x++) xm[x] = (x < width ? x : width - 1) * 4
  const ym = new Int32Array(ph)
  const rowBytes = width * 4
  for (let y = 0; y < ph; y++) ym[y] = (y < height ? y : height - 1) * rowBytes

  // RGB → YCbCr。Y 全分辨率；Cb/Cr 先按 2x2 平均 RGB 再换算（等效先换算再抽样，省一半计算）
  for (let y = 0; y < ph; y++) {
    const ro = ym[y]
    const yo = y * pw
    for (let x = 0; x < pw; x++) {
      const o = ro + xm[x]
      const r = data[o], g = data[o + 1], b = data[o + 2]
      // Y = 0.299R + 0.587G + 0.114B
      yPlane[yo + x] = (77 * r + 150 * g + 29 * b + 128) >> 8
    }
  }
  for (let cy = 0; cy < ch; cy++) {
    const r0 = ym[cy * 2]
    const r1 = ym[cy * 2 + 1]
    const po = cy * cw
    for (let cx = 0; cx < cw; cx++) {
      const c0 = xm[cx * 2]
      const c1 = xm[cx * 2 + 1]
      const o00 = r0 + c0, o01 = r0 + c1, o10 = r1 + c0, o11 = r1 + c1
      const r = (data[o00] + data[o01] + data[o10] + data[o11] + 2) >> 2
      const g = (data[o00 + 1] + data[o01 + 1] + data[o10 + 1] + data[o11 + 1] + 2) >> 2
      const b = (data[o00 + 2] + data[o01 + 2] + data[o10 + 2] + data[o11 + 2] + 2) >> 2
      // Cb = 128 - 0.168736R - 0.331264G + 0.5B，Cr = 128 + 0.5R - 0.418688G - 0.081312B
      const cb = 128 + ((-43 * r - 85 * g + 128 * b + 128) >> 8)
      const cr = 128 + ((128 * r - 107 * g - 21 * b + 128) >> 8)
      cbPlane[po + cx] = cb < 0 ? 0 : cb > 255 ? 255 : cb
      crPlane[po + cx] = cr < 0 ? 0 : cr > 255 ? 255 : cr
    }
  }

  // 扫描编码
  const bw = new BitWriter(Math.max(65536, (pw * ph) >> 2))
  const blk = new Float64Array(64)
  const tmp = new Float64Array(64)
  const coef = new Float64Array(64)
  const zz = new Int32Array(64)
  const dcPrev = [0, 0, 0]

  const encodeBlock = (plane, stride, ox, oy, qt, htDC, htAC, comp) => {
    // 取 8x8 采样并做电平平移（-128）
    for (let y = 0; y < 8; y++) {
      const ro = (oy + y) * stride + ox
      const bo = y * 8
      for (let x = 0; x < 8; x++) blk[bo + x] = plane[ro + x] - 128
    }
    fdct8x8(blk, tmp, coef)
    // 量化 + 之字形重排
    for (let k = 0; k < 64; k++) zz[k] = Math.round(coef[ZZ[k]] / qt[k])

    // DC：差分 + Huffman
    const diff = clamp(zz[0], -2047, 2047) - dcPrev[comp]
    dcPrev[comp] = zz[0]
    const dcat = magnitudeCategory(diff)
    bw.write(htDC.code[dcat], htDC.size[dcat])
    if (dcat) bw.write(magnitudeBits(diff, dcat), dcat)

    // AC：游程 + Huffman；末尾补 EOB
    let run = 0
    for (let k = 1; k < 64; k++) {
      const v = clamp(zz[k], -1023, 1023)
      if (v === 0) { run++; continue }
      while (run > 15) {
        bw.write(htAC.code[0xf0], htAC.size[0xf0])
        run -= 16
      }
      const cat = magnitudeCategory(v)
      const sym = (run << 4) | cat
      bw.write(htAC.code[sym], htAC.size[sym])
      bw.write(magnitudeBits(v, cat), cat)
      run = 0
    }
    if (run > 0) bw.write(htAC.code[0x00], htAC.size[0x00])
  }

  for (let my = 0; my < ph; my += 16) {
    for (let mx = 0; mx < pw; mx += 16) {
      // Y 的 4 个块（先横后纵，跟 MCU 布局一致）
      encodeBlock(yPlane, pw, mx, my, qtLum, HT_DC_LUM, HT_AC_LUM, 0)
      encodeBlock(yPlane, pw, mx + 8, my, qtLum, HT_DC_LUM, HT_AC_LUM, 0)
      encodeBlock(yPlane, pw, mx, my + 8, qtLum, HT_DC_LUM, HT_AC_LUM, 0)
      encodeBlock(yPlane, pw, mx + 8, my + 8, qtLum, HT_DC_LUM, HT_AC_LUM, 0)
      encodeBlock(cbPlane, cw, mx >> 1, my >> 1, qtChr, HT_DC_CHR, HT_AC_CHR, 1)
      encodeBlock(crPlane, cw, mx >> 1, my >> 1, qtChr, HT_DC_CHR, HT_AC_CHR, 2)
    }
  }
  const scan = bw.flush()

  // 段拼装
  const jfif = Buffer.concat([
    Buffer.from('JFIF\0', 'latin1'),
    Buffer.from([1, 1, 0, 0, 1, 0, 1, 0, 0]),
  ])
  const dqt = Buffer.concat([
    Buffer.from([0x00]), Buffer.from(qtLum),
    Buffer.from([0x01]), Buffer.from(qtChr),
  ])
  const sof0 = Buffer.from([
    8,
    ...be16(height), ...be16(width),
    3,
    1, 0x22, 0,
    2, 0x11, 1,
    3, 0x11, 1,
  ])
  const dhtPayload = (cls, id, bits, vals) => Buffer.from([(cls << 4) | id, ...bits, ...vals])
  const dht = Buffer.concat([
    dhtPayload(0, 0, DC_LUM_BITS, DC_LUM_VALS),
    dhtPayload(1, 0, AC_LUM_BITS, AC_LUM_VALS),
    dhtPayload(0, 1, DC_CHR_BITS, DC_CHR_VALS),
    dhtPayload(1, 1, AC_CHR_BITS, AC_CHR_VALS),
  ])
  const sos = Buffer.from([
    3,
    1, 0x00,
    2, 0x11,
    3, 0x11,
    0, 63, 0,
  ])

  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    segment(0xe0, jfif),
    segment(0xdb, dqt),
    segment(0xc0, sof0),
    segment(0xc4, dht),
    segment(0xda, sos),
    scan,
    Buffer.from([0xff, 0xd9]),
  ])
}

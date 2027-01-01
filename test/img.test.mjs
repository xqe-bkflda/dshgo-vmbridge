// lib/img.js 的单元测试：node --test test/
// 覆盖 decodePng / downscale / encodePng / encodeJpeg。
// fixture 是 Pillow 生成的 PNG，独立于我们自己的 encodePng。

import test from 'node:test'
import assert from 'node:assert/strict'
import { decodePng, downscale, encodePng, encodeJpeg } from '../lib/img.js'

// Pillow 生成的 8x6 RGBA：px(x,y) = ((x*31)%256, (y*41)%256, ((x+y)*17)%256, (x+y)%3 ? 255 : 180)
const FX_RGBA = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAGCAYAAAD+Bd/7AAAAOElEQVR4nK3NsQ2AQAwEwUH6Bq4Cx67l28X9kYM+I1tpgr1wl+wSJfPupbMJMnx76TOSWfqMflk8SHMU2vqNSnkAAAAASUVORK5CYII=',
  'base64',
)
// Pillow 生成的 4x4 调色板 PNG（colorType 3）→ 不支持
const FX_PAL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAMAAACeL25MAAADAFBMVEUAAAABAgMCBAYDBgkECAwFCg8GDBIHDhUIEBgJEhsKFB4LFiEMGCQNGicOHCoPHi0QIDARIjMSJDYTJjkUKDwVKj8WLEIXLkUYMEgZMksaNE4bNlEcOFQdOlcePFofPl0gQGAhQmMiRGYjRmkkSGwlSm8mTHInTnUoUHgpUnsqVH4rVoEsWIQtWocuXIovXo0wYJAxYpMyZJYzZpk0aJw1ap82bKI3bqU4cKg5cqs6dK47drE8eLQ9erc+fLo/fr1AgMBBgsNChMZDhslEiMxFis9GjNJHjtVIkNhJkttKlN5LluFMmORNmudOnOpPnu1QoPBRovNSpPZTpvlUqPxVqv9WrAJXrgVYsAhZsgtatA5bthFcuBRduhdevBpfvh1gwCBhwiNixCZjxilkyCxlyi9mzDJnzjVo0Dhp0jtq1D5r1kFs2ERt2kdu3Epv3k1w4FBx4lNy5FZz5ll06Fx16l927GJ37mV48Gh58mt69G579nF8+HR9+nd+/Hp//n2AAICBAoOCBIaDBomECIyFCo+GDJKHDpWIEJiJEpuKFJ6LFqGMGKSNGqeOHKqPHq2QILCRIrOSJLaTJrmUKLyVKr+WLMKXLsWYMMiZMsuaNM6bNtGcONSdOteePNqfPt2gQOChQuOiROajRumkSOylSu+mTPKnTvWoUPipUvuqVP6rVgGsWAStWgeuXAqvXg2wYBCxYhOyZBazZhm0aBy1ah+2bCK3biW4cCi5ciu6dC67djG8eDS9eje+fDq/fj3AgEDBgkPChEbDhknEiEzFik/GjFLHjlXIkFjJklvKlF7LlmHMmGTNmmfOnGrPnm3QoHDRonPSpHbTpnnUqHzVqn/WrILXroXYsIjZsovatI7btpHcuJTdupfevJrfvp3gwKDhwqPixKbjxqnkyKzlyq/mzLLnzrXo0Ljp0rvq1L7r1sHs2MTt2sfu3Mrv3s3w4NDx4tPy5Nbz5tn06Nz16t/27OL37uX48Oj58uv69O779vH8+PT9+vf+/Pr//v2UWcPyAAAAC0lEQVR4nGNgwAQAABQAAX3+Hu4AAAAASUVORK5CYII=',
  'base64',
)
// Pillow 生成的 4x4 16 位灰度 PNG（bitDepth 16, colorType 0）→ 不支持
const FX_GRAY16 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAEEAAAAADcCh3hAAAADklEQVR4nGP4/5+BEAAARN8B/x6bjI8AAAAASUVORK5CYII=',
  'base64',
)

function makeRgba(w, h, fn) {
  const data = Buffer.alloc(w * h * 4)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b, a] = fn(x, y)
      const o = (y * w + x) * 4
      data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = a
    }
  }
  return { width: w, height: h, data }
}

test('decodePng 读 Pillow 生成的 RGBA PNG，逐像素对上', () => {
  const img = decodePng(FX_RGBA)
  assert.equal(img.width, 8)
  assert.equal(img.height, 6)
  assert.equal(img.data.length, 8 * 6 * 4)
  for (let y = 0; y < 6; y++) {
    for (let x = 0; x < 8; x++) {
      const o = (y * 8 + x) * 4
      assert.deepEqual(
        [img.data[o], img.data[o + 1], img.data[o + 2], img.data[o + 3]],
        [(x * 31) % 256, (y * 41) % 256, ((x + y) * 17) % 256, (x + y) % 3 ? 255 : 180],
        `pixel ${x},${y}`,
      )
    }
  }
})

test('decodePng 拒绝不支持的 PNG（调色板 / 16 位）', () => {
  assert.throws(() => decodePng(FX_PAL), /不支持的 PNG/)
  assert.throws(() => decodePng(FX_GRAY16), /不支持的 PNG/)
  assert.throws(() => decodePng(Buffer.from('not a png')), /不是 PNG/)
})

test('encodePng → decodePng 往返，逐字节一致', () => {
  const img = decodePng(FX_RGBA)
  const png = encodePng(img)
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert.equal(png.readUInt32BE(16), 8)   // IHDR width
  assert.equal(png.readUInt32BE(20), 6)   // IHDR height
  const back = decodePng(png)
  assert.equal(back.width, 8)
  assert.equal(back.height, 6)
  assert.equal(Buffer.compare(back.data, img.data), 0)
})

test('downscale 0.5：2x2 棋盘 → 1x1 平均值', () => {
  const img = makeRgba(2, 2, (x, y) => ((x + y) % 2 ? [255, 0, 0, 255] : [0, 0, 255, 255]))
  const out = downscale(img, 0.5)
  assert.equal(out.width, 1)
  assert.equal(out.height, 1)
  assert.deepEqual([...out.data], [128, 0, 128, 255])
})

test('downscale：尺寸按 round(w*scale)，区域平均正确', () => {
  // 8x6 全白 + 左上 1x2 黑，缩到 0.5 → 4x3，像素 (0,0) 覆盖源 2x2：一半黑一半白 = 127.5 → 128
  const img = makeRgba(8, 6, (x, y) => (x < 1 && y < 2 ? [0, 0, 0, 255] : [255, 255, 255, 255]))
  const out = downscale(img, 0.5)
  assert.equal(out.width, 4)
  assert.equal(out.height, 3)
  assert.equal(out.data[0], 128)      // (0 + 255*2) / 4 = 127.5 → 128
  assert.equal(out.data[4], 255)      // 右边那块全白
  assert.equal(out.data[3], 255)      // alpha
})

test('downscale：scale 越界抛错', () => {
  const img = decodePng(FX_RGBA)
  assert.throws(() => downscale(img, 0), /scale/)
  assert.throws(() => downscale(img, 1.5), /scale/)
  assert.throws(() => downscale(img, -0.5), /scale/)
  assert.throws(() => downscale(img, NaN), /scale/)
})

test('encodeJpeg：结构合法（SOI/APP0/SOF0/DQT/DHT/SOS/EOI）且确定', () => {
  const img = makeRgba(24, 16, (x, y) => [(x * 9) % 256, (y * 13) % 256, ((x + y) * 7) % 256, 255])
  const a = encodeJpeg(img, 80)
  const b = encodeJpeg(img, 80)
  assert.equal(Buffer.compare(a, b), 0, '同输入同质量应完全一致')
  assert.equal(a[0], 0xff); assert.equal(a[1], 0xd8)             // SOI
  assert.equal(a[a.length - 2], 0xff); assert.equal(a[a.length - 1], 0xd9) // EOI
  assert.ok(a.includes(Buffer.from('JFIF\0', 'latin1')), 'APP0 JFIF')
  // SOF0 里宽高
  const sof = a.indexOf(Buffer.from([0xff, 0xc0]))
  assert.ok(sof > 0, 'SOF0 存在')
  assert.equal(a.readUInt16BE(sof + 5), 16) // height
  assert.equal(a.readUInt16BE(sof + 7), 24) // width
  assert.ok(a.includes(Buffer.from([0xff, 0xdb])), 'DQT')
  assert.ok(a.includes(Buffer.from([0xff, 0xc4])), 'DHT')
  assert.ok(a.includes(Buffer.from([0xff, 0xda])), 'SOS')
  // 4:2:0 采样因子：每个分量 3 字节（id, sampling, qt），sampling 在 +11 / +14 / +17
  assert.deepEqual([a[sof + 11], a[sof + 14], a[sof + 17]], [0x22, 0x11, 0x11])
})

test('encodeJpeg：quality 越低体积越小，尺寸写入 SOF0', () => {
  const img = makeRgba(40, 24, (x, y) => [(x * 5 + y * 3) % 256, (x * 11) % 256, (y * 17) % 256, 255])
  const lo = encodeJpeg(img, 30)
  const hi = encodeJpeg(img, 95)
  assert.ok(lo.length < hi.length, `q30 (${lo.length}) 应小于 q95 (${hi.length})`)
})

test('链路：decodePng → downscale 0.5 → encodeJpeg，尺寸减半', () => {
  const src = decodePng(FX_RGBA)           // 8x6
  const small = downscale(src, 0.5)        // 4x3
  const jpg = encodeJpeg(small, 80)
  const sof = jpg.indexOf(Buffer.from([0xff, 0xc0]))
  assert.equal(jpg.readUInt16BE(sof + 5), 3)
  assert.equal(jpg.readUInt16BE(sof + 7), 4)
  assert.ok(jpg.length > 0)
})

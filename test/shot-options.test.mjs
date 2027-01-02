// 截图压缩参数解析的单元测试：node --test
// parseShotOptions 由 vm_android_screenshot / vm_android_shots / vm_android_batch_screenshot 共用。

import test from 'node:test'
import assert from 'node:assert/strict'
import { parseShotOptions } from '../lib/android.js'

test('默认：不给参数 → png / scale 1 / 不转码', () => {
  assert.deepEqual(parseShotOptions({}), { ok: true, fmt: 'png', scale: 1, quality: 80, convert: false })
  assert.deepEqual(parseShotOptions({ scale: 1, format: 'png' }), { ok: true, fmt: 'png', scale: 1, quality: 80, convert: false })
  assert.deepEqual(parseShotOptions({ scale: '', format: null }), { ok: true, fmt: 'png', scale: 1, quality: 80, convert: false })
})

test('format 接受 jpeg / jpg（大小写不敏感）', () => {
  assert.equal(parseShotOptions({ format: 'jpeg' }).fmt, 'jpeg')
  assert.equal(parseShotOptions({ format: 'JPG' }).fmt, 'jpeg')
  assert.equal(parseShotOptions({ format: ' PNG ' }).fmt, 'png')
  assert.equal(parseShotOptions({ format: 'jpeg' }).convert, true)
})

test('scale 字符串也认，且会触发 convert', () => {
  const o = parseShotOptions({ scale: '0.5' })
  assert.equal(o.ok, true)
  assert.equal(o.scale, 0.5)
  assert.equal(o.convert, true)
})

test('quality 默认 80，超范围 clamp 到 1..100', () => {
  assert.equal(parseShotOptions({ format: 'jpeg' }).quality, 80)
  assert.equal(parseShotOptions({ format: 'jpeg', quality: 150 }).quality, 100)
  assert.equal(parseShotOptions({ format: 'jpeg', quality: 0 }).quality, 1)
  assert.equal(parseShotOptions({ format: 'jpeg', quality: '60.6' }).quality, 61)
})

test('非法参数返回 ok=false + error', () => {
  assert.equal(parseShotOptions({ format: 'webp' }).ok, false)
  assert.match(parseShotOptions({ format: 'webp' }).error, /format/)
  for (const s of [0, -0.5, 1.01, 2, 'abc', NaN, Infinity]) {
    const r = parseShotOptions({ scale: s })
    assert.equal(r.ok, false, `scale=${s}`)
    assert.match(r.error, /scale/)
  }
  const q = parseShotOptions({ format: 'jpeg', quality: 'abc' })
  assert.equal(q.ok, false)
  assert.match(q.error, /quality/)
})

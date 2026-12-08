import assert from 'node:assert/strict'
import test from 'node:test'
import { formatHashRate, estimateWait } from '../../src/browser-solver/progress.ts'

test('hash rate scales through kH/s, MH/s and GH/s', () => {
  assert.equal(formatHashRate(999), '999 H/s')
  assert.equal(formatHashRate(12_300), '12.3 kH/s')
  assert.equal(formatHashRate(180_000_000), '180 MH/s')
  assert.equal(formatHashRate(1_240_000_000), '1.24 GH/s')
})

test('ETA is the average from now across levels', () => {
  assert.equal(estimateWait(100_000_000), '37 秒')
  assert.equal(estimateWait(20_000_000), '3 分 6 秒')
  assert.equal(estimateWait(100_000_000, 64), '不到 1 秒')
  assert.equal(estimateWait(100_000_000, 72), '不到 1 秒')
  assert.equal(estimateWait(100_000_000, 87), '39 分 36 秒')
  assert.equal(estimateWait(100_000_000, 80, 'p2wsh-tags'), '2 秒')
  assert.equal(estimateWait(1_000_000, 77, 'p2wsh-tags'), '31 秒')
  assert.equal(estimateWait(100_000_000, 0), '未知（自定义档位）')
  assert.equal(estimateWait(0), '测算中')
})

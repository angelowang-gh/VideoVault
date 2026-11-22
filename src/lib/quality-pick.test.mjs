import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pickInitialQuality } from './quality-pick.ts'

test('slow connections start at the lowest tier and fast ones at 1080p', () => {
  assert.equal(pickInitialQuality(1080, 1), '480')
  assert.equal(pickInitialQuality(1080, 3), '720')
  assert.equal(pickInitialQuality(1080, 20), '1080')
})

test('an unknown or unreadable downlink defaults to 720p', () => {
  assert.equal(pickInitialQuality(1080, undefined), '720')
  assert.equal(pickInitialQuality(1080, Number.NaN), '720')
})

test('the source resolution caps the tier so nothing is upscaled', () => {
  assert.equal(pickInitialQuality(720, 20), '720')
  assert.equal(pickInitialQuality(480, 20), '480')
  assert.equal(pickInitialQuality(undefined, 20), '1080')
})

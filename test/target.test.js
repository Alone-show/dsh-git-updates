import { strict as assert } from 'node:assert'
import test from 'node:test'
import { isPrereleaseVersion, selectRegistryTarget } from '../lib/target.js'

const version = (value, extra = {}) => ({
  version: value,
  publishedAt: '2026-12-01T00:00:00.000Z',
  tags: [],
  prerelease: value.includes('-'),
  bundle: true,
  ...extra,
})

test('selectRegistryTarget picks the first installable version', () => {
  const picked = selectRegistryTarget([
    version('2.0.0-rc.1'),
    version('1.5.0'),
    version('1.4.0'),
  ], '1.2.0')
  assert.equal(picked.version, '1.5.0')
})

test('selectRegistryTarget skips deprecated, incompatible and non-bundle versions', () => {
  const picked = selectRegistryTarget([
    version('2.0.0', { deprecated: 'use 1.9' }),
    version('1.9.0', { incompatible: { reason: 'needs newer DSH' } }),
    version('1.8.0', { bundle: false }),
    version('1.7.0'),
  ], '1.2.0')
  assert.equal(picked.version, '1.7.0')
})

test('selectRegistryTarget allows prereleases only when the installed version is one', () => {
  assert.equal(selectRegistryTarget([version('2.0.0-rc.1')], '1.2.0'), undefined)
  assert.equal(selectRegistryTarget([version('2.0.0-rc.1')], '1.2.0-rc.2')?.version, '2.0.0-rc.1')
})

test('selectRegistryTarget returns undefined for empty or missing lists', () => {
  assert.equal(selectRegistryTarget([], '1.2.0'), undefined)
  assert.equal(selectRegistryTarget(undefined, '1.2.0'), undefined)
  assert.equal(selectRegistryTarget([version('1.2.0')], '1.2.0'), undefined)
  assert.equal(isPrereleaseVersion('1.2.3-rc.1'), true)
  assert.equal(isPrereleaseVersion('1.2.3'), false)
})

import { strict as assert } from 'node:assert'
import test from 'node:test'
import { toView } from '../lib/inventory.js'

const sha = char => char.repeat(40)
const OLD = sha('a')
const NEW = sha('b')
const NOW = new Date().toISOString()

function lockFor(name, commit) {
  return [
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    dependencies:',
    `      ${name}:`,
    '        specifier: github:owner/repo',
    `        version: https://codeload.github.com/owner/repo/tar.gz/${commit}`,
    '',
  ].join('\n')
}

function gitBundle(name = 'pkg') {
  return {
    name, version: '1.0.0', installed: true, availability: 'profile', official: false,
    enabled: true, source: 'github:owner/repo', update: 'git',
  }
}

function registryBundle(name = 'reg', version = '1.0.0') {
  return {
    name, version, installed: true, availability: 'profile', official: false,
    enabled: true, source: `${name}@${version}`, update: 'registry',
  }
}

test('a cached current check that disagrees with the installed registry version is stale', () => {
  const state = {
    lastCheck: {
      at: NOW, kind: 'registry', state: 'current', latest: '1.2.0', latestAt: null,
      registry: 'https://registry.npmjs.org/',
    },
  }
  const stale = toView(registryBundle('reg', '1.0.0'), '', state, { cacheTtlMs: 600000 })
  assert.equal(stale.check.state, 'current')
  assert.equal(stale.check.stale, true)
})

test('a consistent registry check is not stale, and a real update stays cached', () => {
  const current = toView(registryBundle('reg', '1.2.0'), '', {
    lastCheck: { at: NOW, kind: 'registry', state: 'current', latest: '1.2.0', latestAt: null },
  }, { cacheTtlMs: 600000 })
  assert.equal(current.check.stale, false)

  const behind = toView(registryBundle('reg', '1.0.0'), '', {
    lastCheck: { at: NOW, kind: 'registry', state: 'behind', latest: '1.2.0', latestAt: '2026-12-01T00:00:00.000Z' },
  }, { cacheTtlMs: 600000 })
  assert.equal(behind.check.state, 'behind')
  assert.equal(behind.check.stale, false)
})

test('a cached current Git check that disagrees with the installed commit is stale', () => {
  const state = {
    lastCheck: { at: NOW, kind: 'git', state: 'current', latest: NEW, latestAt: '2026-12-01T00:00:00.000Z' },
  }
  const view = toView(gitBundle(), lockFor('pkg', OLD), state, { cacheTtlMs: 600000 })
  assert.equal(view.installed.commit, OLD)
  assert.equal(view.check.state, 'current')
  assert.equal(view.check.stale, true)

  const consistent = toView(gitBundle(), lockFor('pkg', NEW), state, { cacheTtlMs: 600000 })
  assert.equal(consistent.check.stale, false)
})

test('a behind check whose latest equals the installed commit is stale (contradiction)', () => {
  const view = toView(gitBundle(), lockFor('pkg', OLD), {
    lastCheck: { at: NOW, kind: 'git', state: 'behind', latest: OLD, latestAt: '2026-12-01T00:00:00.000Z' },
  }, { cacheTtlMs: 600000 })
  assert.equal(view.check.state, 'behind')
  assert.equal(view.check.stale, true)
})

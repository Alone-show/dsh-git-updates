import { strict as assert } from 'node:assert'
import test from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  inspectOwnLink, probeSelf, updateSelfClone, verifyTargetTree, readSelfMarker, clearSelfMarker,
  readHead, verifyWorkingTree,
} from '../lib/link-git.js'

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
      SSH_ASKPASS_REQUIRE: 'never',
      LC_ALL: 'C',
    },
  }).trim()
}

function configure(dir) {
  git(dir, ['config', 'user.email', 'test@example.com'])
  git(dir, ['config', 'user.name', 'Test'])
}

async function writeTree(dir, version, options = {}) {
  const name = options.packageName ?? 'dsh-git-updates'
  await mkdir(join(dir, 'lib'), { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name,
    version,
    type: 'module',
    exports: { '.': './index.js', './client': './client.js' },
    ...(options.noPatch === true ? {} : { dsh: { bundle: { patch: './cordis.patch.yml' } } }),
  }, null, 2))
  await writeFile(join(dir, 'index.js'), options.index ?? 'export const name = "git-updates"\nexport function apply() {}\n')
  await writeFile(join(dir, 'client.js'), 'export const client = 1\n')
  await writeFile(join(dir, 'lib', 'util.js'), 'export const ok = true\n')
}

async function makeRepos() {
  const root = await mkdtemp(join(tmpdir(), 'gu-link-'))
  const seed = join(root, 'seed')
  await mkdir(seed, { recursive: true })
  git(seed, ['init', '-q', '-b', 'main'])
  configure(seed)
  await writeTree(seed, '1.0.0')
  git(seed, ['add', '-A'])
  git(seed, ['commit', '-qm', 'initial'])
  const bare = join(root, 'upstream.git')
  git(root, ['clone', '-q', '--bare', seed, bare])
  const work = join(root, 'work')
  git(root, ['clone', '-q', bare, work])
  configure(work)
  const up = join(root, 'upstream')
  git(root, ['clone', '-q', bare, up])
  configure(up)
  return { root, bare, work, up }
}

async function commitUpstream(up, version, options = {}) {
  await writeTree(up, version, options)
  git(up, ['add', '-A'])
  git(up, ['commit', '-qm', `release ${version}`])
  if (options.push !== false) git(up, ['push', '-q', 'origin', 'main'])
  return git(up, ['rev-parse', 'HEAD']).toLowerCase()
}

test('inspectOwnLink recognizes a link Git clone and reports local state', async () => {
  const { root, work } = await makeRepos()
  try {
    const ok = await inspectOwnLink({ profileDir: root, ownPackage: 'dsh-git-updates', source: `link:${work}` })
    assert.equal(ok.mode, 'link')
    assert.equal(ok.info.branch, 'main')
    assert.equal(ok.info.remote, 'origin')
    assert.match(ok.info.head, /^[0-9a-f]{40}$/)
    assert.equal(ok.info.dirty, false)

    await writeFile(join(work, 'index.js'), 'export const dirty = 1\n')
    const dirty = await inspectOwnLink({ profileDir: root, ownPackage: 'dsh-git-updates', source: `link:${work}` })
    assert.equal(dirty.mode, 'link')
    assert.equal(dirty.info.dirty, true)
    git(work, ['checkout', '--', 'index.js'])

    git(work, ['checkout', '-q', '--detach'])
    const detached = await inspectOwnLink({ profileDir: root, ownPackage: 'dsh-git-updates', source: `link:${work}` })
    assert.equal(detached.mode, 'link')
    assert.equal(detached.info.detached, true)
    assert.match(detached.problem, /分离 HEAD/)
    git(work, ['checkout', '-q', 'main'])

    const plain = join(root, 'plain')
    await mkdir(plain)
    await writeFile(join(plain, 'package.json'), JSON.stringify({ name: 'dsh-git-updates', version: '1.0.0' }))
    const nogit = await inspectOwnLink({ profileDir: root, ownPackage: 'dsh-git-updates', source: `link:${plain}` })
    assert.equal(nogit.mode, 'link-nogit')
    assert.match(nogit.problem, /不是 Git 克隆/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('probeSelf reads the configured remote branch', async () => {
  const { root, work, up } = await makeRepos()
  try {
    const before = await probeSelf({ dir: work, remote: 'origin', ref: 'main', timeoutMs: 10000 })
    assert.equal(before.ok, true)
    assert.equal(before.commit, await readHead({ git: 'git', dir: work }))
    await commitUpstream(up, '2.0.0')
    const after = await probeSelf({ dir: work, remote: 'origin', ref: 'main', timeoutMs: 10000 })
    assert.equal(after.ok, true)
    assert.notEqual(after.commit, before.commit)
    assert.equal(after.ref, 'main')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('verifyTargetTree rejects bad manifests or syntax before touching HEAD', async () => {
  const { root, work, up } = await makeRepos()
  try {
    const good = await commitUpstream(up, '2.0.0')
    git(work, ['fetch', '-q', 'origin', 'main'])
    const goodResult = await verifyTargetTree({ dir: work, commit: good, ownPackage: 'dsh-git-updates' })
    assert.equal(goodResult.ok, true)
    assert.equal(goodResult.version, '2.0.0')

    const wrongName = await commitUpstream(up, '2.0.1', { packageName: 'other-package' })
    git(work, ['fetch', '-q', 'origin', 'main'])
    const nameResult = await verifyTargetTree({ dir: work, commit: wrongName, ownPackage: 'dsh-git-updates' })
    assert.equal(nameResult.ok, false)
    assert.match(nameResult.problems.join('；'), /包名/)

    const noPatch = await commitUpstream(up, '2.0.2', { noPatch: true })
    git(work, ['fetch', '-q', 'origin', 'main'])
    const patchResult = await verifyTargetTree({ dir: work, commit: noPatch, ownPackage: 'dsh-git-updates' })
    assert.equal(patchResult.ok, false)
    assert.match(patchResult.problems.join('；'), /dsh\.bundle\.patch/)

    const badSyntax = await commitUpstream(up, '2.0.3', { index: 'export const = broken\n' })
    git(work, ['fetch', '-q', 'origin', 'main'])
    const syntaxResult = await verifyTargetTree({ dir: work, commit: badSyntax, ownPackage: 'dsh-git-updates' })
    assert.equal(syntaxResult.ok, false)
    assert.match(syntaxResult.problems.join('；'), /语法检查失败/)
    assert.equal(await readHead({ git: 'git', dir: work }), git(work, ['rev-parse', 'HEAD']).toLowerCase())
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('updateSelfClone fast-forwards the clone and records steps', async () => {
  const { root, work, up } = await makeRepos()
  try {
    const old = await readHead({ git: 'git', dir: work })
    const target = await commitUpstream(up, '2.0.0')
    const steps = []
    const logs = []
    const result = await updateSelfClone({
      dir: work, remote: 'origin', ref: 'main', name: 'dsh-git-updates',
      previous: { version: '1.0.0', commit: old }, target,
      profileDir: root, bootId: 'boot-1', timeoutMs: 15000,
      onStep: (step, message) => { steps.push({ step, message }) },
      log: (level, message) => { logs.push({ level, message }) },
    })
    assert.equal(result.verified, true)
    assert.equal(result.application, 'restart-required')
    assert.equal(result.restartReason, 'self-link')
    assert.equal(result.to.commit, target)
    assert.equal(result.to.version, '2.0.0')
    assert.equal(await readHead({ git: 'git', dir: work }), target)
    assert.equal(JSON.parse(await readFile(join(work, 'package.json'), 'utf8')).version, '2.0.0')
    assert.deepEqual([...new Set(steps.map(item => item.step))], ['checking', 'fetching', 'updating', 'verifying'])
    assert.equal(logs.some(item => /校验通过/.test(item.message)), true)
    const marker = await readSelfMarker(root)
    assert.equal(marker.phase, 'swapped')
    assert.equal(marker.from, old)
    assert.equal(marker.to, target)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('updateSelfClone refuses stale targets and non-fast-forward clones', async () => {
  const { root, work, up } = await makeRepos()
  try {
    const old = await readHead({ git: 'git', dir: work })
    await commitUpstream(up, '2.0.0')
    const stale = await updateSelfClone({
      dir: work, remote: 'origin', ref: 'main', name: 'dsh-git-updates',
      previous: { version: '1.0.0', commit: old }, target: old,
      profileDir: root, bootId: 'boot-1', timeoutMs: 15000,
      onStep: () => {},
    })
    assert.equal(stale.verified, false)
    assert.equal(stale.error.code, 'STALE_VIEW')
    assert.equal(await readHead({ git: 'git', dir: work }), old)

    // 本地新提交 → 领先上游，不能快进。
    await writeFile(join(work, 'local.txt'), 'local\n')
    git(work, ['add', 'local.txt'])
    git(work, ['commit', '-qm', 'local work'])
    const local = await readHead({ git: 'git', dir: work })
    const target = await commitUpstream(up, '2.1.0')
    const nonFf = await updateSelfClone({
      dir: work, remote: 'origin', ref: 'main', name: 'dsh-git-updates',
      previous: { version: '1.0.0', commit: local }, target,
      profileDir: root, bootId: 'boot-1', timeoutMs: 15000,
      onStep: () => {},
    })
    assert.equal(nonFf.verified, false)
    assert.equal(nonFf.error.code, 'NOT_FAST_FORWARD')
    assert.equal(await readHead({ git: 'git', dir: work }), local)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('updateSelfClone rejects a bad target tree without moving HEAD', async () => {
  const { root, work, up } = await makeRepos()
  try {
    const old = await readHead({ git: 'git', dir: work })
    const bad = await commitUpstream(up, '2.0.0', { index: 'export const = nope\n' })
    const result = await updateSelfClone({
      dir: work, remote: 'origin', ref: 'main', name: 'dsh-git-updates',
      previous: { version: '1.0.0', commit: old }, target: bad,
      profileDir: root, bootId: 'boot-1', timeoutMs: 15000,
      onStep: () => {},
    })
    assert.equal(result.verified, false)
    assert.equal(result.error.code, 'SELF_BAD_TARGET')
    assert.equal(await readHead({ git: 'git', dir: work }), old)
    assert.equal(await readSelfMarker(root), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('updateSelfClone rolls back on post-merge verification failure and cancellation', async () => {
  const { root, work, up } = await makeRepos()
  try {
    const old = await readHead({ git: 'git', dir: work })
    const target = await commitUpstream(up, '2.0.0')

    const failed = await updateSelfClone({
      dir: work, remote: 'origin', ref: 'main', name: 'dsh-git-updates',
      previous: { version: '1.0.0', commit: old }, target,
      profileDir: root, bootId: 'boot-1', timeoutMs: 15000,
      onStep: () => {},
      verifyWorkingTreeImpl: async () => ({ ok: false, problems: ['注入的校验失败'] }),
    })
    assert.equal(failed.verified, false)
    assert.equal(failed.error.code, 'SELF_VERIFY_FAILED')
    assert.equal(failed.restore.result.application, 'applied')
    assert.equal(await readHead({ git: 'git', dir: work }), old)
    assert.equal(await readSelfMarker(root), undefined)

    const controller = new AbortController()
    const cancelled = await updateSelfClone({
      dir: work, remote: 'origin', ref: 'main', name: 'dsh-git-updates',
      previous: { version: '1.0.0', commit: old }, target,
      profileDir: root, bootId: 'boot-1', timeoutMs: 15000, signal: controller.signal,
      onStep: step => { if (step === 'verifying') controller.abort() },
    })
    assert.equal(cancelled.verified, false)
    assert.equal(cancelled.error.code, 'CANCELLED')
    assert.equal(cancelled.restore.result.application, 'applied')
    assert.equal(await readHead({ git: 'git', dir: work }), old)
    assert.equal(await readSelfMarker(root), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('updateSelfClone refuses to reset when the worktree was modified before rollback', async () => {
  const { root, work, up } = await makeRepos()
  try {
    const old = await readHead({ git: 'git', dir: work })
    const target = await commitUpstream(up, '2.0.0')
    const result = await updateSelfClone({
      dir: work, remote: 'origin', ref: 'main', name: 'dsh-git-updates',
      previous: { version: '1.0.0', commit: old }, target,
      profileDir: root, bootId: 'boot-1', timeoutMs: 15000,
      onStep: () => {},
      verifyWorkingTreeImpl: async dir => {
        await writeFile(join(dir, 'index.js'), 'export const userEdit = true\n')
        return { ok: false, problems: ['注入的校验失败'] }
      },
    })
    assert.equal(result.verified, false)
    assert.equal(result.restore.result.application, 'failed')
    assert.equal(result.restoreFailed, true)
    assert.equal(await readHead({ git: 'git', dir: work }), target)
    const marker = await readSelfMarker(root)
    assert.equal(marker.phase, 'failed')
    // 用户改动仍在，没有被 --hard 吞掉。
    assert.match(await readFile(join(work, 'index.js'), 'utf8'), /userEdit/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('verifyWorkingTree accepts the expected bundle and rejects mismatches', async () => {
  const { root, work } = await makeRepos()
  try {
    assert.equal((await verifyWorkingTree(work, 'dsh-git-updates')).ok, true)
    const wrong = await verifyWorkingTree(work, 'another-name')
    assert.equal(wrong.ok, false)
    assert.match(wrong.problems.join('；'), /包名/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('scripts/self-rollback.mjs restores a dirty-safe link clone from state', async () => {
  const { root, work, up } = await makeRepos()
  try {
    const old = await readHead({ git: 'git', dir: work })
    const target = await commitUpstream(up, '2.0.0')
    const result = await updateSelfClone({
      dir: work, remote: 'origin', ref: 'main', name: 'dsh-git-updates',
      previous: { version: '1.0.0', commit: old }, target,
      profileDir: root, bootId: 'boot-1', timeoutMs: 15000, onStep: () => {},
    })
    assert.equal(result.verified, true)
    await clearSelfMarker(root)

    const profileDir = join(root, 'profile')
    await mkdir(join(profileDir, '.git-updates'), { recursive: true })
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-test',
      dependencies: { 'dsh-git-updates': `link:${work}` },
    }))
    await writeFile(join(profileDir, '.git-updates', 'state.json'), JSON.stringify({
      version: 1,
      packages: { 'dsh-git-updates': { lastUpdate: { from: { commit: old }, to: { commit: target } } } },
    }))
    const script = fileURLToPath(new URL('../scripts/self-rollback.mjs', import.meta.url))

    await writeFile(join(work, 'index.js'), 'export const dirty = true\n')
    const refused = spawnSync(process.execPath, [script, '--profile', profileDir], { encoding: 'utf8' })
    assert.notEqual(refused.status, 0)
    assert.match(`${refused.stdout}${refused.stderr}`, /未提交的改动/)

    git(work, ['checkout', '--', 'index.js'])
    const ok = spawnSync(process.execPath, [script, '--profile', profileDir], { encoding: 'utf8' })
    assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`)
    assert.equal(await readHead({ git: 'git', dir: work }), old)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

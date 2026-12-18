import { strict as assert } from 'node:assert'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfig } from '../lib/config.js'
import { createService } from '../lib/service.js'
import { readState } from '../lib/state.js'
import { readHead, readSelfMarker, writeSelfMarker, clearSelfMarker } from '../lib/link-git.js'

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

async function writeTree(dir, version) {
  await mkdir(join(dir, 'lib'), { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-git-updates',
    version,
    type: 'module',
    exports: { '.': './index.js', './client': './client.js' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }, null, 2))
  await writeFile(join(dir, 'index.js'), 'export const name = "git-updates"\nexport function apply() {}\n')
  await writeFile(join(dir, 'client.js'), 'export const client = 1\n')
  await writeFile(join(dir, 'lib', 'util.js'), 'export const ok = true\n')
}

async function makeRepos() {
  const root = await mkdtemp(join(tmpdir(), 'gu-self-service-'))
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
  const profileDir = join(root, 'profile')
  await mkdir(profileDir, { recursive: true })
  await writeFile(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-test',
    dependencies: { 'dsh-git-updates': `link:${work}` },
  }))
  return { root, work, up, profileDir }
}

async function commitUpstream(up, version) {
  await writeTree(up, version)
  git(up, ['add', '-A'])
  git(up, ['commit', '-qm', `release ${version}`])
  git(up, ['push', '-q', 'origin', 'main'])
  return git(up, ['rev-parse', 'HEAD']).toLowerCase()
}

function selfManager(work) {
  const calls = { remove: [], install: [], cancelInstall: 0 }
  return {
    calls,
    async listBundles() {
      const manifest = JSON.parse(await readFile(join(work, 'package.json'), 'utf8'))
      return [{
        name: manifest.name,
        version: manifest.version,
        installed: true,
        availability: 'profile',
        official: false,
        enabled: true,
        removable: true,
        source: `link:${work}`,
      }]
    },
    async removeBundle(name) { calls.remove.push(name); return { application: 'applied' } },
    async installBundle(spec) { calls.install.push(spec); return { application: 'applied' } },
    async cancelInstall() { calls.cancelInstall += 1; return { status: 'cancelled' } },
    async listVersions() { return { status: 'listed', versions: [] } },
    async updateBundle() { return {} },
  }
}

async function waitJob(service, id) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const job = service.job(id)
    if (job !== undefined && job.status !== 'running' && job.status !== 'cancelling') return job
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('job did not settle')
}

test('service self view checks and updates a link clone without calling the host package manager', async () => {
  const { root, work, up, profileDir } = await makeRepos()
  try {
    const manager = selfManager(work)
    const service = createService({
      manager, profileDir, config: resolveConfig({ probeTimeoutMs: 8000 }), ownPackage: 'dsh-git-updates', bootId: 'boot-1',
    })
    await service.ready
    const old = await readHead({ git: 'git', dir: work })
    const initial = await service.selfView()
    assert.equal(initial.mode, 'link')
    assert.equal(initial.self, true)
    assert.equal(initial.installed.commit, old)
    assert.equal((await service.list()).some(row => row.package === 'dsh-git-updates'), false)
    assert.equal((await service.others()).some(row => row.package === 'dsh-git-updates'), false)

    const current = await service.check('dsh-git-updates')
    assert.equal(current.check.state, 'current')
    assert.equal(current.check.latest, old)

    const target = await commitUpstream(up, '2.0.0')
    const behind = await service.check('dsh-git-updates', { force: true })
    assert.equal(behind.mode, 'link')
    assert.equal(behind.check.state, 'behind')
    assert.equal(behind.check.latest, target)

    const started = await service.update('dsh-git-updates', { expectedCommit: old, targetCommit: target })
    assert.equal(started.package, 'dsh-git-updates')
    const job = await waitJob(service, started.jobId)
    assert.equal(job.status, 'done')
    assert.equal(job.result.verified, true)
    assert.deepEqual(job.steps.map(step => step.step), ['checking', 'fetching', 'updating', 'verifying'])
    assert.equal(await readHead({ git: 'git', dir: work }), target)
    assert.deepEqual(manager.calls.remove, [])
    assert.deepEqual(manager.calls.install, [])
    assert.equal(manager.calls.cancelInstall, 0)
    assert.equal(await readSelfMarker(profileDir), undefined)

    const after = await service.selfView()
    assert.equal(after.installed.commit, target)
    assert.equal(after.installed.version, '2.0.0')
    assert.equal(after.codeChanged, true)
    assert.equal(after.check.state, 'current')
    assert.equal(after.check.latest, target)
    assert.equal(after.pendingRestart.commit, target)
    assert.equal(after.lastUpdate.verified, true)
    assert.equal(after.lastUpdate.from.commit, old)
    assert.equal(after.lastUpdate.to.commit, target)
    assert.equal(after.job.package, 'dsh-git-updates')

    const state = await readState(profileDir)
    assert.equal(state.packages['dsh-git-updates'].lastUpdate.restartReason, 'self-link')

    // 模拟重启：新 bootId 的启动对账清掉待重启标记。
    const restarted = createService({
      manager, profileDir, config: resolveConfig({ probeTimeoutMs: 8000 }), ownPackage: 'dsh-git-updates', bootId: 'boot-2',
    })
    await restarted.ready
    const fresh = await restarted.selfView()
    assert.equal(fresh.pendingRestart, undefined)
    assert.equal(fresh.codeChanged, false)
    assert.equal(fresh.installed.commit, target)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('service refuses self-update on a dirty worktree without touching it', async () => {
  const { root, work, up, profileDir } = await makeRepos()
  try {
    const manager = selfManager(work)
    const service = createService({
      manager, profileDir, config: resolveConfig({ probeTimeoutMs: 8000 }), ownPackage: 'dsh-git-updates', bootId: 'boot-1',
    })
    await service.ready
    const old = await readHead({ git: 'git', dir: work })
    const target = await commitUpstream(up, '2.0.0')
    const edited = 'export const dirty = true\n'
    await writeFile(join(work, 'index.js'), edited)
    await assert.rejects(
      () => service.update('dsh-git-updates', { expectedCommit: old, targetCommit: target }),
      error => error.code === 'DIRTY_WORKTREE',
    )
    assert.equal(await readHead({ git: 'git', dir: work }), old)
    assert.equal(await readFile(join(work, 'index.js'), 'utf8'), edited)
    assert.deepEqual(manager.calls.remove, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('cancelling a self-update job does not call the host cancelInstall', async () => {
  const { root, work, up, profileDir } = await makeRepos()
  try {
    const manager = selfManager(work)
    const old = await readHead({ git: 'git', dir: work })
    const target = await commitUpstream(up, '2.0.0')
    const service = createService({
      manager, profileDir, config: resolveConfig({ probeTimeoutMs: 8000 }), ownPackage: 'dsh-git-updates', bootId: 'boot-1',
      updateSelfClone: async ({ onStep, signal }) => {
        onStep('checking', '已确认目标')
        await new Promise(resolve => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', resolve, { once: true })
        })
        return {
          from: { version: '1.0.0', commit: old },
          to: { commit: target },
          spec: `link:${work}`,
          steps: [],
          verified: false,
          error: { code: 'CANCELLED', message: '已取消' },
        }
      },
    })
    await service.ready
    const started = await service.update('dsh-git-updates', { expectedCommit: old, targetCommit: target })
    const cancelled = service.cancel({ package: 'dsh-git-updates' })
    assert.equal(cancelled.cancelled, true)
    const job = await waitJob(service, started.jobId)
    assert.equal(job.status, 'failed')
    assert.equal(job.error.code, 'CANCELLED')
    assert.equal(manager.calls.cancelInstall, 0)
    assert.deepEqual(manager.calls.remove, [])
    assert.deepEqual(manager.calls.install, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('startup reconciliation finishes or reports an interrupted self-update marker', async () => {
  const { root, work, up, profileDir } = await makeRepos()
  try {
    const manager = selfManager(work)
    const old = await readHead({ git: 'git', dir: work })
    const target = await commitUpstream(up, '2.0.0')
    // 直接快进 work 并保留 swapped 标记，模拟上次进程在收尾前退出。
    git(work, ['fetch', '-q', 'origin', 'main'])
    git(work, ['merge', '-q', '--ff-only', target])
    await writeSelfMarker(profileDir, { phase: 'swapped', from: old, to: target, path: work, bootId: 'boot-old', at: new Date().toISOString() })
    const service = createService({
      manager, profileDir, config: resolveConfig({ probeTimeoutMs: 8000 }), ownPackage: 'dsh-git-updates', bootId: 'boot-new',
    })
    await service.ready
    assert.equal(await readSelfMarker(profileDir), undefined)
    const recovered = await service.selfView()
    assert.equal(recovered.notice.code, 'recovered')
    assert.equal(recovered.lastUpdate.verified, true)
    assert.equal(recovered.lastUpdate.to.commit, target)
    assert.equal(recovered.pendingRestart, undefined)

    // 标记存在但 HEAD 没变：识别为「未开始/未完成」并清掉标记。
    await writeSelfMarker(profileDir, { phase: 'prepared', from: old, to: target, path: work, bootId: 'boot-x', at: new Date().toISOString() })
    git(work, ['reset', '-q', '--hard', old])
    const service2 = createService({
      manager, profileDir, config: resolveConfig({ probeTimeoutMs: 8000 }), ownPackage: 'dsh-git-updates', bootId: 'boot-new-2',
    })
    await service2.ready
    assert.equal(await readSelfMarker(profileDir), undefined)
    const interrupted = await service2.selfView()
    assert.equal(interrupted.notice.code, 'interrupted')

    // 标记的 from/to 都与 HEAD 不符：保留标记，给人工恢复提示。
    await writeSelfMarker(profileDir, {
      phase: 'failed', from: '1'.repeat(40), to: '2'.repeat(40), path: work, bootId: 'boot-x', at: new Date().toISOString(),
    })
    const service3 = createService({
      manager, profileDir, config: resolveConfig({ probeTimeoutMs: 8000 }), ownPackage: 'dsh-git-updates', bootId: 'boot-new-3',
    })
    await service3.ready
    assert.notEqual(await readSelfMarker(profileDir), undefined)
    const manual = await service3.selfView()
    assert.equal(manual.notice.code, 'manual-recovery')
    assert.match(manual.notice.message, /reset --hard/)
    await clearSelfMarker(profileDir)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

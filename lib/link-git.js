/**
 * 本地 `link:` Git 克隆的自更新原语。
 *
 * 宿主没有「原地替换依赖」的接口；本工具若通过宿主卸载自己，设置页和路由会一起
 * 消失，中途退出还可能留下一个未安装的插件。所以当本工具被 `link:` 到本地 Git
 * 工作区时，直接在克隆里检查上游并 `git fetch` + `git merge --ff-only`：
 *
 *   · 不碰 profile 的 package.json / pnpm-lock.yaml；
 *   · 不调用宿主 pluginManager；
 *   · 只做严格快进，本地领先/分叉、脏工作区一律拒绝；
 *   · 目标提交先在临时 worktree 里校验（清单 + 语法），通过后才移动 HEAD；
 *   · 快进前后写持久化标记，中断后下次启动可对账；失败/取消自动回滚。
 *
 * 所有命令走 `runGit`：禁交互、固定超时、参数数组传参、不拼 shell。
 */

import { access, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { classifyFailure, gitEnv, matchRemoteRef, runGit } from './probe.js'

/** 本地只读 git 命令的超时。 */
const LOCAL_TIMEOUT_MS = 5000

/** `link:` 前缀。 */
const LINK_PREFIX = /^link:/i

/**
 * 取 `link:` 后面的路径；不是本地 link 时返回 undefined。
 * @param {unknown} source bundle.source。
 * @returns {string | undefined} 原始路径（未解析）。
 */
export function parseLinkSource(source) {
  if (typeof source !== 'string') return undefined
  const text = source.trim()
  if (!LINK_PREFIX.test(text)) return undefined
  const path = text.replace(LINK_PREFIX, '').trim()
  return path === '' ? undefined : path
}

/**
 * 把 `link:` 路径解析成绝对路径并尽量 realpath。
 * @param {{ profileDir: string, source: unknown, realpathImpl?: (path: string) => Promise<string> }} options 参数。
 * @returns {Promise<string | undefined>} 目录；不是 link 时 undefined。
 */
export async function resolveLinkDir(options) {
  const raw = parseLinkSource(options.source)
  if (raw === undefined) return undefined
  const absolute = isAbsolute(raw) ? raw : resolve(options.profileDir, raw)
  const realpathImpl = options.realpathImpl ?? realpath
  try {
    return await realpathImpl(absolute)
  } catch {
    return absolute
  }
}

/**
 * 标记文件路径：快进前写入，成功后删除。
 * @param {string} profileDir profile 目录。
 * @returns {string} 绝对路径。
 */
export function selfMarkerFile(profileDir) {
  return join(profileDir, '.git-updates', 'self-update.json')
}

/**
 * 读标记；缺失或损坏返回 undefined。
 * @param {string} profileDir profile 目录。
 * @returns {Promise<any | undefined>} 标记。
 */
export async function readSelfMarker(profileDir) {
  try {
    const parsed = JSON.parse(await readFile(selfMarkerFile(profileDir), 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * 原子写标记（0600）。
 * @param {string} profileDir profile 目录。
 * @param {Record<string, any>} marker 标记内容。
 * @returns {Promise<void>} 写完返回。
 */
export async function writeSelfMarker(profileDir, marker) {
  const file = selfMarkerFile(profileDir)
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temporary, `${JSON.stringify(marker, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  await rename(temporary, file)
}

/**
 * 删除标记（不存在也不报错）。
 * @param {string} profileDir profile 目录。
 * @returns {Promise<void>} 删除返回。
 */
export async function clearSelfMarker(profileDir) {
  await rm(selfMarkerFile(profileDir), { force: true }).catch(() => {})
}

/**
 * 跑一条本地只读 git 命令。
 * @param {string} git git 可执行文件。
 * @param {string[]} args 参数。
 * @param {string} cwd 工作目录。
 * @param {number} [timeoutMs] 超时。
 * @returns {Promise<{ exitCode: number | null, stdout: string, stderr: string, timedOut: boolean }>} 结果。
 */
function gitLocal(git, args, cwd, timeoutMs = LOCAL_TIMEOUT_MS) {
  return runGit(git, ['-c', 'core.askPass=', ...args], { cwd, timeoutMs })
}

/**
 * 读 HEAD 指向的 commit；空仓库或出错返回 undefined。
 * @param {{ git: string, dir: string, timeoutMs?: number }} options 参数。
 * @returns {Promise<string | undefined>} 40 位 sha。
 */
export async function readHead(options) {
  const result = await gitLocal(options.git, ['rev-parse', '--verify', 'HEAD'], options.dir, options.timeoutMs)
  const head = result.stdout.trim()
  return result.exitCode === 0 && /^[0-9a-f]{40}$/i.test(head) ? head.toLowerCase() : undefined
}

/**
 * 读工作区状态：工作区/暂存区里已跟踪文件的改动。
 * @param {{ git: string, dir: string, timeoutMs?: number }} options 参数。
 * @returns {Promise<{ ok: boolean, dirty: boolean, output: string }>} 结果。
 */
async function worktreeStatus(options) {
  const result = await gitLocal(options.git, ['status', '--porcelain', '--untracked-files=no'], options.dir, options.timeoutMs)
  if (result.exitCode !== 0 || result.timedOut) return { ok: false, dirty: false, output: result.stderr.trim() }
  return { ok: true, dirty: result.stdout.trim() !== '', output: result.stdout.trim() }
}

/**
 * 检查一个目录是不是 Git 工作区，并采集本地状态。
 * @param {{ dir: string, git?: string, timeoutMs?: number }} options 参数。
 * @returns {Promise<{
 *   isGit: boolean, dir: string, head?: string, branch?: string, detached?: boolean,
 *   dirty?: boolean, remote?: string, remoteUrl?: string, problem?: string,
 * }>} 结果。
 */
export async function inspectWorktree(options) {
  const git = options.git ?? 'git'
  const dir = options.dir
  const timeoutMs = options.timeoutMs ?? LOCAL_TIMEOUT_MS
  const inside = await gitLocal(git, ['rev-parse', '--is-inside-work-tree'], dir, timeoutMs)
  if (inside.exitCode !== 0 || inside.stdout.trim() !== 'true') {
    return { isGit: false, dir }
  }
  const head = await readHead({ git, dir, timeoutMs })
  if (head === undefined) return { isGit: true, dir, problem: '读不到本地 HEAD（空仓库或 Git 仓库异常）' }
  const branchResult = await gitLocal(git, ['symbolic-ref', '--quiet', '--short', 'HEAD'], dir, timeoutMs)
  const branch = branchResult.exitCode === 0 ? branchResult.stdout.trim() : ''
  const detached = branch === ''
  const status = await worktreeStatus({ git, dir, timeoutMs })
  let remote = ''
  if (!detached) {
    const remoteResult = await gitLocal(git, ['config', '--get', `branch.${branch}.remote`], dir, timeoutMs)
    remote = remoteResult.exitCode === 0 ? remoteResult.stdout.trim() : ''
  }
  if (remote === '' || remote === '.') {
    const originResult = await gitLocal(git, ['config', '--get', 'remote.origin.url'], dir, timeoutMs)
    remote = originResult.exitCode === 0 && originResult.stdout.trim() !== '' ? 'origin' : ''
  }
  let remoteUrl = ''
  if (remote !== '') {
    const urlResult = await gitLocal(git, ['remote', 'get-url', remote], dir, timeoutMs)
    if (urlResult.exitCode === 0) remoteUrl = urlResult.stdout.trim()
  }
  return {
    isGit: true,
    dir,
    head,
    ...(detached ? { detached: true } : { branch }),
    dirty: status.ok ? status.dirty : false,
    ...(remote === '' ? {} : { remote }),
    ...(remoteUrl === '' ? {} : { remoteUrl }),
    ...(status.ok ? {} : { problem: `读不到工作区状态：${status.output || 'git status 失败'}` }),
  }
}

/**
 * 判断 `link:` 来源是否可以自更新。
 *
 * 返回 `mode: 'link'`（可自更新）或 `'link-nogit'`（本地目录存在但不是匹配的 Git
 * 工作区/包名不匹配，只在页首给提示，不提供操作）。不是 link 时返回 undefined。
 * @param {{ profileDir: string, ownPackage: string, source: unknown, git?: string,
 *   timeoutMs?: number, realpathImpl?: (path: string) => Promise<string> }} options 参数。
 * @returns {Promise<any | undefined>} 结果。
 */
export async function inspectOwnLink(options) {
  const dir = await resolveLinkDir(options)
  if (dir === undefined) return undefined
  const git = options.git ?? 'git'
  const timeoutMs = options.timeoutMs ?? LOCAL_TIMEOUT_MS
  let manifest
  try {
    manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
  } catch {
    return { mode: 'link-nogit', dir, problem: '本地链接目录里读不到 package.json' }
  }
  if (manifest?.name !== options.ownPackage) {
    return {
      mode: 'link-nogit', dir,
      problem: `本地链接目录的包名是 ${String(manifest?.name)}，不是 ${options.ownPackage}`,
    }
  }
  let hasGit = false
  try {
    await access(join(dir, '.git'))
    hasGit = true
  } catch {
    hasGit = false
  }
  if (!hasGit) return { mode: 'link-nogit', dir, problem: '本地链接目录不是 Git 克隆' }
  const info = await inspectWorktree({ dir, git, timeoutMs })
  if (!info.isGit) return { mode: 'link-nogit', dir, problem: '本地链接目录不是 Git 工作区' }
  if (info.problem !== undefined) return { mode: 'link', dir, info, problem: info.problem }
  if (info.detached === true) {
    return { mode: 'link', dir, info, problem: '当前处于分离 HEAD，无法确定跟踪分支' }
  }
  if (info.remote === undefined || info.remote === '') {
    return { mode: 'link', dir, info, problem: '本地克隆没有配置远端（origin）' }
  }
  return { mode: 'link', dir, info }
}

/**
 * 向上游探测最新 commit（直接使用工作区已配置的远端与凭据）。
 * @param {{ dir: string, git?: string, remote?: string, ref?: string, timeoutMs?: number }} options 参数。
 * @returns {Promise<{ ok: true, commit: string, ref: string }
 *   | { ok: false, kind: string, message: string }>} 结果。
 */
export async function probeSelf(options) {
  const git = options.git ?? 'git'
  const timeoutMs = options.timeoutMs ?? 15000
  const ref = options.ref === undefined || options.ref === '' ? 'HEAD' : options.ref
  const remote = options.remote ?? 'origin'
  const result = await gitLocal(git, ['ls-remote', '--exit-code', '--', remote, ref], options.dir, timeoutMs)
  if (result.exitCode === 0 && !result.timedOut) {
    const matched = matchRemoteRef(result.stdout, ref === 'HEAD' ? undefined : ref)
    if (matched !== undefined) return { ok: true, commit: matched.commit, ref: matched.ref }
    return { ok: false, kind: 'not-found', message: `远端 ${remote} 没有可解析的 ${ref}` }
  }
  const message = (result.timedOut ? '探测超时' : result.stderr.trim() || result.stdout.trim() || '未知错误').slice(-500)
  return { ok: false, kind: classifyFailure(result), message }
}

/**
 * 在一个临时工作树里校验目标提交：包清单、入口文件与 `node --check` 语法检查。
 *
 * 只读目标提交，不执行新代码；校验完清理临时工作树。失败时 HEAD 仍停在旧提交。
 * @param {{ git?: string, dir: string, commit: string, ownPackage: string,
 *   nodePath?: string, timeoutMs?: number }} options 参数。
 * @returns {Promise<{ ok: boolean, version?: string, problems: string[] }>} 结果。
 */
export async function verifyTargetTree(options) {
  const git = options.git ?? 'git'
  const timeoutMs = options.timeoutMs ?? LOCAL_TIMEOUT_MS
  const nodePath = options.nodePath ?? process.execPath
  const problems = []
  let stage
  try {
    stage = await mkdtemp(join(tmpdir(), 'dsh-git-updates-stage-'))
    // mkdtemp 已经建好了目录，git worktree add 要求目录不存在或为空：先删掉再让 git 建。
    await rm(stage, { recursive: true, force: true })
    const added = await gitLocal(git, ['worktree', 'add', '--detach', '--quiet', stage, options.commit], options.dir, timeoutMs)
    if (added.exitCode !== 0 || added.timedOut) {
      return {
        ok: false,
        problems: [`无法展开目标提交 ${options.commit.slice(0, 7)}：${(added.timedOut ? '超时' : added.stderr.trim() || 'git worktree 失败').slice(-300)}`],
      }
    }
    let manifest
    try {
      manifest = JSON.parse(await readFile(join(stage, 'package.json'), 'utf8'))
    } catch {
      problems.push('目标提交里读不到 package.json')
    }
    if (manifest !== undefined) {
      if (manifest.name !== options.ownPackage) {
        problems.push(`目标包的包名是 ${String(manifest.name)}，不是 ${options.ownPackage}`)
      }
      const patch = manifest.dsh?.bundle?.patch
      if (patch === undefined || (Array.isArray(patch) ? patch.length === 0 : typeof patch !== 'string')) {
        problems.push('目标包没有 dsh.bundle.patch，不是 DSH bundle')
      }
    }
    const files = ['index.js', 'client.js']
    try {
      const libs = await readdir(join(stage, 'lib'))
      for (const name of libs) {
        if (name.endsWith('.js')) files.push(join('lib', name))
      }
    } catch {
      /* 没有 lib 目录不一定是错 */
    }
    for (const file of files) {
      try {
        await access(join(stage, file))
      } catch {
        problems.push(`目标提交缺少 ${file}`)
        continue
      }
      const checked = await runGit(nodePath, ['--check', join(stage, file)], {
        cwd: stage,
        timeoutMs,
        env: { ...gitEnv(), NODE_OPTIONS: '' },
      })
      if (checked.exitCode !== 0 || checked.timedOut) {
        const detail = (checked.timedOut ? '语法检查超时' : checked.stderr.trim() || '语法检查失败').slice(-300)
        problems.push(`${file} 语法检查失败：${detail}`)
      }
    }
    return {
      ok: problems.length === 0,
      ...(typeof manifest?.version === 'string' ? { version: manifest.version } : {}),
      problems,
    }
  } finally {
    if (stage !== undefined) {
      // 已经清除了目录说明 worktree 没建起来，remove 会失败，忽略。
      await gitLocal(git, ['worktree', 'remove', '--force', stage], options.dir, timeoutMs).catch(() => {})
      await rm(stage, { recursive: true, force: true }).catch(() => {})
    }
  }
}

/**
 * 读工作区的 package.json 并校验它是同一个 DSH bundle。
 * @param {string} dir 工作区目录。
 * @param {string} ownPackage 包名。
 * @returns {Promise<{ ok: boolean, version?: string, problems: string[] }>} 结果。
 */
export async function verifyWorkingTree(dir, ownPackage) {
  const problems = []
  let manifest
  try {
    manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
  } catch {
    problems.push('工作区里读不到 package.json')
  }
  if (manifest !== undefined) {
    if (manifest.name !== ownPackage) problems.push(`工作区的包名是 ${String(manifest.name)}，不是 ${ownPackage}`)
    const patch = manifest.dsh?.bundle?.patch
    if (patch === undefined || (Array.isArray(patch) ? patch.length === 0 : typeof patch !== 'string')) {
      problems.push('工作区的包没有 dsh.bundle.patch，不是 DSH bundle')
    }
  }
  return {
    ok: problems.length === 0,
    ...(typeof manifest?.version === 'string' ? { version: manifest.version } : {}),
    problems,
  }
}

/**
 * 把工作区回滚到更新前的 commit。
 *
 * 只有当 `HEAD` 仍是本次的目标、且工作区没有已跟踪改动时才执行 `reset --hard`，
 * 绝不覆写用户在更新过程中的其它改动。
 * @param {{ git: string, dir: string, target: string, previous: string, timeoutMs?: number }} options 参数。
 * @returns {Promise<{ ok: boolean, reason?: string, head?: string }>} 回滚结果。
 */
async function rollbackClone(options) {
  const head = await readHead({ git: options.git, dir: options.dir, timeoutMs: options.timeoutMs })
  if (head !== options.target) {
    return { ok: false, reason: `当前 HEAD 是 ${head === undefined ? '未知' : head.slice(0, 7)}，不是本次目标 ${options.target.slice(0, 7)}，未自动回滚`, head }
  }
  const status = await worktreeStatus({ git: options.git, dir: options.dir, timeoutMs: options.timeoutMs })
  if (!status.ok || status.dirty) {
    return { ok: false, reason: '工作区有改动或状态不可读，未自动回滚', head }
  }
  const reset = await gitLocal(options.git, ['reset', '--hard', options.previous], options.dir, options.timeoutMs)
  const after = await readHead({ git: options.git, dir: options.dir, timeoutMs: options.timeoutMs })
  if (reset.exitCode !== 0 || after !== options.previous) {
    return {
      ok: false,
      reason: (reset.timedOut ? '回滚超时' : reset.stderr.trim() || 'git reset 失败').slice(-300),
      head: after,
    }
  }
  return { ok: true, head: after }
}

/**
 * 在本地 `link:` Git 克隆里执行一次自更新。
 *
 * 返回形状与 `lib/update.js` 的 `runUpdate` 尽量一致，服务层/客户端按同一套逻辑
 * 展示结果。
 * @param {{
 *   git?: string,
 *   dir: string,
 *   remote: string,
 *   ref: string,
 *   name: string,
 *   previous: { version?: string, commit: string },
 *   target: string,
 *   profileDir?: string,
 *   bootId?: string,
 *   timeoutMs?: number,
 *   nodePath?: string,
 *   signal?: AbortSignal,
 *   log?: (level: 'info'|'warn'|'error', message: string) => void,
 *   onStep: (step: string, message: string) => void,
 *   verifyTargetTreeImpl?: typeof verifyTargetTree,
 *   verifyWorkingTreeImpl?: typeof verifyWorkingTree,
 * }} options 参数。
 * @returns {Promise<any>} 更新结果（与 runUpdate 同形）。
 */
export async function updateSelfClone(options) {
  const git = options.git ?? 'git'
  const timeoutMs = options.timeoutMs ?? 15000
  const { dir, remote, ref, name, previous, target, profileDir, bootId, signal, log, onStep } = options
  const spec = `link:${dir}`
  const steps = []
  const record = (step, message) => {
    onStep(step, message)
    steps.push({ step, message })
  }
  const note = (step, message, extra) => {
    steps.push({ step, message, ...extra })
  }
  const say = (level, message) => log?.(level, message)
  const base = {
    from: previous,
    to: { commit: target },
    spec,
    remoteSpec: spec,
    steps,
  }
  const verifyTarget = options.verifyTargetTreeImpl ?? verifyTargetTree
  const verifyWork = options.verifyWorkingTreeImpl ?? verifyWorkingTree
  const cancelled = () => signal?.aborted === true
  const failure = async (code, message, extra = {}) => {
    // 如果快进已经发生，必须把工作区还原；调用方会带上 restore。
    return {
      ...base, ...extra, verified: false,
      error: { code, message },
    }
  }

  if (cancelled()) {
    return failure('CANCELLED', '已取消')
  }
  record('checking', `已确认目标 ${target.slice(0, 7)}`)

  // ── 拉取 ────────────────────────────────────────────────────────────
  record('fetching', `正在拉取 ${remote}/${ref}`)
  const fetched = await gitLocal(git, ['fetch', '--no-tags', '--', remote, ref], dir, timeoutMs)
  if (fetched.exitCode !== 0 || fetched.timedOut) {
    const message = (fetched.timedOut ? '拉取超时' : fetched.stderr.trim() || fetched.stdout.trim() || 'git fetch 失败').slice(-500)
    say('error', `拉取失败：${message}`)
    return failure('SELF_FETCH_FAILED', message)
  }
  const fetchedHead = await gitLocal(git, ['rev-parse', 'FETCH_HEAD'], dir, LOCAL_TIMEOUT_MS)
  const fetchedCommit = fetchedHead.stdout.trim().toLowerCase()
  if (fetchedHead.exitCode !== 0 || fetchedCommit === '') {
    return failure('SELF_FETCH_FAILED', '读不到拉取到的 commit')
  }
  if (fetchedCommit !== target.toLowerCase()) {
    const message = `上游已经变化（现在是 ${fetchedCommit.slice(0, 7)}），请重新检查后再更新`
    say('warn', message)
    return failure('STALE_VIEW', message)
  }
  note('fetching', `已拉取 ${fetchedCommit.slice(0, 7)}`, { commit: fetchedCommit })

  // ── 校验目标树 + 快进 ───────────────────────────────────────────────
  record('updating', `正在校验目标提交 ${target.slice(0, 7)}`)
  const staged = await verifyTarget({
    git, dir, commit: target, ownPackage: name,
    nodePath: options.nodePath,
    timeoutMs: Math.min(timeoutMs, LOCAL_TIMEOUT_MS),
  })
  note('updating', staged.ok ? '目标提交校验通过' : `目标提交校验未通过：${staged.problems.join('；')}`, { verified: staged })
  if (!staged.ok) {
    const message = `目标提交校验未通过：${staged.problems.join('；')}`
    say('error', message)
    return failure('SELF_BAD_TARGET', message)
  }
  const ancestor = await gitLocal(git, ['merge-base', '--is-ancestor', 'HEAD', target], dir, LOCAL_TIMEOUT_MS)
  if (ancestor.exitCode !== 0 || ancestor.timedOut) {
    const message = '本地分支有未推送到上游的提交或已经分叉，不能快进更新（请先手动处理本地提交）'
    say('warn', message)
    return failure('NOT_FAST_FORWARD', message)
  }
  if (cancelled()) return failure('CANCELLED', '已取消')

  // 写 prepared 标记：下一步失败/中断时，下次启动可以据此对账。
  if (profileDir !== undefined) {
    try {
      await writeSelfMarker(profileDir, {
        phase: 'prepared', from: previous.commit, to: target, path: dir, bootId, at: new Date().toISOString(),
      })
    } catch (error) {
      const message = `写自更新标记失败：${String(error?.message ?? error)}`
      say('error', message)
      return failure('SELF_MARKER_FAILED', message)
    }
  }

  record('updating', `正在快进到 ${target.slice(0, 7)}`)
  const merged = await gitLocal(git, ['merge', '--ff-only', '--no-stat', target], dir, timeoutMs)
  if (merged.exitCode !== 0 || merged.timedOut) {
    const headAfter = await readHead({ git, dir })
    const message = (merged.timedOut ? '快进超时' : merged.stderr.trim() || merged.stdout.trim() || 'git merge --ff-only 失败').slice(-500)
    say('error', `快进失败：${message}`)
    if (headAfter !== undefined && headAfter !== previous.commit) {
      const restored = await rollbackClone({ git, dir, target, previous: previous.commit })
      if (restored.ok) await clearSelfMarkerSafe(profileDir)
      return failure('SELF_MERGE_FAILED', message, {
        restore: { spec, result: restored.ok
          ? { application: 'applied', diagnostic: '已回滚' }
          : { application: 'failed', error: { code: 'SELF_RESTORE_FAILED', diagnostic: restored.reason } } },
        ...(restored.ok ? {} : { restoreFailed: true }),
      })
    }
    return failure('SELF_MERGE_FAILED', message)
  }
  const headAfterMerge = await readHead({ git, dir })
  if (headAfterMerge !== target) {
    const message = `快进后 HEAD 是 ${headAfterMerge === undefined ? '未知' : headAfterMerge.slice(0, 7)}，不是目标 ${target.slice(0, 7)}`
    const restored = await rollbackClone({ git, dir, target, previous: previous.commit })
    if (restored.ok) await clearSelfMarkerSafe(profileDir)
    return failure('SELF_VERIFY_FAILED', message, {
      restore: { spec, result: restored.ok
        ? { application: 'applied', diagnostic: '已回滚' }
        : { application: 'failed', error: { code: 'SELF_RESTORE_FAILED', diagnostic: restored.reason } } },
    })
  }
  if (profileDir !== undefined) {
    await writeSelfMarker(profileDir, {
      phase: 'swapped', from: previous.commit, to: target, path: dir, bootId, at: new Date().toISOString(),
    }).catch(() => {})
  }

  // ── 校验 ────────────────────────────────────────────────────────────
  record('verifying', '正在校验更新结果')
  const verified = await verifyWork(dir, name)
  note('verifying', verified.ok ? '校验通过' : `校验未通过：${verified.problems.join('；')}`, { verified })
  say(verified.ok ? 'info' : 'warn', verified.ok
    ? `校验通过（${target.slice(0, 7)}）`
    : `校验未通过：${verified.problems.join('；')}`)

  if (!verified.ok) {
    const restored = await rollbackClone({ git, dir, target, previous: previous.commit })
    // 回滚成功 → 清标记；回滚失败保留标记供下次启动提示。
    if (restored.ok) await clearSelfMarkerSafe(profileDir)
    else if (profileDir !== undefined) {
      await writeSelfMarker(profileDir, {
        phase: 'failed', from: previous.commit, to: target, path: dir, bootId, at: new Date().toISOString(),
      }).catch(() => {})
    }
    return failure('SELF_VERIFY_FAILED', verified.problems.join('；'), {
      restore: { spec, result: restored.ok
        ? { application: 'applied', diagnostic: '已回滚' }
        : { application: 'failed', error: { code: 'SELF_RESTORE_FAILED', diagnostic: restored.reason } } },
      ...(restored.ok ? {} : { restoreFailed: true }),
    })
  }
  if (cancelled()) {
    const restored = await rollbackClone({ git, dir, target, previous: previous.commit })
    if (restored.ok) await clearSelfMarkerSafe(profileDir)
    else if (profileDir !== undefined) {
      await writeSelfMarker(profileDir, {
        phase: 'failed', from: previous.commit, to: target, path: dir, bootId, at: new Date().toISOString(),
      }).catch(() => {})
    }
    return failure('CANCELLED', '已取消', {
      restore: { spec, result: restored.ok
        ? { application: 'applied', diagnostic: '已回滚' }
        : { application: 'failed', error: { code: 'SELF_RESTORE_FAILED', diagnostic: restored.reason } } },
      ...(restored.ok ? {} : { restoreFailed: true }),
    })
  }

  return {
    ...base,
    to: { commit: target, version: verified.version },
    verified: true,
    application: 'restart-required',
    restartReason: 'self-link',
  }
}

/**
 * 清理标记但不让清理失败覆盖真正的更新结果。
 * @param {string | undefined} profileDir profile 目录。
 * @returns {Promise<void>} 完成。
 */
async function clearSelfMarkerSafe(profileDir) {
  if (profileDir === undefined) return
  await clearSelfMarker(profileDir).catch(() => {})
}

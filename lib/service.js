/**
 * 业务层：把「插件管理器列出的包 + 锁文件 + 上游探测 + 状态文件」粘起来，
 * 给设置页的路由提供 list / view / check / update / job / cancel。
 *
 * 设置页只需要一份稳定列表：正在更新的包会先被卸载、从 listBundles()
 * 消失，这里用任务快照把它补回来（见 lib/sticky.js），所以页面上的那一行
 * 不会在更新开始后凭空消失。
 *
 * 所有可替换的边界（读文件、探测、任务体）都通过参数注入，便于单元测试。
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseGitSource } from './git-source.js'
import {
  toView, toOtherView, toSelfLinkView, toSelfOtherView, managedByGit, managedByRegistry, listedByProfile,
} from './inventory.js'
import {
  probeSource as defaultProbe, probeRefs as defaultProbeRefs, branchForCommit, readCommitTime as defaultCommitTime,
} from './probe.js'
import { parseLinkSource, inspectOwnLink, probeSelf as defaultProbeSelf, updateSelfClone as defaultUpdateSelfClone, readSelfMarker, clearSelfMarker, verifyWorkingTree } from './link-git.js'
import { JobRunner } from './jobs.js'
import { mergeSticky, summarizeJob, STICKY_KEEP_MS } from './sticky.js'
import { selectRegistryTarget } from './target.js'
import {
  clearRestartPending, currentBootId, readState, reconcileBoot, recordCheck, recordRestartPending, recordTrackedRef, recordUpdate,
} from './state.js'
import { runUpdate, verifyRegistryInstall } from './update.js'

/** 锁文件读取缓存时长：一个请求周期内多个视图复用同一份。 */
const LOCK_CACHE_MS = 500

/** 安装阶段的中文说明。 */
const INSTALL_PHASE_TEXT = Object.freeze({
  installing: '正在安装依赖',
  cancelling: '正在取消安装',
  applying: '正在应用安装结果',
})

/** 宿主 update-state 里属于「正在回滚」的阶段；在任务日志里提示，不推进步骤条。 */
const HOST_UPDATE_STEP_TEXT = Object.freeze({
  removing: '正在卸载原版本',
  installing: '正在安装目标版本',
})

/**
 * 造业务层。
 * @param {{
 *   manager: any,
 *   profileDir: string,
 *   config: ReturnType<typeof import('./config.js').resolveConfig>,
 *   probe?: typeof defaultProbe,
 *   probeRefs?: typeof defaultProbeRefs,
 *   commitTime?: typeof defaultCommitTime,
 *   probeSelf?: typeof defaultProbeSelf,
 *   updateSelfClone?: typeof defaultUpdateSelfClone,
 *   readFileImpl?: (path: string, encoding: string) => Promise<string>,
 *   logger?: { warn?: (message: string) => void, info?: (message: string) => void },
 *   bootId?: string,
 *   ownPackage?: string,
 * }} options 依赖。
 * @returns {any} 业务对象（`ready` 是启动对账完成后的 Promise）。
 */
export function createService(options) {
  const { manager, profileDir, config, logger, ownPackage } = options
  const bootId = options.bootId ?? currentBootId()
  const probe = options.probe ?? defaultProbe
  const probeListing = options.probeRefs ?? defaultProbeRefs
  const commitTime = options.commitTime ?? defaultCommitTime
  const probeSelf = options.probeSelf ?? defaultProbeSelf
  const updateSelfCloneImpl = options.updateSelfClone ?? defaultUpdateSelfClone
  const readText = options.readFileImpl ?? ((path, encoding) => readFile(path, encoding))
  const runner = new JobRunner()
  /** @type {{ at: number, text: string } | undefined} */
  let lockCache
  /** @type {{ at: number, value: any } | undefined} 自身安装形态/本地状态短缓存 */
  let selfCache
  /** @type {string | undefined} 本次宿主进程启动时自身 link 克隆的 HEAD */
  let selfBootHead
  /** @type {{ code: string, message: string } | undefined} 启动对账发现的自身更新遗留提示 */
  let selfNotice
  /** 自身缓存保鲜期；轮询期间避免反复起 git 子进程。 */
  const SELF_CACHE_MS = 1000
  /** 自身自更新的步骤序列。 */
  const SELF_STEPS = Object.freeze(['checking', 'fetching', 'updating', 'verifying'])
  /** @type {Map<string, Promise<any>>} */
  const inflightChecks = new Map()
  /** 宿主是否具备 registry 版本列表与更新能力；旧宿主上 registry 行仍留在「其他插件」。 */
  const registryCapable = typeof manager.listVersions === 'function' && typeof manager.updateBundle === 'function'

  /**
   * 一个 bundle 归本插件管理时的来源类型。
   * @param {any} bundle listBundles() 的条目。
   * @returns {'git' | 'registry' | undefined} 类型。
   */
  const kindOf = bundle => {
    if (managedByGit(bundle) && parseGitSource(bundle.source) !== undefined) return 'git'
    if (registryCapable && managedByRegistry(bundle)) return 'registry'
    return undefined
  }

  /**
   * 自身安装形态与本地状态。结果缓存 1 秒；`fresh` 强制重新读 git。
   * @param {boolean} [fresh] 是否忽略缓存。
   * @returns {Promise<any>} 分类结果；未安装/无 ownPackage 时 undefined。
   */
  const detectSelf = async (fresh = false) => {
    if (ownPackage === undefined) return undefined
    if (!fresh && selfCache !== undefined && Date.now() - selfCache.at < SELF_CACHE_MS) return selfCache.value
    let value
    try {
      const bundles = await manager.listBundles()
      const bundle = bundles.find(item => item.name === ownPackage)
      if (bundle === undefined) {
        value = undefined
      } else if (parseLinkSource(bundle.source) !== undefined) {
        const inspected = await inspectOwnLink({
          profileDir, ownPackage, source: bundle.source, git: config.gitCommand,
        })
        if (inspected?.mode === 'link') {
          value = { mode: 'link', bundle, dir: inspected.dir, info: inspected.info, ...(inspected.problem === undefined ? {} : { problem: inspected.problem }) }
        } else {
          value = { mode: 'link-nogit', bundle, dir: inspected?.dir, ...(inspected?.problem === undefined ? {} : { problem: inspected.problem }) }
        }
      } else if (parseGitSource(bundle.source) !== undefined) {
        value = { mode: 'git', bundle, source: parseGitSource(bundle.source) }
      } else if (managedByRegistry(bundle)) {
        value = { mode: 'registry', bundle }
      } else {
        value = { mode: 'other', bundle }
      }
    } catch (error) {
      // 读不到 bundle 列表时不要把页首条弄崩；当作暂不可判断。
      value = { mode: 'error', message: String(error?.message ?? error) }
    }
    selfCache = { at: Date.now(), value }
    if (value?.mode === 'link' && selfBootHead === undefined && typeof value.info?.head === 'string') {
      selfBootHead = value.info.head
    }
    return value
  }

  const invalidateSelf = () => { selfCache = undefined }

  /**
   * 启动对账：先清上一个宿主进程留下的「待重启」，再对账自身自更新标记。
   * @returns {Promise<string[]>} 被清掉待重启标记的包。
   */
  const ready = (async () => {
    const cleared = await reconcileBoot(profileDir, bootId).catch(error => {
      logger?.warn?.(`[git-updates] 启动对账失败：${String(error?.message ?? error)}`)
      return []
    })
    try {
      await detectSelf(true)
      await reconcileSelfMarker()
    } catch (error) {
      logger?.warn?.(`[git-updates] 自更新对账失败：${String(error?.message ?? error)}`)
    }
    return cleared
  })()

  /**
   * 读锁文件（带很短的缓存）。
   * @returns {Promise<string>} 锁文件全文，读不到时为空串。
   */
  const lockText = async () => {
    if (lockCache !== undefined && Date.now() - lockCache.at < LOCK_CACHE_MS) return lockCache.text
    let text = ''
    try {
      text = await readText(join(profileDir, 'pnpm-lock.yaml'), 'utf8')
    } catch {
      text = ''
    }
    lockCache = { at: Date.now(), text }
    return text
  }

  /**
   * 取某个包的 bundle 条目与已装事实。
   * @param {string} name 包名。
   * @returns {Promise<{ bundle?: any, view?: any, source?: any }>} 现状。
   */
  const describe = async name => {
    const bundles = await manager.listBundles()
    const bundle = bundles.find(item => item.name === name)
    if (bundle === undefined) return {}
    const entry = (await readState(profileDir)).packages[name] ?? {}
    const kind = kindOf(bundle)
    if (kind !== 'registry') {
      const text = await lockText()
      // 宿主不具备 registry 更新能力时，不能把 registry 行当成可管理行展示。
      const viewable = kind === 'git' ? bundle : { ...bundle, update: undefined }
      const view = toView(viewable, text, entry, { cacheTtlMs: config.cacheTtlMs })
      if (ownPackage !== undefined && bundle.name === ownPackage) view.self = true
      return {
        bundle,
        view,
        entry,
        kind,
        source: kind === 'git' ? parseGitSource(bundle.source) : undefined,
      }
    }
    // registry 行不需要锁文件里的 commit。
    const view = toView(bundle, '', entry, { cacheTtlMs: config.cacheTtlMs })
    if (ownPackage !== undefined && bundle.name === ownPackage) view.self = true
    return { bundle, view, entry, kind, source: undefined }
  }

  /**
   * 向上游探测一次并落状态。
   * @param {string} name 包名。
   * @param {any} source 解析过的来源。
   * @param {any} view 视图（取已装 commit）。
   * @returns {Promise<any>} 检查结果。
   */
  const checkOne = async (name, source, view) => {
    const entry = (await readState(profileDir)).packages[name] ?? {}
    const options = {
      cwd: profileDir,
      timeoutMs: config.probeTimeoutMs,
      sshFallback: config.sshFallback,
      command: config.gitCommand,
      // 上次已经证明只有 SSH 读得到（私有仓库）时先走 SSH，别再触发 HTTPS 凭据。
      transport: entry.transport === 'ssh' ? 'ssh' : undefined,
    }
    const configured = config.trackedRefs?.[name]
    let ref = source.ref
      ?? (typeof configured === 'string' && configured !== '' ? configured : undefined)
      ?? (typeof entry.trackedRef === 'string' && entry.trackedRef !== '' ? entry.trackedRef : undefined)
    let result
    // 保存的是 commit（spec 里没有分支）：先用已装 commit 反查它属于哪个分支。
    // 仓库的默认 HEAD 可能是另一个分支（例如 main vs dsh-plugin），直接探 HEAD 会
    // 把插件更到根本不含 bundle 的提交。
    if (ref === undefined && source.pinned === true) {
      const listing = await probeListing(source, options)
      if (listing.ok === true) {
        const installed = typeof view.installed.commit === 'string' ? view.installed.commit : undefined
        const discovered = branchForCommit(listing, installed)
        if (discovered !== undefined) {
          const head = listing.heads.find(candidate => candidate.name === discovered)
          ref = discovered
          result = { ok: true, commit: head.commit, ref: discovered, transport: listing.transport }
          if (entry.trackedRef !== discovered) await recordTrackedRef(profileDir, name, discovered)
        } else if (typeof listing.head === 'string') {
          result = { ok: true, commit: listing.head, ref: 'HEAD', transport: listing.transport }
        } else {
          result = { ok: false, kind: 'not-found', message: '远端没有可解析的分支' }
        }
      } else {
        result = listing
      }
    } else {
      result = await probe(source, { ...options, ref })
    }
    const at = new Date().toISOString()
    /**
     * 上游最新 commit 的提交时间。同一个 commit 只抓一次：提交时间不会变，
     * 上一轮已经试过的结果直接复用（读不到就记 null），只有上游真的往前走了
     * 才重新浅抓一次。时间只是展示信息，读不到不能影响检查结论。
     * @param {string} commit 上游最新 commit。
     * @param {any} result 探测结果（带 transport/ref）。
     * @param {string | undefined} wantedRef 本次跟踪的 ref。
     * @param {any} stateEntry 该包的状态条目。
     * @returns {Promise<string | null>} ISO 时间；尝试过但读不到时 null。
     */
    const latestTime = async (commit, result, wantedRef, stateEntry) => {
      const previous = stateEntry.lastCheck
      if (previous !== null && typeof previous === 'object'
        && typeof previous.latest === 'string'
        && previous.latest.toLowerCase() === commit.toLowerCase()
        && Object.hasOwn(previous, 'latestAt')) {
        return typeof previous.latestAt === 'string' ? previous.latestAt : null
      }
      try {
        const time = await commitTime(source, {
          commit,
          ref: result.ref ?? wantedRef,
          transport: result.transport,
          cwd: profileDir,
          timeoutMs: config.probeTimeoutMs,
          command: config.gitCommand,
        })
        return typeof time === 'string' && time !== '' ? time : null
      } catch {
        return null
      }
    }
    if (result.ok === true) {
      const installedCommit = typeof view.installed.commit === 'string' ? view.installed.commit.toLowerCase() : ''
      if (installedCommit === '') {
        const latestAt = await latestTime(result.commit, result, ref, entry)
        const missing = {
          at,
          kind: 'git',
          state: 'unknown',
          latest: result.commit,
          latestAt,
          transport: result.transport,
          ref: result.ref ?? ref ?? 'HEAD',
          error: { kind: 'no-commit', message: '读不到已安装的 commit，无法判断是否落后' },
        }
        await recordCheck(profileDir, name, missing)
        return missing
      }
      const state = result.commit.toLowerCase() === installedCommit ? 'current' : 'behind'
      const latestAt = await latestTime(result.commit, result, ref, entry)
      const check = {
        at,
        kind: 'git',
        state,
        latest: result.commit,
        latestAt,
        transport: result.transport,
        ref: result.ref ?? ref ?? 'HEAD',
      }
      await recordCheck(profileDir, name, check)
      return check
    }
    const check = { at, kind: 'git', state: 'unknown', error: { kind: result.kind, message: result.message } }
    await recordCheck(profileDir, name, check)
    return check
  }

  /**
   * 向 npm registry 查询一个包的可更新版本并落状态。
   *
   * 版本列表与「哪些版本能装」由宿主的 `listVersions` 判定；本插件只挑目标：
   * 跳过预发布、已弃用、与当前 DSH 不兼容以及没有声明 `dsh.bundle` 的版本。
   * @param {string} name 包名。
   * @param {any} view 当前视图（取已装版本）。
   * @returns {Promise<any>} 检查结果。
   */
  const checkRegistry = async (name, view) => {
    const at = new Date().toISOString()
    const installed = typeof view?.installed?.version === 'string' ? view.installed.version : undefined
    let listing
    try {
      listing = await manager.listVersions(name)
    } catch (error) {
      const check = {
        at, kind: 'registry', state: 'unknown',
        error: { kind: 'unknown', message: String(error?.message ?? error) },
      }
      await recordCheck(profileDir, name, check)
      return check
    }
    if (listing?.status !== 'listed') {
      const problem = typeof listing?.problem === 'string' ? listing.problem : 'unknown'
      const message = typeof listing?.reason === 'string' && listing.reason !== ''
        ? listing.reason
        : '无法读取 registry 版本列表'
      const check = { at, kind: 'registry', state: 'unknown', error: { kind: problem, message } }
      await recordCheck(profileDir, name, check)
      return check
    }
    const installedVersion = typeof listing.installed === 'string' ? listing.installed : installed
    const registry = typeof listing.registry === 'string' ? listing.registry : undefined
    const target = selectRegistryTarget(listing.versions, installedVersion)
    if (target === undefined) {
      const check = {
        at, kind: 'registry', state: 'current',
        latest: installedVersion,
        latestAt: null,
        ...(registry === undefined ? {} : { registry }),
      }
      await recordCheck(profileDir, name, check)
      return check
    }
    const check = {
      at, kind: 'registry', state: 'behind',
      latest: target.version,
      latestAt: typeof target.publishedAt === 'string' ? target.publishedAt : null,
      ...(registry === undefined ? {} : { registry }),
    }
    await recordCheck(profileDir, name, check)
    return check
  }

  /**
   * 检查一个包；同一包的并发请求共用一个探测。
   * @param {string} name 包名。
   * @param {{ force?: boolean }} [options] force 为真时忽略缓存。
   * @returns {Promise<any>} 视图（含 check）。
   */
  const check = async (name, opts = {}) => {
    if (ownPackage !== undefined && name === ownPackage) return checkOwn(opts)
    const { bundle, source, view, kind } = await describe(name)
    if (bundle === undefined) return { package: name, applicable: false, error: { code: 'NOT_FOUND', message: '没有这个包' } }
    if (view?.applicable !== true || kind === undefined) return view
    if (kind === 'git' && source === undefined) return view
    // 缓存还新鲜就复用；但「记了上游 commit 却没试过读提交时间」的老状态要补抓一次。
    const fresh = view.check?.at !== null
      && Date.now() - Date.parse(view.check.at) < config.cacheTtlMs
      // 视图已经标了 stale（例如结论与当前已装版本对不上），就不能再用缓存。
      && view.check?.stale !== true
      && (Object.hasOwn(view.check ?? {}, 'latestAt') || typeof view.check?.latest !== 'string')
    if (fresh && opts.force !== true) return view
    let pending = inflightChecks.get(name)
    if (pending === undefined) {
      pending = (kind === 'registry' ? checkRegistry(name, view) : checkOne(name, source, view))
        .finally(() => inflightChecks.delete(name))
      inflightChecks.set(name, pending)
    }
    const check = await pending
    return { ...view, check }
  }

  /**
   * 全部受管包的现状：实时行 + 正在/刚刚更新过的粘性行。
   * @param {{ probe?: boolean }} [opts] probe 为真时对过期缓存触发探测。
   * @returns {Promise<any[]>} 视图数组。
   */
  const list = async (opts = {}) => {
    const bundles = await manager.listBundles()
    const text = await lockText()
    const state = await readState(profileDir)
    const views = []
    for (const bundle of bundles) {
      // 本工具自身走页首自更新条，不进入下方更新列表，也不进入「其他插件」。
      if (ownPackage !== undefined && bundle.name === ownPackage) continue
      const kind = kindOf(bundle)
      if (kind === undefined) continue
      const view = toView(bundle, kind === 'registry' ? '' : text, state.packages[bundle.name], { cacheTtlMs: config.cacheTtlMs })
      views.push(opts.probe === true ? await check(bundle.name) : view)
    }
    return mergeSticky(views, runner.entries())
  }

  /**
   * 不由本页管理的 profile 插件（link:、tarball、不能直接更新的 registry 包等）：
   * 只列出来（名称/版本/来源类别），不探测、不给操作。
   * 放在 Git 列表下方，解决「这一页到底只看见 Git 插件」的观感问题。
   * 本工具自己不列（它通常是 link: 装的，列出来只是噪音）。
   * @returns {Promise<any[]>} 视图数组（按包名排序）。
   */
  const others = async () => {
    const bundles = await manager.listBundles()
    return bundles
      .filter(bundle => listedByProfile(bundle)
        && (ownPackage === undefined || bundle.name !== ownPackage)
        && kindOf(bundle) === undefined)
      .map(toOtherView)
      .sort((left, right) => left.package.localeCompare(right.package))
  }

  /**
   * 最近一条自身任务；运行中或刚结束的才返回，供页首条显示进度/结论。
   * @returns {any | undefined} 任务摘要。
   */
  const lastSelfJob = () => {
    const job = runner.entries().filter(entry => entry.packageName === ownPackage).at(-1)
    if (job === undefined) return undefined
    const running = job.status === 'running' || job.status === 'cancelling'
    if (!running) {
      const finishedAt = typeof job.finishedAt === 'string' ? Date.parse(job.finishedAt) : Number.NaN
      if (!Number.isFinite(finishedAt) || Date.now() - finishedAt > STICKY_KEEP_MS) return undefined
    }
    return summarizeJob(job)
  }

  /**
   * 向上游探测自身 link 克隆并落状态。
   * @param {any} detected detectSelf() 的结果（mode 必须为 link）。
   * @returns {Promise<any>} 检查结果。
   */
  const recordSelfCheck = async detected => {
    const at = new Date().toISOString()
    const info = detected.info ?? {}
    const entry = (await readState(profileDir)).packages[ownPackage] ?? {}
    const ref = config.trackedRefs?.[ownPackage] ?? (typeof info.branch === 'string' && info.branch !== '' ? info.branch : 'HEAD')
    let check
    if (info.detached === true) {
      check = { at, kind: 'git', state: 'unknown', error: { kind: 'detached', message: detected.problem ?? '当前处于分离 HEAD，无法确定跟踪分支' } }
    } else if (typeof info.remote !== 'string' || info.remote === '') {
      check = { at, kind: 'git', state: 'unknown', error: { kind: 'no-remote', message: detected.problem ?? '本地克隆没有配置远端' } }
    } else {
      const result = await probeSelf({
        dir: detected.dir, git: config.gitCommand, remote: info.remote, ref, timeoutMs: config.probeTimeoutMs,
      })
      if (result.ok === true) {
        const previous = entry.lastCheck
        let latestAt = null
        if (previous !== null && typeof previous === 'object'
          && typeof previous.latest === 'string' && previous.latest.toLowerCase() === result.commit.toLowerCase()
          && Object.hasOwn(previous, 'latestAt')) {
          latestAt = typeof previous.latestAt === 'string' ? previous.latestAt : null
        } else if (typeof info.remoteUrl === 'string' && info.remoteUrl !== '') {
          const parsed = parseGitSource(info.remoteUrl)
          if (parsed !== undefined) {
            try {
              latestAt = await commitTime(parsed, {
                commit: result.commit, ref: result.ref ?? ref, cwd: profileDir,
                timeoutMs: config.probeTimeoutMs, command: config.gitCommand,
              }) ?? null
            } catch {
              latestAt = null
            }
          }
        }
        const head = typeof info.head === 'string' ? info.head.toLowerCase() : ''
        check = {
          at, kind: 'git',
          state: head === result.commit.toLowerCase() ? 'current' : 'behind',
          latest: result.commit,
          latestAt,
          ref: result.ref ?? ref,
        }
      } else {
        check = { at, kind: 'git', state: 'unknown', error: { kind: result.kind, message: result.message } }
      }
    }
    await recordCheck(profileDir, ownPackage, check)
    return check
  }

  /**
   * 检查「本工具」：link 克隆走本地上游探测；其它安装方式只返回页首视图。
   * @param {{ force?: boolean }} [opts] 检查参数。
   * @returns {Promise<any>} 自身视图。
   */
  const checkOwn = async opts => {
    const detected = await detectSelf(true)
    if (detected?.mode !== 'link') {
      const view = await selfView()
      return view ?? { package: ownPackage, applicable: false, error: { code: 'NOT_FOUND', message: '没有这个包' } }
    }
    const view = await selfView()
    const fresh = typeof view?.check?.at === 'string'
      && Date.now() - Date.parse(view.check.at) < config.cacheTtlMs
      && view.check?.stale !== true
      && (Object.hasOwn(view.check ?? {}, 'latestAt') || typeof view.check?.latest !== 'string')
    if (fresh && opts.force !== true) return view
    let pending = inflightChecks.get(ownPackage)
    if (pending === undefined) {
      pending = recordSelfCheck(detected).finally(() => inflightChecks.delete(ownPackage))
      inflightChecks.set(ownPackage, pending)
    }
    await pending
    invalidateSelf()
    return await selfView()
  }

  /**
   * 「本工具」页首视图：link 克隆给完整自更新信息；Git/registry/link-nogit 只给安装方式。
   * @returns {Promise<any | undefined>} 视图；未安装时 undefined。
   */
  const selfView = async () => {
    if (ownPackage === undefined) return undefined
    const detected = await detectSelf()
    if (detected === undefined) return undefined
    if (detected.mode === 'link') {
      const state = await readState(profileDir)
      const entry = state.packages[ownPackage] ?? {}
      const view = toSelfLinkView(detected.bundle, detected.info, entry, { cacheTtlMs: config.cacheTtlMs })
      if (detected.problem !== undefined && view.selfLink.problem === undefined) view.selfLink.problem = detected.problem
      view.codeChanged = typeof detected.info?.head === 'string' && selfBootHead !== undefined
        ? detected.info.head.toLowerCase() !== selfBootHead.toLowerCase()
        : false
      const job = lastSelfJob()
      if (job !== undefined) view.job = job
      if (selfNotice !== undefined) view.notice = selfNotice
      return view
    }
    if (detected.mode === 'error') {
      return {
        package: ownPackage, mode: 'other', self: true, enabled: true,
        installed: {}, problem: detected.message,
        ...(selfNotice === undefined ? {} : { notice: selfNotice }),
      }
    }
    const view = toSelfOtherView(detected.bundle, detected.mode, {
      ...(detected.dir === undefined ? {} : { dir: detected.dir }),
      ...(detected.problem === undefined ? {} : { problem: detected.problem }),
    })
    if (selfNotice !== undefined) view.notice = selfNotice
    return view
  }

  /**
   * 启动时对账自更新标记（见 lib/link-git.js 的 writeSelfMarker）。
   * 中断后根据当前 HEAD 判断：已完成未收尾 / 未开始 / 异常需人工。
   * @returns {Promise<void>} 完成。
   */
  async function reconcileSelfMarker() {
    const marker = await readSelfMarker(profileDir)
    if (marker === undefined) return
    const from = typeof marker.from === 'string' ? marker.from.toLowerCase() : undefined
    const to = typeof marker.to === 'string' ? marker.to.toLowerCase() : undefined
    if (from === undefined || to === undefined) {
      await clearSelfMarker(profileDir)
      return
    }
    const detected = await detectSelf(true)
    if (detected?.mode !== 'link') return
    const head = typeof detected.info?.head === 'string' ? detected.info.head.toLowerCase() : undefined
    if (head === to) {
      // 快进已发生但上次进程没来得及收尾：先确认工作区仍是完整的本包，再补记成功；
      // 工作区被中断写坏时不静默当成功，给出人工恢复指引。
      const treeOk = await verifyWorkingTree(detected.dir, ownPackage)
      if (!treeOk.ok) {
        selfNotice = {
          code: 'manual-recovery',
          message: `上次自更新中断，工作区校验未通过（${treeOk.problems.join('；')}）；请检查后执行 git -C ${detected.dir} reset --hard ${from}`,
        }
        return
      }
      const state = await readState(profileDir)
      const entry = state.packages[ownPackage] ?? {}
      const at = new Date().toISOString()
      await recordUpdate(profileDir, ownPackage, {
        at, kind: 'git',
        from: { commit: from },
        to: { commit: to, version: detected.bundle.version },
        spec: `link:${detected.dir}`,
        verified: true,
        application: 'restart-required',
        restartReason: 'self-link',
      })
      await recordCheck(profileDir, ownPackage, {
        at, kind: 'git', state: 'current', latest: to,
        latestAt: typeof entry.lastCheck?.latestAt === 'string' ? entry.lastCheck.latestAt : null,
        ref: typeof entry.lastCheck?.ref === 'string' ? entry.lastCheck.ref : (detected.info?.branch ?? 'HEAD'),
      })
      if (marker.bootId === bootId) {
        await recordRestartPending(profileDir, ownPackage, {
          commit: to, kind: 'git', at, bootId, reason: 'self-link',
        })
      }
      await clearSelfMarker(profileDir)
      selfNotice = { code: 'recovered', message: `上次自更新已完成（${to.slice(0, 7)}），已补记状态` }
    } else if (head === from) {
      await clearSelfMarker(profileDir)
      selfNotice = { code: 'interrupted', message: '上次自更新未完成（本地 HEAD 没有变化）' }
    } else {
      selfNotice = {
        code: 'manual-recovery',
        message: `上次自更新中断，工作区状态异常；请检查后执行 git -C ${detected.dir} reset --hard ${from}`,
      }
    }
  }

  /**
   * 更新「本工具」自身：只操作本地 link Git 克隆，绝不调用宿主 remove/install。
   * @param {any} detected detectSelf() 的结果。
   * @param {{ expectedCommit?: string, targetCommit?: string, force?: boolean }} opts 客户端上报值。
   * @returns {Promise<any>} 任务视图。
   */
  const updateSelf = async (detected, opts = {}) => {
    if (runner.activeJobs().some(job => job.packageName === ownPackage)) {
      const error = new Error('这个插件已经有一个更新任务在运行')
      error.code = 'JOB_RUNNING'
      throw error
    }
    const info = detected.info ?? {}
    const installedCommit = typeof info.head === 'string' ? info.head : ''
    if (installedCommit === '') {
      const error = new Error('读不到已安装的 commit，无法安全更新')
      error.code = 'UNKNOWN_INSTALLED_COMMIT'
      throw error
    }
    if (info.detached === true) {
      const error = new Error('当前处于分离 HEAD，无法确定跟踪分支')
      error.code = 'DETACHED_HEAD'
      throw error
    }
    if (typeof info.remote !== 'string' || info.remote === '') {
      const error = new Error('本地克隆没有配置远端（origin）')
      error.code = 'NO_SELF_REMOTE'
      throw error
    }
    if (detected.problem !== undefined) {
      const error = new Error(detected.problem)
      error.code = 'SELF_NOT_READY'
      throw error
    }
    if (typeof opts.expectedCommit === 'string' && opts.expectedCommit !== ''
      && opts.expectedCommit.toLowerCase() !== installedCommit.toLowerCase()) {
      const error = new Error('已安装的版本已经变化，请重新检查后再更新')
      error.code = 'STALE_VIEW'
      throw error
    }
    if (info.dirty === true) {
      const error = new Error('工作区有未提交的改动，不能自更新（请先提交或清理）')
      error.code = 'DIRTY_WORKTREE'
      throw error
    }
    const confirmed = typeof opts.targetCommit === 'string' && /^[0-9a-f]{40}$/i.test(opts.targetCommit)
      ? opts.targetCommit.toLowerCase()
      : undefined
    if (confirmed !== undefined && confirmed === installedCommit.toLowerCase()) {
      const error = new Error('已经是最新 commit')
      error.code = 'ALREADY_LATEST'
      throw error
    }
    let checked
    if (confirmed === undefined) {
      checked = await check(ownPackage, { force: opts.force === true })
      if (checked?.check?.state === 'unknown') {
        const error = new Error(`检查上游失败：${checked.check?.error?.message ?? '未知原因'}`)
        error.code = 'CHECK_FAILED'
        throw error
      }
      if (checked?.check?.state === 'current') {
        const error = new Error('已经是最新 commit')
        error.code = 'ALREADY_LATEST'
        throw error
      }
    }
    const targetCommit = confirmed ?? checked?.check?.latest
    if (typeof targetCommit !== 'string' || !/^[0-9a-f]{40}$/i.test(targetCommit)) {
      const error = new Error('读不到可更新的目标 commit')
      error.code = 'CHECK_FAILED'
      throw error
    }
    const ref = config.trackedRefs?.[ownPackage] ?? info.branch
    const remote = info.remote
    const previous = { version: detected.bundle.version, commit: installedCommit }
    const snapshot = await selfView()
    const job = runner.start(ownPackage, async ({ onStep, log, signal }) => {
      const result = await updateSelfCloneImpl({
        git: config.gitCommand,
        dir: detected.dir,
        remote,
        ref,
        name: ownPackage,
        previous,
        target: targetCommit,
        profileDir,
        bootId,
        timeoutMs: config.probeTimeoutMs,
        signal,
        log,
        onStep,
      })
      invalidateSelf()
      const at = new Date().toISOString()
      if (result.verified === true) {
        await recordCheck(profileDir, ownPackage, {
          at, kind: 'git', state: 'current', latest: targetCommit,
          latestAt: checked?.check?.latestAt ?? snapshot?.check?.latestAt ?? null,
          ref: checked?.check?.ref ?? ref ?? info.branch ?? 'HEAD',
        })
        await clearSelfMarker(profileDir).catch(() => {})
      }
      await recordUpdate(profileDir, ownPackage, {
        at, kind: 'git',
        from: previous,
        to: { commit: targetCommit, version: result.to?.version },
        spec: result.spec ?? `link:${detected.dir}`,
        verified: result.verified,
        application: result.application,
        ...(result.restartReason === undefined ? {} : { restartReason: result.restartReason }),
        error: result.error,
        restore: result.restore === undefined ? undefined : { spec: result.restore.spec, application: result.restore.result?.application },
      })
      if (result.verified === true && result.application === 'restart-required') {
        await recordRestartPending(profileDir, ownPackage, {
          commit: targetCommit, kind: 'git', at, bootId,
          ...(result.restartReason === undefined ? {} : { reason: result.restartReason }),
        })
        log('warn', '代码已在磁盘更新，重启 DSH 后生效')
      } else if (result.verified === true) {
        await clearRestartPending(profileDir, ownPackage)
      } else if (result.restore !== undefined) {
        log('warn', `已回滚：${result.restore.spec}`)
      }
      if (result.verified !== true) logger?.warn?.(`[git-updates] 自更新失败：${result.error?.message ?? '未知原因'}`)
      return result
    }, { snapshot, maxConcurrent: config.maxConcurrentUpdates, steps: SELF_STEPS, hostManaged: false })
    return { jobId: job.id, package: ownPackage, targetCommit, job: summarizeJob(job) }
  }

  /**
   * 把 registry 插件装回旧版本（校验失败时用）。
   * @param {{ manager: any, name: string, version: string, enabled: boolean,
   *   log?: (level: 'info'|'warn'|'error', message: string) => void }} options 参数。
   * @returns {Promise<{ spec: string, result: any }>} 回滚结果。
   */
  const restoreRegistry = async ({ manager, name, version, enabled, log }) => {
    const spec = `${name}@${version}`
    try {
      const removed = await manager.removeBundle(name)
      if (removed?.application === 'failed' || removed?.application === 'cancelled') {
        log?.('error', `回滚卸载失败：${String(removed?.error?.diagnostic ?? removed?.application)}`)
        return { spec, result: removed }
      }
      const result = await manager.installBundle(spec, { enabled })
      log?.('warn', `已回滚到 ${spec}`)
      return { spec, result }
    } catch (error) {
      log?.('error', `回滚失败：${String(error?.message ?? error)}`)
      return {
        spec,
        result: {
          changed: false, application: 'failed', stage: 'install', target: spec,
          error: { code: 'RESTORE_FAILED', diagnostic: String(error?.message ?? error) },
        },
      }
    }
  }

  /**
   * 更新一个 registry 插件：版本列表与目标校验、卸载/安装/回滚都委托给宿主
   * `updateBundle`，本插件只负责进度、额外校验与状态落盘。
   * @param {{ name: string, bundle: any, view: any,
   *   opts: { expectedVersion?: string, targetVersion?: string, force?: boolean } }} input 参数。
   * @returns {Promise<any>} 任务视图（jobId、package、targetVersion）。
   */
  const updateRegistry = async ({ name, bundle, view, opts }) => {
    const installedVersion = typeof view.installed?.version === 'string' && view.installed.version !== ''
      ? view.installed.version
      : undefined
    if (installedVersion === undefined) {
      const error = new Error('读不到已安装的版本，无法安全更新（可先在插件管理器里重装一次该插件）')
      error.code = 'UNKNOWN_INSTALLED_VERSION'
      throw error
    }
    if (typeof opts.expectedVersion === 'string' && opts.expectedVersion !== '' && opts.expectedVersion !== installedVersion) {
      const error = new Error('已安装的版本已经变化，请重新检查后再更新')
      error.code = 'STALE_VIEW'
      throw error
    }
    const confirmed = typeof opts.targetVersion === 'string' && opts.targetVersion.trim() !== ''
      ? opts.targetVersion.trim()
      : undefined
    if (confirmed !== undefined && confirmed === installedVersion) {
      const error = new Error('已经是最新版本')
      error.code = 'ALREADY_LATEST'
      throw error
    }
    // 没带目标（脚本调用/老客户端）先按缓存规则检查一次；
    // 带了就直接用确认过的目标版本，避免点确认后再盲等一次 registry 查询。
    let checked
    if (confirmed === undefined) {
      checked = await check(name, { force: opts.force === true })
      if (checked.check?.state === 'unknown') {
        const error = new Error(`检查 registry 失败：${checked.check?.error?.message ?? '未知原因'}`)
        error.code = 'CHECK_FAILED'
        throw error
      }
      if (checked.check.state === 'current') {
        const error = new Error('已经是最新版本')
        error.code = 'ALREADY_LATEST'
        throw error
      }
    }
    const targetVersion = confirmed ?? checked.check.latest
    if (typeof targetVersion !== 'string' || targetVersion === '') {
      const error = new Error('读不到可更新的目标版本')
      error.code = 'CHECK_FAILED'
      throw error
    }
    const registry = checked?.check?.registry ?? view.check?.registry
    const previous = { version: installedVersion }
    const snapshot = { ...view }
    const job = runner.start(name, async ({ requestId, onStep, log, signal }) => {
      onStep('checking', `已确认目标版本 ${targetVersion}`)
      let outcome
      try {
        outcome = await manager.updateBundle(name, targetVersion, {
          ...(typeof registry === 'string' ? { registry } : {}),
          requestId,
        })
      } catch (error) {
        outcome = {
          from: installedVersion,
          to: targetVersion,
          step: 'check',
          result: {
            changed: false, application: 'failed', stage: 'install', target: name,
            error: { code: 'UPDATE_FAILED', diagnostic: String(error?.message ?? error) },
          },
        }
        log('error', `更新抛错：${String(error?.message ?? error)}`)
      }
      const installResult = outcome?.result
      const installedOk = outcome?.step === 'install'
        && (installResult?.application === 'applied' || installResult?.application === 'restart-required')
      let result
      if (installedOk) {
        onStep('verifying', '正在校验安装结果')
        const verified = await verifyRegistryInstall(profileDir, name, targetVersion)
        log(verified.ok ? 'info' : 'warn', verified.ok
          ? `校验通过（${verified.version ?? targetVersion}）`
          : `校验未通过：${verified.problems.join('；')}`)
        if (verified.ok) {
          result = {
            from: previous, to: { version: targetVersion },
            spec: `${name}@${targetVersion}`,
            verified: true,
            application: installResult.application,
            ...(installResult.restartReason === undefined ? {} : { restartReason: installResult.restartReason }),
          }
        } else {
          const restore = await restoreRegistry({ manager, name, version: installedVersion, enabled: bundle.enabled === true, log })
          result = {
            from: previous, to: { version: targetVersion },
            spec: `${name}@${targetVersion}`,
            verified: false,
            application: installResult.application,
            error: { code: 'VERIFY_FAILED', message: verified.problems.join('；') },
            restore,
          }
        }
      } else {
        const cancelled = installResult?.error?.code === 'cancelled' || signal.aborted === true
        const restored = outcome?.restore
        if (restored !== undefined) {
          log('warn', `宿主已回滚到 ${name}@${installedVersion}`)
        }
        result = {
          from: previous, to: { version: targetVersion },
          spec: `${name}@${targetVersion}`,
          verified: false,
          application: installResult?.application,
          error: {
            code: cancelled ? 'CANCELLED' : 'INSTALL_FAILED',
            message: installResult?.error?.diagnostic ?? installResult?.error?.code ?? '更新失败',
          },
          ...(restored === undefined
            ? {}
            : { restore: { spec: `${name}@${installedVersion}`, result: restored } }),
        }
      }
      if (result.verified === true) {
        await recordCheck(profileDir, name, {
          at: new Date().toISOString(),
          kind: 'registry',
          state: 'current',
          latest: targetVersion,
          latestAt: checked?.check?.latestAt ?? view.check?.latestAt ?? null,
          ...(typeof registry === 'string' ? { registry } : {}),
        })
      }
      const at = new Date().toISOString()
      await recordUpdate(profileDir, name, {
        at,
        kind: 'registry',
        from: previous,
        to: { version: targetVersion },
        spec: result.spec,
        verified: result.verified,
        application: result.application,
        ...(result.restartReason === undefined ? {} : { restartReason: result.restartReason }),
        error: result.error,
        restore: result.restore === undefined
          ? undefined
          : { spec: result.restore.spec, application: result.restore.result?.application },
      })
      // 只有装完且宿主明说要重启，才留下「待重启」；否则清掉本包可能残留的旧标记。
      if (result.verified === true && result.application === 'restart-required') {
        await recordRestartPending(profileDir, name, {
          version: targetVersion,
          kind: 'registry',
          at,
          bootId,
          ...(result.restartReason === undefined ? {} : { reason: result.restartReason }),
        })
        log('warn', '安装完成，重启 DSH 后生效')
      } else if (result.verified === true) {
        await clearRestartPending(profileDir, name)
      } else if (result.restore !== undefined) {
        log('warn', `已回滚：${result.restore.spec}`)
      }
      if (result.verified !== true) logger?.warn?.(`[git-updates] ${name} 更新失败：${result.error?.message ?? '未知原因'}`)
      return result
    }, { snapshot, maxConcurrent: config.maxConcurrentUpdates })
    return { jobId: job.id, package: name, targetVersion, job: summarizeJob(job) }
  }

  /**
   * 更新一个受管插件：Git 来源自己编排「卸载 → 安装 → 校验 → 回滚」，
   * registry 来源委托宿主 `updateBundle`。
   * Git 客户端确认框里已经看过目标 commit；没带目标才在任务里探测一次。
   * @param {string} name 包名。
   * @param {{ expectedCommit?: string, targetCommit?: string, expectedVersion?: string, targetVersion?: string,
   *   force?: boolean }} [opts] 客户端上报的已装/目标标识。
   * @returns {Promise<any>} 任务视图（jobId、package、targetCommit 或 targetVersion）。
   */
  const update = async (name, opts = {}) => {
    if (ownPackage !== undefined && name === ownPackage) {
      const detected = await detectSelf(true)
      if (detected?.mode === 'link') return updateSelf(detected, opts)
      const error = new Error('当前安装方式不能在本页自更新本工具，请按页首提示切换为本地 link 克隆，或到插件页处理')
      error.code = 'SELF_UPDATE'
      throw error
    }
    // 同一个包正在更新时先拦住：它此刻可能已被卸载，describe() 会误报 NOT_MANAGED。
    if (runner.activeJobs().some(job => job.packageName === name)) {
      const error = new Error('这个插件已经有一个更新任务在运行')
      error.code = 'JOB_RUNNING'
      throw error
    }
    const { bundle, source, view, entry, kind } = await describe(name)
    if (bundle === undefined || kind === undefined || view?.applicable !== true) {
      const error = new Error(`${name} 不是本插件管理的插件依赖`)
      error.code = 'NOT_MANAGED'
      throw error
    }
    if (kind === 'registry') return updateRegistry({ name, bundle, view, opts })
    if (source === undefined) {
      const error = new Error(`${name} 不是本插件管理的 Git 依赖`)
      error.code = 'NOT_MANAGED'
      throw error
    }
    const installedCommit = view.installed.commit
    if (typeof installedCommit !== 'string' || installedCommit === '') {
      const error = new Error('读不到已安装的 commit，无法安全更新（可先在插件管理器里重装一次该插件）')
      error.code = 'UNKNOWN_INSTALLED_COMMIT'
      throw error
    }
    if (typeof opts.expectedCommit === 'string' && opts.expectedCommit !== '' && opts.expectedCommit !== installedCommit) {
      const error = new Error('已安装的版本已经变化，请重新检查后再更新')
      error.code = 'STALE_VIEW'
      throw error
    }
    const confirmed = typeof opts.targetCommit === 'string' && /^[0-9a-f]{40}$/i.test(opts.targetCommit)
      ? opts.targetCommit.toLowerCase()
      : undefined
    if (confirmed !== undefined && confirmed === installedCommit.toLowerCase()) {
      const error = new Error('已经是最新 commit')
      error.code = 'ALREADY_LATEST'
      throw error
    }
    // 没带目标（脚本调用/老客户端）先按缓存规则检查一次；带了就直接装，
    // 免得「点确认」之后先盲等一次最长 15s 的探测。
    let checked
    if (confirmed === undefined) {
      checked = await check(name, { force: opts.force === true })
      if (checked.check?.state === 'unknown') {
        const error = new Error(`检查上游失败：${checked.check?.error?.message ?? '未知原因'}`)
        error.code = 'CHECK_FAILED'
        throw error
      }
      if (checked.check.state === 'current') {
        const error = new Error('已经是最新 commit')
        error.code = 'ALREADY_LATEST'
        throw error
      }
    }
    const targetCommit = confirmed ?? checked.check.latest
    // 私有仓库直接用 SSH 地址安装：锁文件是 git+ssh、或任何一次探测/更新确认过
    // 只能走 SSH（存在状态里的 `transport`）。不依赖 pnpm 的 HTTPS 自动回退，
    // 也就不再走那条会向人要用户名/密码的 HTTPS 路径。
    const ssh = view.installed.transport === 'ssh'
      || view.check?.transport === 'ssh'
      || entry?.transport === 'ssh'
      || checked?.check?.transport === 'ssh'
    const previous = { version: view.installed.version, commit: installedCommit }
    const snapshot = { ...view }
    const job = runner.start(name, async ({ requestId, onStep, log, signal }) => {
      onStep('checking', `已确认目标 ${targetCommit.slice(0, 7)}`)
      onStep('removing', `正在卸载 ${name}`)
      const result = await runUpdate({
        manager,
        profileDir,
        name,
        source,
        enabled: bundle.enabled === true,
        previous,
        targetCommit,
        pinCommits: config.pinCommits,
        ssh,
        requestId,
        signal,
        onStep,
        onLog: log,
      })
      // 安装/回滚都可能改写锁文件；下一次读列表必须看到新内容。
      lockCache = undefined
      if (result.verified === true) {
        await recordCheck(profileDir, name, {
          at: new Date().toISOString(),
          kind: 'git',
          state: 'current',
          latest: targetCommit,
          // 装成功后把「这个仓库只能走 SSH」留成粘性记录，下次别再试 HTTPS。
          transport: checked?.check?.transport ?? (ssh ? 'ssh' : undefined),
          ref: checked?.check?.ref ?? source.ref ?? 'HEAD',
        })
      }
      const at = new Date().toISOString()
      await recordUpdate(profileDir, name, {
        at,
        kind: 'git',
        from: previous,
        to: { commit: targetCommit, version: result.to?.version },
        spec: result.spec,
        verified: result.verified,
        application: result.application,
        ...(result.restartReason === undefined ? {} : { restartReason: result.restartReason }),
        error: result.error,
        restore: result.restore === undefined ? undefined : { spec: result.restore.spec, application: result.restore.result?.application },
      })
      // 只有装完且宿主明说要重启，才留下「待重启」；否则清掉本包可能残留的旧标记。
      if (result.verified === true && result.application === 'restart-required') {
        await recordRestartPending(profileDir, name, {
          commit: targetCommit,
          kind: 'git',
          at,
          bootId,
          ...(result.restartReason === undefined ? {} : { reason: result.restartReason }),
        })
        log('warn', '安装完成，重启 DSH 后生效')
      } else if (result.verified === true) {
        await clearRestartPending(profileDir, name)
      } else if (result.restore !== undefined) {
        log('warn', `已回滚：${result.restore.spec}`)
      }
      if (result.verified !== true) logger?.warn?.(`[git-updates] ${name} 更新失败：${result.error?.message ?? '未知原因'}`)
      return result
    }, { snapshot, maxConcurrent: config.maxConcurrentUpdates })
    return { jobId: job.id, package: name, targetCommit, job: summarizeJob(job) }
  }

  /**
   * 后台巡检：把所有受管插件（Git + registry）顺序查一遍（有更新任务在跑时跳过）。
   * 默认关闭；profile 里显式配置 backgroundCheckMs 才启用。
   * @returns {Promise<{ skipped: boolean, checked: number, behind: number, failed: number }>} 巡检结果。
   */
  let sweeping = false
  const sweep = async () => {
    if (runner.runningCount() > 0) return { skipped: true, checked: 0, behind: 0, failed: 0 }
    if (sweeping) return { skipped: true, checked: 0, behind: 0, failed: 0 }
    sweeping = true
    const summary = { skipped: false, checked: 0, behind: 0, failed: 0 }
    try {
      for (const view of await list()) {
        if (runner.runningCount() > 0) break
        if (typeof view.source !== 'string' || view.sticky === true) continue
        try {
          const checked = await check(view.package, { force: true })
          summary.checked += 1
          if (checked.check?.state === 'behind') summary.behind += 1
        } catch {
          summary.failed += 1
        }
      }
    } finally {
      sweeping = false
    }
    logger?.info?.(`[git-updates] 后台巡检：检查 ${summary.checked} 个包，${summary.behind} 个有更新，${summary.failed} 个失败`)
    return summary
  }

  /**
   * 取任务状态。
   * @param {string} id 任务 id。
   * @returns {any} 任务视图或 undefined。
   */
  const job = id => {
    const found = runner.view(id)
    return found === undefined ? undefined : summarizeJob(found)
  }

  /**
   * 丢弃已完成任务的更新日志；运行中的任务保留。
   * @returns {{ cleared: number }} 被清理的任务数。
   */
  const clearLogs = () => ({ cleared: runner.clearLogs() })

  /**
   * 取消一个任务（真正停止交给宿主 cancelInstall）。只停指定的那个，
   * 不影响其它正在并行更新的插件。
   * @param {{ jobId?: string, package?: string }} [target] 任务 id；没给就按包名找运行中的任务。
   * @returns {{ cancelled: boolean }} 是否请求了取消。
   */
  const cancel = (target = {}) => {
    let job
    if (typeof target.jobId === 'string' && target.jobId !== '') {
      job = runner.view(target.jobId)
    } else if (typeof target.package === 'string' && target.package !== '') {
      job = runner.activeJobs().find(candidate => candidate.packageName === target.package)
    }
    if (job === undefined || (job.status !== 'running' && job.status !== 'cancelling')) {
      return { cancelled: false }
    }
    runner.cancel(job.id)
    if (job.hostManaged !== false) {
      Promise.resolve(manager.cancelInstall?.(job.requestId)).catch(() => {})
    }
    return { cancelled: true }
  }

  /**
   * 宿主流式日志：只收当前任务 requestId 的输出，按行追加。
   * @param {{ requestId?: string, stream?: string, text?: string }} chunk 安装日志块。
   * @returns {void}
   */
  const onInstallLog = chunk => {
    const requestId = chunk?.requestId
    if (typeof requestId !== 'string') return
    const text = typeof chunk?.text === 'string' ? chunk.text : ''
    const level = chunk?.stream === 'stderr' ? 'warn' : 'info'
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed !== '') runner.addLog(requestId, level, trimmed.slice(0, 500))
    }
  }

  /**
   * 宿主的安装阶段：写进任务日志，让「安装中」不是一句干等。
   * @param {{ requestId?: string, phase?: string, attempt?: { index?: number, total?: number } }} progress 阶段。
   * @returns {void}
   */
  const onInstallState = progress => {
    const requestId = progress?.requestId
    if (typeof requestId !== 'string') return
    const phase = INSTALL_PHASE_TEXT[progress.phase] ?? '正在安装'
    const attempt = progress.attempt
    const suffix = phase === INSTALL_PHASE_TEXT.installing && attempt !== undefined && attempt.total > 1
      ? `（源 ${String(attempt.index)}/${String(attempt.total)}）`
      : ''
    runner.addLog(requestId, 'info', `${phase}${suffix}`)
  }

  /**
   * 宿主的更新阶段（registry 走 host updateBundle 时）：removing/installing 推进任务步骤，
   * restoring 只在日志里说明（目标安装失败后宿主正在装回旧版本）。
   * @param {{ requestId?: string, step?: string }} progress 阶段。
   * @returns {void}
   */
  const onUpdateState = progress => {
    const requestId = progress?.requestId
    if (typeof requestId !== 'string') return
    const step = progress?.step
    if (step === 'restoring') {
      runner.addLog(requestId, 'warn', '正在回滚到更新前的版本')
      return
    }
    const message = HOST_UPDATE_STEP_TEXT[step]
    if (message !== undefined) runner.advance(requestId, step, message)
  }

  return {
    profileDir,
    config,
    bootId,
    ready,
    sweep,
    list,
    others,
    selfView,
    view: async name => (ownPackage !== undefined && name === ownPackage
      ? selfView()
      : (await describe(name)).view),
    check,
    update,
    job,
    cancel,
    clearLogs,
    activeJobs: () => runner.activeJobs().map(job => summarizeJob(job)),
    onInstallLog,
    onInstallState,
    onUpdateState,
  }
}

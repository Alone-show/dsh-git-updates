/**
 * 把 pluginManager.listBundles() 的条目和 pnpm-lock.yaml 的解析结果合成
 * 「详情页要显示的视图」。纯函数，不碰网络、不碰文件。
 */

import { parseGitSource } from './git-source.js'
import { readInstalledEntry } from './lockfile.js'

/**
 * 一个 bundle 是不是 profile 里装的普通第三方依赖（本页要列出的行）。
 *
 * 宿主自带的 official bundle、只读插件不算「用户装的插件」，两类列表都不放。
 * @param {any} bundle listBundles() 的条目。
 * @returns {boolean} 是否属于 profile 安装的第三方依赖。
 */
export function listedByProfile(bundle) {
  return bundle !== undefined
    && bundle !== null
    && bundle.installed === true
    && bundle.availability === 'profile'
    && bundle.official !== true
    && bundle.readOnlyReason === undefined
    && typeof bundle.name === 'string'
}

/**
 * 一个 bundle 是否归本插件管。
 * @param {any} bundle listBundles() 的条目。
 * @returns {boolean} 是否为 profile 里装的第三方 Git 依赖。
 */
export function managedByGit(bundle) {
  return listedByProfile(bundle) && typeof bundle.source === 'string'
}

/**
 * 一个 bundle 是不是 profile 里装的、可以由宿主更新到新版本的 npm registry 依赖。
 *
 * 判定只看宿主 `listBundles()` 给出的 `update: 'registry'`：它已经排除了官方包、
 * 不是以自身包名保存的 registry 别名、非 semver 版本、带插件管理权限的包等。
 * 旧宿主没有这个字段，registry 依赖会继续留在「其他插件」里。
 * @param {any} bundle listBundles() 的条目。
 * @returns {boolean} 是否可由本插件管理的 registry 依赖。
 */
export function managedByRegistry(bundle) {
  return listedByProfile(bundle) && bundle.update === 'registry'
}

/**
 * 一个 bundle 是否归本插件管（Git 来源或 registry 来源）。
 * @param {any} bundle listBundles() 的条目。
 * @returns {boolean} 是否归本插件管。
 */
export function managedBy(bundle) {
  return managedByGit(bundle) || managedByRegistry(bundle)
}

/**
 * 依赖来源的大类：给「非 Git 插件」的简单列表用，不解析仓库地址。
 * @param {unknown} source bundle.source。
 * @returns {'link' | 'tarball' | 'registry'} 来源类别。
 */
export function sourceKind(source) {
  if (typeof source === 'string') {
    if (/^(?:link|file):/i.test(source.trim())) return 'link'
    if (/\.(?:tgz|tar\.gz)(?:[#?].*)?$/i.test(source.trim())) return 'tarball'
  }
  return 'registry'
}

/**
 * 非 Git 插件的一行：只够「看得见装了哪些」，不给任何操作。
 * @param {any} bundle listBundles() 的条目。
 * @returns {{ package: string, title?: any, description?: any, version?: string, source?: string,
 *   kind: 'link' | 'tarball' | 'registry', enabled: boolean }} 视图。
 */
export function toOtherView(bundle) {
  return {
    package: bundle.name,
    title: bundle.meta?.title,
    description: bundle.meta?.description ?? bundle.description,
    version: bundle.version,
    source: bundle.source,
    kind: sourceKind(bundle.source),
    enabled: bundle.enabled === true,
  }
}

/**
 * 造一个视图。
 * @param {any} bundle listBundles() 的条目。
 * @param {string} lockText pnpm-lock.yaml 全文。
 * @param {any} [state] 本插件记录的状态条目。
 * @param {{ cacheTtlMs?: number }} [options] 检查结果的保鲜期，用来标 `check.stale`。
 * @returns {any} 视图；非 Git 来源时只有 `{ package, applicable: false }`。
 */
export function toView(bundle, lockText, state, options = {}) {
  const name = bundle.name
  const isGit = managedByGit(bundle) && parseGitSource(bundle.source) !== undefined
  const isRegistry = !isGit && managedByRegistry(bundle)
  if (!isGit && !isRegistry) {
    return { package: name, applicable: false, installed: { version: bundle.version } }
  }
  if (isRegistry) return toRegistryView(bundle, state, options)
  const source = parseGitSource(bundle.source)
  const entry = readInstalledEntry(lockText, name)
  const installedCommit = entry?.commit
  // 锁文件里的解析地址说明当时是怎么拉下来的：git+ssh 表示这个仓库只能走 SSH。
  const installedTransport = typeof entry?.versionValue === 'string' && /^git\+ssh:|^ssh:/i.test(entry.versionValue)
    ? 'ssh'
    : undefined
  // 这个仓库该怎么读：顶层记录（上一次探测/安装确认过）优先，其次上次检查的结果。
  // 私有仓库一旦确认要走 SSH 就一直是 SSH，不因为 pnpm 把 spec 归一成
  // `github:` 简写而退回 HTTPS（那条路要凭据，会向人要密码）。
  const knownTransport = typeof state?.transport === 'string' ? state.transport : undefined
  const lastCheck = recordForKind('git', state?.lastCheck)
  const lastUpdate = summarizeUpdate(recordForKind('git', state?.lastUpdate))
  const pendingRestart = summarizeRestart(recordForKind('git', state?.restartPending))
  const cacheTtlMs = typeof options.cacheTtlMs === 'number' ? options.cacheTtlMs : 0
  const stale = checkStale(lastCheck, cacheTtlMs, installedCommit)
  return {
    package: name,
    applicable: true,
    kind: 'git',
    // 显示文案原样给前端，由浏览器侧按当前语言解析（LocalizedText / 字符串）。
    title: bundle.meta?.title,
    description: bundle.meta?.description ?? bundle.description,
    source: bundle.source,
    host: source.host,
    repository: source.path,
    ref: source.ref ?? (typeof state?.trackedRef === 'string' ? state.trackedRef : undefined) ?? lastCheck?.ref ?? undefined,
    trackedRef: typeof state?.trackedRef === 'string' ? state.trackedRef : undefined,
    pinned: source.pinned,
    ...(knownTransport === undefined ? {} : { transport: knownTransport }),
    installed: {
      version: bundle.version,
      commit: installedCommit,
      ...(installedTransport === undefined ? {} : { transport: installedTransport }),
    },
    enabled: bundle.enabled === true,
    ...(lastUpdate === undefined ? {} : { lastUpdate }),
    ...(pendingRestart === undefined ? {} : { pendingRestart }),
    check: lastCheck === undefined
      ? { at: null, state: 'unknown', stale: false }
      : {
        at: lastCheck.at,
        kind: 'git',
        state: lastCheck.state,
        latest: lastCheck.latest,
        // 上游最新 commit 的提交时间；null = 试过但读不到（老状态文件里连字段都没有）。
        ...(Object.hasOwn(lastCheck, 'latestAt')
          ? { latestAt: typeof lastCheck.latestAt === 'string' ? lastCheck.latestAt : null }
          : {}),
        transport: lastCheck.transport ?? knownTransport,
        error: lastCheck.error,
        stale,
      },
  }
}

/**
 * 造一个 registry 行视图：已装版本来自宿主的 bundle 条目，检查结论来自状态文件。
 * @param {any} bundle listBundles() 的条目。
 * @param {any} [state] 本插件记录的状态条目。
 * @param {{ cacheTtlMs?: number }} [options] 检查结果的保鲜期。
 * @returns {any} 视图。
 */
function toRegistryView(bundle, state, options = {}) {
  const name = bundle.name
  const lastCheck = recordForKind('registry', state?.lastCheck)
  const lastUpdate = summarizeUpdate(recordForKind('registry', state?.lastUpdate))
  const pendingRestart = summarizeRestart(recordForKind('registry', state?.restartPending))
  const cacheTtlMs = typeof options.cacheTtlMs === 'number' ? options.cacheTtlMs : 0
  const stale = checkStale(lastCheck, cacheTtlMs, bundle.version)
  return {
    package: name,
    applicable: true,
    kind: 'registry',
    // 显示文案原样给前端，由浏览器侧按当前语言解析（LocalizedText / 字符串）。
    title: bundle.meta?.title,
    description: bundle.meta?.description ?? bundle.description,
    source: bundle.source,
    installed: { version: bundle.version },
    enabled: bundle.enabled === true,
    ...(lastUpdate === undefined ? {} : { lastUpdate }),
    ...(pendingRestart === undefined ? {} : { pendingRestart }),
    check: lastCheck === undefined
      ? { at: null, kind: 'registry', state: 'unknown', stale: false }
      : {
        at: lastCheck.at,
        kind: 'registry',
        state: lastCheck.state,
        latest: lastCheck.latest,
        ...(Object.hasOwn(lastCheck, 'latestAt')
          ? { latestAt: typeof lastCheck.latestAt === 'string' ? lastCheck.latestAt : null }
          : {}),
        ...(typeof lastCheck.registry === 'string' ? { registry: lastCheck.registry } : {}),
        error: lastCheck.error,
        stale,
      },
  }
}

/**
 * 取属于当前来源类型的旧记录。旧状态文件里没有 `kind` 的记录都来自 Git 时代。
 * @param {'git' | 'registry'} kind 当前行的来源类型。
 * @param {any} record 状态里的 lastCheck / lastUpdate / restartPending。
 * @returns {any | undefined} 匹配的记录。
 */
export function recordForKind(kind, record) {
  if (record === null || typeof record !== 'object') return undefined
  const recordKind = typeof record.kind === 'string' ? record.kind : 'git'
  return recordKind === kind ? record : undefined
}

/**
 * 上次检查是否该重查：过了保鲜期、结论与当前已装版本对不上，或者记了上游 commit
 * 却还没有它的提交时间。
 *
 * 最后一次是为了老状态文件（这个字段是后加的）：缓存还“新鲜”也重查一次，把时间补齐；
 * 补上之后同一个 commit 不会再抓，成本只有一次。结论对不上则是为了应对在别处
 * 升级/降级插件（宿主插件页、手工 pnpm）后缓存仍停在旧版本的情况，此时让页面
 * 重查一次，而不是继续显示过期的「已是最新 / 有更新」。
 * @param {{ at?: unknown, latest?: unknown, latestAt?: unknown } | undefined} lastCheck 上次检查的结果。
 * @param {number} cacheTtlMs 保鲜期（毫秒）；0 表示不判过期。
 * @param {unknown} installed 当前已装标识（Git 的 commit 或 registry 的版本号）。
 * @returns {boolean} 是否该重查。
 */
export function checkStale(lastCheck, cacheTtlMs, installed) {
  if (!Object.hasOwn(lastCheck ?? {}, 'latestAt') && typeof lastCheck?.latest === 'string') return true
  const latest = lastCheck?.latest
  const state = lastCheck?.state
  if ((state === 'current' || state === 'behind')
    && typeof latest === 'string' && typeof installed === 'string' && installed !== ''
    && (latest.toLowerCase() === installed.toLowerCase()) !== (state === 'current')) return true
  const at = lastCheck?.at
  if (typeof at !== 'string' || at === '' || cacheTtlMs <= 0) return false
  const parsed = Date.parse(at)
  if (!Number.isFinite(parsed)) return false
  return Date.now() - parsed >= cacheTtlMs
}

/**
 * 把状态文件里的上次更新收成视图里的一小块；形状不对就丢掉。
 * @param {any} lastUpdate 状态里的条目。
 * @returns {any | undefined} 摘要。
 */
export function summarizeUpdate(lastUpdate) {
  if (lastUpdate === null || typeof lastUpdate !== 'object') return undefined
  const from = lastUpdate.from !== null && typeof lastUpdate.from === 'object' ? lastUpdate.from : undefined
  const to = lastUpdate.to !== null && typeof lastUpdate.to === 'object' ? lastUpdate.to : undefined
  const error = lastUpdate.error !== null && typeof lastUpdate.error === 'object' ? lastUpdate.error : undefined
  return {
    at: lastUpdate.at,
    ...(typeof lastUpdate.kind === 'string' ? { kind: lastUpdate.kind } : {}),
    from: from === undefined ? undefined : { version: from.version, commit: from.commit },
    to: to === undefined ? undefined : { version: to.version, commit: to.commit },
    verified: lastUpdate.verified === true,
    application: lastUpdate.application,
    ...(typeof lastUpdate.restartReason === 'string' ? { restartReason: lastUpdate.restartReason } : {}),
    ...(error === undefined ? {} : { error: { code: error.code, message: error.message } }),
    ...(lastUpdate.restore === undefined ? {} : { restore: lastUpdate.restore }),
    ...(typeof lastUpdate.restartedAt === 'string' ? { restartedAt: lastUpdate.restartedAt } : {}),
  }
}

/**
 * 把状态文件里的待重启标记收成视图里的 `pendingRestart`；不暴露 bootId。
 * @param {any} restartPending 状态里的条目。
 * @returns {{ commit: string, at: string, reason?: string } | undefined} 摘要。
 */
export function summarizeRestart(restartPending) {
  if (restartPending === null || typeof restartPending !== 'object') return undefined
  const commit = typeof restartPending.commit === 'string' && restartPending.commit !== '' ? restartPending.commit : undefined
  const version = typeof restartPending.version === 'string' && restartPending.version !== '' ? restartPending.version : undefined
  if (commit === undefined && version === undefined) return undefined
  return {
    ...(commit === undefined ? {} : { commit }),
    ...(version === undefined ? {} : { version }),
    ...(typeof restartPending.kind === 'string' ? { kind: restartPending.kind } : {}),
    at: typeof restartPending.at === 'string' ? restartPending.at : new Date(0).toISOString(),
    ...(typeof restartPending.reason === 'string' ? { reason: restartPending.reason } : {}),
  }
}

/**
 * 比较已装 commit 与上游最新 commit，给出展示状态。
 * @param {string | undefined} installed 已装 commit。
 * @param {string} latest 上游 commit。
 * @returns {'current' | 'behind'} 状态。
 */
export function compareCommits(installed, latest) {
  if (installed === undefined || installed === null) return 'behind'
  return installed.toLowerCase() === latest.toLowerCase() ? 'current' : 'behind'
}


/**
 * 造「本工具」link 克隆的页首视图（不进入 packages 列表）。
 *
 * 结构与普通 Git 行一致，额外带 `mode: 'link'` 与 `selfLink` 本地信息；
 * 已装 commit 取本地 HEAD，不读锁文件。
 * @param {any} bundle listBundles() 的条目。
 * @param {{ dir: string, head?: string, branch?: string, detached?: boolean, dirty?: boolean,
 *   remote?: string, remoteUrl?: string, problem?: string }} info 本地工作区信息。
 * @param {any} [state] 状态文件里的条目。
 * @param {{ cacheTtlMs?: number }} [options] 检查结果保鲜期。
 * @returns {any} 视图。
 */
export function toSelfLinkView(bundle, info, state, options = {}) {
  const parsed = typeof info.remoteUrl === 'string' ? parseGitSource(info.remoteUrl) : undefined
  const lastCheck = recordForKind('git', state?.lastCheck)
  const lastUpdate = summarizeUpdate(recordForKind('git', state?.lastUpdate))
  const pendingRestart = summarizeRestart(recordForKind('git', state?.restartPending))
  const cacheTtlMs = typeof options.cacheTtlMs === 'number' ? options.cacheTtlMs : 0
  const installedCommit = info.head
  const stale = checkStale(lastCheck, cacheTtlMs, installedCommit)
  return {
    package: bundle.name,
    mode: 'link',
    self: true,
    kind: 'git',
    title: bundle.meta?.title,
    description: bundle.meta?.description ?? bundle.description,
    source: bundle.source,
    host: parsed?.host,
    repository: parsed?.path ?? info.remoteUrl ?? info.dir,
    ref: info.branch ?? lastCheck?.ref ?? 'HEAD',
    pinned: false,
    enabled: bundle.enabled === true,
    selfLink: {
      path: info.dir,
      ...(info.branch === undefined ? {} : { branch: info.branch }),
      detached: info.detached === true,
      dirty: info.dirty === true,
      ...(info.remote === undefined ? {} : { remote: info.remote }),
      ...(info.remoteUrl === undefined ? {} : { remoteUrl: info.remoteUrl }),
      ...(info.problem === undefined ? {} : { problem: info.problem }),
    },
    installed: {
      version: bundle.version,
      ...(installedCommit === undefined ? {} : { commit: installedCommit }),
    },
    ...(lastUpdate === undefined ? {} : { lastUpdate }),
    ...(pendingRestart === undefined ? {} : { pendingRestart }),
    check: lastCheck === undefined
      ? { at: null, kind: 'git', state: 'unknown', stale: false }
      : {
        at: lastCheck.at,
        kind: 'git',
        state: lastCheck.state,
        latest: lastCheck.latest,
        ...(Object.hasOwn(lastCheck, 'latestAt')
          ? { latestAt: typeof lastCheck.latestAt === 'string' ? lastCheck.latestAt : null }
          : {}),
        ...(typeof lastCheck.ref === 'string' ? { ref: lastCheck.ref } : {}),
        error: lastCheck.error,
        stale,
      },
  }
}

/**
 * 造非 link 安装的「本工具」页首视图：只给安装方式与版本，不提供页内操作。
 * @param {any} bundle listBundles() 的条目。
 * @param {'git' | 'registry' | 'link-nogit' | 'other'} mode 安装方式。
 * @param {{ dir?: string, problem?: string }} [extra] 额外本地信息。
 * @returns {any} 视图。
 */
export function toSelfOtherView(bundle, mode, extra = {}) {
  const source = typeof bundle.source === 'string' ? bundle.source : undefined
  const parsed = source === undefined ? undefined : parseGitSource(source)
  return {
    package: bundle.name,
    mode,
    self: true,
    ...(mode === 'git' || mode === 'link-nogit' ? { kind: 'git' } : {}),
    ...(mode === 'registry' ? { kind: 'registry' } : {}),
    title: bundle.meta?.title,
    description: bundle.meta?.description ?? bundle.description,
    ...(source === undefined ? {} : { source }),
    ...(parsed === undefined ? {} : { host: parsed.host, repository: parsed.path }),
    enabled: bundle.enabled === true,
    installed: { version: bundle.version },
    ...(extra.dir === undefined ? {} : { selfLink: { path: extra.dir } }),
    ...(extra.problem === undefined ? {} : { problem: extra.problem }),
  }
}

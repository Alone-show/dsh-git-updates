/**
 * npm registry 版本目标选择。
 *
 * 宿主的 `listVersions` 只返回比已装更新的版本（最新在前），但其中可能夹着
 * 预发布、已弃用、不兼容当前 DSH、或没有声明 `dsh.bundle` 的版本——这些都不能
 * 作为更新目标。这里挑出第一个真正可安装的版本。
 *
 * 纯函数，不引第三方依赖（bundle 以 link:/git 或 registry 安装时都保持零依赖）。
 */

/** 形如 1.2.3-rc.1 的预发布版本。 */
const PRERELEASE = /^\d+\.\d+\.\d+-/;

/**
 * 判断版本号是否带预发布后缀。
 * @param {unknown} version 版本号。
 * @returns {boolean} 是否预发布。
 */
export function isPrereleaseVersion(version) {
  return typeof version === 'string' && PRERELEASE.test(version)
}

/**
 * 从宿主给出的「更新版本列表」里选最新一个可安装的目标。
 *
 * 列表已经按版本从新到旧排好；有可用版本时返回第一个。默认跳过预发布，
 * 只有已装版本自己就是预发布（例如一直在用 rc）时才允许继续升预发布。
 * @param {readonly any[]} versions 宿主 `listVersions` 的 `versions`。
 * @param {unknown} installedVersion 已装版本。
 * @returns {{ version: string, publishedAt?: string } | undefined} 目标版本。
 */
export function selectRegistryTarget(versions, installedVersion) {
  if (!Array.isArray(versions)) return undefined
  const allowPrerelease = isPrereleaseVersion(installedVersion)
  for (const item of versions) {
    if (item === null || typeof item !== 'object') continue
    if (typeof item.version !== 'string' || item.version === '') continue
    if (typeof installedVersion === 'string' && item.version === installedVersion) continue
    if (item.bundle !== true) continue
    if (item.incompatible !== undefined && item.incompatible !== null) continue
    if (typeof item.deprecated === 'string' && item.deprecated !== '') continue
    const prerelease = typeof item.prerelease === 'boolean' ? item.prerelease : isPrereleaseVersion(item.version)
    if (prerelease && !allowPrerelease) continue
    return item
  }
  return undefined
}

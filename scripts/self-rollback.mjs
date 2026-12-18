#!/usr/bin/env node
/**
 * 自更新回滚兜底：当新版本代码导致插件无法加载、设置页打不开时，直接在终端运行。
 *
 * 不 import 插件模块（避免加载到已损坏的新代码），只用 Node 内置模块与本机 git：
 *   1. 从 profile 的 package.json 找到本工具（按本仓库 package.json 的包名）的 link: 目录；
 *   2. 从 `<profile>/.git-updates/state.json` 的 lastUpdate.from.commit（或 --sha）取旧 commit；
 *   3. 确认工作区干净后执行 `git reset --hard <旧 commit>` 并核对 HEAD。
 *
 * 用法：
 *   node scripts/self-rollback.mjs [--profile ~/.dsh/profiles/desktop] [--sha <40位sha>] [--dry-run]
 */

import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const FULL_COMMIT = /^[0-9a-f]{40}$/i

/**
 * 解析命令行参数。
 * @param {string[]} argv 参数（不含 node/脚本名）。
 * @returns {{ profile: string, sha?: string, dryRun: boolean }} 结果。
 */
function parseArgs(argv) {
  let profile = process.env.DSH_PROFILE_DIR ?? join(homedir(), '.dsh', 'profiles', 'desktop')
  let sha
  let dryRun = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--profile') {
      const value = argv[index + 1]
      if (value === undefined) throw new Error('--profile 需要目录参数')
      profile = value
      index += 1
    } else if (arg.startsWith('--profile=')) {
      profile = arg.slice('--profile='.length)
    } else if (arg === '--sha') {
      const value = argv[index + 1]
      if (value === undefined) throw new Error('--sha 需要 commit 参数')
      sha = value
      index += 1
    } else if (arg.startsWith('--sha=')) {
      sha = arg.slice('--sha='.length)
    } else if (arg === '--dry-run') {
      dryRun = true
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  return { profile, sha, dryRun }
}

/**
 * 展开 ~ 并解析绝对路径。
 * @param {string} value 路径。
 * @returns {string} 绝对路径。
 */
function expand(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return join(homedir(), value.slice(2))
  return resolve(value)
}

/**
 * 跑 git 并返回 stdout（失败抛出）。
 * @param {string[]} args git 参数。
 * @param {string} cwd 工作目录。
 * @returns {string} stdout。
 */
function git(args, cwd) {
  return execFileSync('git', ['-c', 'core.askPass=', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      LC_ALL: 'C',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
      SSH_ASKPASS_REQUIRE: 'never',
      GCM_INTERACTIVE: 'never',
    },
  }).trim()
}

/**
 * 主流程。
 * @returns {number} 退出码。
 */
function main() {
  const args = parseArgs(process.argv.slice(2))
  const profileDir = expand(args.profile)
  const scriptDir = dirname(fileURLToPath(import.meta.url))
  const repoManifest = JSON.parse(readFileSync(join(scriptDir, '..', 'package.json'), 'utf8'))
  const packageName = repoManifest.name
  if (typeof packageName !== 'string' || packageName === '') throw new Error('读不到本工具包名')

  const profileManifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
  const spec = profileManifest?.dependencies?.[packageName]
  if (typeof spec !== 'string' || !/^link:/i.test(spec.trim())) {
    throw new Error(`${packageName} 在 ${profileDir} 里不是 link: 安装（当前：${String(spec)}），无法按 link 克隆回滚`)
  }
  const rawDir = spec.trim().replace(/^link:/i, '').trim()
  const dir = realpathSync(isAbsolute(rawDir) ? rawDir : resolve(profileDir, rawDir))

  let target = args.sha
  if (target === undefined) {
    const state = JSON.parse(readFileSync(join(profileDir, '.git-updates', 'state.json'), 'utf8'))
    target = state?.packages?.[packageName]?.lastUpdate?.from?.commit
  }
  if (typeof target !== 'string' || !FULL_COMMIT.test(target)) {
    throw new Error('找不到旧 commit（可用 --sha <40位sha> 指定）')
  }
  target = target.toLowerCase()
  const head = git(['rev-parse', '--verify', 'HEAD'], dir).toLowerCase()
  if (head === target) {
    console.log(`当前 HEAD 已经是 ${target.slice(0, 7)}，无需回滚。`)
    return 0
  }
  const dirty = git(['status', '--porcelain', '--untracked-files=no'], dir)
  if (dirty !== '') {
    throw new Error(`工作区有未提交的改动，拒绝 reset：\n${dirty}`)
  }
  if (args.dryRun) {
    console.log(`[dry-run] 将把 ${dir}\n  HEAD ${head.slice(0, 7)} 回滚到 ${target.slice(0, 7)}`)
    return 0
  }
  console.log(`回滚 ${dir}: ${head.slice(0, 7)} → ${target.slice(0, 7)}`)
  git(['reset', '--hard', target], dir)
  const after = git(['rev-parse', '--verify', 'HEAD'], dir).toLowerCase()
  if (after !== target) throw new Error(`回滚后 HEAD 是 ${after.slice(0, 7)}，不是预期值 ${target.slice(0, 7)}`)
  console.log(`已回滚到 ${target.slice(0, 7)}。请重启 DSH。`)
  return 0
}

try {
  process.exitCode = main()
} catch (error) {
  console.error(`回滚失败：${String(error?.message ?? error)}`)
  process.exitCode = 1
}

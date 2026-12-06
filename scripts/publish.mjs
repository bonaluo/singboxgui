#!/usr/bin/env node
/**
 * Gitea 优先发布流程：
 *   1. 构建 + 检查
 *   2. 生成 plugins.json（GitHub 公开源）与 plugins.gitea.json（Gitea 内网源）
 *   3. 提交发布产物
 *   4. 推送 Gitea main
 *   5. 从 Gitea 拉取索引与产物，核对 version/sha256
 *   6. 人工确认 GUI 插件中心更新成功后，推送 GitHub main
 *
 * 用法：
 *   node scripts/publish.mjs
 *   node scripts/publish.mjs --yes          # 跳过 GUI 人工确认
 *   node scripts/publish.mjs --skip-build   # 跳过构建/测试（仍会生成索引）
 *   node scripts/publish.mjs --allow-dirty  # 允许工作区有其他未提交改动
 *   node scripts/publish.mjs --dry-run      # 只打印发布计划
 *   node scripts/publish.mjs --gitea gitea --github origin
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process, { stdin, stdout } from 'node:process'
import { spawnSync } from 'node:child_process'
import readline from 'node:readline/promises'
import {
  ARTIFACT,
  BRANCH,
  GITEA_INDEX_URL,
  GITEA_RAW_BASE,
  GITHUB_INDEX_URL,
  PLUGIN_ID,
  ROOT,
} from './release-config.mjs'

const argv = process.argv.slice(2)
const hasFlag = (name) => argv.includes(name)
const getOption = (name, fallback) => {
  const index = argv.indexOf(name)
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback
}

const DRY_RUN = hasFlag('--dry-run')
const YES = hasFlag('--yes')
const SKIP_BUILD = hasFlag('--skip-build')
const ALLOW_DIRTY = hasFlag('--allow-dirty')
const GITEA_REMOTE = getOption('--gitea', 'gitea')
const GITHUB_REMOTE = getOption('--github', 'origin')
const COMMIT_MESSAGE = getOption('--message', '')

const RELEASE_FILES = [
  'plugins/domain-best-node/plugin-domain-best-node.js',
  'plugins.json',
  'plugins.gitea.json',
  'plugins/domain-best-node/plugins.entry.yaml',
]

class PublishCancelled extends Error {}

const usage = () => {
  console.log(`Gitea 优先发布

用法：
  node scripts/publish.mjs [选项]

选项：
  --yes           跳过 GUI 人工确认，自动推 GitHub
  --skip-build    跳过构建和测试（仍会生成索引）
  --allow-dirty   允许发布产物以外有未提交改动（不会提交那些改动）
  --dry-run       只打印发布计划，不执行任何命令
  --gitea <名>    Gitea remote 名，默认 gitea
  --github <名>   GitHub remote 名，默认 origin
  --message <文>  自定义提交信息
  -h, --help      显示帮助

Gitea 源：
  ${GITEA_INDEX_URL}
GitHub 源：
  ${GITHUB_INDEX_URL}`)
}

const run = (command, args, { capture = false } = {}) => {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: capture ? 'utf8' : undefined,
    stdio: capture ? 'pipe' : 'inherit',
    windowsHide: true,
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    const stderr = result.stderr ? String(result.stderr).trim() : ''
    throw new Error(`${command} ${args.join(' ')} 失败（退出码 ${result.status}）${stderr ? `：${stderr}` : ''}`)
  }
  return capture ? String(result.stdout || '').trim() : ''
}

const git = (args) => run('git', args)
const gitCapture = (args) => run('git', ['-c', 'core.quotepath=false', ...args], { capture: true })
const node = (...args) => run(process.execPath, args)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const readArtifactVersion = () => {
  const code = fs.readFileSync(ARTIFACT, 'utf8')
  const version = code.match(/const DAO_PLUGIN_VERSION = '([^']+)'/)?.[1]
  if (!version) throw new Error('无法从构建产物解析 DAO_PLUGIN_VERSION')
  return version
}

const curlGet = (url) => {
  const result = spawnSync(
    'curl',
    ['-sS', '-L', '--fail', '--compressed', '--max-time', '20', url],
    { encoding: null, windowsHide: true },
  )
  if (result.error) throw new Error(`调用 curl 失败：${result.error.message}`)
  if (result.status !== 0) {
    const stderr = result.stderr ? Buffer.from(result.stderr).toString('utf8').trim() : ''
    throw new Error(`GET ${url} 失败（curl 退出码 ${result.status}）${stderr ? `：${stderr}` : ''}`)
  }
  return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout || '')
}

const verifyGitea = async (version, sha256) => {
  const attempts = 6
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const indexText = curlGet(GITEA_INDEX_URL).toString('utf8')
      let index
      try {
        index = JSON.parse(indexText)
      } catch {
        throw new Error('Gitea 索引不是合法 JSON（私有仓库会返回登录页）')
      }
      if (!Array.isArray(index)) throw new Error('Gitea 索引顶层不是数组')
      const entry = index.find((item) => item?.id === PLUGIN_ID)
      if (!entry) throw new Error(`Gitea 索引中找不到 ${PLUGIN_ID}`)
      if (entry.version !== version) throw new Error(`索引版本 ${entry.version} != 产物 ${version}`)
      if (entry.hash !== sha256) throw new Error(`索引 hash ${entry.hash} != 产物 ${sha256}`)
      if (!entry.url.startsWith(`${GITEA_RAW_BASE}/`)) {
        throw new Error(`索引 url 未指向 Gitea：${entry.url}`)
      }
      const code = curlGet(entry.url)
      const actualHash = crypto.createHash('sha256').update(code).digest('hex')
      if (actualHash !== entry.hash) {
        throw new Error(`下载产物 sha256 ${actualHash} != 索引 ${entry.hash}`)
      }
      const actualVersion = code.toString('utf8').match(/const DAO_PLUGIN_VERSION = '([^']+)'/)?.[1]
      if (actualVersion !== entry.version) {
        throw new Error(`下载产物版本 ${actualVersion} != 索引 ${entry.version}`)
      }
      console.log(`Gitea 校验通过：${entry.version}，sha256 ${actualHash.slice(0, 12)}`)
      console.log(`  索引：${GITEA_INDEX_URL}`)
      console.log(`  产物：${entry.url}`)
      return entry
    } catch (error) {
      lastError = error
      if (attempt < attempts) {
        console.warn(`Gitea 校验第 ${attempt}/${attempts} 次失败：${error.message}，2 秒后重试`)
        await sleep(2000)
      }
    }
  }
  throw new Error(`Gitea 校验失败：${lastError?.message || lastError}`)
}

const pauseForGuiCheck = async (version) => {
  if (YES) {
    console.log('--yes：跳过 GUI 人工确认')
    return
  }
  if (!stdin.isTTY) {
    throw new PublishCancelled(
      `当前不是交互终端。确认 GUI 更新成功后手动执行：git push ${GITHUB_REMOTE} ${BRANCH}；或加 --yes 跳过确认。`,
    )
  }
  const rl = readline.createInterface({ input: stdin, output: stdout })
  try {
    const answer = await rl.question(
      `\n已推送到 Gitea。请在 GUI 插件中心刷新插件源并更新插件，确认版本 ${version} 已生效。\n` +
        `确认后按 Enter 推送到 GitHub，输入 n 取消：`,
    )
    if (['n', 'no'].includes(answer.trim().toLowerCase())) {
      throw new PublishCancelled('已取消 GitHub 推送；Gitea 上的提交已保留。')
    }
  } finally {
    rl.close()
  }
}

const main = async () => {
  if (hasFlag('-h') || hasFlag('--help')) {
    usage()
    return
  }

  if (DRY_RUN) {
    let version = '(无法解析)'
    try {
      version = readArtifactVersion()
    } catch {}
    console.log('[dry-run] 发布计划：')
    if (!SKIP_BUILD) {
      console.log('  1. node plugins/domain-best-node/scripts/build.mjs')
      console.log('  2. node plugins/domain-best-node/scripts/check.mjs')
    }
    console.log('  3. node scripts/release.mjs && node scripts/release.mjs --check')
    console.log(`  4. git add ${RELEASE_FILES.join(' ')}`)
    console.log(`  5. git commit -m "chore: 发布 ${version}"`)
    console.log(`  6. git push ${GITEA_REMOTE} ${BRANCH}`)
    console.log(`  7. 校验 ${GITEA_INDEX_URL}`)
    console.log(`  8. GUI 确认后 git push ${GITHUB_REMOTE} ${BRANCH}`)
    return
  }

  const branch = gitCapture(['rev-parse', '--abbrev-ref', 'HEAD'])
  if (branch !== BRANCH) {
    throw new Error(`当前分支是 ${branch}，发布脚本只支持 ${BRANCH}`)
  }

  try {
    gitCapture(['remote', 'get-url', GITEA_REMOTE])
  } catch {
    throw new Error(
      `缺少 ${GITEA_REMOTE} remote。先执行：\n` +
        `  git remote add ${GITEA_REMOTE} ssh://git@gitea.asus.internal:50022/bonaluo/singboxgui.git`,
    )
  }

  const status = gitCapture(['status', '--porcelain'])
  if (status && !ALLOW_DIRTY) {
    throw new Error('工作区有未提交改动。请先提交，或加 --allow-dirty（脚本只会提交发布产物）。')
  }
  if (ALLOW_DIRTY) {
    // --allow-dirty 只能放过与产物无关的改动。src/扩展/测试/构建脚本会被产物引用，
    // 如果它们未提交就发布，远端会出现“产物 v2.5.3、源码 v2.5.2”，CI 必然失败。
    const sourceDirty = gitCapture([
      'status',
      '--porcelain',
      '--',
      'plugins/domain-best-node/src',
      'plugins/domain-best-node/scripts',
      'plugins/domain-best-node/tests',
      'browser-extension',
    ])
    if (sourceDirty) {
      throw new Error(
        '--allow-dirty 不允许带着未提交的插件源码/扩展/测试/构建脚本发布；请先提交这些改动。',
      )
    }
  }

  const staged = gitCapture(['diff', '--cached', '--name-only'])
  if (staged) {
    const releaseSet = new Set(RELEASE_FILES)
    const others = staged.split(/\r?\n/).filter(Boolean).filter((file) => !releaseSet.has(file))
    if (others.length) {
      throw new Error(`暂存区有发布产物以外的文件，请先取消暂存或提交：\n  ${others.join('\n  ')}`)
    }
  }

  if (!SKIP_BUILD) {
    node(path.join(ROOT, 'plugins/domain-best-node/scripts/build.mjs'))
    node(path.join(ROOT, 'plugins/domain-best-node/scripts/check.mjs'))
    node('--test', path.join(ROOT, 'browser-extension/tests/webrequest.test.mjs'))
  }
  node(path.join(ROOT, 'scripts/release.mjs'))
  node(path.join(ROOT, 'scripts/release.mjs'), '--check')

  const version = readArtifactVersion()
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(ARTIFACT)).digest('hex')

  const changed = gitCapture(['status', '--porcelain', '--', ...RELEASE_FILES])
  if (changed) {
    git(['add', '--', ...RELEASE_FILES])
    const message = COMMIT_MESSAGE || `chore: 发布 ${version}`
    git(['commit', '-m', message])
    console.log(`已提交：${message}`)
  } else {
    console.log('发布产物没有变化，跳过提交')
  }

  try {
    git(['push', GITEA_REMOTE, BRANCH])
  } catch (error) {
    throw new Error(
      `${error.message}\n\n推送 Gitea 失败，请确认：\n` +
        `  1. Gitea 已创建公开仓库 bonaluo/singboxgui（私有仓库无法被 GUI 匿名读取）\n` +
        `  2. 本机公钥已加入 Gitea：~/.ssh/id_ed25519.pub\n` +
        `  3. remote 地址：ssh://git@gitea.asus.internal:50022/bonaluo/singboxgui.git`,
    )
  }

  await verifyGitea(version, sha256)
  await pauseForGuiCheck(version)

  try {
    git(['push', GITHUB_REMOTE, BRANCH])
  } catch (error) {
    throw new Error(
      `${error.message}\n\nGitHub 推送失败，但 Gitea 已成功。稍后可手动重试：git push ${GITHUB_REMOTE} ${BRANCH}`,
    )
  }

  console.log(`\n发布完成：${version}`)
  console.log(`  Gitea : ${GITEA_INDEX_URL}`)
  console.log(`  GitHub: ${GITHUB_INDEX_URL}`)
}

main().catch((error) => {
  if (error instanceof PublishCancelled) {
    console.warn(`\n${error.message}`)
    process.exit(0)
  }
  console.error(`\n发布失败：${error.message}`)
  process.exit(1)
})

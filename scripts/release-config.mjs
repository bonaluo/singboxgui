/**
 * 发布相关常量：GitHub 公开源与 Gitea 内网源的唯一来源。
 *
 * Gitea 地址默认 https://gitea.asus.internal，可用环境变量覆盖：
 *   GITEA_ORIGIN=https://gitea.example.com node scripts/release.mjs
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const REPO = 'bonaluo/singboxgui'
export const BRANCH = 'main'
export const PLUGIN_DIR = 'plugins/domain-best-node'
export const PLUGIN_ID = 'plugin-domain-best-node'
export const PLUGIN_FILE = 'plugin-domain-best-node.js'
export const PLUGIN_PATH = `data/plugins/${PLUGIN_FILE}`

export const ARTIFACT = path.join(ROOT, PLUGIN_DIR, PLUGIN_FILE)
export const INDEX = path.join(ROOT, 'plugins.json')
export const GITEA_INDEX = path.join(ROOT, 'plugins.gitea.json')
export const ENTRY = path.join(ROOT, PLUGIN_DIR, 'plugins.entry.yaml')

const stripTrailingSlash = (value) => value.replace(/\/+$/, '')

export const GITEA_ORIGIN = stripTrailingSlash(process.env.GITEA_ORIGIN || 'https://gitea.asus.internal')
export const GITHUB_RAW_BASE = `https://raw.githubusercontent.com/${REPO}/${BRANCH}`
export const GITEA_RAW_BASE = `${GITEA_ORIGIN}/${REPO}/raw/branch/${BRANCH}`

export const GITHUB_INDEX_URL = `${GITHUB_RAW_BASE}/plugins.json`
export const GITEA_INDEX_URL = `${GITEA_RAW_BASE}/plugins.gitea.json`
export const RAW_URL = `${GITHUB_RAW_BASE}/${PLUGIN_DIR}/${PLUGIN_FILE}`
export const GITEA_URL = `${GITEA_RAW_BASE}/${PLUGIN_DIR}/${PLUGIN_FILE}`

/**
 * 把本仓库的 GitHub raw 地址换成 Gitea raw 地址。
 * 无法识别的地址原样返回，调用方应把它当成错误。
 */
export const toGiteaUrl = (url) => {
  const prefix = `${GITHUB_RAW_BASE}/`
  return url.startsWith(prefix) ? `${GITEA_RAW_BASE}/${url.slice(prefix.length)}` : url
}

/** 基于 plugins.json 生成 plugins.gitea.json（只替换产物地址）。 */
export const toGiteaIndex = (index) =>
  index.map((entry) => ({ ...entry, url: toGiteaUrl(entry.url) }))

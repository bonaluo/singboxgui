#!/usr/bin/env node
/**
 * 发布索引维护：
 *   1. 读取构建产物，校验版本常量与 sha256
 *   2. 同步仓库根 plugins.json（GitHub 公开插件源）
 *   3. 同步 plugins.gitea.json（Gitea 内网插件源，产物地址改指 Gitea）
 *   4. 同步 plugins.entry.yaml 的 version/url/hash
 *
 * 用法：
 *   node scripts/release.mjs           # 更新索引
 *   node scripts/release.mjs --check   # 只校验索引是否与产物一致（CI 用）
 *
 * Gitea 地址可用 GITEA_ORIGIN 覆盖，默认 https://gitea.asus.internal
 */
import fs from 'node:fs'
import crypto from 'node:crypto'
import {
  ARTIFACT,
  ENTRY,
  GITEA_INDEX,
  GITEA_INDEX_URL,
  GITEA_URL,
  GITHUB_INDEX_URL,
  INDEX,
  PLUGIN_ID,
  PLUGIN_PATH,
  RAW_URL,
  toGiteaIndex,
  toGiteaUrl,
} from './release-config.mjs'

const source = fs.readFileSync(ARTIFACT)
const sha256 = crypto.createHash('sha256').update(source).digest('hex')
const versionMatch = source.toString('utf8').match(/const DAO_PLUGIN_VERSION = '([^']+)'/)
if (!versionMatch) throw new Error('无法从构建产物解析 DAO_PLUGIN_VERSION')
const version = versionMatch[1]

const index = JSON.parse(fs.readFileSync(INDEX, 'utf8'))
if (!Array.isArray(index)) throw new Error('plugins.json 顶层必须是数组')
const entry = index.find((item) => item && item.id === PLUGIN_ID)
if (!entry) throw new Error(`plugins.json 中找不到 ${PLUGIN_ID}`)

// 所有条目都必须能映射到 Gitea；否则生成的 plugins.gitea.json 会偷偷指回 GitHub。
for (const item of index) {
  if (item?.url && toGiteaUrl(item.url) === item.url) {
    throw new Error(
      `plugins.json 条目 ${item.id || '(无 id)'} 的 url 不是本仓库 GitHub raw 地址，无法生成 Gitea 地址：${item.url}`,
    )
  }
}

const checkMode = process.argv.includes('--check')
const problems = []
if (entry.version !== version) problems.push(`plugins.json version=${entry.version} 产物=${version}`)
if (entry.hash !== sha256) problems.push(`plugins.json hash=${entry.hash} 产物=${sha256}`)
if (entry.url !== RAW_URL) problems.push(`plugins.json url=${entry.url} 期望=${RAW_URL}`)
if (entry.type !== 'Http') problems.push(`plugins.json type=${entry.type} 期望=Http`)
if (entry.path !== PLUGIN_PATH) problems.push(`plugins.json path=${entry.path} 期望=${PLUGIN_PATH}`)

const yaml = fs.readFileSync(ENTRY, 'utf8')
const yamlVersion = yaml.match(/^  version: (.+)$/m)?.[1]?.trim()
const yamlHash = yaml.match(/^  hash: "?([0-9a-f]*)"?$/m)?.[1]?.trim()
const yamlUrl = yaml.match(/^  url: (.+)$/m)?.[1]?.trim()
if (yamlVersion !== version) problems.push(`entry.yaml version=${yamlVersion} 产物=${version}`)
if (yamlHash !== sha256) problems.push(`entry.yaml hash=${yamlHash} 产物=${sha256}`)
if (yamlUrl !== RAW_URL) problems.push(`entry.yaml url=${yamlUrl} 期望=${RAW_URL}`)

// 两份索引的 configuration 是手工副本，键集合漂移会让新配置在老安装上缺失
const jsonKeys = [...new Set((entry.configuration || []).map((item) => item?.key).filter(Boolean))].sort()
const yamlKeys = [...new Set([...yaml.matchAll(/^\s+key: ([A-Za-z0-9_]+)\s*$/gm)].map((match) => match[1]))].sort()
if (jsonKeys.join(',') !== yamlKeys.join(',')) {
  const missing = jsonKeys.filter((key) => !yamlKeys.includes(key))
  const extra = yamlKeys.filter((key) => !jsonKeys.includes(key))
  problems.push(
    `configuration 键集合不一致（plugins.json 缺少：${missing.join(',') || '-'}；entry.yaml 缺少：${extra.join(',') || '-'}）`,
  )
}

const canonical = (value) =>
  JSON.stringify(
    Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, value[key]]),
    ),
  )

if (checkMode) {
  if (!fs.existsSync(GITEA_INDEX)) {
    problems.push('plugins.gitea.json 不存在，请先运行 node scripts/release.mjs')
  } else {
    let giteaIndex
    try {
      giteaIndex = JSON.parse(fs.readFileSync(GITEA_INDEX, 'utf8'))
    } catch (error) {
      problems.push(`plugins.gitea.json 解析失败：${error.message}`)
    }
    if (giteaIndex !== undefined) {
      if (!Array.isArray(giteaIndex)) {
        problems.push('plugins.gitea.json 顶层必须是数组')
      } else {
        const expected = toGiteaIndex(index)
        if (giteaIndex.length !== expected.length) {
          problems.push(`plugins.gitea.json 条目数=${giteaIndex.length} 期望=${expected.length}`)
        }
        for (const expectedEntry of expected) {
          const actualEntry = giteaIndex.find((item) => item?.id === expectedEntry.id)
          if (!actualEntry) {
            problems.push(`plugins.gitea.json 缺少条目 ${expectedEntry.id}`)
            continue
          }
          if (canonical(actualEntry) !== canonical(expectedEntry)) {
            problems.push(`plugins.gitea.json 条目 ${expectedEntry.id} 与 plugins.json 不一致（url 应指向 Gitea）`)
          }
        }
        const expectedIds = new Set(expected.map((item) => item.id))
        for (const actualEntry of giteaIndex) {
          if (!expectedIds.has(actualEntry?.id)) {
            problems.push(`plugins.gitea.json 存在多余条目 ${actualEntry?.id || '(无 id)'}`)
          }
        }
        const giteaEntry = giteaIndex.find((item) => item?.id === PLUGIN_ID)
        if (giteaEntry && giteaEntry.url !== GITEA_URL) {
          problems.push(`plugins.gitea.json ${PLUGIN_ID} url=${giteaEntry.url} 期望=${GITEA_URL}`)
        }
      }
    }
  }

  if (problems.length) {
    console.error('release --check 失败：')
    for (const problem of problems) console.error(`  - ${problem}`)
    process.exit(1)
  }
  console.log(`release --check OK (${version}, sha256 ${sha256.slice(0, 12)})`)
  console.log(`  GitHub: ${GITHUB_INDEX_URL}`)
  console.log(`  Gitea : ${GITEA_INDEX_URL}`)
} else {
  entry.version = version
  entry.type = 'Http'
  entry.url = RAW_URL
  entry.path = PLUGIN_PATH
  entry.hash = sha256
  fs.writeFileSync(INDEX, JSON.stringify(index, null, 2) + '\n')
  fs.writeFileSync(GITEA_INDEX, JSON.stringify(toGiteaIndex(index), null, 2) + '\n')

  const nextYaml = yaml
    .replace(/^  version: .+$/m, `  version: ${version}`)
    .replace(/^  url: .+$/m, `  url: ${RAW_URL}`)
    .replace(/^  hash: .+$/m, `  hash: "${sha256}"`)
  fs.writeFileSync(ENTRY, nextYaml)

  console.log(`release OK: ${version}, sha256 ${sha256.slice(0, 12)}`)
  console.log(`  GitHub: ${GITHUB_INDEX_URL}`)
  console.log(`  Gitea : ${GITEA_INDEX_URL}`)
  if (problems.length) {
    for (const problem of problems) console.warn(`  已修正 ${problem}`)
  }
}

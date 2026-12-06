#!/usr/bin/env node
/**
 * 发布索引维护：
 *   1. 读取构建产物，校验版本常量与 sha256
 *   2. 同步仓库根 plugins.json（GUI 自建插件源索引）
 *   3. 同步 plugins.entry.yaml 的 version/url/hash
 *
 * 用法：
 *   node scripts/release.mjs           # 更新索引
 *   node scripts/release.mjs --check   # 只校验索引是否与产物一致（CI 用）
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = 'plugins/domain-best-node'
const PLUGIN_ID = 'plugin-domain-best-node'
const PLUGIN_FILE = 'plugin-domain-best-node.js'
const OUTPUT = path.join(ROOT, PLUGIN_DIR, PLUGIN_FILE)
const INDEX = path.join(ROOT, 'plugins.json')
const ENTRY = path.join(ROOT, PLUGIN_DIR, 'plugins.entry.yaml')
const REPO = 'bonaluo/singboxgui'
const BRANCH = 'main'
const RAW_URL = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/${PLUGIN_DIR}/${PLUGIN_FILE}`
const PLUGIN_PATH = `data/plugins/${PLUGIN_FILE}`

const source = fs.readFileSync(OUTPUT)
const sha256 = crypto.createHash('sha256').update(source).digest('hex')
const versionMatch = source.toString('utf8').match(/const DAO_PLUGIN_VERSION = '([^']+)'/)
if (!versionMatch) throw new Error('无法从构建产物解析 DAO_PLUGIN_VERSION')
const version = versionMatch[1]

const index = JSON.parse(fs.readFileSync(INDEX, 'utf8'))
if (!Array.isArray(index)) throw new Error('plugins.json 顶层必须是数组')
const entry = index.find((item) => item && item.id === PLUGIN_ID)
if (!entry) throw new Error(`plugins.json 中找不到 ${PLUGIN_ID}`)

const checkMode = process.argv.includes('--check')
const problems = []
if (entry.version !== version) problems.push(`version: plugins.json=${entry.version} 产物=${version}`)
if (entry.hash !== sha256) problems.push(`hash: plugins.json=${entry.hash} 产物=${sha256}`)
if (entry.url !== RAW_URL) problems.push(`url: plugins.json=${entry.url} 期望=${RAW_URL}`)
if (entry.type !== 'Http') problems.push(`type: plugins.json=${entry.type} 期望=Http`)
if (entry.path !== PLUGIN_PATH) problems.push(`path: plugins.json=${entry.path} 期望=${PLUGIN_PATH}`)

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

if (checkMode) {
  if (problems.length) {
    console.error('release --check 失败：')
    for (const problem of problems) console.error(`  - ${problem}`)
    process.exit(1)
  }
  console.log(`release --check OK (${version}, sha256 ${sha256.slice(0, 12)})`)
} else {
  entry.version = version
  entry.type = 'Http'
  entry.url = RAW_URL
  entry.path = PLUGIN_PATH
  entry.hash = sha256
  fs.writeFileSync(INDEX, JSON.stringify(index, null, 2) + '\n')

  const nextYaml = yaml
    .replace(/^  version: .+$/m, `  version: ${version}`)
    .replace(/^  url: .+$/m, `  url: ${RAW_URL}`)
    .replace(/^  hash: .+$/m, `  hash: "${sha256}"`)
  fs.writeFileSync(ENTRY, nextYaml)

  console.log(`release OK: ${version}, sha256 ${sha256.slice(0, 12)}`)
  if (problems.length) {
    for (const problem of problems) console.warn(`  已修正 ${problem}`)
  }
}
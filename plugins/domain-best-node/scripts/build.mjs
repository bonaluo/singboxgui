#!/usr/bin/env node
/**
 * 将 src/ 下按职责切分的源码片段按 manifest 顺序拼接为单个插件文件。
 *
 * 用法：
 *   node scripts/build.mjs           # 生成 plugin-domain-best-node.js
 *   node scripts/build.mjs --check   # 只校验构建产物是否与源码一致
 *
 * 设计约束：
 * - 片段是原单文件的连续行区间，拼接必须是逐字节可复现的。
 * - 不转译、不压缩、不重排；产物保持 export default (Plugin) => {...} 形态。
 * - 所有片段共享同一个工厂闭包；不要在两个片段中声明同名顶层 const。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC_DIR = path.join(ROOT, 'src')
const MANIFEST = path.join(SRC_DIR, 'manifest.json')
const OUTPUT = path.join(ROOT, 'plugin-domain-best-node.js')

const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'))
if (!Array.isArray(manifest) || !manifest.length) {
  throw new Error('src/manifest.json 必须是非空数组')
}

const seen = new Set()
for (const name of manifest) {
  if (typeof name !== 'string' || !name.endsWith('.js')) {
    throw new Error(`manifest 中存在非法片段名: ${name}`)
  }
  if (name.includes('/') || name.includes('\\')) {
    throw new Error(`manifest 片段名不能包含路径: ${name}`)
  }
  if (seen.has(name)) throw new Error(`manifest 存在重复片段: ${name}`)
  seen.add(name)
}

const chunks = manifest.map((name) => {
  const file = path.join(SRC_DIR, name)
  if (!fs.existsSync(file)) throw new Error(`缺少片段: src/${name}`)
  return fs.readFileSync(file, 'utf8')
})
const output = chunks.join('')
const sha256 = crypto.createHash('sha256').update(output).digest('hex')

if (process.argv.includes('--check')) {
  if (!fs.existsSync(OUTPUT)) {
    console.error(`构建产物不存在: ${OUTPUT}`)
    process.exit(1)
  }
  const current = fs.readFileSync(OUTPUT, 'utf8')
  if (current !== output) {
    const currentSha = crypto.createHash('sha256').update(current).digest('hex')
    console.error('构建产物与 src/ 不一致，请运行 node scripts/build.mjs')
    console.error(`  产物 sha256: ${currentSha}`)
    console.error(`  期望 sha256: ${sha256}`)
    process.exit(1)
  }
  console.log(`build --check OK (${manifest.length} 个片段, sha256 ${sha256.slice(0, 12)})`)
} else {
  fs.writeFileSync(OUTPUT, output)
  console.log(`build OK -> ${path.relative(ROOT, OUTPUT)} (${manifest.length} 个片段, sha256 ${sha256.slice(0, 12)})`)
}
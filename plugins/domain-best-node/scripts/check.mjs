#!/usr/bin/env node
/**
 * 阶段 A 的统一检查入口：
 *   1. 校验 src/ 拼接产物与 plugin-domain-best-node.js 逐字节一致
 *   2. node --check 产物语法
 *   3. 按宿主加载方式做一次冒烟：前置 const Plugin、执行事件名正则、Data URL import
 *   4. 运行 tests/availability.test.mjs
 *
 * 用法：
 *   node scripts/check.mjs
 *   node scripts/check.mjs --skip-tests
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OUTPUT = path.join(ROOT, 'plugin-domain-best-node.js')
const BUILD = path.join(ROOT, 'scripts', 'build.mjs')
const TESTS = path.join(ROOT, 'tests', 'availability.test.mjs')

const run = (args, label) => {
  process.stdout.write(`\n[check] ${label}\n`)
  execFileSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit' })
}

run([BUILD, '--check'], '构建产物与 src/ 一致')
run(['--check', OUTPUT], 'node --check 产物')

const source = fs.readFileSync(OUTPUT, 'utf8')

// 与宿主 loadPluginModule 相同的事件名集合与正则改写
const EVENTS = [
  'onEnabled',
  'onDisabled',
  'onDispose',
  'onConfigure',
  'onTask',
  'onInstall',
  'onUninstall',
  'onRun',
  'onReady',
  'onBeforeCoreStart',
  'onCoreStarted',
  'onCoreStopped',
  'Start',
  'Stop',
  'ClearCache',
  'RecomputeAll',
  'RestartCore',
]
const eventsStr = [...new Set(EVENTS)].join('|')
const rewritePatterns = [
  new RegExp(`^const\\s+(${eventsStr})`, 'gm'),
  new RegExp(`^function\\s+(${eventsStr})`, 'gm'),
  new RegExp(`^async\\s+function\\s+(${eventsStr})`, 'gm'),
]
let rewriteCount = 0
for (const pattern of rewritePatterns) rewriteCount += (source.match(pattern) || []).length
if (rewriteCount !== 0) {
  throw new Error(`产物中存在 ${rewriteCount} 处行首事件声明，会被宿主改写成命名导出，应保持事件在工厂闭包内`)
}

if (!/^\/\*/.test(source) && !/^(const|let|var|function|class|;)/.test(source)) {
  throw new Error('产物首 token 可能导致宿主前置 const Plugin 的 ASI 问题')
}
const exportCount = (source.match(/^\s*export\b/gm) || []).length
if (exportCount !== 1 || !source.includes('export default')) {
  throw new Error(`产物必须且只能有一个 export default，当前 export 数量: ${exportCount}`)
}
if (/^\s*import\s/m.test(source) || /\brequire\s*\(/.test(source)) {
  throw new Error('产物不能包含 import/require；宿主 Blob 模块无法解析相对依赖')
}
if (/^\s*(?:const|let|var|function|class)\s+Plugin\b/m.test(source)) {
  throw new Error('产物顶层不能声明 Plugin，宿主会在前面注入同名 const')
}

process.stdout.write('\n[check] 宿主加载冒烟\n')

const previousVue = globalThis.Vue
const previousPlugins = globalThis.Plugins
globalThis.Vue = {
  reactive: (value) => value,
  ref: (value) => ({ value }),
  computed: (fn) => ({ get value() { return fn() } }),
  h: () => null,
  resolveComponent: () => ({}),
  onMounted: () => {},
  onUnmounted: () => {},
}
globalThis.Plugins = {}
globalThis.__GUI_FOR_CORES_PLUGIN_CONTEXT__ = {
  'plugin-domain-best-node': { id: 'plugin-domain-best-node', name: '域名最优节点' },
}

try {
  let code = source
  for (const pattern of rewritePatterns) code = code.replace(pattern, 'export const $1')
  const hostSource = [
    `const Plugin = globalThis.__GUI_FOR_CORES_PLUGIN_CONTEXT__?.["plugin-domain-best-node"]`,
    code,
  ].join('\n')
  const url = `data:text/javascript;base64,${Buffer.from(hostSource, 'utf8').toString('base64')}`
  const mod = await import(url)
  if (typeof mod.default !== 'function') {
    throw new Error('default 必须是工厂函数')
  }
  const hooks = mod.default(globalThis.__GUI_FOR_CORES_PLUGIN_CONTEXT__['plugin-domain-best-node'])
  const required = [
    'onRun',
    'onReady',
    'onEnabled',
    'onDisabled',
    'onBeforeCoreStart',
    'onCoreStarted',
    'onCoreStopped',
    'onConfigure',
    'onDispose',
    'Start',
    'Stop',
    'ClearCache',
    'RecomputeAll',
    'RestartCore',
  ]
  const missing = required.filter((name) => typeof hooks?.[name] !== 'function')
  if (missing.length) throw new Error(`缺少钩子: ${missing.join(', ')}`)
  console.log(`宿主加载冒烟 OK（default 工厂返回 ${required.length} 个钩子）`)
} finally {
  globalThis.Vue = previousVue
  globalThis.Plugins = previousPlugins
  delete globalThis.__GUI_FOR_CORES_PLUGIN_CONTEXT__
}

if (!process.argv.includes('--skip-tests')) {
  run(['--test', TESTS], '现有回归测试')
}

console.log('\n[check] 全部通过')
# src 目录说明

本目录是 `plugin-domain-best-node.js` 的**分片源码**。每个文件是原单文件的一段连续代码，不是可独立运行的 ESM 模块。

## 为什么不是一个文件一个模块

GUI.for.SingBox 的 File 插件会读取单个 `plugin.path`，把源码放进 Blob URL 后 `import()`。Blob 模块没有目录上下文，`import './x.js'` 会直接失败；插件的安装、更新、删除也只认入口文件。因此：

- **开发时**：按职责维护 `src/` 下的片段。
- **发布时**：由 `scripts/build.mjs` 按 `manifest.json` 顺序拼接为根目录的 `plugin-domain-best-node.js`。
- **运行时**：宿主只加载拼接后的单文件。

## 修改流程

```bash
# 1. 修改 src/ 下的片段
# 2. 重新生成产物
node scripts/build.mjs
# 3. 运行完整检查（构建一致性 + 语法 + 宿主加载冒烟 + 回归测试）
node scripts/check.mjs
```

只校验产物是否与源码同步：

```bash
node scripts/build.mjs --check
```

## 片段约定

- 片段按 `manifest.json` 的顺序拼接，顺序不能随意调整。
- 所有片段共享 `export default (Plugin) => { ... }` 的同一个闭包作用域。
- 不要在片段中写 `import` / `export` / `require`；唯一的 `export default` 在 `00-prelude.js`。
- 不要在多个片段中声明同名顶层 `const`，否则拼接后会出现重复声明。
- 片段边界按函数分组，注释和空行归属相邻片段；调整边界时用 `node scripts/build.mjs --check` 确认产物逐字节一致。
- 修改后必须提交 `src/` 与根目录产物，二者保持一致。

## 模块顺序

| 片段 | 职责 |
|---|---|
| `00-prelude.js` | 文件头注释、全局常量、工厂开头、基础路径 |
| `10-state.js` | 实例 state 与 runtime |
| `11-config.js` | 配置读取 |
| `12-foundation.js` | 域名、哈希、闭包、插入点等基础工具 |
| `13-closure.js` | 候选闭包与候选过滤 |
| `14-clash-api.js` | Clash API、proxies、断开连接 |
| `20-persistence.js` | state.json 保存、加载与迁移 |
| `30-ruleset-io.js` | 节点/先行/直连三类规则集文件写入 |
| `31-fallback.js` | urltest 先行出站映射 |
| `32-direct-mapping.js` | 直连映射与节点映射表 |
| `40-transport.js` | 下载、HEAD、直连探测、延迟测试 |
| `41-evidence.js` | 结果分类与证据模型 |
| `42-probing.js` | 健康、可用性探测、质量测速与评分 |
| `43-ranking.js` | 探测结果合并、真实 TTFB 综合评分 |
| `50-queue.js` | 可行集、任务队列、优先级与重试 |
| `51-direct-result.js` | 直连结果落库与降级 |
| `52-experience.js` | 实际体验上报、extension_real 证据、本地 HTTP 服务与手动覆盖 |
| `53-compute-job.js` | 单域名完整计算、真实资源路径探测与竞态合并 |
| `54-resource-domains.js` | 资源域纳管、scope 合成与预算 |
| `60-connection.js` | 原链路分析与连接观察 |
| `61-sweep.js` | 周期扫描 |
| `70-injection-helpers.js` | 注入辅助、端口选择与缓存校验 |
| `71-injection.js` | 内核配置注入 |
| `72-runtime-restore.js` | 运行时映射检测与恢复 |
| `73-plugin-meta.js` | 插件元数据与 status 读写 |
| `80-details.js` | 域名详情 Markdown |
| `81-dashboard.js` | Vue 面板 |
| `90-actions.js` | 菜单动作与指标切换 |
| `91-lifecycle.js` | 生命周期钩子与返回表 |

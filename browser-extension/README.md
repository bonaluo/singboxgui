# 网络体验（Chrome 扩展，MV3）

这是 GUI.for.SingBox 插件体系的**共享浏览器侧**，放在仓库顶层 `browser-extension/`，不隶属于某一个插件。

- 扩展负责采集真实页面加载体验，并调用本机插件暴露的 HTTP 接口；
- 每个插件自己实现交互接口（`/report`、`/state`、`/override`），扩展只是通用客户端；
- 第一个接入的插件是 [plugin-domain-best-node](../plugins/domain-best-node/README.md)，后续插件可以在 `background.js` 的 `TARGETS` 里追加目标。

> 扩展是独立项目，不写入任何 sing-box 插件源码，也不随插件加载。

## 为什么用 Chrome 扩展而不是用户脚本

用户脚本的菜单只在**成功注入的网页**上出现。站点加载失败时浏览器停在错误页，用户脚本无法运行，菜单也就没了，导致无法把该域名改回代理。

Chrome 扩展的工具栏弹窗和后台 Service Worker **不依赖网页是否加载成功**：

- `webNavigation.onErrorOccurred` 记录每个标签页最后加载失败的域名；
- 站点打不开时，点工具栏图标打开弹窗，会自动填入上次失败的域名；
- 在弹窗里直接选择「强制代理 / 强制直连 / 恢复自动」，通过插件本地 HTTP 接口生效。

## 目录

```text
browser-extension/
├─ manifest.json
├─ background.js      # 目标发现、上报转发、/override、/page、失败域名记录
├─ content.js         # 页面实际加载耗时与资源域名采集
├─ popup.html
├─ popup.css          # 浅色/暗色两套主题、路由状态卡
├─ popup.js           # 服务状态、域名查询、路由状态渲染、强制直连/代理/自动
└─ README.md
```

## 安装（加载已解压的扩展）

1. Chrome 打开 `chrome://extensions`。
2. 右上角开启「开发者模式」。
3. 点「加载已解压的扩展程序」，选择本目录 `browser-extension/`。
4. 固定扩展图标到工具栏。

不需要构建、不需要安装依赖。修改文件后在扩展页点「重新加载」。

## 配置与目标

`background.js` 顶部：

```js
const TARGETS = [
  {
    name: 'plugin-domain-best-node',
    ports: [20125, 20126, 20127, 20128, 20129, 20130, 20131, 20132, 20133, 20134],
    token: 'dao-experience-v1',
  },
  // 以后的插件在这里追加：
  // { name: 'my-plugin', ports: [20200, 20201], token: 'my-token' },
]
```

约束：

- 插件本地服务的 `GET /state` 必须返回 `{ plugin: "<target.name>" }`，扩展据此识别端口；
- 上报和覆盖会发送给所有在线 target；不管理该域名的插件应返回无害结果；
- 端口范围由插件配置和扩展保持一致。

## 上报内容

content script 在页面 `load` 后约 2.5 秒上报一次：

- Navigation Timing：TTFB、DOMContentLoaded、load、transferSize；
- 按 host 聚合的 Resource Timing：请求数、字节数、最大 TTFB、最大耗时（最多 30 个 host）。

`plugin-domain-best-node` 会这样使用：

- 直连页面 TTFB ≥ `ExperienceSlowMs`（默认 800ms）或加载耗时 ≥ 3 倍阈值 → 暂停该域名直连（`ExperienceBlockMinutes`，默认 6 小时）并转代理；
- 子资源/API 的 host 命中阈值 → 暂停对应直连域名；
- 代理域名连续 2 次上报慢 → 重新挑节点；
- 弹窗里的手动覆盖优先于自动判定；实际连接链路与映射不一致时会提示“旧连接尚未关闭”。

## 弹窗使用

- 顶部右侧是插件服务状态：绿点「服务在线 · 端口」表示已连接；红点「服务未连接」时点一下可重新检测。
- 打开弹窗时会自动重试探测（约 1 秒），避免插件热重载或 Service Worker 冷启动的短时空窗被误判为离线；查询时如果仍是离线状态，会先重新探测一次再决定是否显示离线卡片。
- 域名输入框：默认填当前标签页域名；如果本标签页上次加载失败，会填失败域名并显示错误。
- 「本页域名」：弹窗顶部列出当前页面实际加载过的主域名与子资源域名（`performance` Resource Timing，最多约 30 个子域），每行显示「插件分配」与「实际」节点；不一致时加 ⚠，并在下方解释常见原因（旧连接未关闭、无可行节点回退 urltest、UDP 未接管）。点击任意一行可查询/切换该域名，列表右上角可刷新。
- 「查询」：主卡显示路由结论、映射 / 实际链路 / 手动覆盖，以及最近一次页面加载体验（TTFB、加载耗时、子资源数）。
- 「强制直连 / 强制代理 / 恢复自动」：调用所有在线 target 的 `/override`；当前手动覆盖的按钮会高亮。
- 找不到插件服务时，弹窗显示排查清单（GUI/插件是否运行、体验上报开关、端口范围）与「重新检测服务」，不会只剩一行「未找到插件服务」。
- 网站打不开时，弹窗仍然可用；这是用户脚本做不到的逃生口。
- 支持浅色/暗色主题；按钮支持键盘焦点，加载动画遵循 `prefers-reduced-motion`。

## 插件接口（由各 sing-box 插件实现）

服务只监听 `127.0.0.1`，请求头带 `x-dao-token`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/state?domain=<domain>` | 返回当前映射、手动覆盖、实际体验、映射状态与最近实际链路；必须带 `plugin` 字段 |
| GET | `/page?domains=<d1>,<d2>,...` | 批量查询本页域名（最多 100 个）：插件分配节点、映射状态（node/direct/fallback/none）、实际链路与体验；v2.4.4 新增，旧插件缺失时扩展回退为逐域名 `/state` |
| POST | `/report` | 上报 `{domain, nav:{ttfbMs,loadMs,dclMs,transferSize}, resources:{count,bytes,maxMs,hosts}}` |
| POST | `/override` | `{domain, mode:"auto"\|"direct"\|"proxy"}` |

## 测试方法

先确认插件服务在线：

```bash
curl -H "x-dao-token: dao-experience-v1" \
  "http://127.0.0.1:20125/state?domain=github.com"
```

应返回 JSON，且 `plugin` 为 `plugin-domain-best-node`。

模拟慢体验上报：

```bash
curl -X POST "http://127.0.0.1:20125/report" \
  -H "x-dao-token: dao-experience-v1" \
  -H "Content-Type: application/json" \
  --data "{\"domain\":\"github.com\",\"nav\":{\"ttfbMs\":5000,\"loadMs\":8000}}"
```

测试手动覆盖：

```bash
curl -X POST "http://127.0.0.1:20125/override" \
  -H "x-dao-token: dao-experience-v1" \
  -H "Content-Type: application/json" \
  --data "{\"domain\":\"github.com\",\"mode\":\"proxy\"}"
```

浏览器端测试：

1. 在 Chrome 加载扩展，点击工具栏图标，确认顶部显示 `plugin-domain-best-node:20125`。
2. 打开一个正常页面，2.5 秒后检查插件面板「实际体验」列。
3. 把某个域名强制直连到不可达的站点，等页面加载失败；再次点扩展图标，确认域名自动填入失败站点，点「强制代理」后刷新页面。
4. 在插件面板/`state.json` 确认 `overrides[domain]` 与映射变化。

## 权限说明

- `tabs`：读取当前标签页 URL，弹窗预填域名；
- `webNavigation`：记录主文档加载失败；
- `storage`：保存每个标签页的失败域名；
- `host_permissions`：采集页面耗时、访问本机插件 HTTP 服务。

## 版本

- Chrome 扩展：`v1.2.0`
- 首个接入插件：`plugin-domain-best-node v2.4.4+`
- 兼容：插件 v2.4.3 及更早版本没有 `/page`，扩展会自动回退为逐域名 `/state`（本页列表仍可用，但没有实时实际节点与映射状态）。

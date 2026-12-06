# 网络体验（Chrome 扩展，MV3）

这是 GUI.for.SingBox 插件体系的**共享浏览器侧**，放在仓库顶层 `browser-extension/`，不隶属于某一个插件。

- 扩展负责采集真实页面加载体验，并调用本机插件暴露的 HTTP 接口；
- 每个插件自己实现交互接口（`/report`、`/state`、`/override`），扩展只是通用客户端；
- 第一个接入的插件是 [plugin-domain-best-node](../plugins/domain-best-node/README.md)，后续插件可以在 `background.js` 的 `TARGETS` 里追加目标。

> 扩展是独立项目，不写入任何 sing-box 插件源码，也不随插件加载。

## 为什么用 Chrome 扩展而不是用户脚本

用户脚本的菜单只在**成功注入的网页**上出现。站点加载失败时浏览器停在错误页，用户脚本无法运行，菜单也就没了，导致无法把该域名改回代理。

Chrome 扩展的工具栏菜单和后台 Service Worker **不依赖网页是否加载成功**：

- `webNavigation.onErrorOccurred` 记录每个标签页最后加载失败的域名；
- 站点打不开时，点工具栏图标，菜单会自动显示失败域名并可直接选择「直连 / 代理 / 自动」；
- 正常网页则可以在页面边缘的吸附悬浮条或页面内完整面板里快速切换。

## 目录

```text
browser-extension/
├─ manifest.json
├─ background.js      # 目标发现、上报转发、/override、/page、失败域名记录、webRequest 合并
├─ shared.js          # 扩展共享的 host/URL/样本选择纯函数
├─ webrequest.js      # webRequest 真实状态、失败、TTFB 与真实资源 URL 聚合
├─ content.js         # 页面实际加载耗时与资源域名采集
├─ panel.js           # 页面内完整面板（服务状态、域名查询、路由详情、本页域名）
├─ dock.js            # 网页边缘吸附悬浮条（快捷路由、拖动换边、完整面板入口）
├─ menu.html          # 点击扩展图标弹出的小菜单
├─ menu.css           # 菜单主题
├─ menu.js            # 菜单：服务状态、失败域名快捷切换、完整面板/设置入口
├─ options.html       # 设置页（吸附开关与位置）
├─ options.css
├─ options.js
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

content script 在页面 `load` 后约 2.5 秒先上报一次，随后每 20 秒检查 Resource Timing，有新资源（如视频 m3u8/分片）就补报，最多持续 15 分钟；缓冲满或页面隐藏/卸载时也会补报。background 在每次转发前用 webRequest 聚合补充真实状态（聚合保留 10 分钟，并在每次上报时续期）：

- Navigation Timing：TTFB、DOMContentLoaded、load、transferSize、HTTP 状态、开始时间；
- Resource Timing：按 host 聚合的请求数、字节数、最大 TTFB、最大耗时（最多 30 个 host）；
- 每个 host 的真实资源样本：`sampleUrl`（只保留 origin + pathname）、`sampleType`、`sampleStatus`；
- webRequest（默认开启）：每个 host 的真实请求数、状态码分布、网络失败、缓存命中、p50/p75 TTFB；主文档失败时单独上报；
- 同一份报告带 `schema:2` 与 `reportId`，旧插件会忽略未知字段。

`plugin-domain-best-node v2.5.0+` 会这样使用：

- 真实页面/资源 2xx、403、网络失败经域名级共识写成 `extension_real` 证据；单条资源 4xx 不会写入；
- 资源域优先用真实资源 URL 复测全部候选，解决根路径 400/404 导致的「无可行节点」假阴性；
- 真实 TTFB 作为独立评分项参与排序（默认权重 25%）；
- 主文档和资源域的真实慢体验仍会触发直连暂停、代理重选；
- 浏览器界面里的手动覆盖优先于自动判定；实际连接链路与映射不一致时会提示“旧连接尚未关闭”。

## 扩展图标菜单

- 点击工具栏图标弹出小菜单，不再直接展开完整查询界面。
- 顶部显示插件服务状态：绿点「在线 · 端口」表示已连接；红点「服务未连接」时点一下可重新检测。打开菜单会自动重试探测（约 1 秒），避免插件热重载或 Service Worker 冷启动的短时空窗被误判为离线。
- 显示当前页面域名。如果本标签页上次加载失败，会显示失败域名和「直连 / 代理 / 自动」快捷按钮——网站打不开时依然能直接切换策略，这是用户脚本做不到的逃生口。
- 「完整面板」：在当前网页内打开完整面板；网页未加载成功时无法使用，会提示改用快捷按钮。
- 「设置」：打开设置页。

## 网页吸附悬浮条

- 每个 http/https 页面都会在视口边缘显示一条半透明吸附条（默认右侧），鼠标悬浮时向页面内侧滑出快捷面板，移开后约 0.3 秒自动收起。
- 面板内容：当前域名、服务状态点、直连 / 代理 / 自动三个路由按钮（当前生效项高亮），以及「完整面板」入口。
- 拖动吸附条可切换左右吸附位置，位置写入 `chrome.storage.sync` 的 `dockSettings`，所有站点共享并记忆。
- 插件服务未连接时悬浮条仍然显示，按钮置灰并提示「插件服务未连接」。
- 设置页可整体关闭吸附；已打开的网页通过 `storage.onChanged` 即时生效，无需刷新。
- 键盘可达：Tab 到吸附条会展开并继续 Tab 进入按钮；Esc 收起且焦点回到吸附条。鼠标点击后移开仍会按「离开自动收起」收起，键盘焦点则保持展开。
- 交互基于封闭 Shadow DOM + CSSOM 样式表，页面脚本无法读取或点击吸附条内部，也不会被页面样式与 CSP 干扰；支持键盘焦点与 `prefers-reduced-motion`。

## 页面内完整面板

- 从悬浮条「完整面板」或扩展图标菜单打开，以页面内浮层形式从吸附侧滑出并遮罩页面。
- 内容与旧版弹窗一致：服务状态、域名输入与查询、路由结论（映射 / 实际链路 / 手动覆盖）、最近实际体验（TTFB、加载耗时、子资源）、警告提示、强制直连 / 强制代理 / 恢复自动。
- 「本页域名」：主文档 + 页面实际加载过的资源域名（最多约 30 个子域），每行显示「插件分配」与「实际」节点；不一致时加 ⚠，并在下方解释常见原因（旧连接未关闭、无可行节点回退 urltest、UDP 未接管）。点击任意一行可查询/切换该域名，列表右上角可刷新。
- 插件服务离线时显示排查清单（GUI/插件是否运行、体验上报开关、端口范围）与「重新检测服务」。
- 右上角可打开设置；`Esc`、点击遮罩或关闭按钮收起；面板内 Tab 焦点循环，打开时焦点落在关闭按钮。
- 完整面板只能在正常加载的网页中使用；错误页请使用扩展图标菜单里的快捷按钮。

## 设置

- 「允许网页吸附」：关闭后任何网页都不再显示悬浮条。
- 「吸附位置」：右侧（默认）/ 左侧，与网页上的拖动操作双向同步。
- 「采集真实请求状态（webRequest）」：默认开启，包含 XMLHttpRequest/fetch（视频 m3u8、播放器 API 等）；关闭后仍上报页面加载耗时与资源域名，但跨域资源没有状态证据。
- 「包含子 frame 请求」：默认关闭；开启后 iframe 内请求也会计入本页统计。
- 吸附设置写入 `chrome.storage.sync` 的 `dockSettings`；webRequest 设置写入 `chrome.storage.local` 的 `experienceSettings`。
- 支持浅色/暗色主题；按钮支持键盘焦点，加载动画遵循 `prefers-reduced-motion`。

## 插件接口（由各 sing-box 插件实现）

服务只监听 `127.0.0.1`，请求头带 `x-dao-token`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/state?domain=<domain>` | 返回当前映射、手动覆盖、实际体验、映射状态与最近实际链路；必须带 `plugin` 字段 |
| GET | `/page?domains=<d1>,<d2>,...` | 批量查询本页域名（最多 100 个）：插件分配节点、映射状态（node/direct/fallback/none）、实际链路与体验；v2.4.4 新增，旧插件缺失时扩展回退为逐域名 `/state` |
| POST | `/report` | 上报 `{schema, reportId, domain, url, nav:{ttfbMs,loadMs,dclMs,transferSize,startAt,status,failed,error}, resources:{count,bytes,maxMs,hosts:[{host,count,bytes,maxTtfbMs,maxMs,sampleUrl,sampleType,sampleStatus}]}, net:{v,collector,complete,mainFrame,hosts:[{host,requests,completed,failed,cached,failedNetwork,statuses,errors,ttfbP50Ms,ttfbP75Ms,sampleUrl,sampleType,sampleStatus}]}}`；`net` 为 v2.5.0+ 可选字段 |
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

1. 在 Chrome 加载扩展，点击工具栏图标，确认菜单顶部显示插件服务在线与端口。
2. 打开一个正常页面，悬停右侧吸附条：面板向左滑出，显示当前域名与路由按钮；移开后自动收起。
3. 点吸附条上的「完整面板」：确认服务状态、域名查询、路由详情与本页域名列表可用；按 `Esc` 收起。
4. 打开设置页关闭「允许网页吸附」：已打开网页上的吸附条立即消失；重新开启后恢复。
5. 把吸附条拖到屏幕左侧，打开另一个站点，确认吸附位置保持左侧并且记忆。
6. 等待 2.5 秒后检查插件面板「实际体验」列。
7. 把某个域名强制直连到不可达的站点，等页面加载失败；再次点扩展图标，确认菜单显示失败域名，点「代理」后刷新页面。
8. 在插件面板/`state.json` 确认 `overrides[domain]` 与映射变化。

## 权限说明

- `tabs`：读取当前标签页 URL，菜单显示当前域名并打开本页的完整面板；
- `webNavigation`：记录主文档加载失败；
- `webRequest`：只读观察本页请求的状态码、失败与首字节时间，供插件做真实可用性证据；
- `storage`：保存每个标签页的失败域名、吸附设置与 webRequest 采集开关；
- `host_permissions`：采集页面耗时、访问本机插件 HTTP 服务。
- 隐私边界：webRequest 只保留 host、资源 pathname、状态码、错误码与耗时；不读取 Cookie、请求头、请求体、页面标题，不发送 query/hash。

## 版本

- Chrome 扩展：`v1.4.3`（v1.4.2 起 `webRequest` 采集包含 XMLHttpRequest/fetch；v1.4.3 起页面加载后继续补报晚到资源，webRequest 聚合保留 10 分钟）
- 首个接入插件：`plugin-domain-best-node v2.5.0+`
- 兼容：插件 v2.4.3 及更早版本没有 `/page`，扩展会自动回退为逐域名 `/state`（本页列表仍可用，但没有实时实际节点与映射状态）；v2.5.0 之前没有 `net`/`sampleUrl` 字段，扩展仍按旧格式上报。

## 测试与隔离约束

上文的 `curl` 示例只用于手动确认接口；做扩展 E2E 时不要直接连真实的 `20125–20134` 或测速端口 `20124`。安全流程：

1. 把 `browser-extension/` 复制到仓库外的临时目录；
2. 只改临时副本 `background.js` 的 `TARGETS` 到高位端口（如 `32125`），并把 target `name` 改成测试专用名；
3. 用 Node `http` 写一个只监听该端口的 mock，实现 `/state`、`/page`、`/report`、`/override`；
4. 用独立 `--user-data-dir` 的 Chrome 加载临时副本，打开本地 mock 页面；
5. 断言 mock 收到的 `/report` 含 `net.hosts[].statuses`、`sampleUrl`、`nav.status`。
6. 纯逻辑测试：`node --test browser-extension/tests/webrequest.test.mjs`。

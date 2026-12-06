# 域名最优节点（Domain Best Node）

GUI.for.SingBox 插件：按**完整域名**为每个站点挑选「**对该站点真实可用且最快**」的出站，并缓存结果。

> v2.5.3 修复资源域真实证据在长尾纳管时丢失的问题：网页已经通过某个节点真实加载成功（webRequest 2xx / 内容侧 2xx 样本）时，插件在报告到达时就按当前实际链路算出证据（没有条目则先存为 pending），纳管和周期扫描时回填 `extension_real`；证据按两次报告的快照增量归因，不会把旧链路/旧页面的 2xx 算给新链路。CDN 反爬的 470/412/416 等 4xx 归类为「不可判定」，多请求资源域按 2xx 多数形成共识。扩展（v1.4.3）在页面加载后继续轮询并补报晚到的视频 XHR，webRequest 聚合保留时间从 60 秒延长到 10 分钟。
>
> v2.5.2 修复视频/CDN 资源域的证据链：扩展补采 XMLHttpRequest（视频 m3u8/分片、播放器 API），插件对多请求且尚未固定映射的资源域接受域名级 2xx 共识；避免 CDN 反爬导致「无可行节点」和播放器一直转圈/黑屏。
>
> v2.5.0 新增**真实体验闭环**：Chrome 扩展通过 `webRequest` 上报真实请求状态、失败与 TTFB；插件用扩展提供的真实资源 URL 复测候选，把真实页面/资源的 2xx/403 写成 `extension_real` 证据，并让真实 TTFB 作为独立评分项参与排序。资源域会先记录体验，再按每页/每小时预算逐步纳管。根路径 400/404 的 CDN 资源域不再直接显示「无可行节点」，而是改用真实资源路径判断。
>
> v2.4.4 新增**页面域名总览**：Chrome 扩展弹窗列出当前页面所有实际加载过的域名，并显示每个域名的「插件分配节点」与「实际连接节点」；插件新增 `GET /page?domains=...` 批量接口，记录每个域名最近一次真实链路（含 UDP/未纳管连接），用于对照 GUI 首页连接列表解释节点差异。
>
> v2.4.0 新增**实际体验反馈**：提供独立的 Chrome 扩展（早期版本使用 ScriptCat 用户脚本），把页面真实 TTFB、加载耗时和按域聚合的资源耗时上报给插件本地 HTTP 服务；直连实际体验慢会自动暂停直连并转代理，扩展弹窗也可以把当前域名强制直连/代理/恢复自动。
>
> v2.4.1 修复两个实际使用问题：切回代理/自动时关闭该域名旧连接（手动强制直连不关闭，避免直连不可达时断掉仍可用的代理连接）；体验上报按 Clash API 的实际连接链路归因，不再把旧代理连接的耗时误算成直连。
>
> v2.4.2 浏览器侧改为**独立 Chrome MV3 扩展**：工具栏弹窗与后台 Service Worker 不依赖网页成功加载，站点失败时也能填入失败域名并切换代理/自动；插件本地 HTTP 接口保持不变。
>
> v2.4.3 重做插件面板与扩展弹窗：面板运行状态按「路由 / 缓存与直连 / 运行」分组，域名缓存表精简为 9 列；扩展弹窗显示服务连接状态、路由结论与体验读数，无服务时给出排查清单；服务端口探测改为并行加超时。功能与接口不变。
>
> v2.3.0 新增**直连优先**：对每个已发现的代理域名，先用测速入口的直连用户名探测本机能否直连（收到任意 HTTP 响应即算可直连，含 401/403；407/超时/连接重置除外）。可直连就写入 `rs-direct` 规则集并跳过全部代理节点测速，直连缓存默认 24 小时；不可直连才进入原来的代理节点优化。注意：直连优先不比较直连与代理的速度，实际体验反馈就是为这个缺口准备的。
>
> v2.2.0 新增**首次连接加速**：可用性证据过期后，在 `ProvisionalTTL` 宽限期内继续沿用上次选中的节点（临时映射），后台重算完成后再切换或撤销；尚未算出结果的域名先走原规则目标闭包里的 **urltest 子组**（如「🎈 自动选择」）。v2.1.1 起采用 **available-first（可用性优先）**：先对全部候选做站点状态探测，只有新鲜 `2xx` 证据的节点才进入可行集；延迟/吞吐只在可行集内排序。没有可行节点时不固定、不按延迟猜测，回退原路由。

- 插件 id：`plugin-domain-best-node`
- 版本：`v2.5.3`
- 类型：`File`
- 入口文件：[plugin-domain-best-node.js](plugin-domain-best-node.js)
- 适用：GUI.for.SingBox（内置 sing-box 1.14.x 验证；仅支持 sing-box 1.14+）
- 语言：JavaScript（ESM，`export default (Plugin) => ({ ...hooks })`）

---

## 目录

- [功能特性](#功能特性)
- [工作原理](#工作原理)
- [安装](#安装)
- [配置项](#配置项)
- [判定规则](#判定规则)
- [面板与调试](#面板与调试)
- [运行机制细节](#运行机制细节)
- [已知限制](#已知限制)
- [验证记录](#验证记录)
- [开发说明](#开发说明)
- [变更记录](#变更记录)

---

## 功能特性

| 需求 | 实现 |
|---|---|
| 国内可直连域名自动直连 | 代理节点探测前先做一次直连探测；收到任意 HTTP 响应（含 401/403）即写直连映射，直接跳过几十个代理节点探测 |
| 直连缓存更长 | `DirectCacheTTL` 默认 1440 分钟（24 小时），到期后台重探测，期间继续沿用直连映射 |
| 以真实加载体验纠偏 | Chrome 扩展上报页面 TTFB/加载耗时（含按域资源耗时）；直连体验慢自动暂停直连并转代理，扩展悬浮条/完整面板可强制直连/代理/自动 |
| 用真实体验做可用性证据 | 扩展 `webRequest` 上报真实状态/失败；主文档或资源域达到共识阈值时写入 `extension_real` 证据，单条资源 4xx 不写入 |
| 真实资源路径复测 | 扩展给每个 host 一个真实资源 URL；资源域用它复测候选，主文档根路径全部 400/404 时第二轮兜底，解决 CDN 根路径假阴性 |
| 真实 TTFB 独立评分 | 真实 TTFB 作为独立评分项（`ExperienceWeight`，默认 25%），单样本减半，缓存/Service Worker/304 排除；只影响排序，不改变可用性判定 |
| 资源域逐步纳管 | 本页所有 host 先进入体验记录；资源域 entry 按每页/每小时预算创建，单次探测最多 12 个候选、每分钟最多 2 个资源任务 |
| 查看本页所有域名的节点 | 扩展采集页面实际加载的域名（主文档 + 资源），通过 `/page` 批量查询插件分配节点、映射状态、实际连接节点与体验；实际节点来自 Clash API 连接事件，含 UDP/未纳管连接 |
| 覆盖资源/API 子域 | 上报会按 host 聚合资源耗时；主页面快但静态资源或 API 慢时，对应直连域名也会被暂停 |
| 按实际连接归因 | 读取 Clash API 最新连接的 `chains[0]`，旧代理连接的慢体验不会误撤销直连映射 |
| 映射切换即生效 | 切回代理/自动或自动直连成功后关闭该域名旧连接；手动强制直连不自动关闭并给出警告 |
| 路由规则直接指定具体节点时不干预 | 命中 `route(具体节点)` 时跳过 |
| 规则指向出站组时从组内挑最优 | 取规则目标出站组的**递归闭包**（子组会继续展开），不再只取「最近出站组」的直属节点 |
| 未命中规则、走默认兜底时挑最优 | `route.final` 同样按递归闭包挑最优 |
| 前提：只对走境外节点的域名生效 | 实际链路为 direct/block/dns 时跳过 |
| 三种指标，全局切换 | `Latency` / `Quality` / `Balanced`（默认综合评分）；**只在可行集内排序**，切换后按已有可用性证据重选或重测 |
| 用当前请求域名测试 | 默认以 `https://<完整域名>[:端口]/` 为目标；资源域使用扩展上报的真实资源路径，主文档根路径全部 400/404 时第二轮改用真实路径 |
| 可用性优先 | 全部候选先做 Range 约 2KB / 2 秒的状态探测；`2xx` 才是 `ok`，根路径 403/451 默认 `ambiguous`，不当中毒节点 |
| 信息节点默认排除 | `InfoNodePattern` 默认命中「剩余流量 / 套餐到期 / 到期时间 / 距离下次重置」，在候选层直接排除 |
| 无可行节点不猜 | 可行集为空时不写入映射、撤销无新鲜 `ok` 证据的旧映射，回退原链路；可行集内没有吞吐样本时才在已 `ok` 节点内按延迟回退 |
| 小页面不卡死 | 根路径小于 64KB 等无法计速的站点，会在可行节点内按延迟回退并写映射，而不是永久 `no-valid-sample` |
| 首次连接不再等重算 | 可用性证据过期但仍在 `ProvisionalTTL` 宽限内时，继续沿用上次选中的节点（临时映射），后台重算完成后再切换/撤销 |
| 未算出结果先走自动选择 | 域名尚无有效映射时，先路由到原规则目标闭包里的第一个 **urltest 子组**（如「🎈 自动选择」）；待算出最优节点后自动切回节点规则 |
| 按域名缓存，默认 1 小时 | `CacheTTL` 是软 TTL；到期后台刷新时旧映射暂时沿用，临时映射超期后才撤销 |
| 过期条目不会立即删除 | 列表保留用于重试和查看详情；仅在超过 `MaxDomains` 的 LRU 清理、手动清空缓存或节点/规则失效时移除。未写入映射的条目不影响路由 |
| 新映射不重启内核即可生效 | 每节点一个 **local** 规则集文件，sing-box 文件监听热加载（约 100ms 防抖） |
| 避免频繁切换 | 20% 分数滞回；只有传输层 `network_error` 才计入全局熔断，站点 403/401/404/429/5xx 不再污染全局健康 |
| 调试信息完整保留 | 原链路、规则目标、递归候选、逐节点分类/置信度/来源/延迟/速度/HTTP 状态、可行集、映射状态、日志 |

额外能力：

- 面板展示所有策略组的当前选择、递归闭包节点数、健康通过数与被管控域名数。
- 支持 `IgnorePinGroups`，可与「节点智能切换」等会修改 Selector 的插件共存。
- 导出配置（共享到手机、同步 Gist 等）不会包含插件的注入内容。
- 注入失败自动回退原配置，不会导致内核无法启动。

---

## 工作原理

```
连接到达
  │
  ├─ 读取 Clash API /connections：metadata.host / rule / chains
  │
  ├─ 还原规则目标：
  │     rule = "rule_set=GeoLocation-!CN => route(🚀 节点选择)"
  │     候选 = 递归展开 🚀 节点选择（含 🎈 自动选择 等子组）后的全部叶子节点
  │
  ├─ 跳过判定（直连/拒绝、规则级固定、链路级手动固定）
  │
  ├─ 缓存有效（active）→ 直接使用
  │
  ├─ 直连缓存有效（mode=direct）→ 直接使用
  │
  ├─ 可用性证据过期但在 ProvisionalTTL 内 → 转 provisional，继续沿用上次节点
  │
  ├─ 无有效映射 → 立即加入 urltest 先行规则集（如 🎈 自动选择）
  │
  └─ 缓存失效/不存在 → 入队后台计算
        ├─ 直连优先：用直连用户名探测 https://<域名>/
        │     ├─ 任意 HTTP 响应（407 除外）→ 写 rs-direct.json，结束
        │     └─ 失败 → 继续代理节点探测
        ├─ 全候选可用性探测（Range 约 2KB / 2 秒）
        │     ├─ 2xx → ok（可行候选）
        │     ├─ 根路径 403/451 → ambiguous；同轮有 2xx 对照才升级 blocked
        │     ├─ 401/404/429/5xx/网络错误 → 对应分类，不写全局熔断
        │     └─ 结果写入 nodeAvailability 证据（带 TTL/置信度/来源）
        ├─ 延迟：复用可用性探测的 TTFB（只用于排序）
        ├─ 质量：仅在 ok 候选内选前 N 个 + incumbent + 上轮可行 + 轮转补测 → 串行下载
        ├─ 可行集 F = 新鲜 ok 且未被 blocked≥中 排除
        ├─ 在 F 内按指标排序 + 滞回选优
        ├─ F 为空 → 不固定、撤销旧映射、回退原路由（不按延迟猜测）
        ├─ 结果写入 state.json（含证据、可行集、verification）
        ├─ 域名写入对应节点的 local 规则集文件，并从先行规则集中移除
        └─ sing-box 文件监听热加载 → 新连接走可行且最优的节点
```

### 临时映射（provisional）与先行出站（v2.2.0）

- **临时映射**：`ok` 证据 TTL 为 15 分钟。证据过期时，如果 `now <= 证据过期时间 + ProvisionalTTL`（默认 1440 分钟），条目转为 `provisional`，`chosen` 保留、映射继续写入规则集；同时后台重算。重算成功 → `active`；无可行节点 → `unavailable`；超出宽限 → `stale` 并撤销映射。
  - 重启时 `pruneLoadedEvidence` 会保留 `chosen/lastChosen` 在宽限内的过期 `ok` 证据，`validateCachedEntries` 再把它转成 `provisional`，因此重启后的**第一条连接**就能走上次的最优节点。
  - 允许清单内的 `stale`（证据过期/内核或监控停止/计算超时）可按 `lastChosen` 复活；`规则变化`、`节点不存在`、`无可行节点` 等不会复活。
  - 临时映射可能指向已经失效的节点；首次连接若卡顿，随后触发的重算会重新探测并纠正。`ProvisionalTTL=0` 可关闭。
- **先行出站**：注入时为配置中每个含可用叶子的 `urltest` 组建一个规则集文件 `rulesets/fb-<slot>.json` 和一条路由规则（`clash_mode: rule`，默认仅 TCP），排在节点规则之后。域名尚无有效映射（新域名、stale、failed）时，插件立即把它放进对应规则集；`computeJob` 成功写出节点映射后移除。
  - 目标选择：从域名命中的规则目标出发做 BFS，取第一个 `urltest` 子组；如果规则目标本身就是 `urltest`，不生成先行路由（原路由已经走 urltest）。
  - 手动固定的组仍按 `ManualPinPolicy` 跳过，不会因为先行出站绕过固定；`unavailable`（已算出无可行节点）不进入先行出站，保持「不猜」契约。
  - **全新域名的第一条连接无法改道**：插件只能从 Clash API 事后发现该域名；先行规则对检测后的后续连接/下一次访问生效。

### 注入点

`onBeforeCoreStart(config, profile)` 在每次内核启动前执行（导出配置不会经过该钩子），插件会向生成的 sing-box 配置追加：

1. **一个混合测速入口**：

   ```json
   {
     "type": "mixed",
     "tag": "dao-test-in",
     "listen": "127.0.0.1",
     "listen_port": 20124,
     "users": [
       { "username": "daou0", "password": "dao-..." },
       { "username": "daou1", "password": "dao-..." },
       { "username": "daoud", "password": "dao-..." }
     ]
   }
   ```

   每个候选节点对应一个用户名；v2.3.0 另加一个 `<prefix>ud`（如 `daoud`）直连探测用户名。

2. **测速路由**（位于所有业务规则之前）：

   ```json
   { "action": "route", "auth_user": "daoud", "outbound": "direct" }
   { "action": "route", "auth_user": "daou0", "outbound": "🇭🇰 HK香港-1" }
   ```

3. **每个可代理节点一个 local 规则集**：

   ```json
   {
     "tag": "dao-rs-0",
     "type": "local",
     "format": "source",
     "path": "<GUI目录>/data/third/plugin-domain-best-node/rulesets/rs-0.json"
   }
   ```

   文件内容为 `{"version":1,"rules":[{"domain":["a.com","b.com"]}]}`；为空时写 `{"version":1,"rules":[]}`。插件先写 `.tmp` 再原子替换，sing-box 监听所在目录，替换后自动重载。

4. **节点路由**（位于 profile 中 `InsertionPoint` 所在位置，即开头的 sniff / 全局守卫与广告拦截等规则之后、业务分流规则之前）：

   ```json
   {
     "action": "route",
     "clash_mode": "rule",
     "network": "tcp",
     "rule_set": ["dao-rs-12"],
     "outbound": "🇭🇰 HK香港-1"
   }
   ```

   - `clash_mode: "rule"`：切到全局/直连模式时插件自动让路。
   - `network: "tcp"`：默认不破坏已有的 QUIC 拦截规则（可通过 `IncludeUDP` 关闭）。
   - 若原配置存在 `protocol` 规则却没有 `sniff` 规则，插件会自动插入一条 `{"action":"sniff"}`，否则 `protocol` 规则永远不会命中。
   - 插入位置优先按 profile 中 `InsertionPoint` 之前的实际规则数计算（跳过未启用规则与指向未启用入站的规则）；没有 `InsertionPoint` 时回退为「跳过开头 sniff / 全局守卫（含 `network: icmp`）」的启发式位置。

5. **先行路由**（v2.2.0，排在节点路由之后、业务规则之前）：

   ```json
   {
     "action": "route",
     "clash_mode": "rule",
     "network": "tcp",
     "rule_set": ["dao-rs-fb-0"],
     "outbound": "🎈 自动选择"
   }
   ```

   - 每个含可用叶子的 `urltest` 组对应一个 `rulesets/fb-<slot>.json` 与一条先行规则；`UrltestFallback` 关闭时不生成。
   - 文件内容与节点规则集相同，只包含「尚未算出结果」的域名；算出节点映射后立即移出。
   - 规则集文件写失败时跳过该条先行规则，不影响其它注入。

6. **直连路由**（v2.3.0，排在节点路由之前、业务规则之前）：

   ```json
   {
     "action": "route",
     "clash_mode": "rule",
     "network": "tcp",
     "rule_set": ["dao-rs-direct"],
     "outbound": "direct"
   }
   ```

   - 测速入口额外增加一个 `<prefix>ud` 用户名，并注入 `auth_user=<prefix>ud → direct` 的测速路由，用于直连探测。
   - 直连成功的域名写入 `rulesets/rs-direct.json`，同时从所有节点/先行规则集中移除；文件写失败时本次不注入直连规则。
   - 直连路由排在节点规则之前，因此直连判定优先于域名级节点映射；profile 中位于插件插入点之前的用户规则仍然优先。

注入前会校验缓存条目：代理条目检查节点是否仍存在、规则目标组是否存在、选中节点是否仍在递归闭包中、候选指纹是否一致；直连条目单独检查直连证据与 `DirectCacheTTL`，不依赖代理节点闭包。证据过期但仍在 `ProvisionalTTL` 宽限内的条目会转为 `provisional`（直连条目在宽限内继续直连并后台重探测），允许清单内的 `stale` 条目可按 `lastChosen` 复活。同时用**原始路由规则的整体指纹**检测规则目标变化：任何规则改动都会让全部 active/provisional 缓存失效，下一次访问时重新按新规则学习，避免域名被旧映射持续劫持。任何异常都回退原配置。

### 为什么不用「切换策略组选中节点」

一个 Selector 的选中节点是**全局**的，无法按域名区分；而 sing-box 的路由规则是静态的，动态增加 `domain` 规则必须重启内核。插件的做法是把「域名 → 节点」写进**按节点划分的本地规则集**，利用 sing-box 的规则集文件热更新能力，在不重启内核的情况下实现按域名分流。

---

## 安装

### 方式一：从自建插件源安装（推荐）

GitHub 公开源（GUI「插件」页 → 右上角设置 → 插件源）：

```text
https://raw.githubusercontent.com/bonaluo/singboxgui/main/plugins.json
```

本机/局域网 Gitea 源（产物也从 Gitea 下载，避免 GitHub raw 波动）：

```text
https://gitea.asus.internal/bonaluo/singboxgui/raw/branch/main/plugins.gitea.json
```

刷新插件源后，在插件中心找到「域名最优节点」，点「添加」。GUI 会下载构建产物到 `data/plugins/plugin-domain-best-node.js`，并写入插件条目。

> 从 GitHub 源首次切换到 Gitea 源时，GUI 对次版本/补丁版本更新只更新 `version/hash`，不会替换已安装条目的 `url`。请完全退出 GUI 后，把 `data/plugins.yaml` 中该插件的 `url` 改为 Gitea 产物地址，再启动、刷新插件源并更新。

### 方式二：手动安装

1. 把 [plugin-domain-best-node.js](plugin-domain-best-node.js) 复制到 `<GUI目录>/data/plugins/`。
2. 在客户端**完全退出**时，把 [plugins.entry.yaml](plugins.entry.yaml) 的条目合并进 `<GUI目录>/data/plugins.yaml`。按 `id` 替换旧条目，不要重复追加。
3. 重启客户端。

> `data/plugins/` 下的副本是客户端实际加载的文件；本仓库是源码与文档的版本管理源。修改后需要同步复制。
> 如果客户端仍在运行（关闭窗口不等于退出），它会在保存插件状态时用内存中的旧列表覆盖 `plugins.yaml`。

### 启动插件

在「插件」页应出现 **域名最优节点**。插件默认处于停止状态（`AutoStartup` 默认关闭）。

- 右键插件 →「启动」；如果内核尚未注入，会提示重启内核 → 同意后注入。
- 首次注入会新增 **1 个本地端口**（默认 20124）、「节点数量」个 `rs-*` local 规则集，以及每个含可用叶子的 `urltest` 组一个 `fb-*` 先行规则集与对应先行路由（`UrltestFallback` 关闭时不生成）。
- 如需以后启动 GUI 时自动运行，打开配置项「跟随 GUI 自动启动」。

### 升级

推荐在插件中心先刷新插件源，再在插件详情点「更新」；GUI 会按 `version/hash` 下载新 js 并热重载代码。

发布流程见仓库根目录 README「发布流程（Gitea 优先）」：先推 Gitea 并验证，确认 GUI 更新成功后再推 GitHub。

手动升级：

1. 用新版本覆盖 `data/plugins/plugin-domain-best-node.js`。
2. 在插件页右键 →「重新加载」，或重启客户端。
3. v1 → v2 的旧缓存会在加载时迁移为「待重新计算」，不会套用旧语义。
4. 注入结构变化（新增规则集/测速用户名）时，升级后需要重启内核一次。
5. v2.1.x 升级到 v2.2.0：若状态文件中仍保留选中节点的过期 `ok` 证据，下次内核启动会自动转成临时映射；旧版加载时会清理过期证据，这类条目可能已没有证据，首次访问会重新学习，之后再重启即可享受临时映射加速。
6. v2.2.x 升级到 v2.3.0：直连优先默认开启，升级后需要重启内核一次，注入直连测速用户名和 `rs-direct` 规则集；不想自动直连可把 `DirectFirst` 设为关闭。旧缓存中的代理映射会在重启后继续生效，已存在的直连条目需要新的注入结构才能写入。
7. v2.3.0 升级到 v2.4.2：复制新 `plugin-domain-best-node.js` 并重新加载插件/GUI 即可；实际体验上报服务在 GUI 侧启动，**不需要重启内核**。浏览器侧是独立项目 `browser-extension/`，按自己的 README 以「加载已解压的扩展程序」方式加载 Chrome 扩展；插件元数据会自动补齐 `Experience*` 配置项。

### 从旧 id 迁移

旧版本使用 id `domain-best-node`；自建插件源版本使用 `plugin-domain-best-node`。两者不能同时启用（会重复注入 `dao-*` 规则）。

1. 完全退出 GUI（确认任务管理器里没有 `GUI.for.SingBox.exe` 与 `sing-box.exe`）。
2. 备份 `data/plugins.yaml`、`data/third/domain-best-node/`、`data/user.yaml`。
3. 从 `data/plugins.yaml` 删除 `- id: domain-best-node` 整个条目。
4. 把 `data/third/domain-best-node/` 复制为 `data/third/plugin-domain-best-node/`（保留缓存与规则集）。
5. 把 `data/user.yaml` 中 `pluginSettings.domain-best-node` 复制为 `pluginSettings.plugin-domain-best-node`。
6. 启动 GUI，从插件源安装 `plugin-domain-best-node`，再重启内核一次让注入按新配置重建。
7. 确认旧规则集目录与旧条目不再被引用后再删除旧目录。

### 卸载

1. 关闭客户端。
2. 从 `data/plugins.yaml` 删除 `- id: plugin-domain-best-node` 整个条目。
3. 删除 `data/plugins/plugin-domain-best-node.js`。
4. 删除 `data/third/plugin-domain-best-node/`（状态与规则集文件）。
5. 重启客户端与内核（确保内核配置中不再引用 `dao-*` 规则集）。

---

## 配置项

在插件页右键 → 「配置插件」中修改。

| 键 | 默认 | 说明 |
|---|---|---|
| `AutoStartup` | `false` | 跟随 GUI 自动启动；默认关闭。停止状态下不注入分流规则 |
| `MetricType` | `Balanced` | `Latency` 延迟 / `Quality` 下载质量 / `Balanced` 综合评分。只在可行集内排序；切换后按已有可用性证据重选，无证据的条目重新测试 |
| `CacheTTL` | `60` | 域名缓存软 TTL（分钟）；到期后台刷新期间旧映射暂时沿用，临时映射超期后才撤销 |
| `ProvisionalTTL` | `1440` | 临时映射宽限（分钟）。可用性证据过期后，在宽限期内继续沿用上次选中的节点；`0` = 关闭。从证据过期时刻起算 |
| `UrltestFallback` | `true` | 未算出结果时先路由到原规则目标闭包里的第一个 urltest 子组。修改需重启内核；全新域名的第一条连接无法改道 |
| `DirectFirst` | `true` | 直连优先。先用直连用户名探测域名能否从本机直连（任意 HTTP 响应，含 401/403；407/超时/重置除外），可直连就写 `rs-direct` 并跳过代理节点测速。修改需重启内核 |
| `DirectCacheTTL` | `1440` | 直连判定缓存（分钟），默认 24 小时；到期后台重探测，期间继续沿用直连映射。范围 1–43200 |
| `ExperienceEnabled` | `true` | 开启实际体验上报：本机 127.0.0.1 HTTP 服务，接收 Chrome 扩展上报的页面 TTFB/加载耗时 |
| `ExperiencePort` | `20125` | 体验上报服务起始端口；被占用时向后尝试 10 个端口。Chrome 扩展按同一范围自动发现 |
| `ExperienceSlowMs` | `800` | 实际体验慢阈值（毫秒）：TTFB 超过该值或加载耗时超过 3 倍，暂停直连并转代理 |
| `ExperienceBlockMinutes` | `360` | 实际体验慢后暂停直连的时长（分钟），默认 6 小时；浏览器菜单强制直连不受限制 |
| `ExperienceRealEvidence` | `true` | 把扩展 webRequest 采集的真实 2xx/403/网络失败写成 `extension_real` 证据；只接受域名级共识 |
| `ExperienceWeight` | `25` | 真实 TTFB 独立评分权重（%），范围 0–60；0 = 关闭真实 TTFB 排序项 |
| `RealPathProbe` | `true` | 使用扩展上报的真实资源 URL 复测；资源域没有真实路径时跳过探测并保留旧映射 |
| `ResourceDomains` | `true` | 纳管本页资源域；所有 host 先记录体验，entry 创建受下面预算限制 |
| `ResourceDomainMax` | `300` | 资源域 entry 软上限；超出后优先淘汰最久未使用的资源域 |
| `ResourceOnboardPerReport` | `6` | 单次页面报告最多新建几个资源域 entry |
| `ResourceOnboardPerHour` | `40` | 跨页面累计每小时最多新建资源域 entry 数 |
| `ResourceProbePerMinute` | `2` | 资源域计算任务每分钟启动上限；主文档不受限 |
| `ResourceProbeCandidates` | `12` | 资源域每轮最多探测的候选数；优先保留健康、历史可行与当前节点 |
| `ResourceProbeCooldownMinutes` | `360` | 资源域 active 后主动重探的冷却时间；慢/失败/证据过期仍会触发 |
| `ResourceQualityProbe` | `false` | 资源域是否做下载质量测速；默认只做可用性 + TTFB |
| `ProbeUrlMaxAgeDays` | `7` | 真实资源 URL 有效期（天）；过期后等下次页面加载重新采样 |
| `LatencyConcurrency` | `8` | 延迟测试与可用性探测的并发数（可用性探测上限 8） |
| `LatencyTimeout` | `3000` | 单节点延迟测试超时（毫秒），失败会重试一次 |
| `QualitySampleMs` | `3000` | 单节点下载采样时长（毫秒） |
| `QualityMaxKB` | `2048` | 单节点最大下载量（KB），达到上限主动断开 |
| `QualityPreFilterMax` | `6` | 质量/综合评分优先测速的可行节点数；incumbent、上轮可行节点与轮转补测不受该上限限制。0 = 全部可行节点 |
| `TestPort` | `20124` | 单个测速入口的起始端口，自动探测空闲端口。修改需重启内核 |
| `ManualPinPolicy` | `chain` | 手动固定判定，见[判定规则](#判定规则) |
| `IgnorePinGroups` | `["节点选择","Select"]` | 命中关键词/正则的策略组不参与固定判定；默认忽略「节点选择 / Select」，与「节点智能切换」共存 |
| `ExcludeNodes` | `[]` | 可选。命中关键词/正则的节点不作为候选；默认不排除任何节点 |
| `InfoNodePattern` | `["剩余流量","套餐到期","到期时间","距离下次重置"]` | 信息节点关键词/正则；命中后**在候选层直接排除**。清空后不排除任何信息节点 |
| `IncludeUDP` | `false` | 是否同时接管 UDP（QUIC）。修改需重启内核 |
| `MaxDomains` | `2000` | 最大缓存域名数，超出按 LRU 清理 |
| `LogRetention` | `2000` | 调试日志保留条数 |
| `VerboseLog` | `false` | 输出详细控制台日志（DevTools） |

---

## 判定规则

### 1. 跳过条件

| 情况 | 判定 | 结果 |
|---|---|---|
| 实际链路叶子是 `direct` / `block` / `dns` | 直连/拒绝 | 跳过 |
| 路由规则的 outbound 是具体节点 | 规则级固定 | 跳过 |
| 路由规则的 outbound 不存在或为 `GLOBAL` | 无法判定 | 跳过 |
| 链路中某个 `Selector` 的当前选择是具体节点且不是默认项 | 链路级固定 | 按策略跳过 |
| 链路中某个 `Selector` 指向子组或 `urltest` | 自动选择 | 继续优化 |
| 候选闭包为空 | 无候选 | 跳过 |

### 2. `ManualPinPolicy` 三种口径

以 `chains = [🇹🇼 TW台湾-2, 🎈 自动选择, 🚀 节点选择]`、规则目标为 `🚀 节点选择` 为例：

- `chain`（默认）：检查规则目标**之前**的 Selector。若 `🎈 自动选择` 被手动固定到具体节点 → 跳过；规则目标 `🚀 节点选择` 自身的选择由插件按域名覆盖。
- `rule`：只检查「路由规则的 outbound 是否直接是具体节点」，组内怎么选都不管。
- `strict`：链路中任意 Selector（含规则目标本身）只要不是默认状态就跳过。

### 3. 与「节点智能切换」插件的关系

`plugin-smart-proxy-switcher` 会通过 Clash API 修改策略组的选中节点，这在数据上等同于「手动固定」。如果同时使用：

- 默认配置已把 `节点选择` / `Select` 加入 `IgnorePinGroups`，两者可以直接共存；
- 如果该插件管的是其他组，把对应组名加入 `IgnorePinGroups`；
- 或把 `ManualPinPolicy` 改为 `rule`（只认路由规则直接指向具体节点）。

### 4. 候选范围：规则目标出站组的递归闭包

插件以连接命中的规则目标（或 `route.final`）为根，递归展开其中的 `selector` / `urltest` 子组，收集全部可代理叶子节点。

| 链路 | 是否管控 | 候选 |
|---|---|---|
| `[direct, 全球直连]` | 否 | - |
| `[block, 全球拦截]` | 否 | - |
| `[具体节点]`（路由规则直接指向节点） | 否 | - |
| `[日本01, 节点选择]`（节点选择手动固定到日本01） | 否（strict）/ 是（chain：目标组本身不算固定） | 节点选择的递归闭包 |
| `[台湾03, 台湾]`（台湾是 URLTest） | 是 | 台湾组的递归闭包 |
| `[日本01, 自动选择, 节点选择]` | 是 | 节点选择 + 自动选择的递归闭包 |
| `[美国03, 自动选择, 节点选择, 漏网之鱼]`（final） | 是 | route.final 的递归闭包 |

规则：

- 递归展开所有子组，直接叶子节点去重。
- 排除 direct/block/dns、`ExcludeNodes` 命中的节点、`InfoNodePattern` 命中的信息节点、未注入槽位的节点。
- 信息节点（「剩余流量 / 套餐到期 / 到期时间 / 距离下次重置」等）**默认在候选层排除**，不再依赖 204 探测碰运气；需要让它们参与时清空 `InfoNodePattern`。
- 路由规则直接指向具体节点 → 不管控。
- 链路中存在手动固定的 `Selector` → 按 `ManualPinPolicy` 跳过。

---

## 面板与调试

插件卡片「运行」打开面板：

- **运行状态**：监控/注入状态、跟随启动、最优类型、缓存 TTL、临时映射宽限、注入方式（本地规则集与先行规则集数量）、测速入口、缓存数、队列/进行中、节点健康通过数。
- **域名缓存**：
  - 域名、状态（缓存有效/**直连**/临时沿用上次节点/刷新中/已过期（沿用）/已过期/计算中/无可行节点/无可评分节点）、类型、可用性（ok/候选，直连条目显示「直连」）、最优节点（直连条目显示「直连」，未固定时显示「未固定」）、延迟、速度、评分、规则目标、候选数、命中规则、过期时间、映射（✅ 代理节点可用性证据有效且已写入 / 🔗 直连已验证并写入 / ⚠️ 临时沿用上次节点或软 TTL 已过期但沿用 / ↗️ 尚未算出结果，先行路由至 urltest 组 / ⏳ 未写入或未固定 / 暂停）。
  - 「详情」展示：原链路、规则目标、递归候选闭包、缓存指纹、可用性计数、可行节点、选择证据（分类/来源/置信度/有效期）、映射状态（含临时沿用/先行路由）、临时映射宽限至（provisionalUntil）、先行出站（fallbackTag）、链路信息（路由规则已变化时显示 scopeInvalid）、无可行节点原因、逐节点分类/置信度/来源/延迟/速度/字节/HTTP 状态/TTFB/错误。
- **策略组选择**：类型、当前选择、默认项、固定判定、闭包节点数、健康通过数、管控域名（生效/缓存）。
- **调试日志**：跳过原因（含具体固定组与选中节点）、计算开始/完成/保持、规则集写入、注入结果。

菜单项：**启动 / 停止 / 清空缓存 / 重新计算全部 / 重启内核**。

### 数据位置

| 路径 | 内容 |
|---|---|
| `data/third/plugin-domain-best-node/state.json` | 域名缓存、测试结果、日志、归档、节点健康/熔断状态、实际体验/手动覆盖、最近实际连接（`lastRoute`） |
| `data/third/plugin-domain-best-node/state.json.bak` | 上一次成功保存的备份 |
| `data/third/plugin-domain-best-node/rulesets/rs-<slot>.json` | 每个节点的 local 规则集文件 |
| `data/third/plugin-domain-best-node/rulesets/fb-<slot>.json` | 每个 urltest 组的先行规则集文件（v2.2.0） |
| `data/third/plugin-domain-best-node/rulesets/rs-direct.json` | 直连域名规则集（v2.3.0） |
| `data/.cache/plugin-domain-best-node/` | 质量测速临时文件（测试后立即删除） |

---

## 实际体验上报（Chrome 扩展，v2.5.0）

直连探测只能证明「能连上」，不能证明「用起来快」。为了让判定更贴近实际体验，插件提供一个本机 HTTP 服务，由独立的 Chrome 扩展上报真实页面耗时。

> **浏览器侧是仓库顶层的共享项目**：[browser-extension/](../../browser-extension/)。它作为通用网络体验代理，不只服务本插件；本插件只是第一个 target。Chrome 扩展是独立项目，不写入 sing-box 插件源码，也不随插件加载；sing-box 插件只保留本地 HTTP 接口。

### 1. 安装 Chrome 扩展

1. Chrome 打开 `chrome://extensions`，开启右上角「开发者模式」。
2. 点「加载已解压的扩展程序」，选择仓库的 `browser-extension/` 目录。
3. 固定扩展图标到工具栏。详细说明见 [browser-extension/README.md](../../browser-extension/README.md)。
4. 插件配置里保持「实际体验上报」开启（默认开启），端口默认 `20125`。

扩展的 content script 会在页面 `load` 后约 2.5 秒上报一次，background 在转发前用 webRequest 补充真实状态：

- 当前页面的 Navigation Timing：TTFB、DOMContentLoaded、load、transferSize、HTTP 状态、开始时间。
- 按 host 聚合的 Resource Timing：请求数、字节数、最大 TTFB、最大耗时（最多 30 个 host）。
- 每个 host 的真实资源样本：`sampleUrl`（origin + pathname，剥离 query/hash）、`sampleType`、`sampleStatus`。
- webRequest（默认开启）：每个 host 的真实请求数、状态码分布、网络失败、缓存命中、p50/p75 TTFB；主文档失败时由 background 单独上报。

### 2. 扩展菜单、吸附悬浮条与完整面板

点击工具栏扩展图标会弹出小菜单：显示插件服务状态与当前页面域名；如果本标签页上次加载失败，会显示失败域名和「直连 / 代理 / 自动」快捷按钮，所以**网站打不开时也能改回代理/自动**。手动覆盖保存在 `state.json`，重启插件后仍有效。

正常网页还可以使用：

- **吸附悬浮条**：默认贴在页面右侧，鼠标悬浮时滑出「直连 / 代理 / 自动」三个按钮，移开自动收起；在悬浮条上可以把当前域名：
  - **强制代理**：撤销直连映射，按代理节点优化。
  - **强制直连**：直接写入手动直连证据（不依赖探测），并清除该域名的「直连暂停」。
  - **恢复自动**：撤销手动覆盖，交回直连/代理策略。
  拖动悬浮条可切换到左侧，位置会被记住；可在扩展设置页关闭吸附。
- **完整面板**：点击悬浮条的「完整面板」或扩展图标菜单里的「完整面板」，在页面内浮层中查询任意域名，查看路由结论、实际体验与本页域名列表。v2.4.4 起列表包含主域名 + 页面 `performance` 资源里实际加载过的子域名（最多约 30 个），每行显示插件分配节点和当前连接实际节点；两者不一致会加 ⚠。点击任意一行即可查询/切换该域名。实际节点来自 Clash API `/connections` 的 `chains[0]`，并会记录 UDP/QUIC 和未纳管连接；「未知」表示当前没有活动连接且没有历史记录。列表通过 `GET /page?domains=...` 一次批量获取；旧版插件没有该接口时扩展自动回退为逐域名 `/state`。

### 3. 插件如何用这些数据

- **真实 2xx/403 → 可用性证据**：主文档 2xx 写 `ok/high`、403/451 写 `blocked/high`；资源域要求 pinned 上下文下 ≥2 条 2xx、无 4xx/5xx/网络失败，或单条 2xx 写 `ok/medium`。单条资源 4xx、400/404/405/410/501、缓存/304/Service Worker 响应不写域名级证据。
- **真实资源路径 → 复测候选**：资源域只用真实资源 URL 探测；主文档根路径全部 400/404 时用真实路径重测一轮。路径无效会显示「探测路径无效」，不会误报节点不可用。
- **真实 TTFB → 独立评分**：只在被观测节点上有样本；按 `ExperienceWeight` 与探测评分混合，单样本减半，缓存/304/Service Worker 排除，真实慢会降权。
- **直连慢 → 自动转代理**：直连条目的页面 TTFB ≥ `ExperienceSlowMs`（默认 800ms）或加载耗时 ≥ 3 倍阈值时，暂停直连（`ExperienceBlockMinutes`，默认 6 小时）并立即触发代理节点优化。
- **子资源/API 慢 → 对应域名也转代理**：按 host 聚合的资源耗时命中阈值时，会暂停该 host 的直连映射（例如主页面快、`github.githubassets.com` 或 `api.github.com` 慢）。
- **代理慢 → 重新挑节点**：代理条目连续 2 次上报超过阈值时，强制重新计算该域名。
- 手动覆盖优先于自动判定；强制直连不会被体验上报撤销。

### 4. 本地服务接口

服务只监听 `127.0.0.1`，端口从 `ExperiencePort` 开始向后探测 10 个；请求头需要 `x-dao-token: dao-experience-v1`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/state?domain=<domain>` | 返回当前映射、手动覆盖、实际体验、映射状态与最近实际链路 |
| GET | `/page?domains=<d1>,<d2>,...` | 批量查询（最多 100 个域名）：每个域名的模式、状态、分配节点、映射状态、体验与真实链路；v2.4.4 新增 |
| POST | `/report` | 上报 `{schema, reportId, domain, url, nav:{ttfbMs,loadMs,dclMs,transferSize,startAt,status,failed,error}, resources:{count,bytes,maxMs,hosts:[{host,count,bytes,maxTtfbMs,maxMs,sampleUrl,sampleType,sampleStatus}]}, net:{v,collector,complete,mainFrame,hosts:[{host,requests,completed,failed,cached,failedNetwork,statuses,errors,ttfbP50Ms,ttfbP75Ms,sampleUrl,sampleType,sampleStatus}]}}`；旧字段保持兼容 |
| POST | `/override` | `{domain, mode:"auto"\|"direct"\|"proxy"}`，来自浏览器菜单 |

> 固定 token 只用于避免本机其它程序误调用，不构成强安全边界；服务只绑定 127.0.0.1。

---

## 运行机制细节

1. **规则集热更新**
   - 每个节点一个 `local` + `source` 规则集，sing-box 监听其所在目录。
   - 插件先写 `rs-N.json.tmp`，再原子替换 `rs-N.json`；sing-box 约 100ms 防抖后重载。
   - 重载失败时 sing-box 保留旧规则，不会中断路由；启动时若文件缺失会启动失败，因此注入前会先写好全部文件。
   - 写入失败的槽位不会被规则引用，避免内核启动失败。

2. **可用性探测与质量测速**
   - 单个 `mixed` 测速入口，每节点一个 `users` 用户名；测速请求通过 `http://用户名:密码@127.0.0.1:<port>` 发出。
   - sing-box 对 HTTP/SOCKS 用户认证写入 `metadata.User`，路由规则用 `auth_user` 把请求固定到对应节点。
   - **可用性探测**：全部候选并发（≤8）发 `Range: bytes=0-2047`，2 秒采样；只有 200/206 记为 `ok`，根路径 403/451 默认 `ambiguous`。Range 取小值是为了让站点在采样窗口内自然完成、保留状态码；主动取消（超时/达到大小上限）时 `Plugins.Download` 不返回状态码，结果记为 `ambiguous`，不会误判为 `ok`。若已收到部分响应体但状态码丢失，会补一次无 body 的 `HttpHead` 取状态（HEAD 2xx 记 `ok`，403/451 仍 `ambiguous`，405/501 `ambiguous`）。
   - **延迟排序**：直接复用可用性探测的 TTFB（包括本轮被取消但已收到首字节的节点），不再单独跑一轮全候选延迟测试；只有 2xx 但没有 TTFB 的少数节点才补测延迟。缺少延迟时按探测采样时长作保守惩罚。
   - **质量测速**：只对新鲜 `ok` 候选串行下载；首次计算只测预筛的 N 个；后续刷新最多再带上轮可行集 3 个与轮转 3 个，避免单轮串行几十个下载。
   - `Range` 限流、按时长/大小取消，按字节/耗时计算吞吐；质量测速只接受 200/206 且不少于 64KB 的响应；主动取消但已下载不少于 64KB、且未硬超时/明显超时时按部分样本计速。
   - 可行集内没有有效吞吐样本时（例如根路径小于 64KB），在已确认 `ok` 的节点内按延迟回退并写映射；`blocked`/`unknown` 节点不会因延迟回退复活。
   - 测速连接会被插件按 `metadata.type = mixed/dao-test-in` 过滤，不会自我触发计算。

3. **直连优先（v2.3.0）**
   - 测速入口新增 `<prefix>ud` 用户名，路由 `auth_user=<prefix>ud → direct`；直连探测请求 `https://<域名>[:端口]/`，Range 2KB / 2 秒。
   - 收到任意 HTTP 状态码（407 除外）即认为可直连；成功后写 `rs-direct.json`，从节点/先行规则集移除，跳过全部代理节点探测。
   - `DirectCacheTTL` 到期后由 sweep/连接触发后台重探测；探测成功续期，失败则撤销直连并回到代理节点优化。证据过期但在 `ProvisionalTTL` 宽限内时继续直连。
   - 直连路由排在节点路由之前；`DirectFirst=false` 时不注入直连用户名/规则，已有直连条目在下一次注入时退回代理优化。

4. **健康探测与熔断分层**
   - 对 `https://www.gstatic.com/generate_204` 做中立健康探测；成功缓存 10 分钟，失败 60 秒后允许重测，连续网络失败 3 次才写 10 分钟全局熔断。
   - 全局熔断**只由传输层 `network_error` 驱动**；站点 403/401/404/429/5xx 只影响该域名的证据，不会污染节点全局健康。
   - 健康探测结果只影响探测顺序，不作为可用性硬过滤；信息节点已由 `InfoNodePattern` 在候选层排除。

5. **选优与稳定性**
   - 可行集 F 只包含新鲜 `ok` 且未被 `blocked`（中/高置信度）排除的节点。
   - 延迟指标：挑战者需至少快 15% 且快 10ms 才替换当前节点。
   - 质量/综合评分：挑战者分数需高出 20% 才替换。
   - 没有可行节点时不固定、不按延迟猜测；撤销无新鲜 `ok` 证据的旧映射并回退原链路。
   - `blocked` 证据按置信度保留 10/30 分钟，`ambiguous`/网络错误约 5 分钟，`ok` 15 分钟；过期证据不参与可行集。

6. **重算期间**
   - 已有映射（active/provisional）继续保留在规则集中，不会短暂回退到原链路。
   - 若连接命中的是插件自己的规则（旧映射尚未热更新），使用 state 中记录的**原链路**继续计算，不会误判为「规则级固定」。
   - 规则/候选闭包变化通过指纹检测：变化时立即移除旧映射并重新计算。

7. **临时映射与先行出站（v2.2.0）**
   - 证据过期时先尝试 `markProvisional`：`now <= 证据过期时间 + ProvisionalTTL` 且 chosen 最新证据仍为 `ok`、节点仍在槽位/闭包内、指纹一致，则条目转为 `provisional`，映射保留；否则撤销。
   - 启动校验会把 `active`/`provisional`/允许清单内的 `stale` 统一校验：结构失效撤销、宽限内过期转 provisional、证据仍新鲜则恢复 active。加载时保留 chosen 的过期 `ok` 证据，避免重启后判定失效。
   - 无有效映射的域名（新域名、stale、failed）入队时立即调用 `ensureFallbackFor`，按原规则目标 BFS 找第一个 urltest 子组并写入 `fb-<slot>.json`；计算成功后 `applyMapping` 从先行列表移除。`unavailable` 不先行，手动固定组不会被绕过。
   - 先行文件与节点文件使用独立的写入队列（`fb-*` 与 `rs-*` 不共享 key），连续写失败会跳过对应规则。

8. **状态与注入**
   - 只有运行状态下才注入；停止状态 `onBeforeCoreStart` 返回原配置。
   - 停止/禁用时清空规则集文件并保存；如内核仍含注入项会提示重启内核移除。
   - 状态保存采用 `tmp → 原子替换`，并保留 `.bak`；主文件损坏时自动从备份恢复。
   - 所有菜单动作、配置变更与保存入口都会先等待状态加载完成，热重载后的新实例不会用空状态覆盖磁盘缓存。
   - 插件热重载、附着到已运行内核时，会先从 state 恢复域名缓存，再从 `data/sing-box/config.json` 反向恢复前缀、槽位、用户名与测速端口，重建的规则集不会丢失已有映射。
   - 运行时映射为空（尚未注入、内核未运行或热更新后尚未恢复）时，所有计算任务直接跳过并保留缓存与映射，不会把「无候选」当成真实结果；「重新计算全部 / 切换最优类型」会先尝试从内核配置恢复映射，仍不可用则提示并中止。

9. **实际体验上报（v2.4.0 / v2.4.1 / v2.4.2）**
    - 插件在本机 `127.0.0.1` 启动 HTTP 服务（从 `ExperiencePort` 起最多向后尝试 10 个端口），由**独立的 Chrome 扩展项目** `browser-extension/` 调用 `/report`、`/state`、`/override`；插件本身不包含浏览器扩展代码。
    - 直连条目上报慢（页面 TTFB ≥ `ExperienceSlowMs` 或加载耗时 ≥ 3 倍阈值）→ 写入 `blockDirectUntil`、撤销直连并转代理；按 host 聚合的资源/API 慢同样处理。
    - 代理条目连续 2 次慢上报 → 强制重新计算该域名；浏览器菜单覆盖优先，强制直连不依赖探测。
    - **按实际连接归因（v2.4.1）**：读取 Clash API 中该域名最新连接的 `chains[0]`，旧代理连接的慢体验不会被误算成直连；资源 host 同样处理。
    - **旧连接切换（v2.4.1）**：直连 → 代理/自动、自动直连成功后，关闭该域名旧连接；手动强制直连不关闭旧连接，并在最近直连探测失败时返回警告。体验服务有 `ListServer` 校验与 60 秒看门狗，热重载后会自动恢复。
    - 服务只监听本机回环地址，固定 token `dao-experience-v1` 仅用于避免误调用，不构成强安全边界。

10. **「更新全部 / 重新加载」后的自愈**
   - GUI 更新本地插件时会先生成一份 `updating = true` 的内部快照；之后插件写 `Plugin.status` 时，GUI 会用该快照替换插件列表项，导致更新按钮永久转圈。插件在 `onDispose` 返回后延后一拍清理这个标记，并在每个生命周期钩子里再次清理，无需重启 GUI。
   - GUI 的元数据 Proxy 还带有 1 秒对象缓存，直接写 `Plugin.status` 可能把更新前的旧快照（含 `updating = true`、旧版本号）写回列表，覆盖刚完成的自愈与版本更新。插件因此不再直接赋值，而是统一通过 store 读取列表中的实时条目、只修改 `status` 后替换，完全绕开该缓存；读取状态同样走实时条目。
   - 自愈、状态与元数据写入一律**原地修改实时条目并传回同一对象**，不替换条目身份。GUI 的「运行」按钮与插件菜单会在调用钩子前于同一条目上置 `running = true`，并在钩子返回后对同一引用写回 `false`；若条目被替换，复位会落在已移出数组的旧对象上，新条目一直保留 `running = true`，运行按钮永久转圈。
   - GUI 热更新不会重新触发 `onReady`，新实例只在下一个钩子（内核启动、面板打开、菜单动作等）时才被创建。插件在这些入口幂等地重新注册连接监听、恢复周期检查，并恢复插件元数据，避免热更新后后台刷新停摆。

---

## 已知限制

1. 新映射只对新连接生效，文件热加载通常 < 1 秒；需要立即生效可重启内核。
2. 可用性探测对每个域名 × 每个候选发一次 2KB 请求；质量/综合评分模式还会对可行节点真实下载（首次计算默认 6 个 × 3 秒，刷新最多再带 3 个上轮可行 + 3 个轮转）。候选很多时会增加流量与耗时。无可信证据的域名按 5 → 10 → 20 → 40 → 60 分钟指数退避重试，避免持续全量探测。
3. 默认只接管 TCP；QUIC/UDP 仍走原有规则。需要接管 UDP 时打开 `IncludeUDP`。
4. 全局健康探测依赖 `gstatic.com` 的 204 响应；若该地址在多数节点上不可达，会削弱全局熔断，但站点可用性判定仍由各域名的状态探测独立完成。
5. **v2.1.0 迁移**：旧缓存中的 `results` 完全按 HTTP 状态重新推断，`ok:true` 但状态码非 200/206 的行不再视为可用；没有 200/206 证据的旧映射会被撤销，相关域名回退原路由并在下次访问时重新探测。旧 `nodeStats.openUntil/fails` 会清空并保留为 `legacyOpenUntil/legacyFails`。
6. 根路径返回 404/400 的站点不能靠根路径判断节点可用性。v2.5.0 起主文档会用扩展上报的真实页面路径做第二轮兜底；资源域直接用真实资源 URL 复测。若真实路径也无效，会显示「探测路径无效」并保留旧映射，而不是误报节点不可用。
7. 修改路由规则后，插件会在下一次内核启动时通过规则指纹使全部 active/provisional 缓存失效，并在域名下次访问时重新学习；规则集文件内容的远端更新无法感知，可清空缓存或等 TTL 过期。把域名改为直连/固定节点后同理，需要一次访问触发重算。
8. 仅通过 `onBeforeCoreStart` 注入，因此导出配置不会带上测速入口和规则集。
9. 若客户端在运行期间保存了 `plugins.yaml`，手工追加的条目可能被覆盖；建议关闭客户端后安装/升级。
10. 仅支持 sing-box 1.14+（使用规则动作 `sniff`、`auth_user`、local 规则集热加载与 mixed `users`）。
11. GUI 窗口隐藏到托盘或系统锁屏时，WebView 的定时器可能被系统挂起，后台刷新会暂停；已有映射不受影响，流量仍按旧映射走。重新打开面板会立即补一次检查。
12. **全新域名的第一条连接无法改道**：插件只能从 Clash API 事后发现域名；先行出站对同一站点的后续连接/下一次访问生效。重启后已缓存站点则可由临时映射直接兜底。
13. **临时映射可能沿用已失效的节点**：`ProvisionalTTL` 宽限从证据过期时刻起算，关机时间超过宽限就不会沿用。若上次节点已失效，首次连接可能卡顿几秒，随后触发的后台重算会重新探测并纠正；不希望承担该风险可把 `ProvisionalTTL` 设为 0。
14. 先行出站默认只接管 TCP（与节点规则一致），QUIC/UDP 走原规则；修改 `UrltestFallback` 后需重启内核才会注入/移除先行规则。
15. 节点/先行/直连规则都按域名匹配，不区分端口/进程；同一域名的其他端口也会按该映射走。
16. **直连判定是宽松的**：根路径收到任意 HTTP 响应（含 401/403/5xx）就算可直连，因此返回运营商拦截页、CDN 错误页或劫持页（200/302）的域名可能被误判。确认不需要自动直连时把 `DirectFirst` 设为关闭。
17. **直连优先不比较速度**：只要直连探测通过就选直连，即使直连明显慢于代理也不会自动改回；需要速度优先时请关闭 `DirectFirst`，或在 profile 中位于插件插入点之前加一条代理规则。
18. **直连路由会覆盖后置业务规则**：直连规则注入在业务规则之前，会覆盖 profile 中位于插件插入点之后的代理/拦截规则；修改路由规则后需重启内核，插件会通过 routeHash 失效旧直连缓存。
19. **直连探测会暴露域名**：直连探测把域名 DNS/SNI 暴露给本机出口；对不希望直连的敏感域名，请关闭 `DirectFirst` 或用插入点之前的规则强制代理。直连缓存默认 24 小时，期间不会重复探测。
20. **实际体验上报依赖独立 Chrome 扩展**：未安装/未开启扩展时，只按探测判定，不会根据真实页面体验自动纠偏。
21. **一次慢就可能暂停直连**：默认 6 小时内不再尝试直连，偶发慢页面也可能误伤；可调 `ExperienceSlowMs` / `ExperienceBlockMinutes`，或在浏览器菜单里强制直连。
22. **资源耗时按 host 聚合**：跨域资源可能缺少 TTFB/transferSize，插件会用 duration 兜底；没有上报的域名仍按探测判定。
23. **手动覆盖优先且持久化**：浏览器菜单的强制直连/代理保存在 `state.json`，优先于自动判定；强制直连即使实际不可用也不会被自动撤销，需要手动恢复自动。
24. **本地服务是信任边界**：HTTP 服务只监听 `127.0.0.1`，使用固定 token；本机其它程序可以伪造上报/覆盖，不要把它当成强安全接口。
25. **已建立的连接不会自动重路由**：sing-box 规则变化只影响新连接。v2.4.1 会在直连 → 代理/自动、自动直连成功后关闭该域名旧连接；**手动强制直连不关闭旧连接**，因为直连可能不可达，关闭旧代理连接会让站点打不开。手动强制直连前建议先确认直连探测成功，或接受新连接失败的风险。
26. **资源域纳管是节流的**：所有上报 host 都会进入体验记录，但 entry 创建受 `ResourceOnboardPerReport` / `ResourceOnboardPerHour` / `ResourceDomainMax` 限制，探测受 `ResourceProbePerMinute` / `ResourceProbeCandidates` 限制；长尾资源域可能长期只记录体验而不建条目。
27. **真实 TTFB 只观测实际节点**：浏览器页面加载只经过一个节点，未观测节点仍需靠探测估计；评分用探测 TTFB 作为替代，真实样本按 `ExperienceWeight` 混入并做缓存/304/Service Worker 排除与 0.5–2 倍钳制，避免一次样本翻转。
28. **webRequest 是新权限**：扩展用它观察真实状态/失败/TTFB；只保留 host、pathname、状态码、错误码和耗时，不读取 Cookie/请求头/请求体。关闭后仍保留旧的页面耗时上报，但跨域资源没有状态证据。
29. **证据版本保持 2**：v2.5.0 通过增量字段兼容旧 state；不要把 `statsVersion` 提升到会按 `results` 重建证据的迁移路径，否则真实 `extension_real` 证据会被清掉。

---

## 验证记录

v2.5.0 真实体验闭环（插件 64/64、扩展 9/9 通过）：

- 新增 `sanitizeProbeUrl` / `resolveTestUrl`：资源域只用真实路径，主文档根路径优先、第二轮兜底；yt3 头像式长 ID 允许，query/跨 host/未观测 token 拒绝。
- 新增 `deriveResourceConsensus`：2 条 2xx → ok/high，单条 2xx → ok/medium，单条 404、2xx+403 混合、全 404、缓存均不写证据；2 条 403 → blocked/high。
- 新增 `rankRows`：真实 TTFB 独立评分，真实慢的观测节点被降权，未观测节点不被系统性扣分；`ExperienceWeight=0` 退化为原评分。
- 新增 `mergeRows + computeFeasible`：extension_real ok 可覆盖本轮根路径失败；证据-only 节点参与延迟/证据回退。
- 新增 `handleExperienceReport` 主文档真实 2xx → extension_real + 真实 TTFB；扩展 `webrequest.test.mjs` 覆盖状态/TTFB/sampleUrl、缓存、黑名单错误、关闭开关和错误页报告。
- `webrequest` 采集在扩展测试中用 `node:vm` 模拟 chrome API；真实 E2E 必须用临时副本 + 高位端口 mock，不能触碰 20124/20125–20134。

v2.4.4 新增页面域名总览与 `/page` 批量接口（50/50 通过）：

- 新增 `/page` 用例：批量返回分配节点、映射状态（node/direct/fallback/none）、实际链路（含 UDP）与未知域名状态；覆盖 `recentRoutes` 历史回退、体验上报回退、100 域名上限与空参数 400。
- `getConnectionRoutes` 改为只依赖内核运行状态，过滤插件自身测速连接并加 2.5 秒超时，热重载/恢复 runtime 的短窗口内也能返回真实链路。
- 连接事件记录 `entry.lastRoute` 与运行时 `recentRoutes`；扩展本页列表优先使用实时连接，其次历史记录，最后体验上报归因。
- 扩展 v1.2.0：内容脚本按需返回本页域名；后台优先 `/page`，失败回退 `/state`；弹窗渲染分配/实际节点并在不一致时标记。

v2.4.2 浏览器侧由 ScriptCat 用户脚本改为独立 Chrome MV3 扩展（插件接口与单测不变，47/47 通过）；扩展通过 `chrome://extensions` 加载已解压目录手动验证，需覆盖“站点加载失败后弹窗切换代理”的场景。

v2.4.1 修复旧连接不切换与体验归因（47/47 通过）：

- `handleExperienceReport` 读取 Clash API `/connections` 最新连接的真实链路；旧代理连接的慢体验不会撤销直连映射（新增对应用例）。
- 直连 → 代理/自动、自动直连成功后关闭该域名旧连接；手动强制直连不关闭并返回警告。
- 体验服务增加 `ListServer` 校验与 60 秒看门狗，GUI/插件热重载停掉服务后会自动重启。
- 原有 46 个用例继续通过。

v2.4.0 的实际体验反馈在同一测试文件新增 4 个用例（46/46 通过）：

- `handleExperienceReport`：直连页面 TTFB/加载超阈值 → 暂停直连、写入 `blockDirectUntil`、清空直连映射；正常体验 → 保留映射。
- `setDomainOverride`：强制代理撤销直连；强制直连写入手动直连证据并进入 `rs-direct`；恢复自动。
- `experienceRequestHandler`：固定 token 鉴权、`OPTIONS`、`POST /report` 与 `GET /state`。
- 按 host 聚合的资源耗时上报与直连暂停逻辑由同一处理器覆盖；Chrome 扩展是独立项目，未纳入 Node 单测，需在 Chrome 中加载扩展手动验证。

v2.3.0 的直连优先在同一测试文件新增 7 个用例（42/42 通过）：

- `probeDirect`：200/401/403/500 都算可直连，407 与无状态码失败。
- `computeJob`：直连成功只发一次直连探测、不探测代理节点，写 `rs-direct.json` 且不写节点规则集；`DirectCacheTTL` 生效。
- `computeJob`：直连失败后继续代理节点优化，最终写节点映射。
- `validateCachedEntries`：直连条目按自身证据校验；`ProvisionalTTL` 宽限内过期保留，超出宽限撤销并清空 `directEvidence`。
- `prepareInjection`：注入 `<prefix>ud` 用户名、`auth_user=direct` 测速路由、`dao-rs-direct` 规则集与路由，且直连路由排在节点路由之前。
- `reconstructRuntimeFromConfig`：从运行内核恢复直连规则集、直连用户名与直连域名。
- `coreConfigHasInjection`：直连优先开启时必须同时存在直连用户名、`auth_user → direct` 测速路由与直连规则集；缺少任一项判定未注入，避免直连探测被普通分流接管。

原有 35 个用例继续通过（测试 harness 默认 `DirectFirst=false`，避免影响旧语义）。

v2.2.0 的首次连接加速使用 `tests/availability.test.mjs`（Node `node:test`，35/35 通过），在 v2.1.1 用例基础上新增：

- `markProvisional`：宽限内转 provisional 并保留 chosen；超出宽限、最新证据为 blocked、节点不在槽位、`ProvisionalTTL=0` 时不转；重复调用不延长宽限。
- `entryStillValid`：证据过期但宽限内转为 provisional 且不移除映射；超出宽限才撤销。
- `validateCachedEntries`：允许清单内的 stale 可按 `lastChosen` 复活为 provisional；`rule-changed` 不复活；blocked 证据撤销。
- `pruneLoadedEvidence`：保留 chosen 在宽限内的过期 ok 证据，其余过期证据照旧清理；端到端重启加载后仍能转 provisional。
- `resolveFallbackUrltest`：目标自身 urltest 跳过；BFS 命中直接/嵌套 urltest；无 urltest 返回空。
- `ensureFallbackFor`：无有效映射时加入先行组；`applyMapping` 后清除；`unavailable` 与链路中手动固定的 Selector 不先行。
- `buildFallbackContent`：去重排序，排除已映射/不可用条目，保留 computeJob 尚未创建 entry 的排队新域名。
- `prepareInjection`：临时映射域名写入 `rs-*`，failed/stale 域名预填 `fb-*`；节点规则排在先行规则之前，先行规则带 `clash_mode=rule` 与 TCP 限制；关闭 `UrltestFallback` 时不生成先行规则与文件。
- `computeJob`：provisional 刷新期间 `status` 的写入序列只有 `active`（不会被改成 pending），成功后转 active 并清空 `provisionalUntil/provisionalAt`；`scopeInvalid` 条目不按旧 scope 计算且不清除标记。
- `provisionalStillValid`：未注入/槽位未就绪时先保留临时映射，避免 sweep 批量误清除。
- `invalidateEntry`：清空 chosen 前把当前节点提升为 `lastChosen`，复活时不会选到更早的节点。
- `rebuildFallbackMappings`：proxies 未就绪时不清空现有先行列表。
- `reconstructRuntimeFromConfig`：从内核 `config.json` 同时恢复节点槽位与先行槽位/测速端口。

v2.1.1 的可用性模型使用同一测试文件（18/18 通过）验证：

- 分类：200/206/403/451/401/404/410/429/5xx/407/405/超时/204/健康探测；根路径 403 默认 `ambiguous`，同轮 2xx 对照才升级 `blocked`。
- 取消语义：根路径主动取消记为 `ambiguous`（不再写 `unknown`，也不误判 `ok`）；质量测速取消但已下载 ≥64KB、且未硬超时/明显超时记为 `ok/partial_sample`；硬超时真实路径（mock timer）记为 `network_error`。
- 边界：200+10KB 只算可达、206+64KB 才算有效样本；`local_error` 不写入节点证据；旧 `ok:true + 403` 迁移时撤销。
- 可行集：全 403 不固定；7 个 ok 节点的第 7 个仍可入选；`runQualityTests` 首次只测预筛 6 个，有历史可行集时才轮转补测第 7 个。
- 延迟：`latencyRowsFromProbe` 复用任意已测到的 TTFB（含本轮被取消的节点），仅对缺少 TTFB 的 ok 节点补测；可行集无吞吐样本时按延迟回退。
- HEAD 回退：`HttpHead` 缺失时返回 null；可用时返回状态码。
- 重试：`retryDelayFor` 按 5/10/20/40/60 分钟退避；`computeJob` 连续失败时 `retryCount` 递增。
- 端到端：`computeJob` 在 A=403、B/C=200 时只从 B/C 中选，并断言三个候选都使用 `bytes=0-2047` 探测；全 403 时状态为 `unavailable`、无映射、`nodeStats.openUntil=0`。
- 全局熔断只由 `network_error` 触发，站点 403/5xx 不写 `openUntil`。

v2.1.0 已复制到测试客户端（`ktm&kitty`）并在日常使用中初步观察正常；但尚未逐项验证真实站点（含 missav）播放与内核注入后的完整行为，该部分属于后续 P0 实验，不应以本 harness 或初步观察替代。v2.1.1 修复了主动取消导致正常节点被判 `unknown`、进而大面积“无可行节点”的问题；真实客户端验证待安装后进行。

v1.0.0 的历史验证见 [CHANGELOG.md](CHANGELOG.md)。v2.0.0 使用 GUI.for.SingBox + 内置 sing-box 1.14.4，在 `ktm&kitty(Copy)` 配置上完成真实客户端实测：

- **注入结构**：生成配置 141 条路由规则、59 个节点槽位；新增 1 个 mixed 测速入口（127.0.0.1:20124，59 个 `users`）与 59 个 local 规则集；首条节点规则位于索引 68（59 条测速路由 + 原配置前 9 条规则之后），前一条为 `GeoIP-Private`，未插到广告拦截规则之前。端口 20122/20123/20124 正常监听，内核日志无注入错误。
- **插入位置**：`InsertionPoint` 实测生效（真实 profile 前 9 条规则 → 索引 9），而非旧启发式的 6。
- **递归闭包候选**：`youtube.com` 命中 `🚀 节点选择` 递归展开 59 个候选；`hanime1.me` 命中「非日本|韩国」组展开 35 个；`ani.gamer.com.tw` 命中「台湾」组展开 6 个；`cdn.plyr.io` 走 `final`（漏网之鱼）展开 59 个。信息节点未按名称排除，参加测试后由 204 健康探测自然落选（本轮 59 个候选健康通过 38 个；这是 v2.0.0 的历史行为，v2.1.0 已改为默认在候选层排除）。
- **单入口多用户测速**：youtube 选中 🇯🇵Japan 03（1768.1 KB/s、306 ms、综合分 698.9）；hanime 选中 🇨🇳 TW台湾-02；ani.gamer 选中 🇨🇳 TW台湾-02；cdn.plyr 选中 🇰🇷 KR韩国-2。
- **local 规则集热加载**：规则集写入后未重启内核，真实连接即命中。内核日志显示 hanime1.me 于 05:40:52、05:41:00 两次经 `outbound/vmess[🇨🇳 TW台湾-02]` 出站，与插件选中节点一致；`cn.plyr.io` 类直连域名（如 baidu.com）走 `direct`，未被接管。
- **状态迁移**：v1 缓存 98 条全部迁移为 stale（不沿用旧语义），`routeHash` 持久化，`paused=false` 与手动启动状态一致。
- **回归**：reactive 首算保留、路由规则变化失效、热重载不覆盖状态、Stop 清队列后 `refreshing` 复位、pending 指标切换失效、AutoStartup/暂停注入语义均由真实语义代理 harness 验证通过；导出配置不经过注入钩子。
- **已知行为**：质量测试下载域名根路径，单页响应小于 64KB 时会按质量失败回退为延迟结果（如部分 API/CDN 域名）；这是预期回退，不影响接管。

---

## 开发说明

### 源码组织与构建

`plugin-domain-best-node.js` 是**构建产物**，日常修改请编辑 `src/` 下的源码分片；产物由 `scripts/build.mjs` 按 `src/manifest.json` 的顺序逐字节拼接生成。

```bash
# 修改 src/ 后重新生成单文件
node scripts/build.mjs

# 构建一致性 + 语法 + 宿主加载冒烟 + 回归测试
node scripts/check.mjs
```

为什么必须是单文件：GUI 的 File 插件只读取一个 `plugin.path`，把源码放进 Blob URL 后 `import()`；Blob 模块无法解析相对 `import`，安装、更新、删除也只认入口文件。因此 `src/` 只用于开发组织，发布物始终是根目录的单文件。

片段共享同一个 `export default (Plugin) => { ... }` 闭包作用域，不要在片段中写 `import` / `export` / `require`，也不要在多个片段中声明同名顶层 `const`。目录与顺序说明见 [src/README.md](src/README.md)。

### 使用的插件钩子

| 钩子 | 用途 |
|---|---|
| `onRun` | 打开面板 |
| `onReady` | 加载状态、注册连接监听、启动周期检查 |
| `onEnabled` / `onDisabled` | 恢复监听/停止周期检查、提示重启内核 |
| `onBeforeCoreStart` | 注入测速入口、local 规则集、路由规则 |
| `onCoreStarted` | 校验注入结果、提示固定组 |
| `onCoreStopped` | 取消在途测速、清理队列 |
| `onConfigure` | 指标切换、端口/UDP 变更提示 |
| `onDispose` | 保存状态、注销监听、延后清理 GUI 的更新标记 |
| `Start` / `Stop` / `ClearCache` / `RecomputeAll` / `RestartCore` | 菜单动作 |

### 依赖的关键 API

- `Plugins.useKernelApiStore()`：`running`、`proxies`、`onConnections`、`restartCore`
- `Plugins.useProfilesStore()`：读取当前 profile 的 `experimental.clash_api`
- `Plugins.Download` / `HttpCancel` / `asyncPool`
- `Plugins.WriteFile` / `MoveFile` / `ReadFile` / `AbsolutePath` / `StartServer` / `StopServer` / `base64Decode`
- Clash API：`GET /connections`、`DELETE /connections`、`GET /proxies/{name}/delay`

### 插件 id 注意事项

本插件 id 为 `plugin-domain-best-node`，**必须**以 `plugin-` 开头：GUI 的 `_doUpdatePlugin` 只对 `plugin-` 前缀的插件走插件源下载分支；不以 `plugin-` 开头的 File 插件，点「更新」只会重读本地文件，不会拉取远端新版本。

---

## 变更记录

见 [CHANGELOG.md](CHANGELOG.md)。

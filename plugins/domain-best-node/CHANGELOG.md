# 变更记录

## v2.5.3（2026-12-06）

### 修复

- **资源域长尾纳管丢失真实证据**：报告到达时若资源域还没抢到每报告纳管名额，真实 2xx 只保存在 `experience`；周期扫描后续纳管时只建 `probeUrl`、不再回填证据，随后 CDN 反爬的探测结果会把已经在浏览器里正常工作的域名判成「无可行节点」。现在报告到达时就按当前实际链路算出证据（没有条目则存为 `pendingEvidence`），纳管和周期扫描优先回填；同时补齐 `origin=resource` 与真实 `probeUrl`，已有 `unavailable`/`stale` 条目也会重新入队。
- **证据跨链路错配**：webRequest 的 host 状态是整页累计的。现在按两次报告的**快照增量**归因，只把上次报告后新完成的请求算给当前链路；没有新增请求时不会把旧节点的 2xx 改算给新节点。更晚的真实 2xx 也可以覆盖旧的 `blocked`，避免节点恢复后仍被 30 分钟 TTL 压住；证据时间取真实响应结束/最后请求时间，不再被"没有新请求的补报"刷新成新鲜证据。
- **CDN 反爬状态码未归类**：`real_path_probe` 返回 470/412/416/418 等 4xx 时归为 `ambiguous`（`real_path_rejected`），不再落成 `unknown` 与超时混在一起触发「证据不足」；全量不可判定时按既有规则保留旧映射、等待新的真实资源 URL。
- **视频分片混杂 404/416/5xx 时证据被丢弃**：资源域共识从「零噪声」改为「2xx 占多数且多于 blocked/network 硬失败」，路径无效与 5xx 不再单独否定节点；`pinned` 证据同样适用。
- **跨域 Resource Timing 的 0 字节样本**：内容侧 `sampleStatus` 为 2xx 且观察到 TTFB/耗时时即可形成单条证据，不再要求 `sampleBytes > 0`（跨域通常为 0）；`deliveryType=cache` 的纯缓存样本仍被排除。
- **扩展只上报一次**：content 脚本在 load+2.5s 后继续每 20 秒检查 Resource Timing，有新资源就补报（最多 15 分钟），并在缓冲满、页面隐藏/卸载时补报；webRequest 聚合保留从 60 秒延长到 10 分钟并在每次上报时续期，视频播放开始后发出的分片 XHR 也能进入插件。旧页面的晚到补报会按导航时间戳隔离，不会套用新页面的聚合；同一导航的多次补报也不会重复累加代理慢计数。扩展版本升至 `v1.4.3`。
- 验证：插件 79/79、扩展 14/14；关键修复均做了变异验证（移除修复后对应用例必须失败）；构建一致性、宿主加载冒烟与发布索引校验通过。

## v2.5.2（2026-12-06）

### 修复

- **视频/CDN 资源域一直「无可行节点」**：Chrome 扩展的 `webRequest` 采集加入 `xmlhttprequest`，视频 m3u8、播放器 API 和 fetch 请求现在会上报状态、失败与 TTFB；扩展版本升至 `v1.4.2`。
- **多请求资源域的真实证据被丢弃**：资源域尚未固定映射但浏览器实际有多个 2xx（且无 403、路径无效、5xx 或网络失败）时，新增 `consensus` 域名级共识证据（medium）；CDN 反爬导致 `real_path_probe` 返回 410/412/470 时仍能采纳浏览器真实结果，不再因为 `requests > 1` 而没有证据。
- 验证：插件 65/65、扩展 10/10；构建一致性、宿主加载冒烟与发布索引校验通过。

## v2.5.1（2026-12-06）

### 修复

- **连通性探针被当成真实资源**：扩展采样排除 `generate_204`/`gen_204`/`favicon.ico`；插件也会拒绝旧状态里的这类 `probeUrl`，避免 `i.ytimg.com` 用 `https://i.ytimg.com/generate_204` 复测。
- **真实路径 204 被误判**：真实资源路径返回 204 时记为 `ok/medium`，不再落入 `unknown`；只影响 `real_path_probe`，根路径探测口径不变。
- 审查修复：主文档缓存/Service Worker 响应不再写 `extension_real`；兜底报告绑定导航，避免同域切换串页；ORB/CSP 等浏览器拦截不算节点网络失败；webRequest 开关冷启动与编码路径校验加固；资源域部分候选探测、预算顺序、队列限速与 `appliedAt` 归因修正。
- 验证：插件 64/64、扩展 9/9；构建一致性、宿主加载与发布索引校验通过。

## v2.5.0（2026-12-06）

### 新增

- **真实体验证据**：扩展通过 `webRequest` 上报真实请求状态、失败与 TTFB；插件把主文档/资源域的真实 2xx、403、网络失败写成 `extension_real` 证据。资源域只接受域名级共识，单条资源 4xx、400/404/405/410/501、缓存/304/Service Worker 响应不写证据。
- **真实资源路径复测**：扩展为每个 host 选择真实资源 URL（origin+pathname，剥离 query/hash）；资源域用它复测全部候选，主文档根路径全部 400/404 时第二轮兜底。探测路径无效会显示「探测路径无效」并保留旧映射，解决 CDN 根路径导致「无可行节点」的假阴性。
- **真实 TTFB 独立评分**：真实 TTFB 按 `ExperienceWeight`（默认 25%）与原有指标分混合；单样本减半，缓存/304/Service Worker 排除并做 0.5–2 倍钳制，避免一次样本翻转。
- **资源域逐步纳管**：所有上报 host 先进入体验记录；资源域 entry 按每页/每小时预算创建，单次探测最多 12 个候选、每分钟最多 2 个资源任务，资源条目优先淘汰。
- 新增配置项：`ExperienceRealEvidence`、`ExperienceWeight`、`RealPathProbe`、`ResourceDomains`、`ResourceDomainMax`、`ResourceOnboardPerReport`、`ResourceOnboardPerHour`、`ResourceProbePerMinute`、`ResourceProbeCandidates`、`ResourceProbeCooldownMinutes`、`ResourceQualityProbe`、`ProbeUrlMaxAgeDays`。
- 扩展版本升至 `1.4.0`：新增 `webRequest` 权限、`shared.js`、`webrequest.js`、设置页开关；`/report` 增加 `schema=2`、`net`、`sampleUrl` 等可选字段，旧插件忽略新字段。

### 修复

- **证据与探测行不一致**：新鲜 `extension_real` ok 证据可以覆盖本轮根路径失败；`evidence_only` 行可用真实 TTFB 参与延迟/证据回退，不再永久 `unavailable`。
- **计算期间报告竞态**：计算结束前重新合并 `entry.nodeAvailability`，扩展在计算期间写入的真实证据不会被整表覆盖。
- **400 分类**：根路径/真实路径的 400 归为 `probe_path_invalid`，不再落入笼统的 `unknown`。
- **资源域缺真实 URL**：跳过探测并保留旧映射，不进入 `unavailable`。

### 验证

- `tests/availability.test.mjs` 64/64 通过（新增真实路径校验、资源共识、真实 TTFB 评分、证据覆盖探测失败、主文档真实证据用例）。
- `browser-extension/tests/webrequest.test.mjs` 9/9 通过（状态/TTFB/sampleUrl、缓存排除、错误黑名单、关闭开关、错误页报告）。
- 构建一致性、`node --check`、宿主加载冒烟与 `release.mjs --check` 通过；配置键集合校验已加入 release 检查。

## v2.4.4（2026-12-06）

### 新增

- **页面域名总览**：扩展弹窗新增「本页域名」列表，展示当前页面实际加载过的主域名与子资源域名（performance Resource Timing，最多约 30 个子域），以及每个域名的「插件分配节点」与「实际连接节点」。
- **插件新增批量接口** `GET /page?domains=a,b,c`：一次返回每个域名的模式、状态、分配节点、映射状态（node/direct/fallback/none）、最近体验与真实链路；单次最多 100 个域名。
- **实际链路记录**：插件在内核连接事件里记录每个域名最近一次真实链路（`entry.lastRoute` / 运行时 `recentRoutes`），包括 UDP/QUIC 与插件未纳管的连接；实际节点优先取 Clash API 当前连接，其次取最近记录，最后取体验上报归因结果。
- 扩展开启本页列表时会自动批量查询；旧版插件没有 `/page` 时自动回退为逐域名 `/state`，不影响使用。
- 扩展版本升至 `1.2.0`；插件面板「详情」新增「最近实际连接」。

### 说明

- 分配节点是插件写入 `dao-rs-N` 规则集的目标；实际节点是连接真实使用的 `chains[0]`。两者不同通常表示旧连接尚未关闭、该域名无可行节点回退 urltest，或连接走 UDP（插件默认只接管 TCP）。插件不会因为节点不同而自动关闭旧连接。
- 新增 `recentRoutes` 为运行时缓存，不写入 `state.json`；`entry.lastRoute` 会随 `state.json` 保存，用于重启后展示最近一次链路。

### 验证

- `tests/availability.test.mjs` 50/50 通过（新增 `/page` 批量接口、历史链路回退、100 域名上限、空参数与最近链路时间戳用例）；构建一致性、`node --check` 与宿主加载冒烟通过。
- Chrome 扩展需重新加载已解压扩展；在插件 v2.4.4 下验证本页域名列表、分配/实际节点与刷新。

## v2.4.3（2026-12-06）

### 变更

- **插件面板重做信息层级**：运行状态改为「监控状态主行 + 路由 / 缓存与直连 / 运行」三组读数，不再把 14 个指标平铺成一片；域名缓存表从 14 列精简为 9 列（域名、状态、映射、最优节点、实际体验、延迟、速度、过期时间、详情），其余字段保留在「详情」弹窗；数字列改为右对齐。
- **Chrome 扩展弹窗重做**：顶部显示插件服务连接状态；主卡按「路由结论 → 映射/实际链路/手动覆盖 → 实际体验读数」组织，支持浅色/暗色；无服务时显示可操作的排查清单与「重新检测服务」，不再只有一行「未找到插件服务」。
- 扩展服务探测改为并行 + 800ms 超时，缓存端口先验证；避免某个端口无响应时整个探测被拖住。
- 扩展版本升至 `1.1.0`；插件配置项、接口与分流逻辑不变。

### 验证

- `tests/availability.test.mjs` 保持 47/47 通过；`node --check` 与宿主加载冒烟通过。
- Chrome 扩展在 Chromium 中以「加载已解压的扩展程序」实测：服务在线时显示 `127.0.0.1:20125`，查询、切换、离线诊断视图与深浅色截图均正常。

## v2.4.2（2026-12-06）

### 变更

- **浏览器侧改为独立 Chrome MV3 扩展**：移除 ScriptCat 用户脚本，改为 `browser-extension/` 下的 Chrome 扩展（manifest v3 + background service worker + content script + popup）。
- **站点加载失败仍可切换策略**：`webNavigation.onErrorOccurred` 记录每个标签页最后失败的域名；点工具栏弹窗即可自动填入失败域名并选择强制代理/强制直连/恢复自动，不再依赖目标网页能否加载。
- **弹窗支持任意域名**：除当前标签页外，也可手动输入域名；实际连接链路与映射不一致时提示旧连接尚未关闭。
- 插件配置项标题/说明从 ScriptCat 更新为 Chrome 扩展；本地 HTTP 接口、单测与分流逻辑不变。

### 发布

- 插件 id 改为 `plugin-domain-best-node`，类型改为 `Http`；仓库根新增 `plugins.json` 作为自建插件源索引，GUI 插件中心添加源后可直接安装并通过「更新」按钮升级。
- 新增 `scripts/release.mjs`：从构建产物读取版本与 sha256，同步 `plugins.json` 与 `plugins.entry.yaml`；CI 校验索引与产物一致。
- 旧 id `domain-best-node` 的迁移步骤见 README「从旧 id 迁移」。

### 验证

- `tests/availability.test.mjs` 保持 47/47 通过；`node --check` 通过。
- Chrome 扩展需在 `chrome://extensions` 以「加载已解压的扩展程序」方式手动加载；重点验证“站点打不开时弹窗改回代理/自动”。

## v2.4.1（2026-12-06）

### 修复

- **映射切换不会重路由旧连接**：sing-box 只对新连接应用规则。现在：
  - 直连 → 代理/自动（体验慢、浏览器菜单强制代理、直连探测失败、校验撤销）会在新规则集写入后关闭该域名的旧连接；
  - 自动直连探测成功后关闭该域名旧代理连接，让新连接走已验证的直连；
  - **手动强制直连不自动关闭旧连接**，避免直连实际不可达时把仍可用的代理连接断掉；如果 30 分钟内有过直连探测失败，`/override`/面板会返回警告。
- **体验上报按实际连接链路归因**：`handleExperienceReport` 读取 Clash API `/connections` 中该域名最新连接的 `chains[0]`，区分 `direct` 与代理节点，避免把旧代理连接的 220ms 误记成直连体验、进而错误撤销/保留直连映射；按 host 聚合的资源上报同样使用实际链路。
- **体验服务自愈**：`ensureExperienceServer` 通过 `Plugins.ListServer()` 校验服务是否仍存在；GUI/插件热重载把服务停掉后，60 秒看门狗会重新启动，并在端口变化后由浏览器脚本重新发现。
- **直连探测失败留痕**：失败时记录 `directProbeFailedAt/directProbeStatus/directProbeReason`，手动强制直连时用于警告。

### 配置

- 无新增配置项；`ExperienceEnabled`/`ExperiencePort`/`ExperienceSlowMs`/`ExperienceBlockMinutes` 沿用 v2.4.0。

### 验证

- `tests/availability.test.mjs` 扩展到 47 项，全部通过：新增“按实际连接链路归因，旧代理连接的慢体验不撤销直连映射”；原有体验上报用例改为异步并继续通过。
- `node --check` 通过。
- 浏览器脚本同步升级到 `v1.1.1`，菜单通知会显示插件返回的警告。

## v2.4.0（2026-12-06）

### 新增

- **实际体验上报（ExperienceEnabled）**：插件在本机 `127.0.0.1` 启动 HTTP 服务（默认端口 20125，最多向后尝试 10 个），接收独立浏览器脚本上报的 Navigation/Resource Timing。接口：`GET /state`、`POST /report`、`POST /override`，固定 token `dao-experience-v1`。
- **直连慢自动转代理**：直连条目的页面 TTFB ≥ `ExperienceSlowMs`（默认 800ms）或加载耗时 ≥ 3 倍阈值时，写入 `blockDirectUntil`（默认 6 小时）、撤销直连映射并立即触发代理节点优化；按 host 聚合的资源/API 慢同样处理（覆盖 GitHub 主页面快但静态资源/API 慢的场景）。
- **代理慢重新挑节点**：代理条目连续 2 次上报超阈值时强制重算该域名。
- **浏览器菜单覆盖**：`/override` 支持 `auto`/`direct`/`proxy`；手动覆盖持久化在 `state.json`，优先于自动判定；强制直连不依赖探测，并清除该域名的直连暂停。
- **独立浏览器项目**：用户脚本放在顶层 `browser-extension/`，不写入 sing-box 插件目录、不随插件加载；sing-box 插件只保留与浏览器交互的本地 HTTP 接口。
- **面板**：域名表增加「实际体验」列；详情显示 TTFB/加载/DCL/资源数/路由、手动覆盖和直连暂停时间；状态卡增加体验上报端口/域名数。

### 配置

- 新增 `ExperienceEnabled`（默认 true）、`ExperiencePort`（默认 `"20125"`）、`ExperienceSlowMs`（默认 `"800"`）、`ExperienceBlockMinutes`（默认 `"360"`）。
- 实际体验服务在 GUI 侧启动，修改端口/开关不需要重启内核；浏览器菜单的覆盖实时写规则集并热加载。

### 验证

- `tests/availability.test.mjs` 扩展到 46 项，全部通过：新增 `handleExperienceReport` 慢/正常两条路径、`setDomainOverride` 三种模式、`experienceRequestHandler` 鉴权/OPTIONS/上报/状态查询；原有 42 项继续通过。
- `node --check` 通过。
- 浏览器脚本为独立项目，需在 ScriptCat 中手动安装验证。

## v2.3.0（2026-12-06）

### 新增

- **直连优先（DirectFirst）**：代理节点探测前，先用测速入口新增的 `<prefix>ud` 直连用户名访问 `https://<域名>[:端口]/`（Range 2KB / 2 秒）。收到任意 HTTP 状态码即视为可直连（含 401/403/5xx；407 代理认证、超时、连接重置除外），写入 `rulesets/rs-direct.json` 并跳过全部代理节点可用性/质量探测；探测失败才进入原有代理节点优化。
- **直连缓存（DirectCacheTTL）**：直连判定结果默认缓存 1440 分钟（24 小时），到期后台重探测；期间继续沿用直连映射。直连证据过期但仍在 `ProvisionalTTL` 宽限内时继续直连，超出宽限才撤销并回到代理优化。
- **直连路由注入**：新增 `<prefix>-rs-direct` local 规则集定义与 `rule_set=dao-rs-direct → direct` 路由，排在节点路由之前；直连域名写入 `rs-direct.json`，同时从所有节点/先行规则集中移除。`direct` 出站不存在时自动补一个内置 direct（若同名 tag 不是 direct 类型则跳过直连注入）。
- **面板**：新增“直连”状态、🔗 直连映射标记、直连域名数、直连缓存时间；详情显示路由模式、直连证据（HTTP 状态/TTFB/有效期）与直连映射状态；策略组“管控域名”不再统计直连条目。
- **热重载/重启恢复**：`reconstructRuntimeFromConfig` 从运行内核恢复直连规则集、`daoud` 用户名与直连域名；`rebuildMappings`/`clearMappings`/`resetRuntimeMapping` 同步维护直连规则集。
- **配置元数据自愈**：`ensurePluginMetadata` 为老安装补齐 `DirectFirst`（默认开启）与 `DirectCacheTTL`（默认 `"1440"`）。

### 修复与行为

- **直连条目独立校验**：`validateCachedEntries` 不再要求 `chosen` 在代理节点闭包中；直连条目只校验直连证据、`DirectCacheTTL`、`ProvisionalTTL` 宽限与 `scopeInvalid`。证据缺失/超出宽限时撤销并清空 `directEvidence`。
- **直连探测失败回退**：`computeJob` 直连失败（含 407/超时）时撤销直连映射并继续代理节点优化；`demoteDirectEntry` 把 `mode` 改回 `proxy`、清空 `directEvidence` 与 `chosen`。
- **直连入口未就绪保护**：热重载到旧内核（无 `daoud` 用户名）时 `runtime.directUserAvailable=false`，跳过直连探测；407 时记录警告并停止本次会话的直连探测，提示重启内核。
- **直连 TTL 刷新**：`sweep` 与 `handleConnections` 对直连条目按 `DirectCacheTTL` 触发后台重探测；`switchMetric` 跳过直连条目；`onConfigure` 关闭 `DirectFirst` 时立即撤销直连映射并重写 `rs-direct.json`，修改 `DirectCacheTTL` 时重算已有直连条目的有效期。
- **状态保存/迁移**：`mode`、`directEvidence` 随 `state.json` 保存；`applyLoadedState`/`migrateEntry`/`pruneLoadedEvidence` 规范化并清理直连证据；超预算裁剪时同时清空 `mode` 与 `directEvidence`。
- **规则指纹保护**：直连条目与代理条目一样受 `routeHash`/`scopeInvalid` 保护；路由规则变化后下一次内核启动撤销直连映射。

### 配置

- 新增 `DirectFirst`（默认 `true`）与 `DirectCacheTTL`（默认 `"1440"` 分钟，范围 1–43200）。
- 修改 `DirectFirst`/`DirectCacheTTL` 中涉及注入的部分需要重启内核；关闭 `DirectFirst` 时运行中会立即清空直连规则集。

### 验证

- `tests/availability.test.mjs` 扩展到 42 项，全部通过：新增 `probeDirect` 状态判定、`computeJob` 直连成功跳过代理探测并写 `rs-direct.json`、`computeJob` 直连失败回退代理优化、`validateCachedEntries` 直连证据/宽限校验、`prepareInjection` 直连用户名/测速路由/规则集/路由顺序、`reconstructRuntimeFromConfig` 恢复直连状态、`coreConfigHasInjection` 对直连用户名/auth 路由/直连规则集的完整性校验。原有 35 项继续通过（harness 默认 `DirectFirst=false`）。
- `node --check` 通过。
- 真实客户端安装与站点验证待进行；建议先在 `DirectFirst=true` 下观察直连探测对国内站点的命中率与误判情况。

## v2.2.0（2026-12-03）

### 新增

- **临时映射（ProvisionalTTL）**：可用性证据过期后，不再立即撤销映射；若过期时间在 `ProvisionalTTL`（默认 1440 分钟，0 关闭）宽限内，且选中节点的最新证据仍为 `ok`、节点仍在当前闭包，则条目转为 `provisional`，继续沿用上次节点并后台重算。重启后首次访问已缓存站点可直接走上次的最优节点，不必先等完整探测与质量测速。
- **urltest 先行出站（UrltestFallback）**：为配置中每个含可用叶子的 `urltest` 组注入一个先行规则集（`rulesets/fb-<slot>.json`）与一条路由规则，排在节点规则之后。域名尚未算出结果（新域名、stale、failed）时立即加入先行规则集，先走原规则目标闭包里的第一个 urltest 子组（如「🎈 自动选择」）；算出最优节点后自动移出。
- **加载期证据保留**：`pruneLoadedEvidence` 在宽限内保留 `chosen/lastChosen` 的过期 `ok` 证据，避免重启时证据先被删除、导致临时映射判定失效。注意：从 v2.1.x 升级时，旧版加载已清理的过期证据无法恢复，这类条目首次访问会重新学习。
- **stale 复活**：允许清单内（证据过期/内核或监控停止/计算超时）的 `stale` 条目可在启动校验时按 `lastChosen` 复活为 provisional；规则变化、节点不存在、无可行节点不复活。
- **先行路由生命周期**：`applyMapping`、`computeJob` 各终态、LRU 清理、停止/禁用/清空缓存、切换指标、重新计算全部都会正确清理先行条目；热重载时从内核 `config.json` 解析 `rs-fb-*` 规则并从 state 重建先行列表。
- **面板**：新增 `provisional` 状态（「临时沿用上次节点」）、`↗️` 先行映射、临时映射宽限时间与先行规则集数量；详情显示 provisionalUntil、fallbackTag、链路失效标记。

### 修复

- **provisional 刷新状态机**：重算期间保持 `active/provisional` 状态（不再转 pending），避免 pending 的异常/超时分支留下「chosen 已撤销但规则集文件仍含域名」的半状态；`pump` 异常与 `sweep` 超时在宽限内优先恢复 provisional，超期才清理。
- **早退路径状态不一致**：`computeJob` 的 group-missing / no-candidates 早退现在同时清空 chosen/verification/provisionalUntil 与先行条目。
- **切换指标不再制造慢首访**：provisional 未超期时保留映射，只切换指标并后台重算；无新鲜证据的条目失效后才加入先行。
- **规则变化保护**：路由规则整体指纹变化时同时失效 `active/provisional`，并给所有条目标记 `scopeInvalid`，禁止用旧 scope 复活或加入先行。该保护现已覆盖 `handleConnections` 的 failed/unavailable/pending/own-rule 快路径、`computeJob` 入口、`switchMetric` 复用路径与 `buildRuleSetContent`/`rebuildMappings`；只有 `analyzeConnection` 按当前连接重建 scope 后才能清除标记。
- **先行文件回写**：`onCoreStarted` 重建先行列表后无条件回写全部 `fb-*` 文件（`added` 只统计新增，无法代表「只删不增」）；`rebuildFallbackMappings` 在 proxies 未就绪时不再清空现有列表。
- **pending 转临时映射补写映射**：`sweep` pending 超时与 `pump` 异常分支在 `markProvisional` 成功后调用 `applyMapping`，避免「状态显示临时沿用，但 `rs-*`/`fb-*` 都没有该域名」的半状态。
- **pending-resume 自愈**：不再预置 `refreshing=true`，避免 `computeJob` 的 pending+refreshing 守卫直接返回、任务不执行。
- **lastChosen 提升**：`invalidateEntry` 与 `computeJob` 清空 chosen 前把当前节点提升为 `lastChosen`，复活时不会选到更早的节点。
- **临时映射校验保护**：`provisionalStillValid` 在内核未运行/尚未注入、`runtime.slots` 为空时先保留临时映射，避免 `sweep` 批量误清除且无法复活。
- **先行规则命中保护**：连接命中 `rs-fb-*` 但 entry 缺少可信原链路（含 `scopeInvalid`）时跳过并移出先行列表，不把 urltest 组误当成新的规则目标；只有节点规则命中才更新 `appliedAt/observedNode`。
- **先行组可用性**：只为闭包中至少有一个可用叶子的 urltest 组生成先行规则；写文件失败的槽位不注入对应规则。

### 配置

- 新增 `ProvisionalTTL`（默认 `"1440"`）与 `UrltestFallback`（默认 `true`）；修改 `UrltestFallback` 需要重启内核。`ProvisionalTTL=0` 可关闭临时映射。

### 验证

- `tests/availability.test.mjs` 扩展到 35 项，全部通过：新增 `markProvisional`（宽限/超期/blocked/节点缺失/TTL=0/幂等）、`entryStillValid` 宽限保留、`validateCachedEntries` 复活与拒绝、`pruneLoadedEvidence` 证据保留与重启加载端到端、`resolveFallbackUrltest`、`ensureFallbackFor` + `applyMapping` 清理与手动固定保护、`buildFallbackContent` 过滤、`prepareInjection` 规则顺序/预填/关闭开关、`computeJob` provisional 刷新期间 status 写入序列断言（不会转 pending）与 `scopeInvalid` 拒绝、`provisionalStillValid` 未注入保留、`invalidateEntry` 提升 lastChosen、`rebuildFallbackMappings` 空 proxies 保护、`reconstructRuntimeFromConfig` 恢复节点与先行槽位等。
- `node --check` 通过。
- 真实客户端安装与站点验证待进行。

## v2.1.1（2026-11-30）

### 修复

- **可用性探测主动取消后状态码丢失**：探测在 2 秒/16KB 时主动 `HttpCancel`，`Plugins.Download` 取消后抛 `context canceled` 且不返回状态码；v2.1.0 只认 200/206，导致大量正常节点被判 `unknown`，几乎所有域名都变成「无可行节点」。改为 Range 约 2KB、让 2xx 在采样窗口内自然完成；主动取消但未拿到状态码时记为 `ambiguous`，不再写 `unknown`，也不会误判 `ok`。
- **忽略 Range 的站点仍然丢状态码**：已收到部分响应体但状态码被取消丢弃时，补一次无 body 的 `HttpHead` 取状态码（HEAD 2xx 记 `ok`，403/451 仍按 `ambiguous`，405/501 记 `ambiguous`）；GUI 不提供 `HttpHead` 时自动跳过。
- **硬超时分支不可达**：硬超时定时器原来用 `cancelled = cancelled || 'hard-timeout'`，永远覆盖不了 sample 定时器先写入的 `'time'`；改为无条件写 `hard-timeout`。质量测速同时排除硬超时或耗时明显超出采样窗口的样本，避免「卡死 15 秒但已下载 ≥64KB」被当成有效样本。
- **质量测速部分样本失效**：恢复 v2.0.5 的语义——主动取消但已下载不少于 64KB、且未硬超时/明显超时的样本按 `ok/partial_sample` 计速；质量测速只对已 `ok` 的候选执行，不会把 403 错误页当成可用。
- **小页面/无可评分样本导致永不固定**：可行集中没有有效吞吐样本时（例如根路径小于 64KB），在**已确认 ok 的可行节点内**按延迟回退并写映射，不再直接 `no-valid-sample` 撤销映射；blocked/unknown 节点仍不会因延迟回退复活。
- **延迟排序误用**：`latencyRowsFromProbe` 现在复用任意已测到 TTFB 的探测行（包括本轮被取消但已收到首字节的节点），缺少延迟时用探测采样时长作为保守惩罚，避免把「延迟未知」当成 0 毫秒而误选。
- **质量测速池过大**：首次计算只测预筛的 N 个可行节点；后续刷新最多再带上轮可行集 3 个与轮转 3 个，避免上轮 feasible（最多 32）把单轮串行下载撑到 39-44 个。
- **无可信证据的域名反复全量重测**：重试间隔从固定 5 分钟改为指数退避（5 → 10 → 20 → 40 → 60 分钟），`retryCount` 在成功固定或切换指标复用证据后清零，避免 55 个候选 × 数百域名的持续探测。
- **信息节点漏过滤**：默认关键词补充「距离下次重置」；老安装仍保存旧三项默认值时自动补齐，用户自定义过的列表不覆盖。
- **状态文件膨胀**：加载时清理已过期与迁移遗留的 `legacy_unknown` 证据；升级前实测状态文件约 8.9MB。

### 性能

- 可用性探测的 TTFB 直接作为延迟排序依据，移除第二轮全候选延迟测试；只有 2xx 但缺少 TTFB 的少数节点才补测延迟，明显降低首次计算耗时。

### 验证

- `tests/availability.test.mjs` 18/18 通过，新增：硬超时真实路径（mock timer + 永不返回的 Download）、HEAD 回退、延迟回退、探测 Range 断言、质量池首轮限制；`node --check` 通过。
- 真实客户端安装与站点验证待进行。

## v2.1.0（2026-11-29）

### 重构

- **改为可用性优先（availability-first）**：先对全部候选做站点状态探测，只有新鲜 `ok` 证据的节点进入可行集 `F`；延迟/吞吐只在 `F` 内排序。延迟成功只表示「可达」，不再等于「可用」。
- **全候选状态探测**：每个候选都发一次 `Range: bytes=0-16383`、2 秒采样的请求；只有 200/206 记为 `ok`。避免质量模式只测延迟前 N 个，导致后面的 200 节点永远进不了可行集。
- **证据模型**：新增 `nodeAvailability`、`feasible`、`verification`、`lastChosen`、`unavailableReason`，证据带分类、置信度、来源、TTL；`results` 的 24 行截断不再影响已发现的 `blocked` 节点。
- **质量测速只测可行节点**：优先前 N 个（默认 6），同时保留 incumbent、上轮可行节点，并按轮转游标补测剩余可行节点；预筛不再把可用但延迟稍高的节点永久排除。
- **无可行节点不猜**：可行集为空时不固定节点、不按延迟兜底，撤销没有新鲜 `ok` 证据的旧映射，回原路由；状态显示「无可行节点」。
- **信息节点在候选层排除**：新增 `InfoNodePattern`，默认排除「剩余流量 / 套餐到期 / 到期时间」，不再依赖 204 健康探测碰运气。

### 修复

- **根路径 403 被误判为节点不可用**：根路径 403/451 默认 `ambiguous/low`；只有扩展上报的真实资源 403 或同轮存在 2xx 对照时才升级为 `blocked`。根路径 404 单独归类为 `not_found`，不再当作下载失败。
- **站点错误污染全局熔断**：全局 `openUntil` 只由中性 204 健康探测的 `network_error` 驱动；站点 403/401/404/429/5xx 永不写全局熔断。健康成功缓存 10 分钟，失败 60 秒可重测，连续 3 次网络失败才熔断 10 分钟。
- **旧缓存 `ok:true` 与实际状态码不一致**：迁移时完全忽略 `row.ok`，只按 HTTP 状态重新推断；没有 200/206 证据的映射会被撤销。
- **切换指标可能让 blocked/unknown 节点复活**：`bestFromCachedResults` 只接受新鲜 `ok` 证据；无证据时撤销映射并按新指标重算。
- **可用性证据过期后旧映射仍生效**：`entryStillValid`、周期检查、注入前校验都改为检查选中节点的最新证据；证据过期立即撤销映射。
- **状态文件无上限**：保存时按 8MB 预算裁剪日志、归档和旧条目的结果；只裁剪磁盘副本，不破坏内存状态。

### 迁移

- 状态增加 `statsVersion=2`。首次加载 v2 旧状态时：
  - 清空 `nodeStats.openUntil/fails`，原值保留为 `legacyOpenUntil/legacyFails`；
  - 按旧 `results` 的 HTTP 状态重建 `nodeAvailability` 与 `feasible`；
  - 选中节点没有 200/206 证据时撤销映射，`lastChosen` 保留，状态置为 stale。
- `InfoNodePattern` 已加入配置；旧安装缺少该项时由元数据自愈自动补齐。

### 验证

- 新增 `tests/availability.test.mjs`（Node `node:test`，13 项全部通过），覆盖：
  - 200/206/403/451/401/404/410/429/5xx/407/超时/204/健康探测分类；
  - 根路径 403 默认 ambiguous，受控对照升级 blocked，`local_error` 不污染证据；
  - 200+10KB 只算可达、206+64KB 才算有效样本；
  - 旧 `ok:true + 403` 迁移撤销、200 证据保留；
  - 全 403 不固定、全 200 的第 7 个节点可入选、`runQualityTests` 轮转补测第 7 个；
  - `computeJob` 端到端：403 节点被排除、只从 200 可行节点中选；全 403 时 `unavailable`、无映射、`nodeStats.openUntil=0`；
  - 全局熔断只由 `network_error` 触发。
- `node --check` 通过。
- 已复制到测试客户端（`ktm&kitty`）日常使用，初步观察正常；missav 播放等真实场景尚未逐项验证。

## v2.0.5（2026-11-28）

### 修复

- **点击「运行」按钮后按钮永久转圈**：GUI 的 `handleOnRun` 在调用 `manualTrigger` 前把 `p.running = true` 写在插件列表的条目对象上，插件返回后再对同一引用写 `false`。插件在 `onRun` 开头的 `ensureRuntime()` → `healPluginEntry()` 中用 `deepClone` 复制实时条目并 `updatePluginState` 整条替换，条目身份随之改变；复位语句落在已移出数组的旧对象上，新条目一直保留 `running = true`，运行按钮持续转圈，且因 `loading` 带 `pointer-events-none` 无法再次点击，只能重启 GUI。插件菜单「启动 / 停止」经由 `writePluginStatus()` 也有同样问题。
- 自愈与状态/元数据写入改为**原地修改实时条目并传回同一对象**（`healPluginEntry`、`writePluginStatus`、`ensurePluginMetadata`），不再 `deepClone` 后替换，保留对象身份；GUI 对同一条目的 `running`/`loading` 复位因此能正常生效。
- `writePluginStatus()` 在找到实时条目但保存失败时不再回退到元数据 Proxy，避免其 1 秒缓存快照再次替换条目。

### 验证

- 新增真实 Vue 3.5.44 + Pinia store 仿真 harness：用 `effect` 观察 `store.plugins`，模拟「运行」按钮（`p.running = true` → `onRun` → `p.running = false`）与插件菜单「停止」；修复前稳定复现条目被替换、`running` 残留且 effect 观察不到复位，修复后条目身份、按钮状态与落盘均正确，21/21 通过。
- 既有 harness 全部回归通过：元数据缓存 19/19、运行时映射守卫 11/11、生命周期 8/8、更新转圈仿真 5/5、硬超时与注入位置；`node --check` 通过。

## v2.0.4（2026-11-28）

### 修复

- **运行时映射为空时，计算任务会误把全部域名判为「无候选」并持久化清空映射**：热更新/重载后的新实例、内核未运行或尚未注入时，`runtime.slots` 为空；此时「重新计算全部」、切换最优类型、周期检查与连接触发入队的任务，都会因候选过滤依赖槽位而得到空候选，进而把条目置为 stale、删除映射并保存。
- `computeJob` 增加运行时映射守卫：映射为空时直接跳过，只清除本任务的 `refreshing` 标记并记录「内核尚未注入分流规则」，不改变条目状态、不删除映射，等映射恢复后再重算。
- `RecomputeAll` 与 `switchMetric` 入口新增 `ensureRuntimeReady()`：必要时从 `data/sing-box/config.json` 反向重建运行时映射；仍不可用则提示并中止，缓存与映射保持不变。最优类型的修改会在映射恢复后由周期检查/连接访问按新指标自动生效。
- 说明：`ensureRuntimeReady()` 复用 `ensureRuntime()`，同时恢复连接监听与周期检查并清理 GUI 更新标记。

### 验证

- 新增 harness：预置「已过期且 active」的缓存条目，在运行时映射为空时分别触发「重新计算全部」「切换最优类型」与面板打开触发的周期检查（`onRun` → `sweep` 入队 → `computeJob`）；条目保持 `active`、`chosen` 不变，`reason` 记录为「内核尚未注入分流规则」，未发生 removeMapping。未注入时连接监听本身会在入口提前返回，不会入队。
- 注入/重建恢复映射后再次「重新计算全部」可正常入队并提示成功；`node --check` 与既有生命周期、元数据缓存、硬超时/注入位置 harness 全部回归通过。

## v2.0.3（2026-11-28）

### 修复

- **插件自愈可能被元数据 Proxy 的 1 秒缓存覆盖**：GUI 的 `getPluginMetadata` 会把插件对象缓存 1000ms，`Plugin.status` 的 setter 从该缓存取对象再整条写回插件列表。更新后的首个钩子通常在 1 秒内执行，于是即使先做了 `updating = false` 自愈，随后的状态写入仍会把更新前的旧快照（含 `updating = true`、旧版本号、旧配置）写回，导致更新按钮再次转圈、插件元数据自愈失效（安装目录 `plugins.yaml` 版本长期停在 v2.0.0 即此原因）。
- 插件不再直接执行 `Plugin.status = ...`，统一改为 `writePluginStatus()`：从 store 的插件列表中读取**实时条目**，只修改 `status`（同时确保 `updating = false`）后调用 `updatePluginState` 替换，完全绕开 Proxy 的 1 秒对象缓存；`readPluginStatus()` 同样读取实时条目，避免返回值来自旧缓存。
- `healPluginEntry()` 改为复用实时条目查找逻辑，行为不变。

### 验证

- 新增带 1 秒缓存的元数据 Proxy 仿真 harness：完整模拟 `getPluginMetadata` 的 `lastPlugin` 缓存、status setter、`updatePluginState` 的 splice 与缓存回写，以及 `_doUpdatePlugin` 的 dispose → 脏快照 → finally 顺序。
- 验证结果：更新后直接写 `Plugin.status` 会把 `updating = true` 与旧版本号写回列表（复现问题）；改用 `writePluginStatus()` 后，`onReady` / `onCoreStarted` / `Start` / `Stop` 结束时列表仍为 `updating = false`，版本保持 `v2.0.3`。
- `node --check` 通过；既有生命周期 harness 8/8、store 机制 sim 5/5、硬超时与注入位置 harness 全部通过。

## v2.0.2（2026-11-28）

### 修复

- **「检查更新 → 更新全部」后本地插件的更新按钮永久转圈**：GUI 在更新本地（`type: File`、无云端地址）插件时，会先写入一份 `updating = true` 的内部快照；之后插件写 `Plugin.status` 时，元数据 Proxy 会用这份快照替换插件列表项，使 `updating` 永远为 true。插件现在在 `onDispose` 返回后延后一拍、并在所有生命周期钩子里用干净条目覆盖列表与缓存，更新按钮随即恢复，且该标记不会被持久化到 `plugins.yaml`。
- **热更新后后台刷新停摆**：GUI 的「更新全部 / 重新加载」只销毁实例并清空模块缓存，不会重新触发 `onReady`，因此连接监听与周期检查不会自动恢复。新实例在下一个钩子（`onBeforeCoreStart` / `onCoreStarted` / `onRun` / `Start` / `Stop`）中被创建时会幂等地重新注册连接监听、启动周期检查并恢复元数据。

### 验证

- GUI store 机制对照：按 `_doUpdatePlugin` 的真实顺序（`disposePluginInstance` → `upsertPluginCache(updating=true)` → `finally` 只清旧对象）与元数据 Proxy 的状态写入路径建模，5/5 项通过：更新后缓存快照携带 `updating=true`；状态写入会把该快照写回列表（复现转圈）；插件侧自愈可清除标记。
- 生命周期 harness（模拟 Pinia store 的 `updatePluginState` 替换与缓存回写）8/8 项通过：首次加载注册连接监听；更新后缓存脏；`onDispose` 的延迟自愈清除缓存；状态写入不再带回转圈；模块重建后 `onCoreStarted` 清除脏缓存并阻止转圈；`onRun` 同样自愈。
- `node --check` 通过；硬超时与注入位置 harness 复跑通过（节点规则仍插入 `sniff` 之后）。

## v2.0.1（2026-11-15）

### 修复

- **域名缓存表把「缓存已过期但仍在沿用旧映射」显示为「生效中」并打勾**：状态列改为「缓存有效 / 刷新中 / 已过期（沿用）/ 已过期」；映射列改名为「映射」，并修复其只判断真假、把 ⚠️/暂停也错误渲染成 ✅ 的问题；详情页同步改为显示「映射状态 / 最近命中映射」。表格下方补充 ✅/⚠️/⏳ 图例，明确区分「缓存有效」与「映射仍生效」。
- **打开面板时立即补一次周期检查**：GUI 窗口隐藏到托盘或锁屏时，WebView 定时器可能被系统挂起，导致过期缓存长时间不刷新；重新打开面板后会立刻补检查，不必再等下一个 60 秒周期。
- **下载测速增加硬超时兜底**：底层请求在 `HttpCancel` 后仍不返回时，Promise 会超时退出，避免计算队列永久卡在「进行中」。

### 验证

- `node --check` 通过；面板语义 harness 验证：已过期且仍有映射的条目显示「已过期（沿用）」+ ⚠️，映射列正确渲染 ✅/⚠️/⏳/暂停，详情页显示「映射状态 / 最近命中映射」。
- 硬超时 harness 验证：底层下载 Promise 永不返回时，任务在 `sampleMs + 15s` 内退出队列并完成选优，后续任务不再被阻塞。

## v2.0.0（2026-11-14）

### 重构

- **候选范围改为规则目标出站组的递归闭包**：以连接命中的规则 outbound（或 `route.final`）为根，递归展开全部 `selector` / `urltest` 子组，去重后作为候选池。取代 v1「最近出站组直属叶子」的语义，修复嵌套组（如 `🚀 节点选择 → 🎈 自动选择`）只测到部分节点的问题。
- **注入结构重做**：由「每节点一个测速入口 + 每节点一个远程规则集」改为「**单 mixed 入口 + 每节点用户名 + 每节点 local 规则集**」。
  - 只新增 1 个本地端口（默认 20124）。
  - 规则集使用 `type: local` + `format: source`，文件原子替换后由 sing-box 目录监听热加载，移除定时轮询与 ETag/304 逻辑。
  - 测速路由使用 `auth_user` 匹配 mixed 入站的用户名，替代每节点独立端口。
- **默认指标改为综合评分**（`Balanced = 吞吐 / (1 + 延迟/200)`）；延迟、下载质量、综合评分三种指标全局切换，切换后断开连接并重测，互不复用缓存。
- **信息节点不再按名称默认排除**：`ExcludeNodes` 默认为空，所有节点（含信息节点）参加延迟/下载测试；新增 `gstatic.com/generate_204` 健康探测（10 分钟缓存），信息节点通常无法通过 204 探测而自然落选。整批候选都无法通过时自动回退为不拦截。
- **质量测试改为单 worker 串行**：避免并发抢带宽导致速度不可比；先按延迟预筛前 N 名（默认 6），只测预筛后的节点。
- **状态文件升级为 v2 并原子保存**：`state.json.tmp → state.json`，保留 `state.json.bak`；主文件损坏自动从备份恢复。v1 缓存迁移为「待重新计算」，不沿用旧语义。
- **生命周期与注入解耦**：停止状态下 `onBeforeCoreStart` 返回原配置；停止/禁用会清空规则集文件；插件热重载或附着到已运行内核时，从 `data/sing-box/config.json` 反向恢复前缀、槽位、用户名与测速端口。
- 新增节点健康、失败次数、熔断到期、最近成功/失败时间等状态；连续 3 次失败熔断 10 分钟，成功一次恢复。
- 选优加入滞回：延迟需快 ≥15% 且 ≥10ms，质量/综合评分需高 20%，避免抖动。
- 规则/候选闭包使用指纹校验；规则目标变化、节点消失、指纹不一致时自动失效旧缓存。
- 配置项移除 `ServerPort`、`RuleSetInterval`、`QualityWorkers`；新增 `QualityPreFilterMax`；启动时自动清理旧配置项。
- 面板重做：状态卡新增注入方式/测速入口/队列/健康通过数；域名表新增候选数、生效状态、详情（原链路、规则目标、递归候选、逐节点明细、指纹）；策略组表新增类型、闭包节点数、健康通过数、管控域名（生效/缓存）。
- 仅支持 sing-box 1.14+（依赖 `sniff` 动作、`auth_user`、local 规则集热加载、mixed `users`）。

### 修复（相对 v1）

- **修复首次出现域名的测速结果必定被丢弃**：`state.domains[domain] = entry` 后必须重新读取 Vue reactive 返回的代理对象再做身份比较，否则新建条目的结果会被误判为过期，域名长时间停留在「计算中/刷新中」且不写入规则集。
- **修复路由规则目标变化后旧缓存永不失效**：注入前对原始 `route.rules` 计算整体指纹并持久化（`routeHash`），指纹变化时失效全部 active 缓存，避免域名被旧节点持续劫持、新加的直连/分流规则永不命中。
- **修复热重载/新实例用空状态覆盖磁盘缓存**：`saveState` 与所有读写入口先等待 `loadState` 完成；`loadState` 增加并发保护，主/备文件都无法解析时跳过加载以保护原文件。
- **修复热重载后反向恢复写空规则集**：`reconstructRuntimeFromConfig` 先加载 state 再 `rebuildMappings`，已固定域名的规则集不会在打开面板/启动时被清空。
- **修复清空队列后 `refreshing` 永久残留**：停止、禁用、内核停止、暂停与指标切换清空队列时统一复位无对应任务的刷新标记；连接处理与周期检查增加自愈，避免域名永久卡在「刷新中」且不再自动重算。
- **修复切换指标时 pending 条目被跳过**：pending 条目在指标变化时直接失效，不再等待 10 分钟超时。
- **修复节点规则插入位置**：优先按 profile 中 `InsertionPoint` 之前的实际规则数插入，避免插到广告拦截等规则之前；启发式回退补充识别 `network: icmp`。
- **修复插件销毁后的残留写入**：`onDispose` 停止在途测速、清空队列与定时器，并阻止已销毁实例继续写状态或规则集。
- 修正就绪日志版本号重复（`vv2.0.0`），以及质量回退时日志显示 `评分 -Infinity` 的问题（改为 `-`）。
- 有效期内且状态为 active 的缓存不再跳过规则复核，规则改变后不会继续套用旧映射。
- 过期条目不再继续生效：进入刷新期后沿用旧映射，刷新完成后替换；计算失败按重试策略处理。
- 修复 `ManualPinPolicy = rule` 时被 else-if 吞掉、误判链路固定的问题；固定判定矩阵按 `chain` / `rule` / `strict` 重写。
- 质量测试只接受 HTTP 200/206 且 ≥64KB 的响应，拒绝把 4xx/5xx 或空响应计为成功；主动取消的部分下载仍按实际字节计速。
- 注入失败时清空运行时槽位/端口映射，不再误报「已注入」。
- 反向恢复时先重建槽位映射再写规则集文件，避免用空规则集覆盖有效文件。
- 修复插件元数据自愈在深拷贝前修改 store 对象、导致配置项重复或丢失的问题。
- 周期性刷新不再丢弃排队过久的任务，改为每轮最多刷新 8 个域名，避免长队列被饿死。

### 验证

- 代码通过 `node --check` 语法检查；修复项由真实语义 Vue reactive harness 回归（首算保留、路由变化失效、热重载状态保护、Stop 队列复位、pending 指标切换、AutoStartup/暂停注入）。
- 真实客户端 + sing-box 1.14.4 + `ktm&kitty(Copy)` 实测：
  - 注入 141 条路由规则、59 个节点槽位、59 个 local 规则集、单测速入口 `127.0.0.1:20124`/59 个 `users`；节点规则插入索引 68（`InsertionPoint` 生效），前一条为 `GeoIP-Private`。
  - 递归候选：youtube 59、hanime 35（非日本|韩国）、ani.gamer 6（台湾）、cdn.plyr 59（final）；59 个候选中 38 个通过 `generate_204` 健康探测。
  - 选优结果：youtube → 🇯🇵Japan 03（1768.1 KB/s / 306 ms / 综合 698.9）、hanime → 🇨🇳 TW台湾-02、ani.gamer → 🇨🇳 TW台湾-02、cdn.plyr → 🇰🇷 KR韩国-2。
  - local 规则集热加载未重启内核即生效：真实连接日志 `outbound/vmess[🇨🇳 TW台湾-02]` 与插件选中节点一致；直连域名走 `direct` 未被接管。
  - 状态 v2 迁移 98 条 v1 缓存为 stale；`routeHash` 持久化；端口 20122/20123/20124 正常；导出配置不经过注入钩子。

## v1.0.6（2026-11-06）

### 调整

- 候选节点改为按「最近出站组」取：链路中紧挨最终节点的第一个组，只取直接叶子成员，不递归展开子组。
- final 兜底同样按最近出站组（例如 `漏网之鱼 → 节点选择 → 自动选择 → 美国03` 取「自动选择」组成员）。
- 最终节点是信息节点时，从同一最近组中排除信息节点后重选，不再整条跳过。
- 路由规则直接指向具体节点、或链路中存在手动固定的 Selector 时仍然跳过。
- 域名缓存表新增「候选组」列；策略组面板「管控域名」改为按候选组统计；详情增加候选组信息。

## v1.0.5（2026-11-06）

### 改进

- 策略组面板把「状态」列改名为「固定判定」，并新增「管控域名（生效/缓存）」列，直接显示插件为该组路由的域名数量，便于确认自建组是否被接管。
- 面板补充说明：插件按域名直接指定节点，不会修改策略组自身的当前选择；策略组只作为候选池。

## v1.0.4（2026-11-06）

### 修复

- **注入与运行状态严格绑定**：`onBeforeCoreStart` 在停止状态下直接返回原配置，内核中不再保留规则集、测速入口和路由规则。
- 点「停止」时如果内核仍含注入项，会提示重启内核以移除；禁用插件同理。取消重启时注入项保持惰性（规则集为空），并在下次内核启动时移除。
- 点「启动」时如果内核未注入，提示重启内核完成注入；如果内核已有注入项，直接恢复缓存映射，无需重启。
- 停止状态下规则集为空、`appliedAt` 清空，面板显示「未注入」并给出说明；重新启动后从缓存恢复。
- 退出 GUI 后：下次启动若插件处于停止状态（`AutoStartup` 默认关闭），不会再注入任何内容。

## v1.0.3（2026-11-06）

### 修复

- `AutoStartup` 默认值改为**关闭**：开启后才跟随 GUI 自动启动，默认保持停止，避免意外接管。
- 停止状态下不再应用缓存映射；手动「启动」后从缓存恢复映射（≤ 规则集刷新间隔生效）。
- 插件热重载、客户端附着到已在运行的内核、或内核由外部启动时，会从 `data/sing-box/config.json` 反向恢复节点槽位与测速端口映射，不再误报「需要重启内核才能注入分流规则」。打开面板时也会先尝试恢复。

## v1.0.2（2026-11-06）

### 新增

- 配置项「跟随 GUI 自动启动」（`AutoStartup`，默认开启）：每次启动 GUI 时自动进入运行状态；关闭后需要在插件菜单中手动「启动」。参考 TrafficMonitor 插件的同名开关思路。
- 插件启动时自动检测并补齐缺失的 `AutoStartup` 配置项与版本号，避免客户端用旧内存元数据回写 `plugins.yaml` 后开关消失。
- 面板概览新增「跟随启动」状态显示。

## v1.0.1（2026-11-06）

### 修复

- **切换最优类型时保留另一指标的缓存**：每个域名用 `alt` 保存另一套结果，切回时若仍在 TTL 内直接恢复映射，不再重复测速。切换期间会取消在途测速、清空队列，并通过 `metricEpoch` 丢弃旧指标的迟到结果。
- **策略组面板显示全部组类型**：此前只显示 `Selector`，手动添加的 `URLTest` 组（如 台湾 / 非日本 / 非日本|韩国）不会出现；现在显示 Selector + URLTest，并新增「类型」列。手动固定判定仍只针对 Selector。
- **域名缓存增加内层滚动条**：表格设置 `max-height: 42vh`，独立滚动且表头吸顶，不再把整个弹窗撑长。
- 域名缓存表新增「类型」列；详情页新增「另一指标缓存」区块。

## v1.0.0（2026-11-06）

首个版本。

### 功能

- 按完整域名（`a.b.c.d`）自动选择最优境外出站节点。
- 支持「延迟」与「下载质量」两种全局指标；切换后清空缓存并断开全部连接。
- 延迟测试使用 Clash API `/proxies/{node}/delay`，目标为当前请求域名。
- 质量测试使用每节点独立的本地测速入口，真实下载目标域名页面并按吞吐排序。
- 域名缓存默认 1 小时，支持 TTL、最大域名数与 LRU 清理。
- 后台异步计算、串行队列、同域名去重；计算期间沿用原链路/旧映射。
- 跳过直连/拒绝、规则级固定节点、链路级手动固定节点。
- 支持 `ManualPinPolicy` 三种判定口径与 `IgnorePinGroups` 忽略列表。
- 默认排除「剩余流量 / 距离下次重置 / 套餐到期 / 官网」等信息节点。

### 机制

- 通过 `onBeforeCoreStart` 注入：每节点远程规则集、每节点本地测速入口、置顶测速/节点路由规则。
- 规则集使用 `initial_path` 本地兜底 + ETag 304，支持热更新（默认 15 秒）。
- 节点规则带 `clash_mode: "rule"` 与 `network: "tcp"`，兼容全局/直连模式与 QUIC 拦截规则。
- 注入失败自动回退原配置。
- 导出配置不经过注入钩子，不会被污染。

### 面板

- 运行状态、域名缓存、逐节点测试明细、策略组固定状态、调试日志。
- 菜单：启动 / 停止 / 清空缓存 / 重新计算全部 / 重启内核。

### 验证

- 真实 `config.json` 注入后通过 `sing-box check`。
- 独立 sing-box 实例验证规则集热更新、每节点独立入口路由、ETag 304。
- 实际客户端运行验证：55 个域名缓存，51 个生效，规则集 15 秒轮询正常。

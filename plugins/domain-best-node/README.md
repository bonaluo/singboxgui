# 域名最优节点（Domain Best Node）

GUI.for.SingBox 插件：按**完整域名**为每个站点自动挑选对该域名最优的境外出站节点，并缓存结果。

- 插件 id：`domain-best-node`
- 版本：`v1.0.4`
- 类型：`File`
- 入口文件：[plugin-domain-best-node.js](plugin-domain-best-node.js)
- 适用：GUI.for.SingBox（内置 sing-box 1.14.x 验证）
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
| 路由规则直接指定具体节点时不干预 | 命中 `route(具体节点)` 时跳过 |
| 组路由时从组内挑最优 | 递归展开该 Selector/URLTest 组的所有代理节点作为候选 |
| 未命中规则、走默认兜底时从所有节点挑最优 | 候选 = 全部代理节点（排除直连/拒绝/信息节点） |
| 只对走境外节点的域名生效 | 实际链路为 direct/block 时跳过 |
| 延迟 / 下载质量两种指标，全局切换 | 配置项 `MetricType`；切换后断开全部连接，但**两种指标的结果分开缓存**，切回时可直接复用 |
| 用当前请求域名测试 | 延迟与质量都以 `https://<完整域名>[:端口]/` 为目标 |
| 按域名缓存，默认 1 小时 | 配置项 `CacheTTL`，key 为完整域名（如 `a.b.c.d`） |
| 计算期间沿用原链路 | 计算前不清除旧映射；首次计算期间保持原路由 |
| 后台异步计算、同域名去重 | 串行队列 + `inflight`/`queue` 去重 |
| 新映射不重启内核即可生效 | 每节点一个远程规则集，sing-box 按 `RuleSetInterval` 热加载 |
| 调试信息完整保留 | 原链路、命中规则、候选节点、逐节点测试结果、生效状态、日志 |

额外能力：

- 面板直接展示所有 Selector 的当前选择，标出被「手动固定」的组，便于排查为什么没有优化。
- 支持忽略指定策略组的固定判定（可与本仓库外的「节点智能切换」插件共存）。
- 导出配置（共享到手机、同步 Gist 等）不会包含插件的注入内容。
- 注入失败自动回退原配置，不会导致内核无法启动。

---

## 工作原理

```
连接到达
  │
  ├─ 读取 Clash API /connections：metadata.host / rule / chains
  │
  ├─ 还原原链路：
  │     rule = "rule_set=GeoLocation-!CN => route(🚀 节点选择)"
  │     chains = [实际节点, 子组, 目标组]
  │
  ├─ 跳过判定（直连/拒绝、规则级固定、链路级手动固定）
  │
  ├─ 缓存有效 → 直接使用（规则集已在路由）
  │
  └─ 缓存失效/不存在 → 入队后台计算
        ├─ 延迟模式：并发调用 /proxies/{node}/delay?url=https://<域名>/
        └─ 质量模式：先延迟预筛，再用「每节点独立的本地测速入口」
                     真实下载目标域名页面，按吞吐排序
        │
        ├─ 结果写入 state.json
        ├─ 域名写入对应节点的规则集文件
        └─ sing-box 在 ≤ RuleSetInterval（默认 15s）内热加载
             → 之后的新连接走最优节点（不断开现有连接）
```

### 注入点

`onBeforeCoreStart(config, profile)` 在每次内核启动前执行（导出配置不会经过该钩子），插件会向生成的 sing-box 配置追加：

1. 一个直连 `http_client`（规则集从 `127.0.0.1` 拉取）。
2. **每个可代理节点一个远程规则集**：
   - `url = http://127.0.0.1:<规则集服务端口>/dao/rs-<slot>.json`
   - `initial_path = data/third/domain-best-node/rulesets/rs-<slot>.json`
   - `update_interval = <RuleSetInterval>s`
3. **每个可代理节点一个本地测速入口**：`mixed` 入站，监听 `127.0.0.1:<TestPort+slot>`，端口启动前会探测是否空闲。
4. 置顶路由规则：
   - 测速入口 → 对应节点（保证测速流量不被域名规则劫持）
   - 节点规则（放在 `sniff` 规则之后、业务规则之前）：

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

注入前会用 `sing-box check` 同等的结构约束做校验；注入过程任何异常都回退原配置。

### 为什么不用「切换策略组选中节点」

一个 Selector 的选中节点是**全局**的，无法按域名区分；而 sing-box 的路由规则是静态的，动态增加 `domain` 规则必须重启内核。插件的做法是把「域名 → 节点」写进**按节点划分的远程规则集**，利用 sing-box 的规则集热更新能力，在不重启内核的情况下实现按域名分流。

---

## 安装

### 1. 复制插件源码

把 [plugin-domain-best-node.js](plugin-domain-best-node.js) 复制到 GUI 目录：

```bash
# <GUI目录> 指 GUI.for.SingBox 的安装目录（其下应有 data/plugins/）
cp plugin-domain-best-node.js "<GUI目录>/data/plugins/"
```

> `data/plugins/` 下的副本是客户端实际加载的文件；本仓库是源码与文档的版本管理源。修改后需要同步复制。

### 2. 追加插件条目

把 [plugins.entry.yaml](plugins.entry.yaml) 的内容追加到 `<GUI目录>/data/plugins.yaml` 末尾（该文件顶层是数组）。

> 如果客户端正在运行，它可能会在保存插件状态时覆盖 `plugins.yaml`。建议先关闭客户端再修改。

### 3. 重启客户端并启动插件

重启 GUI.for.SingBox，在「插件」页应出现 **域名最优节点**。插件默认处于停止状态（`AutoStartup` 默认关闭）。

- 右键插件 →「启动」；如果内核尚未注入，会提示重启内核 → 同意后注入。
- 首次注入会新增「节点数量」个本地测速端口与规则集（按当前配置约 52 个），并断开一次连接。
- 如需以后启动 GUI 时自动运行，打开配置项「跟随 GUI 自动启动」。

### 升级

1. 用新版本覆盖 `data/plugins/plugin-domain-best-node.js`。
2. 在插件页右键 → 「Develope/编辑」重新加载，或重启客户端。
3. 运行状态下重载：若内核已有注入项，会从 `config.json` 恢复映射，无需重启；停止状态下则不会注入。
4. 修改端口或注入结构后，需要重启内核。

### 卸载

1. 关闭客户端。
2. 从 `data/plugins.yaml` 删除 `- id: domain-best-node` 整个条目。
3. 删除 `data/plugins/plugin-domain-best-node.js`。
4. 删除 `data/third/domain-best-node/`（状态与规则集文件）。
5. 重启客户端与内核（确保内核配置中不再引用 `dao-*` 规则集）。

---

## 配置项

在插件页右键 → 「配置插件」中修改。

| 键 | 默认 | 说明 |
|---|---|---|
| `AutoStartup` | `false` | 跟随 GUI 自动启动：开启后每次启动 GUI 自动进入运行状态；默认关闭。停止状态下不注入分流规则，手动「启动」后才注入并恢复缓存 |
| `MetricType` | `Latency` | `Latency` 延迟 / `Quality` 下载质量。切换后断开全部连接；另一指标的缓存保留，切回时可直接复用 |
| `CacheTTL` | `60` | 域名缓存时间（分钟） |
| `LatencyConcurrency` | `8` | 延迟测试并发数 |
| `LatencyTimeout` | `3000` | 单节点延迟测试超时（毫秒） |
| `QualityWorkers` | `4` | 质量测试并发数（1-8），修改无需重启内核 |
| `QualitySampleMs` | `3000` | 单节点下载采样时长（毫秒） |
| `QualityMaxKB` | `2048` | 单节点最大下载量（KB） |
| `QualityPreFilterMax` | `0` | 质量模式只测延迟前 N 名；0 = 所有存活节点 |
| `TestPort` | `20124` | 测速入口起始端口（每节点一个，自动跳过占用端口）。修改需重启内核 |
| `ServerPort` | `20125` | 本地规则集服务端口。修改后需重启内核 |
| `RuleSetInterval` | `15` | 规则集热加载间隔（秒），越短生效越快、开销越大。修改需重启内核 |
| `ManualPinPolicy` | `chain` | 手动固定判定，见[判定规则](#判定规则) |
| `IgnorePinGroups` | `[]` | 命中关键词/正则的策略组不参与固定判定 |
| `ExcludeNodes` | 见下 | 命中关键词/正则的节点不作为候选 |
| `IncludeUDP` | `false` | 是否同时接管 UDP（QUIC）。修改需重启内核 |
| `MaxDomains` | `2000` | 最大缓存域名数，超出按 LRU 清理 |
| `LogRetention` | `2000` | 调试日志保留条数 |
| `VerboseLog` | `false` | 输出详细控制台日志（DevTools） |

`ExcludeNodes` 默认值：`剩余流量`、`距离下次重置`、`套餐到期`、`(^|\s)官网：`。
该默认值会排除订阅里的流量/到期信息节点，但不会误伤 `国内官网：` 这类真实节点。

---

## 判定规则

### 1. 跳过条件

| 情况 | 判定 | 结果 |
|---|---|---|
| 实际链路叶子是 `direct` / `block` | 直连/拒绝 | 跳过 |
| 路由规则的 outbound 是具体节点 | 规则级固定 | 跳过 |
| 路由规则的 outbound 不存在或为 `GLOBAL` | 无法判定 | 跳过 |
| 链路中某个 `Selector` 的当前选择是具体节点且不是默认项 | 链路级固定 | 跳过 |
| 链路中某个 `Selector` 指向子组或 `urltest` | 自动选择 | 继续优化 |
| 候选为空 | 无候选 | 跳过 |

### 2. `ManualPinPolicy` 三种口径

以 `chains = [🇹🇼 TW台湾-2, 🎈 自动选择, 🚀 节点选择]` 为例：

- `chain`（默认）：若 `🚀 节点选择` 的 `now` 是具体节点（如 `🇯🇵Japan 02`）且不是默认项 → 跳过；若 `now` 是 `🎈 自动选择` → 继续。
- `rule`：只检查「路由规则的 outbound 是否直接是具体节点」，组内怎么选都不管。
- `strict`：链路中任意 Selector 只要不是默认状态就跳过。

### 3. 与「节点智能切换」插件的关系

`plugin-smart-proxy-switcher` 会通过 Clash API 修改策略组的选中节点，这在数据上等同于「手动固定」。如果同时使用：

- 把 `ManualPinPolicy` 改为 `rule`；或
- 把该插件管理的组加入 `IgnorePinGroups`（例如填 `节点选择`）。

面板的「策略组选择」会实时标出哪些组被判定为手动固定。

### 4. 候选范围

| 原路由 | 候选 |
|---|---|
| 规则指向策略组 | 递归展开该组，取所有叶子代理节点 |
| 默认兜底（`rule === "final"`） | 所有叶子代理节点 |
| 候选过滤 | 排除 direct/block、`GLOBAL`、`ExcludeNodes` 命中的节点、未注入规则集的节点 |

---

## 面板与调试

插件卡片「运行」打开面板：

- **运行状态**：监控/注入状态、跟随启动开关、最优类型、TTL、规则集服务端口、测速端口、缓存数、队列。
  - 顶部会区分「已停止（未注入）」与「运行中但未注入（需重启内核）」两种提示。
- **域名缓存**（表格带独立内层滚动条）：
  - 域名、状态（生效中/已过期/计算中/失败/已失效）、类型（延迟/质量）、最优节点、原出站、命中规则、更新时间、过期时间、是否已生效。
  - 「详情」展示：
    - 原链路：规则文本、目标出站、实际 chains、端口/协议；
    - 本次测试的全部候选节点及延迟/下载字节/耗时/TTFB/速度/错误；
    - 上一次结果（重算后仍保留）；
    - 另一指标缓存（切回该类型可直接复用）。
- **策略组选择**：显示全部策略组（Selector 与 URLTest），包含类型、当前选择、默认项与是否被判定为手动固定。URLTest 组由 sing-box 自动测速，不参与手动固定判定。
- **调试日志**：跳过原因（含具体固定组与选中节点）、计算开始/完成、规则集写入、注入结果。

菜单项：**启动 / 停止 / 清空缓存 / 重新计算全部 / 重启内核**。

### 数据位置

| 路径 | 内容 |
|---|---|
| `data/third/domain-best-node/state.json` | 域名缓存、测试结果、日志、归档 |
| `data/third/domain-best-node/rulesets/rs-<slot>.json` | 每个节点的规则集 `initial_path` 文件 |
| `data/.cache/domain-best-node/` | 质量测速临时文件（测试后立即删除） |

---

## 运行机制细节

1. **规则集热更新**
   - 每个节点一个远程规则集，`update_interval` 由 `RuleSetInterval` 控制。
   - 插件 HTTP 服务带 ETag，未变化时返回 304，轮询开销很小。
   - `initial_path` 保证本地服务不可用时内核仍能正常启动。

2. **质量测速**
   - 每个可代理节点一个独立的 `mixed` 测速入口（`127.0.0.1:<port>`），路由规则把入口固定到该节点。
   - 使用 `Plugins.Download` 通过入口下载目标域名页面，`Range` 限流、按时长取消，按字节/耗时计算吞吐。
   - 独立端口避免 HTTP 连接复用导致「测到上一个节点」的问题。
   - 测速连接会被插件按 `metadata.type = mixed/dao-test-in-*` 过滤，不会自我触发计算。

3. **重算期间**
   - 域名标记为 `pending`，旧映射继续保留在规则集中，避免短暂回退到原链路。
   - 若连接命中的是插件自己的规则（旧映射尚未热更新），使用 state 中记录的**原链路**继续计算，不会误判为「规则级固定」。

4. **失效与校验**
   - 缓存过期、指标切换、配置变化时按需重算。
   - 内核启动时校验：节点是否仍存在、原出站组是否仍存在且被规则引用；失效项会被丢弃并在日志中记录。

5. **分指标缓存与类型切换**
   - 每个域名同时保存「延迟」和「下载质量」两套结果（当前指标 + `alt` 另一指标）。
   - 切换类型时优先复用目标指标的新鲜缓存，不重复测速；没有缓存时才标记为待计算。
   - 切换期间会取消在途测速、清空队列，并丢弃旧指标的迟到结果，避免结果串指标。
   - 切回原类型时，若原缓存仍在 TTL 内，会立即恢复对应节点映射（不断线重算）。

6. **运行状态与注入**
   - **只有运行状态下才注入**：`onBeforeCoreStart` 在停止状态直接返回原配置，内核中不会保留规则集、测速入口或节点路由。
   - 点「停止」/禁用时，如内核仍含注入项，会提示重启内核移除；取消重启则保留惰性内容（规则集为空），下次启动内核时移除。
   - 点「启动」时，若内核未注入会提示重启内核完成注入；若已有注入项则直接恢复缓存映射。
   - 插件热重载、客户端附着到已运行内核时，会从 `data/sing-box/config.json` 反向恢复槽位与测速端口，不误报「未注入」。

---

## 已知限制

1. 新映射只对**新连接**生效，最迟约 `RuleSetInterval`（默认 15 秒）；需要立即生效请「重启内核」。
2. 每个可代理节点会新增一个本地 `127.0.0.1` 测速端口，仅本机可访问。
3. 质量模式会对每个存活节点真实下载目标页面（单节点默认 3 秒 / 2MB 上限），请注意流量。
4. 默认只接管 TCP；QUIC/UDP 仍走原有规则。需要接管 UDP 时打开 `IncludeUDP`。
5. 修改路由规则、把域名改为直连/固定节点后，旧缓存不会立即失效；可清空缓存或等 TTL 过期。重启内核时会自动校验并丢弃失效项。
6. 仅通过 `onBeforeCoreStart` 注入，因此导出配置不会带上测试入口和规则集。
7. 若客户端在运行期间保存了 `plugins.yaml`，手工追加的条目可能被覆盖；建议关闭客户端后安装/升级。

---

## 验证记录

以下为 v1.0.0 的实现验证（GUI.for.SingBox + 内置 sing-box 1.14.4）：

- 插件模块加载、14 个钩子导出正常。
- 用真实 `config.json` 执行 `onBeforeCoreStart`：生成 52 个测速入口、52 个节点规则集、52 条测速规则、52 条节点规则；`sing-box check` 通过。
- 独立 sing-box 实例验证规则集热更新：空规则集 → 更新为包含 `example.com` 后 2 秒内路由切换。
- 独立 sing-box 实例验证每节点独立入口：两个入口分别固定走两个节点。
- 规则集 HTTP ETag 304 正常；状态 → 规则集文件 → HTTP 响应全链路正常。
- 实际客户端运行：55 个域名进入缓存（51 个生效、4 个因全部节点不可用失败），规则集每 15 秒 304 轮询正常。
- 分指标切换：延迟 → 质量复用 1 个质量缓存、1 个待计算；切回延迟时 2 个全部复用，未重复测速。
- 状态恢复：从运行中的 config.json 恢复 52 个节点槽位/测速入口，不误报需要重启内核；停止时规则集为空，启动后从缓存恢复。
- 注入语义：停止状态下 `onBeforeCoreStart` 返回原配置（无 `dao-*` 注入）；启动时若未注入会提示重启内核，已注入则直接恢复映射。
- Clash API `/proxies/{node}/delay?url=https://<域名>/` 用真实域名返回真实延迟。

---

## 开发说明

### 使用的插件钩子

| 钩子 | 用途 |
|---|---|
| `onRun` | 打开面板 |
| `onReady` | 加载状态、启动规则集服务、注册连接监听 |
| `onEnabled` / `onDisabled` | 启动/停止服务、提示重启内核 |
| `onBeforeCoreStart` | 注入规则集、测速入口、路由规则 |
| `onCoreStarted` | 校验注入结果、提示固定组、恢复监控 |
| `onCoreStopped` | 取消在途测速、清理队列 |
| `onConfigure` | 指标切换、端口变更提示/重启服务 |
| `onDispose` | 保存状态、停止服务、注销监听 |
| `Start` / `Stop` / `ClearCache` / `RecomputeAll` / `RestartCore` | 菜单动作 |

### 依赖的关键 API

- `Plugins.useKernelApiStore()`：`running`、`proxies`、`onConnections`、`restartCore`
- `Plugins.useProfilesStore()`：读取当前 profile 的 `experimental.clash_api`
- `Plugins.StartServer` / `StopServer` / `ListServer`
- `Plugins.Download` / `HttpCancel` / `asyncPool`
- Clash API：`GET /connections`、`DELETE /connections`、`GET /proxies/{name}/delay`

### 插件 id 注意事项

自定义插件 id **不能以 `plugin-` 开头**，否则 GUI 会把它当作 Plugin-Hub 远端插件去查找并报错。本插件使用 `domain-best-node`。

---

## 变更记录

见 [CHANGELOG.md](CHANGELOG.md)。

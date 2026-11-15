# 域名最优节点（Domain Best Node）

GUI.for.SingBox 插件：按**完整域名**为每个站点自动挑选对该域名最优的境外出站节点，并缓存结果。

- 插件 id：`domain-best-node`
- 版本：`v2.0.0`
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
| 路由规则直接指定具体节点时不干预 | 命中 `route(具体节点)` 时跳过 |
| 规则指向出站组时从组内挑最优 | 取规则目标出站组的**递归闭包**（子组会继续展开），不再只取「最近出站组」的直属节点 |
| 未命中规则、走默认兜底时挑最优 | `route.final` 同样按递归闭包挑最优 |
| 前提：只对走境外节点的域名生效 | 实际链路为 direct/block/dns 时跳过 |
| 三种指标，全局切换 | `Latency` / `Quality` / `Balanced`（默认综合评分）；切换后断开连接，已有结果可在指标间复用 |
| 用当前请求域名测试 | 延迟与质量都以 `https://<完整域名>[:端口]/` 为目标 |
| 信息节点也参与测试，不按名字直接排除 | 采用中立的 `204` 健康探测；信息节点会参加测试，但通常无法通过 204 探测 |
| 按域名缓存，默认 1 小时 | `CacheTTL`；过期后后台刷新，刷新期间继续沿用当前映射 |
| 过期条目不会立即删除 | 列表保留用于重试和查看详情；仅在超过 `MaxDomains` 的 LRU 清理、手动清空缓存或节点/规则失效时移除。未写入映射的条目不影响路由 |
| 新映射不重启内核即可生效 | 每节点一个 **local** 规则集文件，sing-box 文件监听热加载（约 100ms 防抖） |
| 避免频繁切换 | 20% 分数滞回 + 连续失败熔断（3 次失败后暂停 10 分钟） |
| 调试信息完整保留 | 原链路、规则目标、递归候选、逐节点延迟/速度/TTFB/状态、指纹、映射状态、日志 |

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
  ├─ 缓存有效 → 直接使用
  │
  └─ 缓存失效/不存在 → 入队后台计算
        ├─ 204 健康探测（10 分钟缓存）：排除无法正常代理的节点
        ├─ 延迟：并发调用 /proxies/{node}/delay?url=https://<域名>/
        ├─ 质量：延迟预筛前 N 名 → 单入口串行下载目标域名 → 按吞吐排序
        ├─ 综合评分：吞吐 / (1 + 延迟/200)
        ├─ 滞回选优 + 熔断
        ├─ 结果写入 state.json
        ├─ 域名写入对应节点的 local 规则集文件
        └─ sing-box 文件监听热加载 → 新连接走最优节点
```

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
       { "username": "daou1", "password": "dao-..." }
     ]
   }
   ```

   每个候选节点对应一个用户名，不再为每个节点开一个端口。

2. **测速路由**（位于所有业务规则之前）：

   ```json
   { "action": "route", "auth_user": "daou0", "outbound": "🇭🇰 HK香港-1" }
   ```

3. **每个可代理节点一个 local 规则集**：

   ```json
   {
     "tag": "dao-rs-0",
     "type": "local",
     "format": "source",
     "path": "<GUI目录>/data/third/domain-best-node/rulesets/rs-0.json"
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

注入前会校验缓存条目：节点是否仍存在、规则目标组是否存在、选中节点是否仍在递归闭包中、候选指纹是否一致。同时用**原始路由规则的整体指纹**检测规则目标变化：任何规则改动都会让全部 active 缓存失效，下一次访问时重新按新规则学习，避免域名被旧映射持续劫持。任何异常都回退原配置。

### 为什么不用「切换策略组选中节点」

一个 Selector 的选中节点是**全局**的，无法按域名区分；而 sing-box 的路由规则是静态的，动态增加 `domain` 规则必须重启内核。插件的做法是把「域名 → 节点」写进**按节点划分的本地规则集**，利用 sing-box 的规则集文件热更新能力，在不重启内核的情况下实现按域名分流。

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
- 首次注入只新增 **1 个本地端口**（默认 20124）与「节点数量」个 local 规则集。
- 如需以后启动 GUI 时自动运行，打开配置项「跟随 GUI 自动启动」。

### 升级

1. 用新版本覆盖 `data/plugins/plugin-domain-best-node.js`。
2. 在插件页右键 → 「Develope/编辑」重新加载，或重启客户端。
3. v1 → v2 的旧缓存会在加载时迁移为「待重新计算」，不会套用旧语义。
4. 注入结构已变化，升级后需要重启内核一次。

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
| `AutoStartup` | `false` | 跟随 GUI 自动启动；默认关闭。停止状态下不注入分流规则 |
| `MetricType` | `Balanced` | `Latency` 延迟 / `Quality` 下载质量 / `Balanced` 综合评分。切换后断开全部连接并重新测试 |
| `CacheTTL` | `60` | 域名缓存时间（分钟）；过期后台刷新期间继续使用旧映射 |
| `LatencyConcurrency` | `8` | 延迟测试并发数 |
| `LatencyTimeout` | `3000` | 单节点延迟测试超时（毫秒），失败会重试一次 |
| `QualitySampleMs` | `3000` | 单节点下载采样时长（毫秒） |
| `QualityMaxKB` | `2048` | 单节点最大下载量（KB），达到上限主动断开 |
| `QualityPreFilterMax` | `6` | 质量模式只测延迟前 N 名；0 = 所有存活节点（很慢） |
| `TestPort` | `20124` | 单个测速入口的起始端口，自动探测空闲端口。修改需重启内核 |
| `ManualPinPolicy` | `chain` | 手动固定判定，见[判定规则](#判定规则) |
| `IgnorePinGroups` | `["节点选择","Select"]` | 命中关键词/正则的策略组不参与固定判定；默认忽略「节点选择 / Select」，与「节点智能切换」共存 |
| `ExcludeNodes` | `[]` | 可选。命中关键词/正则的节点不作为候选；默认不排除任何节点 |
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
- 排除 direct/block/dns、`ExcludeNodes` 命中的节点、未注入槽位的节点。
- 信息节点**不会**被默认排除；它们同样参加延迟/下载/健康探测，只是通常无法通过 204 健康探测。
- 路由规则直接指向具体节点 → 不管控。
- 链路中存在手动固定的 `Selector` → 按 `ManualPinPolicy` 跳过。

---

## 面板与调试

插件卡片「运行」打开面板：

- **运行状态**：监控/注入状态、跟随启动、最优类型、TTL、注入方式（本地规则集数量）、测速入口、缓存数、队列/进行中、节点健康通过数。
- **域名缓存**：
  - 域名、状态（缓存有效/刷新中/已过期（沿用）/已过期/计算中/失败）、类型、最优节点、延迟、速度、评分、规则目标、候选数、命中规则、过期时间、映射（✅ 缓存有效且已写入 / ⚠️ 已过期但沿用旧映射 / ⏳ 未写入 / 暂停）。
  - 「详情」展示：原链路、规则目标、递归候选闭包、缓存指纹、逐节点延迟/速度/字节/HTTP 状态/TTFB/错误。
- **策略组选择**：类型、当前选择、默认项、固定判定、闭包节点数、健康通过数、管控域名（生效/缓存）。
- **调试日志**：跳过原因（含具体固定组与选中节点）、计算开始/完成/保持、规则集写入、注入结果。

菜单项：**启动 / 停止 / 清空缓存 / 重新计算全部 / 重启内核**。

### 数据位置

| 路径 | 内容 |
|---|---|
| `data/third/domain-best-node/state.json` | 域名缓存、测试结果、日志、归档、节点健康/熔断状态 |
| `data/third/domain-best-node/state.json.bak` | 上一次成功保存的备份 |
| `data/third/domain-best-node/rulesets/rs-<slot>.json` | 每个节点的 local 规则集文件 |
| `data/.cache/domain-best-node/` | 质量测速临时文件（测试后立即删除） |

---

## 运行机制细节

1. **规则集热更新**
   - 每个节点一个 `local` + `source` 规则集，sing-box 监听其所在目录。
   - 插件先写 `rs-N.json.tmp`，再原子替换 `rs-N.json`；sing-box 约 100ms 防抖后重载。
   - 重载失败时 sing-box 保留旧规则，不会中断路由；启动时若文件缺失会启动失败，因此注入前会先写好全部文件。
   - 写入失败的槽位不会被规则引用，避免内核启动失败。

2. **质量测速**
   - 单个 `mixed` 测速入口，每节点一个 `users` 用户名；测速请求通过 `http://用户名:密码@127.0.0.1:<port>` 发出。
   - sing-box 对 HTTP/SOCKS 用户认证写入 `metadata.User`，路由规则用 `auth_user` 把请求固定到对应节点。
   - 串行下载，避免并发抢带宽导致速度不可比；`Range` 限流、按时长/大小取消，按字节/耗时计算吞吐。
   - 只接受 HTTP 200/206 且不少于 64KB 的响应；主动取消的部分下载也算有效样本。
   - 测速连接会被插件按 `metadata.type = mixed/dao-test-in` 过滤，不会自我触发计算。

3. **健康探测**
   - 对 `https://www.gstatic.com/generate_204` 做 204 探测，结果缓存 10 分钟。
   - 信息节点/非代理节点通常无法返回 204，因此不会进入最终排名；不再依赖节点名称排除。
   - 若整批候选都没有通过探测，自动回退为不拦截（并在结果备注中说明），避免误伤全部节点。

4. **选优与稳定性**
   - 延迟指标：挑战者需至少快 15% 且快 10ms 才替换当前节点。
   - 质量/综合评分：挑战者分数需高出 20% 才替换。
   - 节点连续失败 3 次后熔断 10 分钟；成功一次即恢复。
   - 下载测速全部失败时退化为按延迟选优，避免域名没有映射。

5. **重算期间**
   - 已有映射继续保留在规则集中，不会短暂回退到原链路。
   - 若连接命中的是插件自己的规则（旧映射尚未热更新），使用 state 中记录的**原链路**继续计算，不会误判为「规则级固定」。
   - 规则/候选闭包变化通过指纹检测：变化时立即移除旧映射并重新计算。

6. **状态与注入**
   - 只有运行状态下才注入；停止状态 `onBeforeCoreStart` 返回原配置。
   - 停止/禁用时清空规则集文件并保存；如内核仍含注入项会提示重启内核移除。
   - 状态保存采用 `tmp → 原子替换`，并保留 `.bak`；主文件损坏时自动从备份恢复。
   - 所有菜单动作、配置变更与保存入口都会先等待状态加载完成，热重载后的新实例不会用空状态覆盖磁盘缓存。
   - 插件热重载、附着到已运行内核时，会先从 state 恢复域名缓存，再从 `data/sing-box/config.json` 反向恢复前缀、槽位、用户名与测速端口，重建的规则集不会丢失已有映射。

---

## 已知限制

1. 新映射只对新连接生效，文件热加载通常 < 1 秒；需要立即生效可重启内核。
2. 质量/综合评分模式会对每个域名的前 N 个候选真实下载（默认 6 × 3 秒），请注意流量；预筛数量越大越慢。
3. 默认只接管 TCP；QUIC/UDP 仍走原有规则。需要接管 UDP 时打开 `IncludeUDP`。
4. 健康探测依赖 `gstatic.com` 的 204 响应；若该地址在全部节点上都不可达，会回退为不拦截，此时信息节点可能进入排名。
5. 修改路由规则后，插件会在下一次内核启动时通过规则指纹使全部 active 缓存失效，并在域名下次访问时重新学习；规则集文件内容的远端更新无法感知，可清空缓存或等 TTL 过期。把域名改为直连/固定节点后同理，需要一次访问触发重算。
6. 仅通过 `onBeforeCoreStart` 注入，因此导出配置不会带上测速入口和规则集。
7. 若客户端在运行期间保存了 `plugins.yaml`，手工追加的条目可能被覆盖；建议关闭客户端后安装/升级。
8. 仅支持 sing-box 1.14+（使用规则动作 `sniff`、`auth_user`、local 规则集热加载与 mixed `users`）。
9. GUI 窗口隐藏到托盘或系统锁屏时，WebView 的定时器可能被系统挂起，后台刷新会暂停；已有映射不受影响，流量仍按旧映射走。重新打开面板会立即补一次检查。

---

## 验证记录

v1.0.0 的历史验证见 [CHANGELOG.md](CHANGELOG.md)。v2.0.0 使用 GUI.for.SingBox + 内置 sing-box 1.14.4，在 `ktm&kitty(Copy)` 配置上完成真实客户端实测：

- **注入结构**：生成配置 141 条路由规则、59 个节点槽位；新增 1 个 mixed 测速入口（127.0.0.1:20124，59 个 `users`）与 59 个 local 规则集；首条节点规则位于索引 68（59 条测速路由 + 原配置前 9 条规则之后），前一条为 `GeoIP-Private`，未插到广告拦截规则之前。端口 20122/20123/20124 正常监听，内核日志无注入错误。
- **插入位置**：`InsertionPoint` 实测生效（真实 profile 前 9 条规则 → 索引 9），而非旧启发式的 6。
- **递归闭包候选**：`youtube.com` 命中 `🚀 节点选择` 递归展开 59 个候选；`hanime1.me` 命中「非日本|韩国」组展开 35 个；`ani.gamer.com.tw` 命中「台湾」组展开 6 个；`cdn.plyr.io` 走 `final`（漏网之鱼）展开 59 个。信息节点未按名称排除，参加测试后由 204 健康探测自然落选（本轮 59 个候选健康通过 38 个）。
- **单入口多用户测速**：youtube 选中 🇯🇵Japan 03（1768.1 KB/s、306 ms、综合分 698.9）；hanime 选中 🇨🇳 TW台湾-02；ani.gamer 选中 🇨🇳 TW台湾-02；cdn.plyr 选中 🇰🇷 KR韩国-2。
- **local 规则集热加载**：规则集写入后未重启内核，真实连接即命中。内核日志显示 hanime1.me 于 05:40:52、05:41:00 两次经 `outbound/vmess[🇨🇳 TW台湾-02]` 出站，与插件选中节点一致；`cn.plyr.io` 类直连域名（如 baidu.com）走 `direct`，未被接管。
- **状态迁移**：v1 缓存 98 条全部迁移为 stale（不沿用旧语义），`routeHash` 持久化，`paused=false` 与手动启动状态一致。
- **回归**：reactive 首算保留、路由规则变化失效、热重载不覆盖状态、Stop 清队列后 `refreshing` 复位、pending 指标切换失效、AutoStartup/暂停注入语义均由真实语义代理 harness 验证通过；导出配置不经过注入钩子。
- **已知行为**：质量测试下载域名根路径，单页响应小于 64KB 时会按质量失败回退为延迟结果（如部分 API/CDN 域名）；这是预期回退，不影响接管。

---

## 开发说明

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
| `onDispose` | 保存状态、注销监听 |
| `Start` / `Stop` / `ClearCache` / `RecomputeAll` / `RestartCore` | 菜单动作 |

### 依赖的关键 API

- `Plugins.useKernelApiStore()`：`running`、`proxies`、`onConnections`、`restartCore`
- `Plugins.useProfilesStore()`：读取当前 profile 的 `experimental.clash_api`
- `Plugins.Download` / `HttpCancel` / `asyncPool`
- `Plugins.WriteFile` / `MoveFile` / `ReadFile` / `AbsolutePath` / `StartServer` / `StopServer`
- Clash API：`GET /connections`、`DELETE /connections`、`GET /proxies/{name}/delay`

### 插件 id 注意事项

自定义插件 id **不能以 `plugin-` 开头**，否则 GUI 会把它当作 Plugin-Hub 远端插件去查找并报错。本插件使用 `domain-best-node`。

---

## 变更记录

见 [CHANGELOG.md](CHANGELOG.md)。

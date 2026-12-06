/**
 * 目标：为每个访问域名挑选「对该站点真实可用且最快」的出站。
 * 可用性优先（availability-first）：延迟低、带宽高但对本站点返回 403 的节点不是最优。
 * 直连优先（v2.3.0）：先探测域名能否从本机直连，能直连就不走代理并延长缓存周期；
 * 不能直连时才进入原有代理节点可用性/质量优化。
 * 实际体验反馈（v2.4.0）：Chrome 扩展等浏览器客户端把页面真实 TTFB/加载耗时
 * 上报到插件本地 HTTP 服务；直连实际体验慢会自动暂停直连并转代理，
 * 浏览器菜单也可强制当前域名直连/代理/恢复自动。
 * 页面域名总览（v2.4.4）：扩展批量查询当前页面所有资源域名的「插件分配节点」
 * 与「实际连接节点」；插件记录每个域名最近一次真实链路（含 UDP/未纳管连接），
 * 方便对照 GUI 首页连接列表解释节点不一致。
 *
 * 工作原理：
 *  1. 通过 Clash API 的 /connections 观察新连接，读取 rule / chains / metadata.host，
 *     还原「原链路」：命中的规则、规则目标出站组（或 route.final）。
 *  2. 候选范围 = 规则目标出站组的「递归闭包」中的全部叶子节点；信息节点
 *     （剩余流量/套餐到期/到期时间/距离下次重置）在候选层排除。
 *  3. 对全部候选做廉价状态探测（Range 约 2KB、2 秒），把结果分类为
 *     ok / blocked / ambiguous / auth_required / not_found / server_error /
 *     network_error / local_error / unknown，并以证据形式缓存。
 *     根路径 403/451 默认 ambiguous；只有扩展上报的真实资源 403 或同轮存在
 *     2xx 对照时才升级为 blocked。
 *  4. 可行集 F = 新鲜 ok 且未被 blocked≥中 排除的候选。延迟/吞吐只在 F 内排序；
 *     F 为空时不固定、不按延迟猜测、撤销无新鲜 ok 证据的旧映射，回退原路由。
 *  4.5 直连优先（v2.3.0）：在代理节点探测前，先用测速入口的直连用户名探测
 *     https://<域名>/；收到任意 HTTP 响应（407 代理认证除外）即认为可直连，
 *     写入直连规则集 rulesets/rs-direct.json 并按 DirectCacheTTL 缓存。
 *     直连探测失败才进入代理节点优化，避免为国内可直连域名做几十次节点探测。
 *  5. 首次连接加速（v2.2.0）：
 *       - 临时映射：可用性证据过期但仍在 ProvisionalTTL 宽限内时，继续沿用上次
 *         选中的节点（provisional），期间后台重算，完成后再切换或撤销。
 *       - 先行出站：域名尚未算出结果时，先路由到原规则目标闭包里的 urltest
 *         子组（如「🎈 自动选择」），规则集文件为 rulesets/fb-<slot>.json。
 *  6. 每个节点对应一个本地规则集文件 data/third/<id>/rulesets/rs-<slot>.json，
 *     sing-box 使用 local 规则集并自动热加载（文件变化约 100ms 内生效）。
 *  7. onBeforeCoreStart 注入：
 *       - 一个 mixed 测速入口（127.0.0.1，每节点一个 users 用户名）
 *       - auth_user → 节点 的测速路由
 *       - local 规则集定义与「域名 → 节点」节点路由
 *       - 每个 urltest 组一条「先行路由」（排在节点路由之后）
 *
 * 安全兜底：
 *  - 注入过程任何异常都回退原配置，不会导致内核启动失败。
 *  - 规则集文件先写临时文件再原子替换；写入失败则跳过对应规则。
 *  - 停止/禁用时清空规则集文件，内核重启后不再保留任何插件内容。
 */

const DAO_PLUGIN_VERSION = 'v2.5.3'
const DAO_STATS_VERSION = 2
// 直连映射的出站 tag：sing-box 内置 direct（生成配置里通常也有同名 outbound）
const DAO_DIRECT_OUTBOUND = 'direct'
// 测速入口里给直连探测保留的用户名后缀：<prefix>ud
const DAO_DIRECT_USER_SUFFIX = 'ud'
// 直连规则集文件名：rs-direct.json（与数字槽位 rs-<n>.json 区分）
const DAO_DIRECT_RULESET_FILE = 'rs-direct.json'
const DAO_DIRECT_RULESET_SUFFIX = '-rs-direct'
// 实际体验上报：Chrome 扩展等浏览器客户端 → 插件本地 HTTP 服务（127.0.0.1）
const DAO_EXPERIENCE_TOKEN = 'dao-experience-v1'
const DAO_EXPERIENCE_DEFAULT_PORT = 20125
const DAO_EXPERIENCE_PORT_TRIES = 10
const DAO_EXPERIENCE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
// 浏览器扩展「本页域名」总览：一次批量查询的域名上限
const DAO_PAGE_MAX_DOMAINS = 100
// 运行时最近连接路由缓存条数（host → 实际链路），用于扩展显示「实际节点」
const DAO_RECENT_ROUTE_LIMIT = 800
const DAO_HEALTH_URL = 'https://www.gstatic.com/generate_204'
const DAO_MIN_BYTES = 64 * 1024
const DAO_MAX_RESULTS = 24
const DAO_MAX_FEASIBLE = 32
const DAO_MAX_STATE_BYTES = 8 * 1024 * 1024
const DAO_PROBE_SAMPLE_MS = 2000
// 可用性探测只取极小 Range：让支持 Range 的站点在采样窗口内自然完成并保留 2xx 状态码。
// 旧版取 16KB，慢节点会触发主动取消，Plugins.Download 取消后不返回状态码，导致正常节点被判 unknown。
const DAO_PROBE_RANGE_KB = 2
const DAO_PROBE_MAX_KB = 16
// 单轮质量测速的额外样本上限：避免首次计算就串行测十几个节点、刷新时被上轮 feasible 撑到几十个。
const DAO_QUALITY_EXTRA_MAX = 3
const DAO_QUALITY_ROTATE_MAX = 3
const DAO_AVAILABILITY_TTL_MS = 15 * 60 * 1000
const DAO_BLOCKED_HIGH_TTL_MS = 30 * 60 * 1000
const DAO_BLOCKED_MEDIUM_TTL_MS = 10 * 60 * 1000
const DAO_AMBIGUOUS_TTL_MS = 5 * 60 * 1000
const DAO_NOT_FOUND_TTL_MS = 10 * 60 * 1000
const DAO_SERVER_ERROR_TTL_MS = 5 * 60 * 1000
const DAO_NETWORK_TTL_MS = 5 * 60 * 1000
const DAO_UNKNOWN_TTL_MS = 5 * 60 * 1000
// 扩展真实证据：页面每次加载都会刷新；ok 用较短 TTL，blocked 保留更久
const DAO_EXTENSION_OK_TTL_MS = 15 * 60 * 1000
const DAO_EXTENSION_BLOCKED_TTL_MS = 30 * 60 * 1000
const DAO_EXTENSION_NETWORK_TTL_MS = 10 * 60 * 1000
const DAO_PATH_INVALID_TTL_MS = 5 * 60 * 1000
const DAO_REAL_TTFB_FRESH_MS = 30 * 60 * 1000
const DAO_REAL_TTFB_MAX_AGE_MS = 24 * 60 * 60 * 1000
const DAO_HEALTH_TTL_MS = 10 * 60 * 1000
const DAO_HEALTH_RETRY_MS = 60 * 1000
const DAO_GLOBAL_OPEN_MS = 10 * 60 * 1000
const DAO_RETRY_MS = 5 * 60 * 1000
const DAO_RETRY_MAX_MS = 60 * 60 * 1000
const DAO_INFO_NODE_DEFAULT = ['剩余流量', '套餐到期', '到期时间', '距离下次重置']
const DAO_INFO_NODE_LEGACY = ['剩余流量', '套餐到期', '到期时间']
const DAO_BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const DAO_METRIC_TEXT = { Latency: '延迟', Quality: '下载质量', Balanced: '综合评分' }
const DAO_ROUTE_MODE_TEXT = { proxy: '代理节点', direct: '直连' }
const DAO_ENTRY_STATUS_TEXT = {
  active: '缓存有效',
  provisional: '临时沿用上次节点',
  stale: '已过期',
  pending: '计算中',
  failed: '失败',
  unavailable: '无可行节点',
}
const DAO_GROUP_TYPES = new Set(['selector', 'urltest'])
const DAO_NON_PROXY_TYPES = new Set(['direct', 'block', 'dns'])
const DAO_CONFIDENCE_RANK = { low: 1, medium: 2, high: 3 }
const DAO_SOURCE_RANK = {
  health_probe: 0,
  delay_probe: 1,
  root_probe: 2,
  real_path_probe: 3,
  quality_probe: 4,
  extension_real: 5,
}
const DAO_EMPTY_REASON_TEXT = {
  'no-candidates': '没有候选节点',
  'all-blocked': '所有候选都被该站点拒绝（403/451）',
  'root-probe-ambiguous': '根路径探测 403/401，无法判定节点是否可用',
  'root-path-not-found': '根路径探测 404，探测路径无效',
  'real-path-ambiguous': '真实路径被站点/CDN 拒绝（4xx），无法判定节点是否可用',
  'probe-path-invalid': '探测路径无效（400/404），未判定节点不可用',
  'site-error': '站点返回 5xx',
  'rate-limited': '站点限流（429）',
  'all-network-error': '所有候选网络不可达',
  'insufficient-evidence': '证据不足，未找到可用节点',
  'no-valid-sample': '有可用节点，但没有有效测速样本',
}

// 可用性证据过期后允许转「临时映射」的条目前置原因：
// 只接受证据过期/内核或监控停止/计算超时等路径，规则变化、节点不存在、无可行节点一律不复活。
const DAO_PROVISIONAL_REASON = '可用性证据已过期，暂时沿用上次节点'
const DAO_PROVISIONAL_RESURRECT_REASONS = new Set([
  '选中节点没有新鲜的可用性证据',
  '可用性证据已过期，等待重新计算',
  '内核已停止，等待重新计算',
  '监控已停止，等待重新计算',
  '计算超时，等待重新计算',
  DAO_PROVISIONAL_REASON,
])

const DAO_SKIP_TEXT = {
  'fallback-rule': '命中先行规则，但缺少原链路信息',
  'no-host': '无域名',
  'ignorable-host': '本地/内网/IP 域名',
  'direct-or-block': '直连或拒绝节点',
  'unknown-leaf': '无法识别实际节点',
  'unknown-rule': '无法解析命中规则',
  'unknown-outbound': '无法识别目标出站',
  'outbound-not-found': '目标出站在代理列表中不存在',
  'pinned-rule-node': '路由规则直接指定了具体节点',
  'pinned-group': '链路中存在手动固定的策略组',
  'no-group': '链路中没有可用的出站组',
  'no-candidates': '没有可用候选节点',
  'not-injected': '内核尚未注入分流规则',
  'proxies-not-ready': '内核代理列表尚未就绪',
  'rule-changed': '规则或候选范围已变化，等待重新计算',
  'group-missing': '目标出站组已不存在',
  'health-failed': '所有候选节点健康探测失败',
  'no-port': '测速入口未就绪',
  'queue-timeout': '排队超时，等待重新计算',
}

/** @type {EsmPlugin} */
export default (Plugin) => {
  const { reactive, ref, computed, h, resolveComponent, onMounted, onUnmounted } = Vue

  const BASE_DIR = `data/third/${Plugin.id}`
  const STATE_FILE = `${BASE_DIR}/state.json`
  const STATE_TMP = `${BASE_DIR}/state.json.tmp`
  const STATE_BAK = `${BASE_DIR}/state.json.bak`
  const RULESET_DIR = `${BASE_DIR}/rulesets`
  const CACHE_DIR = `data/.cache/${Plugin.id}`


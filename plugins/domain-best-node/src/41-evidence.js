  const isNetworkErrorText = (text) =>
    /timeout|timed out|tls|x509|dial|connect|reset|eof|refused|unreachable|network|socket/i.test(
      String(text || ''),
    )

  /**
   * 统一分类器：HTTP 状态优先，错误文本只用于无状态码的传输失败。
   * 根路径 403 默认 ambiguous；只有真实资源 403 或受控对照才升级 blocked。
   */
  const classifyResult = ({
    source = 'root_probe',
    status = 0,
    error = '',
    cancelled = '',
    bytes = 0,
    sampleOk = false,
    expect204 = false,
  } = {}) => {
    const st = Number(status) || 0
    const text = String(error || '')
    if (expect204) {
      if (st === 204) {
        return { failureClass: 'transport_ok', confidence: 'high', source: 'health_probe', status: st, reason: 'health_204' }
      }
      if (st === 0) {
        return {
          failureClass: 'network_error',
          confidence: 'high',
          source: 'health_probe',
          status: 0,
          reason: isNetworkErrorText(text) ? 'health_network_error' : 'health_empty',
        }
      }
      return { failureClass: 'status_mismatch', confidence: 'medium', source: 'health_probe', status: st, reason: 'health_status_mismatch' }
    }
    if (source === 'real_path_probe') {
      if (st === 200 || st === 206) {
        return { failureClass: 'ok', confidence: 'high', source, status: st, reason: sampleOk ? 'real_path_ok_sample' : 'real_path_ok' }
      }
      // 真实资源可能返回 204（如连通性端点）；204 已证明节点能访问该 host
      if (st === 204) {
        return { failureClass: 'ok', confidence: 'medium', source, status: st, reason: 'real_path_http_204' }
      }
      if (st === 400 || st === 404 || st === 405 || st === 410 || st === 501) {
        return { failureClass: 'probe_path_invalid', confidence: 'low', source, status: st, reason: 'real_path_invalid' }
      }
      if (st === 403 || st === 451 || st === 401) {
        return { failureClass: 'ambiguous', confidence: 'low', source, status: st, reason: 'real_path_auth_or_block' }
      }
      if (st === 407) {
        return { failureClass: 'local_error', confidence: 'high', source, status: st, reason: 'local_error' }
      }
      if (st === 429 || st >= 500) {
        return { failureClass: 'ambiguous', confidence: 'low', source, status: st, reason: 'real_path_server_issue' }
      }
      if (st >= 300 && st < 400) {
        return { failureClass: 'ambiguous', confidence: 'low', source, status: st, reason: 'real_path_redirect' }
      }
      // 其余 4xx（如 Pornhub CDN 的 470、反爬常见的 412/418）：
      // 既不能证明节点可用，也不能证明节点不可用，按 ambiguous 处理，避免落成 unknown 后被当成「证据不足」。
      if (st >= 400 && st < 500) {
        return { failureClass: 'ambiguous', confidence: 'low', source, status: st, reason: 'real_path_rejected' }
      }
    }
    if (st === 400) {
      return { failureClass: 'probe_path_invalid', confidence: 'low', source, status: st, reason: 'probe_path_invalid' }
    }
    if (st === 200 || st === 206) {
      return {
        failureClass: 'ok',
        confidence: source === 'extension_real' ? 'high' : 'medium',
        source,
        status: st,
        reason: sampleOk ? 'http_ok_sample' : 'http_ok',
      }
    }
    if (st === 403 || st === 451) {
      if (source === 'extension_real') {
        return { failureClass: 'blocked', confidence: 'high', source, status: st, reason: 'real_resource_blocked' }
      }
      return { failureClass: 'ambiguous', confidence: 'low', source, status: st, reason: 'root_probe_blocked' }
    }
    if (st === 401) {
      return { failureClass: 'auth_required', confidence: 'medium', source, status: st, reason: 'auth_required' }
    }
    if (st === 404 || st === 410) {
      return { failureClass: 'not_found', confidence: 'medium', source, status: st, reason: 'not_found' }
    }
    if (st === 429) {
      return { failureClass: 'server_error', confidence: 'medium', source, status: st, reason: 'rate_limited' }
    }
    if (st >= 500) {
      return { failureClass: 'server_error', confidence: 'medium', source, status: st, reason: 'server_error' }
    }
    if (st === 407) {
      return { failureClass: 'local_error', confidence: 'high', source, status: st, reason: 'local_error' }
    }
    if (st === 405 || st === 501) {
      // HEAD 回退时服务器不支持该方法：状态未知，不能据此判断可用性。
      return { failureClass: 'ambiguous', confidence: 'low', source, status: st, reason: 'method_not_allowed' }
    }
    if (st === 204) {
      return { failureClass: 'unknown', confidence: 'low', source, status: st, reason: 'http_204' }
    }
    if (st >= 300 && st < 400) {
      return { failureClass: 'unknown', confidence: 'low', source, status: st, reason: 'redirect_not_followed' }
    }
    if (st === 0) {
      // 主动取消时 Plugins.Download 不返回状态码：可用性探测拿不到 2xx 证据，只能判 ambiguous；
      // 质量测速本来就靠「采样窗口内已下载字节」计速，且只在已 ok 的节点上执行，可接受部分样本。
      if (cancelled === 'hard-timeout') {
        return {
          failureClass: 'network_error',
          confidence: source === 'health_probe' ? 'high' : 'medium',
          source,
          status: 0,
          reason: 'hard_timeout',
        }
      }
      if (cancelled) {
        if (source === 'quality_probe' && Number(bytes) >= DAO_MIN_BYTES) {
          return { failureClass: 'ok', confidence: 'medium', source, status: 0, reason: 'partial_sample' }
        }
        return { failureClass: 'ambiguous', confidence: 'low', source, status: 0, reason: `cancelled_${cancelled}` }
      }
      if (isNetworkErrorText(text)) {
        return {
          failureClass: 'network_error',
          confidence: source === 'health_probe' ? 'high' : 'medium',
          source,
          status: 0,
          reason: 'network_error',
        }
      }
      return { failureClass: 'unknown', confidence: 'low', source, status: 0, reason: 'empty_response' }
    }
    return { failureClass: 'unknown', confidence: 'low', source, status: st, reason: 'unclassified' }
  }

  const classifyDelayError = (error) => {
    const text = String(error || '')
    if (/403|401|407|451/.test(text)) {
      return { failureClass: 'ambiguous', confidence: 'low', reason: 'delay_auth_or_block' }
    }
    if (isNetworkErrorText(text)) {
      return { failureClass: 'network_error', confidence: 'low', reason: 'delay_network_error' }
    }
    return { failureClass: 'unknown', confidence: 'low', reason: 'delay_unknown' }
  }

  const evidenceFresh = (ev, now = Date.now()) =>
    !!ev && Number(ev.expiresAt) > now && String(ev.class || '') !== ''

  /** 同节点证据合并：新鲜负面证据优先；置信度高者优先；同置信度取最新 */
  const mergeEvidence = (oldEv, newEv) => {
    if (!oldEv) return newEv
    if (!newEv) return oldEv
    if (!evidenceFresh(oldEv)) return newEv
    if (String(newEv.class) === 'local_error') return oldEv
    // 更晚的真实 2xx 可以救回旧的高置信度 blocked：否则节点恢复后会被 30 分钟 TTL 压住
    if (
      newEv.class === 'ok' &&
      oldEv.class === 'blocked' &&
      Number(newEv.at) > Number(oldEv.at) &&
      evidenceFresh(newEv)
    ) {
      return newEv
    }
    if (newEv.class === 'blocked' && newEv.confidence !== 'low' && Number(newEv.at) >= Number(oldEv.at)) {
      return newEv
    }
    if (oldEv.class === 'blocked' && oldEv.confidence !== 'low' && Number(oldEv.at) > Number(newEv.at)) {
      return oldEv
    }
    const nr = DAO_CONFIDENCE_RANK[newEv.confidence] || 0
    const or = DAO_CONFIDENCE_RANK[oldEv.confidence] || 0
    if (nr !== or) return nr > or ? newEv : oldEv
    const ns = DAO_SOURCE_RANK[newEv.source] || 0
    const os = DAO_SOURCE_RANK[oldEv.source] || 0
    if (ns !== os) return ns > os ? newEv : oldEv
    return Number(newEv.at) >= Number(oldEv.at) ? newEv : oldEv
  }

  const recordHostEvidence = (map, node, ev) => {
    if (!node || !ev) return
    if (ev.class === 'local_error' || ev.class === 'transport_ok' || ev.class === 'status_mismatch') return
    map[node] = mergeEvidence(map[node], ev)
  }

  /** 受控对照：同轮同 host 有节点 2xx 时，其他节点的根路径 403 才升级为 blocked/中 */
  const upgradeControlledBlock = (ev, hasOkNode) => {
    if (!hasOkNode || !ev) return ev
    if (ev.source !== 'root_probe') return ev
    if (ev.class !== 'ambiguous') return ev
    if (ev.status !== 403 && ev.status !== 451) return ev
    return makeEvidence('blocked', 'medium', ev.source, ev.status, 'controlled_block', ev.at)
  }

  /**
   * 资源域真实状态共识：只接受域名级结论，单条 4xx/5xx 永不写证据。
   * quality:
   *   pinned - 该 host 已映射到 route.chain，且请求发生在 mapping 生效之后
   *   single - 未钉住、只有 1 条请求；只允许 2xx 形成弱证据
   */
  const deriveResourceConsensus = (http, quality, now = Date.now()) => {
    const statuses = http?.statuses && typeof http.statuses === 'object' ? http.statuses : {}
    const count = (predicate) => {
      let total = 0
      for (const [rawStatus, rawCount] of Object.entries(statuses)) {
        const status = Number(rawStatus) || 0
        const value = Number(rawCount) || 0
        if (status && value > 0 && predicate(status)) total += value
      }
      return total
    }
    const ok = count((status) => (status >= 200 && status < 300) || status === 304)
    const blocked = count((status) => status === 403 || status === 451)
    const pathInvalid = count(
      (status) => status === 400 || status === 404 || status === 405 || status === 410 || status === 501,
    )
    const server = count((status) => status === 429 || status >= 500)
    const network = Number(http?.failedNetwork) || 0
    const known = ok + blocked + pathInvalid + server
    const requests = Number(http?.requests) || 0
    const cached = Number(http?.cached) || 0
    const uncached = Math.max(0, requests - cached)
    if (!known && !network) return null

    if (quality === 'pinned') {
      // 浏览器经已固定的链路真实加载成功：多数 2xx 即为高置信度证据。
      // 路径无效（400/404）和服务端错误（429/5xx）是资源/站点问题，不归因节点；
      // 只有 blocked/network 才算节点的硬失败，且必须少于成功数。
      const hard = blocked + network
      if (ok >= 2 && ok > hard) {
        return makeEvidence('ok', 'high', 'extension_real', 200, 'real_resource_ok', now)
      }
      if (ok === 1 && known === 1 && network === 0) {
        return makeEvidence('ok', 'medium', 'extension_real', 200, 'real_resource_ok_single', now)
      }
      if (blocked >= 2 && blocked === known && ok === 0) {
        return makeEvidence('blocked', 'high', 'extension_real', 403, 'real_resource_blocked', now)
      }
      if (blocked > 0 && ok > 0) return null
      if (pathInvalid >= 2 && ok === 0) return null
      if (network >= 2 && known === 0 && uncached >= network) {
        return makeEvidence('network_error', 'medium', 'extension_real', 0, 'real_resource_network', now)
      }
      return null
    }

    if (quality === 'single') {
      if (requests === 1 && ok === 1 && known === 1 && network === 0) {
        return makeEvidence('ok', 'medium', 'extension_real', 200, 'real_resource_ok_single', now)
      }
      return null
    }

    // 多请求且尚未固定映射：只用同一实际链路上的域名级共识，证据记为 medium。
    // CDN 反爬会让 real_path_probe 返回 410/412/470，此时浏览器真实 2xx 是唯一可靠证据。
    // 视频分片请求常混有 404/416 或个别网络失败，用「2xx 占多数且多于硬失败」判定，
    // 单条 4xx/5xx 永远不会单独形成证据。
    if (quality === 'consensus') {
      const hard = blocked + network
      if (requests >= 2 && ok >= 2 && ok > hard) {
        return makeEvidence('ok', 'medium', 'extension_real', 200, 'real_resource_ok_consensus', now)
      }
      if (requests >= 2 && blocked >= 2 && blocked === known && ok === 0) {
        return makeEvidence('blocked', 'medium', 'extension_real', 403, 'real_resource_blocked_consensus', now)
      }
      if (requests >= 2 && network >= 2 && known === 0 && uncached >= network) {
        return makeEvidence('network_error', 'medium', 'extension_real', 0, 'real_resource_network_consensus', now)
      }
      return null
    }
    return null
  }

  const mergeEvidenceMaps = (a, b) => {
    const out = {}
    for (const node of new Set([...Object.keys(a || {}), ...Object.keys(b || {})])) {
      out[node] = mergeEvidence(a?.[node], b?.[node])
    }
    return out
  }

  const pruneEvidence = (map, candidates, now = Date.now()) => {
    const out = {}
    const tags = new Set(candidates || [])
    for (const [node, ev] of Object.entries(map || {})) {
      if (!tags.has(node)) continue
      if (!evidenceFresh(ev, now)) continue
      out[node] = ev
    }
    return out
  }

  const countEvidence = (map, candidates, now = Date.now()) => {
    const counts = {
      ok: 0,
      blocked: 0,
      ambiguous: 0,
      auth_required: 0,
      not_found: 0,
      server_error: 0,
      network_error: 0,
      unknown: 0,
      local_error: 0,
      rate_limited: 0,
    }
    for (const node of candidates || []) {
      const ev = map?.[node]
      if (!evidenceFresh(ev, now)) {
        counts.unknown++
        continue
      }
      counts[ev.class] = (counts[ev.class] || 0) + 1
      if (ev.reason === 'rate_limited') counts.rate_limited++
    }
    return counts
  }


  const healthFresh = (node, now) => {
    const item = state.nodeHealth[node]
    if (!item) return false
    const age = now - Number(item.at || 0)
    if (item.ok) return age < DAO_HEALTH_TTL_MS
    return age < DAO_HEALTH_RETRY_MS
  }

  /** 中立的 204 健康探测：信息节点/非代理节点通常无法返回 204 */
  const ensureHealth = async (candidates) => {
    if (!runtime.testPort) return null
    const now = Date.now()
    const pending = candidates.filter(
      (node) => !healthFresh(node, now) && !runtime.healthInflight.has(node) && !isNodeOpen(node),
    )
    if (pending.length) {
      for (const node of pending) runtime.healthInflight.add(node)
      const settings = readConfig()
      await Plugins.asyncPool(
        Math.min(6, pending.length),
        pending,
        async (node) => {
          try {
            const result = await downloadOnce({
              node,
              testUrl: DAO_HEALTH_URL,
              settings,
              sampleMs: 6000,
              maxKB: 64,
              expect204: true,
            })
            const classified = classifyResult({
              source: 'health_probe',
              status: result.status,
              error: result.error,
              expect204: true,
            })
            state.nodeHealth[node] = {
              ok: !!result.ok,
              status: result.status || 0,
              at: Date.now(),
              class: classified.failureClass,
              reason: classified.reason,
            }
            recordTransportResult(node, !!result.ok, classified.failureClass)
          } catch (error) {
            state.nodeHealth[node] = {
              ok: false,
              status: 0,
              at: Date.now(),
              class: 'network_error',
              reason: String(error?.message || error),
            }
            recordTransportResult(node, false, 'network_error')
          } finally {
            runtime.healthInflight.delete(node)
          }
        },
      )
    }
    const checked = candidates.filter((node) => state.nodeHealth[node])
    if (!checked.length) return null
    const okTags = checked.filter((node) => state.nodeHealth[node].ok)
    if (!okTags.length) return null
    return new Set(okTags)
  }


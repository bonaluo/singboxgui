  /** 直连探测成功：写直连证据与规则集，跳过全部代理节点测速 */
  const applyDirectResult = (domain, entry, probe, settings, testUrl) => {
    const at = Number(probe.at) || Date.now()
    const evidence = {
      class: 'ok',
      confidence: 'medium',
      source: 'direct_probe',
      status: Number(probe.status) || 0,
      reason: probe.reason || 'direct_http_ok',
      at,
      expiresAt: at + settings.directTtlMs,
      ttfbMs: Number.isFinite(Number(probe.ttfbMs)) ? Number(probe.ttfbMs) : null,
      bytes: Number(probe.bytes) || 0,
      url: testUrl,
    }
    entry.mode = 'direct'
    entry.chosen = DAO_DIRECT_OUTBOUND
    entry.lastChosen = DAO_DIRECT_OUTBOUND
    entry.directEvidence = evidence
    entry.verification = evidence
    entry.status = 'active'
    entry.expiresAt = evidence.expiresAt
    entry.provisionalUntil = 0
    entry.provisionalAt = 0
    entry.retryAt = 0
    entry.retryCount = 0
    entry.failCount = 0
    entry.unavailableReason = ''
    entry.directProbeFailedAt = 0
    entry.directProbeStatus = 0
    entry.directProbeReason = ''
    entry.score = null
    entry.results = []
    entry.feasible = []
    entry.nodeAvailability = {}
    entry.availability = null
    entry.candidates = []
    entry.reason = `直连可用（HTTP ${evidence.status}）`
    entry.refreshing = false
    entry.appliedAt = entry.appliedAt || at
    entry.observedNode = DAO_DIRECT_OUTBOUND
    applyDirectMapping(domain)
    // 直连探测成功后才关闭旧代理连接：新连接会走已验证的直连
    closeDomainConnectionsSoon(domain)
    evictDomains()
    log(
      'info',
      `直连完成 ${domain} → direct（HTTP ${evidence.status}${evidence.ttfbMs ? `，TTFB ${Math.round(evidence.ttfbMs)}ms` : ''}；缓存 ${Math.round(settings.directTtlMs / 60000)} 分钟）`,
    )
    scheduleSave()
  }

  /** 直连不可用/功能关闭时，撤销直连映射并让 computeJob 继续代理优化 */
  const demoteDirectEntry = (domain, entry) => {
    entry.mode = 'proxy'
    entry.directEvidence = null
    entry.chosen = null
    if (entry.lastChosen === DAO_DIRECT_OUTBOUND) entry.lastChosen = null
    entry.verification = null
    entry.provisionalUntil = 0
    entry.provisionalAt = 0
    entry.expiresAt = 0
    entry.status = 'pending'
    entry.appliedAt = null
    entry.observedNode = null
    removeMapping(domain)
    clearFallbackFor(domain)
    // 直连 → 代理：关闭该域名旧直连连接，让新连接立即走代理/原路由
    closeDomainConnectionsSoon(domain)
  }


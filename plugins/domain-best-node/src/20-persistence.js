  // ---------------------------------------------------------------------------
  // 持久化
  // ---------------------------------------------------------------------------

  const scheduleSave = () => {
    if (runtime.disposed) return
    if (runtime.saveTimer) return
    runtime.saveTimer = setTimeout(() => {
      runtime.saveTimer = 0
      saveState()
    }, 1500)
  }

  const saveState = async () => {
    // 必须先加载完成，否则新实例（热重载/安装后）会用空状态覆盖磁盘缓存
    if (!runtime.loaded) {
      await loadState().catch(() => {})
      if (!runtime.loaded) return
    }
    if (runtime.saving) {
      scheduleSave()
      return
    }
    runtime.saving = true
    try {
      await Plugins.MakeDir(BASE_DIR).catch(() => {})
      const expNow = Date.now()
      const experience = {}
      for (const [domain, item] of Object.entries(state.experience || {})) {
        if (!item || typeof item !== 'object') continue
        if (expNow - (Number(item.at) || 0) > DAO_EXPERIENCE_MAX_AGE_MS) continue
        experience[domain] = item
      }
      const payload = {
        version: 2,
        statsVersion: state.statsVersion,
        savedAt: Date.now(),
        paused: !!state.paused,
        routeHash: state.routeHash,
        domains: state.domains,
        experience,
        overrides: state.overrides,
        logs: state.logs,
        archived: state.archived,
        nodeHealth: state.nodeHealth,
        nodeStats: state.nodeStats,
        resourceBudget: state.resourceBudget,
      }
      let text = JSON.stringify(payload)
      if (text.length > DAO_MAX_STATE_BYTES) {
        // 预算超限时只裁剪磁盘副本，避免破坏内存中的证据与映射
        const trimmed = JSON.parse(text)
        trimmed.logs = []
        trimmed.archived = []
        trimmed.experience = {}
        text = JSON.stringify(trimmed)
        if (text.length > DAO_MAX_STATE_BYTES) {
          const entries = Object.values(trimmed.domains || {}).sort(
            (a, b) => (a?.lastSeenAt || 0) - (b?.lastSeenAt || 0),
          )
          for (const entry of entries) {
            if (text.length <= DAO_MAX_STATE_BYTES) break
            if (!entry) continue
            entry.results = []
            entry.nodeAvailability = {}
            entry.feasible = []
            if (entry.chosen) entry.lastChosen = entry.chosen
            entry.chosen = null
            entry.mode = 'proxy'
            entry.directEvidence = null
            entry.verification = null
            entry.provisionalUntil = 0
            entry.provisionalAt = 0
            entry.fallbackTag = ''
            entry.status = 'stale'
            entry.expiresAt = 0
            text = JSON.stringify(trimmed)
          }
        }
        log('warn', `状态文件超过 ${Math.round(DAO_MAX_STATE_BYTES / 1024 / 1024)}MB，已裁剪日志和旧条目结果后保存`)
      }
      await Plugins.WriteFile(STATE_TMP, text)
      if (await Plugins.FileExists(STATE_FILE)) {
        await Plugins.MoveFile(STATE_FILE, STATE_BAK).catch(() => {})
      }
      await Plugins.MoveFile(STATE_TMP, STATE_FILE)
    } catch (error) {
      console.error(`[${Plugin.name}]`, '保存状态失败', error)
    } finally {
      runtime.saving = false
    }
  }

  const migrateEntry = (domain, raw) => {
    if (!raw || typeof raw !== 'object') return null
    const entry = {
      domain,
      status: raw.status === 'active' ? 'active' : 'stale',
      metric: raw.metric || 'Latency',
      createdAt: raw.createdAt || Date.now(),
      updatedAt: raw.updatedAt || 0,
      expiresAt: raw.expiresAt || 0,
      testUrl: raw.testUrl || '',
      scope: raw.scope && typeof raw.scope === 'object' ? raw.scope : {},
      candidates: Array.isArray(raw.candidates) ? raw.candidates.slice(0, 200) : [],
      results: Array.isArray(raw.results) ? raw.results.slice(0, DAO_MAX_RESULTS) : [],
      chosen: raw.chosen || null,
      mode: raw.mode === 'direct' || raw.chosen === DAO_DIRECT_OUTBOUND ? 'direct' : 'proxy',
      directEvidence:
        raw.directEvidence && typeof raw.directEvidence === 'object' ? raw.directEvidence : null,
      score: Number(raw.score) || null,
      fingerprint: raw.fingerprint || '',
      appliedAt: null,
      observedNode: raw.observedNode || null,
      hits: raw.hits || 0,
      lastSeenAt: raw.lastSeenAt || raw.updatedAt || Date.now(),
      validatedAt: 0,
      refreshing: false,
      retryAt: 0,
      reason: '已从旧版缓存迁移，等待重新计算',
      failCount: 0,
      nodeAvailability: raw.nodeAvailability && typeof raw.nodeAvailability === 'object' ? raw.nodeAvailability : {},
      feasible: Array.isArray(raw.feasible) ? raw.feasible.slice(0, DAO_MAX_FEASIBLE) : [],
      verification: raw.verification && typeof raw.verification === 'object' ? raw.verification : null,
      availability: raw.availability && typeof raw.availability === 'object' ? raw.availability : null,
      lastChosen: raw.lastChosen || null,
      unavailableReason: raw.unavailableReason || '',
      provisionalUntil: Number(raw.provisionalUntil) || 0,
      provisionalAt: Number(raw.provisionalAt) || 0,
      fallbackTag: raw.fallbackTag || '',
      scopeInvalid: !!raw.scopeInvalid,
      groupId: raw.groupId || null,
      groupLocked: !!raw.groupLocked,
      origin: raw.origin === 'main' || raw.origin === 'resource' ? raw.origin : '',
      probeUrl: raw.probeUrl || '',
      probeUrlAt: Number(raw.probeUrlAt) || 0,
      probeUrlStatus: Number(raw.probeUrlStatus) || 0,
      probeUrlFailStreak: Number(raw.probeUrlFailStreak) || 0,
      probeUrlInvalidAt: Number(raw.probeUrlInvalidAt) || 0,
      rootPathInvalidUntil: Number(raw.rootPathInvalidUntil) || 0,
      realTtfb: raw.realTtfb && typeof raw.realTtfb === 'object' ? raw.realTtfb : {},
    }
    // v1 的「最近出站组」语义已废弃，迁移后统一按规则目标出站重新计算
    entry.scope.candidateGroup = entry.scope.outbound || entry.scope.candidateGroup || ''
    entry.scope.fingerprint = ''
    entry.fingerprint = ''
    entry.chosen = null
    entry.status = 'stale'
    entry.expiresAt = 0
    return entry
  }

  const ttlForEvidence = (failureClass, confidence, source = 'root_probe') => {
    if (source === 'extension_real') {
      if (failureClass === 'ok') return DAO_EXTENSION_OK_TTL_MS
      if (failureClass === 'blocked') return DAO_EXTENSION_BLOCKED_TTL_MS
      if (failureClass === 'network_error') return DAO_EXTENSION_NETWORK_TTL_MS
      return DAO_AMBIGUOUS_TTL_MS
    }
    if (source === 'real_path_probe') {
      if (failureClass === 'ok') return DAO_AVAILABILITY_TTL_MS
      if (failureClass === 'probe_path_invalid') return DAO_PATH_INVALID_TTL_MS
      return DAO_AMBIGUOUS_TTL_MS
    }
    if (failureClass === 'ok') return DAO_AVAILABILITY_TTL_MS
    if (failureClass === 'blocked') {
      return confidence === 'high' ? DAO_BLOCKED_HIGH_TTL_MS : DAO_BLOCKED_MEDIUM_TTL_MS
    }
    if (failureClass === 'ambiguous' || failureClass === 'auth_required') return DAO_AMBIGUOUS_TTL_MS
    if (failureClass === 'not_found') return DAO_NOT_FOUND_TTL_MS
    if (failureClass === 'server_error') return DAO_SERVER_ERROR_TTL_MS
    if (failureClass === 'network_error') return DAO_NETWORK_TTL_MS
    if (failureClass === 'probe_path_invalid') return DAO_PATH_INVALID_TTL_MS
    return DAO_UNKNOWN_TTL_MS
  }

  const makeEvidence = (failureClass, confidence, source, status, reason, at = Date.now()) => ({
    class: failureClass,
    confidence,
    source,
    status: Number(status) || 0,
    reason: String(reason || ''),
    at,
    expiresAt: at + ttlForEvidence(failureClass, confidence, source),
  })

  const legacyEvidenceFromRow = (row, entry, now) => {
    const status = Number(row?.status) || 0
    const error = String(row?.error || '')
    const at = Number(row?.at) || Number(entry?.updatedAt) || now
    if (status === 200 || status === 206) return makeEvidence('ok', 'medium', 'quality_probe', status, 'legacy_http_ok', at)
    if (status === 403 || status === 451) return makeEvidence('ambiguous', 'low', 'root_probe', status, 'legacy_root_blocked', at)
    if (status === 401) return makeEvidence('auth_required', 'medium', 'root_probe', status, 'legacy_auth_required', at)
    if (status === 404 || status === 410) return makeEvidence('not_found', 'medium', 'root_probe', status, 'legacy_not_found', at)
    if (status === 429) return makeEvidence('server_error', 'medium', 'root_probe', status, 'legacy_rate_limited', at)
    if (status >= 500) return makeEvidence('server_error', 'medium', 'root_probe', status, 'legacy_server_error', at)
    if (status === 407) return makeEvidence('local_error', 'high', 'root_probe', status, 'legacy_local_error', at)
    if (status === 0 && /timeout|timed out|tls|x509|dial|connect|reset|eof|refused|unreachable|network/i.test(error)) {
      return makeEvidence('network_error', 'medium', 'root_probe', 0, 'legacy_network_error', at)
    }
    return makeEvidence('unknown', 'low', 'root_probe', status, 'legacy_unknown', at)
  }

  /** 旧版结果迁移：完全忽略 row.ok，只按 status 重新推断；没有 200/206 证据的映射会被撤销 */
  const migrateEntryAvailability = (entry, now) => {
    const evidence = {}
    const feasible = []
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
    }
    const rows = Array.isArray(entry.results) ? entry.results : []
    for (const row of rows) {
      if (!row?.node) continue
      const ev = legacyEvidenceFromRow(row, entry, now)
      evidence[row.node] = ev
      counts[ev.class] = (counts[ev.class] || 0) + 1
      if (ev.class === 'ok') {
        feasible.push({
          node: row.node,
          delay: Number.isFinite(Number(row.delay)) && Number(row.delay) > 0 ? Number(row.delay) : null,
          speedKbps: Number(row.speedKbps) || 0,
          at: ev.at,
        })
      }
    }
    feasible.sort(
      (a, b) =>
        (b.speedKbps || 0) - (a.speedKbps || 0) ||
        (a.delay || 1e9) - (b.delay || 1e9),
    )
    entry.nodeAvailability = evidence
    entry.feasible = feasible.slice(0, DAO_MAX_FEASIBLE)
    entry.availability = counts
    const oldChosen = entry.chosen
    const verification = oldChosen ? evidence[oldChosen] : null
    if (oldChosen && verification?.class === 'ok') {
      entry.lastChosen = entry.lastChosen || oldChosen
      entry.verification = verification
      entry.status = 'active'
      entry.expiresAt = Math.min(
        Number(entry.expiresAt) || now + DAO_AVAILABILITY_TTL_MS,
        verification.expiresAt,
      )
      entry.reason = '已迁移可用性证据'
      return { kept: true, revoked: false }
    }
    entry.lastChosen = entry.lastChosen || oldChosen || null
    entry.chosen = null
    entry.verification = null
    entry.status = 'stale'
    entry.expiresAt = 0
    entry.retryAt = 0
    entry.reason = oldChosen
      ? '可用性未验证，已撤销旧映射（v2.1.0 迁移）'
      : entry.reason || ''
    entry.unavailableReason = oldChosen ? 'insufficient-evidence' : entry.unavailableReason || ''
    return { kept: false, revoked: !!oldChosen }
  }

  const migrateAvailabilityState = () => {
    const now = Date.now()
    let cleared = 0
    let kept = 0
    let revoked = 0
    for (const stats of Object.values(state.nodeStats)) {
      if (!stats || typeof stats !== 'object') continue
      if (Number(stats.openUntil) > 0) {
        stats.legacyOpenUntil = Number(stats.openUntil) || 0
        cleared++
      }
      if (Number(stats.fails) > 0) stats.legacyFails = Number(stats.fails) || 0
      stats.openUntil = 0
      stats.fails = 0
      stats.v = DAO_STATS_VERSION
      stats.updatedAt = now
    }
    for (const entry of Object.values(state.domains)) {
      if (!entry || typeof entry !== 'object') continue
      if (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND) continue
      if (!entry.chosen && entry.status !== 'active' && !Array.isArray(entry.results)) continue
      const result = migrateEntryAvailability(entry, now)
      if (result.kept) kept++
      if (result.revoked) revoked++
    }
    state.statsVersion = DAO_STATS_VERSION
    if (cleared || kept || revoked) {
      log(
        'info',
        `可用性模型迁移完成：清理 ${cleared} 个节点熔断，保留 ${kept} 个有 200/206 证据的映射，撤销 ${revoked} 个无证据映射`,
      )
    }
  }

  /**
   * 加载时清掉已过期与迁移遗留的 legacy_unknown 证据，缩小状态文件。
   * 例外：chosen/lastChosen 的过期 ok 证据若仍在 ProvisionalTTL 宽限内必须保留，
   * 否则重启后 markProvisional 拿不到 expiresAt，「沿用上次节点」在重启场景失效。
   */
  const pruneLoadedEvidence = () => {
    const now = Date.now()
    const ttl = readConfig().provisionalTtlMs
    let removed = 0
    for (const entry of Object.values(state.domains)) {
      if (!entry) continue
      if (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND) {
        const evidence = entry.directEvidence
        if (!evidence) continue
        const expiresAt = Number(evidence.expiresAt) || 0
        if (expiresAt <= now && !(ttl > 0 && expiresAt + ttl > now)) {
          entry.directEvidence = null
          removed++
        }
        continue
      }
      const map = entry?.nodeAvailability
      if (!map || typeof map !== 'object') continue
      const provisionalNode =
        ttl > 0 &&
        !entry.scopeInvalid &&
        ['active', 'provisional', 'stale'].includes(entry.status) &&
        (entry.status !== 'stale' || DAO_PROVISIONAL_RESURRECT_REASONS.has(String(entry.reason || '')))
          ? entry.chosen || entry.lastChosen
          : ''
      for (const [node, ev] of Object.entries(map)) {
        const expired =
          !ev || String(ev.reason || '').startsWith('legacy_unknown') || Number(ev.expiresAt) <= now
        if (!expired) continue
        const keepForProvisional =
          !!provisionalNode &&
          node === provisionalNode &&
          !!ev &&
          ev.class === 'ok' &&
          !String(ev.reason || '').startsWith('legacy_unknown') &&
          Number(ev.expiresAt) + ttl > now
        if (keepForProvisional) continue
        delete map[node]
        removed++
      }
    }
    return removed
  }

  const applyLoadedState = (raw) => {
    if (!raw || typeof raw !== 'object') return
    runtime.stateLoadedFromFile = true
    state.paused = !!raw.paused
    state.routeHash = typeof raw.routeHash === 'string' ? raw.routeHash : ''
    state.statsVersion = Number(raw.statsVersion) || 0
    const domains = raw.domains && typeof raw.domains === 'object' ? raw.domains : {}
    if (raw.version === 2) {
      for (const [domain, entry] of Object.entries(domains)) {
        if (!entry || typeof entry !== 'object') continue
        entry.domain = domain
        if (entry.status === 'pending') entry.status = 'stale'
        if (entry.status === 'invalid') entry.status = 'stale'
        entry.appliedAt = null
        entry.refreshing = false
        entry.validatedAt = 0
        entry.nodeAvailability =
          entry.nodeAvailability && typeof entry.nodeAvailability === 'object' ? entry.nodeAvailability : {}
        entry.feasible = Array.isArray(entry.feasible) ? entry.feasible.slice(0, DAO_MAX_FEASIBLE) : []
        entry.verification = entry.verification && typeof entry.verification === 'object' ? entry.verification : null
        entry.availability = entry.availability && typeof entry.availability === 'object' ? entry.availability : null
        entry.lastChosen = entry.lastChosen || null
        entry.mode = entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND ? 'direct' : 'proxy'
        entry.directEvidence =
          entry.mode === 'direct' && entry.directEvidence && typeof entry.directEvidence === 'object'
            ? entry.directEvidence
            : null
        if (entry.mode === 'direct') entry.chosen = DAO_DIRECT_OUTBOUND
        entry.unavailableReason = entry.unavailableReason || ''
        entry.provisionalUntil = Number(entry.provisionalUntil) || 0
        entry.provisionalAt = Number(entry.provisionalAt) || 0
        entry.fallbackTag = entry.fallbackTag || ''
        entry.scopeInvalid = !!entry.scopeInvalid
        entry.origin = entry.origin === 'main' || entry.origin === 'resource' ? entry.origin : ''
        entry.probeUrl = entry.probeUrl || ''
        entry.probeUrlAt = Number(entry.probeUrlAt) || 0
        entry.probeUrlStatus = Number(entry.probeUrlStatus) || 0
        entry.probeUrlFailStreak = Number(entry.probeUrlFailStreak) || 0
        entry.probeUrlInvalidAt = Number(entry.probeUrlInvalidAt) || 0
        entry.rootPathInvalidUntil = Number(entry.rootPathInvalidUntil) || 0
        const realTtfb = entry.realTtfb && typeof entry.realTtfb === 'object' ? entry.realTtfb : {}
        for (const [node, sample] of Object.entries(realTtfb)) {
          if (!sample || Date.now() - (Number(sample.lastAt) || 0) > DAO_REAL_TTFB_MAX_AGE_MS) {
            delete realTtfb[node]
          }
        }
        entry.realTtfb = realTtfb
        if (Array.isArray(entry.results) && entry.results.length > DAO_MAX_RESULTS) {
          entry.results = entry.results.slice(0, DAO_MAX_RESULTS)
        }
        state.domains[domain] = entry
      }
      if (raw.nodeHealth && typeof raw.nodeHealth === 'object') {
        Object.assign(state.nodeHealth, raw.nodeHealth)
      }
      if (raw.nodeStats && typeof raw.nodeStats === 'object') {
        Object.assign(state.nodeStats, raw.nodeStats)
      }
    } else {
      for (const [domain, entry] of Object.entries(domains)) {
        const migrated = migrateEntry(domain, entry)
        if (migrated) state.domains[domain] = migrated
      }
      if (Object.keys(domains).length) {
        log('info', `已迁移 ${Object.keys(domains).length} 条旧版缓存，将在下次访问时重新计算`)
      }
      state.statsVersion = DAO_STATS_VERSION
    }
    const expNow = Date.now()
    const experience = {}
    const rawExperience = raw.experience && typeof raw.experience === 'object' ? raw.experience : {}
    for (const [domain, item] of Object.entries(rawExperience)) {
      if (!item || typeof item !== 'object') continue
      if (expNow - (Number(item.at) || 0) > DAO_EXPERIENCE_MAX_AGE_MS) continue
      experience[domain] = item
    }
    state.experience = experience
    const rawBudget = raw.resourceBudget && typeof raw.resourceBudget === 'object' ? raw.resourceBudget : null
    state.resourceBudget = {
      hourStart: Number(rawBudget?.hourStart) || 0,
      onboarded: Number(rawBudget?.onboarded) || 0,
    }
    state.overrides = {}
    const rawOverrides = raw.overrides && typeof raw.overrides === 'object' ? raw.overrides : {}
    for (const [domain, mode] of Object.entries(rawOverrides)) {
      if (mode === 'direct' || mode === 'proxy') state.overrides[domain] = mode
    }
    if (Array.isArray(raw.logs)) state.logs.splice(0, state.logs.length, ...raw.logs.slice(0, 2000))
    if (Array.isArray(raw.archived)) state.archived.splice(0, state.archived.length, ...raw.archived.slice(0, 300))
    if (raw.version === 2 && state.statsVersion < DAO_STATS_VERSION) {
      migrateAvailabilityState()
    }
    const pruned = pruneLoadedEvidence()
    if (pruned) log('info', `加载时清理 ${pruned} 条过期/迁移遗留证据`)
  }

  const loadState = async () => {
    if (runtime.loaded) return
    if (runtime.loadingPromise) return runtime.loadingPromise
    runtime.loadingPromise = (async () => {
      let sawFile = false
      for (const path of [STATE_FILE, STATE_BAK]) {
        try {
          if (!(await Plugins.FileExists(path))) continue
          sawFile = true
          const raw = JSON.parse(await Plugins.ReadFile(path))
          applyLoadedState(raw)
          if (path === STATE_BAK) log('warn', '主状态文件损坏，已从备份恢复')
          runtime.loaded = true
          return
        } catch (error) {
          if (path === STATE_FILE) log('warn', `读取状态失败：${error?.message || error}`)
        }
      }
      if (sawFile) {
        // 主文件与备份都无法解析时保持 loaded=false，避免后续保存把原文件覆盖成空状态
        log('error', '状态文件存在但无法解析，已跳过加载以保护原文件')
        return
      }
      runtime.loaded = true
    })()
    try {
      await runtime.loadingPromise
    } finally {
      runtime.loadingPromise = null
    }
  }


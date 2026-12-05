  // ---------------------------------------------------------------------------
  // 计算队列
  // ---------------------------------------------------------------------------

  const computeFeasible = ({ rows, evidence, candidates, metric, incumbent, previous }) => {
    const now = Date.now()
    const counts = countEvidence(evidence, candidates, now)
    const feasibleTags = (candidates || []).filter(
      (node) => evidenceFresh(evidence?.[node], now) && evidence[node].class === 'ok',
    )
    const rowMap = new Map((rows || []).map((row) => [row.node, row]))
    const feasibleRows = feasibleTags.map((node) => {
      const row = rowMap.get(node)
      if (row) return row
      const ev = evidence[node]
      return {
        node,
        latencyOk: false,
        delay: null,
        availabilityOk: true,
        sampleOk: false,
        downloadOk: false,
        bytes: 0,
        elapsedMs: 0,
        ttfbMs: null,
        speedKbps: 0,
        status: ev.status || 0,
        truncated: false,
        samples: 0,
        failureClass: 'ok',
        confidence: ev.confidence,
        source: ev.source,
        reason: 'evidence_only',
        error: '',
        at: ev.at,
        score: -Infinity,
      }
    })

    let best = null
    let kept = false
    let latencyFallback = false
    const scored = feasibleRows.filter((row) => Number.isFinite(scoreOf(metric, row)))
    if (scored.length) {
      const result = chooseBest(metric, feasibleRows, incumbent)
      best = result.best
      kept = result.kept
    } else if (metric !== 'Latency' && feasibleRows.length) {
      // 可行节点里没有有效吞吐样本（例如根路径小于 64KB、动态页面无法计速）：
      // 只在已确认 ok 的节点内按延迟回退，避免把 no-valid-sample 变成永久不固定。
      const fallback = chooseBest('Latency', feasibleRows, incumbent)
      if (fallback.best) {
        best = fallback.best
        kept = fallback.kept
        latencyFallback = true
      }
    } else if (
      incumbent &&
      feasibleTags.includes(incumbent) &&
      previous?.chosen === incumbent &&
      previous?.nodeAvailability?.[incumbent]?.class === 'ok' &&
      Number(previous.nodeAvailability[incumbent].expiresAt) > now
    ) {
      // 本轮没有有效样本，但 incumbent 仍有新鲜 ok 证据：保持，不把不可评分节点硬塞进来
      const prevRow = (previous.results || []).find((row) => row.node === incumbent) || {}
      const prevEv = previous.nodeAvailability[incumbent]
      best = {
        node: incumbent,
        latencyOk: !!prevRow.latencyOk,
        delay: prevRow.delay ?? null,
        availabilityOk: true,
        sampleOk: !!prevRow.sampleOk,
        downloadOk: !!prevRow.sampleOk,
        bytes: prevRow.bytes || 0,
        elapsedMs: prevRow.elapsedMs || 0,
        ttfbMs: prevRow.ttfbMs ?? null,
        speedKbps: prevRow.speedKbps || 0,
        status: prevEv.status || 0,
        truncated: false,
        samples: prevRow.samples || 0,
        failureClass: 'ok',
        confidence: prevEv.confidence || 'medium',
        source: prevEv.source || 'root_probe',
        reason: 'keep_incumbent_no_sample',
        error: '',
        at: prevEv.at || now,
        score: previous.score ?? null,
        carried: true,
      }
      kept = true
    }

    if (best && !feasibleTags.includes(best.node)) best = null
    feasibleRows.sort((a, b) => {
      const as = Number.isFinite(a.score) ? a.score : -Infinity
      const bs = Number.isFinite(b.score) ? b.score : -Infinity
      return bs - as
    })

    let emptyReason = ''
    if (!best) {
      if (!candidates?.length) emptyReason = 'no-candidates'
      else if (!counts.ok) {
        if (counts.blocked === candidates.length) emptyReason = 'all-blocked'
        else if (counts.ambiguous === candidates.length) emptyReason = 'root-probe-ambiguous'
        else if (counts.not_found === candidates.length) emptyReason = 'root-path-not-found'
        else if (counts.network_error === candidates.length) emptyReason = 'all-network-error'
        else if (counts.server_error === candidates.length) {
          emptyReason = counts.rate_limited > 0 ? 'rate-limited' : 'site-error'
        } else emptyReason = 'insufficient-evidence'
      } else emptyReason = 'no-valid-sample'
    }

    return { best, kept, feasible: feasibleRows, counts, emptyReason, latencyFallback }
  }

  const enqueue = (job) => {
    if (!job?.domain) return
    if (runtime.disposed) return
    if (runtime.inflight.has(job.domain)) return
    if (runtime.queue.some((item) => item.domain === job.domain)) return
    // 入队即先行：pump 串行 + 质量测速串行，不能等 computeJob 真正开始才改路由
    ensureFallbackFor(job.domain, job.scope)
    job.queuedAt = Date.now()
    runtime.queue.push(job)
    pump()
  }

  const pump = async () => {
    if (runtime.pumpRunning) return
    runtime.pumpRunning = true
    try {
      while (runtime.queue.length) {
        if (state.paused || runtime.disposed) {
          runtime.queue.length = 0
          if (!runtime.disposed) resetOrphanRefreshing()
          break
        }
        const job = runtime.queue.shift()
        runtime.inflight.add(job.domain)
        try {
          await computeJob(job)
        } catch (error) {
          log('error', `计算 ${job.domain} 异常：${error?.message || error}`)
          const entry = state.domains[job.domain]
          if (entry) {
            entry.refreshing = false
            entry.reason = `计算异常：${error?.message || error}`
            // provisional/active 刷新失败时保留原映射；只有 pending（从未算出结果）才需要收尾
            if (entry.status === 'pending') {
              const candidates =
                entry.scope?.outbound ? candidateTags(entry.scope.outbound, getProxies()) : entry.candidates
              const usableCandidates = candidates && candidates.length ? candidates : null
              if (!markProvisional(job.domain, entry, Date.now(), usableCandidates)) {
                entry.status = 'stale'
                entry.chosen = null
                entry.verification = null
                entry.provisionalUntil = 0
                entry.expiresAt = 0
                removeMapping(job.domain)
                ensureFallbackFor(job.domain, entry.scope)
              } else {
                // pending 条目此前没有节点映射；转为临时映射后必须补写 rs-*
                applyMapping(job.domain, entry.chosen)
              }
            }
          }
        } finally {
          runtime.inflight.delete(job.domain)
        }
      }
    } finally {
      runtime.pumpRunning = false
    }
  }

  const evictDomains = () => {
    const config = readConfig()
    const domains = Object.keys(state.domains)
    if (domains.length <= config.maxDomains) return
    const removable = domains
      .filter((domain) => {
        const entry = state.domains[domain]
        return entry && entry.status !== 'pending' && !runtime.inflight.has(domain)
      })
      .sort((a, b) => (state.domains[a]?.lastSeenAt || 0) - (state.domains[b]?.lastSeenAt || 0))
    const removeCount = domains.length - config.maxDomains
    for (const domain of removable.slice(0, removeCount)) {
      removeMapping(domain)
      clearFallbackFor(domain)
      delete state.domains[domain]
    }
    if (removeCount > 0) log('info', `缓存域名超过上限，已清理 ${removeCount} 个最久未使用的域名`)
  }

  /** 无可行节点时指数退避重试：5 → 10 → 20 → 40 → 60 分钟，避免每 5 分钟全量重测。 */
  const retryDelayFor = (count) => {
    const n = Math.max(0, Number(count) || 0)
    return Math.min(DAO_RETRY_MAX_MS, DAO_RETRY_MS * Math.pow(2, Math.min(6, n)))
  }

  const scheduleRetry = (entry) => {
    const count = Math.max(0, Number(entry.retryCount) || 0)
    entry.retryCount = Math.min(6, count + 1)
    entry.retryAt = Date.now() + retryDelayFor(count)
  }


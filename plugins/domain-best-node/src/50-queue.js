  // ---------------------------------------------------------------------------
  // 计算队列
  // ---------------------------------------------------------------------------

  const evidenceRankOf = (ev) => {
    const source = Number(DAO_SOURCE_RANK[ev?.source]) || 0
    const confidence = Number(DAO_CONFIDENCE_RANK[ev?.confidence]) || 0
    return source * 10 + confidence
  }

  const computeFeasible = ({
    rows,
    evidence,
    candidates,
    probeCandidates,
    metric,
    incumbent,
    previous,
    realTtfb,
    experienceWeight,
    testUrlKind,
  }) => {
    const now = Date.now()
    const countedCandidates =
      Array.isArray(probeCandidates) && probeCandidates.length ? probeCandidates : candidates
    const counts = countEvidence(evidence, countedCandidates, now)
    const ctx = { evidence, realTtfb, experienceWeight }
    const feasibleTags = (candidates || []).filter(
      (node) => evidenceFresh(evidence?.[node], now) && evidence[node].class === 'ok',
    )
    const rowMap = new Map((rows || []).map((row) => [row.node, row]))
    const feasibleRows = feasibleTags.map((node) => {
      const row = rowMap.get(node)
      if (row) return { ...row }
      const ev = evidence[node]
      const real = Number(realTtfb?.[node]?.p50Ms) || 0
      return {
        node,
        latencyOk: real > 0,
        delay: real > 0 ? real : null,
        availabilityOk: true,
        sampleOk: false,
        downloadOk: false,
        bytes: 0,
        elapsedMs: 0,
        ttfbMs: real > 0 ? real : null,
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
    // 证据明确的 ok 节点不应因为本轮探测失败而没有延迟/评分
    for (const row of feasibleRows) {
      const ev = evidence[row.node]
      if (!evidenceFresh(ev, now) || ev.class !== 'ok') continue
      row.availabilityOk = true
      row.failureClass = 'ok'
      if (!(Number(row.delay) > 0)) {
        const real = Number(realTtfb?.[row.node]?.p50Ms) || 0
        if (real > 0) {
          row.delay = real
          row.latencyOk = true
          row.ttfbMs = row.ttfbMs ?? real
        }
      }
    }

    let best = null
    let kept = false
    let latencyFallback = false
    const ranked = rankRows(metric, feasibleRows, ctx)
    const scored = ranked.filter((row) => Number.isFinite(row.rankScore))
    if (scored.length) {
      const result = chooseBest(metric, ranked, incumbent)
      best = result.best
      kept = result.kept
    } else if (metric !== 'Latency' && feasibleRows.length) {
      // 可行节点里没有有效吞吐样本（例如根路径小于 64KB、动态页面无法计速）：
      // 只在已确认 ok 的节点内按延迟回退，避免把 no-valid-sample 变成永久不固定。
      const latencyRanked = rankRows('Latency', feasibleRows, ctx)
      const fallback = chooseBest('Latency', latencyRanked, incumbent)
      if (fallback.best) {
        best = fallback.best
        kept = fallback.kept
        latencyFallback = true
      }
    } else if (feasibleRows.length) {
      // Latency 模式连 TTFB/真实 TTFB 都没有：按证据来源与新鲜度选一个，避免永久 unavailable
      best = [...feasibleRows].sort((a, b) => {
        const ea = evidence[a.node]
        const eb = evidence[b.node]
        return (
          evidenceRankOf(eb) - evidenceRankOf(ea) ||
          Number(eb?.expiresAt) - Number(ea?.expiresAt) ||
          Number(b.at) - Number(a.at)
        )
      })[0]
      latencyFallback = !!best
    } else if (
      incumbent &&
      feasibleTags.includes(incumbent) &&
      previous?.chosen === incumbent &&
      previous?.nodeAvailability?.[incumbent]?.class === 'ok' &&
      Number(previous.nodeAvailability[incumbent].expiresAt) > now
    ) {
      // 本轮没有有效样本，但 incumbent 仍有新鲜 ok 证据：保持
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

    if (!best && feasibleRows.length) {
      // 没有可评分的延迟/吞吐样本：按证据来源与新鲜度回退，避免永久 unavailable
      best = [...feasibleRows].sort((a, b) => {
        const ea = evidence[a.node]
        const eb = evidence[b.node]
        return (
          evidenceRankOf(eb) - evidenceRankOf(ea) ||
          Number(eb?.expiresAt) - Number(ea?.expiresAt) ||
          Number(b.at) - Number(a.at)
        )
      })[0]
      latencyFallback = !!best
    }

    if (best && !feasibleTags.includes(best.node)) best = null
    if (best && !best.carried) {
      best.score = Number.isFinite(best.rankScore) ? best.rankScore : best.score
      if (
        Number.isFinite(best.effectiveDelay) &&
        (Number(best.delay) > 0 || best.realTtfbMs != null)
      ) {
        best.delay = best.delay ?? Math.round(best.effectiveDelay)
      }
    }
    const feasible = (ranked.length ? ranked : feasibleRows).slice().sort((a, b) => {
      const as = Number.isFinite(a.rankScore)
        ? a.rankScore
        : Number.isFinite(a.score)
          ? a.score
          : -Infinity
      const bs = Number.isFinite(b.rankScore)
        ? b.rankScore
        : Number.isFinite(b.score)
          ? b.score
          : -Infinity
      return bs - as
    })

    let emptyReason = ''
    const countedLength = countedCandidates?.length || 0
    if (!best) {
      if (!candidates?.length) emptyReason = 'no-candidates'
      else if (!counts.ok) {
        if (counts.blocked === countedLength) emptyReason = 'all-blocked'
        else if (counts.ambiguous === countedLength) {
          emptyReason = testUrlKind === 'real' ? 'real-path-ambiguous' : 'root-probe-ambiguous'
        } else if (counts.probe_path_invalid === countedLength) {
          emptyReason = 'probe-path-invalid'
        } else if (counts.not_found === countedLength) emptyReason = 'root-path-not-found'
        else if (counts.network_error === countedLength) emptyReason = 'all-network-error'
        else if (counts.server_error === countedLength) {
          emptyReason = counts.rate_limited > 0 ? 'rate-limited' : 'site-error'
        } else emptyReason = 'insufficient-evidence'
      } else emptyReason = 'no-valid-sample'
    }

    return { best, kept, feasible, counts, emptyReason, latencyFallback }
  }

  const enqueue = (job) => {
    if (!job?.domain) return
    if (runtime.disposed) return
    if (runtime.inflight.has(job.domain)) return
    if (runtime.queue.some((item) => item.domain === job.domain)) return
    const entry = state.domains[job.domain]
    if (job.priority === undefined) job.priority = entry?.origin === 'resource' ? 1 : 0
    if (entry?.origin === 'resource') {
      job.noFallback = true
      job.resourceJob = true
    }
    if (
      entry?.origin === 'resource' &&
      entry.chosen &&
      Number(entry.nextProbeAt) > Date.now() &&
      !job.force
    ) {
      entry.refreshing = false
      return
    }
    // 入队即先行：pump 串行 + 质量测速串行，不能等 computeJob 真正开始才改路由
    if (!job.noFallback) ensureFallbackFor(job.domain, job.scope)
    job.queuedAt = Date.now()
    const index = runtime.queue.findIndex((item) => (Number(item.priority) || 0) > job.priority)
    if (index < 0) runtime.queue.push(job)
    else runtime.queue.splice(index, 0, job)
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
        // 低优先级资源任务等待过久时提升，避免被主文档饿死
        const waitMs = 15 * 60 * 1000
        for (const item of runtime.queue) {
          if ((Number(item.priority) || 0) > 0 && Date.now() - (Number(item.queuedAt) || 0) > waitMs) {
            // 提升到主文档之后，但仍保留 resourceJob 标记，限速不能绕过
            item.priority = 0.5
          }
        }
        runtime.queue.sort(
          (a, b) => (Number(a.priority) || 0) - (Number(b.priority) || 0),
        )
        const job = runtime.queue[0]
        if (job.resourceJob) {
          const config = readConfig()
          const cutoff = Date.now() - 60 * 1000
          runtime.resourceProbeTimes = (runtime.resourceProbeTimes || []).filter(
            (time) => time > cutoff,
          )
          if (runtime.resourceProbeTimes.length >= config.resourceProbePerMinute) {
            await sleep(1000)
            continue
          }
        }
        runtime.queue.shift()
        if (job.resourceJob) {
          runtime.resourceProbeTimes.push(Date.now())
        }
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
    const removable = domains
      .filter((domain) => {
        const entry = state.domains[domain]
        return entry && entry.status !== 'pending' && !runtime.inflight.has(domain)
      })
      .sort(
        (a, b) =>
          Number(state.domains[a]?.origin === 'resource' ? 0 : 1) -
            Number(state.domains[b]?.origin === 'resource' ? 0 : 1) ||
          (state.domains[a]?.lastSeenAt || 0) - (state.domains[b]?.lastSeenAt || 0),
      )
    const resourceDomains = domains.filter((domain) => state.domains[domain]?.origin === 'resource')
    const resourceOverflow = Math.max(0, resourceDomains.length - config.resourceDomainMax)
    const totalOverflow = Math.max(0, domains.length - config.maxDomains)
    const removeCount = Math.max(resourceOverflow, totalOverflow)
    if (removeCount <= 0) return
    for (const domain of removable.slice(0, removeCount)) {
      removeMapping(domain)
      clearFallbackFor(domain)
      delete state.domains[domain]
    }
    log('info', `缓存域名超过上限，已清理 ${Math.min(removeCount, removable.length)} 个最久未使用的域名`)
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


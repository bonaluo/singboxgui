  const realTtfbFor = (ctx, node) => {
    const item = ctx?.realTtfb?.[node]
    if (!item || typeof item !== 'object') return null
    const ms = Number(item.p50Ms)
    if (!Number.isFinite(ms) || ms <= 0) return null
    if (Date.now() - (Number(item.lastAt) || 0) > DAO_REAL_TTFB_FRESH_MS) return null
    return { ms: Math.max(1, ms), n: Math.max(1, Number(item.n) || 1) }
  }

  /**
   * 在可行集内计算综合分：
   * - baseScore 是原有指标分（延迟/下载质量/综合评分）
   * - 真实 TTFB 作为独立评分项，按 experienceWeight 混入
   * - 未观测节点用探测 TTFB 作为估计，不会因为“没被观测”被系统性扣分
   */
  const rankRows = (metric, rows, ctx = {}) => {
    const experienceWeight = Math.max(0, Math.min(1, Number(ctx.experienceWeight) || 0))
    const prepared = (rows || []).map((row) => {
      const probe = Number(row.delay) > 0 ? Number(row.delay) : null
      const realInfo = realTtfbFor(ctx, row.node)
      let real = realInfo ? realInfo.ms : null
      if (real !== null && probe !== null) {
        real = Math.min(Math.max(real, probe * 0.5), probe * 2)
      } else if (real !== null) {
        // 只有真实样本、没有可比探测值时轻微惩罚，避免“被观测”本身成为优势
        real = real * 1.1
      }
      const ttfb = real ?? probe ?? 2000
      let base
      if (metric === 'Latency') {
        base = probe !== null ? probe : real !== null ? real : -Infinity
      } else {
        const speedKbps = Number(row.speedKbps) || 0
        if (speedKbps <= 0) {
          base = -Infinity
        } else if (metric === 'Quality') {
          base = speedKbps
        } else {
          base = speedKbps / (1 + (probe ?? real ?? 2000) / 200)
        }
      }
      const sampleWeight = real !== null ? (realInfo.n >= 2 ? 1 : 0.5) : 0
      return {
        ...row,
        realTtfbMs: real,
        effectiveDelay: ttfb,
        baseScore: base,
        sampleWeight,
      }
    })
    const baseValues = prepared.map((row) => row.baseScore).filter((value) => Number.isFinite(value))
    const baseMax = baseValues.length ? Math.max(...baseValues) : 0
    const delays = prepared.map((row) => row.effectiveDelay)
    const delayMin = delays.length ? Math.min(...delays) : 0
    const delayMax = delays.length ? Math.max(...delays) : 0
    return prepared
      .map((row) => {
        if (!Number.isFinite(row.baseScore)) return { ...row, rankScore: -Infinity }
        // 用相对最大值的比例而不是 min-max，避免 10% 的速度差被放大成 0/1 的绝对优势
        const baseNorm =
          metric === 'Latency'
            ? delayMax > 0
              ? Math.max(0, 1 - row.baseScore / delayMax)
              : 0.5
            : baseMax > 0
              ? Math.max(0, row.baseScore / baseMax)
              : 0.5
        const ttfbNorm =
          0.25 + 0.75 * (delayMax > delayMin ? (delayMax - row.effectiveDelay) / (delayMax - delayMin) : 0.5)
        const weight = experienceWeight * row.sampleWeight
        return {
          ...row,
          rankScore: 100 * ((1 - weight) * baseNorm + weight * ttfbNorm),
        }
      })
      .sort((a, b) => {
        const as = Number.isFinite(a.rankScore) ? a.rankScore : -Infinity
        const bs = Number.isFinite(b.rankScore) ? b.rankScore : -Infinity
        return bs - as
      })
  }

  const mergeRows = (probeRows, latencyRows, qualityMap, metric, ctx = {}) => {
    const probeMap = new Map((probeRows || []).map((row) => [row.node, row]))
    const latencyMap = new Map((latencyRows || []).map((row) => [row.node, row]))
    const nodes = new Set([
      ...probeMap.keys(),
      ...latencyMap.keys(),
      ...(qualityMap ? qualityMap.keys() : []),
    ])
    const evidence = ctx.evidence || {}
    const rows = [...nodes].map((node) => {
      const probe = probeMap.get(node)
      const latency = latencyMap.get(node)
      const quality = qualityMap?.get(node)
      const failureClass = quality?.failureClass || probe?.failureClass || 'unknown'
      const confidence = quality?.confidence || probe?.confidence || 'low'
      const source = quality?.source || probe?.source || 'root_probe'
      const status = quality ? Number(quality.status) || 0 : Number(probe?.status) || 0
      const merged = {
        node,
        latencyOk: !!latency?.latencyOk,
        delay: latency?.delay ?? null,
        availabilityOk: !!(quality?.availabilityOk || probe?.availabilityOk),
        sampleOk: !!quality?.sampleOk,
        downloadOk: !!quality?.sampleOk,
        bytes: quality?.bytes || probe?.bytes || 0,
        elapsedMs: quality?.elapsedMs || probe?.elapsedMs || 0,
        ttfbMs: quality?.ttfbMs ?? probe?.ttfbMs ?? null,
        speedKbps: quality?.speedKbps || 0,
        status,
        truncated: !!quality?.truncated,
        samples: quality ? 1 : 0,
        failureClass,
        confidence,
        source,
        reason: quality?.reason || probe?.reason || '',
        error: quality?.error || probe?.error || latency?.error || '',
        at: Math.max(Number(probe?.at) || 0, Number(quality?.at) || 0, Number(latency?.at) || 0),
      }
      // 新鲜 ok 证据优先于本轮探测失败：典型场景是根路径 404/400，但扩展真实资源成功
      const ev = evidence[node]
      if (evidenceFresh(ev) && ev.class === 'ok' && failureClass !== 'ok') {
        merged.availabilityOk = true
        merged.failureClass = 'ok'
        merged.confidence = ev.confidence
        merged.source = ev.source
        merged.reason = 'probe_failed_evidence_keep'
      }
      merged.score = scoreOf(metric, merged)
      return merged
    })
    return rows.sort((a, b) => {
      const as = Number.isFinite(a.score) ? a.score : -Infinity
      const bs = Number.isFinite(b.score) ? b.score : -Infinity
      return bs - as
    })
  }

  const mergeRows = (probeRows, latencyRows, qualityMap, metric) => {
    const probeMap = new Map((probeRows || []).map((row) => [row.node, row]))
    const latencyMap = new Map((latencyRows || []).map((row) => [row.node, row]))
    const nodes = new Set([
      ...probeMap.keys(),
      ...latencyMap.keys(),
      ...(qualityMap ? qualityMap.keys() : []),
    ])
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
      merged.score = scoreOf(metric, merged)
      return merged
    })
    return rows.sort((a, b) => {
      const as = Number.isFinite(a.score) ? a.score : -Infinity
      const bs = Number.isFinite(b.score) ? b.score : -Infinity
      return bs - as
    })
  }


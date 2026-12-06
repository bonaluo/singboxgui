  /** 全候选廉价状态探测：任何指标都先执行，避免只测延迟前 N 导致后面的 200 永远进不了可行集 */
  const runAvailabilityProbe = async (
    candidates,
    testUrl,
    settings,
    evidence,
    source = 'root_probe',
  ) => {
    const rows = new Array(candidates.length)
    await Plugins.asyncPool(
      Math.min(8, Math.max(1, settings.latencyConcurrency)),
      candidates.map((node, index) => ({ node, index })),
      async ({ node, index }) => {
        let result
        try {
          result = await downloadOnce({
            node,
            testUrl,
            settings,
            sampleMs: DAO_PROBE_SAMPLE_MS,
            maxKB: DAO_PROBE_MAX_KB,
            rangeKB: DAO_PROBE_RANGE_KB,
          })
        } catch (error) {
          result = {
            status: 0,
            bytes: 0,
            elapsedMs: 0,
            ttfbMs: null,
            speedKbps: 0,
            cancelled: '',
            hardTimeout: false,
            availabilityOk: false,
            sampleOk: false,
            error: String(error?.message || error),
          }
        }
        // 主动取消但已经收到响应体：补 HEAD 取状态码，避免忽略 Range 的站点全部 ambiguous。
        if (
          result.status === 0 &&
          result.cancelled &&
          result.cancelled !== 'hard-timeout' &&
          Number(result.bytes) > 0
        ) {
          const head = await headStatusOnce(node, testUrl)
          if (head) {
            result.status = head.status
            result.headFallback = true
            result.error = ''
            if (head.status === 200 || head.status === 206) result.availabilityOk = true
          }
        }
        const classified = classifyResult({
          source,
          status: result.status,
          error: result.error,
          cancelled: result.cancelled,
          bytes: result.bytes,
          sampleOk: result.sampleOk,
        })
        rows[index] = {
          node,
          ...result,
          ...classified,
          at: Date.now(),
        }
      },
    )
    const valid = rows.filter(Boolean)
    const hasOkNode = valid.some((row) => row.failureClass === 'ok')
    for (const row of valid) {
      let ev = makeEvidence(
        row.failureClass,
        row.confidence,
        source,
        row.status,
        row.reason,
        row.at,
      )
      ev = upgradeControlledBlock(ev, hasOkNode)
      recordHostEvidence(evidence, row.node, ev)
      row.failureClass = ev.class
      row.confidence = ev.confidence
      row.reason = ev.reason
    }
    return valid
  }

  /**
   * 可用性探测本身已经测到首字节时间，直接作为延迟排序依据，省掉第二轮全候选延迟测试。
   * 只有极少数 2xx 但没拿到 TTFB 的节点才需要补测。
   */
  const latencyRowsFromProbe = (probeRows) => {
    const rows = []
    const missing = []
    for (const row of probeRows || []) {
      if (!row) continue
      const ttfb = Number(row.ttfbMs)
      if (Number.isFinite(ttfb) && ttfb > 0) {
        // TTFB 是计时测量，不是可用性证据；即使本轮探测被取消，只要收到首字节就可用于延迟排序。
        rows.push({
          node: row.node,
          latencyOk: true,
          delay: Math.max(1, Math.round(ttfb)),
          error: '',
          failureClass: 'reachable',
          confidence: 'low',
          source: 'probe_ttfb',
          at: row.at,
        })
      } else if (row.failureClass === 'ok') {
        missing.push(row.node)
      }
    }
    return { rows, missing }
  }

  const scoreOf = (metric, row) => {
    const available = row.availabilityOk === true || row.failureClass === 'ok'
    if (!available) return -Infinity
    if (metric === 'Latency') {
      return row.latencyOk && Number(row.delay) > 0 ? 1e6 - Number(row.delay) : -Infinity
    }
    if (!row.sampleOk || !(Number(row.speedKbps) > 0)) return -Infinity
    const rawDelay = Number(row.delay)
    // 缺少延迟时用探测采样时长作为保守惩罚，避免把「延迟未知」当成 0 毫秒而误选。
    const delay = Number.isFinite(rawDelay) && rawDelay > 0 ? rawDelay : DAO_PROBE_SAMPLE_MS
    if (metric === 'Quality') return Number(row.speedKbps)
    return Number(row.speedKbps) / (1 + delay / 200)
  }

  /** 带滞回的选优：挑战者必须有明显优势才替换当前节点 */
  const chooseBest = (metric, rows, incumbent) => {
    const scored = rows
      .map((row) => ({
        row,
        score: Number.isFinite(row.rankScore) ? row.rankScore : scoreOf(metric, row),
      }))
      .filter((item) => Number.isFinite(item.score))
      .sort((a, b) => b.score - a.score)
    if (!scored.length) return { best: null, kept: false }
    const top = scored[0]
    if (!incumbent) return { best: top.row, kept: false }
    const current = scored.find((item) => item.row.node === incumbent)
    if (!current) return { best: top.row, kept: false }
    if (current === top) return { best: top.row, kept: false }

    if (metric === 'Latency') {
      const currentDelay = Number(current.row.effectiveDelay ?? current.row.delay)
      const topDelay = Number(top.row.effectiveDelay ?? top.row.delay)
      const gain = currentDelay - topDelay
      const ratio = gain / Math.max(1, currentDelay)
      if (gain >= 10 && ratio >= 0.15) return { best: top.row, kept: false }
      return { best: current.row, kept: true }
    }
    if (top.score >= current.score * 1.2) return { best: top.row, kept: false }
    if (Number.isFinite(top.row.rankScore) && top.score - current.score >= 8) {
      return { best: top.row, kept: false }
    }
    return { best: current.row, kept: true }
  }

  const runQualityTests = async (
    domain,
    candidates,
    latencyRows,
    testUrl,
    settings,
    incumbent,
    evidence,
    previousFeasible,
  ) => {
    const delayMap = new Map(latencyRows.map((row) => [row.node, row.delay]))
    const okNodes = candidates.filter((node) => evidenceFresh(evidence?.[node]) && evidence[node].class === 'ok')
    if (!okNodes.length) return new Map()
    okNodes.sort((a, b) => (delayMap.get(a) || 1e9) - (delayMap.get(b) || 1e9))

    let pool = settings.qualityPreFilterMax > 0 ? okNodes.slice(0, settings.qualityPreFilterMax) : okNodes.slice()
    const extras = []
    const previousTags = (previousFeasible || [])
      .map((item) => (typeof item === 'string' ? item : item?.node))
      .filter(Boolean)
    let previousAdded = 0
    for (const node of [incumbent, ...previousTags]) {
      if (node && okNodes.includes(node) && !pool.includes(node) && !extras.includes(node)) {
        extras.push(node)
        if (node !== incumbent) previousAdded++
        if (previousAdded >= DAO_QUALITY_EXTRA_MAX) break
      }
    }
    const hasHistory = !!incumbent || previousTags.length > 0
    const remaining = okNodes.filter((node) => !pool.includes(node) && !extras.includes(node))
    // 首次计算只测预筛集合；轮转补测留给后续刷新，避免首载串行 12 个下载。
    if (settings.qualityPreFilterMax > 0 && remaining.length && hasHistory) {
      const take = Math.min(DAO_QUALITY_ROTATE_MAX, remaining.length)
      const start = runtime.qualityCursor++ % remaining.length
      for (let i = 0; i < take; i++) {
        const node = remaining[(start + i) % remaining.length]
        if (!extras.includes(node)) extras.push(node)
      }
    }
    pool = [...new Set([...pool, ...extras])]
    if (!pool.length) return new Map()

    const hasOkNode = okNodes.length > 0
    const results = new Map()
    for (const node of pool) {
      if (runtime.stopRequested) break
      let result
      try {
        result = await downloadOnce({
          node,
          testUrl,
          settings,
          sampleMs: settings.qualitySampleMs,
          maxKB: settings.qualityMaxKB,
        })
      } catch (error) {
        result = {
          status: 0,
          bytes: 0,
          elapsedMs: 0,
          ttfbMs: null,
          speedKbps: 0,
          cancelled: '',
          hardTimeout: false,
          availabilityOk: false,
          sampleOk: false,
          truncated: false,
          error: String(error?.message || error),
        }
      }
      const classified = classifyResult({
        source: 'quality_probe',
        status: result.status,
        error: result.error,
        cancelled: result.cancelled,
        bytes: result.bytes,
        sampleOk: result.sampleOk,
      })
      // 达到采样窗口/上限被主动取消时，状态码会丢失；只要已下载到足够样本，仍按部分样本计速。
      // 硬超时（网络栈卡死 15 秒以上）或耗时明显超出采样窗口的样本不可信，不能计为有效样本。
      const partialUsable =
        classified.failureClass === 'ok' &&
        classified.reason === 'partial_sample' &&
        !result.hardTimeout &&
        Number(result.elapsedMs) <= settings.qualitySampleMs + 2000
      const effectiveSampleOk = !!result.sampleOk || partialUsable
      let ev = makeEvidence(
        classified.failureClass,
        classified.confidence,
        classified.source,
        result.status,
        classified.reason,
        Date.now(),
      )
      ev = upgradeControlledBlock(ev, hasOkNode)
      recordHostEvidence(evidence, node, ev)
      results.set(node, {
        node,
        availabilityOk: !!result.availabilityOk || effectiveSampleOk,
        sampleOk: effectiveSampleOk,
        downloadOk: effectiveSampleOk,
        bytes: result.bytes || 0,
        elapsedMs: result.elapsedMs || 0,
        ttfbMs: result.ttfbMs ?? null,
        speedKbps: result.speedKbps || 0,
        status: result.status || 0,
        truncated: !!result.truncated,
        failureClass: ev.class,
        confidence: ev.confidence,
        source: ev.source,
        reason: ev.reason,
        error: result.error || '',
        at: ev.at,
        samples: 1,
      })
    }
    if (runtime.verbose) log('debug', `质量测速 ${domain}：${pool.length} 个样本`)
    return results
  }


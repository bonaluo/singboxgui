  // ---------------------------------------------------------------------------
  // 测速
  // ---------------------------------------------------------------------------

  const isNodeOpen = (node) => {
    const stats = state.nodeStats[node]
    return !!stats && Number(stats.openUntil) > Date.now()
  }

  const recordTransportResult = (node, ok, failureClass = '') => {
    const now = Date.now()
    let stats = state.nodeStats[node]
    if (!stats) {
      stats = { fails: 0, lastFailAt: 0, okAt: 0, openUntil: 0, v: DAO_STATS_VERSION }
      state.nodeStats[node] = stats
    }
    stats.v = DAO_STATS_VERSION
    stats.updatedAt = now
    if (ok) {
      stats.fails = 0
      stats.okAt = now
      stats.openUntil = 0
      stats.lastClass = 'transport_ok'
      stats.lastSource = 'health_probe'
      return
    }
    stats.lastClass = failureClass || 'unknown'
    stats.lastSource = 'health_probe'
    // 只有中性健康探测的传输失败才允许升级为全局熔断；非 204 只是状态不匹配
    if (failureClass !== 'network_error') return
    stats.fails = (stats.fails || 0) + 1
    stats.lastFailAt = now
    if (stats.fails >= 3) stats.openUntil = now + DAO_GLOBAL_OPEN_MS
  }

  const runLatencyTests = async (candidates, testUrl, settings) => {
    const rows = new Array(candidates.length)
    await Plugins.asyncPool(
      settings.latencyConcurrency,
      candidates.map((node, index) => ({ node, index })),
      async ({ node, index }) => {
        let result = await delayTest(node, testUrl, settings.latencyTimeout)
        if (!result.ok && !runtime.stopRequested) {
          await sleep(200)
          result = await delayTest(node, testUrl, settings.latencyTimeout)
        }
        rows[index] = {
          node,
          latencyOk: !!result.ok,
          delay: result.ok ? result.delay : null,
          error: result.ok ? '' : result.error,
          failureClass: result.ok ? 'reachable' : 'unknown',
          confidence: 'low',
          source: 'delay_probe',
          at: Date.now(),
        }
        if (!result.ok) {
          const classified = classifyDelayError(result.error)
          rows[index].failureClass = classified.failureClass
          rows[index].reason = classified.reason
        }
      },
    )
    return rows.filter(Boolean)
  }

  const fileSizeOf = async (path) => {
    try {
      const index = path.lastIndexOf('/')
      if (index < 0) return 0
      const dir = path.slice(0, index)
      const name = path.slice(index + 1)
      const list = await Plugins.ReadDir(dir)
      const file = (list || []).find((item) => !item.isDir && item.name === name)
      return file ? Number(file.size) || 0 : 0
    } catch {
      return 0
    }
  }

  const proxyUrlForSlot = (slot) => {
    const username = `${runtime.prefix}u${slot}`
    if (!runtime.requireAuth) return `http://127.0.0.1:${runtime.testPort}`
    return `http://${encodeURIComponent(username)}:${encodeURIComponent(runtime.authPass)}@127.0.0.1:${runtime.testPort}`
  }

  /** 直连探测专用用户名：<prefix>ud，测试路由把它固定到内置 direct 出站 */
  const directTestUser = () => `${runtime.prefix}${DAO_DIRECT_USER_SUFFIX}`

  const proxyUrlForDirect = () => {
    const username = directTestUser()
    if (!runtime.requireAuth) return `http://127.0.0.1:${runtime.testPort}`
    return `http://${encodeURIComponent(username)}:${encodeURIComponent(runtime.authPass)}@127.0.0.1:${runtime.testPort}`
  }

  /**
   * Range 请求被主动取消时状态码会丢失。若已收到部分响应体，补一次无 body 的 HEAD
   * 取状态码（HEAD 不下载正文，通常很快），避免忽略 Range 的站点全部被判 ambiguous。
   */
  const headStatusOnce = async (node, testUrl, direct = false) => {
    if (typeof Plugins.HttpHead !== 'function') return null
    const slot = runtime.slots[node]
    if (direct) {
      if (!runtime.testPort || !runtime.directUserAvailable) return null
    } else if (slot === undefined || !runtime.testPort) {
      return null
    }
    const cancelId = `dao-head-${Plugins.sampleID()}`
    runtime.cancelIds.add(cancelId)
    try {
      const res = await Plugins.HttpHead(
        testUrl,
        {
          'User-Agent': DAO_BROWSER_UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'Cache-Control': 'no-cache',
        },
        { Proxy: direct ? proxyUrlForDirect() : proxyUrlForSlot(slot), Redirect: true, Timeout: 5, CancelId: cancelId },
      )
      const status = Number(res?.status) || 0
      return status > 0 ? { status } : null
    } catch {
      return null
    } finally {
      runtime.cancelIds.delete(cancelId)
    }
  }

  /**
   * 通过测速入口下载一次。返回 status / 字节数 / TTFB / 吞吐。
   * 只有 200/206 且数据量足够才算成功；204 用于健康探测。
   */
  const downloadOnce = async ({ node, direct = false, testUrl, settings, sampleMs, maxKB, rangeKB, expect204 }) => {
    const slot = runtime.slots[node]
    if (direct) {
      if (!runtime.testPort || !runtime.directUserAvailable) {
        return { ok: false, error: '直连测速入口未就绪', status: 0, bytes: 0 }
      }
    } else if (slot === undefined || !runtime.testPort) {
      return { ok: false, error: '测速入口未就绪', status: 0, bytes: 0 }
    }
    const cancelId = `dao-${Plugins.sampleID()}`
    runtime.cancelIds.add(cancelId)
    const path = `${CACHE_DIR}/q-${direct ? 'direct' : slot}-${cancelId}.bin`
    const capBytes = Math.max(16, maxKB) * 1024
    const rangeBytes = Math.max(1, Number(rangeKB) || maxKB) * 1024
    const started = Date.now()
    let progressBytes = 0
    let firstByteAt = 0
    let cancelled = ''
    let hardTimedOut = false
    let errorText = ''
    let status = 0

    const timer = setTimeout(() => {
      cancelled = cancelled || 'time'
      try {
        Plugins.HttpCancel(cancelId)
      } catch {}
    }, sampleMs)

    // 兜底：某些网络栈在 HttpCancel 后仍不返回，不能让队列永久卡住
    let hardTimer = 0
    const hardTimeout = new Promise((_, reject) => {
      hardTimer = setTimeout(() => {
        // 硬超时是终态：必须覆盖 sampleMs 定时器先写入的 'time'/'cap'，
        // 否则 classifyResult 的 hard-timeout 分支永远不可达。
        cancelled = 'hard-timeout'
        hardTimedOut = true
        try {
          Plugins.HttpCancel(cancelId)
        } catch {}
        reject(new Error('下载超时'))
      }, sampleMs + 15000)
    })

    try {
      const result = await Promise.race([
        Plugins.Download(
          testUrl,
          path,
          {
            'User-Agent': DAO_BROWSER_UA,
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
            'Accept-Encoding': 'identity',
            'Cache-Control': 'no-cache',
            Range: `bytes=0-${rangeBytes - 1}`,
          },
          (progress) => {
            const value = Number(progress) || 0
            if (value > 0 && !firstByteAt) firstByteAt = Date.now()
            if (value > progressBytes) progressBytes = value
            if (value > capBytes && !cancelled) {
              cancelled = 'cap'
              try {
                Plugins.HttpCancel(cancelId)
              } catch {}
            }
          },
          {
            Proxy: direct ? proxyUrlForDirect() : proxyUrlForSlot(slot),
            Redirect: true,
            Timeout: Math.ceil(sampleMs / 1000) + 10,
            CancelId: cancelId,
          },
        ),
        hardTimeout,
      ])
      status = Number(result?.status) || 0
    } catch (error) {
      errorText = String(error?.message || error)
    } finally {
      clearTimeout(timer)
      clearTimeout(hardTimer)
      runtime.cancelIds.delete(cancelId)
    }

    const elapsedMs = Math.max(1, Date.now() - started)
    const diskBytes = await fileSizeOf(path)
    await Plugins.RemoveFile(path).catch(() => {})
    const bytes = Math.max(progressBytes, diskBytes)

    if (expect204) {
      const ok = status === 204
      return { ok, status, bytes, elapsedMs, error: ok ? '' : errorText || `HTTP ${status}` }
    }

    const statusOk = status === 200 || status === 206
    // availabilityOk 只认明确的 2xx；status=0 即使收到部分数据也不等于可用
    const availabilityOk = statusOk
    const sampleOk = statusOk && bytes >= DAO_MIN_BYTES && !hardTimedOut
    return {
      ok: sampleOk,
      availabilityOk,
      sampleOk,
      status,
      bytes,
      elapsedMs,
      ttfbMs: firstByteAt ? firstByteAt - started : null,
      speedKbps: bytes / 1024 / (elapsedMs / 1000),
      truncated: cancelled === 'cap' || cancelled === 'time',
      cancelled,
      hardTimeout: hardTimedOut,
      error: availabilityOk && !sampleOk ? '数据量不足' : errorText || (status ? `HTTP ${status}` : ''),
    }
  }

  /**
   * 直连探测：通过测速入口的直连用户名访问 https://<域名>/。
   * 判定口径（v2.3.0）：收到任意 HTTP 状态码即视为可直连（含 401/403/5xx），
   * 只有 407（代理认证失败）和没有状态码的网络错误/超时才算失败。
   * GFW 拦截通常表现为连接重置/超时，而不是 4xx。
   */
  const probeDirect = async (testUrl, settings) => {
    let result
    try {
      result = await downloadOnce({
        direct: true,
        testUrl,
        settings,
        sampleMs: DAO_PROBE_SAMPLE_MS,
        maxKB: DAO_PROBE_MAX_KB,
        rangeKB: DAO_PROBE_RANGE_KB,
      })
    } catch (error) {
      return {
        ok: false,
        status: 0,
        bytes: 0,
        ttfbMs: null,
        cancelled: '',
        hardTimeout: false,
        error: String(error?.message || error),
        reason: 'direct_probe_failed',
        at: Date.now(),
      }
    }
    if (
      result.status === 0 &&
      result.cancelled &&
      result.cancelled !== 'hard-timeout' &&
      Number(result.bytes) > 0
    ) {
      const head = await headStatusOnce('direct', testUrl, true)
      if (head) {
        result.status = head.status
        result.headFallback = true
        result.error = ''
      }
    }
    const status = Number(result.status) || 0
    const ok = status > 0 && status !== 407
    return {
      ...result,
      ok,
      at: Date.now(),
      reason: ok
        ? `direct_http_${status}`
        : status === 407
          ? 'direct_auth_missing'
          : 'direct_probe_failed',
    }
  }


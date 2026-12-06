  // ---------------------------------------------------------------------------
  // 配置
  // ---------------------------------------------------------------------------

  const toNumber = (value, fallback, min, max) => {
    const n = Number(value)
    if (!Number.isFinite(n)) return fallback
    return Math.min(max, Math.max(min, n))
  }

  const readConfig = () => {
    const rawMetric = String(Plugin.MetricType || 'Balanced')
    const metric = ['Latency', 'Quality', 'Balanced'].includes(rawMetric) ? rawMetric : 'Balanced'
    const rawPolicy = String(Plugin.ManualPinPolicy || 'chain')
    const policy = ['chain', 'rule', 'strict'].includes(rawPolicy) ? rawPolicy : 'chain'
    const exclude = Array.isArray(Plugin.ExcludeNodes)
      ? Plugin.ExcludeNodes.map((v) => String(v || '')).filter(Boolean)
      : []
    const ignorePinGroups = Array.isArray(Plugin.IgnorePinGroups)
      ? Plugin.IgnorePinGroups.map((v) => String(v || '')).filter(Boolean)
      : []
    let infoNodePatterns = Array.isArray(Plugin.InfoNodePattern)
      ? Plugin.InfoNodePattern.map((v) => String(v || '')).filter(Boolean)
      : DAO_INFO_NODE_DEFAULT.slice()
    // 老安装的元数据可能仍停留在三项默认值：运行时也补齐，避免要等一次重载才生效。
    if (JSON.stringify(infoNodePatterns) === JSON.stringify(DAO_INFO_NODE_LEGACY)) {
      infoNodePatterns = DAO_INFO_NODE_DEFAULT.slice()
    }
    return {
      autoStartup: Plugin.AutoStartup === true,
      metric,
      ttlMs: toNumber(Plugin.CacheTTL, 60, 1, 1440) * 60 * 1000,
      // 直连优先：先探测域名能否从本机直连；默认开启（旧安装由元数据补齐）
      directFirst: !(Plugin.DirectFirst === false || Plugin.DirectFirst === 'false'),
      // 直连判定的缓存周期；直连通常比代理稳定，默认 24 小时
      directTtlMs: toNumber(Plugin.DirectCacheTTL, 1440, 1, 43200) * 60 * 1000,
      // 实际体验上报（浏览器扩展）：本地 HTTP 服务与慢体验阈值
      experienceEnabled: !(Plugin.ExperienceEnabled === false || Plugin.ExperienceEnabled === 'false'),
      experiencePort: toNumber(Plugin.ExperiencePort, DAO_EXPERIENCE_DEFAULT_PORT, 1024, 65535),
      experienceSlowMs: toNumber(Plugin.ExperienceSlowMs, 800, 100, 15000),
      experienceBlockMs: toNumber(Plugin.ExperienceBlockMinutes, 360, 1, 10080) * 60 * 1000,
      // 真实体验证据与真实资源复测
      experienceRealEvidence: !(
        Plugin.ExperienceRealEvidence === false || Plugin.ExperienceRealEvidence === 'false'
      ),
      experienceWeight: toNumber(Plugin.ExperienceWeight, 25, 0, 60) / 100,
      realPathProbe: !(Plugin.RealPathProbe === false || Plugin.RealPathProbe === 'false'),
      resourceDomains: !(Plugin.ResourceDomains === false || Plugin.ResourceDomains === 'false'),
      resourceDomainMax: toNumber(Plugin.ResourceDomainMax, 300, 0, 2000),
      resourceOnboardPerReport: toNumber(Plugin.ResourceOnboardPerReport, 6, 0, 30),
      resourceOnboardPerHour: toNumber(Plugin.ResourceOnboardPerHour, 40, 0, 500),
      resourceProbePerMinute: toNumber(Plugin.ResourceProbePerMinute, 2, 1, 20),
      resourceProbeCandidates: toNumber(Plugin.ResourceProbeCandidates, 12, 1, 200),
      resourceProbeCooldownMs:
        toNumber(Plugin.ResourceProbeCooldownMinutes, 360, 0, 10080) * 60 * 1000,
      resourceQualityProbe:
        Plugin.ResourceQualityProbe === true || Plugin.ResourceQualityProbe === 'true',
      probeUrlMaxAgeMs: toNumber(Plugin.ProbeUrlMaxAgeDays, 7, 1, 30) * 24 * 60 * 60 * 1000,
      // 可用性证据过期后，最多沿用上次选中节点多久（0 = 关闭临时映射）
      provisionalTtlMs: toNumber(Plugin.ProvisionalTTL, 1440, 0, 10080) * 60 * 1000,
      // 未算出结果时是否先路由到规则目标闭包里的 urltest 子组；旧安装缺省开启
      urltestFallback: !(Plugin.UrltestFallback === false || Plugin.UrltestFallback === 'false'),
      latencyConcurrency: toNumber(Plugin.LatencyConcurrency, 8, 1, 32),
      latencyTimeout: toNumber(Plugin.LatencyTimeout, 3000, 500, 15000),
      qualitySampleMs: toNumber(Plugin.QualitySampleMs, 3000, 1000, 15000),
      qualityMaxKB: toNumber(Plugin.QualityMaxKB, 2048, 64, 32768),
      qualityPreFilterMax: toNumber(Plugin.QualityPreFilterMax, 6, 0, 500),
      testPort: toNumber(Plugin.TestPort, 20124, 1024, 65535),
      policy,
      exclude,
      ignorePinGroups,
      infoNodePatterns,
      includeUDP: !!Plugin.IncludeUDP,
      maxDomains: toNumber(Plugin.MaxDomains, 2000, 50, 20000),
      logRetention: toNumber(Plugin.LogRetention, 2000, 100, 20000),
      verbose: !!Plugin.VerboseLog,
    }
  }


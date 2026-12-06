  // ---------------------------------------------------------------------------
  // 基础工具
  // ---------------------------------------------------------------------------

  const sleep = (ms) => Plugins.sleep(ms)

  const log = (level, message, extra) => {
    const item = { time: Date.now(), level, message: String(message || '') }
    if (extra !== undefined) {
      try {
        item.extra = typeof extra === 'string' ? extra : JSON.stringify(extra)
      } catch {
        item.extra = String(extra)
      }
    }
    state.logs.unshift(item)
    const limit = readConfig().logRetention
    if (state.logs.length > limit) state.logs.splice(limit)
    const consoleFn = level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'log'
    if (level === 'error' || level === 'warn' || readConfig().verbose) {
      console[consoleFn](`[${Plugin.name}]`, message, extra === undefined ? '' : extra)
    }
  }

  const normalizeHost = (host) => {
    if (!host) return ''
    let value = String(host).trim().toLowerCase()
    if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1)
    if (value.endsWith('.')) value = value.slice(0, -1)
    return value
  }

  const isIpHost = (host) => {
    if (!host) return false
    if (host.includes(':')) return true
    return /^(\d{1,3}\.){3}\d{1,3}$/.test(host)
  }

  const isIgnorableHost = (host) => {
    if (!host) return true
    if (host === 'localhost' || host.endsWith('.localhost')) return true
    if (isIpHost(host)) return true
    if (!host.includes('.')) return true
    if (/\.(local|lan|localdomain|internal|arpa|home|invalid|test)$/.test(host)) return true
    return false
  }

  const parseRouteOutbound = (rule) => {
    if (!rule) return ''
    const matched = String(rule).match(/=>\s*route\((.+)\)\s*$/)
    return matched ? matched[1].trim() : ''
  }

  const hashString = (text) => {
    let hash = 2166136261
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i)
      hash = Math.imul(hash, 16777619)
    }
    return (hash >>> 0).toString(16)
  }

  const buildTestUrl = (domain, port) => {
    const p = Number(port) || 443
    const scheme = p === 80 ? 'http' : 'https'
    const host = domain.includes(':') ? `[${domain}]` : domain
    const needPort = (scheme === 'https' && p !== 443) || (scheme === 'http' && p !== 80)
    return `${scheme}://${host}${needPort ? ':' + p : ''}/`
  }

  const PROBE_AUTH_PATH_RE =
    /(^|\/)(login|signin|signup|logout|auth|oauth|session|token|signature)(\/|$)/i
  const PROBE_BLOCK_PATH_RE = /^\/(generate_204|gen_204|favicon\.ico)(\/|$)/i

  const isBlockedProbePath = (raw) => {
    try {
      const path = new URL(String(raw || '')).pathname
      let decoded = path
      try {
        decoded = decodeURIComponent(path)
      } catch {}
      return PROBE_BLOCK_PATH_RE.test(decoded)
    } catch {
      return true
    }
  }

  /** 校验扩展上报的真实资源 URL，避免把 query/token 路径带进插件状态 */
  const sanitizeProbeUrl = (raw, expectedHost, sampleType = '', sampleStatus = 0) => {
    let url
    try {
      url = new URL(String(raw || ''))
    } catch {
      return ''
    }
    if (!/^https?:$/.test(url.protocol)) return ''
    if (url.username || url.password) return ''
    if (normalizeHost(url.hostname) !== normalizeHost(expectedHost)) return ''
    if (url.search || url.hash) return ''
    const path = url.pathname
    if (!path.startsWith('/') || path === '/') return ''
    if (path.length > 512) return ''
    let decodedPath = path
    try {
      decodedPath = decodeURIComponent(path)
    } catch {}
    if (PROBE_BLOCK_PATH_RE.test(decodedPath)) return ''
    const segments = decodedPath.split('/').filter(Boolean)
    if (segments.some((segment) => segment === '.' || segment === '..')) return ''
    if (PROBE_AUTH_PATH_RE.test(decodedPath)) return ''
    const staticType = ['img', 'image', 'script', 'link', 'stylesheet', 'css', 'font'].includes(
      String(sampleType || '').toLowerCase(),
    )
    const status = Number(sampleStatus) || 0
    const observedOk = (status >= 200 && status < 300) || status === 304
    if (!(staticType && observedOk)) {
      const tokenLike = segments.some(
        (segment) =>
          /^[A-Za-z0-9_-]{24,}$/.test(segment) && /[0-9]/.test(segment) && /[A-Za-z]/.test(segment),
      )
      if (tokenLike) return ''
    }
    return `${url.origin}${path}`
  }

  const probeUrlFresh = (entry, settings, now = Date.now()) => {
    if (!settings?.realPathProbe) return ''
    if (!entry?.probeUrl) return ''
    if (isBlockedProbePath(entry.probeUrl)) return ''
    if (now - (Number(entry.probeUrlAt) || 0) > settings.probeUrlMaxAgeMs) return ''
    if (Number(entry.probeUrlFailStreak) >= 2) return ''
    return entry.probeUrl
  }

  /**
   * 资源域只用真实资源路径；主文档根路径优先，根路径无效时第二轮再用真实路径。
   */
  const resolveTestUrl = (domain, entry, settings, round = 1) => {
    const root = buildTestUrl(domain, entry?.scope?.port)
    const probe = probeUrlFresh(entry, settings)
    if (entry?.origin === 'resource') {
      return probe ? { url: probe, kind: 'real' } : { url: '', kind: 'missing' }
    }
    if (round === 2 && probe) return { url: probe, kind: 'real' }
    if (Number(entry?.rootPathInvalidUntil) > Date.now() && probe) {
      return { url: probe, kind: 'real' }
    }
    return { url: root, kind: 'root' }
  }

  const getProxies = () => Plugins.useKernelApiStore().proxies || {}

  const isLeafProxy = (proxy) => !!proxy && !Array.isArray(proxy.all)

  const isExcludedNode = (tag) => {
    const patterns = readConfig().exclude
    for (const pattern of patterns) {
      try {
        if (new RegExp(pattern).test(tag)) return true
      } catch {
        if (tag.includes(pattern)) return true
      }
    }
    return false
  }

  const isPinIgnoredGroup = (tag) => {
    const patterns = readConfig().ignorePinGroups
    for (const pattern of patterns) {
      try {
        if (new RegExp(pattern).test(tag)) return true
      } catch {
        if (tag.includes(pattern)) return true
      }
    }
    return false
  }

  /** 信息节点（剩余流量/套餐到期等）能返回 204，必须在候选层显式排除 */
  const isInfoNode = (tag) => {
    const patterns = readConfig().infoNodePatterns
    for (const pattern of patterns) {
      try {
        if (new RegExp(pattern).test(tag)) return true
      } catch {
        if (tag.includes(pattern)) return true
      }
    }
    return false
  }

  const escapeRegExp = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')


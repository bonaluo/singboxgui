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


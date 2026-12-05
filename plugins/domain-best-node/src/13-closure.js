  // ---------------------------------------------------------------------------
  // 候选闭包
  // ---------------------------------------------------------------------------

  /** 递归展开出站组，返回其中全部可代理叶子节点 */
  const resolveClosure = (groupTag, groups) => {
    const result = []
    const seen = new Set()
    const walk = (tag) => {
      if (!tag || seen.has(tag)) return
      seen.add(tag)
      const proxy = groups[tag]
      if (!proxy) return
      if (Array.isArray(proxy.all)) {
        for (const child of proxy.all) walk(child)
        return
      }
      const type = String(proxy.type || '').toLowerCase()
      if (DAO_NON_PROXY_TYPES.has(type)) return
      result.push(tag)
    }
    walk(groupTag)
    return [...new Set(result)]
  }

  const closureCacheKey = (groupTag) => groupTag

  /** 带 30 秒缓存的闭包计算，避免每条连接都递归 */
  const closureCached = (groupTag, proxies) => {
    const key = closureCacheKey(groupTag)
    const now = Date.now()
    const cached = runtime.closureCache[key]
    if (cached && now - cached.at < 30000) return cached.tags
    const tags = resolveClosure(groupTag, proxies)
    runtime.closureCache[key] = { at: now, tags }
    return tags
  }

  const candidateTags = (groupTag, proxies) => {
    if (!groupTag) return []
    const group = proxies[groupTag]
    if (!group || !Array.isArray(group.all)) return []
    return closureCached(groupTag, proxies).filter(
      (tag) => runtime.slots[tag] !== undefined && !isExcludedNode(tag) && !isInfoNode(tag),
    )
  }

  const scopeFingerprint = (scope, candidates) => {
    const tags = candidates.slice().sort()
    return hashString([scope.kind, scope.outbound, scope.rule, ...tags].join('|'))
  }


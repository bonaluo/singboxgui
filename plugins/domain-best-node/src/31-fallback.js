  // ---------------------------------------------------------------------------
  // urltest 先行出站（未算出结果时先走规则目标闭包里的 urltest 子组）
  // ---------------------------------------------------------------------------

  const fallbackFilePath = (slot) => `${RULESET_DIR}/fb-${slot}.json`

  /** 先行规则集只保留「还没有可用映射」的域名；失效条目不会继续劫持路由 */
  const buildFallbackContent = (slot) => {
    const domains = [...new Set(runtime.fallbackDomains[slot] || [])]
      .filter((domain) => {
        const entry = state.domains[domain]
        // 新域名在 computeJob 开始前还没有 entry，需要保留先行写入
        if (!entry) return true
        if (entry.scopeInvalid) return false
        if (entry.chosen && (entry.status === 'active' || entry.status === 'provisional')) return false
        if (!['pending', 'stale', 'failed'].includes(entry.status)) return false
        return true
      })
      .sort()
    return JSON.stringify({ version: 1, rules: domains.length ? [{ domain: domains }] : [] })
  }

  const writeFallbackFile = async (slot, force) => {
    const content = buildFallbackContent(slot)
    if (!force && runtime.lastFallbackWritten[slot] === content) return true
    const path = fallbackFilePath(slot)
    const tmp = `${path}.tmp`
    try {
      await Plugins.WriteFile(tmp, content)
      await Plugins.MoveFile(tmp, path)
      runtime.lastFallbackWritten[slot] = content
      return true
    } catch (error) {
      try {
        await Plugins.WriteFile(path, content)
        runtime.lastFallbackWritten[slot] = content
        return true
      } catch (inner) {
        log('warn', `写入先行规则集 fb-${slot} 失败：${inner?.message || inner || error?.message || error}`)
        return false
      }
    }
  }

  const writeFallbackFiles = async (slots, force) => {
    await Plugins.MakeDir(RULESET_DIR).catch(() => {})
    for (const slot of slots) {
      await writeFallbackFile(slot, force)
    }
  }

  const scheduleFallbackWrite = (slots) => {
    if (runtime.disposed) return
    for (const slot of slots) runtime.fallbackWriteDirty.add(slot)
    if (runtime.fallbackWriteTimer) return
    runtime.fallbackWriteTimer = setTimeout(async () => {
      runtime.fallbackWriteTimer = 0
      const pending = [...runtime.fallbackWriteDirty]
      runtime.fallbackWriteDirty.clear()
      await writeFallbackFiles(pending, false)
    }, 300)
  }


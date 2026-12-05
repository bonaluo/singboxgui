  // ---------------------------------------------------------------------------
  // 规则集文件
  // ---------------------------------------------------------------------------

  const slotFilePath = (slot) => `${RULESET_DIR}/rs-${slot}.json`

  const buildRuleSetContent = (slot) => {
    const domains = [...new Set(runtime.slotDomains[slot] || [])]
      .filter((domain) => {
        const entry = state.domains[domain]
        if (!entry || !entry.chosen) return false
        if (entry.scopeInvalid) return false
        // 直连条目只进 rs-direct.json，绝不写进节点规则集
        if (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND) return false
        if (entry.status !== 'active' && entry.status !== 'pending' && entry.status !== 'provisional') {
          return false
        }
        return runtime.slots[entry.chosen] === slot
      })
      .sort()
    return JSON.stringify({ version: 1, rules: domains.length ? [{ domain: domains }] : [] })
  }

  const writeRuleSetFile = async (slot, force) => {
    const content = buildRuleSetContent(slot)
    if (!force && runtime.lastWritten[slot] === content) return true
    const path = slotFilePath(slot)
    const tmp = `${path}.tmp`
    try {
      await Plugins.WriteFile(tmp, content)
      await Plugins.MoveFile(tmp, path)
      runtime.lastWritten[slot] = content
      return true
    } catch (error) {
      // 原子替换失败时退回原地写入，保证内核至少能读到完整 JSON
      try {
        await Plugins.WriteFile(path, content)
        runtime.lastWritten[slot] = content
        return true
      } catch (inner) {
        log('warn', `写入规则集 rs-${slot} 失败：${inner?.message || inner || error?.message || error}`)
        return false
      }
    }
  }

  const writeRuleSetFiles = async (slots, force) => {
    await Plugins.MakeDir(RULESET_DIR).catch(() => {})
    for (const slot of slots) {
      await writeRuleSetFile(slot, force)
    }
  }

  const scheduleRuleSetWrite = (slots) => {
    if (runtime.disposed) return
    for (const slot of slots) runtime.writeDirty.add(slot)
    if (runtime.writeTimer) return
    runtime.writeTimer = setTimeout(async () => {
      runtime.writeTimer = 0
      const pending = [...runtime.writeDirty]
      runtime.writeDirty.clear()
      await writeRuleSetFiles(pending, false)
    }, 300)
  }


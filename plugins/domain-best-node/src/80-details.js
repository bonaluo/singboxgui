  // ---------------------------------------------------------------------------
  // 调试详情
  // ---------------------------------------------------------------------------

  const escapeCell = (value) => String(value ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')

  const renderEntryMarkdown = (entry) => {
    if (!entry) return '没有找到该域名的记录'
    const lines = []
    lines.push(`### 基本信息`)
    lines.push(`- 域名：\`${entry.domain}\``)
    lines.push(`- 状态：${DAO_ENTRY_STATUS_TEXT[entry.status] || entry.status}${entry.refreshing ? '（刷新中）' : ''}`)
    lines.push(`- 路由模式：${DAO_ROUTE_MODE_TEXT[entry.mode] || DAO_ROUTE_MODE_TEXT.proxy}`)
    lines.push(`- 最优类型：${DAO_METRIC_TEXT[entry.metric] || entry.metric}`)
    lines.push(`- 测试地址：\`${entry.testUrl || '-'}\``)
    lines.push(
      `- 来源：${entry.origin === 'resource' ? '资源域' : entry.origin === 'main' ? '主文档' : '未标注'} · 探测方式：${
        entry.testUrlKind === 'real'
          ? '真实资源路径'
          : entry.testUrlKind === 'missing'
            ? '缺少真实资源 URL'
            : '根路径'
      }`,
    )
    lines.push(
      `- 缓存：${entry.updatedAt ? new Date(entry.updatedAt).toLocaleString() : '-'} → ${entry.expiresAt ? new Date(entry.expiresAt).toLocaleString() : '-'}`,
    )
    lines.push(
      `- 选中出站：${
        entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND
          ? 'direct（直连）'
          : entry.chosen || '未固定'
      }`,
    )
    if (entry.lastChosen && entry.lastChosen !== entry.chosen) lines.push(`- 上轮节点：${entry.lastChosen}`)
    if (entry.directEvidence) {
      const d = entry.directEvidence
      lines.push(
        `- 直连证据：HTTP ${d.status || '-'} · TTFB ${d.ttfbMs ?? '-'}ms · ${d.reason || '-'} · 有效至 ${d.expiresAt ? new Date(d.expiresAt).toLocaleString() : '-'}`,
      )
    }
    const realExp = state.experience[entry.domain]
    const override = state.overrides[entry.domain]
    if (realExp) {
      lines.push(
        `- 实际体验：TTFB ${realExp.ttfbMs ?? '-'}ms · 加载 ${realExp.loadMs ?? '-'}ms · DCL ${realExp.dclMs ?? '-'}ms · 资源 ${realExp.resourceCount ?? '-'} 个/${realExp.resourceBytes ?? '-'}B · 路由 ${realExp.route || '-'} · ${realExp.at ? new Date(realExp.at).toLocaleString() : '-'}`,
      )
    }
    if (override) {
      lines.push(`- 手动覆盖：${override === 'direct' ? '强制直连' : '强制代理'}（浏览器菜单）`)
    }
    if (Number(realExp?.blockDirectUntil) > Date.now()) {
      lines.push(
        `- 直连暂停至：${new Date(realExp.blockDirectUntil).toLocaleString()}（实际体验慢，可在浏览器菜单强制直连）`,
      )
    }
    if (entry.unavailableReason) {
      lines.push(
        `- 无可行节点原因：${DAO_EMPTY_REASON_TEXT[entry.unavailableReason] || entry.unavailableReason}`,
      )
    }
    if (entry.verification) {
      const v = entry.verification
      lines.push(
        `- 选择证据：${v.class || '-'} / ${v.source || '-'} / 置信度 ${v.confidence || '-'} / 有效至 ${v.expiresAt ? new Date(v.expiresAt).toLocaleString() : '-'}`,
      )
    }
    const availability = entry.availability || {}
    if (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND) {
      lines.push(
        `- 可用性：直连探测通过（HTTP ${entry.directEvidence?.status || '-'}，TTFB ${entry.directEvidence?.ttfbMs ?? '-'}ms），不参与代理节点候选与测速`,
      )
    } else {
      lines.push(
        `- 可用性：ok ${availability.ok || 0} · blocked ${availability.blocked || 0} · ambiguous ${availability.ambiguous || 0} · auth ${availability.auth_required || 0} · 404 ${availability.not_found || 0} · 路径无效 ${availability.probe_path_invalid || 0} · 5xx ${availability.server_error || 0} · 网络 ${availability.network_error || 0} · 未知 ${availability.unknown || 0}`,
      )
      lines.push(`- 可行节点（${entry.feasible?.length || 0}）：${(entry.feasible || []).slice(0, 60).map((item) => (typeof item === 'string' ? item : item?.node)).filter(Boolean).join('、') || '-'}`)
    }
    const realTtfb = entry.realTtfb?.[entry.chosen]
    if (realTtfb) {
      lines.push(
        `- 真实 TTFB：${realTtfb.p50Ms}ms（${realTtfb.n || 1} 次，${realTtfb.host || '-'}）`,
      )
    }
    if (entry.score !== null && entry.score !== undefined) lines.push(`- 评分：${Number(entry.score).toFixed(2)}`)
    if (entry.reason) lines.push(`- 备注：${entry.reason}`)
    lines.push(`- 缓存指纹：\`${entry.fingerprint || '-'}\``)
    const scope = entry.scope || {}
    lines.push('')
    lines.push(`### 原链路（插件介入前）`)
    lines.push(`- 类型：${scope.kind === 'final' ? '默认兜底 route.final' : '路由规则'}`)
    lines.push(`- 命中规则：\`${escapeCell(scope.rule || '-')}\``)
    lines.push(`- 规则目标出站组：${scope.outbound || '-'}`)
    lines.push(`- 实际链路：${(scope.chains || []).join(' → ') || '-'}`)
    lines.push(`- 端口/协议：${scope.port || '-'} / ${scope.network || '-'}`)
    lines.push(`- 候选闭包（${entry.candidates?.length || 0}）：${(entry.candidates || []).slice(0, 60).join('、') || '-'}`)
    const mapped = Object.values(runtime.slotDomains).some(
      (list) => Array.isArray(list) && list.includes(entry.domain),
    )
    const directMapped = runtime.directDomains.includes(entry.domain)
    const fallbackMapped = Object.values(runtime.fallbackDomains).some(
      (list) => Array.isArray(list) && list.includes(entry.domain),
    )
    const expired = !!entry.expiresAt && Date.now() >= entry.expiresAt
    lines.push(
      `- 映射状态：${
        directMapped
          ? expired
            ? '已写入（直连，软 TTL 已过期，沿用直连）'
            : '已写入（直连）'
          : mapped
          ? entry.status === 'provisional'
            ? '已写入（临时沿用上次节点，后台刷新中）'
            : expired
              ? '已写入（软 TTL 已过期，沿用旧节点）'
              : '已写入'
          : fallbackMapped
            ? `未写入（先行路由 → ${entry.fallbackTag || 'urltest 组'}）`
            : entry.chosen
              ? '未写入'
              : '未写入（无可行节点）'
      }`,
    )
    if (entry.provisionalUntil) {
      lines.push(`- 临时映射宽限至：${new Date(entry.provisionalUntil).toLocaleString()}`)
    }
    if (entry.fallbackTag) lines.push(`- 先行出站：${entry.fallbackTag}`)
    if (entry.scopeInvalid) lines.push('- 链路信息：路由规则已变化，等待重新分析')
    lines.push(`- 最近命中映射：${entry.appliedAt ? new Date(entry.appliedAt).toLocaleString() : '未观察到'}`)
    if (entry.observedNode) lines.push(`- 当前实际节点：${entry.observedNode}`)
    if (entry.lastRoute) {
      lines.push(
        `- 最近实际连接：${entry.lastRoute.chain || '-'}（${entry.lastRoute.network || '-'} · ${entry.lastRoute.rule || '-'} · ${
          entry.lastRoute.at ? new Date(entry.lastRoute.at).toLocaleString() : '-'
        }）`,
      )
    }
    lines.push('')
    lines.push(`### 候选与结果（${entry.results?.length || 0}）`)
    if (entry.results?.length) {
      lines.push('| 节点 | 分类 | 置信度 | 来源 | 延迟(ms) | 速度(KB/s) | 下载(字节) | 状态 | TTFB(ms) | 样本 | 错误 |')
      lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
      for (const item of entry.results) {
        const failureClass =
          item.failureClass ||
          (Number(item.status) === 200 || Number(item.status) === 206 ? 'ok' : 'unknown')
        lines.push(
          `| ${escapeCell(item.node)} | ${failureClass} | ${item.confidence || '-'} | ${item.source || '-'} | ${item.delay ?? '-'} | ${item.speedKbps ? Number(item.speedKbps).toFixed(1) : '-'} | ${item.bytes || '-'} | ${item.status || '-'} | ${item.ttfbMs ?? '-'} | ${item.samples || '-'} | ${escapeCell(item.error || item.reason || '')} |`,
        )
      }
    } else {
      lines.push('暂无结果')
    }
    return lines.join('\n')
  }


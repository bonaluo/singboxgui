  // ---------------------------------------------------------------------------
  // UI
  // ---------------------------------------------------------------------------

  const createDashboard = () => {
    const component = {
      template: `
      <div style="display:flex;flex-direction:column;gap:8px;height:100%;overflow:auto;padding:4px;">
        <Card title="运行状态">
          <template #extra>
            <Button size="small" @click="refresh">刷新</Button>
            <Button size="small" type="primary" :disabled="!coreRunning" @click="restartCore">重启内核</Button>
          </template>
          <div style="display:flex;align-items:center;gap:12px;padding:14px 14px 4px;">
            <span
              :style="{
                width: '9px',
                height: '9px',
                borderRadius: '50%',
                flex: 'none',
                background: paused ? '#8c8c8c' : '#52c41a',
                boxShadow: paused ? 'none' : '0 0 0 4px rgba(82,196,26,.16)',
              }"
            ></span>
            <div style="flex:1;min-width:0;">
              <div style="font-size:15px;font-weight:600;line-height:1.3;">{{ paused ? '监控已停止' : '监控运行中' }}</div>
              <div style="font-size:12px;opacity:.6;margin-top:2px;">
                {{ paused ? '当前不应用分流规则' : injected ? '分流规则已注入，按域名路由生效' : '监控已启动，规则尚未注入' }}
              </div>
            </div>
          </div>
          <div style="padding:10px 14px 14px;">
            <div style="font-size:12px;opacity:.55;margin:0 0 8px;">路由</div>
            <div style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px 14px;">
              <div><div style="font-size:12px;opacity:.6;">最优类型</div><div style="font-size:14px;font-weight:600;margin-top:2px;">{{ metricText }}</div></div>
              <div><div style="font-size:12px;opacity:.6;">注入方式</div><div style="font-size:14px;font-weight:600;margin-top:2px;">{{ ruleSetText }}</div></div>
              <div><div style="font-size:12px;opacity:.6;">测速入口</div><div style="font-size:14px;font-weight:600;margin-top:2px;">{{ testText }}</div></div>
              <div><div style="font-size:12px;opacity:.6;">缓存 TTL</div><div style="font-size:14px;font-weight:600;margin-top:2px;">{{ ttlText }}</div></div>
            </div>
            <div style="font-size:12px;opacity:.55;margin:14px 0 8px;">缓存与直连</div>
            <div style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px 14px;">
              <div><div style="font-size:12px;opacity:.6;">缓存域名</div><div style="font-size:14px;font-weight:600;margin-top:2px;">{{ domainCount }}</div></div>
              <div><div style="font-size:12px;opacity:.6;">直连域名</div><div style="font-size:14px;font-weight:600;margin-top:2px;">{{ directCount }}</div></div>
              <div><div style="font-size:12px;opacity:.6;">直连缓存</div><div style="font-size:14px;font-weight:600;margin-top:2px;">{{ directTtlText }}</div></div>
              <div><div style="font-size:12px;opacity:.6;">临时映射宽限</div><div style="font-size:14px;font-weight:600;margin-top:2px;">{{ provisionalText }}</div></div>
            </div>
            <div style="font-size:12px;opacity:.55;margin:14px 0 8px;">运行</div>
            <div style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px 14px;">
              <div><div style="font-size:12px;opacity:.6;">跟随启动</div><div style="font-size:14px;font-weight:600;margin-top:2px;">{{ autoStartupText }}</div></div>
              <div><div style="font-size:12px;opacity:.6;">体验上报</div><div style="font-size:14px;font-weight:600;margin-top:2px;">{{ experienceText }}</div></div>
              <div><div style="font-size:12px;opacity:.6;">节点健康</div><div style="font-size:14px;font-weight:600;margin-top:2px;">{{ healthText }}</div></div>
              <div><div style="font-size:12px;opacity:.6;">队列 / 进行中</div><div style="font-size:14px;font-weight:600;margin-top:2px;">{{ queueText }}</div></div>
            </div>
          </div>
          <div v-if="!paused && !injected && coreRunning" style="margin:0 14px 12px;padding:8px 10px;border-radius:6px;background:rgba(255,170,0,.12);color:#d48806;">
            监控已启动，但当前内核尚未注入分流规则，请点击右上角「重启内核」应用。
          </div>
          <div v-if="paused && coreRunning" style="margin:0 14px 12px;padding:8px 10px;border-radius:6px;background:rgba(128,128,128,.12);opacity:.8;">
            插件已停止，当前不应用分流规则。点击「启动」恢复运行（如需注入会提示重启内核）。
          </div>
          <div v-if="injectionError" style="margin:0 14px 12px;color:#d4380d;">最近一次注入错误：{{ injectionError }}</div>
        </Card>

        <Card title="域名缓存">
          <template #extra>
            <Input v-model="keyword" size="small" placeholder="搜索域名" style="width:220px" clearable />
            <Button size="small" @click="recomputeAll">重新计算</Button>
            <Button size="small" @click="clearCache">清空缓存</Button>
          </template>
          <div style="display:flex;align-items:baseline;gap:14px;padding:12px 14px 0;font-size:12px;opacity:.65;">
            <span>共 <b>{{ totalRows }}</b> 个域名</span>
            <span>直连 {{ directCount }}</span>
            <span>代理 {{ proxyCount }}</span>
          </div>
          <Table :columns="columns" :data-source="rows" style="max-height:42vh;" />
          <div style="padding:10px 14px 0;font-size:12px;opacity:.6;line-height:1.7;">
            映射：✅ 已写入 · 🔗 直连 · ⚠️ 临时沿用或已过期 · ↗️ 先行走 urltest · ⏳ 未写入。点击「详情」查看完整探测证据与命中规则。
          </div>
          <div style="padding:4px 14px 12px;font-size:12px;opacity:.6;line-height:1.7;">
            直连域名通过本机探测（任意 HTTP 响应，含 401/403）后写入 rs-direct 规则集；实际体验由浏览器扩展上报，直连过慢会自动转代理。宽度不足时表格可横向滚动。
          </div>
          <div v-if="!rows.length" style="padding:28px;text-align:center;opacity:.5;">暂无缓存域名，打开网页产生连接后会自动计算</div>
          <div v-if="totalRows > rows.length" style="padding:8px;text-align:center;opacity:.5;">仅显示最近 {{ rows.length }} / {{ totalRows }} 条，请用搜索缩小范围</div>
        </Card>

        <Card title="策略组选择">
          <template #extra>
            <span style="opacity:.6;font-size:12px;">候选范围 = 规则目标出站组的递归闭包</span>
          </template>
          <Table :columns="groupColumns" :data-source="groups" />
          <div style="padding:10px 14px 12px;font-size:12px;opacity:.6;line-height:1.7;">
            <div>固定判定：<b>手动固定</b> = Selector 选中具体节点且非默认项，按策略跳过该组域名；<b>自动</b> = 指向默认项/子组，从组内挑最优；<b>自动测速</b> = URLTest 组由 sing-box 自动选节点。</div>
            <div>管控域名按「规则目标出站组」统计；插件按域名直接指定节点，<b>不修改策略组自身的当前选择</b>。</div>
          </div>
        </Card>

        <Card title="调试日志">
          <template #extra>
            <Button size="small" @click="clearLogs">清空日志</Button>
          </template>
          <div style="height:260px;overflow:auto;font-family:monospace;font-size:12px;padding:8px;line-height:1.7;">
            <div v-for="(item, index) in visibleLogs" :key="index" :style="{ color: levelColor(item.level) }">
              [{{ timeText(item.time) }}] {{ item.message }}
            </div>
            <div v-if="!visibleLogs.length" style="opacity:.5;">暂无日志</div>
          </div>
        </Card>
      </div>`,
      setup() {
        const keyword = ref('')
        const tick = ref(0)
        let timer = 0

        onMounted(() => {
          timer = setInterval(() => {
            tick.value++
          }, 1000)
        })
        onUnmounted(() => {
          if (timer) clearInterval(timer)
        })

        const statusText = (status) => {
          const map = {
            active: '缓存有效',
            direct: '直连',
            refreshing: '刷新中',
            provisional: '临时沿用上次节点',
            expired: '已过期（沿用）',
            stale: '已过期',
            pending: '计算中',
            failed: '失败',
            unavailable: '无可行节点',
            no_sample: '无可评分节点',
            path_invalid: '探测路径无效',
            invalid: '已失效',
          }
          return map[status] || status
        }

        const columns = [
          { title: '域名', key: 'domain', minWidth: '200px' },
          {
            title: '状态',
            key: 'status',
            align: 'center',
            customRender: ({ value }) => {
              const color =
                value === 'active' || value === 'direct'
                  ? 'green'
                  : value === 'expired' || value === 'no_sample' || value === 'path_invalid' || value === 'provisional'
                    ? 'orange'
                    : value === 'refreshing' || value === 'pending'
                      ? 'blue'
                      : value === 'failed' || value === 'unavailable'
                        ? 'red'
                        : 'default'
              return h(resolveComponent('Tag'), { color }, () => statusText(value))
            },
          },
          {
            title: '映射',
            key: 'applied',
            align: 'center',
            customRender: ({ value }) => value || '⏳',
          },
          { title: '最优节点', key: 'chosen', minWidth: '170px' },
          { title: '实际体验', key: 'experience', minWidth: '130px' },
          { title: '延迟(ms)', key: 'delay', align: 'right' },
          { title: '速度(KB/s)', key: 'speed', align: 'right' },
          {
            title: '过期时间',
            key: 'expiresAt',
            align: 'right',
            customRender: ({ value }) => (value ? Plugins.formatRelativeTime(value) : '-'),
          },
          {
            title: '操作',
            key: 'action',
            align: 'center',
            customRender: ({ record }) =>
              h(resolveComponent('Button'), { size: 'small', type: 'text', onClick: () => showDetail(record.domain) }, () => '详情'),
          },
        ]

        const rows = computed(() => {
          tick.value
          const text = keyword.value.trim().toLowerCase()
          const pausedNow = state.paused
          const now = Date.now()
          const mappedDomains = new Set()
          for (const list of Object.values(runtime.slotDomains)) {
            if (Array.isArray(list)) for (const domain of list) mappedDomains.add(domain)
          }
          const fallbackMappedDomains = new Set()
          for (const list of Object.values(runtime.fallbackDomains)) {
            if (Array.isArray(list)) for (const domain of list) fallbackMappedDomains.add(domain)
          }
          const directMappedDomains = new Set(Array.isArray(runtime.directDomains) ? runtime.directDomains : [])
          const list = Object.values(state.domains)
            .filter((entry) => entry && entry.domain && (!text || entry.domain.includes(text)))
            .sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0))
          return list.slice(0, 300).map((entry) => {
            const chosenRow = (entry.results || []).find((item) => item.node === entry.chosen)
            const feasibleItem = (entry.feasible || []).find((item) =>
              (typeof item === 'string' ? item : item?.node) === entry.chosen,
            )
            const chosenDelay =
              (typeof feasibleItem === 'object' ? feasibleItem?.delay : null) ?? chosenRow?.delay
            const chosenSpeed =
              (typeof feasibleItem === 'object' ? feasibleItem?.speedKbps : null) ?? chosenRow?.speedKbps
            const expired = !!entry.expiresAt && now >= entry.expiresAt
            const directEntry = entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND
            const directActive = directEntry && entry.status === 'active'
            const directMapped = directMappedDomains.has(entry.domain)
            const realExp = state.experience[entry.domain]
            const mapped = mappedDomains.has(entry.domain)
            const fallbackMapped = fallbackMappedDomains.has(entry.domain)
            const status = entry.refreshing
              ? 'refreshing'
              : directActive
                ? expired
                  ? 'expired'
                  : 'direct'
                : entry.status === 'unavailable' && entry.unavailableReason === 'probe-path-invalid'
                  ? 'path_invalid'
                  : entry.status === 'unavailable' && entry.unavailableReason === 'no-valid-sample'
                    ? 'no_sample'
                    : entry.status === 'active' && expired
                    ? mapped
                      ? 'expired'
                      : 'stale'
                    : entry.status
            return {
              id: entry.domain,
              domain: entry.domain,
              status,
              metric: directEntry ? '-' : entry.metric,
              availability: directActive
                ? '直连'
                : `${Number(entry.availability?.ok) || 0}/${entry.candidates?.length || 0}`,
              experience: realExp
                ? `${realExp.ttfbMs ?? '-'} / ${realExp.loadMs ?? '-'}${realExp.route === 'direct' ? ' · 直连' : realExp.route === 'proxy' ? ' · 代理' : ''}`
                : '-',
              chosen: directActive ? '直连' : entry.chosen || '未固定',
              delay: directActive ? entry.directEvidence?.ttfbMs ?? '-' : chosenDelay ?? '-',
              speed: directEntry ? '-' : chosenSpeed ? Number(chosenSpeed).toFixed(1) : '-',
              score:
                directEntry
                  ? '-'
                  : entry.score !== null && entry.score !== undefined
                    ? Number(entry.score).toFixed(1)
                    : '-',
              outbound: entry.scope?.outbound || '-',
              candidates: directEntry ? '-' : entry.candidates?.length || 0,
              rule: entry.scope?.rule || '-',
              expiresAt: entry.expiresAt,
              applied: pausedNow
                ? '暂停'
                : directMapped
                  ? expired
                    ? '⚠️'
                    : '🔗'
                  : mapped
                    ? entry.status === 'provisional' || expired
                      ? '⚠️'
                      : '✅'
                    : fallbackMapped
                      ? '↗️'
                      : '⏳',
            }
          })
        })

        const totalRows = computed(() => {
          tick.value
          return Object.keys(state.domains).length
        })

        const visibleLogs = computed(() => state.logs.slice(0, 300))

        const groups = computed(() => {
          tick.value
          const proxies = getProxies()
          const entries = Object.values(state.domains)
          return Object.values(proxies)
            .filter((proxy) => proxy && Array.isArray(proxy.all))
            .map((proxy) => {
              const type = String(proxy.type || '')
              const isSelector = type.toLowerCase() === 'selector'
              const now = proxy.now || ''
              const first = proxy.all[0] || ''
              const nowProxy = proxies[now]
              const nowIsLeaf = !!nowProxy && !Array.isArray(nowProxy.all)
              const manuallyPinned = isSelector && now !== first && nowIsLeaf
              const closure = resolveClosure(proxy.name, proxies)
              const healthChecked = closure.filter((tag) => state.nodeHealth[tag]).length
              const healthOk = closure.filter((tag) => state.nodeHealth[tag]?.ok).length
              let cached = 0
              let active = 0
              for (const entry of entries) {
                if (!entry || entry.scope?.outbound !== proxy.name) continue
                // 直连条目不再由该策略组管控，单独计入「直连域名」
                if (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND) continue
                if (entry.status === 'active' || entry.status === 'pending' || entry.status === 'provisional') cached++
                if (entry.status === 'active' || entry.status === 'provisional') active++
              }
              return {
                id: proxy.name,
                name: proxy.name,
                type: type || 'Group',
                now,
                default: isSelector ? first : '-',
                state: isSelector ? (manuallyPinned ? '手动固定' : '自动') : '自动测速',
                candidates: closure.length,
                health: healthChecked ? `${healthOk}/${healthChecked}` : '-',
                managed: cached ? `${active}/${cached}` : '0',
              }
            })
            .sort((a, b) => (a.name > b.name ? 1 : -1))
        })

        const groupColumns = [
          { title: '策略组', key: 'name', minWidth: '160px' },
          { title: '类型', key: 'type', align: 'center' },
          { title: '当前选择', key: 'now', minWidth: '160px' },
          { title: '默认项', key: 'default', minWidth: '160px' },
          {
            title: '固定判定',
            key: 'state',
            align: 'center',
            customRender: ({ value }) =>
              h(
                resolveComponent('Tag'),
                {
                  color: value === '手动固定' ? 'orange' : value === '自动测速' ? 'blue' : 'green',
                },
                () => value,
              ),
          },
          { title: '闭包节点', key: 'candidates', align: 'right' },
          { title: '健康通过', key: 'health', align: 'right' },
          { title: '管控域名（生效/缓存）', key: 'managed', align: 'right' },
        ]

        const levelColor = (level) => {
          if (level === 'error') return '#d4380d'
          if (level === 'warn') return '#d48806'
          if (level === 'debug') return '#888'
          return 'inherit'
        }

        const timeText = (time) => {
          const date = new Date(time)
          return date.toLocaleTimeString()
        }

        const showDetail = (domain) => {
          const entry = state.domains[domain]
          Plugins.alert(domain, renderEntryMarkdown(entry), { type: 'markdown' })
        }

        const refresh = () => {
          tick.value++
        }

        const restartCore = async () => {
          await RestartCore()
        }

        const recomputeAll = async () => {
          await RecomputeAll()
        }

        const clearCache = async () => {
          await ClearCache()
        }

        const clearLogs = async () => {
          state.logs.splice(0, state.logs.length)
          await saveState()
        }

        return {
          keyword,
          columns,
          rows,
          totalRows,
          visibleLogs,
          groups,
          groupColumns,
          levelColor,
          timeText,
          refresh,
          restartCore,
          recomputeAll,
          clearCache,
          clearLogs,
          showDetail,
          paused: computed(() => (tick.value, state.paused)),
          autoStartupText: computed(() => (tick.value, readConfig().autoStartup ? '开' : '关')),
          injected: computed(() => (tick.value, runtime.injected)),
          coreRunning: computed(() => (tick.value, Plugins.useKernelApiStore().running)),
          metricText: computed(() => (tick.value, DAO_METRIC_TEXT[readConfig().metric])),
          ttlText: computed(() => (tick.value, Math.round(readConfig().ttlMs / 60000) + ' 分钟')),
          provisionalText: computed(
            () =>
              (tick.value,
              readConfig().provisionalTtlMs
                ? Math.round(readConfig().provisionalTtlMs / 60000) + ' 分钟'
                : '关闭'),
          ),
          ruleSetText: computed(() => {
            tick.value
            const nodeCount = Object.keys(runtime.slotNodes).length
            const fbCount = Object.keys(runtime.fallbackNodes).length
            const directCount = runtime.directInjected ? 1 : 0
            return `${nodeCount} 个本地规则集${fbCount ? ` + ${fbCount} 个先行规则集` : ''}${directCount ? ' + 1 个直连规则集' : ''}`
          }),
          testText: computed(() => (tick.value, runtime.testPort ? '127.0.0.1:' + runtime.testPort : '-')),
          domainCount: computed(() => (tick.value, Object.keys(state.domains).length)),
          directCount: computed(
            () =>
              (tick.value,
              Object.values(state.domains).filter(
                (entry) => entry && (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND),
              ).length),
          ),
          proxyCount: computed(
            () =>
              (tick.value,
              Object.values(state.domains).filter(
                (entry) => entry && entry.mode !== 'direct' && entry.chosen !== DAO_DIRECT_OUTBOUND,
              ).length),
          ),
          directTtlText: computed(
            () => (tick.value, Math.round(readConfig().directTtlMs / 60000) + ' 分钟'),
          ),
          experienceText: computed(() => {
            tick.value
            const settings = readConfig()
            if (!settings.experienceEnabled) return '已关闭'
            return `${runtime.experiencePort ? '127.0.0.1:' + runtime.experiencePort : '未启动'} · ${Object.keys(state.experience).length} 个域名`
          }),
          queueText: computed(() => (tick.value, runtime.queue.length + ' / ' + runtime.inflight.size)),
          healthText: computed(() => {
            tick.value
            const values = Object.values(state.nodeHealth)
            return `${values.filter((item) => item?.ok).length} / ${values.length}`
          }),
          injectionError: computed(() => (tick.value, runtime.lastInjectionError)),
        }
      },
    }

    return Plugins.modal(
      {
        title: Plugin.name,
        maskClosable: true,
        submit: false,
        width: '90',
        height: '90',
        cancelText: '关闭',
      },
      {
        default: () => h(component),
      },
    )
  }


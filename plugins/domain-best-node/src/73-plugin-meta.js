  /** 读取插件列表中的实时条目；不经过元数据 Proxy，避免命中其 1 秒对象缓存 */
  const findLivePluginEntry = () => {
    try {
      const store = Plugins.usePluginsStore?.()
      const list = store?.plugins
      if (!Array.isArray(list)) return null
      return list.find((item) => item && item.id === Plugin.id) || null
    } catch {
      return null
    }
  }

  /**
   * GUI 的「更新全部 / 重新加载」会先置 updating=true，再把插件快照写进内部缓存；
   * 之后插件自己写 Plugin.status 时，元数据 Proxy 会用这份快照替换插件列表项，
   * 使 updating 永远为 true，更新按钮一直转圈。这里用干净的条目覆盖列表与缓存。
   *
   * 必须原地修改并传回同一个实时条目，不能 deepClone 后替换：GUI 的「运行」按钮
   * 与插件菜单会在调用钩子前于同一条目上置 running=true，并在钩子返回后对同一
   * 引用写 running=false。一旦条目被替换，复位会落在已移出数组的旧对象上，新条目
   * 一直保留 running=true，运行按钮永久转圈。
   */
  const healPluginEntry = async () => {
    try {
      const store = Plugins.usePluginsStore?.()
      const raw = findLivePluginEntry()
      if (!raw || typeof store?.updatePluginState !== 'function') return
      raw.updating = false
      await store.updatePluginState(Plugin.id, raw)
    } catch {}
  }

  /**
   * 元数据 Proxy 的 getPlugin() 有 1 秒对象缓存，直接写 Plugin.status 可能把更新前
   * 的旧快照（含 updating=true、旧版本号）写回插件列表。状态写入统一走 store：
   * 取列表中的实时条目，原地改 status（保留对象身份）后交回 store 持久化。
   * 找到实时条目后即使保存失败也不回退到元数据 Proxy，避免旧快照再次替换条目。
   */
  const writePluginStatus = async (value) => {
    try {
      const store = Plugins.usePluginsStore?.()
      const raw = findLivePluginEntry()
      if (raw && typeof store?.updatePluginState === 'function') {
        raw.status = value
        raw.updating = false
        try {
          await store.updatePluginState(Plugin.id, raw)
        } catch (error) {
          console.warn(`[${Plugin.name}]`, '保存插件状态失败；已保留实时条目，不回退到元数据 Proxy', error)
        }
        return
      }
    } catch {}
    try {
      Plugin.status = value
    } catch {}
  }

  /** 读取实时状态；同样避开 Proxy 缓存返回的旧值 */
  const readPluginStatus = () => {
    const raw = findLivePluginEntry()
    if (raw && typeof raw.status === 'number') return raw.status
    try {
      return Plugin.status
    } catch {
      return 1
    }
  }

  /** 幂等地恢复长驻运行时：连接监听、周期检查，并清理 GUI 可能残留的更新标记 */
  const ensureRuntime = async () => {
    ensureConnectionsHandler()
    startSweepTimer()
    startExperienceWatchdog()
    await healPluginEntry()
    await ensureExperienceServer().catch(() => {})
  }

  /**
   * 确保运行时映射可用；不可用时返回 false，调用方应中止而非入队，
   * 而不是让计算任务把「没有候选」当成真实结果清空缓存与映射。
   */
  const ensureRuntimeReady = async () => {
    await ensureRuntime()
    if (hasRuntimeMapping()) return true
    try {
      const kernel = Plugins.useKernelApiStore()
      if (kernel.running && (await reconstructRuntimeFromConfig())) return true
    } catch {}
    return false
  }

  /** 客户端退出时可能用内存中的旧元数据回写 plugins.yaml，这里自愈配置项与版本号 */
  const ensurePluginMetadata = async () => {
    try {
      const store = Plugins.usePluginsStore?.()
      const list = store?.plugins
      if (!Array.isArray(list)) return
      const raw = list.find((item) => item && item.id === Plugin.id)
      if (!raw) return
      const next = Plugins.deepClone(raw)
      // 顺手清掉「更新全部」可能留下的转圈标记，避免元数据自愈把它写回去
      next.updating = false
      const configuration = Array.isArray(next.configuration) ? next.configuration : []
      const obsolete = new Set(['ServerPort', 'RuleSetInterval', 'QualityWorkers'])
      next.configuration = configuration.filter((item) => item && !obsolete.has(item.key))
      const ensureItem = (item) => {
        if (!next.configuration.some((existing) => existing && existing.key === item.key)) {
          next.configuration.push(item)
        }
      }
      ensureItem({
        id: 'ID_dbn_metric',
        title: '最优节点类型',
        description:
          '先判定站点可用性，再在可行节点内排序：延迟只按可达延迟；下载质量按真实吞吐；综合评分按吞吐与延迟加权。默认综合评分。切换后按已有可用性证据重选或重新测试。',
        key: 'MetricType',
        component: 'Radio',
        value: 'Balanced',
        options: ['延迟,Latency', '下载质量,Quality', '综合评分,Balanced'],
      })
      ensureItem({
        id: 'ID_dbn_autostart',
        title: '跟随 GUI 自动启动',
        description: '开启后每次启动 GUI 时自动开始域名监控；默认关闭。停止状态下不注入分流规则。',
        key: 'AutoStartup',
        component: 'Switch',
        value: false,
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_qpre',
        title: '质量模式优先测速数量',
        description:
          '可用性探测通过后，优先对延迟最低的 N 个可行节点做串行下载测速，默认 6；其余可行节点按轮转补测。0 表示对全部可行节点测速。',
        key: 'QualityPreFilterMax',
        component: 'Input',
        value: '6',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_infonode',
        title: '信息节点关键词/正则',
        description:
          '命中这些关键词或正则的节点在候选层直接排除，避免「剩余流量/套餐到期/距离下次重置」等节点参与测速。默认排除四项；清空后不排除任何信息节点。',
        key: 'InfoNodePattern',
        component: 'InputList',
        value: DAO_INFO_NODE_DEFAULT.slice(),
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_provisional',
        title: '临时映射宽限（分钟）',
        description:
          '选中节点的可用性证据 15 分钟后过期。宽限期内仍沿用上次选中的节点（首次访问不再回退到原路由），后台重算完成后再切换或撤销；0 = 关闭。默认 1440（24 小时），从证据过期时刻起算。',
        key: 'ProvisionalTTL',
        component: 'Input',
        value: '1440',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_urlfallback',
        title: 'urltest 先行出站',
        description:
          '域名尚未算出结果时，先路由到原规则目标闭包里的第一个 urltest 子组（如「🎈 自动选择」）。只对已发现域名的后续连接生效；全新域名的第一条连接无法改道。修改后需重启内核。',
        key: 'UrltestFallback',
        component: 'Switch',
        value: true,
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_directfirst',
        title: '直连优先（国内可直连域名）',
        description:
          '先探测域名能否从本机直连（收到任意 HTTP 响应即算可直连，含 401/403；407/超时/连接重置除外），可直连就写直连映射并跳过代理节点测速。默认开启；修改后需重启内核注入直连测速用户名与直连规则。',
        key: 'DirectFirst',
        component: 'Switch',
        value: true,
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_directttl',
        title: '直连缓存时间（分钟）',
        description:
          '直连判定结果的缓存周期，默认 1440（24 小时），到期后台重新探测，期间继续沿用直连映射。直连通常比代理节点稳定，建议设置得比普通缓存时间更长。',
        key: 'DirectCacheTTL',
        component: 'Input',
        value: '1440',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_experience',
        title: '实际体验上报（浏览器扩展）',
        description:
          '开启后插件在本机启动 127.0.0.1 的 HTTP 服务，供 Chrome 扩展上报页面真实加载耗时；直连体验过慢会自动暂停直连并转代理，也可在扩展弹窗里手动强制直连/代理。默认开启。',
        key: 'ExperienceEnabled',
        component: 'Switch',
        value: true,
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_experienceport',
        title: '体验上报端口',
        description:
          '实际体验上报 HTTP 服务的起始端口，默认 20125；被占用时自动向后尝试 10 个端口。Chrome 扩展会按同一范围自动发现端口。',
        key: 'ExperiencePort',
        component: 'Input',
        value: '20125',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_experienceslow',
        title: '实际体验慢阈值（毫秒）',
        description:
          '直连页面 TTFB 超过该值（或加载耗时超过 3 倍）即认为实际体验慢，暂停直连并转代理。默认 800ms；可在浏览器菜单里强制直连覆盖。',
        key: 'ExperienceSlowMs',
        component: 'Input',
        value: '800',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_experienceblock',
        title: '直连暂停时长（分钟）',
        description:
          '实际体验慢后暂停直连的时长，默认 360（6 小时）；到期后允许重新尝试直连。浏览器菜单强制代理/直连不受该时长限制。',
        key: 'ExperienceBlockMinutes',
        component: 'Input',
        value: '360',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_realevidence',
        title: '真实体验作为可用性证据',
        description:
          '把扩展通过 webRequest 采集到的真实页面/资源 2xx、403、网络失败写成 extension_real 证据。只接受域名级共识，单条资源 4xx 不会写入。默认开启。',
        key: 'ExperienceRealEvidence',
        component: 'Switch',
        value: true,
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_expweight',
        title: '真实 TTFB 评分权重（%）',
        description:
          '真实 TTFB 作为独立评分项的权重，默认 25，范围 0–60；0 表示关闭。真实样本只影响排序，不改变可用性判定。',
        key: 'ExperienceWeight',
        component: 'Input',
        value: '25',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_realpath',
        title: '使用真实资源路径复测',
        description:
          '用扩展上报的真实资源 URL 作为探测目标；资源域没有真实路径时跳过探测并保留旧映射，避免根路径 400/404 造成「无可行节点」误判。默认开启。',
        key: 'RealPathProbe',
        component: 'Switch',
        value: true,
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_resourcedomains',
        title: '纳管页面资源域',
        description:
          '把本页真实加载的资源域（如 CDN、图片域）逐步纳入节点选择。所有域名先记录体验，entry 创建受每小时/每页预算限制。默认开启。',
        key: 'ResourceDomains',
        component: 'Switch',
        value: true,
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_resdomainmax',
        title: '资源域条目上限',
        description: '资源域 entry 的软上限，默认 300；超出后优先淘汰最久未使用的资源域，不影响主文档域名。',
        key: 'ResourceDomainMax',
        component: 'Input',
        value: '300',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_resonboardreport',
        title: '单次报告最多新建资源域',
        description: '每次页面报告最多新建几个资源域 entry，默认 6；其余先记录体验，后续报告继续纳管。',
        key: 'ResourceOnboardPerReport',
        component: 'Input',
        value: '6',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_resonboardhour',
        title: '每小时最多新建资源域',
        description: '跨页面累计的资源域 entry 创建上限，默认 40，避免一次浏览产生大量探测任务。',
        key: 'ResourceOnboardPerHour',
        component: 'Input',
        value: '40',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_resprobemin',
        title: '资源域每分钟探测数',
        description: '资源域计算任务的启动令牌桶，默认每分钟 2 个；主文档不受限。',
        key: 'ResourceProbePerMinute',
        component: 'Input',
        value: '2',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_resprobecand',
        title: '资源域候选上限',
        description: '资源域每轮最多探测多少个候选，默认 12；会优先保留健康、历史可行和当前节点。',
        key: 'ResourceProbeCandidates',
        component: 'Input',
        value: '12',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_resprobecool',
        title: '资源域探测冷却（分钟）',
        description: '资源域 active 后主动重探的冷却时间，默认 360 分钟；慢/失败/证据过期仍会触发。',
        key: 'ResourceProbeCooldownMinutes',
        component: 'Input',
        value: '360',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_resquality',
        title: '资源域下载质量测速',
        description: '资源域默认只做可用性探测和 TTFB 排序；开启后也会做下载质量采样，成本更高。',
        key: 'ResourceQualityProbe',
        component: 'Switch',
        value: false,
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_probeurlmaxage',
        title: '真实资源 URL 有效期（天）',
        description: '扩展上报的真实资源路径最多复用多少天，默认 7；过期后等下次页面加载重新采样。',
        key: 'ProbeUrlMaxAgeDays',
        component: 'Input',
        value: '7',
        options: [],
      })
      const infoItem = next.configuration.find((item) => item && item.key === 'InfoNodePattern')
      if (infoItem) {
        infoItem.description =
          '命中这些关键词或正则的节点在候选层直接排除，避免「剩余流量/套餐到期/距离下次重置」等节点参与测速。默认排除四项；清空后不排除任何信息节点。'
        // 老安装仍保存着 v2.1.0 的三项默认值时自动补齐；用户自定义过的列表不覆盖。
        if (
          Array.isArray(infoItem.value) &&
          JSON.stringify(infoItem.value) === JSON.stringify(DAO_INFO_NODE_LEGACY)
        ) {
          infoItem.value = DAO_INFO_NODE_DEFAULT.slice()
        }
      }
      const metric = next.configuration.find((item) => item && item.key === 'MetricType')
      if (metric) {
        metric.options = ['延迟,Latency', '下载质量,Quality', '综合评分,Balanced']
      }
      next.version = DAO_PLUGIN_VERSION
      if (
        JSON.stringify(next.configuration) === JSON.stringify(raw.configuration) &&
        next.version === raw.version
      ) {
        return
      }
      // 同样原地写入实时条目（保留对象身份），避免在 onReady/onEnabled 的 await
      // 期间替换条目，使 GUI 的 running/loading 复位落在旧对象上。见 healPluginEntry。
      if (typeof store?.updatePluginState === 'function') {
        raw.updating = false
        raw.configuration = next.configuration
        raw.version = next.version
        await store.updatePluginState(Plugin.id, raw)
      } else {
        await store.editPlugin(Plugin.id, next)
      }
      log('info', '已自动更新插件配置项/版本信息')
    } catch (error) {
      console.warn(`[${Plugin.name}]`, '更新插件元数据失败', error)
    }
  }


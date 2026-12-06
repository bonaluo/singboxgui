'use strict';

// 扩展内共享的纯函数：content script 与 Service Worker 都会加载。
// 只处理 host/URL/状态码，不读取页面内容。
(() => {
  const STATIC_TYPES = new Set(['img', 'image', 'script', 'link', 'stylesheet', 'css', 'font']);
  const AUTH_PATH_RE = /(^|\/)(login|signin|signup|logout|auth|oauth|session|token|signature)(\/|$)/i;
  // 连通性探针/站点图标不是内容资源，不能作为域名的真实资源复测目标
  const BLOCKED_SAMPLE_PATH_RE = /^\/(generate_204|gen_204|favicon\.ico)(\/|$)/i;

  const isBadHost = (host) => {
    if (!host) return true
    if (host === 'localhost' || host.endsWith('.localhost')) return true
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(':')) return true
    if (!host.includes('.')) return true
    return false
  }

  const statusIsOk = (status) => {
    const n = Number(status) || 0
    return (n >= 200 && n < 300) || n === 304
  }

  const hostOf = (raw) => {
    try {
      const host = new URL(String(raw || '')).hostname.toLowerCase()
      return host && !isBadHost(host) ? host : ''
    } catch {
      return ''
    }
  }

  /** 只保留 origin + pathname，剥离 query/hash/userinfo */
  const stripUrl = (raw) => {
    try {
      const url = new URL(String(raw || ''))
      if (!/^https?:$/.test(url.protocol)) return ''
      return `${url.origin}${url.pathname}`
    } catch {
      return ''
    }
  }

  /**
   * 选出可交给插件复测的真实资源 URL。
   * 静态图片/脚本/样式即使路径里有很长的 ID（例如 yt3 头像）也允许；
   * 非 2xx 或非静态类型的长 token 段拒绝，避免把签名/鉴权路径写进状态。
   */
  const sanitizeResourceUrl = (raw, sampleType, sampleStatus, expectedHost, allowRoot = false) => {
    let url
    try {
      url = new URL(String(raw || ''))
    } catch {
      return ''
    }
    if (!/^https?:$/.test(url.protocol)) return ''
    if (url.username || url.password) return ''
    if (expectedHost && url.hostname.toLowerCase() !== String(expectedHost).toLowerCase()) return ''
    const path = url.pathname
    if (!path.startsWith('/')) return ''
    if (!allowRoot && path === '/') return ''
    if (path.length > 512) return ''
    let decodedPath = path
    try {
      decodedPath = decodeURIComponent(path)
    } catch {}
    if (BLOCKED_SAMPLE_PATH_RE.test(decodedPath)) return ''
    const segments = decodedPath.split('/').filter(Boolean)
    if (segments.some((segment) => segment === '.' || segment === '..')) return ''
    if (AUTH_PATH_RE.test(decodedPath)) return ''
    const staticType = STATIC_TYPES.has(String(sampleType || '').toLowerCase())
    const observedOk = statusIsOk(sampleStatus)
    if (!(staticType && observedOk)) {
      const tokenLike = segments.some(
        (segment) => /^[A-Za-z0-9_-]{24,}$/.test(segment) && /[0-9]/.test(segment) && /[A-Za-z]/.test(segment),
      )
      if (tokenLike) return ''
    }
    return `${url.origin}${path}`
  }

  /** 资源样本评分：越大越适合做复测目标 */
  const sampleScore = (type, status, durationMs, rawUrl) => {
    const kind = String(type || '').toLowerCase()
    let score = 0
    if (STATIC_TYPES.has(kind)) score += 30
    if (statusIsOk(status)) score += 20
    if (Number(durationMs) > 0) score += 5
    if (/\.(js|css|png|jpe?g|webp|svg|woff2?|ttf|otf)(\?|$)/i.test(String(rawUrl || ''))) score += 10
    if (String(rawUrl || '').includes('?')) score -= 10
    return score
  }

  const resourceTypeOf = (initiatorType) => {
    const type = String(initiatorType || '').toLowerCase()
    if (type === 'img' || type === 'image') return 'img'
    if (type === 'script') return 'script'
    if (type === 'link' || type === 'css') return 'link'
    if (type === 'font') return 'font'
    return type
  }

  globalThis.DaoShared = {
    isBadHost,
    statusIsOk,
    hostOf,
    stripUrl,
    sanitizeResourceUrl,
    sampleScore,
    resourceTypeOf,
  }
})()

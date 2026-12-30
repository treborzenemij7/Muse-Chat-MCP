/**
 * muse-cookies.mjs
 * ------------------------------------------------------------------
 * Zero-dependency cookie/session parser and SSRF URL guard for running
 * Muse-Chat-MCP in headless cloud environments (Render, Railway, Docker).
 *
 * Supported env vars (ascending precedence; later overrides earlier by name):
 *   1. MUSE_STORAGE_STATE_B64          base64-encoded Playwright storageState JSON
 *   2. MUSE_COOKIES_JSON               JSON array of cookies or { cookies: [...] }
 *   3. MUSE_COOKIES_RAW                raw Cookie request header ("a=1; b=2")
 *   4. MUSE_COOKIE_HATCH_SESS          hatch_sess cookie value
 *      MUSE_COOKIE_HATCH_NATIVE_AUTH_DEVICE  hatch_native_auth_device cookie value
 *      MUSE_COOKIE_HATCH_GW            hatch_gw cookie value (optional)
 *      MUSE_COOKIE_HATCH_VML           hatch_vml cookie value (optional)
 * ------------------------------------------------------------------
 */
import net from 'node:net'

export const REQUIRED_SESSION_COOKIES = ['hatch_sess', 'hatch_native_auth_device']
export const OPTIONAL_SESSION_COOKIES = ['hatch_gw', 'hatch_vml']

const INDIVIDUAL_COOKIE_ENV = [
  ['MUSE_COOKIE_HATCH_SESS', 'hatch_sess'],
  ['MUSE_COOKIE_HATCH_NATIVE_AUTH_DEVICE', 'hatch_native_auth_device'],
  ['MUSE_COOKIE_HATCH_GW', 'hatch_gw'],
  ['MUSE_COOKIE_HATCH_VML', 'hatch_vml'],
]

export function normalizeSameSite(val) {
  if (val == null) return 'Lax'
  const s = String(val).trim().toLowerCase()
  if (s === 'strict') return 'Strict'
  if (s === 'none' || s === 'no_restriction') return 'None'
  return 'Lax'
}

export function normalizeCookie(cookie, defaultDomain = '.muse.ai') {
  if (!cookie || typeof cookie !== 'object') return null
  const name = typeof cookie.name === 'string' ? cookie.name.trim() : ''
  if (!name || typeof cookie.value !== 'string') return null

  const sameSite = normalizeSameSite(cookie.sameSite)
  const secure = sameSite === 'None' ? true : cookie.secure !== false
  const out = {
    name,
    value: cookie.value,
    httpOnly: Boolean(cookie.httpOnly),
    secure,
    sameSite,
  }

  // Playwright requires either `url` OR (`domain` + `path`), never both.
  if (typeof cookie.url === 'string' && cookie.url.trim()) {
    out.url = cookie.url.trim()
  } else {
    const domain =
      typeof cookie.domain === 'string' && cookie.domain.trim()
        ? cookie.domain.trim()
        : defaultDomain
    const path =
      typeof cookie.path === 'string' && cookie.path.trim()
        ? cookie.path.trim()
        : '/'
    out.domain = domain
    out.path = path
  }

  const rawExpires = cookie.expires ?? cookie.expirationDate
  if (typeof rawExpires === 'number' && Number.isFinite(rawExpires) && rawExpires > 0) {
    out.expires = Math.floor(rawExpires)
  }

  return out
}

export function parseCookieHeader(raw, defaultDomain = '.muse.ai') {
  if (!raw || typeof raw !== 'string') return []
  const result = []
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const name = part.slice(0, idx).trim()
    const value = part.slice(idx + 1).trim()
    if (!name || !value) continue
    const normalized = normalizeCookie(
      {
        name,
        value,
        domain: defaultDomain,
        path: '/',
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
      },
      defaultDomain,
    )
    if (normalized) result.push(normalized)
  }
  return result
}

function mergeCookies(map, list) {
  if (!Array.isArray(list)) return
  for (const item of list) {
    const normalized = normalizeCookie(item)
    if (normalized) map.set(normalized.name, normalized)
  }
}

export function parseMuseAuthFromEnv(env = process.env) {
  const cookieMap = new Map()
  const localStorage = []

  // 1. MUSE_STORAGE_STATE_B64 (lowest precedence)
  if (env.MUSE_STORAGE_STATE_B64 && String(env.MUSE_STORAGE_STATE_B64).trim()) {
    try {
      const decoded = Buffer.from(String(env.MUSE_STORAGE_STATE_B64).trim(), 'base64').toString('utf8')
      const parsed = JSON.parse(decoded)
      if (parsed && typeof parsed === 'object') {
        mergeCookies(cookieMap, parsed.cookies)
        if (Array.isArray(parsed.origins)) {
          for (const originEntry of parsed.origins) {
            if (
              originEntry &&
              typeof originEntry.origin === 'string' &&
              Array.isArray(originEntry.localStorage)
            ) {
              const entries = originEntry.localStorage
                .filter((kv) => kv && typeof kv.name === 'string' && typeof kv.value === 'string')
                .map((kv) => ({ name: kv.name, value: kv.value }))
              if (entries.length) {
                localStorage.push({ origin: originEntry.origin, localStorage: entries })
              }
            }
          }
        }
      }
    } catch {
      // Ignore invalid base64/JSON here so diagnostics never leak raw env contents.
    }
  }

  // 2. MUSE_COOKIES_JSON
  if (env.MUSE_COOKIES_JSON && String(env.MUSE_COOKIES_JSON).trim()) {
    try {
      const parsed = JSON.parse(String(env.MUSE_COOKIES_JSON).trim())
      if (Array.isArray(parsed)) {
        mergeCookies(cookieMap, parsed)
      } else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.cookies)) {
        mergeCookies(cookieMap, parsed.cookies)
      }
    } catch {
      // Ignore invalid JSON without leaking contents.
    }
  }

  // 3. MUSE_COOKIES_RAW
  if (env.MUSE_COOKIES_RAW && String(env.MUSE_COOKIES_RAW).trim()) {
    mergeCookies(cookieMap, parseCookieHeader(String(env.MUSE_COOKIES_RAW)))
  }

  // 4. Individual env vars (highest precedence)
  for (const [envName, cookieName] of INDIVIDUAL_COOKIE_ENV) {
    const val = env[envName]
    if (typeof val === 'string' && val.trim()) {
      const normalized = normalizeCookie({
        name: cookieName,
        value: val.trim(),
        domain: '.muse.ai',
        path: '/',
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
      })
      if (normalized) cookieMap.set(normalized.name, normalized)
    }
  }

  return {
    cookies: [...cookieMap.values()],
    localStorage,
  }
}

export function getCookieSummary(env = process.env) {
  const { cookies } = parseMuseAuthFromEnv(env)
  const names = cookies.map((c) => c.name)
  const nameSet = new Set(names)
  const missingRequired = REQUIRED_SESSION_COOKIES.filter((n) => !nameSet.has(n))
  return {
    configured: cookies.length > 0,
    count: cookies.length,
    names,
    hasRequiredSessionCookies: missingRequired.length === 0,
    missingRequired,
  }
}

function isBlockedIpv4(ip) {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true
  const [a, b] = parts
  if (a === 127) return true // loopback
  if (a === 10) return true // RFC1918
  if (a === 0) return true // unspecified
  if (a === 169 && b === 254) return true // link-local / cloud metadata
  if (a === 192 && b === 168) return true // RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT / RFC6598
  return false
}

function isBlockedIpv6(rawHost) {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === '::1' || host === '::') return true
  if (host.startsWith('fc') || host.startsWith('fd')) return true // ULA
  if (host.startsWith('fe80')) return true // link-local

  // IPv4-mapped IPv6 dotted form (e.g. ::ffff:127.0.0.1) or hex form (e.g. ::ffff:7f00:1)
  if (host.startsWith('::ffff:')) {
    const rest = host.slice('::ffff:'.length)
    if (net.isIPv4(rest)) return isBlockedIpv4(rest)
    const hexMatch = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16)
      const lo = parseInt(hexMatch[2], 16)
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
      return isBlockedIpv4(ipv4)
    }
  }
  return false
}

export function isBlockedPrivateUrl(urlStr) {
  let parsed
  try {
    parsed = new URL(urlStr)
  } catch {
    return true
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '')
  if (!hostname) return true
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local')
  ) {
    return true
  }

  const unbracketed = hostname.replace(/^\[|\]$/g, '')
  const ipVersion = net.isIP(unbracketed)
  if (ipVersion === 4) return isBlockedIpv4(unbracketed)
  if (ipVersion === 6) return isBlockedIpv6(unbracketed)

  return false
}

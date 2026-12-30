import test from 'node:test'
import assert from 'node:assert/strict'
import {
  REQUIRED_SESSION_COOKIES,
  OPTIONAL_SESSION_COOKIES,
  normalizeSameSite,
  normalizeCookie,
  parseCookieHeader,
  parseMuseAuthFromEnv,
  getCookieSummary,
  isBlockedPrivateUrl,
} from '../muse-cookies.mjs'

test('exports expected required and optional session cookie names', () => {
  assert.deepEqual(REQUIRED_SESSION_COOKIES, ['hatch_sess', 'hatch_native_auth_device'])
  assert.deepEqual(OPTIONAL_SESSION_COOKIES, ['hatch_gw', 'hatch_vml'])
})

test('normalizeSameSite handles browser extension and standard casing', () => {
  assert.equal(normalizeSameSite(undefined), 'Lax')
  assert.equal(normalizeSameSite('strict'), 'Strict')
  assert.equal(normalizeSameSite('STRICT'), 'Strict')
  assert.equal(normalizeSameSite('None'), 'None')
  assert.equal(normalizeSameSite('no_restriction'), 'None')
  assert.equal(normalizeSameSite('lax'), 'Lax')
  assert.equal(normalizeSameSite('unknown'), 'Lax')
})

test('normalizeCookie handles Cookie-Editor fields and strips unknown extras', () => {
  const c = normalizeCookie({
    name: 'hatch_sess',
    value: 'abc=123==',
    sameSite: 'no_restriction',
    expirationDate: 1893456000.9,
    hostOnly: false,
    session: false,
    storeId: '0',
    secure: false,
  })
  assert.deepEqual(c, {
    name: 'hatch_sess',
    value: 'abc=123==',
    httpOnly: false,
    secure: true, // forced true when sameSite === 'None'
    sameSite: 'None',
    domain: '.muse.ai',
    path: '/',
    expires: 1893456000,
  })
  assert.equal('expirationDate' in c, false)
  assert.equal('storeId' in c, false)
})

test('normalizeCookie keeps url exclusive of domain/path', () => {
  const c = normalizeCookie({
    name: 'hatch_gw',
    value: 'v',
    url: 'https://muse.ai/',
    domain: '.muse.ai',
    path: '/api',
  })
  assert.equal(c.url, 'https://muse.ai/')
  assert.equal('domain' in c, false)
  assert.equal('path' in c, false)
})

test('parseCookieHeader preserves equals signs inside cookie values', () => {
  const list = parseCookieHeader('hatch_sess=a=b=c==; hatch_native_auth_device=dev_123; empty=; =novalue')
  assert.equal(list.length, 2)
  assert.equal(list[0].name, 'hatch_sess')
  assert.equal(list[0].value, 'a=b=c==')
  assert.equal(list[0].domain, '.muse.ai')
  assert.equal(list[0].httpOnly, true)
  assert.equal(list[1].name, 'hatch_native_auth_device')
  assert.equal(list[1].value, 'dev_123')
})

test('parseMuseAuthFromEnv parses individual MUSE_COOKIE_HATCH_* vars', () => {
  const auth = parseMuseAuthFromEnv({
    MUSE_COOKIE_HATCH_SESS: 'sess-val',
    MUSE_COOKIE_HATCH_NATIVE_AUTH_DEVICE: 'dev-val',
    MUSE_COOKIE_HATCH_GW: 'gw-val',
    MUSE_COOKIE_HATCH_VML: 'vml-val',
  })
  assert.equal(auth.cookies.length, 4)
  assert.deepEqual(
    Object.fromEntries(auth.cookies.map((c) => [c.name, c.value])),
    {
      hatch_sess: 'sess-val',
      hatch_native_auth_device: 'dev-val',
      hatch_gw: 'gw-val',
      hatch_vml: 'vml-val',
    },
  )
  assert.deepEqual(auth.localStorage, [])
})

test('parseMuseAuthFromEnv parses MUSE_COOKIES_JSON array and { cookies } object', () => {
  const fromArray = parseMuseAuthFromEnv({
    MUSE_COOKIES_JSON: JSON.stringify([
      { name: 'hatch_sess', value: 'j1', expirationDate: 1900000000.4, sameSite: 'no_restriction' },
    ]),
  })
  assert.equal(fromArray.cookies.length, 1)
  assert.equal(fromArray.cookies[0].expires, 1900000000)
  assert.equal(fromArray.cookies[0].sameSite, 'None')
  assert.equal(fromArray.cookies[0].secure, true)

  const fromObject = parseMuseAuthFromEnv({
    MUSE_COOKIES_JSON: JSON.stringify({
      cookies: [{ name: 'hatch_native_auth_device', value: 'j2' }],
    }),
  })
  assert.equal(fromObject.cookies.length, 1)
  assert.equal(fromObject.cookies[0].name, 'hatch_native_auth_device')
  assert.equal(fromObject.cookies[0].value, 'j2')
})

test('parseMuseAuthFromEnv decodes MUSE_STORAGE_STATE_B64 with cookies and localStorage', () => {
  const state = {
    cookies: [{ name: 'hatch_sess', value: 'state-sess' }],
    origins: [
      {
        origin: 'https://muse.ai',
        localStorage: [{ name: 'theme', value: 'dark' }],
      },
    ],
  }
  const b64 = Buffer.from(JSON.stringify(state), 'utf8').toString('base64')
  const auth = parseMuseAuthFromEnv({ MUSE_STORAGE_STATE_B64: b64 })
  assert.equal(auth.cookies.length, 1)
  assert.equal(auth.cookies[0].value, 'state-sess')
  assert.deepEqual(auth.localStorage, [
    {
      origin: 'https://muse.ai',
      localStorage: [{ name: 'theme', value: 'dark' }],
    },
  ])
})

test('parseMuseAuthFromEnv merges sources in ascending precedence order', () => {
  const state = {
    cookies: [
      { name: 'hatch_sess', value: 'from-b64' },
      { name: 'hatch_native_auth_device', value: 'from-b64' },
      { name: 'hatch_gw', value: 'from-b64' },
      { name: 'hatch_vml', value: 'from-b64' },
    ],
  }
  const auth = parseMuseAuthFromEnv({
    MUSE_STORAGE_STATE_B64: Buffer.from(JSON.stringify(state), 'utf8').toString('base64'),
    MUSE_COOKIES_JSON: JSON.stringify([
      { name: 'hatch_sess', value: 'from-json' },
      { name: 'hatch_native_auth_device', value: 'from-json' },
      { name: 'hatch_gw', value: 'from-json' },
    ]),
    MUSE_COOKIES_RAW: 'hatch_sess=from-raw; hatch_native_auth_device=from-raw',
    MUSE_COOKIE_HATCH_SESS: 'from-individual',
  })
  const byName = Object.fromEntries(auth.cookies.map((c) => [c.name, c.value]))
  assert.equal(byName.hatch_sess, 'from-individual')
  assert.equal(byName.hatch_native_auth_device, 'from-raw')
  assert.equal(byName.hatch_gw, 'from-json')
  assert.equal(byName.hatch_vml, 'from-b64')
})

test('parseMuseAuthFromEnv ignores invalid JSON/base64 safely', () => {
  const auth = parseMuseAuthFromEnv({
    MUSE_STORAGE_STATE_B64: '!!!not-valid-base64-json!!!',
    MUSE_COOKIES_JSON: '{invalid-json',
  })
  assert.deepEqual(auth, { cookies: [], localStorage: [] })
})

test('getCookieSummary reports status without leaking secret values', () => {
  const secretSess = 'super-secret-session-value-xyz'
  const summary = getCookieSummary({
    MUSE_COOKIE_HATCH_SESS: secretSess,
  })
  assert.deepEqual(summary, {
    configured: true,
    count: 1,
    names: ['hatch_sess'],
    hasRequiredSessionCookies: false,
    missingRequired: ['hatch_native_auth_device'],
  })
  assert.equal(JSON.stringify(summary).includes(secretSess), false)

  const complete = getCookieSummary({
    MUSE_COOKIE_HATCH_SESS: secretSess,
    MUSE_COOKIE_HATCH_NATIVE_AUTH_DEVICE: 'super-secret-device-abc',
  })
  assert.equal(complete.hasRequiredSessionCookies, true)
  assert.deepEqual(complete.missingRequired, [])
  assert.equal(JSON.stringify(complete).includes('super-secret-device-abc'), false)
})

test('isBlockedPrivateUrl blocks local/private/non-http URLs and allows public http(s)', () => {
  const blocked = [
    'file:///etc/passwd',
    'ftp://example.com/file',
    'not-a-url',
    'http://localhost:3000/secret',
    'http://sub.localhost/test',
    'http://printer.local/status',
    'http://127.0.0.1/admin',
    'http://10.0.0.1/internal',
    'http://0.0.0.0/',
    'http://169.254.169.254/latest/meta-data/',
    'http://192.168.1.1/',
    'http://172.16.0.1/',
    'http://172.31.255.254/',
    'http://100.64.0.1/',
    'http://[::1]/',
    'http://[::]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]/',
    'http://[fd00::1]/',
    'http://[fc00::1]/',
    'http://[fe80::1]/',
  ]
  for (const url of blocked) {
    assert.equal(isBlockedPrivateUrl(url), true, `expected blocked: ${url}`)
  }

  const allowed = [
    'https://muse.ai/',
    'https://example.com/img.png',
    'http://172.32.0.1/ok',
    'http://100.63.0.1/ok',
    'https://93.184.216.34/file.png',
  ]
  for (const url of allowed) {
    assert.equal(isBlockedPrivateUrl(url), false, `expected allowed: ${url}`)
  }
})

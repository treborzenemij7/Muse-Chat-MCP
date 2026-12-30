import test from 'node:test'
import assert from 'node:assert/strict'
import { createMuseHttpServer } from '../muse-http-server.mjs'
import { buildServer } from '../muse-server.mjs'

const AUTH_TOKEN = 'test-secret-token-123456'
const SECRET_SESS = 'secret-hatch-sess-value-999'
const SECRET_DEVICE = 'secret-hatch-device-value-888'

const EXPECTED_TOOLS = [
  'muse_status',
  'muse_login',
  'muse_new_chat',
  'muse_chat',
  'muse_read_last',
  'muse_chats',
  'muse_open_chat',
  'muse_read_chat',
  'muse_media',
  'muse_dump_dom',
  'muse_close',
]

async function startTestServer(t) {
  const app = createMuseHttpServer({
    authToken: AUTH_TOKEN,
    allowUnauthenticated: false,
    shimPort: 0,
    serverFactory: buildServer,
    env: {
      MUSE_COOKIE_HATCH_SESS: SECRET_SESS,
      MUSE_COOKIE_HATCH_NATIVE_AUTH_DEVICE: SECRET_DEVICE,
    },
    getDriverStatus: () => ({ browserRunning: false }),
  })

  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  const address = app.server.address()
  const baseUrl = `http://127.0.0.1:${address.port}`

  t.after(async () => {
    await app.closeAll()
  })

  return { app, baseUrl }
}

async function parseMcpResponse(res) {
  const ct = res.headers.get('content-type') || ''
  const text = await res.text()
  if (ct.includes('application/json')) {
    return JSON.parse(text)
  }
  if (ct.includes('text/event-stream')) {
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean)
    assert.ok(dataLines.length > 0, `expected SSE data line in response: ${text}`)
    return JSON.parse(dataLines[dataLines.length - 1])
  }
  throw new Error(`Unexpected content-type: ${ct}; body=${text}`)
}

test('GET /health returns status without leaking auth token or cookie values', async (t) => {
  const { baseUrl } = await startTestServer(t)
  const res = await fetch(`${baseUrl}/health`)
  assert.equal(res.status, 200)
  const raw = await res.text()
  assert.equal(raw.includes(AUTH_TOKEN), false)
  assert.equal(raw.includes(SECRET_SESS), false)
  assert.equal(raw.includes(SECRET_DEVICE), false)

  const body = JSON.parse(raw)
  assert.equal(body.ok, true)
  assert.equal(body.shimPort, 0)
  assert.equal(body.authConfigured, true)
  assert.equal(body.cookies.configured, true)
  assert.equal(body.cookies.hasRequiredSessionCookies, true)
  assert.deepEqual(body.cookies.missingRequired, [])
  assert.deepEqual(body.activeSessions, { streamableHttp: 0, sse: 0 })
})

test('POST /mcp enforces fail-closed Bearer authentication', async (t) => {
  const { baseUrl } = await startTestServer(t)
  const initPayload = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    },
  })

  const noAuthRes = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: initPayload,
  })
  assert.equal(noAuthRes.status, 401)

  const badAuthRes = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: 'Bearer wrong-token',
    },
    body: initPayload,
  })
  assert.equal(badAuthRes.status, 401)
})

test('Streamable HTTP /mcp supports initialize, tools/list (11 tools), and DELETE cleanup', async (t) => {
  const { app, baseUrl } = await startTestServer(t)

  const initRes = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${AUTH_TOKEN}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      },
    }),
  })
  assert.equal(initRes.status, 200)
  const sessionId = initRes.headers.get('mcp-session-id')
  assert.ok(sessionId, 'expected mcp-session-id response header')
  const initJson = await parseMcpResponse(initRes)
  assert.equal(initJson.result?.serverInfo?.name, 'muse')

  const notifyRes = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${AUTH_TOKEN}`,
      'Mcp-Session-Id': sessionId,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    }),
  })
  assert.ok(notifyRes.status === 200 || notifyRes.status === 202 || notifyRes.status === 204)
  await notifyRes.text()

  const listRes = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${AUTH_TOKEN}`,
      'Mcp-Session-Id': sessionId,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    }),
  })
  assert.equal(listRes.status, 200)
  const listJson = await parseMcpResponse(listRes)
  const toolNames = (listJson.result?.tools || []).map((tool) => tool.name).sort()
  assert.deepEqual(toolNames, [...EXPECTED_TOOLS].sort())

  const delRes = await fetch(`${baseUrl}/mcp`, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${AUTH_TOKEN}`,
      'Mcp-Session-Id': sessionId,
    },
  })
  assert.ok(delRes.status === 200 || delRes.status === 204)
  await delRes.text()
  assert.equal(app.streamableSessions.size, 0)
})

test('Legacy SSE /sse emits endpoint event and accepts POST /messages', async (t) => {
  const { baseUrl } = await startTestServer(t)

  const unauthRes = await fetch(`${baseUrl}/sse`)
  assert.equal(unauthRes.status, 401)
  await unauthRes.text()

  const controller = new AbortController()
  const sseRes = await fetch(`${baseUrl}/sse`, {
    headers: {
      Authorization: `Bearer ${AUTH_TOKEN}`,
      Accept: 'text/event-stream',
    },
    signal: controller.signal,
  })
  assert.equal(sseRes.status, 200)
  assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/)

  const reader = sseRes.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let endpointPath = null

  try {
    while (!endpointPath) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const match = buffer.match(/event:\s*endpoint\s*\r?\ndata:\s*(\S+)/)
      if (match) {
        endpointPath = match[1]
      }
    }

    assert.ok(endpointPath, `expected endpoint event in SSE stream, got: ${buffer}`)
    assert.match(endpointPath, /^\/messages\?sessionId=/)

    const msgRes = await fetch(`${baseUrl}${endpointPath}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${AUTH_TOKEN}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'sse-test-client', version: '1.0.0' },
        },
      }),
    })
    assert.equal(msgRes.status, 202)
    await msgRes.text()
  } finally {
    controller.abort()
    await reader.cancel().catch(() => {})
  }
})

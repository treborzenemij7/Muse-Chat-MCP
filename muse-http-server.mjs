#!/usr/bin/env node
/**
 * muse-http-server.mjs
 * ------------------------------------------------------------------
 * Remote HTTP/SSE MCP adapter for Muse-Chat-MCP (Render / Railway / Docker).
 *
 * Exposes the exact same 11 `muse_*` tools from `muse-server.mjs` over:
 *   - Streamable HTTP:  POST / GET / DELETE /mcp
 *   - Legacy SSE:       GET /sse  +  POST /messages?sessionId=<id>
 *   - Health check:     GET /health  (never exposes tokens or cookie values)
 *   - Service info:     GET /
 *
 * Security defaults:
 *   - Fail-closed Bearer authentication via MCP_AUTH_TOKEN (timing-safe).
 *     Set MCP_ALLOW_UNAUTHENTICATED=1 ONLY for isolated local testing.
 *   - MUSE_SHIM_PORT defaults to 0 (disabled) in cloud HTTP mode.
 *   - CORS controlled by MCP_ALLOWED_ORIGINS (comma-separated allowlist).
 * ------------------------------------------------------------------
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js'
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'
import { buildServer } from './muse-server.mjs'
import { driver } from './muse-driver.mjs'
import { startShim } from './muse-openai-shim.mjs'
import { getCookieSummary } from './muse-cookies.mjs'

const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024
const log = (...a) => console.error('[muse-http]', ...a)

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

function applyCors(req, res, allowedOrigins) {
  const origin = req.headers.origin
  if (!allowedOrigins || allowedOrigins.length === 0) {
    res.setHeader('Access-Control-Allow-Origin', '*')
  } else if (origin && allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, Mcp-Session-Id, Last-Event-ID',
  )
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id')
}

export function isAuthorized(req, expectedToken, allowUnauthenticated = false) {
  if (!expectedToken) {
    return allowUnauthenticated === true
  }
  const header = req.headers.authorization
  if (typeof header !== 'string') return false
  const match = header.match(/^Bearer\s+(.+)$/i)
  if (!match) return false
  const providedBuf = Buffer.from(match[1].trim(), 'utf8')
  const expectedBuf = Buffer.from(expectedToken, 'utf8')
  if (providedBuf.length !== expectedBuf.length) return false
  return timingSafeEqual(providedBuf, expectedBuf)
}

export function readJsonBody(req, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let done = false

    req.on('data', (chunk) => {
      if (done) return
      total += chunk.length
      if (total > maxBytes) {
        done = true
        const err = new Error('Payload too large')
        err.statusCode = 413
        reject(err)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })

    req.on('end', () => {
      if (done) return
      done = true
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        resolve(undefined)
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch {
        const err = new Error('Invalid JSON body')
        err.statusCode = 400
        reject(err)
      }
    })

    req.on('error', (err) => {
      if (done) return
      done = true
      reject(err)
    })
  })
}

export function createMuseHttpServer(options = {}) {
  const env = options.env || process.env
  const serverFactory = options.serverFactory || buildServer
  const authToken =
    options.authToken !== undefined ? options.authToken : env.MCP_AUTH_TOKEN || ''
  const allowUnauthenticated =
    options.allowUnauthenticated !== undefined
      ? Boolean(options.allowUnauthenticated)
      : env.MCP_ALLOW_UNAUTHENTICATED === '1'
  const rawAllowedOrigins =
    options.allowedOrigins !== undefined
      ? options.allowedOrigins
      : (env.MCP_ALLOWED_ORIGINS || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
  const shimPort =
    options.shimPort !== undefined
      ? Number(options.shimPort)
      : env.MUSE_SHIM_PORT === undefined
        ? 0
        : Number(env.MUSE_SHIM_PORT)
  const maxBodyBytes = options.maxBodyBytes || DEFAULT_MAX_BODY_BYTES
  const getDriverStatus =
    options.getDriverStatus || (() => ({ browserRunning: driver.isRunning() }))

  const streamableSessions = new Map()
  const sseSessions = new Map()

  const httpServer = http.createServer(async (req, res) => {
    try {
      applyCors(req, res, rawAllowedOrigins)

      if (req.method === 'OPTIONS') {
        res.writeHead(204)
        res.end()
        return
      }

      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
      const pathname = url.pathname

      if (req.method === 'GET' && pathname === '/') {
        sendJson(res, 200, {
          service: 'muse-chat-mcp',
          version: '0.1.0',
          endpoints: {
            mcp: '/mcp',
            sse: '/sse',
            messages: '/messages',
            health: '/health',
          },
          authRequired: !allowUnauthenticated,
        })
        return
      }

      if (req.method === 'GET' && pathname === '/health') {
        const ds = getDriverStatus() || {}
        sendJson(res, 200, {
          ok: true,
          service: 'muse-chat-mcp',
          mode: 'cloud-http',
          transports: ['streamable-http', 'sse'],
          authConfigured: Boolean(authToken),
          shimPort,
          cookies: getCookieSummary(env),
          browserRunning: Boolean(ds.browserRunning),
          activeSessions: {
            streamableHttp: streamableSessions.size,
            sse: sseSessions.size,
          },
        })
        return
      }

      const isProtectedRoute =
        pathname === '/mcp' || pathname === '/sse' || pathname === '/messages'

      if (isProtectedRoute && !isAuthorized(req, authToken, allowUnauthenticated)) {
        sendJson(res, 401, {
          error: 'Unauthorized',
          hint: authToken
            ? 'Provide Authorization: Bearer <MCP_AUTH_TOKEN>'
            : 'Server MCP_AUTH_TOKEN is not configured',
        })
        return
      }

      if (pathname === '/mcp' && (req.method === 'POST' || req.method === 'GET' || req.method === 'DELETE')) {
        const sessionIdHeader = req.headers['mcp-session-id']
        const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader
        const parsedBody = req.method === 'POST' ? await readJsonBody(req, maxBodyBytes) : undefined

        if (sessionId) {
          const entry = streamableSessions.get(sessionId)
          if (!entry) {
            sendJson(res, 404, {
              jsonrpc: '2.0',
              error: { code: -32001, message: 'Session not found' },
              id: null,
            })
            return
          }
          await entry.transport.handleRequest(req, res, parsedBody)
          return
        }

        if (req.method === 'POST' && isInitializeRequest(parsedBody)) {
          const server = serverFactory()
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (sid) => {
              streamableSessions.set(sid, { transport, server })
            },
            onsessionclosed: (sid) => {
              streamableSessions.delete(sid)
            },
          })
          transport.onclose = () => {
            if (transport.sessionId) streamableSessions.delete(transport.sessionId)
          }
          await server.connect(transport)
          await transport.handleRequest(req, res, parsedBody)
          return
        }

        sendJson(res, 400, {
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Bad Request: No valid session ID provided' },
          id: null,
        })
        return
      }

      if (req.method === 'GET' && pathname === '/sse') {
        const transport = new SSEServerTransport('/messages', res)
        const server = serverFactory()
        const sid = transport.sessionId
        sseSessions.set(sid, { transport, server })

        const cleanup = () => {
          sseSessions.delete(sid)
        }
        res.on('close', cleanup)
        transport.onclose = cleanup

        await server.connect(transport)
        return
      }

      if (req.method === 'POST' && pathname === '/messages') {
        const sessionId = url.searchParams.get('sessionId')
        if (!sessionId || !sseSessions.has(sessionId)) {
          sendJson(res, 404, { error: 'Unknown SSE sessionId' })
          return
        }
        const entry = sseSessions.get(sessionId)
        const parsedBody = await readJsonBody(req, maxBodyBytes)
        await entry.transport.handlePostMessage(req, res, parsedBody)
        return
      }

      sendJson(res, 404, { error: 'Not found' })
    } catch (err) {
      const status = err && err.statusCode ? err.statusCode : 500
      log('request error:', err && err.message ? err.message : String(err))
      if (!res.headersSent) {
        sendJson(res, status, {
          error: status === 500 ? 'Internal server error' : err.message,
        })
      } else {
        res.end()
      }
    }
  })

  const closeAll = async () => {
    for (const entry of streamableSessions.values()) {
      await entry.transport.close().catch(() => {})
    }
    streamableSessions.clear()
    for (const entry of sseSessions.values()) {
      await entry.transport.close().catch(() => {})
    }
    sseSessions.clear()
    await new Promise((resolve) => httpServer.close(() => resolve()))
  }

  return { server: httpServer, streamableSessions, sseSessions, closeAll }
}

async function main() {
  const port = Number(process.env.PORT || 3000)
  const host =
    process.env.HOST ||
    (process.env.PORT || process.env.MUSE_CLOUD_MODE === '1' ? '0.0.0.0' : '127.0.0.1')
  const shimPort = process.env.MUSE_SHIM_PORT === undefined ? 0 : Number(process.env.MUSE_SHIM_PORT)
  const authConfigured = Boolean(process.env.MCP_AUTH_TOKEN)
  const allowUnauth = process.env.MCP_ALLOW_UNAUTHENTICATED === '1'
  const cookieSummary = getCookieSummary(process.env)

  const app = createMuseHttpServer({ shimPort })

  app.server.listen(port, host, () => {
    log(
      `listening on http://${host}:${port} ` +
        `(mcp=/mcp, sse=/sse, health=/health, shimPort=${shimPort}, ` +
        `authConfigured=${authConfigured}, allowUnauthenticated=${allowUnauth}, ` +
        `cookiesConfigured=${cookieSummary.configured}, cookieCount=${cookieSummary.count}, ` +
        `missingRequired=${cookieSummary.missingRequired.join(',') || 'none'})`,
    )
    if (!authConfigured && !allowUnauth) {
      log('WARNING: MCP_AUTH_TOKEN is not set; /mcp, /sse, and /messages will return HTTP 401 (fail-closed).')
    }
    if (shimPort > 0) {
      startShim({ port: shimPort })
    }
  })

  const shutdown = async () => {
    await app.closeAll().catch(() => {})
    await driver.close().catch(() => {})
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

const isDirectRun = (() => {
  try {
    if (!process.argv[1]) return false
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
})()

if (isDirectRun) {
  main().catch((err) => {
    log('fatal:', err)
    process.exit(1)
  })
}

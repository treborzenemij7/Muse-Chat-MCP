# Cloud Deployment Guide — Muse-Chat-MCP (Remote MCP HTTP/SSE)

This fork adds a cloud-ready remote MCP adapter (`muse-http-server.mjs`) on top of `duclm1x1/Muse-Chat-MCP` so Meta Muse (`https://muse.ai`) can be used remotely over **Streamable HTTP** (`/mcp`) and **legacy SSE** (`/sse` + `/messages`) without running Node.js or Chrome locally.

## Endpoints

| Path | Method(s) | Auth | Description |
| --- | --- | --- | --- |
| `/health` | `GET` | Public | Liveness probe, cookie presence summary (never values), active session counts |
| `/` | `GET` | Public | Service metadata & endpoint map |
| `/mcp` | `POST`, `GET`, `DELETE` | Bearer `MCP_AUTH_TOKEN` | MCP **Streamable HTTP** transport (recommended) |
| `/sse` | `GET` | Bearer `MCP_AUTH_TOKEN` | MCP **legacy SSE** stream |
| `/messages?sessionId=<id>` | `POST` | Bearer `MCP_AUTH_TOKEN` | MCP **legacy SSE** message endpoint |

All 11 `muse_*` tools (`muse_status`, `muse_login`, `muse_new_chat`, `muse_chat`, `muse_read_last`, `muse_chats`, `muse_open_chat`, `muse_read_chat`, `muse_media`, `muse_dump_dom`, `muse_close`) are preserved.

`MUSE_SHIM_PORT` defaults to `0` in `muse-http-server.mjs` so the optional OpenAI-compatible shim does not bind port `8787` inside cloud containers.

## Deploy on Render (1-click Blueprint)

1. Open: `https://render.com/deploy?repo=https://github.com/treborzenemij7/Muse-Chat-MCP`
2. Render reads `render.yaml`, builds `Dockerfile` (Node 22 + headless Chromium), and auto-generates `MCP_AUTH_TOKEN`.
3. Fill in your Muse session cookies in **Environment** (see below) and click **Apply**.
4. Your endpoint will be `https://<your-service>.onrender.com/mcp` (or `/sse` for legacy SSE clients).

> Note: Headless Chromium needs ~512 MB–1 GB RAM, so Render's **Starter** plan (`plan: starter` in `render.yaml`) or equivalent Railway container is recommended.

## Deploy on Railway

1. Create a new project on [Railway](https://railway.com) -> **Deploy from GitHub repo** -> select `treborzenemij7/Muse-Chat-MCP`.
2. Railway automatically detects `railway.json` and `Dockerfile`, exposing `/health` for healthchecks.
3. Add environment variables from `.env.example` (set `MCP_AUTH_TOKEN` to a random value from `openssl rand -hex 32`, keep `MUSE_SHIM_PORT=0`, and paste your Muse cookies).
4. Generate a public domain in Railway Networking settings. Your remote MCP URL is `https://<your-domain>.up.railway.app/mcp`.

## Obtaining Muse Session Cookies (Do NOT paste into chat)

1. Open `https://muse.ai` in a browser and sign in to your Meta account.
2. Open DevTools (`F12`) -> **Application** -> **Cookies** -> `https://muse.ai`.
3. Copy these values **directly into Render/Railway Environment Variables** (never commit them or paste them into chat):
   - **Required:**
     - `MUSE_COOKIE_HATCH_SESS` (`hatch_sess`)
     - `MUSE_COOKIE_HATCH_NATIVE_AUTH_DEVICE` (`hatch_native_auth_device`)
   - **Optional** (if present in your session):
     - `MUSE_COOKIE_HATCH_GW` (`hatch_gw`)
     - `MUSE_COOKIE_HATCH_VML` (`hatch_vml`)
   - **Alternatives** (higher-numbered sources override lower ones):
     - `MUSE_COOKIES_RAW` (full `Cookie` header string)
     - `MUSE_COOKIES_JSON` (Cookie-Editor JSON export)
     - `MUSE_STORAGE_STATE_B64` (base64-encoded Playwright `storageState` JSON)

## Register in Antigravity (`mcp_config.json`)

Merge only the `"muse"` entry under `"mcpServers"` without removing your existing servers:

```json
{
  "mcpServers": {
    "muse": {
      "serverUrl": "https://<YOUR-DEPLOYED-HOST>/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_MCP_AUTH_TOKEN>"
      }
    }
  }
}
```

For clients that only support legacy SSE, point them to `https://<YOUR-DEPLOYED-HOST>/sse` with the same `Authorization: Bearer <YOUR_MCP_AUTH_TOKEN>` header.

## Verify Live Service

```bash
# Public health check (never prints secrets)
curl -fsS https://<YOUR-DEPLOYED-HOST>/health

# Verify fail-closed auth (expects HTTP 401)
curl -i -X POST https://<YOUR-DEPLOYED-HOST>/mcp -H "Content-Type: application/json" -d '{}'
```

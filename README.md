# Qwen AI Usage Dashboard

A self-hosted OpenAI-compatible API gateway and administrator dashboard for llama.cpp / Qwen. It records **actual upstream token usage** when the model response includes usage metadata. It does not guess token counts.

## Features

- Dark responsive admin dashboard.
- Total prompt, completion, and total token reporting.
- Daily token and request charts (7 / 30 / 90 days).
- Per-API-key usage totals, key creation, daily request/token limits, and revocation.
- Request logs with latency, status, stream flag, and actual/unavailable usage state.
- CSV export.
- Upstream Qwen health check.
- Public OpenAI-compatible `GET /v1/models` and `POST /v1/chat/completions`.
- Non-streaming usage logging and streaming SSE usage capture when the upstream sends a final usage chunk.
- SQLite persistence; usage logs are retained indefinitely by default (`LOG_RETENTION_DAYS=0`).
- Admin login with scrypt password hash, random server-side session cookie, and CSRF token.
- API keys are shown only once and stored as HMAC-SHA256 hashes.

## Requirements

- Ubuntu Server or another Linux distribution.
- Node.js 20 or newer.
- Build tools for `better-sqlite3` if a prebuilt binary is not available: `build-essential`, `python3`, and `make`.
- A reachable llama.cpp server with OpenAI-compatible endpoints.

## 1. Install on Ubuntu Server

Copy this folder to the server, then run:

```bash
sudo apt update
sudo apt install -y nodejs npm build-essential python3 make openssl
cd qwen-ai-dashboard
npm install
cp .env.example .env
```

Use a Node.js 20+ package source if Ubuntu's default repository provides an older version. Confirm with:

```bash
node --version
```

## 2. Configure secrets

Generate two different random secrets:

```bash
openssl rand -hex 32
openssl rand -hex 32
```

Paste the first into `SESSION_SECRET` and the second into `API_KEY_PEPPER` in `.env`. Do not reuse the same value.

Create the administrator password hash:

```bash
npm run admin:hash
```

Enter a password of at least 12 characters. Copy the generated `scrypt$...` line into `ADMIN_PASSWORD_HASH` in `.env`. Set `ADMIN_USERNAME` to the desired username.

Set `QWEN_INTERNAL_API_KEY` to the key configured in llama.cpp. If llama.cpp is running without API-key protection on a trusted private loopback interface, it can be blank; do not expose an unprotected inference server to a network.

Example `.env` for your current Linux Mint laptop:

```env
PORT=3000
HOST=0.0.0.0
NODE_ENV=production
QWEN_BASE_URL=http://192.168.18.50:8080/v1
QWEN_MODEL=qwen-local
QWEN_INTERNAL_API_KEY=YOUR_LLAMACPP_API_KEY
QWEN_TIMEOUT_MS=120000
MAX_COMPLETION_TOKENS=1024
QWEN_STREAM_INCLUDE_USAGE=true
COOKIE_SECURE=false
```

Set the real secrets and admin variables as described above. `COOKIE_SECURE=false` is only for HTTP testing on a trusted LAN. When serving the dashboard through HTTPS, set `COOKIE_SECURE=true`.

When Qwen is moved onto the same VPS, change `QWEN_BASE_URL` to `http://127.0.0.1:8080/v1` and keep llama.cpp bound to loopback only.

## 3. Start and test

```bash
npm run check
npm start
```

Open `http://SERVER-IP:3000` if the service is bound to `0.0.0.0` and the firewall allows it, or put it behind your existing HTTPS reverse proxy/domain gateway. Log in with the admin username and password configured above.

Create a client API key in **API keys**. The full key is displayed once. Save it securely.

Test the public API from a trusted machine:

```bash
curl http://SERVER-IP:3000/v1/models \
  -H 'Authorization: Bearer YOUR_CLIENT_API_KEY'

curl http://SERVER-IP:3000/v1/chat/completions \
  -H 'Authorization: Bearer YOUR_CLIENT_API_KEY' \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "qwen-local",
    "messages": [{"role":"user","content":"Halo, perkenalkan dirimu."}],
    "max_tokens": 128
  }'
```

For streaming:

```bash
curl -N http://SERVER-IP:3000/v1/chat/completions \
  -H 'Authorization: Bearer YOUR_CLIENT_API_KEY' \
  -H 'Content-Type: application/json' \
  -d '{
    "model":"qwen-local",
    "stream":true,
    "messages":[{"role":"user","content":"Jelaskan Linux secara singkat."}],
    "max_tokens":128
  }'
```

## 4. API usage tracking notes

- Non-streaming requests are logged using the `usage` object returned by llama.cpp.
- Streaming requests try to enable `stream_options.include_usage=true` and inspect the final SSE usage chunk. Confirm your installed llama.cpp build supports this option.
- If upstream usage is missing or the stream is interrupted before usage arrives, the record is marked `unavailable` or `incomplete`. No token count is estimated.
- Input/output token totals are calculated from completed usage records. Failed requests still appear in logs, usually with usage marked unavailable.
- The daily token limit blocks later requests after the key's recorded daily usage reaches the configured limit. A request already in progress can exceed the limit because its final token count is not known before inference completes.
- `GET /v1/models` is authenticated but is not included in the chat-completion usage log.
- The admin dashboard API is protected by a separate admin session and is not part of the public client API.

## 5. Public access and security

Recommended production layout:

```text
Internet
  |
  | HTTPS domain / reverse proxy / provider domain proxy
  v
Qwen Dashboard + API Gateway (port 3000)
  |
  | private loopback only
  v
llama.cpp (127.0.0.1:8080)
```

Do not forward llama.cpp port 8080 directly to the public internet. Expose only the gateway. Use HTTPS. Keep `.env` private and out of Git. The provided API key names and passwords are examples only; generate fresh secrets on your server.

For a public deployment, ensure the provider's NAT port-forwarding/domain proxy can target the app's actual listening port. If the provider requires the app to listen on all interfaces, set `HOST=0.0.0.0`; otherwise keep it on `127.0.0.1` behind a local reverse proxy. Provider-specific NAT mapping must be confirmed in its panel.

If browser-based third-party clients need cross-origin access, add only their exact origins to `CORS_ALLOWED_ORIGINS` as a comma-separated list. Server-to-server API clients do not need browser CORS.

## 6. Run with systemd (optional)

Create a dedicated user and app folder, then adapt the included example unit:

```bash
sudo useradd --system --home /opt/qwen-ai-dashboard --shell /usr/sbin/nologin qwenapi
sudo chown -R qwenapi:qwenapi /opt/qwen-ai-dashboard
sudo cp systemd/qwen-dashboard.service.example /etc/systemd/system/qwen-dashboard.service
sudo systemctl daemon-reload
sudo systemctl enable --now qwen-dashboard
sudo systemctl status qwen-dashboard
```

The `.env` must be readable by the service user. If you use a different app path or service user, update the unit file first.

Logs:

```bash
sudo journalctl -u qwen-dashboard -f
```

## 7. Endpoints

### Public OpenAI-compatible API

- `GET /v1/models`
- `POST /v1/chat/completions`

### Admin dashboard API (requires admin session)

- `POST /admin/api/login`
- `POST /admin/api/logout`
- `GET /admin/api/session`
- `GET /admin/api/overview?days=7`
- `GET /admin/api/analytics?days=7`
- `GET /admin/api/usage?page=1&limit=20`
- `GET /admin/api/usage/export.csv`
- `GET /admin/api/keys`
- `POST /admin/api/keys`
- `PATCH /admin/api/keys/:id`
- `DELETE /admin/api/keys/:id` (revoke)
- `GET /admin/api/health`

## 8. Troubleshooting

**Dashboard reports Qwen offline**

- Confirm the laptop and Ubuntu Server can reach each other.
- On Ubuntu, test `curl http://192.168.18.50:8080/v1/models -H 'Authorization: Bearer YOUR_INTERNAL_KEY'`.
- Confirm llama.cpp is still running and listens on a LAN interface, not just `127.0.0.1` on the laptop.
- Check the laptop firewall allows port 8080 only from the Ubuntu Server IP.

**Login cookie is not retained**

- For local HTTP testing set `COOKIE_SECURE=false`.
- For HTTPS deployment set `COOKIE_SECURE=true`.
- If TLS terminates at a trusted reverse proxy and you need Express to trust it, set `TRUST_PROXY=true` only when the app is not directly reachable from untrusted networks.

**Usage shows unavailable**

- Check that the upstream JSON response includes `usage.prompt_tokens` and `usage.completion_tokens`.
- For streaming, check if the final SSE chunk includes usage. If not, dashboard marks it unavailable rather than inventing token counts.

# CF-Workers-TGProxy

**[English](#english) | [Русский](#russian)**

> Telegram WEB proxy (KWS) on Cloudflare Workers — a Worker that acts as a
> `td web-proxy` backend, relays traffic to Telegram's official
> `kws{1..5}[-1].web.telegram.org` endpoints, and needs no VPS or MTProxy backend.

---

<a name="english"></a>

# English

Telegram WEB proxy (KWS) on Cloudflare Workers.

The Worker acts as a backend for Telegram's WEB proxy type. A Telegram client
(Desktop / Android) opens a bridge page inside its WebView, opens one WebSocket
"lane" per logical stream, and the Worker strips the MTProxy transport
obfuscation layer and relays the payload to Telegram's official KWS endpoints.

## Upstream projects

The Worker script in this repository is a redistribution of **two** upstream
projects. Their code is incorporated into `telegram_webproxy.js`, and both are
GPL-3.0:

| Redistributed source | Role | Link |
| --- | --- | --- |
| [ToiCF/CF-Workers-TGProxy](https://github.com/ToiCF/CF-Workers-TGProxy) | original implementation — bridge page, session/bootstrap tokens, multi-lane WebSocket relay, MTProxy obfuscation re-signing, KWS dialing | [repo](https://github.com/ToiCF/CF-Workers-TGProxy) · [commit `9089a049`](https://github.com/ToiCF/CF-Workers-TGProxy/tree/9089a0496219ccbcfcaea261a98dd2a644b3757f) · [README](https://github.com/ToiCF/CF-Workers-TGProxy/blob/main/README.md) |
| [ricardo-le/cf-workers-tgproxy-personal](https://github.com/ricardo-le/cf-workers-tgproxy-personal) | v1.0.1 fixes — Durable Object session coordination, token renewal, bounded queues, WebKit `Origin: null` support | [repo](https://github.com/ricardo-le/cf-workers-tgproxy-personal) · [CHANGELOG](https://github.com/ricardo-le/cf-workers-tgproxy-personal/blob/main/CHANGELOG.md) · [audit of upstream](https://github.com/ricardo-le/cf-workers-tgproxy-personal/blob/main/docs/upstream-audit.md) |

The following two projects are **not** redistributed here — no code of theirs is
included. They are referenced as the protocol specification and as a
reference implementation:

| Reference | Role | Link |
| --- | --- | --- |
| [telegramdesktop/tproxy-server](https://github.com/telegramdesktop/tproxy-server) | official WEB proxy protocol specification (`PROTOCOL.md`) | [repo](https://github.com/telegramdesktop/tproxy-server) · [PROTOCOL.md](https://github.com/telegramdesktop/tproxy-server/blob/master/PROTOCOL.md) |
| [RTHeLL/tg-web-proxy](https://github.com/RTHeLL/tg-web-proxy) | reference implementation of the same protocol (Go) and client-side documentation | [repo](https://github.com/RTHeLL/tg-web-proxy) |

## Files

| File | Purpose |
| --- | --- |
| `telegram_webproxy.js` | the Worker script (Wrangler `main` entrypoint) |
| `wrangler.toml` | Wrangler config + `ProxyCoordinator` Durable Object |
| `diagnose-tgproxy.mjs` | end-to-end diagnostic against a real Telegram DC |
| `validate-full.mjs` | checks all 5 DCs, session renewal, lane stability |
| `busy-lane-test.mjs` | long-running lane test under continuous traffic |
| `verify_bridge.mjs` | verifies the bridge signature against the official vectors |
| `LICENSE` | GPL-3.0 |

## How it works

```
Telegram client (Desktop / Android)
  → loads bridge page  https://<host>/?bridge=<HMAC signature>
  → POST /api/v1/session           → session token, X-Carrier-Mode: websocket-lanes
  → GET  /api/v1/ws                → one lane per stream, subprotocol tproxy-lane-v1.<token>.<sid>
  → Worker: de-obfuscate → re-sign → dial wss://kws{1..5}[-1].web.telegram.org/apiws
```

The Worker only handles the transport layer. The inner MTProto payload stays
end-to-end encrypted between the client and Telegram.

## Requirements

- A Cloudflare account (the free Workers plan is enough).
- Node.js 22 or newer (for the diagnostic scripts only).
- A Telegram client that supports the **WEB** proxy type — Telegram Desktop
  ≥ 7.3.1, or an Android build with `WebProxyTransport`. Ordinary SOCKS5 /
  MTProxy clients cannot use this proxy type.

## Step-by-step setup

### 1. Get the code

```bash
git clone https://github.com/Ravva/cfwtgp.git
cd cfwtgp
```

### 2. Install and authenticate the Wrangler CLI

```bash
npm install -g wrangler      # or: npx wrangler@latest --version
wrangler login               # opens a browser for the OAuth login
wrangler whoami              # confirms the account and its Account ID
```

### 3. Point the config at your own Worker

Open `wrangler.toml` and set the Worker name:

```toml
name = "your-worker-name"     # <- change this
main = "telegram_webproxy.js"
compatibility_date = "2026-10-06"
workers_dev = true

[observability]
enabled = false

[durable_objects]
bindings = [
  { name = "SESSIONS", class_name = "ProxyCoordinator" },
]

[[migrations]]
tag = "v1"
new_sqlite_classes = ["ProxyCoordinator"]
```

### 4. Generate the two keys

`SECRET` is the client-facing proxy key. `BOOT` is the server-side token signing
key and is never handed to the client.

```bash
openssl rand -hex 16     # SECRET — 32 hex characters
openssl rand -hex 24     # BOOT   — 48 hex characters
```

Save both values; you need `SECRET` for the Telegram client later.

### 5. Upload the keys as encrypted secrets

```bash
wrangler secret put SECRET
wrangler secret put BOOT
```

Paste the value when prompted. Never commit them to the repository.

### 6. Deploy

```bash
wrangler deploy
```

The first deploy creates the SQLite Durable Object and its migration. Wrangler
prints the public URL, for example:

```
https://your-worker-name.<your-subdomain>.workers.dev
```

### 7. Check that the Worker is alive

```bash
curl https://your-worker-name.<your-subdomain>.workers.dev/health
```

Expected response:

```json
{"ok":true,"variant":"personal-fixed"}
```

If you get `500`, the `SECRET` or `BOOT` binding is missing or malformed
(`BOOT` must be at least 16 characters).

### 8. Connect the Telegram client

In the client's proxy settings choose the type **WEB** and fill in:

| Field | Value |
| --- | --- |
| Server | `your-worker-name.<your-subdomain>.workers.dev` — hostname only, no `https://`, no port, no path |
| Secret | the 32-hex `SECRET` from step 4 |
| Protocol / port | WEB always uses HTTPS / 443 |

Or open the proxy link directly in the client:

```text
tg://webproxy?server=your-worker-name.<your-subdomain>.workers.dev&secret=<SECRET>
```

The public `t.me` frontend does not register `/webproxy`, so prefer the `tg://`
form or the manual entry.

### 9. Optional: use your own domain

Add a Custom Domain in the Cloudflare dashboard under
**Workers & Pages → your worker → Settings → Domains & Routes**, or point a
CNAME at the `workers.dev` address. The host must resolve to Cloudflare.
Note that the bridge signature is bound to the hostname — after changing the
domain you must update the `server` field in the client too.

### 10. Verify the whole chain

```bash
node diagnose-tgproxy.mjs your-worker-name.<your-subdomain>.workers.dev
```

The script prompts for the secret (input is not echoed) and runs five stages:

```
[通过] 健康检查：HTTP 200，variant=personal-fixed
[通过] 桥页面与 SECRET 签名：已获得签名 bootstrap
[通过] Durable Object 会话：POST HTTP 200，响应头与 WELCOME 帧正确
[通过] Worker WebSocket：WebSocket 已升级，子协议正确
[通过] Telegram 上游协议响应：收到有效 resPQ，随机 nonce 校验通过（DC 2）
```

Each stage must pass. The last one performs a real MTProto handshake against
Telegram DC 2 and verifies the response nonce, so it proves the path from your
machine through the Worker up to Telegram is working.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `/health` returns `500` | missing or malformed `SECRET` / `BOOT` / `SESSIONS` | re-upload the secrets; check `BOOT` is ≥ 16 chars; redeploy |
| Bridge page is blank | expected — the root page is not a login page | open it only through a client that computes the bridge signature |
| `POST /api/v1/session` returns `503` | session quota reached (4 live sessions per host) | close the proxy on the other devices and wait for the idle lease to expire |
| `POST /api/v1/session` returns `404` | `SECRET` mismatch, rejected `Origin`, or malformed `HELLO` | confirm the client's secret matches the Worker exactly; check the `Origin` header |
| Client shows "connecting" forever | the client does not support the WEB proxy type | use Telegram Desktop ≥ 7.3.1 or a supported Android build |
| Frequent reconnects | an old deployment is still serving the client | redeploy, then disable and re-enable the proxy in the client so it reloads the bridge page |

Useful commands:

```bash
wrangler tail            # live request log
wrangler deployments list
node validate-full.mjs   # all DCs + renewal + lane stability
node busy-lane-test.mjs  # long lane test under continuous traffic
```

## Prompt for an AI agent (Wrangler CLI)

Paste the block below into any coding agent that has shell access. It makes the
agent provision the whole thing end to end through the Wrangler CLI, and it
forbids the agent from printing, logging, or committing your keys.

```text
You are setting up a Telegram WEB proxy (KWS) on Cloudflare Workers.

SOURCE OF TRUTH
- The Worker script is `telegram_webproxy.js` in this repository. It is a
  single-file ES module. Do NOT rewrite, refactor, or "improve" it — it is a
  GPL-3.0 redistribution of upstream projects whose protocol details are
  subtle (MTProxy obfuscation re-signing, AES-CTR keystream continuity,
  Durable Object session coordination).
- `wrangler.toml` holds the Durable Object binding and the SQLite migration.
  Only the `name` field should change.

GOAL
Deploy this Worker to my Cloudflare account and give me a working proxy link.

STEPS
1. Check the CLI: `wrangler --version`. If missing, run `npm install -g wrangler`.
2. Authenticate: `wrangler whoami`. If it fails, run `wrangler login` and wait
   for me to complete the browser OAuth flow. Do not attempt to log in for me.
3. Pick a Worker name. Ask me if I have not specified one; otherwise use it.
   Set it in `wrangler.toml` as `name = "<worker-name>"`.
4. Generate two independent keys with the system CSPRNG:
     SECRET = openssl rand -hex 16   (32 hex chars)
     BOOT   = openssl rand -hex 24   (48 hex chars)
   `SECRET` is the client-facing proxy key. `BOOT` is the server-side token
   signing key.
5. Upload them as encrypted secrets, one at a time:
     wrangler secret put SECRET
     wrangler secret put BOOT
   Pipe the value in without echoing it into logs or shell history.
6. Deploy: `wrangler deploy`. Note the printed workers.dev hostname.
7. Verify: `curl https://<hostname>/health` must return
   `{"ok":true,"variant":"personal-fixed"}`. A 500 means a binding is missing or
   malformed — check that SECRET and BOOT are set and that BOOT is >= 16 chars.
8. Run the bundled end-to-end diagnostic:
     node diagnose-tgproxy.mjs <hostname>
   It prompts for the secret and runs five stages (health, bridge signature,
   Durable Object session, WebSocket lane, real Telegram DC 2 resPQ with nonce
   verification). Every stage must pass. If a stage fails, diagnose it from the
   Worker source before changing anything.
9. Print the connection link for the Telegram client (WEB proxy type):
     tg://webproxy?server=<hostname>&secret=<SECRET>
   and tell me to set the client proxy type to WEB, server = hostname only
   (no https://, no port, no path), secret = SECRET, HTTPS/443.

SECURITY RULES — these are hard requirements
- NEVER print, echo, log, or write SECRET or BOOT into any file, including
  temporary files, shell transcripts, or the repository.
- NEVER commit them. They must exist only as Cloudflare encrypted secrets.
- It is fine to show me the final `tg://webproxy` link once, because that link
  is what I must paste into my own client. Everything else stays hidden.
- Do not read the values back out of Cloudflare to verify them; verify by
  running the diagnostic instead.
- Do not enable `observability` in `wrangler.toml` for a deployment I might
  share; request logging can capture credentials.
- Do not modify `telegram_webproxy.js`. If you believe a fix is required,
  explain the reasoning first and get my approval.

FINAL REPORT
Give me: the deployed hostname, the `/health` response, the pass/fail result
of each diagnostic stage, and the `tg://webproxy` link. State plainly which
secret values were never displayed.
```

## License

GPL-3.0 — see [LICENSE](LICENSE). Derived from the two redistributed sources
listed above (ToiCF/CF-Workers-TGProxy and ricardo-le/cf-workers-tgproxy-personal),
which are themselves GPL-3.0.

---

<a name="russian"></a>

# Русский

Telegram WEB proxy (KWS) на базе Cloudflare Workers.

Воркер выступает бэкендом для WEB-прокси типа в Telegram. Клиент Telegram
(Desktop / Android) открывает страницу-мост в своём WebView, поднимает по
одному WebSocket-«lane» на каждый логический поток, а воркер снимает транспортный
слой обфускации MTProxy и переадресует полезную нагрузку в официальные
KWS-эндпоинты Telegram. Отдельный VPS и MTProxy-бэкенд не нужны.

## Исходные репозитории

Скрипт воркера в этом репозитории — это распространение **двух** upstream-проектов.
Их код включён в `telegram_webproxy.js`, оба под лицензией GPL-3.0:

| Распространяемый исходник | Роль | Ссылка |
| --- | --- | --- |
| [ToiCF/CF-Workers-TGProxy](https://github.com/ToiCF/CF-Workers-TGProxy) | исходная реализация — страница-мост, bootstrap/session-токены, мульти-lane WebSocket-релей, пересборка обфускации MTProxy, дозвон до KWS | [репозиторий](https://github.com/ToiCF/CF-Workers-TGProxy) · [коммит `9089a049`](https://github.com/ToiCF/CF-Workers-TGProxy/tree/9089a0496219ccbcfcaea261a98dd2a644b3757f) · [README](https://github.com/ToiCF/CF-Workers-TGProxy/blob/main/README.md) |
| [ricardo-le/cf-workers-tgproxy-personal](https://github.com/ricardo-le/cf-workers-tgproxy-personal) | правки v1.0.1 — координация сессий в Durable Object, продление токена, ограниченные очереди, поддержка WebKit `Origin: null` | [репозиторий](https://github.com/ricardo-le/cf-workers-tgproxy-personal) · [CHANGELOG](https://github.com/ricardo-le/cf-workers-tgproxy-personal/blob/main/CHANGELOG.md) · [аудит upstream](https://github.com/ricardo-le/cf-workers-tgproxy-personal/blob/main/docs/upstream-audit.md) |

Следующие два проекта здесь **не распространяются** — их код не включён. Они
упомянуты как спецификация протокола и как референсная реализация:

| Референс | Роль | Ссылка |
| --- | --- | --- |
| [telegramdesktop/tproxy-server](https://github.com/telegramdesktop/tproxy-server) | официальная спецификация протокола WEB-прокси (`PROTOCOL.md`) | [репозиторий](https://github.com/telegramdesktop/tproxy-server) · [PROTOCOL.md](https://github.com/telegramdesktop/tproxy-server/blob/master/PROTOCOL.md) |
| [RTHeLL/tg-web-proxy](https://github.com/RTHeLL/tg-web-proxy) | референсная реализация того же протокола (Go) и документация по клиентской части | [репозиторий](https://github.com/RTHeLL/tg-web-proxy) |

## Файлы

| Файл | Назначение |
| --- | --- |
| `telegram_webproxy.js` | скрипт воркера (точка входа `main` в Wrangler) |
| `wrangler.toml` | конфигурация Wrangler + Durable Object `ProxyCoordinator` |
| `diagnose-tgproxy.mjs` | сквозная диагностика до реального DC Telegram |
| `validate-full.mjs` | проверка всех 5 DC, продления сессии и стабильности lane |
| `busy-lane-test.mjs` | длительный тест lane при непрерывном трафике |
| `verify_bridge.mjs` | сверка bridge-подписи с официальными векторами |
| `LICENSE` | GPL-3.0 |

## Как это работает

```
Клиент Telegram (Desktop / Android)
  → открывает страницу-мост  https://<хост>/?bridge=<HMAC-подпись>
  → POST /api/v1/session           → session-токен, X-Carrier-Mode: websocket-lanes
  → GET  /api/v1/ws                → по lane на поток, подпротокол tproxy-lane-v1.<token>.<sid>
  → Воркер: снимает обфускацию → пересобирает заголовок → дозвон wss://kws{1..5}[-1].web.telegram.org/apiws
```

Воркер работает только на транспортном уровне. Внутренняя полезная нагрузка
MTProto остаётся сквозным шифрованием между клиентом и Telegram.

## Требования

- Аккаунт Cloudflare (бесплатного тарифа Workers достаточно).
- Node.js 22 или новее (только для диагностических скриптов).
- Клиент Telegram с поддержкой типа прокси **WEB** — Telegram Desktop
  ≥ 7.3.1 либо Android-сборка с `WebProxyTransport`. Обычные SOCKS5 /
  MTProxy-клиенты этот тип прокси использовать не могут.

## Пошаговая настройка

### 1. Получите код

```bash
git clone https://github.com/Ravva/cfwtgp.git
cd cfwtgp
```

### 2. Установите и авторизуйте Wrangler CLI

```bash
npm install -g wrangler      # либо: npx wrangler@latest --version
wrangler login               # откроет браузер для OAuth-входа
wrangler whoami              # покажет аккаунт и его Account ID
```

### 3. Укажите своё имя воркера в конфиге

Откройте `wrangler.toml` и поменяйте имя:

```toml
name = "your-worker-name"     # <- измените это
main = "telegram_webproxy.js"
compatibility_date = "2026-10-06"
workers_dev = true

[observability]
enabled = false

[durable_objects]
bindings = [
  { name = "SESSIONS", class_name = "ProxyCoordinator" },
]

[[migrations]]
tag = "v1"
new_sqlite_classes = ["ProxyCoordinator"]
```

### 4. Сгенерируйте два ключа

`SECRET` — клиентский ключ прокси. `BOOT` — серверный ключ подписи токенов,
клиенту он никогда не передаётся.

```bash
openssl rand -hex 16     # SECRET — 32 hex-символа
openssl rand -hex 24     # BOOT   — 48 hex-символов
```

Сохраните оба значения: `SECRET` понадобится для клиента Telegram.

### 5. Загрузите ключи как зашифрованные секреты

```bash
wrangler secret put SECRET
wrangler secret put BOOT
```

Вставьте значение по запросу. Никогда не коммитьте их в репозиторий.

### 6. Задеплойте

```bash
wrangler deploy
```

При первом деплое создаются SQLite Durable Object и его миграция. Wrangler
напечатает публичный адрес, например:

```
https://your-worker-name.<your-subdomain>.workers.dev
```

### 7. Проверьте, что воркер жив

```bash
curl https://your-worker-name.<your-subdomain>.workers.dev/health
```

Ожидаемый ответ:

```json
{"ok":true,"variant":"personal-fixed"}
```

Если пришёл `500` — не привязан или неверно задан `SECRET` / `BOOT` / `SESSIONS`
(`BOOT` должен быть не короче 16 символов).

### 8. Подключите клиент Telegram

В настройках прокси клиента выберите тип **WEB** и заполните:

| Поле | Значение |
| --- | --- |
| Сервер | `your-worker-name.<your-subdomain>.workers.dev` — только имя хоста, без `https://`, без порта и без пути |
| Секрет | 32-hex `SECRET` из шага 4 |
| Протокол / порт | WEB всегда использует HTTPS / 443 |

Либо откройте ссылку прокси прямо в клиенте:

```text
tg://webproxy?server=your-worker-name.<your-subdomain>.workers.dev&secret=<SECRET>
```

Публичный фронтенд `t.me` не зарегистрировал маршрут `/webproxy`, поэтому
предпочтительнее форма `tg://` или ручной ввод.

### 9. При желании используйте свой домен

Добавьте Custom Domain в панели Cloudflare:
**Workers & Pages → ваш воркер → Settings → Domains & Routes**, либо
направьте CNAME на адрес `workers.dev`. Хост должен резолвиться в Cloudflare.
Учтите, что bridge-подпись привязана к имени хоста — после смены домена поле
`server` в клиенте тоже нужно обновить.

### 10. Проверьте всю цепочку

```bash
node diagnose-tgproxy.mjs your-worker-name.<your-subdomain>.workers.dev
```

Скрипт спросит секрет (ввод не отображается) и пройдёт пять этапов:

```
[通过] 健康检查：HTTP 200，variant=personal-fixed
[通过] 桥页面与 SECRET 签名：已获得签名 bootstrap
[通过] Durable Object 会话：POST HTTP 200，响应头与 WELCOME 帧正确
[通过] Worker WebSocket：WebSocket 已升级，子协议正确
[通过] Telegram 上游协议响应：收到有效 resPQ，随机 nonce 校验通过（DC 2）
```

Все этапы должны пройти. Последний выполняет настоящее MTProto-рукопожатие с DC 2
и сверяет nonce ответа, то есть подтверждает работоспособность пути от вашей
машины через воркер до Telegram.

## Диагностика проблем

| Симптом | Причина | Что делать |
| --- | --- | --- |
| `/health` отдаёт `500` | не привязан или неверно задан `SECRET` / `BOOT` / `SESSIONS` | перезалейте секреты; проверьте, что `BOOT` ≥ 16 символов; задеплойте заново |
| Страница-мост пустая | так и задумано — корневая страница не является страницей входа | открывайте её только из клиента, который вычисляет bridge-подпись |
| `POST /api/v1/session` отдаёт `503` | исчерпан лимит сессий (4 живые сессии на хост) | выключите прокси на других устройствах и дождитесь истечения idle-аренды |
| `POST /api/v1/session` отдаёт `404` | несовпадение `SECRET`, отклонённый `Origin` или некорректный `HELLO` | убедитесь, что секрет клиента точно совпадает с секретом воркера; проверьте заголовок `Origin` |
| Клиент вечно показывает «подключение» | клиент не поддерживает тип прокси WEB | используйте Telegram Desktop ≥ 7.3.1 или поддерживаемую Android-сборку |
| Частые переподключения | клиенту всё ещё отвечает старая версия | задеплойте заново, затем выключите и включите прокси в клиенте, чтобы он перезагрузил страницу-мост |

Полезные команды:

```bash
wrangler tail            # журнал запросов в реальном времени
wrangler deployments list
node validate-full.mjs   # все DC + продление сессии + стабильность lane
node busy-lane-test.mjs  # длительный тест lane при непрерывном трафике
```

## Промпт для ИИ-агента (Wrangler CLI)

Вставьте блок ниже в любого кодового агента, имеющего доступ к командной строке.
Он развернёт всю конструкцию через Wrangler CLI от начала до конца и запретит
агенту печатать, логировать или коммитить ваши ключи.

```text
You are setting up a Telegram WEB proxy (KWS) on Cloudflare Workers.

SOURCE OF TRUTH
- The Worker script is `telegram_webproxy.js` in this repository. It is a
  single-file ES module. Do NOT rewrite, refactor, or "improve" it — it is a
  GPL-3.0 redistribution of upstream projects whose protocol details are
  subtle (MTProxy obfuscation re-signing, AES-CTR keystream continuity,
  Durable Object session coordination).
- `wrangler.toml` holds the Durable Object binding and the SQLite migration.
  Only the `name` field should change.

GOAL
Deploy this Worker to my Cloudflare account and give me a working proxy link.

STEPS
1. Check the CLI: `wrangler --version`. If missing, run `npm install -g wrangler`.
2. Authenticate: `wrangler whoami`. If it fails, run `wrangler login` and wait
   for me to complete the browser OAuth flow. Do not attempt to log in for me.
3. Pick a Worker name. Ask me if I have not specified one; otherwise use it.
   Set it in `wrangler.toml` as `name = "<worker-name>"`.
4. Generate two independent keys with the system CSPRNG:
     SECRET = openssl rand -hex 16   (32 hex chars)
     BOOT   = openssl rand -hex 24   (48 hex chars)
   `SECRET` is the client-facing proxy key. `BOOT` is the server-side token
   signing key.
5. Upload them as encrypted secrets, one at a time:
     wrangler secret put SECRET
     wrangler secret put BOOT
   Pipe the value in without echoing it into logs or shell history.
6. Deploy: `wrangler deploy`. Note the printed workers.dev hostname.
7. Verify: `curl https://<hostname>/health` must return
   `{"ok":true,"variant":"personal-fixed"}`. A 500 means a binding is missing or
   malformed — check that SECRET and BOOT are set and that BOOT is >= 16 chars.
8. Run the bundled end-to-end diagnostic:
     node diagnose-tgproxy.mjs <hostname>
   It prompts for the secret and runs five stages (health, bridge signature,
   Durable Object session, WebSocket lane, real Telegram DC 2 resPQ with nonce
   verification). Every stage must pass. If a stage fails, diagnose it from the
   Worker source before changing anything.
9. Print the connection link for the Telegram client (WEB proxy type):
     tg://webproxy?server=<hostname>&secret=<SECRET>
   and tell me to set the client proxy type to WEB, server = hostname only
   (no https://, no port, no path), secret = SECRET, HTTPS/443.

SECURITY RULES — these are hard requirements
- NEVER print, echo, log, or write SECRET or BOOT into any file, including
  temporary files, shell transcripts, or the repository.
- NEVER commit them. They must exist only as Cloudflare encrypted secrets.
- It is fine to show me the final `tg://webproxy` link once, because that link
  is what I must paste into my own client. Everything else stays hidden.
- Do not read the values back out of Cloudflare to verify them; verify by
  running the diagnostic instead.
- Do not enable `observability` in `wrangler.toml` for a deployment I might
  share; request logging can capture credentials.
- Do not modify `telegram_webproxy.js`. If you believe a fix is required,
  explain the reasoning first and get my approval.

FINAL REPORT
Give me: the deployed hostname, the `/health` response, the pass/fail result
of each diagnostic stage, and the `tg://webproxy` link. State plainly which
secret values were never displayed.
```

## Лицензия

GPL-3.0 — см. [LICENSE](LICENSE). Произведено от двух распространяемых исходников,
перечисленных выше (ToiCF/CF-Workers-TGProxy и
ricardo-le/cf-workers-tgproxy-personal), которые сами распространяются под GPL-3.0.

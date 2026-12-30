import http from 'node:http'
import { readFileSync } from 'node:fs'
import { WebSocketServer, WebSocket } from 'ws'
import {
  openDatabase,
  SocialStore,
  SocialError,
  normalizeClientMsgId,
  normalizeBody,
} from './db.js'
import { resolveConfig } from './config.js'

const WELCOME_LIMIT = 100
const MAX_HISTORY_LIMIT = 100
const DEFAULT_HISTORY_LIMIT = 50
const HELLO_TIMEOUT_MS = 10_000
const RATE_WINDOW_MS = 10_000
const RATE_MAX_MESSAGES = 10
const MAX_PAYLOAD = 64 * 1024
const HEARTBEAT_MS = 30_000

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function sendJson(res, status, body) {
  const raw = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(raw),
    'cache-control': 'no-store',
  })
  res.end(raw)
}

function sendHtml(res, status, body) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

function invitePage() {
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Приглашение в DSH Social</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
         background: #111318; color: #e8eaf0; display: grid; place-items: center; min-height: 100vh; }
  main { max-width: 560px; padding: 32px; }
  h1 { font-size: 24px; margin: 0 0 12px; }
  p { color: #aab0bf; }
  code { background: #1d2029; padding: 2px 6px; border-radius: 6px; }
  button { font: inherit; padding: 10px 16px; border-radius: 8px; border: 0; cursor: pointer;
           background: #4d7cfe; color: white; }
  button:hover { background: #618cff; }
  #done { color: #7ee2a8; margin-left: 12px; }
</style>
</head>
<body>
<main>
  <h1>Тебя пригласили в DSH Social</h1>
  <p>Это ссылка-приглашение в текстовую общалку внутри DeepSeek Harness.</p>
  <ol>
    <li>Установи плагин <code>dsh-social</code> в DSH.</li>
    <li>Открой раздел <b>Social</b> в боковой панели.</li>
    <li>Вставь эту ссылку в поле «Ссылка-приглашение» и придумай ник.</li>
  </ol>
  <p><button id="copy" type="button">Скопировать ссылку</button><span id="done"></span></p>
  <p>Ссылка одноразовая: ею может воспользоваться только один человек.</p>
</main>
<script>
  var button = document.getElementById('copy');
  button.addEventListener('click', function () {
    var done = document.getElementById('done');
    var text = location.href;
    var finish = function () { done.textContent = 'Скопировано'; };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(finish, function () { window.prompt('Скопируй ссылку:', text); });
    } else {
      window.prompt('Скопируй ссылку:', text);
    }
  });
</script>
</body>
</html>`
}

/**
 * Start the DSH Social relay.
 *
 * @param {object} [options] overrides for resolveConfig(): port, host, dbPath,
 *   publicUrl, roomName, inviteTtlHours; optional `logger`.
 * @returns {Promise<{port:number, host:string, store:SocialStore, publicBase:string,
 *   config:object, close:()=>Promise<void>}>}
 */
export async function startRelay(options = {}) {
  const config = resolveConfig(options)
  const log = options.logger ?? console
  const db = openDatabase(config.dbPath)
  const store = new SocialStore(db)
  store.ensureRoom(config.roomName)

  /** @type {Map<WebSocket, {member:{id:string,nickname:string}}>} */
  const clients = new Map()
  /** @type {Map<string, Set<WebSocket>>} */
  const presence = new Map()
  /** @type {Map<string, {start:number, count:number}>} */
  const rateWindows = new Map()
  let closing = false
  let port = config.port

  function publicBase(req) {
    if (config.publicUrl) return config.publicUrl
    const host = req.headers.host || `localhost:${port}`
    const proto = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http'
    return `${proto}://${host}`
  }

  // PUBLIC_URL_FILE позволяет поменять публичный адрес без перезапуска relay:
  // полезно, когда туннель выдаёт новый https-адрес уже после старта сервера.
  function inviteBase(req) {
    if (config.publicUrlFile) {
      try {
        const fromFile = readFileSync(config.publicUrlFile, 'utf8').trim().replace(/\/+$/, '')
        if (fromFile) return fromFile
      } catch {
        /* файл ещё не записан — используем PUBLIC_URL / Host запроса */
      }
    }
    return publicBase(req)
  }

  function send(ws, payload) {
    if (ws.readyState !== WebSocket.OPEN) return
    try {
      ws.send(JSON.stringify(payload))
    } catch (error) {
      log.error?.('[dsh-social-relay] send failed:', error)
    }
  }

  function errorMessage(ws, code, message, extra = {}) {
    send(ws, { type: 'error', code, message, ...extra })
  }

  function fatal(ws, code, message) {
    errorMessage(ws, code, message, { fatal: true })
    truthfullyClose(ws, 4001, code)
  }

  function truthfullyClose(ws, code, reason) {
    try {
      ws.close(code, reason)
    } catch {
      /* ignore */
    }
  }

  function broadcast(payload, except = null) {
    const raw = JSON.stringify(payload)
    for (const sock of clients.keys()) {
      if (sock !== except && sock.readyState === WebSocket.OPEN) {
        try {
          sock.send(raw)
        } catch {
          /* the close event will clean it up */
        }
      }
    }
  }

  function detach(ws) {
    const entry = clients.get(ws)
    if (!entry) return
    clients.delete(ws)
    const set = presence.get(entry.member.id)
    if (set) {
      set.delete(ws)
      log.log?.(`[dsh-social-relay] ${entry.member.nickname}: сокет закрыт (осталось ${set.size})`)
      if (set.size === 0) {
        presence.delete(entry.member.id)
        broadcast({ type: 'presence', memberId: entry.member.id, nickname: entry.member.nickname, online: false })
      }
    }
  }

  const server = http.createServer((req, res) => {
    let url
    try {
      url = new URL(req.url, 'http://localhost')
    } catch {
      return sendJson(res, 400, { error: 'bad_request' })
    }
    if (req.method === 'GET' && url.pathname === '/healthz') {
      return sendJson(res, 200, { ok: true, service: 'dsh-social-relay' })
    }
    if (req.method === 'GET' && url.pathname === '/') {
      return sendJson(res, 200, {
        ok: true,
        service: 'dsh-social-relay',
        hint: 'Приглашения открываются по адресу /invite/<код>',
      })
    }
    if (req.method === 'GET' && url.pathname.startsWith('/invite/')) {
      const code = decodeURIComponent(url.pathname.slice('/invite/'.length))
      if (!code) return sendJson(res, 404, { error: 'not_found' })
      // Merely opening the page never consumes the invite.
      return sendHtml(res, 200, invitePage())
    }
    return sendJson(res, 404, { error: 'not_found' })
  })

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD })

  server.on('upgrade', (req, socket, head) => {
    let pathname
    try {
      pathname = new URL(req.url, 'http://localhost').pathname
    } catch {
      socket.destroy()
      return
    }
    if (pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req))
  })

  wss.on('connection', (ws, req) => {
    ws.isAlive = true
    ws.on('pong', () => {
      ws.isAlive = true
    })

    let phase = 'hello' // 'hello' -> 'ready' | 'closed'
    const helloTimer = setTimeout(() => {
      if (phase === 'hello') truthfullyClose(ws, 4008, 'hello timeout')
    }, HELLO_TIMEOUT_MS)
    helloTimer.unref?.()

    ws.on('close', () => {
      phase = 'closed'
      clearTimeout(helloTimer)
      detach(ws)
    })
    ws.on('error', () => {
      /* close follows */
    })

    function handleHello(message) {
      if (message.type !== 'hello') {
        errorMessage(ws, 'bad_request', 'Сначала отправьте hello')
        return
      }
      if (message.v !== 1) {
        fatal(ws, 'unsupported_version', 'Версия протокола не поддерживается')
        return
      }
      let row = null
      let issuedToken = null
      try {
        if (typeof message.token === 'string') {
          row = store.findMemberByToken(message.token)
          if (!row) {
            fatal(ws, 'unauthorized', 'Устройство не узнано — нужна новая ссылка-приглашение')
            return
          }
        } else if (typeof message.invite === 'string') {
          const result = store.redeemInvite(message.invite, message.nickname)
          row = { id: result.member.id, nickname: result.member.nickname }
          issuedToken = result.token
        } else {
          errorMessage(ws, 'bad_request', 'Нужен token или invite с ником')
          return
        }
      } catch (error) {
        if (error instanceof SocialError) {
          errorMessage(ws, error.code, error.message, {
            clientMsgId: typeof message.clientMsgId === 'string' ? message.clientMsgId : undefined,
          })
        } else {
          log.error?.('[dsh-social-relay] hello failed:', error)
          errorMessage(ws, 'internal', 'Ошибка сервера')
        }
        return
      }

      const member = { id: row.id, nickname: row.nickname }
      phase = 'ready'
      clearTimeout(helloTimer)
      clients.set(ws, { member })

      const firstSocket = !presence.has(member.id)
      let set = presence.get(member.id)
      if (!set) {
        set = new Set()
        presence.set(member.id, set)
      }
      set.add(ws)
      log.log?.(`[dsh-social-relay] ${member.nickname}: сокетов онлайн ${set.size}`)

      const members = store.listMembers().map((m) => ({
        id: m.id,
        nickname: m.nickname,
        online: presence.has(m.id),
      }))
      const room = store.room()
      const page = store.history({ limit: WELCOME_LIMIT })
      const welcome = {
        type: 'welcome',
        v: 1,
        room: { id: room.id, name: room.name },
        me: member,
        members,
        messages: page.messages,
        hasMore: page.hasMore,
      }
      if (issuedToken) welcome.token = issuedToken
      send(ws, welcome)
      if (firstSocket) {
        broadcast({ type: 'presence', memberId: member.id, nickname: member.nickname, online: true }, ws)
      }
    }

    function handleSend(member, message) {
      let clientMsgId
      let body
      try {
        clientMsgId = normalizeClientMsgId(message.clientMsgId)
        body = normalizeBody(message.body)
      } catch (error) {
        if (error instanceof SocialError) {
          errorMessage(ws, error.code, error.message, { clientMsgId: message.clientMsgId })
        } else {
          throw error
        }
        return
      }

      const existing = store.findMessageByClientId(member.id, clientMsgId)
      if (existing) {
        send(ws, {
          type: 'ack',
          clientMsgId,
          message: {
            id: Number(existing.id),
            memberId: existing.member_id,
            nickname: existing.nickname,
            body: existing.body,
            createdAt: Number(existing.created_at),
            clientMsgId: existing.client_msg_id,
          },
        })
        return
      }

      const now = Date.now()
      let window = rateWindows.get(member.id)
      if (!window || now - window.start >= RATE_WINDOW_MS) {
        window = { start: now, count: 0 }
        rateWindows.set(member.id, window)
      }
      if (window.count >= RATE_MAX_MESSAGES) {
        errorMessage(ws, 'rate_limited', 'Слишком часто. Попробуй чуть позже', {
          clientMsgId,
          retryAfterMs: Math.max(1, window.start + RATE_WINDOW_MS - now),
        })
        return
      }
      window.count += 1

      let result
      try {
        result = store.insertMessage(member, clientMsgId, body)
      } catch (error) {
        if (error instanceof SocialError) {
          errorMessage(ws, error.code, error.message, { clientMsgId })
        } else {
          log.error?.('[dsh-social-relay] send failed:', error)
          errorMessage(ws, 'internal', 'Не удалось сохранить сообщение', { clientMsgId })
        }
        return
      }
      send(ws, { type: 'ack', clientMsgId, message: result.message })
      if (!result.duplicate) {
        broadcast({ type: 'message', message: result.message }, ws)
      }
    }

    function handleHistoryRequest(message) {
      const beforeId = message.beforeId
      if (typeof beforeId !== 'number' || !Number.isFinite(beforeId)) {
        errorMessage(ws, 'bad_request', 'beforeId должен быть числом')
        return
      }
      let limit = DEFAULT_HISTORY_LIMIT
      if (message.limit !== undefined) {
        if (typeof message.limit !== 'number' || !Number.isFinite(message.limit)) {
          errorMessage(ws, 'bad_request', 'limit должен быть числом')
          return
        }
        limit = Math.floor(message.limit)
      }
      limit = Math.min(Math.max(limit, 1), MAX_HISTORY_LIMIT)
      const page = store.history({ beforeId: Math.floor(beforeId), limit })
      send(ws, { type: 'history', beforeId, messages: page.messages, hasMore: page.hasMore })
    }

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        errorMessage(ws, 'bad_request', 'Ожидается JSON-текст')
        return
      }
      let message
      try {
        message = JSON.parse(data.toString('utf8'))
      } catch {
        errorMessage(ws, 'bad_request', 'Некорректный JSON')
        return
      }
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        errorMessage(ws, 'bad_request', 'Ожидался объект')
        return
      }
      if (phase === 'closed') return
      if (phase === 'hello') {
        handleHello(message)
        return
      }
      const entry = clients.get(ws)
      if (!entry) return
      try {
        switch (message.type) {
          case 'send':
            handleSend(entry.member, message)
            break
          case 'history.request':
            handleHistoryRequest(message)
            break
          case 'invite.create': {
            const invite = store.createInvite({
              ttlHours: config.inviteTtlHours,
              createdBy: entry.member.id,
            })
            send(ws, {
              type: 'invite.created',
              url: `${inviteBase(req)}/invite/${invite.code}`,
              expiresAt: invite.expiresAt,
            })
            break
          }
          default:
            errorMessage(ws, 'bad_request', `Неизвестный тип сообщения: ${String(message.type)}`)
        }
      } catch (error) {
        log.error?.('[dsh-social-relay] handler failed:', error)
        errorMessage(ws, 'internal', 'Ошибка сервера')
      }
    })
  })

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate()
        continue
      }
      ws.isAlive = false
      try {
        ws.ping()
      } catch {
        /* ignore */
      }
    }
  }, HEARTBEAT_MS)
  heartbeat.unref?.()

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, config.host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (address && typeof address === 'object') port = address.port

  const publicBaseUrl = (config.publicUrl || `http://localhost:${port}`).replace(/\/+$/, '')

  async function close() {
    if (closing) return
    closing = true
    clearInterval(heartbeat)
    for (const ws of wss.clients) {
      try {
        ws.terminate()
      } catch {
        /* ignore */
      }
    }
    await new Promise((resolve) => wss.close(() => resolve()))
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(() => resolve()))
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }

  return { port, host: config.host, store, publicBase: publicBaseUrl, config, close, server }
}

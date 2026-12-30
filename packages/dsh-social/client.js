window.__ModuleLoader__.load({
  id: 'dsh-social',
  factory(require) {
    const React = require('react')
    const { useEffect, useRef, useState } = React
    const h = React.createElement

    const API_PATH = '/api/social/state'
    const MAX_MESSAGE_LENGTH = 2000
    const RECONNECT_DELAYS = [1000, 2000, 4000, 8000, 15000, 30000]
    const AVATAR_COLORS = ['#4d7cfe', '#8b6cf6', '#d9578a', '#cc8a2e', '#2f9f7f', '#2d92c4', '#c25b5b', '#6d8f3f']

    // ---------------------------------------------------------------- helpers

    function parseInviteLink(raw) {
      const text = String(raw == null ? '' : raw).trim()
      if (!text) return { error: 'Вставь ссылку-приглашение.' }
      let url
      try {
        url = new URL(text)
      } catch {
        return { error: 'Это не похоже на ссылку. Нужна ссылка вида https://…/invite/<код>.' }
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return { error: 'Нужна http(s)-ссылка вида https://…/invite/<код>.' }
      }
      const match = /^\/invite\/([A-Za-z0-9_-]{8,200})\/?$/.exec(url.pathname)
      if (!match) {
        return { error: 'В ссылке нет кода приглашения. Нужна ссылка вида https://…/invite/<код>.' }
      }
      return { baseUrl: url.origin, invite: match[1] }
    }

    function wsUrlFor(baseUrl) {
      if (baseUrl.slice(0, 8) === 'https://') return 'wss://' + baseUrl.slice(8) + '/ws'
      return 'ws://' + baseUrl.slice(7) + '/ws'
    }

    let msgCounter = 0
    function makeClientMsgId() {
      try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
          return crypto.randomUUID()
        }
      } catch {
        /* fall through */
      }
      msgCounter += 1
      const raw = 'm' + Date.now().toString(36) + msgCounter.toString(36) + Math.random().toString(36).slice(2, 10)
      return raw.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48)
    }

    function hashString(value) {
      let hash = 0
      const text = String(value || '')
      for (let i = 0; i < text.length; i += 1) {
        hash = (hash * 31 + text.charCodeAt(i)) >>> 0
      }
      return hash
    }

    function colorFor(memberId) {
      return AVATAR_COLORS[hashString(memberId) % AVATAR_COLORS.length]
    }

    function initialsFor(nickname) {
      const chars = Array.from(String(nickname || '?').trim())
      return chars.slice(0, 2).join('').toUpperCase()
    }

    function formatTime(ts) {
      return new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
    }

    function dateKey(ts) {
      const d = new Date(ts)
      return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate()
    }

    function sameDay(a, b) {
      return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
    }

    function dayLabel(ts) {
      const d = new Date(ts)
      const now = new Date()
      if (sameDay(d, now)) return 'Сегодня'
      const yesterday = new Date(now)
      yesterday.setDate(now.getDate() - 1)
      if (sameDay(d, yesterday)) return 'Вчера'
      return d.toLocaleDateString('ru-RU', {
        day: 'numeric',
        month: 'long',
        year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric',
      })
    }

    function mergeMessages(existing, incoming) {
      if (!incoming || incoming.length === 0) return existing
      const byId = new Map(existing.map((m) => [m.id, m]))
      for (const m of incoming) byId.set(m.id, m)
      return Array.from(byId.values()).sort((a, b) => a.id - b.id)
    }

    async function copyText(text) {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text)
          return true
        }
      } catch {
        /* try the legacy path below */
      }
      try {
        const area = document.createElement('textarea')
        area.value = text
        area.style.position = 'fixed'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        const ok = document.execCommand('copy')
        area.remove()
        return ok
      } catch {
        return false
      }
    }

    async function requestJson(path, init) {
      const options = Object.assign({}, init || {})
      options.headers = Object.assign({ accept: 'application/json' }, options.body ? { 'content-type': 'application/json' } : {}, options.headers || {})
      const response = await fetch(path, options)
      let data = null
      try {
        data = await response.json()
      } catch {
        /* not json */
      }
      if (!response.ok) {
        const error = new Error((data && data.error) || 'HTTP ' + response.status)
        error.status = response.status
        throw error
      }
      return data
    }

    // ------------------------------------------------------------- controller

    function createController() {
      let snapshot = {
        phase: 'boot',
        identity: null,
        connection: 'idle',
        room: null,
        me: null,
        members: [],
        messages: [],
        pending: [],
        hasMore: false,
        loadingMore: false,
        inviteLoading: false,
        inviteLink: null,
        onboarding: { busy: false, error: null },
        toast: null,
      }
      const listeners = new Set()
      let socket = null
      let reconnectTimer = null
      let reconnectAttempt = 0
      let toastTimer = null
      let toastSeq = 0
      let initialized = false

      function getSnapshot() {
        return snapshot
      }

      function notify() {
        for (const listener of listeners) listener()
      }

      function emit(patch) {
        snapshot = Object.assign({}, snapshot, patch)
        notify()
      }

      function subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }

      function showToast(text, kind) {
        toastSeq += 1
        const id = toastSeq
        snapshot = Object.assign({}, snapshot, { toast: { id, text, kind: kind || 'info' } })
        notify()
        clearTimeout(toastTimer)
        toastTimer = setTimeout(() => {
          if (snapshot.toast && snapshot.toast.id === id) emit({ toast: null })
        }, 6000)
      }

      function clearToast() {
        clearTimeout(toastTimer)
        emit({ toast: null })
      }

      function welcomePatch(message) {
        const incoming = message.messages || []
        const merged = mergeMessages(snapshot.messages, incoming)
        const previousOldest = snapshot.messages.length ? snapshot.messages[0].id : null
        let hasMore = Boolean(message.hasMore)
        if (previousOldest !== null && merged.length && merged[0].id < previousOldest) {
          hasMore = snapshot.hasMore
        }
        const delivered = new Set(incoming.map((m) => m.clientMsgId).filter(Boolean))
        const pending = snapshot.pending.filter((item) => !delivered.has(item.clientMsgId))
        return {
          room: message.room,
          me: message.me,
          members: message.members || [],
          messages: merged,
          hasMore,
          pending,
        }
      }

      function scheduleReconnect() {
        if (reconnectTimer) return
        const index = Math.min(reconnectAttempt, RECONNECT_DELAYS.length - 1)
        const delay = RECONNECT_DELAYS[index] + Math.floor(Math.random() * 300)
        reconnectAttempt += 1
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null
          if (snapshot.phase === 'chat' && snapshot.identity) startChatSocket(snapshot.identity)
        }, delay)
      }

      function handleSocketClosed() {
        socket = null
        if (snapshot.phase !== 'chat' || !snapshot.identity) return
        snapshot = Object.assign({}, snapshot, { connection: 'reconnecting' })
        notify()
        scheduleReconnect()
      }

      function sendPending() {
        if (!socket || socket.readyState !== 1 || snapshot.connection !== 'online') return
        let changed = false
        const pending = snapshot.pending.map((item) => {
          if (item.sent || item.error) return item
          try {
            socket.send(JSON.stringify({ type: 'send', clientMsgId: item.clientMsgId, body: item.body }))
            changed = true
            return Object.assign({}, item, { sent: true })
          } catch {
            return item
          }
        })
        if (changed) {
          snapshot = Object.assign({}, snapshot, { pending })
          notify()
        }
      }

      function handleServerError(message) {
        if (message.code === 'unauthorized') {
          sessionLost(message.message)
          return
        }
        if (message.clientMsgId) {
          const index = snapshot.pending.findIndex((item) => item.clientMsgId === message.clientMsgId)
          if (index >= 0) {
            const next = snapshot.pending.slice()
            if (message.code === 'rate_limited') {
              next[index] = Object.assign({}, next[index], { sent: true, error: null })
              snapshot = Object.assign({}, snapshot, { pending: next })
              notify()
              const wait = Math.max(200, Number(message.retryAfterMs) || 1000)
              const id = message.clientMsgId
              setTimeout(() => {
                const at = snapshot.pending.findIndex((p) => p.clientMsgId === id)
                if (at < 0) return
                const updated = snapshot.pending.slice()
                updated[at] = Object.assign({}, updated[at], { sent: false })
                snapshot = Object.assign({}, snapshot, { pending: updated })
                notify()
                sendPending()
              }, wait)
              return
            }
            next[index] = Object.assign({}, next[index], {
              sent: true,
              error: message.message || message.code || 'Ошибка',
            })
            snapshot = Object.assign({}, snapshot, { pending: next })
            notify()
            return
          }
        }
        if (snapshot.inviteLoading) {
          snapshot = Object.assign({}, snapshot, { inviteLoading: false })
          notify()
        }
        showToast(message.message || 'Ошибка сервера', 'error')
      }

      function handleChatMessage(message) {
        switch (message.type) {
          case 'message': {
            const merged = mergeMessages(snapshot.messages, [message.message])
            const pending = snapshot.pending.filter((item) => item.clientMsgId !== message.message.clientMsgId)
            emit({ messages: merged, pending })
            break
          }
          case 'ack': {
            const merged = mergeMessages(snapshot.messages, [message.message])
            const pending = snapshot.pending.filter((item) => item.clientMsgId !== message.clientMsgId)
            emit({ messages: merged, pending })
            break
          }
          case 'presence': {
            let seen = false
            const members = snapshot.members.map((m) => {
              if (m.id !== message.memberId) return m
              seen = true
              return Object.assign({}, m, { nickname: message.nickname || m.nickname, online: Boolean(message.online) })
            })
            if (!seen && message.online) {
              members.push({ id: message.memberId, nickname: message.nickname, online: true })
            }
            emit({ members })
            break
          }
          case 'history': {
            emit({
              messages: mergeMessages(snapshot.messages, message.messages || []),
              hasMore: Boolean(message.hasMore),
              loadingMore: false,
            })
            break
          }
          case 'invite.created': {
            emit({
              inviteLoading: false,
              inviteLink: { url: message.url, expiresAt: message.expiresAt || null },
            })
            break
          }
          case 'error': {
            handleServerError(message)
            break
          }
          default:
            break
        }
      }

      function startChatSocket(identity) {
        if (socket) {
          try {
            socket.onclose = null
            socket.close()
          } catch {
            /* ignore */
          }
        }
        let ws
        try {
          ws = new WebSocket(wsUrlFor(identity.baseUrl))
        } catch {
          emit({ connection: 'reconnecting' })
          scheduleReconnect()
          return
        }
        socket = ws
        let welcomed = false
        ws.onopen = () => {
          try {
            ws.send(JSON.stringify({ type: 'hello', v: 1, token: identity.token }))
          } catch {
            /* close follows */
          }
        }
        ws.onmessage = (event) => {
          let message
          try {
            message = JSON.parse(event.data)
          } catch {
            return
          }
          if (!message || typeof message !== 'object') return
          if (!welcomed) {
            if (message.type === 'welcome') {
              welcomed = true
              reconnectAttempt = 0
              if (reconnectTimer) {
                clearTimeout(reconnectTimer)
                reconnectTimer = null
              }
              const patch = welcomePatch(message)
              patch.pending = patch.pending.map((item) => (item.error ? item : Object.assign({}, item, { sent: false })))
              snapshot = Object.assign({}, snapshot, patch, { connection: 'online', loadingMore: false })
              notify()
              sendPending()
              return
            }
            if (message.type === 'error') handleServerError(message)
            return
          }
          handleChatMessage(message)
        }
        ws.onclose = () => {
          if (socket === ws) handleSocketClosed()
        }
        ws.onerror = () => {}
      }

      function sessionLost(serverMessage) {
        if (reconnectTimer) {
          clearTimeout(reconnectTimer)
          reconnectTimer = null
        }
        const old = socket
        socket = null
        if (old) {
          old.onclose = null
          old.onmessage = null
          try {
            old.close()
          } catch {
            /* ignore */
          }
        }
        reconnectAttempt = 0
        snapshot = Object.assign({}, snapshot, {
          phase: 'onboard',
          identity: null,
          connection: 'idle',
          room: null,
          me: null,
          members: [],
          messages: [],
          pending: [],
          hasMore: false,
          loadingMore: false,
          inviteLink: null,
          inviteLoading: false,
          toast: null,
          onboarding: {
            busy: false,
            error: serverMessage || 'Сервер не узнал это устройство. Нужна новая ссылка-приглашение.',
          },
        })
        notify()
        void clearStoredIdentity()
      }

      async function clearStoredIdentity() {
        try {
          await requestJson(API_PATH, { method: 'DELETE' })
        } catch {
          /* ignore */
        }
      }

      async function saveIdentity(identity) {
        try {
          await requestJson(API_PATH, { method: 'PUT', body: JSON.stringify({ identity }) })
        } catch {
          showToast('Вход выполнен, но сохранить его не удалось — после перезапуска DSH придётся войти заново.', 'error')
        }
      }

      function init() {
        if (initialized) return
        initialized = true
        void (async () => {
          let identity = null
          try {
            const data = await requestJson(API_PATH)
            identity = data && data.identity ? data.identity : null
          } catch {
            snapshot = Object.assign({}, snapshot, { phase: 'onboard' })
            notify()
            showToast('Не удалось прочитать сохранённый вход. Придётся войти заново.', 'error')
            return
          }
          if (identity) {
            snapshot = Object.assign({}, snapshot, { phase: 'chat', identity, connection: 'connecting' })
            notify()
            startChatSocket(identity)
          } else {
            emit({ phase: 'onboard' })
          }
        })()
      }

      function join(linkText, nickname) {
        if (snapshot.onboarding.busy) return
        const parsed = parseInviteLink(linkText)
        const nick = String(nickname == null ? '' : nickname).trim()
        if (parsed.error) {
          emit({ onboarding: { busy: false, error: parsed.error } })
          return
        }
        if (!nick) {
          emit({ onboarding: { busy: false, error: 'Придумай ник — его увидят остальные.' } })
          return
        }
        if (Array.from(nick).length > 32) {
          emit({ onboarding: { busy: false, error: 'Ник длиннее 32 символов.' } })
          return
        }
        emit({ onboarding: { busy: true, error: null } })
        let ws
        try {
          ws = new WebSocket(wsUrlFor(parsed.baseUrl))
        } catch {
          emit({ onboarding: { busy: false, error: 'Не получилось открыть соединение с сервером.' } })
          return
        }
        let welcomed = false
        let finished = false
        const fail = (text) => {
          if (finished) return
          finished = true
          try {
            ws.onclose = null
            ws.close()
          } catch {
            /* ignore */
          }
          emit({ onboarding: { busy: false, error: text } })
        }
        const timer = setTimeout(() => fail('Сервер не отвечает. Проверь ссылку и попробуй ещё раз.'), 12000)
        ws.onopen = () => {
          try {
            ws.send(JSON.stringify({ type: 'hello', v: 1, invite: parsed.invite, nickname: nick }))
          } catch {
            /* ignore */
          }
        }
        ws.onerror = () => {}
        ws.onclose = () => {
          if (!welcomed) {
            clearTimeout(timer)
            fail('Не удалось подключиться к серверу. Проверь ссылку-приглашение.')
          }
        }
        ws.onmessage = (event) => {
          let message
          try {
            message = JSON.parse(event.data)
          } catch {
            return
          }
          if (!message || typeof message !== 'object') return
          if (welcomed) {
            handleChatMessage(message)
            return
          }
          if (message.type === 'error') {
            clearTimeout(timer)
            fail(message.message || 'Не удалось войти.')
            return
          }
          if (message.type !== 'welcome') return
          welcomed = true
          finished = true
          clearTimeout(timer)
          const identity = {
            baseUrl: parsed.baseUrl,
            token: message.token,
            memberId: message.me.id,
            nickname: message.me.nickname,
          }
          socket = ws
          ws.onclose = () => {
            if (socket === ws) handleSocketClosed()
          }
          reconnectAttempt = 0
          const patch = welcomePatch(message)
          snapshot = Object.assign({}, snapshot, patch, {
            phase: 'chat',
            identity,
            connection: 'online',
            onboarding: { busy: false, error: null },
            toast: null,
          })
          notify()
          void saveIdentity(identity)
          sendPending()
        }
      }

      function send(text) {
        const body = String(text == null ? '' : text).trim()
        if (snapshot.phase !== 'chat') return false
        if (!body) return false
        if (Array.from(body).length > MAX_MESSAGE_LENGTH) return false
        const item = {
          clientMsgId: makeClientMsgId(),
          body,
          createdAt: Date.now(),
          sent: false,
          error: null,
        }
        snapshot = Object.assign({}, snapshot, { pending: snapshot.pending.concat([item]) })
        notify()
        sendPending()
        return true
      }

      function dismissPending(clientMsgId) {
        emit({ pending: snapshot.pending.filter((item) => item.clientMsgId !== clientMsgId) })
      }

      function loadMore() {
        if (snapshot.loadingMore || !snapshot.hasMore) return
        if (!socket || socket.readyState !== 1 || snapshot.connection !== 'online') return
        const first = snapshot.messages.length ? snapshot.messages[0] : null
        if (!first) return
        emit({ loadingMore: true })
        try {
          socket.send(JSON.stringify({ type: 'history.request', beforeId: first.id, limit: 50 }))
        } catch {
          emit({ loadingMore: false })
        }
      }

      function requestInvite() {
        if (snapshot.inviteLoading || snapshot.connection !== 'online' || !socket) return
        emit({ inviteLoading: true })
        try {
          socket.send(JSON.stringify({ type: 'invite.create' }))
        } catch {
          emit({ inviteLoading: false })
        }
      }

      function dismissInvite() {
        emit({ inviteLink: null })
      }

      async function logout() {
        if (reconnectTimer) {
          clearTimeout(reconnectTimer)
          reconnectTimer = null
        }
        const old = socket
        socket = null
        if (old) {
          old.onclose = null
          old.onmessage = null
          try {
            old.close()
          } catch {
            /* ignore */
          }
        }
        reconnectAttempt = 0
        snapshot = Object.assign({}, snapshot, {
          phase: 'onboard',
          identity: null,
          connection: 'idle',
          room: null,
          me: null,
          members: [],
          messages: [],
          pending: [],
          hasMore: false,
          loadingMore: false,
          inviteLink: null,
          inviteLoading: false,
          onboarding: { busy: false, error: null },
          toast: null,
        })
        notify()
        await clearStoredIdentity()
      }

      function handleOnline() {
        if (snapshot.phase !== 'chat' || !snapshot.identity) return
        if (snapshot.connection === 'online' || socket) return
        if (reconnectTimer) {
          clearTimeout(reconnectTimer)
          reconnectTimer = null
        }
        reconnectAttempt = 0
        startChatSocket(snapshot.identity)
      }

      return {
        getSnapshot,
        subscribe,
        init,
        join,
        send,
        dismissPending,
        loadMore,
        requestInvite,
        dismissInvite,
        logout,
        clearToast,
        handleOnline,
      }
    }

    // ------------------------------------------------------------------- css

    const CSS = `
.dsh-social-page {
  --dss-bg: var(--dsw-alias-bg-layer-1, #ffffff);
  --dss-text: var(--dsw-alias-label-primary, #1c1d21);
  --dss-muted: var(--dsw-alias-label-secondary, #6b7280);
  --dss-border: var(--dsw-alias-border-l1, rgba(120,120,130,.22));
  --dss-accent: var(--dsw-alias-link, #4d7cfe);
  --dss-brand: var(--dsw-alias-button-primary-fill, #1f1f1f);
  --dss-brand-fg: var(--dsw-alias-label-primary-foreground, #ffffff);
  --dss-brand-hover: var(--dsw-alias-button-primary-hover, #3a3a3a);
  --dss-brand-dimmed: var(--dsw-alias-button-primary-dimmed, #e5e5e5);
  --dss-hover: var(--dsw-alias-interactive-bg-hover, rgba(120,120,130,.12));
  --dss-error: var(--dsw-alias-state-error-primary, #d64545);
  display: flex; flex-direction: column; flex: 1 1 auto;
  height: 100%; min-height: 0; position: relative; overflow: hidden;
  background: var(--dss-bg); color: var(--dss-text);
  font-size: 14px; line-height: 1.45;
  box-sizing: border-box;
}
.dsh-social-page *, .dsh-social-page *::before, .dsh-social-page *::after { box-sizing: border-box; }
.dsh-social-centered { flex: 1 1 auto; display: flex; align-items: center; justify-content: center; color: var(--dss-muted); }
.dsh-social-onboard { flex: 1 1 auto; display: flex; align-items: center; justify-content: center; padding: 24px; overflow: auto; }
.dsh-social-card { width: min(430px, 100%); display: flex; flex-direction: column; gap: 12px;
  padding: 28px; border: 1px solid var(--dss-border); border-radius: 16px; background: var(--dss-bg); }
.dsh-social-card-icon { width: 54px; height: 54px; border-radius: 16px; display: flex; align-items: center; justify-content: center;
  background: var(--dss-accent); color: #fff; }
.dsh-social-title { margin: 4px 0 0; font-size: 22px; font-weight: 650; letter-spacing: -.01em; }
.dsh-social-lead { margin: 0 0 6px; color: var(--dss-muted); font-size: 13px; }
.dsh-social-field { display: flex; flex-direction: column; gap: 5px; font-size: 12px; color: var(--dss-muted); }
.dsh-social-field input {
  font: inherit; font-size: 14px; color: var(--dss-text); background: transparent;
  border: 1px solid var(--dss-border); border-radius: 9px; padding: 9px 11px; outline: none;
}
.dsh-social-field input:focus { border-color: var(--dss-accent); }
.dsh-social-error { color: var(--dss-error); font-size: 12px; }
.dsh-social-hint { color: var(--dss-muted); font-size: 11.5px; }
.dsh-social-primary {
  font: inherit; font-weight: 550; border: 0; border-radius: 10px; padding: 10px 16px;
  background: var(--dss-brand); color: var(--dss-brand-fg); cursor: pointer;
}
.dsh-social-primary:hover:not(:disabled) { background: var(--dss-brand-hover); }
.dsh-social-primary:disabled { background: var(--dss-brand-dimmed); color: var(--dss-muted); cursor: default; }
.dsh-social-btn {
  font: inherit; font-size: 12.5px; color: var(--dss-text); background: transparent;
  border: 1px solid var(--dss-border); border-radius: 8px; padding: 6px 10px; cursor: pointer;
}
.dsh-social-btn:hover:not(:disabled) { background: var(--dss-hover); }
.dsh-social-btn:disabled { opacity: .45; cursor: default; }
.dsh-social-header { display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 12px 18px; border-bottom: 1px solid var(--dss-border); flex: none; }
.dsh-social-room { font-size: 16px; font-weight: 600; }
.dsh-social-status { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--dss-muted); margin-top: 1px; }
.dsh-social-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--dss-muted); display: inline-block; }
.dsh-social-status.is-online .dsh-social-dot { background: #2eab68; }
.dsh-social-actions { display: flex; gap: 8px; flex: none; }
.dsh-social-invite { display: flex; gap: 8px; align-items: center; padding: 8px 18px; border-bottom: 1px solid var(--dss-border); flex: none; }
.dsh-social-invite input { flex: 1 1 auto; min-width: 0; font: inherit; font-size: 12px; padding: 6px 9px;
  border: 1px solid var(--dss-border); border-radius: 8px; background: transparent; color: var(--dss-text); }
.dsh-social-confirm { display: flex; gap: 8px; align-items: center; padding: 8px 18px; font-size: 12px;
  border-bottom: 1px solid var(--dss-border); color: var(--dss-muted); flex: none; }
.dsh-social-confirm .dsh-social-btn.is-danger { color: var(--dss-error); border-color: var(--dss-error); }
.dsh-social-body { flex: 1 1 auto; min-height: 0; display: flex; }
.dsh-social-messages { flex: 1 1 auto; min-width: 0; overflow-y: auto; padding: 14px 18px 18px;
  display: flex; flex-direction: column; gap: 8px; }
.dsh-social-empty { margin: auto; color: var(--dss-muted); font-size: 13px; }
.dsh-social-more { align-self: center; font: inherit; font-size: 12px; color: var(--dss-muted); background: transparent;
  border: 0; cursor: pointer; padding: 4px 12px; border-radius: 8px; }
.dsh-social-more:hover { background: var(--dss-hover); }
.dsh-social-day { align-self: center; font-size: 11px; color: var(--dss-muted); padding: 2px 10px;
  border-radius: 10px; background: var(--dss-hover); }
.dsh-social-row { display: flex; align-items: flex-start; gap: 9px; max-width: 100%; }
.dsh-social-row.is-mine { flex-direction: row-reverse; }
.dsh-social-avatar { flex: none; width: 30px; height: 30px; border-radius: 50%; display: flex; align-items: center;
  justify-content: center; color: #fff; font-size: 12px; font-weight: 600; margin-top: 2px; user-select: none; }
.dsh-social-bubble { max-width: min(680px, 78%); padding: 7px 11px 8px; border-radius: 12px;
  background: var(--dss-hover); min-width: 0; }
.dsh-social-row.is-mine .dsh-social-bubble { background: color-mix(in srgb, var(--dss-accent) 16%, transparent); }
.dsh-social-meta { display: flex; gap: 8px; align-items: baseline; font-size: 12px; margin-bottom: 1px; }
.dsh-social-author { font-weight: 600; }
.dsh-social-time { color: var(--dss-muted); font-size: 11px; }
.dsh-social-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.dsh-social-row.is-pending .dsh-social-bubble { opacity: .68; }
.dsh-social-linkbtn { font: inherit; font-size: 11px; color: var(--dss-error); background: transparent; border: 0; padding: 0; cursor: pointer; }
.dsh-social-members { flex: none; width: 196px; border-left: 1px solid var(--dss-border); padding: 14px 12px;
  overflow-y: auto; font-size: 12px; }
.dsh-social-members-title { color: var(--dss-muted); font-size: 11px; margin-bottom: 8px; }
.dsh-social-members ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.dsh-social-members li { display: flex; align-items: center; gap: 7px; min-width: 0; }
.dsh-social-members li.is-offline { opacity: .55; }
.dsh-social-mdot { width: 6px; height: 6px; border-radius: 50%; background: var(--dss-muted); flex: none; }
.dsh-social-mdot.is-online { background: #2eab68; }
.dsh-social-mname { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-social-composer { flex: none; border-top: 1px solid var(--dss-border); padding: 10px 14px 10px; }
.dsh-social-composer-row { display: flex; gap: 10px; align-items: flex-end; }
.dsh-social-input {
  flex: 1 1 auto; min-width: 0; font: inherit; color: var(--dss-text); background: transparent;
  border: 1px solid var(--dss-border); border-radius: 10px; padding: 9px 12px;
  resize: none; outline: none; min-height: 38px; max-height: 132px; line-height: 1.35; overflow-y: auto;
}
.dsh-social-input:focus { border-color: var(--dss-accent); }
.dsh-social-composer-side { flex: none; display: flex; flex-direction: column; align-items: flex-end; gap: 4px; }
.dsh-social-count { color: var(--dss-muted); font-size: 11px; min-height: 14px; }
.dsh-social-count.is-over { color: var(--dss-error); }
.dsh-social-footnote { color: var(--dss-muted); font-size: 11px; margin-top: 5px; }
.dsh-social-toast { position: absolute; top: 12px; left: 50%; transform: translateX(-50%); z-index: 10;
  display: flex; align-items: center; gap: 10px; max-width: 86%; padding: 8px 12px;
  border: 1px solid var(--dss-border); border-radius: 10px; background: var(--dss-bg);
  box-shadow: 0 4px 20px rgba(0,0,0,.16); font-size: 12.5px; }
.dsh-social-toast.is-error { border-color: var(--dss-error); }
.dsh-social-toast button { border: 0; background: transparent; color: var(--dss-muted); cursor: pointer; font-size: 16px; line-height: 1; }
@media (max-width: 760px) { .dsh-social-members { display: none; } }
`

    // ------------------------------------------------------------- components

    function SocialIcon({ size = 20 }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('path', {
          d: 'M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z',
        }),
      )
    }

    function useSnapshot(controller) {
      const [snap, setSnap] = useState(controller.getSnapshot())
      useEffect(() => controller.subscribe(() => setSnap(controller.getSnapshot())), [controller])
      return snap
    }

    function OnboardingView({ state, controller }) {
      const [link, setLink] = useState('')
      const [nick, setNick] = useState('')
      const busy = state.onboarding.busy
      const error = state.onboarding.error

      function submit(event) {
        event.preventDefault()
        if (busy) return
        controller.join(link, nick)
      }

      return h(
        'div',
        { className: 'dsh-social-onboard' },
        h(
          'form',
          { className: 'dsh-social-card', onSubmit: submit },
          h('div', { className: 'dsh-social-card-icon' }, h(SocialIcon, { size: 30 })),
          h('h1', { className: 'dsh-social-title' }, 'DSH Social'),
          h(
            'p',
            { className: 'dsh-social-lead' },
            'Текстовая общалка для своих — прямо в DSH. Вставь ссылку-приглашение, которую тебе дали, и придумай ник.',
          ),
          h(
            'label',
            { className: 'dsh-social-field' },
            h('span', null, 'Ссылка-приглашение'),
            h('input', {
              value: link,
              onChange: (event) => setLink(event.target.value),
              placeholder: 'https://…/invite/…',
              autoFocus: true,
              spellCheck: false,
              disabled: busy,
              'aria-label': 'Ссылка-приглашение',
            }),
          ),
          h(
            'label',
            { className: 'dsh-social-field' },
            h('span', null, 'Ник'),
            h('input', {
              value: nick,
              onChange: (event) => setNick(event.target.value),
              placeholder: 'Как тебя показывать',
              maxLength: 32,
              disabled: busy,
              'aria-label': 'Ник',
            }),
          ),
          error ? h('div', { className: 'dsh-social-error', role: 'alert' }, error) : null,
          h(
            'button',
            { className: 'dsh-social-primary', type: 'submit', disabled: busy || !link.trim() || !nick.trim() },
            busy ? 'Подключаюсь…' : 'Войти в общалку',
          ),
          h('div', { className: 'dsh-social-hint' }, 'Ссылка одноразовая. Новую можно создать уже из чата.'),
        ),
      )
    }

    function MessageRow({ message, mine }) {
      return h(
        'div',
        { className: 'dsh-social-row' + (mine ? ' is-mine' : '') },
        !mine
          ? h(
              'div',
              { className: 'dsh-social-avatar', style: { background: colorFor(message.memberId) }, 'aria-hidden': 'true' },
              initialsFor(message.nickname),
            )
          : null,
        h(
          'div',
          { className: 'dsh-social-bubble' },
          h(
            'div',
            { className: 'dsh-social-meta' },
            h('span', { className: 'dsh-social-author' }, mine ? 'Ты' : message.nickname),
            h('time', { className: 'dsh-social-time' }, formatTime(message.createdAt)),
          ),
          h('div', { className: 'dsh-social-text' }, message.body),
        ),
      )
    }

    function PendingRow({ item, online, onDismiss }) {
      const note = item.error ? item.error : online ? 'отправляется…' : 'ждёт связи…'
      return h(
        'div',
        { className: 'dsh-social-row is-mine is-pending' },
        h(
          'div',
          { className: 'dsh-social-bubble' },
          h(
            'div',
            { className: 'dsh-social-meta' },
            h('span', { className: 'dsh-social-author' }, 'Ты'),
            h('span', { className: 'dsh-social-time' }, note),
          ),
          h('div', { className: 'dsh-social-text' }, item.body),
          item.error
            ? h(
                'button',
                { className: 'dsh-social-linkbtn', type: 'button', onClick: () => onDismiss(item.clientMsgId) },
                'Убрать',
              )
            : null,
        ),
      )
    }

    function InviteBar({ link, onDismiss }) {
      const [copied, setCopied] = useState(false)
      const timerRef = useRef(null)
      useEffect(() => () => clearTimeout(timerRef.current), [])

      async function copy() {
        const ok = await copyText(link.url)
        if (ok) {
          setCopied(true)
          clearTimeout(timerRef.current)
          timerRef.current = setTimeout(() => setCopied(false), 2000)
        } else {
          window.prompt('Скопируй ссылку:', link.url)
        }
      }

      const until = link.expiresAt
        ? new Date(link.expiresAt).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })
        : null

      return h(
        'div',
        { className: 'dsh-social-invite' },
        h('input', {
          readOnly: true,
          value: link.url,
          onFocus: (event) => event.target.select(),
          'aria-label': 'Ссылка-приглашение',
        }),
        h('button', { className: 'dsh-social-btn', type: 'button', onClick: copy }, copied ? 'Скопировано' : 'Скопировать'),
        h(
          'button',
          { className: 'dsh-social-btn', type: 'button', onClick: onDismiss, 'aria-label': 'Скрыть приглашение' },
          '×',
        ),
        h('span', { className: 'dsh-social-hint' }, until ? 'одноразовая, до ' + until : 'одноразовая'),
      )
    }

    function ChatView({ state, controller }) {
      const { room, me, members, messages, pending, connection, hasMore, loadingMore, inviteLink, inviteLoading } = state
      const [text, setText] = useState('')
      const [confirmLogout, setConfirmLogout] = useState(false)
      const scrollRef = useRef(null)
      const stickRef = useRef(true)
      const taRef = useRef(null)

      const online = connection === 'online'
      const length = Array.from(text.trim()).length
      const tooLong = length > MAX_MESSAGE_LENGTH
      const canSend = text.trim().length > 0 && !tooLong

      useEffect(() => {
        const el = scrollRef.current
        if (el && stickRef.current) el.scrollTop = el.scrollHeight
      }, [messages.length, pending.length])

      function onScroll() {
        const el = scrollRef.current
        if (!el) return
        stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
      }

      function submit() {
        if (!canSend) return
        if (controller.send(text)) {
          setText('')
          const ta = taRef.current
          if (ta) ta.style.height = 'auto'
          stickRef.current = true
          const el = scrollRef.current
          if (el) el.scrollTop = el.scrollHeight
        }
      }

      function onTextChange(event) {
        const value = event.target.value
        setText(value)
        const el = event.target
        el.style.height = 'auto'
        el.style.height = Math.min(el.scrollHeight, 132) + 'px'
      }

      function onKeyDown(event) {
        if (event.key === 'Enter' && !event.shiftKey && !(event.nativeEvent && event.nativeEvent.isComposing)) {
          event.preventDefault()
          submit()
        }
      }

      const statusText =
        connection === 'online'
          ? 'на связи'
          : connection === 'connecting'
            ? 'подключаюсь…'
            : connection === 'reconnecting'
              ? 'переподключение…'
              : 'не подключено'

      const sortedMembers = members
        .slice()
        .sort((a, b) => Number(Boolean(b.online)) - Number(Boolean(a.online)) || String(a.nickname).localeCompare(String(b.nickname), 'ru'))
      const onlineCount = members.filter((m) => m.online).length

      const rows = []
      let lastDay = null
      for (const message of messages) {
        const key = dateKey(message.createdAt)
        if (key !== lastDay) {
          rows.push(h('div', { className: 'dsh-social-day', key: 'day-' + key }, dayLabel(message.createdAt)))
          lastDay = key
        }
        rows.push(h(MessageRow, { key: 'm-' + message.id, message, mine: Boolean(me && message.memberId === me.id) }))
      }

      return h(
        'div',
        { className: 'dsh-social-page' },
        h('style', null, CSS),
        h(
          'header',
          { className: 'dsh-social-header' },
          h(
            'div',
            null,
            h('div', { className: 'dsh-social-room' }, room ? room.name : 'Общалка'),
            h(
              'div',
              { className: 'dsh-social-status' + (online ? ' is-online' : '') },
              h('span', { className: 'dsh-social-dot' }),
              statusText,
            ),
          ),
          h(
            'div',
            { className: 'dsh-social-actions' },
            h(
              'button',
              {
                className: 'dsh-social-btn',
                type: 'button',
                disabled: !online || inviteLoading,
                onClick: () => controller.requestInvite(),
              },
              inviteLoading ? 'Создаю…' : 'Пригласить',
            ),
            h(
              'button',
              { className: 'dsh-social-btn', type: 'button', onClick: () => setConfirmLogout(true) },
              'Выйти',
            ),
          ),
        ),
        confirmLogout
          ? h(
              'div',
              { className: 'dsh-social-confirm' },
              h('span', null, 'Выйти из общалки? Чтобы вернуться, понадобится новая ссылка-приглашение.'),
              h(
                'button',
                {
                  className: 'dsh-social-btn is-danger',
                  type: 'button',
                  onClick: () => {
                    setConfirmLogout(false)
                    void controller.logout()
                  },
                },
                'Выйти',
              ),
              h('button', { className: 'dsh-social-btn', type: 'button', onClick: () => setConfirmLogout(false) }, 'Отмена'),
            )
          : null,
        inviteLink ? h(InviteBar, { link: inviteLink, onDismiss: () => controller.dismissInvite() }) : null,
        h(
          'div',
          { className: 'dsh-social-body' },
          h(
            'div',
            { className: 'dsh-social-messages', ref: scrollRef, onScroll },
            hasMore
              ? h(
                  'button',
                  {
                    className: 'dsh-social-more',
                    type: 'button',
                    disabled: loadingMore,
                    onClick: () => controller.loadMore(),
                  },
                  loadingMore ? 'Загружаю…' : 'Показать более ранние',
                )
              : null,
            rows.length === 0 && pending.length === 0
              ? h('div', { className: 'dsh-social-empty' }, 'Сообщений пока нет. Напиши первым.')
              : null,
            rows,
            pending.map((item) =>
              h(PendingRow, {
                key: 'p-' + item.clientMsgId,
                item,
                online,
                onDismiss: (id) => controller.dismissPending(id),
              }),
            ),
          ),
          h(
            'aside',
            { className: 'dsh-social-members', 'aria-label': 'Участники' },
            h('div', { className: 'dsh-social-members-title' }, 'Участники · ' + onlineCount + ' онлайн'),
            h(
              'ul',
              null,
              sortedMembers.map((m) =>
                h(
                  'li',
                  { key: m.id, className: m.online ? '' : 'is-offline' },
                  h('span', { className: 'dsh-social-mdot' + (m.online ? ' is-online' : '') }),
                  h('span', { className: 'dsh-social-mname' }, m.nickname + (me && m.id === me.id ? ' · это ты' : '')),
                ),
              ),
            ),
          ),
        ),
        h(
          'footer',
          { className: 'dsh-social-composer' },
          h(
            'div',
            { className: 'dsh-social-composer-row' },
            h('textarea', {
              ref: taRef,
              className: 'dsh-social-input',
              rows: 1,
              value: text,
              onChange: onTextChange,
              onKeyDown,
              placeholder: online ? 'Сообщение…' : 'Нет связи — написанное уйдёт после переподключения',
              'aria-label': 'Сообщение',
            }),
            h(
              'div',
              { className: 'dsh-social-composer-side' },
              h(
                'button',
                { className: 'dsh-social-primary', type: 'button', disabled: !canSend, onClick: submit },
                'Отправить',
              ),
              h('div', { className: 'dsh-social-count' + (tooLong ? ' is-over' : '') }, length > 1800 ? length + ' / ' + MAX_MESSAGE_LENGTH : ''),
            ),
          ),
          h('div', { className: 'dsh-social-footnote' }, 'Enter — отправить · Shift+Enter — новая строка'),
        ),
      )
    }

    function SocialPage({ controller }) {
      const state = useSnapshot(controller)
      return h(
        'div',
        { className: 'dsh-social-page' },
        h('style', null, CSS),
        state.toast
          ? h(
              'div',
              { className: 'dsh-social-toast' + (state.toast.kind === 'error' ? ' is-error' : ''), role: 'status' },
              h('span', null, state.toast.text),
              h('button', { type: 'button', onClick: () => controller.clearToast(), 'aria-label': 'Закрыть' }, '×'),
            )
          : null,
        state.phase === 'boot'
          ? h('div', { className: 'dsh-social-centered' }, 'Загружаю…')
          : state.phase === 'onboard'
            ? h(OnboardingView, { state, controller })
            : h(ChatView, { state, controller }),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const controller = createController()
        const Page = () => h(SocialPage, { controller })

        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: 'dsh-social',
              order: 30,
              label: () => 'Social',
            },
            SocialIcon,
          ),
        )
        ctx.slots.inject('main', () =>
          ctx.slots.register(
            {
              name: 'main',
              key: 'dsh-social',
            },
            Page,
          ),
        )

        window.addEventListener('online', controller.handleOnline)
        controller.init()
      },
    }
  },
})

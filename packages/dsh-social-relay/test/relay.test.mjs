import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { WebSocket } from 'ws'
import { startRelay } from '../src/relay.js'
import { sha256 } from '../src/db.js'

const silent = { error() {}, log() {} }

class TestClient {
  constructor(url) {
    this.ws = new WebSocket(url)
    this.queue = []
    this.waiters = []
    this.ws.on('message', (data) => {
      let message
      try {
        message = JSON.parse(String(data))
      } catch {
        return
      }
      for (let i = 0; i < this.waiters.length; i += 1) {
        const waiter = this.waiters[i]
        if (waiter.pred(message)) {
          this.waiters.splice(i, 1)
          clearTimeout(waiter.timer)
          waiter.resolve(message)
          return
        }
      }
      this.queue.push(message)
    })
    this.ws.on('error', () => {})
    this.closed = new Promise((resolve) => this.ws.once('close', resolve))
  }

  static async open(url) {
    const client = new TestClient(url)
    await new Promise((resolve, reject) => {
      client.ws.once('open', resolve)
      client.ws.once('error', reject)
    })
    return client
  }

  send(payload) {
    this.ws.send(JSON.stringify(payload))
  }

  take(predicate = () => true, timeoutMs = 2000) {
    const pred = typeof predicate === 'string' ? (m) => m.type === predicate : predicate
    const index = this.queue.findIndex(pred)
    if (index >= 0) return Promise.resolve(this.queue.splice(index, 1)[0])
    return new Promise((resolve, reject) => {
      const waiter = {
        pred,
        resolve,
        timer: setTimeout(() => {
          const at = this.waiters.indexOf(waiter)
          if (at >= 0) this.waiters.splice(at, 1)
          reject(new Error('timeout waiting for a ws message'))
        }, timeoutMs),
      }
      this.waiters.push(waiter)
    })
  }

  async silence(predicate, ms = 200) {
    await new Promise((resolve) => setTimeout(resolve, ms))
    const pred = typeof predicate === 'string' ? (m) => m.type === predicate : predicate
    const hit = this.queue.find(pred)
    assert.equal(hit, undefined, `unexpected message: ${JSON.stringify(hit)}`)
  }

  close() {
    this.ws.close()
  }

  terminate() {
    this.ws.terminate()
  }
}

async function context(t, extra = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-social-relay-'))
  const dbPath = path.join(dir, 'test.db')
  const relay = await startRelay({
    host: '127.0.0.1',
    port: 0,
    dbPath,
    publicUrl: 'https://chat.example.test',
    roomName: 'Тестовая общалка',
    logger: silent,
    ...extra,
  })
  const clients = []
  t.after(async () => {
    for (const client of clients) {
      try {
        client.terminate()
      } catch {
        /* ignore */
      }
    }
    await relay.close().catch(() => {})
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* Windows may still hold the WAL file for a moment */
    }
  })
  return {
    relay,
    dir,
    dbPath,
    url: `ws://127.0.0.1:${relay.port}/ws`,
    async client() {
      const client = await TestClient.open(`ws://127.0.0.1:${relay.port}/ws`)
      clients.push(client)
      return client
    },
    invite(ttlHours = 24) {
      return relay.store.createInvite({ ttlHours })
    },
  }
}

async function joinInvite(client, invite, nickname) {
  client.send({ type: 'hello', v: 1, invite, nickname })
  return client.take('welcome')
}

async function joinToken(client, token) {
  client.send({ type: 'hello', v: 1, token })
  return client.take('welcome')
}

test('health and invite page do not consume the invite', async (t) => {
  const ctx = await context(t)
  const health = await fetch(`http://127.0.0.1:${ctx.relay.port}/healthz`)
  assert.equal(health.status, 200)
  assert.equal((await health.json()).ok, true)

  const invite = ctx.invite()
  const page = await fetch(`http://127.0.0.1:${ctx.relay.port}/invite/${invite.code}`)
  assert.equal(page.status, 200)
  const text = await page.text()
  assert.match(text, /DSH Social/)
  assert.match(text, /Ссылка одноразовая/i)

  // Opening the page must not have used the invite.
  const client = await ctx.client()
  const welcome = await joinInvite(client, invite.code, 'Аня')
  assert.equal(welcome.me.nickname, 'Аня')
  assert.equal((await fetch(`http://127.0.0.1:${ctx.relay.port}/nope`)).status, 404)
})

test('invite onboarding creates a member and returns a token only once', async (t) => {
  const ctx = await context(t)
  const { code } = ctx.invite()
  const a = await ctx.client()
  const welcome = await joinInvite(a, code, '  Аня  ')

  assert.equal(welcome.v, 1)
  assert.equal(welcome.room.name, 'Тестовая общалка')
  assert.equal(welcome.me.nickname, 'Аня')
  assert.equal(welcome.members.length, 1)
  assert.equal(welcome.members[0].online, true)
  assert.deepEqual(welcome.messages, [])
  assert.equal(welcome.hasMore, false)
  assert.equal(typeof welcome.token, 'string')
  assert.equal(ctx.relay.store.countMembers(), 1)

  const b = await ctx.client()
  b.send({ type: 'hello', v: 1, invite: code, nickname: 'Боб' })
  const error = await b.take('error')
  assert.equal(error.code, 'invite_used')
  assert.equal(error.fatal, undefined)

  const again = await joinToken(await ctx.client(), welcome.token)
  assert.equal(again.me.nickname, 'Аня')
  assert.equal(again.token, undefined)
})

test('a taken nickname does not burn the invite and the same socket may retry hello', async (t) => {
  const ctx = await context(t)
  await joinInvite(await ctx.client(), ctx.invite().code, 'Аня')
  const invite = ctx.invite()
  const b = await ctx.client()
  b.send({ type: 'hello', v: 1, invite: invite.code, nickname: 'аня' })
  const error = await b.take('error')
  assert.equal(error.code, 'nickname_taken')

  b.send({ type: 'hello', v: 1, invite: invite.code, nickname: 'Боб' })
  const welcome = await b.take('welcome')
  assert.equal(welcome.me.nickname, 'Боб')

  const c = await ctx.client()
  c.send({ type: 'hello', v: 1, invite: invite.code, nickname: 'Витя' })
  assert.equal((await c.take('error')).code, 'invite_used')
})

test('expired invites, unknown tokens and bad protocol versions are rejected', async (t) => {
  const ctx = await context(t)
  const invite = ctx.invite()
  ctx.relay.store.db
    .prepare('UPDATE invites SET expires_at = ? WHERE code_hash = ?')
    .run(Date.now() - 1, sha256(invite.code))
  const a = await ctx.client()
  a.send({ type: 'hello', v: 1, invite: invite.code, nickname: 'Аня' })
  assert.equal((await a.take('error')).code, 'invite_expired')
  assert.equal(a.ws.readyState, WebSocket.OPEN)

  const b = await ctx.client()
  b.send({ type: 'hello', v: 1, token: 'x'.repeat(40) })
  const err = await b.take('error')
  assert.equal(err.code, 'unauthorized')
  assert.equal(err.fatal, true)
  await new Promise((resolve) => b.ws.once('close', resolve))

  const c = await ctx.client()
  c.send({ type: 'hello', v: 2, invite: invite.code, nickname: 'Аня' })
  const e2 = await c.take('error')
  assert.equal(e2.code, 'unsupported_version')
  assert.equal(e2.fatal, true)

  const d = await ctx.client()
  d.send({ type: 'send', clientMsgId: 'abcdefgh-1', body: 'без hello' })
  assert.equal((await d.take('error')).code, 'bad_request')
})

test('messages: ack to sender, broadcast to the other member, one row per clientMsgId', async (t) => {
  const ctx = await context(t)
  const a = await ctx.client()
  const aw = await joinInvite(a, ctx.invite().code, 'Аня')
  const b = await ctx.client()
  const bw = await joinInvite(b, ctx.invite().code, 'Боб')
  assert.equal(aw.me.id === bw.me.id, false)
  await a.take('presence')

  a.send({ type: 'send', clientMsgId: 'msg-one-1', body: '  Привет, Боб!  ' })
  const ack = await a.take('ack')
  assert.equal(ack.clientMsgId, 'msg-one-1')
  assert.equal(ack.message.body, 'Привет, Боб!')
  assert.equal(ack.message.nickname, 'Аня')
  assert.equal(ack.message.memberId, aw.me.id)
  assert.equal(typeof ack.message.id, 'number')
  assert.equal(typeof ack.message.createdAt, 'number')

  const received = await b.take('message')
  assert.deepEqual(received.message, ack.message)
  await a.silence('message') // the sender gets ack, not its own broadcast

  const replay = await (async () => {
    a.send({ type: 'send', clientMsgId: 'msg-one-1', body: 'дубль' })
    return a.take('ack')
  })()
  assert.equal(replay.message.id, ack.message.id)
  assert.equal(replay.message.body, 'Привет, Боб!')
  await b.silence('message', 250)

  const row = ctx.relay.store.db.prepare('SELECT COUNT(*) AS n FROM messages').get()
  assert.equal(Number(row.n), 1)
})

test('message validation rejects empty, gigantic and malformed sends', async (t) => {
  const ctx = await context(t)
  const a = await ctx.client()
  await joinInvite(a, ctx.invite().code, 'Аня')

  a.send({ type: 'send', clientMsgId: 'msg-empty-1', body: '   \n ' })
  assert.equal((await a.take('error')).code, 'message_empty')
  a.send({ type: 'send', clientMsgId: 'msg-big-1', body: 'я'.repeat(2001) })
  assert.equal((await a.take('error')).code, 'message_too_long')
  a.send({ type: 'send', clientMsgId: 'short', body: 'ок' })
  assert.equal((await a.take('error')).code, 'bad_request')

  // 2000 code points are fine even though they take 4000 UTF-16 units.
  a.send({ type: 'send', clientMsgId: 'msg-emoji-1', body: '😀'.repeat(2000) })
  const ack = await a.take('ack')
  assert.equal([...ack.message.body].length, 2000)
  assert.equal(Number(ctx.relay.store.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n), 1)
})

test('history survives a relay restart and is available to a token reconnect', async (t) => {
  const ctx = await context(t)
  const a = await ctx.client()
  const welcome = await joinInvite(a, ctx.invite().code, 'Аня')
  a.send({ type: 'send', clientMsgId: 'persist-1', body: 'это переживёт рестарт' })
  await a.take('ack')
  const { token } = welcome

  await ctx.relay.close()
  const relay2 = await startRelay({
    host: '127.0.0.1',
    port: 0,
    dbPath: ctx.dbPath,
    publicUrl: 'https://chat.example.test',
    roomName: 'Тестовая общалка',
    logger: silent,
  })
  const c2 = await TestClient.open(`ws://127.0.0.1:${relay2.port}/ws`)
  const again = await joinToken(c2, token)
  assert.equal(again.me.nickname, 'Аня')
  assert.equal(again.messages.length, 1)
  assert.equal(again.messages[0].body, 'это переживёт рестарт')
  assert.equal(again.members[0].online, true)
  c2.terminate()
  await relay2.close()
})

test('presence counts sockets per member without flapping', async (t) => {
  const ctx = await context(t)
  const a = await ctx.client()
  await joinInvite(a, ctx.invite().code, 'Аня')
  const b = await ctx.client()
  const bw = await joinInvite(b, ctx.invite().code, 'Боб')
  assert.equal(bw.members.length, 2)
  assert.ok(bw.members.every((member) => member.online))

  const seenOnline = await a.take((m) => m.type === 'presence' && m.online === true)
  assert.equal(seenOnline.nickname, 'Боб')
  assert.equal(seenOnline.memberId, bw.me.id)

  // A second window of the same member does not broadcast another "online".
  const b2 = await ctx.client()
  const bw2 = await joinToken(b2, bw.token)
  assert.equal(bw2.me.id, bw.me.id)
  await a.silence((m) => m.type === 'presence', 250)

  // Closing one of two sockets keeps the member online.
  b.close()
  await b.closed
  await a.silence((m) => m.type === 'presence', 300)

  // Closing the last socket makes the member offline.
  b2.close()
  const gone = await a.take((m) => m.type === 'presence' && m.online === false)
  assert.equal(gone.memberId, bw.me.id)
  assert.equal(gone.nickname, 'Боб')
})

test('history paging: welcome gives the last 100 and history.request pages older', async (t) => {
  const ctx = await context(t)
  const invite = ctx.invite()
  const { member, token } = ctx.relay.store.redeemInvite(invite.code, 'Аня')
  for (let i = 1; i <= 130; i += 1) {
    ctx.relay.store.insertMessage(member, `seed-msg-${String(i).padStart(4, '0')}`, `сообщение ${i}`)
  }
  const c = await ctx.client()
  const w = await joinToken(c, token)
  assert.equal(w.messages.length, 100)
  assert.equal(w.hasMore, true)
  assert.equal(w.messages[0].body, 'сообщение 31')
  assert.equal(w.messages[99].body, 'сообщение 130')

  c.send({ type: 'history.request', beforeId: w.messages[0].id, limit: 50 })
  const page = await c.take('history')
  assert.equal(page.messages.length, 30)
  assert.equal(page.hasMore, false)
  assert.equal(page.messages[0].body, 'сообщение 1')
  assert.equal(page.messages[29].body, 'сообщение 30')

  c.send({ type: 'history.request', beforeId: page.messages[0].id })
  const empty = await c.take('history')
  assert.deepEqual(empty.messages, [])
  assert.equal(empty.hasMore, false)

  c.send({ type: 'history.request', beforeId: 'нет' })
  assert.equal((await c.take('error')).code, 'bad_request')
})

test('a member can create a one-time invite link via invite.create', async (t) => {
  const ctx = await context(t)
  const a = await ctx.client()
  await joinInvite(a, ctx.invite().code, 'Аня')
  a.send({ type: 'invite.create' })
  const created = await a.take('invite.created')
  assert.match(created.url, /^https:\/\/chat\.example\.test\/invite\/[A-Za-z0-9_-]+$/)
  assert.equal(typeof created.expiresAt, 'number')
  const code = created.url.split('/invite/')[1]

  const b = await ctx.client()
  const bw = await joinInvite(b, code, 'Боб')
  assert.equal(bw.me.nickname, 'Боб')

  const c = await ctx.client()
  c.send({ type: 'hello', v: 1, invite: code, nickname: 'Вика' })
  assert.equal((await c.take('error')).code, 'invite_used')
})

test('rate limit: ten messages per window, duplicates do not consume quota', async (t) => {
  const ctx = await context(t)
  const a = await ctx.client()
  await joinInvite(a, ctx.invite().code, 'Аня')
  for (let i = 1; i <= 10; i += 1) {
    a.send({ type: 'send', clientMsgId: `rate-msg-${i}`, body: `m${i}` })
    await a.take('ack')
  }
  a.send({ type: 'send', clientMsgId: 'rate-msg-11', body: 'm11' })
  const error = await a.take('error')
  assert.equal(error.code, 'rate_limited')
  assert.equal(error.clientMsgId, 'rate-msg-11')
  assert.ok(error.retryAfterMs > 0)

  a.send({ type: 'send', clientMsgId: 'rate-msg-1', body: 'm1' })
  const ack = await a.take('ack')
  assert.equal(ack.message.body, 'm1')
  const row = ctx.relay.store.db.prepare('SELECT COUNT(*) AS n FROM messages').get()
  assert.equal(Number(row.n), 10)
})

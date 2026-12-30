import { mkdirSync } from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

export const ROOM_ID = 'main'
export const MAX_MESSAGE_LENGTH = 2000
export const MAX_NICKNAME_LENGTH = 32

const MIGRATIONS = [
  `
  CREATE TABLE rooms (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE members (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL REFERENCES rooms(id),
    nickname TEXT NOT NULL,
    nick_key TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    UNIQUE (room_id, nick_key)
  );

  CREATE TABLE invites (
    code_hash TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    used_at INTEGER,
    used_by TEXT,
    created_by TEXT
  );

  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room_id TEXT NOT NULL REFERENCES rooms(id),
    member_id TEXT NOT NULL REFERENCES members(id),
    nickname TEXT NOT NULL,
    body TEXT NOT NULL,
    client_msg_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (member_id, client_msg_id)
  );

  CREATE INDEX messages_room_id_id ON messages (room_id, id);
  CREATE INDEX invites_unused ON invites (used_at, expires_at);
  `,
]

export class SocialError extends Error {
  constructor(code, message) {
    super(message || code)
    this.name = 'SocialError'
    this.code = code
  }
}

export function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

export function openDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    mkdirSync(path.dirname(dbPath), { recursive: true })
  }
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('PRAGMA busy_timeout = 5000')
  migrate(db)
  return db
}

function migrate(db) {
  const row = db.prepare('PRAGMA user_version').get()
  let version = Number(row.user_version || 0)
  while (version < MIGRATIONS.length) {
    const next = version + 1
    db.exec('BEGIN')
    try {
      db.exec(MIGRATIONS[version])
      db.exec(`PRAGMA user_version = ${next}`)
      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* ignore */
      }
      throw error
    }
    version = next
  }
}

export function normalizeNickname(value) {
  if (typeof value !== 'string') {
    throw new SocialError('nickname_invalid', 'Ник должен быть строкой')
  }
  const nickname = value.trim()
  const length = [...nickname].length
  if (length < 1 || length > MAX_NICKNAME_LENGTH) {
    throw new SocialError('nickname_invalid', `Ник: от 1 до ${MAX_NICKNAME_LENGTH} символов`)
  }
  if (/[\u0000-\u001f\u007f]/.test(nickname)) {
    throw new SocialError('nickname_invalid', 'Ник не должен содержать управляющие символы')
  }
  return nickname
}

export function normalizeBody(value) {
  if (typeof value !== 'string') {
    throw new SocialError('message_empty', 'Сообщение должно быть строкой')
  }
  const body = value.trim()
  const length = [...body].length
  if (length === 0) throw new SocialError('message_empty', 'Пустое сообщение')
  if (length > MAX_MESSAGE_LENGTH) {
    throw new SocialError('message_too_long', `Сообщение длиннее ${MAX_MESSAGE_LENGTH} символов`)
  }
  return body
}

export function normalizeClientMsgId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(value)) {
    throw new SocialError('bad_request', 'Некорректный clientMsgId')
  }
  return value
}

function messageFromRow(row) {
  return {
    id: Number(row.id),
    memberId: row.member_id,
    nickname: row.nickname,
    body: row.body,
    createdAt: Number(row.created_at),
    clientMsgId: row.client_msg_id,
  }
}

/**
 * Small data-access layer around SQLite. Every method is synchronous.
 */
export class SocialStore {
  constructor(db) {
    this.db = db
  }

  ensureRoom(name) {
    this.db
      .prepare('INSERT INTO rooms (id, name, created_at) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING')
      .run(ROOM_ID, name, Date.now())
    return this.room()
  }

  room() {
    return this.db.prepare('SELECT id, name FROM rooms WHERE id = ?').get(ROOM_ID)
  }

  countMembers() {
    return Number(this.db.prepare('SELECT COUNT(*) AS n FROM members WHERE room_id = ?').get(ROOM_ID).n)
  }

  listMembers() {
    return this.db
      .prepare('SELECT id, nickname FROM members WHERE room_id = ? ORDER BY created_at, id')
      .all(ROOM_ID)
  }

  createInvite({ ttlHours = 168, createdBy = null } = {}) {
    const code = crypto.randomBytes(16).toString('base64url')
    const now = Date.now()
    const expiresAt = ttlHours > 0 ? now + Math.round(ttlHours * 3600 * 1000) : null
    this.db
      .prepare('INSERT INTO invites (code_hash, created_at, expires_at, created_by) VALUES (?, ?, ?, ?)')
      .run(sha256(code), now, expiresAt, createdBy)
    return { code, expiresAt }
  }

  /**
   * Redeem a one-time invite and create a member in the same transaction.
   * A failed attempt (taken nickname, expired invite) leaves the invite untouched.
   */
  redeemInvite(code, rawNickname) {
    if (typeof code !== 'string' || code.length < 8 || code.length > 200) {
      throw new SocialError('invite_invalid', 'Приглашение не найдено')
    }
    const nickname = normalizeNickname(rawNickname)
    const now = Date.now()
    const codeHash = sha256(code)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const invite = this.db.prepare('SELECT * FROM invites WHERE code_hash = ?').get(codeHash)
      if (!invite) throw new SocialError('invite_invalid', 'Приглашение не найдено')
      if (invite.used_at != null) throw new SocialError('invite_used', 'Приглашение уже использовано')
      if (invite.expires_at != null && Number(invite.expires_at) <= now) {
        throw new SocialError('invite_expired', 'Срок приглашения истёк')
      }
      const nickKey = nickname.toLowerCase()
      const clash = this.db
        .prepare('SELECT id FROM members WHERE room_id = ? AND nick_key = ?')
        .get(ROOM_ID, nickKey)
      if (clash) throw new SocialError('nickname_taken', 'Этот ник уже занят')

      const id = crypto.randomBytes(9).toString('base64url')
      const token = crypto.randomBytes(32).toString('base64url')
      this.db
        .prepare(
          'INSERT INTO members (id, room_id, nickname, nick_key, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(id, ROOM_ID, nickname, nickKey, sha256(token), now)
      this.db
        .prepare('UPDATE invites SET used_at = ?, used_by = ? WHERE code_hash = ?')
        .run(now, id, codeHash)
      this.db.exec('COMMIT')
      return { member: { id, nickname }, token }
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        /* ignore */
      }
      throw error
    }
  }

  findMemberByToken(token) {
    if (typeof token !== 'string' || token.length < 16 || token.length > 200) return null
    return (
      this.db
        .prepare('SELECT id, nickname, room_id FROM members WHERE token_hash = ?')
        .get(sha256(token)) || null
    )
  }

  findMessageByClientId(memberId, clientMsgId) {
    return (
      this.db
        .prepare('SELECT * FROM messages WHERE member_id = ? AND client_msg_id = ?')
        .get(memberId, clientMsgId) || null
    )
  }

  insertMessage(member, clientMsgId, body) {
    normalizeClientMsgId(clientMsgId)
    const text = normalizeBody(body)
    const existing = this.findMessageByClientId(member.id, clientMsgId)
    if (existing) return { message: messageFromRow(existing), duplicate: true }

    const now = Date.now()
    try {
      const result = this.db
        .prepare(
          'INSERT INTO messages (room_id, member_id, nickname, body, client_msg_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(ROOM_ID, member.id, member.nickname, text, clientMsgId, now)
      const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(result.lastInsertRowid)
      return { message: messageFromRow(row), duplicate: false }
    } catch (error) {
      // A concurrent retry raced us to the unique index: return the winner.
      const raced = this.findMessageByClientId(member.id, clientMsgId)
      if (raced) return { message: messageFromRow(raced), duplicate: true }
      throw error
    }
  }

  /**
   * Newest `limit` messages ordered ascending. `beforeId` pages older history.
   */
  history({ beforeId = null, limit = 50 } = {}) {
    const rows =
      beforeId == null
        ? this.db
            .prepare('SELECT * FROM messages WHERE room_id = ? ORDER BY id DESC LIMIT ?')
            .all(ROOM_ID, limit + 1)
        : this.db
            .prepare('SELECT * FROM messages WHERE room_id = ? AND id < ? ORDER BY id DESC LIMIT ?')
            .all(ROOM_ID, beforeId, limit + 1)
    const hasMore = rows.length > limit
    const page = rows.slice(0, limit).reverse()
    return { messages: page.map(messageFromRow), hasMore }
  }
}

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  StateStore,
  defaultDshHome,
  normalizeIdentity,
  stateFilePath,
} from '../state-store.js'

const identity = {
  baseUrl: 'https://chat.example.test',
  token: 'secret-token-0123456789',
  memberId: 'member-1',
  nickname: 'Аня',
}

function tempFile(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-social-state-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { dir, file: path.join(dir, 'social', 'state.json') }
}

test('state store round-trips identity and clears it', async (t) => {
  const { file } = tempFile(t)
  const store = new StateStore(file)
  assert.deepEqual(await store.read(), { version: 1, identity: null })
  await store.write(identity)
  assert.deepEqual(await store.readIdentity(), identity)
  const raw = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(raw.identity.token, identity.token)
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)

  await store.clear()
  assert.equal(await store.readIdentity(), null)
})

test('corrupt or invalid state is treated as not logged in', async (t) => {
  const { file } = tempFile(t)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, '{not json')
  const store = new StateStore(file)
  assert.equal(await store.readIdentity(), null)

  writeFileSync(file, JSON.stringify({ version: 1, identity: { ...identity, baseUrl: 'ftp://nope' } }))
  assert.equal(await store.readIdentity(), null)
})

test('normalizeIdentity accepts http(s) origins and drops everything else', () => {
  assert.deepEqual(normalizeIdentity(identity), identity)
  assert.deepEqual(normalizeIdentity({ ...identity, baseUrl: 'http://localhost:8787/' }), {
    ...identity,
    baseUrl: 'http://localhost:8787',
  })
  assert.equal(normalizeIdentity({ ...identity, baseUrl: 'javascript:alert(1)' }), null)
  assert.equal(normalizeIdentity({ ...identity, token: '' }), null)
  assert.equal(normalizeIdentity({ ...identity, nickname: 5 }), null)
  assert.equal(normalizeIdentity(null), null)
  assert.equal(normalizeIdentity([]), null)
})

test('concurrent writes are serialized and leave valid JSON on disk', async (t) => {
  const { file } = tempFile(t)
  const store = new StateStore(file)
  await Promise.all(
    Array.from({ length: 20 }, (_, i) => store.write({ ...identity, nickname: `user-${i}` })),
  )
  const state = await store.read()
  assert.equal(state.identity.nickname, 'user-19')
  await assert.rejects(store.write({ ...identity, baseUrl: 'nope' }))
  assert.equal((await store.read()).identity.nickname, 'user-19')
})

test('defaultDshHome prefers DSH_HOME and falls back to ~/.dsh', () => {
  assert.equal(defaultDshHome({ DSH_HOME: 'C:/custom' }, () => 'C:/Users/x'), 'C:/custom')
  assert.equal(defaultDshHome({}, () => 'C:/Users/x'), path.join('C:/Users/x', '.dsh'))
  assert.equal(stateFilePath('C:/custom'), path.join('C:/custom', 'social', 'state.json'))
})

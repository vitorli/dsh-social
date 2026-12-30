import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

export const STATE_VERSION = 1

/** $DSH_HOME, или ~/.dsh по умолчанию. */
export function defaultDshHome(env = process.env, homedir = os.homedir) {
  if (typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim()) return env.DSH_HOME
  return path.join(homedir(), '.dsh')
}

export function stateFilePath(home = defaultDshHome()) {
  return path.join(home, 'social', 'state.json')
}

/**
 * Accept only a plausible identity object; anything else means "not logged in".
 * The token is a bearer credential, so only the exact fields we know about survive.
 */
export function normalizeIdentity(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { baseUrl, token, memberId, nickname } = value
  if (typeof baseUrl !== 'string' || typeof token !== 'string') return null
  if (typeof memberId !== 'string' || typeof nickname !== 'string') return null
  if (baseUrl.length > 2048 || token.length > 512) return null
  if (!token || !memberId || !nickname || memberId.length > 200 || nickname.length > 200) return null
  let url
  try {
    url = new URL(baseUrl)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  return { baseUrl: url.origin, token, memberId, nickname }
}

function emptyState() {
  return { version: STATE_VERSION, identity: null }
}

/**
 * Tiny JSON-file store for the host half of the bundle.
 * Writes are serialized and atomic (tmp file + rename), the file keeps mode 0600
 * where the platform supports it.
 */
export class StateStore {
  constructor(filePath) {
    this.filePath = filePath
    this.tail = Promise.resolve()
  }

  enqueue(task) {
    const run = this.tail.then(task, task)
    this.tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  async read() {
    let raw
    try {
      raw = await readFile(this.filePath, 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') return emptyState()
      throw error
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      return emptyState()
    }
    if (!parsed || typeof parsed !== 'object') return emptyState()
    return { version: STATE_VERSION, identity: normalizeIdentity(parsed.identity) }
  }

  async readIdentity() {
    return (await this.read()).identity
  }

  write(identity) {
    const normalized = identity == null ? null : normalizeIdentity(identity)
    if (identity != null && normalized == null) {
      return Promise.reject(new Error('dsh-social: invalid identity'))
    }
    return this.enqueue(async () => {
      await mkdir(path.dirname(this.filePath), { recursive: true })
      const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`
      const body = JSON.stringify({ version: STATE_VERSION, identity: normalized }, null, 2)
      await writeFile(tmp, body, { encoding: 'utf8', mode: 0o600 })
      try {
        await chmod(tmp, 0o600)
      } catch {
        /* not supported on Windows */
      }
      await rename(tmp, this.filePath)
      return { version: STATE_VERSION, identity: normalized }
    })
  }

  clear() {
    return this.write(null)
  }
}

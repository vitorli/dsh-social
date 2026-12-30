import path from 'node:path'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const DEFAULTS = {
  port: 8787,
  host: '0.0.0.0',
  dbPath: path.join(PACKAGE_ROOT, 'data', 'social.db'),
  publicUrl: null,
  publicUrlFile: null,
  roomName: 'Общалка',
  inviteTtlHours: 168,
}

function positiveNumber(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

/** Merge explicit overrides with defaults (used by tests and embedding). */
export function resolveConfig(overrides = {}) {
  const config = { ...DEFAULTS, ...overrides }
  config.port = positiveNumber(config.port, DEFAULTS.port)
  config.inviteTtlHours = positiveNumber(config.inviteTtlHours, DEFAULTS.inviteTtlHours)
  if (typeof config.publicUrl === 'string') {
    config.publicUrl = config.publicUrl.trim().replace(/\/+$/, '') || null
  }
  if (typeof config.publicUrlFile !== 'string' || !config.publicUrlFile.trim()) {
    config.publicUrlFile = null
  }
  return config
}

/** Read relay settings from environment variables. */
export function loadConfigFromEnv(env = process.env) {
  return resolveConfig({
    port: env.PORT === undefined ? DEFAULTS.port : positiveNumber(env.PORT, DEFAULTS.port),
    host: env.HOST || DEFAULTS.host,
    dbPath: env.DSH_SOCIAL_DB || DEFAULTS.dbPath,
    publicUrl: env.PUBLIC_URL || null,
    publicUrlFile: env.PUBLIC_URL_FILE || null,
    roomName: env.ROOM_NAME || DEFAULTS.roomName,
    inviteTtlHours:
      env.INVITE_TTL_HOURS === undefined
        ? DEFAULTS.inviteTtlHours
        : positiveNumber(env.INVITE_TTL_HOURS, DEFAULTS.inviteTtlHours),
  })
}

export function defaultPublicBase(config) {
  if (config.publicUrlFile) {
    try {
      const fromFile = readFileSync(config.publicUrlFile, 'utf8').trim().replace(/\/+$/, '')
      if (fromFile) return fromFile
    } catch {
      /* файл ещё не создан — падаем на PUBLIC_URL / localhost */
    }
  }
  return (config.publicUrl || `http://localhost:${config.port}`).replace(/\/+$/, '')
}

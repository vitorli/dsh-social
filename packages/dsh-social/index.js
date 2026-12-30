import { StateStore, defaultDshHome, normalizeIdentity, stateFilePath } from './state-store.js'

export const name = 'dsh-social'
export const inject = ['webServer']

const API_PATH = '/api/social/state'
const MAX_BODY_BYTES = 16 * 1024

function sendJson(response, status, payload) {
  const raw = JSON.stringify(payload)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(raw),
    'cache-control': 'no-store',
  })
  response.end(raw)
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let done = false
    request.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        done = true
        const error = new Error('body too large')
        error.code = 'too_large'
        reject(error)
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (!done) resolve(Buffer.concat(chunks).toString('utf8'))
    })
    request.on('error', (error) => {
      if (!done) {
        done = true
        reject(error)
      }
    })
  })
}

async function handle(store, request, response) {
  try {
    if (request.method === 'GET') {
      const state = await store.read()
      return sendJson(response, 200, { identity: state.identity })
    }

    if (request.method === 'PUT' || request.method === 'POST') {
      const contentType = String(request.headers['content-type'] || '')
      if (!contentType.toLowerCase().includes('application/json')) {
        return sendJson(response, 415, { error: 'json_required' })
      }
      let raw
      try {
        raw = await readBody(request)
      } catch (error) {
        if (error && error.code === 'too_large') {
          return sendJson(response, 413, { error: 'too_large' })
        }
        throw error
      }
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch {
        return sendJson(response, 400, { error: 'bad_json' })
      }
      const candidate = parsed && typeof parsed === 'object' && 'identity' in parsed ? parsed.identity : parsed
      const identity = normalizeIdentity(candidate)
      if (!identity) return sendJson(response, 400, { error: 'bad_identity' })
      await store.write(identity)
      return sendJson(response, 200, { identity })
    }

    if (request.method === 'DELETE') {
      await store.write(null)
      return sendJson(response, 200, { identity: null })
    }

    response.setHeader('allow', 'GET, PUT, DELETE')
    return sendJson(response, 405, { error: 'method_not_allowed' })
  } catch (error) {
    console.warn('[dsh-social] state route failed:', error && error.message ? error.message : error)
    if (!response.headersSent) sendJson(response, 500, { error: 'internal' })
  }
}

export function apply(ctx) {
  const store = new StateStore(stateFilePath(defaultDshHome()))
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: API_PATH,
        handler: (request, response) => handle(store, request, response),
      }),
    'dsh-social: identity state route',
  )
}

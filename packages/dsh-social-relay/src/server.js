import { loadConfigFromEnv } from './config.js'
import { startRelay } from './relay.js'

const config = loadConfigFromEnv()

let relay
try {
  relay = await startRelay(config)
} catch (error) {
  console.error('[dsh-social-relay] не удалось запуститься:', error)
  process.exit(1)
}

console.log(`[dsh-social-relay] слушает ${config.host}:${relay.port} (WS: /ws)`)
console.log(`[dsh-social-relay] база: ${config.dbPath}`)

if (relay.store.countMembers() === 0) {
  const invite = relay.store.createInvite({ ttlHours: config.inviteTtlHours })
  console.log('[dsh-social-relay] участников пока нет — стартовая ссылка-приглашение:')
  console.log(`${relay.publicBase}/invite/${invite.code}`)
  if (invite.expiresAt) {
    console.log(`[dsh-social-relay] действует до ${new Date(invite.expiresAt).toLocaleString('ru-RU')}`)
  }
  console.log('[dsh-social-relay] вставь её в DSH → Social → поле «Ссылка-приглашение»')
} else {
  console.log('[dsh-social-relay] новые приглашения создаются из чата кнопкой «Пригласить»')
  console.log(`[dsh-social-relay] или командой: npm run invite`)
}

let stopping = false
async function stop(signal) {
  if (stopping) return
  stopping = true
  console.log(`\n[dsh-social-relay] ${signal}: останавливаюсь…`)
  try {
    await relay.close()
  } catch (error) {
    console.error(error)
  }
  process.exit(0)
}

process.on('SIGINT', () => void stop('SIGINT'))
process.on('SIGTERM', () => void stop('SIGTERM'))

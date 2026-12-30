import { loadConfigFromEnv, defaultPublicBase } from './config.js'
import { openDatabase, SocialStore } from './db.js'

const USAGE = `Использование:
  node src/cli.js invite [--expires-hours N] [--json]

Создаёт одноразовую ссылку-приглашение и печатает её.
Срок берётся из INVITE_TTL_HOURS (по умолчанию 168 часов); 0 — без срока.
Адрес строится из PUBLIC_URL, иначе http://localhost:PORT (PORT по умолчанию 8787).
`

const argv = process.argv.slice(2)
const command = argv[0] || 'invite'

if (command !== 'invite') {
  console.error(USAGE)
  process.exit(1)
}

const config = loadConfigFromEnv()
let ttlHours = config.inviteTtlHours
let asJson = false

for (let i = 1; i < argv.length; i += 1) {
  const arg = argv[i]
  if (arg === '--json') {
    asJson = true
  } else if (arg === '--expires-hours') {
    const value = Number(argv[++i])
    if (!Number.isFinite(value) || value < 0) {
      console.error('--expires-hours: нужно неотрицательное число')
      process.exit(1)
    }
    ttlHours = value
  } else if (arg === '--help' || arg === '-h') {
    console.log(USAGE)
    process.exit(0)
  } else {
    console.error(`Неизвестный аргумент: ${arg}\n`)
    console.error(USAGE)
    process.exit(1)
  }
}

const db = openDatabase(config.dbPath)
try {
  const store = new SocialStore(db)
  store.ensureRoom(config.roomName)
  const invite = store.createInvite({ ttlHours })
  const url = `${defaultPublicBase(config)}/invite/${invite.code}`
  if (asJson) {
    console.log(JSON.stringify({ url, expiresAt: invite.expiresAt }))
  } else {
    console.log(url)
    if (invite.expiresAt) {
      console.log(`Действует до ${new Date(invite.expiresAt).toLocaleString('ru-RU')}; одноразовая.`)
    } else {
      console.log('Бессрочная; одноразовая.')
    }
  }
  process.exitCode = 0
} finally {
  db.close()
}

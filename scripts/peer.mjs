#!/usr/bin/env node
/**
 * Console peer for manual E2E: joins by an invite link and lets you type
 * messages from a terminal.
 *
 *   node scripts/peer.mjs "https://chat.example.ru/invite/CODE" "Боб"
 *
 * Commands: /who   — участники, /quit — выход.
 */
import readline from 'node:readline'
import { WebSocket } from 'ws'

const [inviteArg, nickArg] = process.argv.slice(2)
if (!inviteArg || !nickArg) {
  console.error('Использование: node scripts/peer.mjs <ссылка-приглашение> <ник>')
  process.exit(1)
}

let url
try {
  url = new URL(inviteArg)
} catch {
  console.error('Это не ссылка. Нужна ссылка вида https://…/invite/<код>.')
  process.exit(1)
}
if (url.protocol !== 'http:' && url.protocol !== 'https:') {
  console.error('Нужна http(s)-ссылка.')
  process.exit(1)
}
const match = /^\/invite\/([A-Za-z0-9_-]{8,200})\/?$/.exec(url.pathname)
if (!match) {
  console.error('В ссылке нет кода приглашения (нужен путь /invite/<код>).')
  process.exit(1)
}

const wsUrl = (url.protocol === 'https:' ? 'wss://' : 'ws://') + url.host + '/ws'
const ws = new WebSocket(wsUrl)
const nickname = nickArg.trim()
let me = null
let members = []
let rl = null
let seq = 0

function time(ms) {
  return new Date(ms).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
}

function say(line) {
  if (rl) {
    process.stdout.write('\n' + line + '\n')
    rl.prompt()
  } else {
    console.log(line)
  }
}

function printWho() {
  say('Участники: ' + members.map((m) => m.nickname + (m.online ? ' ●' : ' ○')).join(', '))
}

function sendMessage(text) {
  const body = text.trim()
  if (!body) return
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    say('Нет соединения.')
    return
  }
  seq += 1
  ws.send(
    JSON.stringify({
      type: 'send',
      clientMsgId: 'peer-' + Date.now().toString(36) + '-' + seq,
      body,
    }),
  )
}

function startInput() {
  rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  rl.setPrompt('> ')
  rl.prompt()
  rl.on('line', (line) => {
    const text = line.trim()
    if (text === '/quit') {
      rl.close()
      ws.close()
      return
    }
    if (text === '/who') {
      printWho()
      rl.prompt()
      return
    }
    if (text) sendMessage(text)
    rl.prompt()
  })
  rl.on('close', () => {
    try {
      ws.close()
    } catch {
      /* ignore */
    }
  })
}

ws.on('open', () => {
  ws.send(JSON.stringify({ type: 'hello', v: 1, invite: match[1], nickname }))
})

ws.on('message', (data) => {
  let message
  try {
    message = JSON.parse(String(data))
  } catch {
    return
  }
  switch (message.type) {
    case 'welcome': {
      me = message.me
      members = message.members
      console.log(`Подключён как ${me.nickname} в комнате «${message.room.name}».`)
      console.log(`Участники: ${members.map((m) => m.nickname + (m.online ? ' ●' : ' ○')).join(', ')}`)
      if (message.messages.length > 0) {
        console.log('Последние сообщения:')
        for (const m of message.messages.slice(-5)) console.log(`  ${time(m.createdAt)} ${m.nickname}: ${m.body}`)
      }
      startInput()
      break
    }
    case 'message': {
      const m = message.message
      say(`${time(m.createdAt)} ${m.nickname}: ${m.body}`)
      break
    }
    case 'ack': {
      break
    }
    case 'presence': {
      const index = members.findIndex((m) => m.id === message.memberId)
      if (index >= 0) members[index] = { ...members[index], nickname: message.nickname, online: Boolean(message.online) }
      else if (message.online) members.push({ id: message.memberId, nickname: message.nickname, online: true })
      say(`${message.nickname} ${message.online ? 'в сети' : 'вышел'}`)
      break
    }
    case 'invite.created': {
      say('Новая одноразовая ссылка-приглашение: ' + message.url)
      break
    }
    case 'error': {
      say(`Ошибка: ${message.message || message.code} (${message.code})`)
      if (message.fatal) {
        process.exitCode = 1
        rl?.close()
      }
      break
    }
    default:
      break
  }
})

ws.on('error', (error) => {
  console.error('WebSocket error:', error.message)
  process.exitCode = 1
})

ws.on('close', () => {
  console.log('\nСоединение закрыто.')
  if (rl) rl.close()
})

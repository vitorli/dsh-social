#!/usr/bin/env node
/**
 * Временный публичный https/wss-адрес для локального relay через localtunnel.
 * Нужен, чтобы друг мог присоединиться, пока relay крутится на этом компьютере.
 *
 *   node scripts/tunnel.mjs            # порт 8787 по умолчанию
 *   node scripts/tunnel.mjs 8787
 *
 * Печатает PUBLIC_URL=https://… и записывает его в PUBLIC_URL_FILE (по умолчанию
 * %TEMP%/dsh-social-public-url.txt). Relay с таким PUBLIC_URL_FILE читает файл
 * на каждый invite.create, поэтому его не нужно перезапускать после смены адреса.
 * Адрес живёт, пока жив процесс; после перезапуска он обычно меняется.
 */
import path from 'node:path'
import os from 'node:os'
import { writeFileSync } from 'node:fs'
import localtunnel from 'localtunnel'

const port = Number(process.argv[2] || process.env.TUNNEL_PORT || 8787)
const urlFile = process.env.PUBLIC_URL_FILE || path.join(os.tmpdir(), 'dsh-social-public-url.txt')

async function start() {
  try {
    const tunnel = await localtunnel({ port })
    try {
      writeFileSync(urlFile, tunnel.url)
    } catch (error) {
      console.error('не удалось записать PUBLIC_URL_FILE:', error && error.message ? error.message : error)
    }
    console.log(`PUBLIC_URL=${tunnel.url}`)
    tunnel.on('close', () => {
      console.log('localtunnel закрыт — переподключаюсь…')
      setTimeout(start, 2000)
    })
    tunnel.on('error', (error) => {
      console.error('localtunnel error:', error && error.message ? error.message : error)
    })
  } catch (error) {
    console.error('localtunnel start failed:', error && error.message ? error.message : error)
    setTimeout(start, 5000)
  }
}

// Держим процесс живым даже без активных запросов.
setInterval(() => {}, 1 << 30)
void start()

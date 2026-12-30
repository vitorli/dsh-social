import { WebSocket } from 'ws'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const st = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.dsh', 'social', 'state.json'), 'utf8'))
const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const ws = new WebSocket('wss://clean-wolves-tap-7r92.loca.lt/ws', { headers: { 'user-agent': ua, origin: 'dsh-app://app' } })
const timer = setTimeout(() => { console.log('TIMEOUT'); process.exit(1) }, 20000)
ws.on('open', () => { console.log('open (browser UA ok)'); ws.send(JSON.stringify({ type: 'hello', v: 1, token: st.identity.token })) })
ws.on('message', (d) => { const m = JSON.parse(String(d)); console.log('frame', m.type); if (m.type === 'welcome') { console.log('members', m.members.map(x=>x.nickname+':'+x.online).join(',')); clearTimeout(timer); ws.close(); setTimeout(()=>process.exit(0),200) } })
ws.on('error', (e) => { console.log('ERR', e.message); process.exit(1) })
ws.on('unexpected-response', (req, res) => { console.log('unexpected', res.statusCode, res.headers['content-type']); let b=''; res.on('data',c=>b+=c); res.on('end',()=>{ console.log(b.slice(0,500)); process.exit(1) }) })

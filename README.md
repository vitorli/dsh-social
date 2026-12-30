# DSH Social — MVP

Маленькая текстовая общалка для своих, встроенная в боковую панель
DeepSeek Harness. Два (и больше) человека ставят один бандл `dsh-social`,
оба подключаются к общему relay и переписываются в одной комнате.

```
плагин_общалка/
  packages/dsh-social/        бандл для DSH: клиентская панель + хост-хранилище входа
  packages/dsh-social-relay/  relay: HTTP + WebSocket + SQLite (зависимость — только ws)
  scripts/peer.mjs            консольный второй участник для ручных проверок
```

Проверено на DSH 0.3.0-rc.4. Нужен Node.js ≥ 22.5 (на 22.11 `node:sqlite`
включается флагом `--experimental-sqlite` — он уже в npm-скриптах), для
публичного сервера рекомендуется Node 24.

## Быстрый старт

```powershell
# из корня репозитория
npm install
npm run start:relay        # http://localhost:8787, база: packages/dsh-social-relay/data/social.db
```

При первом запуске (участников ещё нет) relay печатает стартовую
одноразовую ссылку `http://localhost:8787/invite/<код>`. Позже новые ссылки
создаются кнопкой **Пригласить** в чате или командой:

```powershell
npm run invite             # ещё одна ссылка (срок жизни — INVITE_TTL_HOURS, по умолчанию 168 ч)
```

Затем:

1. Установи бандл `packages/dsh-social` как плагин DSH (Plugins → Add plugin →
   путь к папке пакета или собранный `npm pack` `.tgz`; после установки
   перезапусти DSH).
2. В боковой панели DSH появится **Social**. Открой его, вставь ссылку из
   шага 1 в поле «Ссылка-приглашение», придумай ник, нажми «Войти».
3. Второй участник ставит тот же бандл `dsh-social`, ты жмёшь в чате
   **Пригласить** → **Скопировать** и отправляешь ему новую ссылку. Он вставляет
   её в свой Social.

Проверить переписку без второго DSH можно из терминала:

```powershell
npm run peer -- "http://localhost:8787/invite/<код>" "Боб"
```

Печатай в консоль — сообщения уйдут в комнату, ответы из DSH появятся там же.
`/who` показывает участников, `/quit` выключает консольного пира.

## Другу: установка и вход

Опубликовано: https://github.com/vitorli/dsh-social (релиз
[v0.1.0](https://github.com/vitorli/dsh-social/releases/tag/v0.1.0)).

1. В DSH открыть **Plugins → Add plugin** и вставить адрес релизного tgz:
   `https://github.com/vitorli/dsh-social/releases/download/v0.1.0/dsh-social-0.1.0.tgz`
   (альтернатива — git-спецификация на пакет в монорепо:
   `github:vitorli/dsh-social#4d1ca0eea2240a85b74a88a4d6b992ddb3478603&path:packages/dsh-social`).
2. Перезапустить DSH, открыть **Social** в боковой панели.
3. Вставить одноразовую ссылку-приглашение, придумать ник, нажать «Войти».

## Установка в профиль DSH

Удобнее всего — штатный менеджер плагинов DSH: **Plugins → Add plugin** и
указать локальный путь `packages/dsh-social` (или `.tgz` из `npm pack`).
После установки нужен перезапуск DSH: панель **Social** появится в левой
боковой панели.

Вручную профиль (например `~/.dsh/profiles/desktop`) устроен так: бандл
добавляется в `dependencies` в `package.json` и его имя — в
`dsh.profile.bundles`:

```json
{
  "dependencies": { "dsh-social": "link:C:/…/плагин_общалка/packages/dsh-social" },
  "dsh": { "profile": { "bundles": [ "…", "dsh-social" ] } }
}
```

Самой записью в `dependencies` управляет пакетный менеджер DSH; ручной
вариант пригоден, если менеджер плагинов недоступен.

## Настройки relay

| Переменная | По умолчанию | Смысл |
| --- | --- | --- |
| `PORT` | `8787` | порт HTTP/WS |
| `HOST` | `0.0.0.0` | адрес прослушивания |
| `DSH_SOCIAL_DB` | `packages/dsh-social-relay/data/social.db` | файл SQLite |
| `PUBLIC_URL` | строится из запроса или `http://localhost:PORT` | внешний адрес, из которого собираются ссылки-приглашения |
| `PUBLIC_URL_FILE` | — | файл с публичным адресом; читается на каждый `invite.create` (удобно для туннеля, см. ниже) |
| `ROOM_NAME` | `Общалка` | имя комнаты (создаётся при первом старте) |
| `INVITE_TTL_HOURS` | `168` | срок жизни новых приглашений, `0` — бессрочно |

Локальные переменные `PORT`/`HOST` не пересекаются с DSH: relay — отдельный
процесс.

## Подключить друга сейчас, без VPS (туннель)

Если relay пока крутится на этом компьютере, его можно временно открыть наружу
через localtunnel (пакет уже в devDependencies):

```powershell
# 1) relay читает публичный адрес из файла
$env:PUBLIC_URL_FILE = "$env:TEMP\dsh-social-public-url.txt"
npm run start:relay

# 2) в другом окне: печатает PUBLIC_URL=https://…loca.lt и сам пишет адрес в тот же файл
npm run tunnel

# 3) новая одноразовая ссылка для друга
npm run invite
```

После запуска туннеля relay **не перезапускай** — localtunnel может отвалиться.
Если `npm run tunnel` переподключился с новым адресом, `npm run invite` (или
кнопка «Пригласить» в чате) соберёт новую ссылку уже с актуальным адресом:
`PUBLIC_URL_FILE` читается на каждый `invite.create` без перезапуска relay.
Старые ссылки со старым адресом при этом перестанут работать.

У localtunnel есть страница-подтверждение: при первом открытии ссылки в браузере
он покажет 511 и поле «IP Address». Нужно ввести IP, который показан на этой же
странице (это публичный IP друга), и нажать Continue. После этого браузер и
WebSocket из DSH с того же IP получают доступ на 7 дней. Ссылка-приглашение при
этом не расходуется — просто открой её в браузере и подтверди, а потом вставь в
DSH → Social.

Туннель живёт, пока жив процесс; для постоянной работы — VPS/домен ниже.

## Деплой для друга

Другу нужен доступный по сети адрес. Самый короткий путь — VPS + HTTPS-прокси
(Caddy сам получает сертификат):

```caddyfile
chat.example.ru {
    reverse_proxy 127.0.0.1:8787
}
```

На сервере:

```bash
PUBLIC_URL=https://chat.example.ru ROOM_NAME=Общалка PORT=8787 \
  node --experimental-sqlite packages/dsh-social-relay/src/server.js
```

Или в Docker (образ собирается из `packages/dsh-social-relay`, внутри Node 24):

```bash
docker build -t dsh-social-relay packages/dsh-social-relay
docker run -d --name dsh-social --restart unless-stopped \
  -p 127.0.0.1:8787:8787 -v dsh-social-data:/data \
  -e PUBLIC_URL=https://chat.example.ru -e ROOM_NAME=Общалка \
  dsh-social-relay
```

Важно: при работе за прокси задай `PUBLIC_URL=https://…` — иначе relay будет
генерировать ссылки-приглашения с `http://localhost`. Клиент сам превращает
`https://` в `wss://` (и `http://` в `ws://`), поэтому отдельная настройка
WebSocket не нужна.

Данные — один файл SQLite в `DSH_SOCIAL_DB` (по умолчанию в
`packages/dsh-social-relay/data/social.db`). Бэкап: `sqlite3 social.db
".backup backup.db"` или копия файла при остановленном relay.

## Как это устроено

- **Клиент `dsh-social`** — один файл `client.js` для
  `window.__ModuleLoader__.load`; React берётся из `require('react')`. Он
  добавляет пункт **Social** в `sidebar.panellist` и страницу в слот `main`.
  Браузер сам открывает WebSocket к relay по адресу из приглашения:
  `ws(s)://host/ws`.
- **Хост `dsh-social`** — только хранилище входа. Через
  `ctx.webServer.register` отдаёт `GET/PUT/DELETE /api/social/state`; данные
  лежат в `$DSH_HOME/social/state.json` (`baseUrl`, `token`, `memberId`,
  `nickname`), поэтому вход переживает перезапуск DSH и смену порта веб-морды.
- **Relay** — HTTP (`/healthz`, `/invite/<код>` — страница-подсказка) и
  WebSocket (`/ws`). Сообщения, участники и приглашения — в SQLite
  (`node:sqlite`). Токены устройств и коды инвайтов хранятся только как
  sha256; сам токен выдаётся один раз при входе по приглашению.

### Протокол WebSocket (v1, JSON)

Клиент → сервер: `hello` (`{v:1, token}` или `{v:1, invite, nickname}`),
`send {clientMsgId, body}`, `history.request {beforeId, limit?}`,
`invite.create`.

Сервер → клиент: `welcome {room, me, token?, members, messages, hasMore}`,
`ack {clientMsgId, message}`, `message {message}`, `presence {memberId,
nickname, online}`, `history {messages, hasMore}`, `invite.created {url,
expiresAt}`, `error {code, message?, clientMsgId?, fatal?}`.

`Msg = {id, memberId, nickname, body, createdAt, clientMsgId?}`.

Поведение: последние 100 сообщений приходят в `welcome`, более старые — по
`history.request` (до 100 за раз). `send` идемпотентен по паре
(участник, `clientMsgId`): повтор возвращает тот же `ack` и не создаёт
дубль. Инвайт одноразовый и сгорает только при успешном входе (занятый ник
его не тратит). Онлайн считается по живым сокетам: несколько окон одного
участника не мигают. Лимит — 10 сообщений за 10 секунд на участника,
сообщение — до 2000 символов, ник — до 32.

## Тесты

```powershell
npm test
```

- `packages/dsh-social-relay/test/relay.test.mjs` — 11 тестов: инвайты и
  транзакции, токены, ack/broadcast, идемпотентность, валидация, presence,
  пагинация истории, рестарт relay, rate limit.
- `packages/dsh-social/test/state-store.test.mjs` — хранилище входа хоста.

## Ограничения MVP

Одна комната; только текст; без голоса/видео, файлов, реакций, ролей, ботов
и E2E-шифрования — сообщения лежат на relay открыто. Приватность держится на
том, что адрес relay и приглашения не публичны. Публикация в npm и реальный
деплой — следующие шаги, которые делаются на твоей стороне (`npm publish`
для `packages/dsh-social`, сервер/домен для relay).

# DSH Social

DSH Social adds a **Social** entry to the DSH sidebar. It is a small text room
for a few friends, rendered right inside the main panel.

## How it works

The bundle is only the client + a tiny host-side state file. Messages travel
through a separate relay that you run yourself (see the `dsh-social-relay`
package in the same repository). The host half of the bundle stores the room
address, the device token and your nickname in `$DSH_HOME/social/state.json`,
so the login survives DSH restarts.

## First run

1. Install the bundle and open **Social** in the sidebar.
2. Paste a one-time invite link (`https://…/invite/<code>`) and pick a nickname.
3. Chat. The **Пригласить** button in the header creates a fresh one-time link.

## What is inside

- one shared room with text messages, timestamps and date separators;
- online status for every participant;
- message history stored by the relay (last 100 messages load on connect, older
  pages load on demand);
- automatic reconnect with a small backoff, and a local queue for messages
  written while the connection was down;
- no voice, files, reactions, bots or encryption — that is outside this MVP.

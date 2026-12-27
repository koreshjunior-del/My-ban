# WhatsApp Bot (Baileys)

WhatsApp multi-device bot: `/bug` burst, `/ban` group kick with auto-kick ban list.

Runs on any box with **Node 20 or newer** (VPS, laptop, container). Uses Baileys — pairs as a linked device, no Meta app review needed.

> Node 18 will fail: Baileys 6.7.x refuses to install on anything below Node 20. Check with `node -v`; upgrade at https://nodejs.org.

## Run

```bash
npm install
npm start
```

`libsignal` (a Baileys dependency that normally installs straight from GitHub over git/SSH) is vendored in `vendor/libsignal-6.0.1.tgz` and pinned via `overrides` in `package.json`. That means `npm install` needs **no git, no SSH key, and no GitHub access** — plain registry access is enough.

### If `npm install` errors

| Error | Cause | Fix |
|---|---|---|
| `EBADENGINE` / `This package requires Node.js 20+` | Node 18 or older | Install Node 20+ (`node -v` to check) |
| `Cannot find module '@whiskeysockets/baileys'` on `npm start` | install failed or was skipped | run `npm install` in the folder that contains `package.json` |
| `Permission denied (publickey)` / `spawn git ENOENT` | old lockfile pointing at a git URL | already fixed in this version — the vendored tarball replaces it |

First run prints a QR. On the phone: **WhatsApp → Settings → Linked devices → Link a device** and scan it. The session is saved in `./auth`, so later starts skip the QR.

### Pair with a code instead of QR (headless / SSH)

```bash
PAIR_NUMBER=60123456789 npm start
```

`PAIR_NUMBER` = the WhatsApp number of the **bot account** (country code, digits only). It prints an 8-character code. On the phone: **WhatsApp → Settings → Linked devices → Link with phone number** and type it.

### Optional Telegram bridge (see pairing code / status from anywhere)

Set `TG_BOT_TOKEN` (BotFather token) and `TG_CHAT_ID` (your TG user id). Pairing codes and connect/disconnect messages get sent to that chat — handy on a headless VPS.

## Commands

Default prefixes: `!` `/` `.`

| Command | What it does |
|---|---|
| `/bug [count] [delayMs] [text]` | Burst messages into this chat. Defaults: 200 msgs, 25ms gap |
| `/bugall [count] [delayMs] [text]` | Same, but each message mentions every group member (group only) |
| `/buglong [chars] [text]` | One giant message, default 60000 chars, max 65000 |
| `/buguser <number> [count] [delayMs] [text]` | Burst a DM at any number (country code, digits) |
| `/stop` | Stop the burst in this chat |
| `/ban @user` / reply to a message | Kick from group + save to ban list |
| `/bannumber <number>` | Ban a number globally: messages auto-deleted, auto-kicked from groups |
| `/banchannel <channel link or id>` | Delete messages forwarded from that channel |
| `/unbanchannel <channel link or id>` | Remove a channel from the ban list |
| `/channellist` | Show banned channels |
| `/banall` | Remove every non-admin member (owner only when OWNER_NUMBERS set) |
| `/unban <number>` | Remove from ban list |
| `/banlist` | Show ban list |
| `/status` | Uptime, active burst, ban count |
| `/help` | Command list |

Banned numbers: their messages get deleted and they get kicked again if they are still in the group; they also get auto-removed whenever they join a group the bot is in (bot must be admin with "delete messages" + "remove members").

Banned channels: any group message forwarded from a banned channel — or posting a link to it — gets deleted automatically. Ban a channel by forwarding a post from it and sending `/banchannel`, by replying to such a post with `/ban`, or by pasting the channel link: `/banchannel https://whatsapp.com/channel/XXXX`.

## Env vars

| Var | Default | Meaning |
|---|---|---|
| `PAIR_NUMBER` | – | Bot account number for code pairing |
| `OWNER_NUMBERS` | – | Comma-separated numbers allowed to run commands (empty = anyone) |
| `PREFIX` | `!,/, .` | Accepted command prefixes, comma-separated |
| `AUTH_DIR` | `./auth` | Where the WhatsApp session is stored |
| `BAN_FILE` | `./bans.json` | Ban list file |
| `DEFAULT_COUNT` | `200` | Default burst size |
| `DEFAULT_DELAY` | `25` | Default gap between messages (ms) |
| `TG_BOT_TOKEN` / `TG_CHAT_ID` | – | Optional Telegram notifications |

## Deploy from GitHub

Push the repo, then point any Docker/Node host at it. Build uses the `Dockerfile`;
start command is `node index.js`.

- Mount a persistent volume at `/data` — it holds `auth/` (WhatsApp session) and `bans.json`.
  Without a volume, every restart/redeploy asks you to pair again.
- Env vars: `PAIR_NUMBER` (bot account, country code + digits), `OWNER_NUMBERS` (your number, locks commands),
  optional `TG_BOT_TOKEN` + `TG_CHAT_ID`.

## Notes

- Only the bot's own number is linked. Nobody you target has to be paired — `/buguser` just messages their number.
- Bursting is spam: WhatsApp rate-limits and will ban the linked number. Use a number you can lose.
- Bot must be group admin with "delete messages" + "remove members" for `/ban`, `/banall`, auto-kick.
- Keep it running: `tmux new -s wabot 'node index.js'` or a systemd unit.

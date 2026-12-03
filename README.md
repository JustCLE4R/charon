# charon

A small Discord bot that sits in one voice channel 24/7 so the channel's uptime counter keeps running. It joins self-muted and self-deafened, plays and decodes no audio, and doesn't need FFmpeg or Opus.

- Slash commands for admins only (needs **Manage Server**): `/join`, `/leave`, `/mode`, `/activity`, `/status`
- Rejoins on its own after a restart, a network drop or a gateway drop, waiting 3s → 6s → 15s → 30s between tries
- Choose what happens when someone moves or disconnects the bot: `auto-rejoin` (default) or `stay-disconnected`
- Sends Telegram alerts through [teleHook](https://github.com/JustCLE4R/teleHook) for outages, recoveries, manual disconnects and fatal errors
- Keeps its state in `data/state.json`, written atomically

## Requirements

- Node.js **24 LTS** (the `@discordjs/voice` release with DAVE support needs 22.12+), or just Docker
- A Discord application with a bot user. No privileged intents are needed.
- Bot invite scopes: `bot applications.commands`. Permissions: **View Channel** and **Connect**.

## Setup

```bash
cp .env.example .env      # fill in DISCORD_TOKEN, DISCORD_CLIENT_ID and optionally the TELEHOOK_* values
npm ci
```

### Register the slash commands

Run this once, and again whenever the commands change:

```bash
npm run deploy-commands
```

If `DISCORD_GUILD_ID` is set, the commands are registered in that guild and show up right away. If it's empty, they're registered globally, which can take up to an hour.

With Docker, use the built image instead:

```bash
docker compose run --rm charon node dist/commands/deploy.js
```

### Run with Docker (recommended)

```bash
mkdir -p data && sudo chown 1000:1000 data   # the container runs as the non-root "node" user (uid 1000)
docker compose up -d
docker compose logs -f
```

### Run locally

```bash
npm run build && npm start     # or: npm run dev
```

## Commands

| Command | What it does |
| --- | --- |
| `/join [channel]` | Joins `channel`, or your current voice channel if you leave it out. Saves it as the target and turns standby on. |
| `/leave` | Leaves voice and turns standby off. The bot won't rejoin until the next `/join`. |
| `/mode <auto-rejoin\|stay-disconnected>` | Sets what happens when someone moves or disconnects the bot. |
| `/activity set <type> <text> [status] [detail]` | Sets the bot's presence (Playing/Listening/Watching/Competing/Custom; online/idle/dnd). `detail` adds a second line under the activity. It's restored after restarts. Discord doesn't let bots show activity images. |
| `/activity clear` | Removes the activity and goes back to plain online. |
| `/status` | Shows the connection, target channel, session uptime, reconnect count, mode and teleHook status. |

## How disconnects are handled

- **Network or voice drop**: the bot waits up to 5s for the voice library to recover on its own. If it doesn't, the bot destroys the connection and builds a new one, waiting 3s, 6s, 15s, then 30s between tries.
- **Moved or disconnected by someone**:
  - `auto-rejoin`: the bot goes back to the target channel after 3s. If it keeps getting kicked, the wait grows to avoid rate limits.
  - `stay-disconnected`: the bot leaves, turns standby off and sends an alert.
- **Startup**: if standby was on, the bot rejoins the saved channel and restores its presence.
- **Watchdog**: every 30s it checks that the bot is still connected, in case an event was missed.

## teleHook alerts

The bot sends `POST {TELEHOOK_URL}/api/send` with `{"chat_ids": [...], "message": "..."}`, following teleHook's API. Alerts go out when:

1. the bot has been disconnected from the target for longer than `DISCONNECT_ALERT_SECONDS` (default 60)
2. it reconnects after an outage alert was sent
3. it was moved or disconnected by someone while in `stay-disconnected` mode
4. there's a fatal exception, an unhandled rejection, a Discord gateway error, or a failed login

Alerts of the same kind are sent at most once per `TELEHOOK_COOLDOWN_SECONDS` (default 300). teleHook has no authentication of its own. If you put it behind an auth proxy, set `TELEHOOK_AUTH_HEADER` (for example `Authorization: Basic …`). If `TELEHOOK_URL` or `TELEHOOK_CHAT_IDS` is empty, alerts are turned off and the bot logs a warning.

## Health endpoint

Charon exposes a minimal internal HTTP endpoint at `GET /health` (default `0.0.0.0:8080`; never published to the host) for Docker healthchecks and [Atlas](https://status.yudistira.dev), which monitors Charon over the shared `atlas_net` Docker network.

| Env var | Default | Description |
| --- | --- | --- |
| `HEALTH_PORT` | `8080` | Port for `GET /health` (`0` disables the health server) |
| `HEALTH_HOST` | `0.0.0.0` | Bind host inside the container |

Status rules: `ok` (`200`) when the Discord gateway is ready and standby is either off or connected; `degraded` (`200`) while reconnecting within `DISCONNECT_ALERT_SECONDS`; `down` (`503`) if the gateway is not ready or disconnected longer than `DISCONNECT_ALERT_SECONDS`. No guild IDs, channel IDs, user IDs, or tokens are ever returned.

The Docker healthcheck in `docker-compose.yml` reads `HEALTH_PORT` from the container environment at runtime, so it follows whatever port you set. Two consequences:

- `HEALTH_PORT=0` disables the health server, so the Docker healthcheck will report the container as **unhealthy** (and Atlas will report Charon down).
- If you change `HEALTH_PORT`, also update the Charon URL in Atlas's `config/monitors.yaml` (default `http://charon:8080/health`). Never publish the port to the host; Atlas reaches it over `atlas_net`.

## Development

```bash
npm run typecheck   # tsc --noEmit
npm test            # vitest: state store, rejoin policy, teleHook client
npm run build
docker build .
```

The code is laid out like this:

- `src/index.ts`: startup, lifecycle and signal handling
- `src/config.ts`: environment variable checks
- `src/state/store.ts`: state persistence
- `src/voice/manager.ts`: the connection state machine
- `src/voice/policy.ts`: the pure decision logic
- `src/services/telehook.ts`: the teleHook client
- `src/commands/`: the slash commands and `deploy.ts`

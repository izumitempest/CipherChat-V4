# CipherChat — Deploy in 5 Minutes

CipherChat is a private, end-to-end-encrypted chat that runs on your own
server. No accounts, no message history, nothing stored. You create a room,
share the link and password, and talk. When you're done, you burn the room.

## What you need

- A computer or VPS running Linux with **Docker** and **Docker Compose**
  installed
- About 10 minutes of your time

That's it. No coding, no command-line wizardry.

## Step 1: Get the files

Download the CipherChat deploy bundle from this release page and unzip it:

```bash
unzip cipherchat-deploy-v__VERSION__.zip
cd cipherchat-deploy-v__VERSION__
```

The images this bundle runs are pinned to this release. Nothing here
follows `latest`, so the server does not change under you until you take
the next bundle.

## Step 2: Configure

Copy the example configuration and open it in a text editor:

```bash
cp .env.example .env
```

Fill in two values:

```
# Generate this: openssl rand -hex 24
RELAY_INTERNAL_TOKEN=your-secret-token-here

# Your domain name (e.g., chat.example.com)
CADDY_SITE=your-domain.com
```

- **RELAY_INTERNAL_TOKEN**: A secret password between the web app and the
  relay. Generate one by running `openssl rand -hex 24` in your terminal.
- **CADDY_SITE**: Your domain name. Caddy will automatically get a free
  SSL certificate (HTTPS) for it.

The rest of the file is optional. Two settings worth knowing about:

- **RATE_LIMIT_SCALE**: set it (say, `20`) if many people will reach your
  server from one address (an onion gateway, a shared tunnel). Every
  per-address limit is multiplied by it.
- **METRICS_TOKEN**: set it if you want to scrape `/api/metrics`. Without
  it the route does not exist.

Save the file and close it.

## Step 3: Start

Either run the launcher, which makes the `.env` for you if it is missing:

```bash
./start.sh
```

or start the stack directly:

```bash
docker compose up -d
```

Docker will download the CipherChat images, start the web server, relay, and
Caddy, and set up the database. This takes a minute the first time.

When it's done, your CipherChat instance is live at `https://your-domain.com`.

## Step 4: Use it

Open `https://your-domain.com` in your browser. Create a room, share the link
and password through different channels (e.g., link by email, password by
text message), and start chatting.

## Step 5: Stop (when you're done)

```bash
docker compose down
```

This stops the server but keeps your database. To remove everything
including the database:

```bash
docker compose down -v
```

## Backups

The database holds the room registry (public keys and room settings, never
messages). `./backup.sh` takes a consistent copy while the server is
running, writes it to `backups/` with a checksum, and keeps the last 14:

```bash
./backup.sh                      # back up now (the server keeps running)
docker compose stop web          # a restore needs the web server stopped
./backup.sh restore <file>       # put a backup back (it checks the checksum)
docker compose up -d web         # and start it again
```

The script refuses to restore while the web server is running, and
refuses a backup whose checksum no longer matches.

## Troubleshooting

| Problem | Fix |
|---------|-----|
| `docker: command not found` | Install Docker from https://docker.com |
| `docker compose: command not found` | Install Docker Compose plugin |
| Site won't load | Make sure ports 80 and 443 are open on your server firewall |
| SSL certificate error | Make sure your domain points to this server's IP address |
| Can't create a room | Check `.env` has `RELAY_INTERNAL_TOKEN` set |
| Composer says "Reconnecting" and never stops | The web app and the relay disagree on `RELAY_INTERNAL_TOKEN`, or the relay cannot be reached. Run `docker compose logs relay` and check the token is the same one you set |
| A letter says "Not sent" | The relay did not take it. Press **Try again**; if it keeps happening, check the relay's logs |

## Security notes

- CipherChat encrypts everything in your browser. The server cannot read
  messages.
- The `RELAY_INTERNAL_TOKEN` is a secret — don't share it.
- Burn rooms when you're done with them. There is no undo.
- No message history is stored anywhere on the server.

## Upgrading

Take the deploy bundle from the new release, keep your `.env`, and start
it from its folder (it uses the same volume names, so the database comes
along):

```bash
cd cipherchat-deploy-v__VERSION__   # the NEW bundle's folder
cp ../cipherchat-deploy-vOLD/.env .env
docker compose up -d
```

The migration step backs the database up and applies any pending schema
changes before the new web server starts. Your rooms and database are
preserved.

Use the new bundle's `docker-compose.yml` and `Caddyfile` together, not
one without the other: the edge is an image this project publishes, and
a stock Caddy cannot load this Caddyfile.

Coming from a bundle up to rc3? Those bundles could not work in a
production build (the release notes say why). The procedure above is
all it takes: a fresh start and an upgrade are the same steps.

## Help

Having trouble? Email **lilice308@gmail.com** or file an issue on GitHub.

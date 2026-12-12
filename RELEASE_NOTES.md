# CipherChat v1.0.0-rc4

A conversation that leaves no trace.

CipherChat is an ephemeral, end-to-end-encrypted chat that runs in your
browser. A room is a link and a password. When you are done, you burn
it. There are no accounts, and no message history is stored on any
server.

This is the fourth release candidate. It is feature-complete, and its
limits are listed below. The build history is in CHANGES.md and is not
repeated here. These notes are written for strangers.

## Read this first: rc2 and rc3 could not work

A production build of rc2 or rc3 could not create a room or enter
one. The Content-Security-Policy those releases ship had no
`'wasm-unsafe-eval'`. The room password is stretched by argon2id, which
is WebAssembly, and a browser refuses to compile WebAssembly under such
a policy. So every password failed, and the create sheet blamed the
connection. Development builds were not affected, which is why nobody
saw it.

The rc3 images had two more faults of the same kind. The relay image
was missing a file it imports, so the relay could not start. The edge
configuration used a directive that the stock Caddy image does not
carry, so the edge refused it.

If you deployed either, it was not something you did. This release is
the first one that has been run as it ships: built into its images,
brought up behind its own edge, and driven by a browser from end to
end.

## What changed since rc3

Twenty-seven findings, numbered B46 to B72 in `bugs/BUGS.md`. What a
member notices:

- **Rooms work in a production build** (B46). See above.
- **Re-key room re-keys the room** (B54). It used to change a key
  nobody else could open and leave the room's key as it was.
- **Changing the password keeps the room together** (B55). The new
  password is derived in the creator's browser and is never sent. A
  room still keyed by its password is moved to a random key before the
  password changes, so the members who are in it keep talking.
- **The old password stops at the door, and only there** (B55, B56).
  Whoever holds only the old password can no longer join. A member who
  is already in the room stays in it until they leave or lose their
  connection; when they come back they need the new one, and the room
  says so instead of looking open.
- **A letter that did not leave says so** (B58). Twenty seconds without
  the relay's acknowledgment and it reads "Not sent", with a way to
  try again.
- **The composer closes when the room is not on the relay** (B57). It
  used to take letters into a room the socket had been asked to leave,
  and they went nowhere. It opens again by itself when the room is
  back.
- **Voice notes can be recorded** (B48). The page's own policy forbade
  the microphone outright.
- **The dark theme does not flash light on load** (B47).
- **A room left and entered again is on the desk**, and its card knows
  how many are in it (B60).
- **The room's clock runs even when the room is not open** (B59). A
  room that ran out behind the desk used to keep its keys until the
  next visit.
- **A failed send keeps the letter** (B67): the text, the attachment
  and the reply are put back.
- **Keyboard**: Space on a banner's "Dismiss" dismisses it instead of
  opening the room (B71), and the lifetime picker's arrows move the
  choice (B72).

What an operator notices:

- **The relay asks for a token and keeps no names** (B50, B51). A join
  without one closes the socket. The relay's memory holds member ids.
- **`/api/metrics` is closed unless you open it** (B63). Set
  `METRICS_TOKEN` and it answers only to that bearer token. Unset, the
  route does not exist.
- **A silent eviction is signed by the member asking for it** (B64).
- **The WebSocket library is patched** (AUDIT.md, Round 37). A
  high-severity advisory against `ws` was published; the socket stack
  moved to releases that require the fix, in the app and in the relay.
- **Every service has a memory limit and `no-new-privileges`** (B70).
  The web and relay images run as their own accounts. The edge keeps a
  single capability, the one for ports 80 and 443.
- **The edge has its own image** (B49). It is Caddy with the
  rate-limit module; a stock Caddy cannot load this Caddyfile. The
  release builds and publishes it beside the other three.
- **A flood guard at the edge**, above the app's own limits, with
  `RATE_LIMIT_SCALE` for a deployment where visitors share one address.
- **`backup.sh` takes a snapshot, not a file copy** (B68), and a restore
  refuses to run over an open database or a changed checksum.

For the project:

- **Bun is pinned in CI** (1.4.5), and the release workflow runs lint,
  types and the test suite before it builds an image.
- **`middleware.ts` is `proxy.ts`**, as Next 16 names it (B65).
- **The room is its own chunk** (B66): the landing page's first load no
  longer carries the whole product.

## What it is

Secure first contact. When you need a private channel right now with
someone you can verify another way: share the link through one channel,
the password through another, and talk. The server relays ciphertext it
cannot read. Keys are derived and held in your browser only.

- A room is a link and a password, both generated with a CSPRNG. The
  arithmetic is in DESIGN.md §5.
- Messages, files, reactions and quoted replies are encrypted, signed
  and padded to uniform sizes. The relay cannot tell typing from
  messages. A file is padded to the smallest size bucket that holds
  it, so the relay learns the bucket and not the file's true size.
- Message timers run from 5 seconds to 24 hours. Rooms can be set to
  expire, from minutes to 30 days, or to last until burned. The creator
  can burn the room for everyone.
- Photos are checked for EXIF metadata. If the metadata cannot be
  stripped, the photo is not sent.
- Keys rotate on every departure, to a new random key that is not
  derived from the password. A member who closes the tab without leaving
  is written out after two minutes, as long as anyone remains connected.
- PWA: installs from the browser, has an offline shell, and shows local
  notifications while the app is running.
- Self-hosting uses the same Docker Compose stack as the public
  deployment. See `deploy/`.

## What it isn't

- Not a Signal competitor. No accounts, no contact graph, no voice or
  video calls, no long-lived identity. It is a room, not a messenger.
- Not anonymous. The relay sees who talks to whom, when, and how much.
  Frame sizes are uniform, so file sizes and typing patterns are
  hidden, but the fact of communication is not.
- Not a vault. View-once is a promise between members, not enforcement.
  A member can keep what they decrypt. Signal has the same limit.
- Not for nation-state adversaries. If that is your opponent, use Signal
  or SimpleX.

## The limits

README.md has a section called "What CipherChat does NOT protect
against". The short version:

- **The relay sees metadata.** Who talks to whom, when, how much.
- **A password change locks the door, it does not clear the room.**
  Members who are in keep talking. To remove someone for good, burn the
  room.
- **A room still on its first, password-derived key has no secrecy from
  password holders.** It moves to a random key at the first departure,
  re-key or password change.
- **Endpoint compromise reads everything.**
- **Mobile notifications arrive only while the app is running.**
  MOBILE.md says why, and what web push would cost.
- **Insiders can sabotage.** A member can publish the room key out of
  band. Group end-to-end encryption keeps outsiders out; it cannot
  police participants.

Every security property in these notes is enforced by a named test. The
suite inventory is in CHANGES.md, the security contract in SECURITY.md,
the dependency-audit policy in AUDIT.md, and the threat model in
DESIGN.md §6. What is still open is in `bugs/BUGS.md`.

## Verify it

```bash
bun install
bun run lint
bunx tsc --noEmit
bun run test                    # the unit suites

# The E2E suite runs against the production stack, never a mock:
docker compose -f deploy/docker-compose.yml up -d --build
E2E_BASE_URL=http://localhost bunx playwright test
```

The E2E suite drives the whole product through the built images and the
edge: create, join, message, reply, react, EXIF strip with byte
verification in the receiver's viewer, view-once, leave, rotation,
rejoin, burn; then a tokenless relay join, a line that goes down and
comes back, a password change, a re-key, a silent departure, and four
members in one room.

## Deploy it

**Docker images** (built and pushed on every release):

```
ghcr.io/izumitempest/cipherchat-web:<tag>
ghcr.io/izumitempest/cipherchat-web-migrate:<tag>
ghcr.io/izumitempest/cipherchat-relay:<tag>
ghcr.io/izumitempest/cipherchat-caddy:<tag>
```

**Deploy bundle** (attached to every release): `docker-compose.yml`,
`Caddyfile`, `.env.example`, `start.sh`, `backup.sh`, and a
plain-English `README.md`. Unzip, edit `.env` with your
`RELAY_INTERNAL_TOKEN` and `CADDY_SITE`, then run `./start.sh`. Your
instance is live at `https://<CADDY_SITE>`. Nothing is built on your
machine: the compose file pulls the images above, pinned to this
release.

### Upgrading from an earlier bundle

- Take this bundle's `docker-compose.yml` and `Caddyfile` both. The
  edge is a different image now, and the two files go together.
- The database needs nothing from you. The migration container applies
  the schema and, on a volume written by an older release, hands it to
  the account the web server runs as now.
- Three new settings, all optional: `RATE_LIMIT_SCALE` (raise it where
  visitors share one address), `METRICS_TOKEN` (opens `/api/metrics`),
  and `CADDY_RATE_LIMIT_EVENTS`.
- If you back up with `backup.sh`: the script changed. It now snapshots
  the stack's database through the web image, and it refuses to restore
  over a running server. Read its header before the first run.

See `deploy/MIGRATIONS.md` for backup and migration procedures.

## Reporting

- Vulnerabilities: see SECURITY.md. We aim to respond within 7 days.
  Credit is given in CHANGES.md if you want it. The project's whole
  history is there, including the rounds where the agent was wrong and
  said so.
- There is no in-app abuse report. A room ends when its time runs out,
  when the creator burns it, or when the operator terminates it. The
  mechanics are in SECURITY.md.

## What "rc4" means

The code is feature-complete, and CI is green on GitHub for the code
these notes describe (commit `b08cf9a`, run 48975647429). One job runs
lint, types, the unit suites, the dependency audit and the production
build. The other builds the stack as it ships on a clean runner and
drives it with a browser through all thirteen E2E tests, with no
retries. What remains before v1.0.0 is operational rather than code: a
domain, a Docker host, and a first deployment.

It took three runs to get there, and the first two are worth knowing
about. One was red at the dependency audit, on a new advisory (patched
above). The other had every container healthy and still failed, because
the workflow started the stack on HTTPS and polled HTTP. Neither was
anything a local suite could have caught.

The honest edge of this release is how it was found. Every release
before it passed the suites the project had, and could not make a room.
The suites never opened a page under a production policy, and the one
job that would have never reached one. What the checks here still do
not cover is written down in `bugs/FIXES.md`, section by section, under
"Still rough".

Every document in this repository follows one rule: claims are checked
against the code, and known limits are written down rather than hidden.

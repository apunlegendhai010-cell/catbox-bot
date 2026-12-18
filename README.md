# File sharing service

This is a self-hosted file-sharing service with a browser interface, a plain-text HTTP API, personal file libraries, albums, and temporary uploads.

> **Experimental storage backend.** Uploaded bytes are sent to **Discord** as
> bot message attachments and delivered back to browsers via signed CDN
> redirects. Local disk is used only as transient staging for an in-flight
> request and is deleted as soon as Discord confirms the upload. Do not use
> this for confidential or irreplaceable files. See `architecture/` for the
> full design, phase plan, and progress tracker.

## Requirements

- Node.js **22.5+** (uses the built-in `node:sqlite` module)
- A Discord bot token and a channel ID for live storage (the test suite uses an in-memory mock instead)

## Quick start

```bash
npm install
npm start            # http://localhost:3000
```

Optional environment variables:

| Variable             | Default              | Purpose                                                   |
| -------------------- | -------------------- | --------------------------------------------------------- |
| `PORT`               | `3000`               | HTTP port                                                 |
| `DATA_DIR`           | `./data`             | SQLite DB (not byte store)                                |
| `STAGING_DIR`        | `<DATA_DIR>/tmp`     | Local disk for in-flight upload bodies (production: `D:\catbox_staging`) |
| `PUBLIC_BASE_URL`    | request origin       | Override the base URL returned in API responses           |
| `TRUST_PROXY`        | unset                | Set to `1` behind a reverse proxy                        |
| `MAX_FILE_SIZE`      | `20mb`               | Per-file limit (bytes or `20mb` / `20MiB`)                 |
| `DISCORD_BOT_TOKEN`  | unset                | Single-bot token for a quick live setup                   |
| `DISCORD_CHANNEL_ID` | unset                | Channel that single bot uploads into                      |
| `DISCORD_BOT_ID`     | `primary`            | Label for the single bot                                  |
| `DISCORD_BOTS`       | unset                | JSON array of `{id,token,channelId}` for the bot fleet    |
| `DISCORD_TRANSPORT`  | `discord`            | Set to `mock` only for tests                              |
| `DISCORD_API_BASE`   | Discord v10 REST URL | Override for testing                                      |
| `SUPABASE_URL`       | unset                | Enables cloned Postgres metadata backend                  |
| `SUPABASE_SERVICE_ROLE_KEY` | unset         | Service key for the cloned Supabase project               |
| `UPSTASH_REDIS_REST_URL` | unset             | Enables Redis counters + CDN URL cache (card-free free tier) |
| `UPSTASH_REDIS_REST_TOKEN` | unset           | Upstash REST token                                        |
| `REDIS_HTTP_URL`     | unset                | Redis-over-HTTPS bridge (`{cmd,args}` POST) from the self-hosted stack; used for the media metadata/resolve cache |
| `REDIS_HTTP_TOKEN`   | service key          | Token for `REDIS_HTTP_URL` (falls back to `SUPABASE_SERVICE_ROLE_KEY`) |
| `EDGE_WARM`          | `on`                 | Warm the edge cache right after an upload (`off` disables) |
| `EDGE_WARM_BYTES`    | `2mb`                | Bytes primed per warmed media URL                         |
| `EDGE_WARM_QUEUE_MAX` | `32`                | Warm-up requests allowed to wait; the rest are dropped     |
| `DERIVATIVE_QUEUE_MAX` | `24`               | Pending MP4 jobs before new ones are skipped (never drops a file that cannot play as uploaded) |
| `DERIVATIVE_MAX_SOURCE_BYTES` | `1610612736` | Largest source worth converting (1.5 GiB); above it the original is served |
| `HF_FFMPEG_PATH` | `ffmpeg`          | ffmpeg binary used for derivatives; `ffprobe` is looked for beside it |
| `HF_PART_SIZE` | `8388608`          | Bytes per multipart part (8 MiB; S3 minimum is 5 MiB) |
| `HF_PART_CONCURRENCY` | `4`         | Bucket parts uploaded at once, per browser |
| `NODE_UPLOAD_SECRET` | unset                | Shared secret for `/internal/files` and node `/upload`    |
| `ADMIN_TOKEN`        | unset                | Enables token exchange for the `/admin` operator console  |
| `ADMIN_ALLOWED_ORIGINS` | Pages + API origins | Comma-separated HTTPS origins allowed to mutate admin state |
| `ADMIN_ALLOWED_IPS`  | unset                | Optional comma-separated IPs/CIDRs allowed to reach `/admin` |
| `ADMIN_OTP_SECRET`   | unset                | Optional Base32 TOTP secret for operator step-up MFA       |
| `ADMIN_MFA_REQUIRED` | `0`                  | Set to `1` to require TOTP for all admin writes            |
| `NODE_REGISTRY`      | unset                | Worker-side JSON list of alive node tunnels               |
| `TG_API_ID` / `TG_API_HASH` | unset        | Telegram app credentials for the cold archive (my.telegram.org); used only by `scripts/tg-login.js` and the archive worker |
| `TG_SESSION`         | unset                | Telegram user session string exported by `scripts/tg-login.js`. Treat as a password: it is the archive account |

Video playback and the three cache tiers (edge chunk cache, browser service
worker, Redis metadata cache) are documented in
[`docs/video-streaming-cache.md`](docs/video-streaming-cache.md), including the
Cloudflare Cache Rule + Origin Range Requests settings and how to verify a
cache hit.

To start over, stop the server and delete the `data/` directory; it is
recreated (empty) on the next start.

## Endpoints

- `POST /user/api.php` — permanent uploads, account file management, and albums
- `POST /litterbox/api.php` — temporary uploads
- `GET /files/<name>` and `GET /i/<name>` — `302` redirect to a fresh signed Discord CDN URL, or to the bucket CDN for large uploads
- `POST /api/hf/uploads` — start a large upload (`{originalName,mime,size,userhash}` → `{uploadId,token,partSize,parts[]}`); requires an account and returns one presigned URL per part
- `GET /api/hf/uploads/<id>` — resume a large upload (`X-Upload-Token`), returning received bytes and part ETags
- `POST /api/hf/uploads/<id>/parts` — re-sign part URLs for a resumed upload
- `POST /api/hf/uploads/<id>/complete` — validate parts and publish the file (`{parts:[{number,etag,size}]}`)
- `DELETE /api/hf/uploads/<id>` — abort a large upload and release its capacity
- `GET /api/config` — public runtime limits and transport metadata (no secrets)
- `GET /api/jobs/<id>` — status of an async upload (`queued`/`uploading`/`ready`/`failed`)
- `POST /internal/files` — node-worker metadata hook (requires `X-Catbox-Secret`)
- `GET /api/metrics` — queue depth, journal backlog, node health, Discord 429 rate, staged disk usage, uptime (no secrets)
- `GET /ops` — small dashboard charting the 429 rate and staged disk usage
- `GET /api/nodes` — live node registry consumed by the Cloudflare Worker
- `POST /internal/nodes/heartbeat` — node load heartbeat (requires `X-Catbox-Secret`)
- `POST /internal/journal` — report a Discord write whose metadata commit failed
- `POST /internal/journal/reconcile` — trigger a reconciliation pass manually
- `GET /admin` — operator console (requires an admin account or `ADMIN_TOKEN`; the Cloudflare Pages worker proxies here from its own `/admin`)
- Browser pages are served at `/`, `/litterbox.php`, `/faq.php`, `/tools.php`, `/legal.php`, `/contact.php`, `/user/login.php`, `/user/register.php`, `/user/forgotpassword.php`, `/user/index.php`, `/user/albums.php`, and `/a/<short>`.
- Account form actions remain available as plain-text POST endpoints: `/user/dologin.php`, `/user/doregister.php`, `/user/reset_password.php`; `GET /user/logout.php` ends a session.
- The signed-in library uses `GET /api/dashboard` for the current account's files and albums, and `GET /api/albums/<short>` for public album contents.

## Admin console

Open `/admin` on the API origin. The console accepts either a normal signed-in
account whose `users.role` is `admin`, or an `ADMIN_TOKEN` exchange that issues
a signed `__Host-` cookie (Secure, HttpOnly, SameSite=Strict, Path=/) with a
30-minute idle timeout and a 12-hour absolute lifetime. The cookie is bound to
the underlying account session, so signing out invalidates admin access too.
Admin accounts sign in at `/user/login.php` and return to `/admin`; no second
token is needed. The token is never written to disk or localStorage. From
there an operator can:

- review live counts, runtime config, Discord 429 rate and journal backlog;
- browse and search every metadata table (users, sessions, files, albums,
  messages, upload jobs, nodes, Discord bots, orphan journal);
- delete files, albums, contact messages and journal entries, with file
  deletion removing the Discord message **before** the metadata row;
- delete an account and purge every file it owns;
- edit safe fields (user role, file status, album text, job state, bot
  health/enabled, node draining, journal resolution);
- requeue or fail stuck upload jobs, reconcile the orphan journal;
- pause/resume all uploads for maintenance and run Supabase/edge/bot health checks;
- review the in-console audit log of recent operator actions.

Security layers (based on the OWASP Session Management, Authentication, CSRF
Prevention and HTTP Headers cheat sheets):

- every admin mutation requires a session-bound, signed double-submit CSRF token
  in `X-CSRF-Token`, plus a `Sec-Fetch-Site` / `Origin` / `Referer` check;
- a strict Content-Security-Policy (no external scripts, frames or plugins),
  `X-Frame-Options: DENY`, `nosniff`, `no-referrer`, `no-store` and HSTS are set
  on the console and every admin API response;
- login is throttled per account and per IP with exponential backoff, and the
  account session is rotated on sign-in to prevent session fixation;
- admin role is rechecked against the database on every request, and the last
  administrator cannot be demoted or deleted;
- optional TOTP step-up via `ADMIN_OTP_SECRET` (set `ADMIN_MFA_REQUIRED=1` to
  enforce it), and an optional IP/CIDR allow-list via `ADMIN_ALLOWED_IPS`
  (set `TRUST_PROXY=1` behind Cloudflare Pages/Cloudflare).

The edge Worker (`workers/mew-pocket-edge/index.js`, deployed with
`wrangler deploy` and serving `public/` as Workers Static Assets) proxies
`/admin` to the API origin so the admin cookie is same-origin. Session tokens are excluded from the public metrics endpoint, and
password hashes are stripped from all admin responses.

The regular and temporary upload pages cycle their corner artwork every 10 seconds
using `public/assets/waifu/manifest.json`. Images are preloaded before switching,
with no consecutive repeats. Cycling pauses in hidden tabs; reduced-motion
preferences disable the fade. If the manifest cannot load, the default artwork stays visible.

Successful API uploads answer with the bare URL as plain text; failures answer with a 4xx status and a plain-text reason.

### Request types

| `reqtype`         | Fields                                      | Response                 |
| ----------------- | ------------------------------------------- | ------------------------ |
| `fileupload`      | `fileToUpload`, `userhash` *(optional)*     | file URL                 |
| `urlupload`       | `url`, `userhash` *(optional)*              | file URL                 |
| `deletefiles`     | `userhash`, `files` (space separated)       | `Removed N file(s).`     |
| `createalbum`     | `userhash` *(optional)*, `title`, `desc`, `files` | album URL |
| `editalbum`       | `userhash`, `short`, `title`, `desc`, `files` | album URL |
| `addtoalbum`      | `userhash`, `short`, `files`                | status text              |
| `removefromalbum` | `userhash`, `short`, `files`                | status text              |
| `deletealbum`     | `userhash`, `short`                         | `Album deleted.`         |

Anonymous albums can be created without a `userhash`, but they cannot be
edited or deleted afterwards.

### Status codes

- `400` — missing/invalid parameter, or no file supplied
- `401` — a valid `userhash` is required
- `403` — blocked file type, or the album belongs to someone else
- `404` — no such album or file
- `412` — unknown/missing `reqtype`, or the URL could not be downloaded
- `413` — file or album too large
- `429` — upload rate limit hit
- `500` — storage error

### Examples

```bash
# Upload a file (anonymous -> permanent)
curl -F "reqtype=fileupload" -F "fileToUpload=@cutie.png" http://localhost:3000/user/api.php

# Upload from a URL into an account
curl -F "reqtype=urlupload" -F "userhash=YOURHASH" -F "url=https://example.com/pic.jpg" \
     http://localhost:3000/user/api.php

# Create an album
curl -F "reqtype=createalbum" -F "userhash=YOURHASH" -F "title=Wallpapers" \
     -F "desc=Nice ones" -F "files=abc123.png def456.jpg" http://localhost:3000/user/api.php

# Delete files
curl -F "reqtype=deletefiles" -F "userhash=YOURHASH" -F "files=abc123.png" \
     http://localhost:3000/user/api.php
```

Litterbox expects a `fileToUpload` file and `time` (`1h`, `12h`, `24h` or `72h`); it also accepts `reqtype=urlupload` with `url` and `time`. Files are served until they expire, then the Discord message is deleted first and the metadata row follows.

## Layout

```
server.js               HTTP wiring, API routes and download redirects
bootstrap.js            NODE_PATH shim for this oddly-named checkout directory
src/config.js           Ports, directories, limits, Discord bot config
src/db.js               node:sqlite schema (Discord metadata columns) and queries
src/util.js             Names, extensions, MIME sniffing, hashing, password hashing
src/api.js              API request types (async, storage-backed)
src/auth.js             Sessions, registration and password reset
src/storage/index.js    Storage transport factory
src/storage/discord.js  Bot-aware Discord REST client, streaming multipart, rate limits
src/storage/mock.js     In-memory transport used only by tests
src/dbAdapter.js        SQLite vs Supabase metadata factory
src/adapters/supabase.js PostgREST metadata adapter (no new npm deps)
src/cache.js            Redis/Upstash counters + signed-URL cache
src/jobs.js             Background upload job runner, reaper + journal sweep
public/                 Browser UI (202 polling, fetches /api/config)
test/api.test.js        API, async job, journal and internal-hook tests (mock transport)
test/discord.test.js    Discord transport unit tests (stubbed fetch)
test/worker.test.js     Cloudflare Worker routing tests (stubbed fetch)
test/verify-discord.test.js  Safety checks for the live Discord verifier
test/supabase-adapter.test.js  PostgREST request-shape contract tests (stubbed fetch)
architecture/           Full design, phase checklist, progress/handoff tracker
data/                   Created at runtime: SQLite DB and in-flight temp files only
workers/catbox-router/  Cloudflare Worker upload router (KV quota, live node registry)
infra/supabase/         Metadata schema for the cloned Supabase stack (P2)
infra/actions/          Separate Postgres/PostgREST/Redis stack + Actions/Tunnel scaffold
infra/RUNBOOK.md        Deployment, monitoring and recovery procedures (P6)
node-worker/            Go node worker scaffold: D: staging + Discord uploader (P4)
scripts/migrate-metadata.js  One-shot SQLite → Supabase metadata migration
scripts/loadgen.js       Synthetic async-upload load generator (no Discord needed)
scripts/verify-discord.js  Live one-bot-or-20-bot Discord verification (needs real tokens)
```

## Deployment

The production workflow (`.github/workflows/catbox-bot.yml`) runs on a
`windows-latest` GitHub-hosted runner. It is dispatched only by other runs via
a `catbox-session` concurrency chain; there is no cron schedule. Each session:

- stages upload bodies on the runner's local `D:\catbox_staging` (~150 GiB of
  ephemeral disk). A body stays there while Discord receives it and is deleted
  only after Discord confirms the attachment and Supabase records the metadata;
  a failed Discord upload is retried from the same local file;
- exposes the session over **Tailscale** for operator RDP when the
  `TAILSCALE_AUTH_KEY` secret is set (Tailscale gives network access only, not
  storage); RDP failure never stops the control plane;
- starts `node server.js` and a named Cloudflare tunnel, waits for both the
  local and public `/api/config` to answer, then holds the session for 330
  minutes before queueing a healthy successor;
- builds `DISCORD_BOTS` from `DISCORD_BOT_TOKEN` and `DISCORD_BOT_2_TOKEN` …
  `DISCORD_BOT_5_TOKEN`, all posting to `DISCORD_CHANNEL_ID`. The storage layer
  rotates through the fleet, fails over within a single upload when a bot
  returns 401/403, and retires that bot with exponential backoff until it is
  fixed in Discord (then it rejoins automatically). The same fleet is seeded
  into the `discord_bots` table for the admin console.
  Every bot must be invited to the Discord server and allowed to post, read and
  delete in that channel; bot tokens cannot grant themselves those permissions.

### One repository per bot (hub and spokes)

Each bot now lives in its own repository so it has an independent runner, tunnel
and token:

- `mew-pocket/catbox-bot` is the **hub**: public API, admin console, download
  proxy, job runner, metadata mirror and the `/api/nodes` registry. It keeps all
  five bot tokens so it can resolve and delete any file.
- `mew-pocket/catbox-bot-1` … `catbox-bot-5` are **spokes**. Each runs with
  `NODE_MODE=node`, exactly one Discord token, its own transient
  `D:\catbox_staging`, and a per-session Cloudflare quick tunnel. A spoke skips
  the admin console, job runner and metadata mirror because those assume a
  single writer. It heartbeats its public URL to the hub every 15 seconds.

The hub streams each synchronous upload to the least-loaded healthy spoke and
returns the spoke's plain-text URL unchanged. If no spoke is healthy, it falls
back to its own bots, so a dead spoke never causes downtime. Stale spokes (no
heartbeat for 60s) are reaped automatically. See `PLAN.md` for the full design.

Supabase + Redis remain in the separate, unmodified `apunlegendhai010-cell/Supabase-Actions` repository with their own tunnel. This repository owns only the control plane.

### Enabling large uploads

The large-upload path is off until at least one bucket account is configured.
Turn it on in this order, because the metadata table must accept the new
columns before the server starts writing them:

1. Apply `infra/supabase/schema.sql` (it adds `storage`, `account_id` and
   `object_key` to `files`; the statements are `if not exists`, so re-running is
   safe).
2. Create a storage bucket at <https://huggingface.co/new-bucket> (public unless
   `HF_BUCKET_VISIBILITY=private`), then create an S3 access key with write
   permission on that bucket. No credit card is involved.
3. Add the credential as the `HF_ACCOUNTS` repository secret (JSON array, see
   `.env.example`). Optionally set the `HF_USER_QUOTA` repository variable.
4. Deploy. `/api/config` then reports `largeUploads: true`, and files above
   `MAX_FILE_SIZE` switch from Discord to the bucket automatically.

Understand the trade-offs before turning it on:

- Hugging Face's acceptable-use policy forbids hosting excessive or irrelevant
  data and was not written for a public file host. Public free storage is
  best-effort. A busy bucket can be restricted or terminated without notice, and
  every link on that account dies with it. Keep `HF_ACCOUNT_QUOTA` conservative
  and treat the bucket as a cache, not as an archive.
- A **public** bucket is enumerable: anyone who knows the namespace and bucket
  name can list its contents (`/api/buckets/<ns>/<bucket>/tree`). Object keys are
  random and sharded, so links are not guessable, but listings are.
- **Visibility is per account**, so one pool can mix public and private buckets:
  set `"visibility":"public"` or `"visibility":"private"` on each `HF_ACCOUNTS`
  entry, or use `HF_BUCKET_VISIBILITY` as the default. Downloads follow the
  account that owns the file.
  - Public: `/files/:name` redirects to the stable `huggingface.co/buckets/...`
    URL. Anonymous, range-capable, CDN-cached.
  - Private: `/files/:name` streams through this origin with a header-signed S3
    `GET` (the default, `HF_PRIVATE_DELIVERY=proxy`), or redirects to a
    per-request **presigned GET** when `HF_PRIVATE_DELIVERY=redirect`.
  - Flipping a bucket's visibility needs no migration: rows store the stable
    public-style URL and the resolver decides per request. Public URLs stop
    working the moment a bucket goes private; signed URLs keep working.
- Private downloads default to **proxy** because HF's S3 docs document presigned
  URLs for uploads but not for downloads; a header-signed `GET` is the path every
  S3 SDK uses, so it always authenticates. Proxy mode costs this server's
  bandwidth, so switch to `HF_PRIVATE_DELIVERY=redirect` for CDN-speed downloads
  once you have confirmed presigned GETs work on your bucket. Range requests and
  `HEAD` are signed with the matching HTTP method in both modes.
- Buckets have no lifecycle rules. Expiry is enforced by this app's hourly sweep,
  and abandoned multipart uploads are auto-aborted by the provider after seven
  days. If the process is down for longer than an object's lifetime, the object
  outlives its metadata row.
- Because the browser talks to the bucket directly, the bucket's CORS policy must
  allow `GET, HEAD, PUT` from the site origin. Hugging Face's gateway sends
  `Access-Control-Allow-Origin: *`, which satisfies this. Proxied private
  downloads bypass CORS entirely because the browser only talks to this origin.

## Notes and limits

- Anonymous uploads are permanent; Litterbox uploads carry an expiry timestamp
  and an hourly sweep deletes the Discord message before the metadata row.
- Uploads over `MAX_FILE_SIZE` (default **20 MiB**) are refused **unless** a
  large-upload backend is configured (see below). A coarse per-IP throttle
  (40 requests per minute) protects the API.
- **Large uploads (up to 2 GB).** With `HF_ACCOUNTS` (or the `HF_NAMESPACE` /
  `HF_S3_ACCESS_KEY` / `HF_S3_SECRET` shorthand) set, files above
  `MAX_FILE_SIZE` upload directly from the browser to an S3-compatible bucket
  with presigned multipart URLs. The server only signs URLs and writes
  metadata, so Cloudflare's 100 MB request cap and the ephemeral runner are
  bypassed. Requirements and behaviour:
  - An account is required above `MAX_FILE_SIZE`, and each user has an
    `HF_USER_QUOTA` ceiling.
  - Capacity is spread over the configured accounts (`HF_ACCOUNTS` is a JSON
    array); placement picks the account with the most headroom, fails over on a
    bad credential, and returns **507** when every account is full.
  - Downloads of large files are a **302** to the bucket CDN for public buckets
    (`/files/:name` keeps working for old Discord files). Private buckets are
    served per account visibility: proxied with a signed `GET` by default, or
    redirected to a fresh presigned URL with `HF_PRIVATE_DELIVERY=redirect`.
    Visibility can be set per account, so one pool can hold both.
  - **Derivatives.** QuickTime (`.mov`) and HEIC/HEIF uploads get a transcoded
    MP4/JPEG derivative in the same bucket (background ffmpeg job, needs
    `ffmpeg` on the runner PATH; the workflow installs it). `/files/:name`
    serves the derivative once ready so Discord/Chrome can play it inline;
    append `?original=1` for the untouched original. Disable with
    `HF_DERIVATIVES=off`.
  - Multipart uploads are resumable across a reload: the browser stores the
    signed capability and re-signs only the missing parts.
  - `HF_PART_SIZE` (default 32 MiB) and `HF_MAX_OBJECT_SIZE` (default 2 GiB)
    bound the upload; part URLs never outlive the capability.
  - Hugging Face has no lifecycle rules, so the existing hourly expiry sweep
    deletes large objects too; abandoned multipart uploads are auto-aborted by
    the provider after seven days. Set `NODE_UPLOAD_SECRET` so capabilities
    survive a runner restart.
  - Public buckets are enumerable. Object keys are random and sharded, but a
    bucket listing still reveals every file. Use private visibility if that
    matters.
- `SUPABASE_URL` selects the cloned PostgREST metadata backend. All callers now
  `await` DB operations so both adapters work; SQLite is the offline-tested
  default. Validate against a real cloned Supabase instance before production
  (see `architecture/03-PROGRESS.md`).
- The browser reads `/api/config` so its client-side checks follow the server
  limits (`maxFileSize` for the Discord path, `maxUploadSize` for the absolute
  ceiling); the server always remains authoritative.
- No production code path writes permanent bytes to local disk. `<DATA_DIR>/tmp`
  (or `STAGING_DIR`, i.e. `D:\catbox_staging` in production) holds only in-flight
  request bodies, which are removed after the Discord upload completes. The
  runner's D: drive is transient: when a session ends, any still-staged body is
  gone and its job fails terminally instead of being silently retried forever.
- Executables are rejected: the extensions in `config.blockedExtensions`
  (`.exe`, `.scr`, and configured document types) plus the `application/exe` /
  `application/x-msdownload` MIME types.
- Password hashes use `scrypt` with a per-user salt; the `userhash` is the
  long-lived token the file-sharing API expects.

## License

MIT.

## Upload progress

`fetch()` cannot report upload progress — it fires nothing between sending and
the response — so a bar driven by completed chunks could only jump 0% → 40% →
100%. Every request that carries file data now goes through
`putWithProgress()` in `public/app.js`, which uses `XMLHttpRequest` (the only
browser API that reports bytes as they leave the socket).

On top of that sits `createProgressMeter()`:

- **per-byte, not per-chunk.** Concurrent bucket parts each report their own
  bytes, and the total is completed parts plus everything in flight, so the bar
  moves *inside* an 8 MiB part.
- **never teleports or rewinds.** The value eases toward the truth through
  `requestAnimationFrame` and is monotonic, so a retried part does not pull the
  bar backwards.
- **honest about phases.** Preparing / checking / uploading / finishing /
  processing, with a sliding indeterminate bar whenever there is no percentage
  to show, and the bar stops at 99.4% until the server confirms.
- **tells you something useful.** `Uploading · 34% · 2 MB of 6 MB · 528 KB/s ·
  8s left`, derived from a 2.5 s speed window.

Measured in Chrome with the network throttled to 512 KB/s: 100 distinct
percentage steps, largest single jump 0.39%, `aria-valuenow` tracking the bar.

## Upload speed

Two things used to waste most of the available bandwidth.

**Round trips, not bytes.** The Discord path sent chunks strictly one at a
time, so every 4 MiB chunk cost a full round trip of idle time. On a 250 ms link
that is ~1.2 s of nothing for an 19 MiB file. Chunks now go up several at a time:
the server accepts them **in any order** and writes each at its own offset,
tracking the ranges it has. "Received" means *contiguous bytes from zero*, not
file size, so a hole is never mistaken for progress and `/complete` refuses
until the gap is filled. A reload resumes at the first hole.

**Parallel parts for the bucket.** `HF_PART_SIZE` defaults to 8 MiB (was 32) so
several parts exist early, and `HF_PART_CONCURRENCY` (4 by default, also sent to
the browser as `largePartConcurrency`) decides how many are in flight.

Measured in Chrome with the network emulated at 50 Mbit/s upstream and 250 ms
round trip:

| path | before | after |
|---|---|---|
| Discord, 19 MiB | 5.4 s client leg, 6.6 s total | **3.8 s client leg, 5.3 s total** |
| Bucket, 60 MiB | — | 11.1 s upload leg = **87% of the link** (8 parts, 4 in flight) |

Both runs were verified byte-for-byte: the stored file's SHA-256 matched the
source, so out-of-order chunks reassemble correctly.

## Several uploads at once, from one person

Picking five files, or starting a second upload while the first is running, is
normal. It used to be handled unevenly: multi-select used the batch queue, but a
single file picked mid-upload was **silently dropped** in the library panel and
refused with an error on the classic page.

**Client.** Everything that carries bytes now shares one budget of **5
concurrent requests**, because a browser opens about six connections per origin
(HTTP/1.1; HTTP/2 multiplexes but is still bounded by flow control). Two uploads
from the same person therefore progress *together* instead of the second one
stalling behind the first, and the page's own API calls still get a connection.
Files picked while an upload is running wait in a queue and start automatically
— the status line says how many are waiting.

**Server.** Each owner (account hash, or client address when signed out) may
have **8 uploads staging at once**, bounded by a disk budget of 2× the max file
size. Beyond that the request is refused with `429` and `Retry-After` instead of
filling the runner's disk. A slot is claimed by the **first chunk**, not by
opening a session, so an abandoned dialog costs nothing and cannot lock you out
of your own allowance; completing or cancelling gives the slot straight back.

**Large uploads.** The per-user bucket quota already counted in-flight
reservations, but two parallel uploads could both pass the check during the
`CreateMultipartUpload` await. It is re-checked after reserving, and the loser
is rolled back, so a 5 GB quota cannot be overshot by starting two 3 GB uploads
at the same time.

`PRAGMA busy_timeout = 5000` keeps SQLite from failing a write that lands during
a WAL checkpoint while several uploads finish together.

Verified by `test/multiUpload.test.js`: interleaved chunks from two sessions stay
separate byte for byte, a quick upload finishes while a slow one continues, the
owner cap refuses and then allows again after a cancel, and completing an upload
frees its slot.

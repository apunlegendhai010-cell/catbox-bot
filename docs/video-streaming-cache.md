# Video playback: buffering fixes and the cache tiers

Why videos stalled, what changed, and how to verify it. Written for whoever
touches the media path next.

## The diagnosis

Playback was slow for four independent reasons, and only fixing all of them
makes a video feel instant.

1. **206 responses are never cached.** A `<video>` asks for `Range: bytes=0-`
   and gets `206 Partial Content`. Cloudflare does not store `206` responses on
   any plan below Enterprise, so **every range request was a cache bypass** —
   straight through the Worker, the tunnel, the GitHub Actions runner and out to
   Discord/HF. That is the buffering, and it happened again on every seek.
2. **Every range re-resolved the file.** One metadata query plus a fresh signed
   storage URL per 4 MiB the player pulled, each adding runner round-trip
   latency in front of the first frame.
3. **`Vary: Accept` on media URLs** split otherwise identical cache entries,
   and the bare `/files/<name>` URL mixes the watch page with the bytes.
4. **`preload="metadata"`** in the player modals meant the browser fetched
   almost nothing until the play click, so the first frame waited on a cold
   request.

Transcoding was already correct: `-movflags +faststart` is present in both the
remux and the ladder paths in `src/derivative.js`, so the `moov` atom is at the
front and the first frame does not need the tail of the file.

## The four layers now in place

### 1. Edge chunk cache — `workers/mew-pocket-edge/index.js`

Cloudflare will not store a `206`, but it happily stores a `200`. The Worker
therefore caches media in fixed, boundary-aligned 4 MiB chunks:

- one origin range fetch per chunk, stored in `caches.default` as a plain `200`
  with `x-chunk-total`;
- the client's arbitrary range is reassembled from those chunks and streamed
  lazily, so playback starts on the first chunk;
- two viewers never request the same byte range, but their *aligned chunks*
  always coincide — that is what accumulates a hit rate;
- after a first play the next 2 chunks (8 MiB) are warmed in the background;
- the cache key keeps only `stream`, `q`, `original`, `v`, so cache-busters
  (`_=`, `utm_*`) do not fragment entries;
- cookies and `authorization` are stripped from media subrequests, otherwise
  the response is uncacheable;
- the subrequest uses `cf.cacheEverything` with status TTLs, which is also what
  lets zone Cache Rules (including Origin Range Requests) apply.

Everything fails open: unknown status, missing `Content-Range`, an origin that
ignores `Range` (see below), or any thrown error falls back to the plain
streaming proxy. Delivering bytes always wins over caching them.

Hard limits, deliberately:

- `MAX_CHUNKED_BYTES = 160 MiB`. One response can make ~50 subrequests on the
  free plan; a 2 GiB file would need 500. Larger originals keep the old direct
  streaming path. Renditions — what the player actually uses — sit far below it.
- An origin that answers `200` with the whole object for a ranged request can
  only be cached as chunk 0. Any other chunk index returns `null` and the
  request falls through, because those bytes always start at offset 0 and
  splicing them in as chunk N would corrupt playback.
- `MEDIA_EDGE_CACHE=off` (Worker env var) disables the whole path instantly.

### 2. Browser cache + prefetch — `public/sw.js`, `public/app.js`

The service worker makes the *second* play instant and an already-watched clip
playable with no network:

- hovering, focusing or touching a play control posts a `mewpocket-prefetch`
  message to the worker, so bytes are already in flight before the click;
- the worker caches whole files up to 64 MiB as 4 MiB chunks under synthetic
  `200` entries (Cache Storage rejects `206`), then answers range requests with
  exact `Content-Range` bounds;
- it decides for itself whether to act: if any chunk is missing it does not
  intercept at all, so it can never be the reason playback fails;
- it never touches navigations or the watch page HTML;
- cache is capped at 40 files, oldest entries evicted.

The player modals and the watch page now set `preload="auto"` — the watch page
exists to play one file, so waiting for a click only added latency.

### 3. Origin metadata cache — `src/mediaCache.js`, `src/cache.js`

Bytes never go to Redis. What Redis holds is the metadata that used to cost a
round trip per range:

| key | TTL | purpose |
| --- | --- | --- |
| `media:row:{name}` | 60 s | metadata row, so a delete still wins within a minute |
| `media:resolve:{name}:{variant}` | ≤300 s, half the presign lifetime | resolved storage URL per quality |
| `media:lock:{name}:{variant}` | 10 s | single-flight guard across processes |

Two rules that matter:

- **Request-bound signatures are never stored.** A private HF object in proxy
  mode is signed per method and range; `resolveRequest` returns `ttlSeconds: 0`
  and `mediaCache` passes it straight through. Sharing one would hand a later
  request a signature minted for a different range.
- **Every delete path invalidates.** `src/api.js` (user delete),
  `src/adminApi.js` (console delete), the hourly `purgeExpired` sweep and the
  derivative-ready callback all call `mediaCache.invalidate(name)`, otherwise a
  cached row outlives its bytes and the origin answers `502` instead of `404`.

Backends, in priority order (`src/cache.js`):

1. `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` (bare command array);
2. `REDIS_HTTP_URL` (+ `REDIS_HTTP_TOKEN`, falling back to
   `SUPABASE_SERVICE_ROLE_KEY`) — the Redis-over-HTTPS bridge from the
   self-hosted stack, `POST {cmd, args}`, e.g.
   `https://redis.yourdomain.com/functions/v1/redis-http`;
3. an in-process `Map` with TTLs, so nothing breaks without Redis.

Reads fall through to the local map on a transport error and writes are
best-effort, which is what makes the 1–2 minute Redis gap between Actions
runner sessions harmless.

### 4. Response headers — `server.js`

- A stable identity ETag (`name.size.expiresAt`) plus `If-None-Match` → `304`,
  so a revalidation is free. The storage backend's own ETag no longer overrides
  it (`proxyBytes` skips a forwarded `etag` when one is already set), which
  keeps revalidation working across a storage migration.
- `Accept-Ranges: bytes` is advertised even when the upstream forgets it.
- `Vary: Accept` is only sent for the bare `/files/<name>` URL (which can be
  either the watch page or the bytes). `?stream=1`, `?q=` and `?original=1` are
  deterministic media, so their cache entries are shared.

## Cloudflare dashboard steps (required for layer 1 to reach the zone cache)

The Worker is deployed with `wrangler deploy`; the zone needs two settings. The
Worker's compatibility date is `2026-12-12`, so the Fetch API's `cf` settings
already take precedence over Cache Rules (`request_cf_overrides_cache_rules`,
on by default from `2025-04-02`).

1. **Caching → Cache Rules → Create rule**
   - Expression:
     `(http.host eq "mew-pocket.de5.net" and starts_with(http.request.uri.path, "/files/"))`
   - Cache eligibility: **Eligible**
   - Edge TTL: **1 month** (Override origin)
   - Browser TTL: **1 year**
   - **Origin Range Requests: On** — this is the setting that lets Cloudflare
     fetch and admit partial content. GA on all plans since Oct 2026.
   - Cache key: nothing to do. Custom cache keys (`cf.cacheKey`) are
     Enterprise-only, so the Worker normalizes the subrequest URL itself,
     keeping only `q`, `stream`, `original` and `v`.
2. **Verify** with the `X-MewPocket-Media` and `CF-Cache-Status` headers (below).

Note: the Cloudflare CDN still caps a single cached object at 512 MB
(Enterprise 5 GB). Files above that only benefit from the Worker's chunk cache,
which is why chunking exists.

## Verifying

```bash
# First play: chunk-miss, chunks get written
curl -sI -H 'Range: bytes=0-' 'https://mew-pocket.de5.net/files/<name>?stream=1' | grep -i 'x-mewpocket-media\|cf-cache-status'

# Second play (any viewer at this PoP): chunk-hit and no origin traffic
curl -sI -H 'Range: bytes=0-' 'https://mew-pocket.de5.net/files/<name>?stream=1' | grep -i 'x-mewpocket-media'
```

`x-mewpocket-media: chunk-hit` on a different file position from the same
range family is the proof that the cache — not the origin — answered.

In the browser: DevTools → Network → the media request should show
`Content-Range`, `206`, and `(from ServiceWorker)` on the second play of an
already-watched clip; `chrome://serviceworker-internals` → Cache Storage →
`mewpocket-media-v1` lists the stored chunks.

Tests:

```bash
node --test test/edgeMedia.test.js    # chunk reassembly, cache hits, fail-open
node --test test/mediaCache.test.js   # single-flight, private signatures, 304
npm test                              # full suite
```

## Purging

Chunk entries carry the cache tag `media` and a 7 day TTL. To force a refresh
after a takedown:

```bash
curl -X POST "https://api.cloudflare.com/client/v4/zones/$CLOUDFLARE_ZONE_ID/purge_cache" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"tags":["media"]}'
```

A user-initiated delete already invalidates the origin metadata immediately; the
edge chunk cache is the only layer that needs the purge.

## Deliberately not done

- **Video bytes in Redis.** A Redis round trip (REST or the HTTPS bridge) is
  slower than a CDN hit, the memory is small, and the edge chunk cache is the
  layer that actually removes the stall. Redis holds metadata only.
- **HLS/CMAF segmentation.** It is the next step if a single file needs to
  exceed `MAX_CHUNKED_BYTES` (160 MiB) or if adaptive bitrate for very uneven
  mobile connections becomes a requirement. It means re-encoding the ladder into
  4–6 s segments, a manifest route, and segment cache keys — a much larger
  change than the chunk cache for the same user-visible result on a 20–80 MB
  rendition.
- **Proxying through the runner for big originals.** Untouched: `?original=1`
  still streams exactly as before.

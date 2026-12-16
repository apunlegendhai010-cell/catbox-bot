# UX Visual — run report (2026-12-16)

Scope: whole public site (mew-pocket.de5.net), desktop 1440x900 + mobile 390x844.
Vision-model reads unavailable (account restriction) — measurements + interaction only.

## Implemented & verified
| cluster | decision | verified result |
|---|---|---|
| F1 internal-proxy | commit + deploy `/internal/` in PROXY_PREFIXES | POST heartbeat 401 (reaches origin) from runner and residential; spokes self-healed to `up` in <2 min without restarts |
| F3 /user/ | edge 308 → /user/login.php | browser lands on login page |
| F4 favicon | edge serves /assets/mewpocket-512.png | 200 image/png |
| F5 asset caching | versioned (?v=) assets → immutable year-long browser cache | ⚠ blocked, see below |
| F6 scroll restore | scrollTo(0,0) on view change (hash targets honoured) | scrolled FAQ → contact starts at 0 |
| F7 tap target | .classic-notice a padding | 21px → 33px |

⚠ **F5 partial**: the worker sets `Cache-Control: immutable` for versioned
assets, but `/styles.css` requests never reach the worker when the edge holds
an entry (tail-verified). Evidence points at the old Cloudflare **Pages**
project (`mew-pocket.pages.dev`, same ETag fingerprint as the custom domain)
still owning the hostname's static-asset layer, ahead of the Worker route.
Content served is fresh (new app.js/styles confirmed live), so users see the
fixes; only the header override is moot until the Pages project is removed or
the route order is fixed. `purge-cdn.yml` (with PURGE_EVERYTHING) was added to
the repo for cache ops either way.

## Deferred (with reasons)
- F2 credits.php: orphan, unlinked — styled 404 acceptable; add a view if a
  credits page is actually wanted.
- F8 contact fold: content page may scroll; previous audit already trimmed
  padding; deeper restructure not worth it for P3.
- F9 Turnstile: needs a real-browser check (headless triggers 600010).
- F10 file-view title: text/plain has no document; design decision to keep.
- Admin dashboard + registration/dashboard flows: not audited (no test admin
  account; registering a real account was avoided to keep prod data clean).

## Infrastructure fixes made during this run (outside UI)
- watchman: resolve each repo's default branch at dispatch (was dispatching
  ref=master to a repo whose branch is main → 422 for ~5h during an outage).
- purge-cdn.yml workflow (URL list + PURGE_EVERYTHING).

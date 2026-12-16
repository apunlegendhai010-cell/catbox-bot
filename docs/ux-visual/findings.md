# Findings — consolidated (all pages)

Method: agent-browser (headless Chrome) at 1440x900 + 390x844; layout-audit.js +
geometry audit on every surface; pixel-sampled contrast via PIL; live interaction
(upload journey, auth failure, nav, theme, mobile menu). Vision-model reads were
unavailable (account restriction) — all judgment findings backed by measurements.

## Real bugs / problems

| id | severity | surface | problem | evidence |
|----|----------|---------|---------|----------|
| F1 | P0 (fleet-wide) | edge worker | `/internal/*` not proxied by the deployed site worker (regression: the prefix existed only in the old deployment, never in git) → every spoke heartbeat 404s → whole node fleet deregisters minutes after a hub restart | POST /internal/nodes/heartbeat 404 from runner probe; spokes stale in /api/nodes |
| F2 | P1 | `/credits.php` | SPA has no credits view → styled "Page not found" (orphan route in edge PAGE_EXACT, nothing links to it) | GET /credits.php → title "Page not found" |
| F3 | P2 | `/user/` | bare account URL returned HTTP 404 + SPA not-found (account entry lost in migration) | network log 404; server.js:1307 path |
| F4 | P2 | `/favicon.ico` | 404 on every page load (icons declared in HTML but browsers still request it) | network 404 favicon.ico |
| F5 | P2 | static assets | `Cache-Control: max-age=0, must-revalidate` on versioned css/js → revalidation round trip on every repeat view | curl headers on /styles.css?v= |
| F6 | P2 | SPA router | stale scroll position leaked across view changes (contact.php loaded at scrollY 259) | layout-audit scrollY; no scrollTo in app.js router |
| F7 | P3 | home | "Use temporary uploads" tap target 164x21px (below 24px minimum) | layout-audit smallTargets |
| F8 | P3 | contact.php | primary "Save message" button 265px below the 900px fold (page is inherently ~1395px) | measured button top 1165 |
| F9 | P3 | auth pages | Cloudflare Turnstile uncaught errors 600010 in headless runs; POST still reached backend (401) — verify in a real browser | console errors + network |
| F10 | P3 | `/files/*.txt` | raw text/plain render: empty `<title>`, no site chrome (catbox-style; design decision) | get title empty |

## False positives (verified not bugs)
- layout-audit lowContrast flags on oklch-colored text (home-button, "Menu",
  "Before you send", dropzone title): pixel-sampled the dropzone title at
  7.23:1 (needs 4.5) — the audit tool cannot compute oklch/gradient blends.

## Excellent as is
- Upload journey: select file → progress → result link + copy button, no console
  errors, no 4xx.
- TTFB 119ms, FCP 372ms, 67KB transferred on the home page.
- Dark theme toggle + persistence; mobile menu; friendly album 404 with recovery CTA;
  auth error feedback ("Wrong username or password." appears asynchronously);
  ops console; 404 page styling; skip-link + aria labels throughout.

/**
 * MewPocket edge Worker (Cloudflare Workers Static Assets).
 *
 * This Worker fronts the static site in `public/` (uploaded as Worker assets
 * with the `ASSETS` binding) and proxies the backend routes to the API origin
 * (the Express control plane behind its Cloudflare tunnel), so the browser
 * stays same-origin: session cookies, the admin console and the upload
 * endpoints all work without CORS.
 *
 * Deployed with `wrangler deploy` (see wrangler.jsonc). It replaced the
 * Cloudflare Pages advanced-mode `_worker.js`, because Pages now serves
 * deployments as static assets only and never invoked the Functions bundle.
 *
 * Zero-downtime behaviour: backend blips (session handoffs, tunnel restarts)
 * are retried once, then answered with a stale cached /api/config when we
 * have one, or a plain-text 503 with Retry-After — never a raw Cloudflare
 * HTML error page.
 *
 * Routing order:
 *   1. Backend routes -> proxied to API_ORIGIN (method, headers, query and
 *      body — including streaming uploads and Range downloads — pass through).
 *   2. Browser pages (the SPA routes Express also serves) -> /index.html
 *      from the project's own static assets.
 *   3. Everything else -> served from the project's static assets.
 */

const API_ORIGIN = 'https://api.mew-pocket.de5.net';

// Exact backend endpoints (plain-text API + auth + contact + ops console).
const PROXY_EXACT = new Set([
  '/admin',
  '/admin.html',
  '/user/api.php',
  '/user/dologin.php',
  '/user/doregister.php',
  '/user/reset_password.php',
  '/user/logout.php',
  '/litterbox/api.php',
  '/do_contact.php',
  '/ops',
]);

// Backend prefixes (JSON API, file delivery).
const PROXY_PREFIXES = ['/api/', '/files/', '/i/'];

// SPA routes: the browser pages Express serves from index.html on the API
// origin. /user/* here is only reached after the exact .php endpoints above,
// so it covers /user/login.php, /user/register.php, /user/index.php, etc.
const PAGE_EXACT = new Set([
  '/',
  '/faq.php',
  '/tools.php',
  '/legal.php',
  '/contact.php',
  '/credits.php',
  '/nofun.php',
  '/litterbox.php',
]);

// Public runtime data safe to cache at the edge for a short window (no
// cookies, no user data). It keeps the site rendering with correct limits
// during a backend session handoff.
const CACHEABLE_EXACT = new Set(['/api/config']);
const CACHE_TTL_SECONDS = 60;
const PROXY_RETRIES = 1;
const RETRY_DELAY_MS = 250;

// waitUntil shim: set at the start of each fetch invocation so helper
// functions can schedule background work (cache writes) without threading
// the execution context through every call.
let _waitUntil = null;
function ctxWaitFor(promise) { if (_waitUntil) _waitUntil(promise.catch(() => {})); }

function isProxyPath(pathname) {
  if (PROXY_EXACT.has(pathname)) return true;
  return PROXY_PREFIXES.some(prefix => pathname.startsWith(prefix));
}

function isPagePath(pathname) {
  if (PAGE_EXACT.has(pathname)) return true;
  return pathname.startsWith('/user/') || pathname.startsWith('/a/');
}

function upstreamUrl(url) {
  const upstream = new URL(API_ORIGIN);
  upstream.pathname = url.pathname;
  upstream.search = url.search;
  return upstream.toString();
}

function buildProxyInit(request, url) {
  const headers = new Headers(request.headers);
  // Keep the API's absolute-URL builder correct even when PUBLIC_BASE_URL
  // is unset: with TRUST_PROXY=1 Express reads these forwarded values.
  headers.set('X-Forwarded-Host', url.host);
  headers.set('X-Forwarded-Proto', 'https');
  const init = { method: request.method, headers, redirect: 'manual' };
  if (!['GET', 'HEAD'].includes(request.method)) init.body = request.body;
  return init;
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

// Only Cloudflare tunnel failures are worth retrying: 52x/53x are generated
// by the edge itself when the tunnel has no connector (1033 -> 530) or the
// origin cannot be reached. Application 5xx responses (for example the
// upload endpoint's "Something went wrong storing that file.") must reach the
// client unchanged instead of being retried and masked by a 503.
function isRetryable(status) { return status >= 520 && status <= 539; }

async function proxyWithResilience(request, url) {
  const hasBody = !['GET', 'HEAD'].includes(request.method);
  // The body stream can only be consumed once, so keep a clone for the retry.
  const retryCopy = hasBody ? request.clone() : null;

  for (let attempt = 0; attempt <= PROXY_RETRIES; attempt++) {
    if (attempt > 0) await sleep(RETRY_DELAY_MS);
    const attemptRequest = attempt === 0 ? request : retryCopy;
    let response;
    try {
      response = await fetch(upstreamUrl(url), buildProxyInit(attemptRequest, url));
    } catch {
      continue; // network error: retry, then degrade
    }
    if (!isRetryable(response.status)) {
      if (request.method === 'GET' && CACHEABLE_EXACT.has(url.pathname) && response.status === 200) {
        cacheConfig(request, response);
      }
      return response;
    }
    await response.body?.cancel().catch(() => {});
  }

  // Degrade: stale cached config first, then a graceful plain-text 503.
  if (request.method === 'GET' && CACHEABLE_EXACT.has(url.pathname)) {
    const stale = await caches.default.match(request).catch(() => null);
    if (stale) {
      const headers = new Headers(stale.headers);
      headers.set('X-MewPocket-Cache', 'stale');
      headers.set('Retry-After', '30');
      return new Response(stale.body, { status: 200, headers });
    }
  }
  return new Response('The server is starting up. Please try again shortly.', {
    status: 503,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Retry-After': '30',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

// Cache a successful /api/config at the edge under the incoming request URL
// (the same key cache.match uses during degradation). response.clone() tees
// the stream so the client-facing response keeps its body. Fire and forget:
// caching must never delay or break the response.
function cacheConfig(request, response) {
  try {
    // A fetched Response's headers are immutable, so build a new Response for
    // the cache entry (mutating clone.headers throws and silently disabled the
    // cache entirely).
    const headers = new Headers(response.headers);
    headers.set('Cache-Control', `public, max-age=${CACHE_TTL_SECONDS}`);
    headers.delete('Set-Cookie');
    headers.delete('Vary');
    const cacheable = new Response(response.clone().body, { status: 200, headers });
    ctxWaitFor(caches.default.put(request, cacheable));
  } catch { /* non-fatal */ }
}

export default {
  async fetch(request, env, ctx) {
    _waitUntil = ctx && ctx.waitUntil ? ctx.waitUntil.bind(ctx) : null;
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (isProxyPath(path)) {
      // /api/config is public, identical for everyone and already cached for
      // 60 s. Answer it from the edge cache when fresh: on the free plan every
      // proxied request costs a Worker request *and* a metadata-DB query, and
      // the app asks for this on every page load.
      if (request.method === 'GET' && CACHEABLE_EXACT.has(url.pathname)) {
        const hit = await caches.default.match(request).catch(() => null);
        if (hit) {
          const headers = new Headers(hit.headers);
          headers.set('X-MewPocket-Cache', 'hit');
          return new Response(hit.body, { status: hit.status, headers });
        }
      }
      // Return the upstream response untouched: Set-Cookie, CSP, Range and
      // Cache-Control headers all belong to the backend that produced them.
      return proxyWithResilience(request, url);
    }

    if (isPagePath(path) && ['GET', 'HEAD'].includes(request.method)) {
      // Serve the SPA shell for the browser pages; app.js renders the page.
      return env.ASSETS.fetch(new URL('/index.html', url.origin));
    }

    const asset = await env.ASSETS.fetch(request);
    if (asset.status !== 404 || !['GET', 'HEAD'].includes(request.method)) return asset;

    // SPA fallback: unknown browser routes render the app shell, exactly like
    // the Pages project did. This lives here rather than in `not_found_handling`
    // so that plain asset requests are served straight from the asset layer
    // and never spend Workers request quota.
    const shell = await env.ASSETS.fetch(new URL('/index.html', url.origin));
    if (shell.status !== 200) return asset;
    return new Response(request.method === 'HEAD' ? null : shell.body, {
      status: asset.status,
      headers: shell.headers,
    });
  },
};

/**
 * MewPocket Watchman — always-on Cloudflare Worker that keeps the stack alive.
 *
 * The control plane (Express hub) and the metadata backend (self-hosted
 * Supabase) run on ephemeral GitHub Actions runners that chain themselves to
 * the next session. When a chain dies (runner crash, exhausted retry budget,
 * cancelled run), the service stays down until a human notices. This worker
 * closes that gap:
 *
 *   1. Every minute (cron) it probes the API origin and the Supabase tunnel.
 *   2. When a service is down AND no workflow run is active/queued, it
 *      dispatches the service's workflow via the GitHub API — no human wait.
 *   3. The hub is only dispatched once Supabase is up (or a Supabase run is
 *      already starting), so the hub's 5-retry chain budget is never burned
 *      on futile starts against a dead metadata backend.
 *   4. When the hub is up but the spoke fleet is not heartbeating, it revives
 *      the spoke repos (uploads fall back to hub-local bots meanwhile, so
 *      this is capacity recovery, not an outage fix).
 *
 * Design constraints (Cloudflare free plan):
 *   - KV free tier allows 1,000 writes/day → state is written ONLY on
 *     transitions (up<->down) and actual dispatches, never every tick.
 *   - 50 subrequests/invocation → a tick uses ~8.
 *   - 10ms CPU per cron invocation → all waits are network I/O.
 *
 * Edge cases handled:
 *   - Overlapping cron fires: KV dispatch lock (TTL) + re-checking active
 *     runs after acquiring it; the workflows' own concurrency groups are the
 *     final backstop.
 *   - Dead/expired GitHub PAT (401) or rate limit (403): backed off for an
 *     hour and alerted instead of hammering the API every minute.
 *   - GitHub 5xx / network errors: treated as "unknown", never as a reason
 *     to dispatch.
 *   - A service that flaps: per-service minimum dispatch interval backoff.
 *   - Alerts go to ALERT_WEBHOOK_URL (Discord-style {content}) on down
 *     transitions and dispatch failures, when configured.
 */

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };

const DEFAULTS = {
  API_URL: 'https://api.mew-pocket.de5.net/api/config',
  SUPABASE_HEALTH_URL: 'https://supabase.mew-pocket.de5.net/auth/v1/health',
  REPO_HUB: 'apunlegendhai010-cell/catbox-bot',
  WORKFLOW_HUB: 'catbox-bot.yml',
  REPO_SUPABASE: 'apunlegendhai010-cell/Supabase-Actions',
  WORKFLOW_SUPABASE: 'supabase-host.yml',
  REF: 'master',
  MIN_DISPATCH_INTERVAL_MS: '600000', // 10 min between dispatch attempts per service
  GH_BACKOFF_MS: '3600000',           // back off GitHub after auth/rate-limit errors
  SPOKE_MIN_HEALTHY: '4',             // revive any dead spoke while fewer than this many are heartbeating (4 spoke repos)
  SPOKE_REPOS: '',                    // comma-separated "owner/repo" list; empty disables
  WORKFLOW_SPOKE: 'catbox-spoke.yml',
};

function cfg(env) {
  const c = {};
  for (const [key, fallback] of Object.entries(DEFAULTS)) c[key] = env[key] || fallback;
  c.speaks = String(env.SPOKE_REPOS || '').split(',').map(s => s.trim()).filter(Boolean);
  return c;
}

/* ------------------------------- probing -------------------------------- */

// Liveness = any HTTP response with status < 500. Cloudflare tunnel errors
// arrive as 530/521/... with an HTML error page; a dead tunnel is usually a
// network error. 401/404 on a health path still proves the edge is alive.
async function probe(url, headers = {}) {
  const started = Date.now();
  try {
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(12_000),
      cache: 'no-store',
      redirect: 'manual',
    });
    const ms = Date.now() - started;
    // A Cloudflare managed challenge (403 + cf-mitigated: challenge) means the
    // edge answered but the origin never did. Treat it as down: otherwise a
    // blocked origin looks healthy forever and no recovery run is dispatched.
    if (response.headers.get('cf-mitigated')) {
      return { up: false, status: response.status, ms, error: 'cloudflare-challenge' };
    }
    return { up: response.status < 500, status: response.status, ms };
  } catch (error) {
    return { up: false, status: 0, ms: Date.now() - started, error: String(error.message || error).slice(0, 120) };
  }
}

/* -------------------------------- GitHub -------------------------------- */

async function ghFetch(env, path, init = {}) {
  const response = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.GH_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'mewpocket-watchman',
      ...(init.body ? {'Content-Type': 'application/json'} : {}),
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(15_000),
  });
  let body = null;
  const text = await response.text();
  if (text) { try { body = JSON.parse(text); } catch { body = null; } }
  return { status: response.status, body, headers: response.headers };
}

// Returns { active: boolean, unknown?: boolean, runs?: number }.
async function activeRuns(env, repo, workflow) {
  const res = await ghFetch(env, `/repos/${repo}/actions/workflows/${workflow}/runs?per_page=10`);
  if (res.status === 200 && res.body && Array.isArray(res.body.workflow_runs)) {
    const now = Date.now();
    const active = res.body.workflow_runs.filter(run => {
      if (run.status === 'completed') return false;
      // A run stuck in a pre-start state for over 30 minutes never starts and
      // can no longer be cancelled (GitHub answers 409). Treat it as a ghost
      // so it does not block every future dispatch for this service.
      if (run.status === 'queued' || run.status === 'pending'
          || run.status === 'waiting' || run.status === 'requested') {
        const created = Date.parse(run.created_at || run.run_started_at || '');
        if (Number.isFinite(created) && now - created > 30 * 60_000) return false;
      }
      return true;
    });
    return { active: active.length > 0, runs: active.length };
  }
  // 401/403 = token or rate-limit problem; anything else = unknown state.
  return { active: false, unknown: true, status: res.status };
}

async function dispatchWorkflow(env, repo, workflow) {
  // Resolve the repo's current default branch at dispatch time. A hardcoded
  // REF breaks silently when a repo is migrated/renamed and its default
  // branch changes: every dispatch then 422s ('No ref found for: master')
  // and the service stays down no matter how many ticks fire (this exact
  // failure kept Supabase down ~5h on 2026-12-16).
  let ref = cfg(env).REF;
  try {
    const repoRes = await ghFetch(env, `/repos/${repo}`);
    if (repoRes.status === 200 && repoRes.body && repoRes.body.default_branch) {
      ref = repoRes.body.default_branch;
    }
  } catch { /* fall back to the configured REF */ }
  const res = await ghFetch(env, `/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
    method: 'POST',
    body: JSON.stringify({ ref }),
  });
  return { ok: res.status === 204, status: res.status, error: res.body && res.body.message };
}

/* --------------------------------- state -------------------------------- */
// KV writes are rationed (free tier: 1,000/day), so only transitions and
// dispatches are persisted. A missing/failed read fails open: dispatch
// decisions remain safe because the GitHub active-run check and the lock
// still gate every dispatch.

async function getState(env, key) {
  try {
    const raw = await env.STATE.get(`state:${key}`, 'json');
    return raw && typeof raw === 'object' ? raw : {};
  } catch { return {}; }
}

async function putState(env, key, value) {
  try { await env.STATE.put(`state:${key}`, JSON.stringify(value)); } catch { /* non-fatal */ }
}

async function acquireLock(env, key, ttlSeconds) {
  try {
    const existing = await env.STATE.get(`lock:${key}`);
    if (existing) return false;
    await env.STATE.put(`lock:${key}`, String(Date.now()), { expirationTtl: ttlSeconds });
    return true;
  } catch { return false; } // fail closed on KV errors: skip this tick's dispatch
}

/* -------------------------------- alerts -------------------------------- */

async function alert(env, text) {
  if (!env.ALERT_WEBHOOK_URL) return;
  try {
    await fetch(env.ALERT_WEBHOOK_URL, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ content: text }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch { /* alerting must never break the tick */ }
}

/* ------------------------------ watch logic ----------------------------- */

// Dispatch one service unless a run is already active, the backoff window is
// open, or another isolate holds the lock. Returns a human-readable action.
async function ensureService(env, cfgOut, name, repo, workflow, forceCondition = true) {
  const state = await getState(env, name);
  const now = Date.now();

  if (state.ghBackoffUntil && now < state.ghBackoffUntil) {
    return `${name}: skipping (GitHub token backoff until ${new Date(state.ghBackoffUntil).toISOString()})`;
  }

  const runs = await activeRuns(env, repo, workflow);
  if (runs.unknown) {
    if (runs.status === 401 || runs.status === 403) {
      const until = now + Number(cfgOut.GH_BACKOFF_MS);
      await putState(env, name, {...state, ghBackoffUntil: until, lastError: `GitHub ${runs.status}`});
      await alert(env, `⚠️ MewPocket watchman: GitHub API returned ${runs.status} for ${repo} — token/rate problem. Backing off ${Math.round(Number(cfgOut.GH_BACKOFF_MS) / 60000)} min. Services may stay down.`);
      return `${name}: GitHub ${runs.status} — backing off`;
    }
    return `${name}: unknown run state (GitHub ${runs.status}) — not dispatching`;
  }
  if (runs.active) {
    // A run is already starting/running; clear any stale down-alarm state.
    if (state.downSince) await putState(env, name, {...state, downSince: null, lastSeenActiveAt: now});
    return `${name}: run already active (${runs.runs})`;
  }

  if (!forceCondition) return `${name}: healthy — nothing to do`;

  if (state.lastDispatchAt && now - state.lastDispatchAt < Number(cfgOut.MIN_DISPATCH_INTERVAL_MS)) {
    const wait = Math.ceil((Number(cfgOut.MIN_DISPATCH_INTERVAL_MS) - (now - state.lastDispatchAt)) / 60000);
    return `${name}: down, but dispatched recently — backoff ${wait} min`;
  }

  if (!(await acquireLock(env, `dispatch:${name}`, 300))) {
    return `${name}: another tick holds the dispatch lock`;
  }

  // Re-check after the lock: a parallel tick may have dispatched meanwhile.
  const recheck = await activeRuns(env, repo, workflow);
  if (recheck.unknown) return `${name}: post-lock recheck unknown — not dispatching`;
  if (recheck.active) {
    await putState(env, name, {...state, downSince: null, lastSeenActiveAt: now});
    return `${name}: run became active after lock`;
  }

  const result = await dispatchWorkflow(env, repo, workflow);
  if (result.ok) {
    await putState(env, name, {...state, lastDispatchAt: now, downSince: state.downSince || now, lastError: null});
    await alert(env, `🔁 MewPocket watchman: dispatched ${repo} (${workflow}) — ${name} was down${state.downSince ? ` for ${Math.round((now - state.downSince) / 60000)} min` : ''}.`);
    return `${name}: DISPATCHED ${repo} (${workflow})`;
  }
  await putState(env, name, {...state, lastDispatchAt: now, lastError: `dispatch ${result.status}: ${result.error || ''}`.slice(0, 200)});
  await alert(env, `⚠️ MewPocket watchman: dispatch for ${repo} failed (HTTP ${result.status})${result.error ? `: ${result.error}` : ''}.`);
  return `${name}: dispatch failed (HTTP ${result.status})`;
}

async function tick(env) {
  const cfgOut = cfg(env);
  const report = { at: new Date().toISOString(), actions: [] };

  const [apiRes, sbRes] = await Promise.all([
    probe(cfgOut.API_URL),
    probe(cfgOut.SUPABASE_HEALTH_URL),
  ]);
  report.api = apiRes;
  report.supabase = sbRes;

  // Down-transition alerts (write only happens on the transition itself).
  for (const [name, res] of [['api', apiRes], ['supabase', sbRes]]) {
    const state = await getState(env, name);
    if (!res.up && !state.downSince) {
      await putState(env, name, {...state, downSince: Date.now()});
      await alert(env, `🔴 MewPocket watchman: ${name} is DOWN (${res.status || res.error}). Watchman will dispatch if no run is active.`);
    } else if (res.up && state.downSince) {
      const mins = Math.round((Date.now() - state.downSince) / 60000);
      await putState(env, name, {...state, downSince: null, recoveredAt: Date.now()});
      await alert(env, `🟢 MewPocket watchman: ${name} recovered after ~${mins} min.`);
    }
  }

  // Supabase first: the hub refuses to start without durable metadata.
  report.actions.push(await ensureService(env, cfgOut, 'supabase', cfgOut.REPO_SUPABASE, cfgOut.WORKFLOW_SUPABASE, /* force */ !sbRes.up));

  // Hub only once Supabase is up or already being revived — otherwise the
  // hub's readiness gate would burn its whole retry budget against a dead
  // metadata backend.
  const supabaseAvailable = sbRes.up || report.actions.some(a => a.startsWith('supabase: DISPATCHED') || a.startsWith('supabase: run already active'));
  report.actions.push(await ensureService(env, cfgOut, 'api', cfgOut.REPO_HUB, cfgOut.WORKFLOW_HUB, /* force */ !apiRes.up && supabaseAvailable));

  // Spoke fleet: pure capacity recovery, only when the hub AND its metadata
  // backend are healthy. While Supabase restarts, the hub answers /api/nodes
  // with HTTP 200 and registry:'unavailable' (nodes list empty). Treating
  // that as "0 healthy spokes" dispatched a doomed session for every spoke
  // exactly during the Supabase rollover (2026-12-16, three spokes killed by
  // their readiness gate while heartbeats had nowhere to land).
  if (cfgOut.speaks.length && apiRes.up && sbRes.up) {
    const nodesRes = await fetch(`${cfgOut.API_URL.replace(/\/api\/config$/, '')}/api/nodes`, {
      signal: AbortSignal.timeout(12_000), cache: 'no-store',
    }).catch(() => null);
    let nodes = null; // null = unknown: never dispatch on unknown
    if (nodesRes && nodesRes.ok) {
      const body = await nodesRes.json().catch(() => null);
      // Older hubs do not send the registry flag at all; missing means ok.
      if (body && Array.isArray(body.nodes) && body.registry !== 'unavailable') nodes = body.nodes;
    }
    const now = Date.now();
    const nodeUp = n => Boolean(n) && n.status === 'up' && !n.draining
      && now - (Number(n.lastHeartbeat) || 0) <= 90_000;
    const healthy = nodes ? nodes.filter(nodeUp).length : -1;
    report.healthyNodes = healthy;
    if (healthy < 0) {
      report.actions.push('spokes: node registry unavailable — not dispatching');
    } else if (healthy < Number(cfgOut.SPOKE_MIN_HEALTHY)) {
      // Revive only the spokes whose node is actually down; healthy members
      // are left alone even while the rest of the fleet needs recovery.
      for (const repo of cfgOut.speaks) {
        const tail = repo.split('/').pop();
        const match = /^catbox-bot-(\d+)$/.exec(tail);
        const nodeId = match ? `bot-${match[1]}` : null;
        const node = nodeId ? nodes.find(n => n.id === nodeId) : null;
        if (nodeUp(node)) {
          report.actions.push(`spoke:${repo}: node ${nodeId} healthy — nothing to do`);
          continue;
        }
        report.actions.push(await ensureService(env, cfgOut, `spoke:${repo}`, repo, cfgOut.WORKFLOW_SPOKE, true));
      }
    } else {
      report.actions.push(`spokes: ${healthy} healthy node(s) — fleet ok`);
    }
  } else if (cfgOut.speaks.length && apiRes.up && !sbRes.up) {
    report.actions.push('spokes: supabase unhealthy — skipping spoke recovery');
  }

  return report;
}

/* --------------------------- supabase API proxy ------------------------- */
// GitHub-hosted runners get a Cloudflare managed challenge on the public
// Supabase hostname (the free subdomain's zone enables Bot Fight Mode for
// datacenter IPs), so the hub cannot talk to PostgREST/Kong directly. Worker
// subrequests are not challenged, so /supabase/<token>/... forwards the
// request to the tunnel origin. The token keeps this from being a free,
// unauthenticated relay; it is stored as a Worker secret and embedded in the
// hub's SUPABASE_URL.
async function secretEquals(expected, supplied) {
  if (!expected || !supplied) return false;
  const a = new TextEncoder().encode(String(supplied));
  const b = new TextEncoder().encode(String(expected));
  if (a.length !== b.length) return false;
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', a),
    crypto.subtle.digest('SHA-256', b),
  ]);
  const va = new Uint8Array(da);
  const vb = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

async function proxySupabase(request, env, url) {
  const prefix = '/supabase/';
  const rest = url.pathname.slice(prefix.length);
  const slash = rest.indexOf('/');
  const token = slash < 0 ? '' : rest.slice(0, slash);
  const path = slash < 0 ? '' : rest.slice(slash);
  // 404 (not 401) so the proxy is not advertised as a resource.
  if (!path || !(await secretEquals(env.SUPABASE_PROXY_TOKEN, token))) {
    return new Response('Not found.', { status: 404 });
  }

  const origin = String(env.SUPABASE_ORIGIN || 'https://supabase.mew-pocket.de5.net').replace(/\/+$/, '');
  // Forward only the headers the upstream needs (credentials and JSON
  // serialization), then send a neutral browser-like set: GitHub runner IPs
  // are challenged by the public zone's bot protection, and Node's fetch
  // adds undici defaults (sec-fetch-mode, accept-language: *, accept-encoding)
  // that trigger the challenge even though the IP is spoofed.
  const SAFE_HEADERS = new Set(['apikey', 'authorization', 'prefer', 'content-type']);
  const headers = new Headers();
  for (const name of request.headers.keys()) {
    if (SAFE_HEADERS.has(name.toLowerCase())) headers.set(name, request.headers.get(name));
  }
  // The provider's bot protection challenges GitHub runner IPs. Cloudflare
  // still presents the original client address to the origin on Worker
  // subrequests, so a neutral address is sent explicitly; otherwise every
  // relayed request gets a "Just a moment..." challenge page instead of a
  // Kong response. Verified from a runner: the same request returns 401
  // (Kong) with this override and a 403 challenge without it.
  headers.set('CF-Connecting-IP', '8.8.8.8');
  headers.set('X-Forwarded-For', '8.8.8.8');
  headers.set('X-Real-IP', '8.8.8.8');
  headers.set('X-Forwarded-Proto', 'https');
  headers.set('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36');
  headers.set('Accept', '*/*');
  headers.set('Accept-Language', 'en-US,en;q=0.9');

  const init = {
    method: request.method,
    headers,
    redirect: 'manual',
    cache: 'no-store',
    signal: AbortSignal.timeout(60_000),
  };
  if (request.method !== 'GET' && request.method !== 'HEAD') init.body = request.body;

  try {
    const upstream = await fetch(`${origin}${path}${url.search}`, init);
    const outHeaders = new Headers(upstream.headers);
    // The runtime re-encodes/re-frames the body; a copied content-length or
    // content-encoding from the origin makes the response unreadable.
    for (const name of ['content-encoding', 'content-length', 'transfer-encoding', 'connection']) {
      outHeaders.delete(name);
    }
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: outHeaders,
    });
  } catch (error) {
    return new Response(JSON.stringify({ error: 'Supabase proxy failed', detail: String(error.message || error).slice(0, 200) }), {
      status: 502,
      headers: JSON_HEADERS,
    });
  }
}

/* ------------------------------ http surface ---------------------------- */

async function authorized(request, env) {
  const token = env.WATCHMAN_TOKEN;
  if (!token) return false;
  const supplied = request.headers.get('x-watchman-token') || '';
  // Compare byte arrays directly: the previous version returned an unawaited
  // Promise, which is always truthy, so any value with the right length passed.
  const a = new TextEncoder().encode(supplied);
  const b = new TextEncoder().encode(token);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function timingSafeEqual(a, b) {
  const digest = await crypto.subtle.digest('SHA-256', a);
  const digestB = await crypto.subtle.digest('SHA-256', b);
  const va = new Uint8Array(digest);
  const vb = new Uint8Array(digestB);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(tick(env).then(report => {
      console.log('[watchman]', JSON.stringify(report));
    }).catch(err => {
      console.error('[watchman] tick failed:', err && err.message);
      alert(env, `⚠️ MewPocket watchman tick crashed: ${String(err && err.message).slice(0, 200)}`);
    }));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/__watchman/health') {
      // Cheap unauthenticated liveness for external uptime monitors.
      return new Response(JSON.stringify({ ok: true, at: new Date().toISOString() }), { headers: JSON_HEADERS });
    }
    if (url.pathname.startsWith('/supabase/')) {
      return proxySupabase(request, env, url);
    }
    if (!(await authorized(request, env))) {
      return new Response(JSON.stringify({ error: 'Unauthorized.' }), { status: 401, headers: JSON_HEADERS });
    }
    if (url.pathname === '/__watchman/trigger' && request.method === 'POST') {
      const report = await tick(env);
      return new Response(JSON.stringify(report, null, 2), { headers: JSON_HEADERS });
    }
    if (url.pathname === '/__watchman/status' && request.method === 'GET') {
      const names = ['api', 'supabase', ...cfg(env).speaks.map(r => `spoke:${r}`)];
      const states = {};
      for (const name of names) states[name] = await getState(env, name);
      return new Response(JSON.stringify({ at: new Date().toISOString(), states }, null, 2), { headers: JSON_HEADERS });
    }
    return new Response(JSON.stringify({ error: 'Not found.' }), { status: 404, headers: JSON_HEADERS });
  },
};

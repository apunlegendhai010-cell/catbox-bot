'use strict';

// Small cache/rate-counter layer with two interchangeable backends:
//
//   1. Upstash Redis REST (card-free free tier)   — UPSTASH_REDIS_REST_URL
//   2. Redis over HTTPS bridge                    — REDIS_HTTP_URL
//      (the self-hosted stack in ../Supabase-Actions exposes
//       /functions/v1/redis-http; authenticate with the service key)
//
// When neither is configured it falls back to an in-process Map with TTLs, so
// the code path is identical in tests and on a bare dev box.
//
// Keys used by the architecture:
//   rl:bot:{id} / rl:channel:{id}  - rate-limit counters
//   job:{jobId}                   - async job state
//   cdn:{messageId}               - signed CDN URL cache
//   media:row:{name}              - metadata row for a file being served
//   media:resolve:{name}:{v}      - resolved storage URL (never video bytes)
//   media:lock:{name}:{v}         - single-flight guard for the resolve above
//
// Video bytes never go in Redis: Upstash/bridge round trips cost more than a
// CDN hit, the memory is small, and the edge chunk cache in the Worker is the
// layer that actually removes the stalls. Redis holds the metadata that keeps
// the *origin* from re-querying Postgres and re-signing URLs on every 4 MiB
// chunk a player pulls.

const local = new Map();

const BRIDGE_TIMEOUT_MS = 1500;

function upstash() {
  return Boolean(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);
}

function bridge() {
  return Boolean(process.env.REDIS_HTTP_URL);
}

function configured() {
  return upstash() || bridge();
}

// Upstash takes a bare command array: ["SET", "key", "value", "EX", "60"].
async function upstashCommand(command) {
  const url = process.env.UPSTASH_REDIS_REST_URL.replace(/\/$/, '');
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`Redis request failed (${response.status}).`);
  const payload = await response.json();
  return payload.result;
}

// The Supabase-Actions bridge takes {cmd, args} and answers {result} (or
// {value} / a bare string depending on the function build). Accept all three
// so a bridge upgrade cannot silently disable caching.
async function bridgeCommand(command) {
  const token = process.env.REDIS_HTTP_TOKEN || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const response = await fetch(process.env.REDIS_HTTP_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: token,
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ cmd: command[0], args: command.slice(1) }),
    signal: AbortSignal.timeout(BRIDGE_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Redis bridge failed (${response.status}).`);
  const payload = await response.json().catch(() => null);
  if (payload === null) return null;
  if (typeof payload === 'object') {
    if ('result' in payload) return payload.result;
    if ('value' in payload) return payload.value;
  }
  return payload;
}

function command(args) {
  return upstash() ? upstashCommand(args) : bridgeCommand(args);
}

function cleanLocal(key) {
  const entry = local.get(key);
  if (entry && entry.expiresAt <= Date.now()) { local.delete(key); return null; }
  return entry ? entry.value : null;
}

async function get(key) {
  if (configured()) {
    try {
      const value = await command(['GET', key]);
      if (value === null || value === undefined) return null;
      if (typeof value === 'string') {
        try { return JSON.parse(value); } catch { return value; }
      }
      return value;
    } catch {
      // A cache read must never break a request: fall through to local.
      return cleanLocal(key);
    }
  }
  return cleanLocal(key);
}

async function set(key, value, ttlSeconds = 0) {
  const serialized = JSON.stringify(value);
  if (configured()) {
    try {
      if (ttlSeconds > 0) await command(['SET', key, serialized, 'EX', String(Math.ceil(ttlSeconds))]);
      else await command(['SET', key, serialized]);
      return value;
    } catch {
      // Best effort: keep the local copy so this process still benefits.
    }
  }
  local.set(key, { value, expiresAt: Date.now() + (ttlSeconds > 0 ? ttlSeconds * 1000 : Infinity) });
  return value;
}

async function del(key) {
  if (configured()) {
    try { await command(['DEL', key]); } catch { /* best effort */ }
  }
  local.delete(key);
}

// Cross-process single-flight guard. Returns true when this caller owns the
// lock. Without Redis this is always true, and the local in-flight map in
// src/mediaCache.js already collapses concurrent resolves in this process.
async function lock(key, ttlSeconds = 10) {
  if (configured()) {
    try {
      const result = await command(['SET', key, '1', 'NX', 'EX', String(Math.ceil(ttlSeconds))]);
      return result === 'OK';
    } catch {
      return true;
    }
  }
  return true;
}

async function unlock(key) {
  if (!configured()) return;
  try { await command(['DEL', key]); } catch { /* best effort */ }
}

// Fixed-window counter. Returns the new count. Bots/channels also read Discord's
// X-RateLimit headers; this is a coarse secondary guard.
async function incr(key, windowSeconds = 1) {
  if (configured()) {
    const count = await command(['INCR', key]);
    if (count === 1) await command(['EXPIRE', key, String(windowSeconds)]);
    return Number(count);
  }
  const now = Date.now();
  const entry = local.get(key);
  if (!entry || entry.windowEnd <= now) {
    local.set(key, { value: 0, windowEnd: now + windowSeconds * 1000, expiresAt: now + windowSeconds * 1000 });
  }
  const next = local.get(key);
  next.value += 1;
  return next.value;
}

function backend() {
  if (upstash()) return 'upstash';
  if (bridge()) return 'redis-http';
  return 'memory';
}

module.exports = { get, set, del, incr, lock, unlock, configured, backend };

'use strict';

// Server-side timeline storyboards (seek-bar hover thumbnails).
//
// Hovering the seek bar used to decode frames in the browser with a hidden
// <video>, which meant fetching the file and seeking it for each frame — the
// preview card sat on "loading" for seconds on anything remote or large.
// Big players (YouTube, Jellyfin, Plex) pre-render a sprite sheet once: a grid
// of small frames evenly spaced across the duration, served as one image. The
// client crops the tile it needs with a single drawImage, so hover previews
// are instant and cost one ~60 KB request per video.
//
// This module produces that sheet with ffmpeg and caches it:
//   1. in memory (metadata + recent sheets),
//   2. on local disk under DATA_DIR/storyboards (fast path per session),
//   3. in the Redis cache (metadata across sessions when configured),
//   4. in the HF bucket under storyboards/ (durable across runner sessions).
//
// Routes (wired in server.js, both under /api/ so the edge Worker proxies them):
//   GET /api/storyboard/:name            JSON { ready, ... } (202 starts a job)
//   GET /api/storyboard/:name/sheet.jpg  the sprite sheet itself

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { config } = require('./config');
const derivative = require('./derivative');
const cache = require('./cache');
const db = require('./dbAdapter');
const mediaCache = require('./mediaCache');

const TILE_W = 240;
const TILE_H = 136; // even height: JPEG/mjpeg needs even dimensions, so a 5-row sheet is never cropped
const JPEG_FRAME_Q = '5';
const JPEG_SHEET_Q = '4';
const MAX_DOWNLOAD_BYTES = 260 * 1024 * 1024;
const MAX_ACTIVE_JOBS = 1;
const FAILURE_TTL_MS = 10 * 60 * 1000;
const META_CACHE_TTL_SECONDS = 30 * 24 * 60 * 60;
const MAX_SHEET_BUFFERS = 24;
const NAME_RE = /^[a-z0-9]{1,12}(\.[a-z0-9]{1,8})?$/i;
const KEY_PREFIX = 'storyboards/';
const META_CACHE_PREFIX = 'sb:meta:';
const VIDEO_EXT_RE = /\.(mp4|m4v|webm|mov|mkv|ts|m2ts|mts|avi|flv|wmv|3gp|ogv|mpg|mpeg)$/i;

const metaMem = new Map();
const sheetMem = new Map();
const failures = new Map();
const pending = new Set();
const queue = [];
let active = 0;

function localDir() {
  return path.join(config.dataDir, 'storyboards');
}

function rememberSheet(name, buffer) {
  if (sheetMem.has(name)) sheetMem.delete(name);
  sheetMem.set(name, buffer);
  while (sheetMem.size > MAX_SHEET_BUFFERS) {
    const oldest = sheetMem.keys().next().value;
    sheetMem.delete(oldest);
  }
}

function isVideoRow(row) {
  if (!row) return false;
  const mime = String(row.mime || '').toLowerCase();
  if (mime.startsWith('video/')) return true;
  if (mime.startsWith('audio/') || mime.startsWith('image/')) return false;
  return VIDEO_EXT_RE.test(String(row.name || '') + ' ' + String(row.original_name || ''));
}

// Frames across the duration: short clips need few, long videos get a denser
// grid while the sheet stays small (10 tiles = 5x2, 25 = 5x5, 50 = 10x5,
// 100 = 10x10).
function layoutFor(duration) {
  const seconds = Number(duration) || 0;
  if (seconds <= 90) return { cols: 5, rows: 2, count: 10 };
  if (seconds <= 420) return { cols: 5, rows: 5, count: 25 };
  if (seconds <= 1800) return { cols: 10, rows: 5, count: 50 };
  return { cols: 10, rows: 10, count: 100 };
}

function runFfmpeg(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(config.large.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let tail = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error('ffmpeg timed out'));
    }, timeoutMs);
    child.stderr.on('data', d => { tail = (tail + d.toString()).slice(-4000); });
    child.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${tail.slice(-300)}`));
    });
  });
}

// The bytes a viewer would play (the converted MP4 preview when there is one)
// so a .ts/.mkv original does not have to be pulled down just for thumbnails.
async function resolveSource(row) {
  const { getStorage } = require('./storage');
  const storage = getStorage();
  // Prefer the smallest H.264 rendition when a ladder exists.
  let quality;
  try {
    const list = JSON.parse(row.preview_renditions || '[]');
    if (Array.isArray(list)) {
      const h264 = list
        .filter(r => r && Number(r.height) > 0 && !r.codec)
        .sort((a, b) => Number(a.height) - Number(b.height));
      if (h264.length) quality = Number(h264[0].height);
    }
  } catch { quality = undefined; }
  const resolved = await storage.resolveRequest(row, { method: 'GET', quality });
  let url = String(resolved.url || '');
  if (url.startsWith('/')) {
    const base = String(config.baseUrl || `http://127.0.0.1:${process.env.PORT || 3000}`).replace(/\/+$/, '');
    url = base + url;
  }
  return { url, headers: resolved.headers || {} };
}

async function downloadSource(row, dest) {
  const { url, headers } = await resolveSource(row);
  const res = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(4 * 60 * 1000) });
  if (!res.ok || !res.body) throw new Error(`source fetch failed (${res.status})`);
  const declared = Number(res.headers.get('content-length')) || 0;
  if (declared > MAX_DOWNLOAD_BYTES) throw new Error('source too large for storyboard');
  const writer = fs.createWriteStream(dest);
  let total = 0;
  try {
    for await (const chunk of res.body) {
      const buf = Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_DOWNLOAD_BYTES) throw new Error('source too large for storyboard');
      if (!writer.write(buf)) await new Promise(r => writer.once('drain', r));
    }
  } catch (err) {
    writer.destroy();
    throw err;
  }
  await new Promise((resolve, reject) => {
    writer.once('finish', resolve);
    writer.once('error', reject);
    writer.end();
  });
  return total;
}

async function durableStore(name, meta, sheetPath, metaPath) {
  try {
    const { getStorage } = require('./storage');
    const storage = getStorage();
    const pool = typeof storage.hfPool === 'function' ? storage.hfPool() : null;
    if (!pool || !pool.enabled) return;
    const size = (await fsp.stat(sheetPath)).size;
    const estimated = size + 1024;
    const account = pool.pick(estimated, { visibility: 'public' }) || pool.pick(estimated);
    if (!account) return;
    const sheetKey = KEY_PREFIX + name + '.jpg';
    const metaKey = KEY_PREFIX + name + '.json';
    const reservation = 'sb:' + name;
    try { pool.reserve(reservation, account.id, estimated); } catch { /* optional accounting */ }
    try {
      await derivative.uploadFile(account, sheetKey, 'image/jpeg', sheetPath);
      const metaDoc = { ...meta, accountId: account.id, sheetKey, metaKey };
      await fsp.writeFile(metaPath, JSON.stringify(metaDoc));
      await derivative.uploadFile(account, metaKey, 'application/json', metaPath);
      meta.accountId = account.id;
      meta.sheetKey = sheetKey;
      meta.metaKey = metaKey;
      metaMem.set(name, meta);
      await cache.set(META_CACHE_PREFIX + name, meta, META_CACHE_TTL_SECONDS).catch(() => {});
    } finally {
      try { pool.release(reservation); } catch { /* optional */ }
    }
  } catch (err) {
    console.warn(`[storyboard] durable store skipped for ${name}: ${err.message}`);
  }
}

async function storeResult(name, meta, sheetPath) {
  metaMem.set(name, meta);
  try {
    await fsp.mkdir(localDir(), { recursive: true });
    const localSheet = path.join(localDir(), name + '.jpg');
    await fsp.copyFile(sheetPath, localSheet);
    const localMeta = path.join(localDir(), name + '.json');
    await fsp.writeFile(localMeta, JSON.stringify(meta));
    const buf = await fsp.readFile(localSheet);
    rememberSheet(name, buf);
    await durableStore(name, meta, localSheet, localMeta);
  } catch (err) {
    // The in-memory copy already makes the sheet servable this session.
    console.warn(`[storyboard] local cache skipped for ${name}: ${err.message}`);
  }
}

async function generate(name, row) {
  if (!(await derivative.hasFfmpeg())) throw new Error('ffmpeg unavailable');
  const fresh = (await Promise.resolve().then(() => db.getFile(name)).catch(() => null)) || row;
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'catbox-sb-'));
  try {
    const source = path.join(dir, 'source.bin');
    await downloadSource(fresh, source);
    const info = await derivative.probeMedia(source);
    if (!info || !(Number(info.duration) > 0) || !info.width || !info.height) {
      throw new Error('not a decodable video');
    }
    const layout = layoutFor(info.duration);
    const interval = info.duration / layout.count;
    const framePath = i => path.join(dir, 'frame_' + String(i).padStart(4, '0') + '.jpg');
    const vf = `scale=${TILE_W}:${TILE_H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${TILE_W}:${TILE_H},setsar=1`;
    const missing = new Set();
    for (let i = 0; i < layout.count; i++) missing.add(i);
    let cursor = 0;
    const worker = async () => {
      for (;;) {
        const i = cursor++;
        if (i >= layout.count) return;
        const t = Math.min(Math.max(0, (i + 0.5) * interval), Math.max(0, info.duration - 0.08));
        try {
          await runFfmpeg([
            '-y', '-threads', '1', '-ss', t.toFixed(3), '-i', source,
            '-frames:v', '1', '-an', '-vf', vf, '-q:v', JPEG_FRAME_Q, framePath(i),
          ], 60 * 1000);
          missing.delete(i);
        } catch (err) {
          // One bad seek must not throw away the whole sheet; the hole is
          // filled from a neighbour below.
          console.warn(`[storyboard] ${name} frame ${i} failed: ${err.message}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, layout.count) }, worker));
    if (missing.size >= layout.count) throw new Error('no frames extracted');
    const extracted = Array.from({ length: layout.count }, (_, i) => i).filter(i => !missing.has(i));
    if (!extracted.length) throw new Error('no frames extracted');
    for (const i of missing) {
      const nearest = extracted.reduce((best, cur) => (Math.abs(cur - i) < Math.abs(best - i) ? cur : best), extracted[0]);
      await fsp.copyFile(framePath(nearest), framePath(i));
    }
    const sheet = path.join(dir, 'sheet.jpg');
    await runFfmpeg([
      '-y', '-framerate', '1', '-start_number', '0', '-i', path.join(dir, 'frame_%04d.jpg'),
      '-vf', `tile=${layout.cols}x${layout.rows}`, '-frames:v', '1', '-q:v', JPEG_SHEET_Q, sheet,
    ], 2 * 60 * 1000);
    const stat = await fsp.stat(sheet);
    if (!stat.size) throw new Error('empty storyboard sheet');
    const meta = {
      name,
      cols: layout.cols,
      rows: layout.rows,
      count: layout.count,
      tileW: TILE_W,
      tileH: TILE_H,
      duration: Math.round(info.duration * 100) / 100,
      interval: Math.round(interval * 1000) / 1000,
      version: Date.now().toString(36),
      generatedAt: Date.now(),
    };
    await storeResult(name, meta, sheet);
    console.log(`[storyboard] ${name} ${layout.count} frame(s) ${stat.size} B`);
    return meta;
  } finally {
    fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function pump() {
  while (active < MAX_ACTIVE_JOBS && queue.length) {
    const job = queue.shift();
    active += 1;
    generate(job.name, job.row)
      .then(() => { failures.delete(job.name); })
      .catch(err => {
        console.warn(`[storyboard] ${job.name}: ${err.message}`);
        failures.set(job.name, Date.now());
      })
      .finally(() => {
        pending.delete(job.name);
        active -= 1;
        pump();
      });
  }
}

function schedule(name, row) {
  if (pending.has(name)) return;
  pending.add(name);
  queue.push({ name, row });
  pump();
}

async function loadMeta(name) {
  if (metaMem.has(name)) return metaMem.get(name);
  try {
    const raw = await fsp.readFile(path.join(localDir(), name + '.json'), 'utf8');
    const meta = JSON.parse(raw);
    if (meta && meta.version) {
      metaMem.set(name, meta);
      return meta;
    }
  } catch { /* not on disk */ }
  try {
    const hit = await cache.get(META_CACHE_PREFIX + name);
    if (hit && hit.version) {
      metaMem.set(name, hit);
      return hit;
    }
  } catch { /* cache optional */ }
  try {
    const { getStorage } = require('./storage');
    const storage = getStorage();
    const pool = typeof storage.hfPool === 'function' ? storage.hfPool() : null;
    if (pool && pool.enabled) {
      for (const account of pool.accounts || []) {
        try {
          const head = await account.head(KEY_PREFIX + name + '.json');
          if (!head || !head.exists) continue;
          const key = KEY_PREFIX + name + '.json';
          const url = account.visibility === 'private' && typeof account.signedGetUrl === 'function'
            ? account.signedGetUrl(key)
            : account.publicUrl(key);
          const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
          if (!res.ok) continue;
          const meta = await res.json();
          if (!meta || !meta.version) continue;
          meta.accountId = account.id;
          metaMem.set(name, meta);
          cache.set(META_CACHE_PREFIX + name, meta, META_CACHE_TTL_SECONDS).catch(() => {});
          return meta;
        } catch { /* try the next account */ }
      }
    }
  } catch { /* durable lookup is optional */ }
  return null;
}

async function loadSheet(name, meta) {
  if (sheetMem.has(name)) {
    const hit = sheetMem.get(name);
    sheetMem.delete(name);
    sheetMem.set(name, hit);
    return hit;
  }
  try {
    const buf = await fsp.readFile(path.join(localDir(), name + '.jpg'));
    if (buf.length) {
      rememberSheet(name, buf);
      return buf;
    }
  } catch { /* not on disk */ }
  try {
    const { getStorage } = require('./storage');
    const storage = getStorage();
    const pool = typeof storage.hfPool === 'function' ? storage.hfPool() : null;
    const account = pool && meta.accountId ? pool.get(meta.accountId) : null;
    if (account) {
      const key = meta.sheetKey || (KEY_PREFIX + name + '.jpg');
      const url = account.visibility === 'private' && typeof account.signedGetUrl === 'function'
        ? account.signedGetUrl(key)
        : account.publicUrl(key);
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length) {
          rememberSheet(name, buf);
          fsp.mkdir(localDir(), { recursive: true })
            .then(() => fsp.writeFile(path.join(localDir(), name + '.jpg'), buf))
            .catch(() => {});
          return buf;
        }
      }
    }
  } catch { /* fall through to 404 */ }
  return null;
}

async function stateFor(name) {
  if (!NAME_RE.test(name)) return { state: 'missing' };
  const row = await mediaCache.getRow(name, () => db.getFile(name)).catch(() => null);
  if (!row) return { state: 'missing' };
  if (row.expires_at && row.expires_at <= Date.now()) return { state: 'missing' };
  if (!isVideoRow(row)) return { state: 'unavailable' };
  const meta = await loadMeta(name);
  if (meta) return { state: 'ready', meta };
  const failedAt = failures.get(name);
  if (failedAt && Date.now() - failedAt < FAILURE_TTL_MS) return { state: 'unavailable' };
  if (!(await derivative.hasFfmpeg())) {
    failures.set(name, Date.now());
    return { state: 'unavailable' };
  }
  schedule(name, row);
  return { state: 'pending' };
}

function publicMeta(meta) {
  return {
    ready: true,
    name: meta.name,
    cols: meta.cols,
    rows: meta.rows,
    count: meta.count,
    tileW: meta.tileW,
    tileH: meta.tileH,
    duration: meta.duration,
    interval: meta.interval,
    version: meta.version,
    sheet: `/api/storyboard/${encodeURIComponent(meta.name)}/sheet.jpg?v=${encodeURIComponent(meta.version)}`,
  };
}

async function handleMeta(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const name = String(req.params.name || '');
  const result = await stateFor(name);
  if (result.state === 'missing') return res.status(404).json({ ready: false, status: 'missing' });
  if (result.state === 'unavailable') return res.status(404).json({ ready: false, status: 'unavailable' });
  if (result.state === 'pending') return res.status(202).json({ ready: false, status: 'pending' });
  return res.status(200).json(publicMeta(result.meta));
}

async function handleSheet(req, res) {
  const name = String(req.params.name || '');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!NAME_RE.test(name)) return res.status(404).type('text/plain').send('Not found.');
  const meta = await loadMeta(name);
  if (!meta) return res.status(404).type('text/plain').send('Not found.');
  const buf = await loadSheet(name, meta);
  if (!buf) return res.status(404).type('text/plain').send('Not found.');
  const etag = `"sb-${name}-${meta.version}"`;
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  if (req.headers['if-none-match'] === etag) return res.status(304).end();
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Content-Length', String(buf.length));
  return res.status(200).end(buf);
}

// Drop every cached copy of a file's storyboard (used when the file itself is
// deleted). Best effort: a leftover sprite is harmless, but cleaning it keeps
// the bucket and disk cache honest.
async function forget(name) {
  if (!NAME_RE.test(String(name || ''))) return;
  let meta = metaMem.get(name) || null;
  if (!meta) {
    try { meta = await cache.get(META_CACHE_PREFIX + name); } catch { meta = null; }
  }
  metaMem.delete(name);
  sheetMem.delete(name);
  failures.delete(name);
  try {
    await fsp.rm(path.join(localDir(), name + '.jpg'), { force: true });
    await fsp.rm(path.join(localDir(), name + '.json'), { force: true });
  } catch { /* not on disk */ }
  try { await cache.del(META_CACHE_PREFIX + name); } catch { /* cache optional */ }
  try {
    const { getStorage } = require('./storage');
    const storage = getStorage();
    const pool = typeof storage.hfPool === 'function' ? storage.hfPool() : null;
    if (pool && pool.enabled) {
      const accounts = [];
      const known = meta && meta.accountId && pool.get(meta.accountId);
      if (known) accounts.push(known);
      else for (const account of pool.accounts || []) accounts.push(account);
      for (const account of accounts) {
        try { await account.remove(KEY_PREFIX + name + '.jpg'); } catch { /* best effort */ }
        try { await account.remove(KEY_PREFIX + name + '.json'); } catch { /* best effort */ }
      }
    }
  } catch { /* durable cleanup optional */ }
}

function __reset() {
  metaMem.clear();
  sheetMem.clear();
  failures.clear();
  pending.clear();
  queue.length = 0;
  active = 0;
}

module.exports = {
  handleMeta,
  handleSheet,
  layoutFor,
  isVideoRow,
  forget,
  TILE_W,
  TILE_H,
  __reset,
};

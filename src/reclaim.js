'use strict';

// Reclaim the original bytes of a pure container rewrite.
//
// After a remux the bucket holds the same video twice: the upload nobody can
// play (.ts/.mkv) and the MP4 that was produced from it by copying the
// bitstream. Nothing is lost by keeping only the MP4 - but "nothing is lost" has
// to be proven, not assumed, because a conversion that re-encoded the video
// (or rebuilt the audio) means the original holds bytes the preview does not.
//
// So this compares the two files as media, not as files: same video codec, same
// duration, same audio codecs. Only then is the original deleted. Anything it
// cannot prove - an unreachable object, a probe that fails, a duration that
// drifts - is left exactly as it is.

const db = require('./dbAdapter');
const mediaCache = require('./mediaCache');

const DURATION_TOLERANCE_SECONDS = 0.75;

function sameAudio(a, b) {
  const list = value => (Array.isArray(value) ? value.slice().sort() : []);
  return JSON.stringify(list(a)) === JSON.stringify(list(b));
}

// Two probes, one verdict. Null means "not proven", never "safe".
function duplicateVerdict(original, preview) {
  if (!original || !preview) return { duplicate: false, reason: 'unprobeable' };
  if (!preview.videoCodec) return { duplicate: false, reason: 'preview has no video' };
  if (original.videoCodec !== preview.videoCodec) {
    return { duplicate: false, reason: `video re-encoded (${original.videoCodec} -> ${preview.videoCodec})` };
  }
  const a = Number(original.duration) || 0;
  const b = Number(preview.duration) || 0;
  if (Math.abs(a - b) > DURATION_TOLERANCE_SECONDS) {
    return { duplicate: false, reason: `duration differs (${a.toFixed(1)}s vs ${b.toFixed(1)}s)` };
  }
  if (!sameAudio(original.audioCodecs, preview.audioCodecs)) {
    return { duplicate: false, reason: 'audio rebuilt' };
  }
  return { duplicate: true, reason: 'same bitstream, new container' };
}

function urlFor(account, key) {
  if (!account || !key) return null;
  if (account.visibility === 'private' && typeof account.signedGetUrl === 'function') {
    try { return account.signedGetUrl(key, { expires: 900 }); } catch { return null; }
  }
  return account.publicUrl(key);
}

async function reclaimOne(row, { probe, pool }) {
  const account = pool.get(row.account_id);
  if (!account) return { name: row.name, action: 'skipped', reason: 'unknown account' };
  if (!row.object_key || !row.preview_key) return { name: row.name, action: 'skipped', reason: 'missing keys' };

  const originalUrl = urlFor(account, row.object_key);
  const previewUrl = row.preview_url || urlFor(account, row.preview_key);
  if (!originalUrl || !previewUrl) return { name: row.name, action: 'skipped', reason: 'no url' };

  const [original, preview] = await Promise.all([probe(originalUrl), probe(previewUrl)]);
  const verdict = duplicateVerdict(original, preview);
  if (!verdict.duplicate) return { name: row.name, action: 'kept', reason: verdict.reason };

  try {
    await pool.removeObject(row.account_id, row.object_key, Number(row.size) || 0);
  } catch (err) {
    return { name: row.name, action: 'failed', reason: err.message };
  }
  // Metadata first, then the object: the row already answers with the preview,
  // so a crash here cannot leave a dead link.
  await db.setFilePreview(row.name, { originalDropped: true });
  // The version changed, so every URL shape for this file is stale.
  await mediaCache.invalidate(row.name, { purge: true, row }).catch(() => {});
  return { name: row.name, action: 'dropped', reason: verdict.reason, bytes: Number(row.size) || 0 };
}

// Sweep: pick files whose duplicate is still around and settle each one.
async function sweep({ limit = 10, probe, pool, log = console } = {}) {
  if (typeof probe !== 'function' || !pool) return { checked: 0, dropped: 0, bytes: 0 };
  let rows = [];
  try {
    rows = (await db.findReclaimable(limit)) || [];
  } catch {
    return { checked: 0, dropped: 0, bytes: 0 };
  }
  let dropped = 0;
  let bytes = 0;
  for (const row of rows) {
    const result = await reclaimOne(row, { probe, pool });
    if (result.action === 'dropped') {
      dropped += 1;
      bytes += result.bytes;
      log.log(`[reclaim] ${result.name}: removed the redundant original (${Math.round(result.bytes / 1048576)} MiB) - ${result.reason}`);
    } else if (result.action === 'kept') {
      log.log(`[reclaim] ${result.name}: original kept - ${result.reason}`);
    }
  }
  return { checked: rows.length, dropped, bytes };
}

module.exports = { sweep, reclaimOne, duplicateVerdict, DURATION_TOLERANCE_SECONDS };

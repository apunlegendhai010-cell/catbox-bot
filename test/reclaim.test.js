'use strict';

// Deleting the original after a remux is a one-way action, so it is decided by
// what the files *are*, never by what the job intended: same video codec, same
// duration, same audio codecs. Anything unproven keeps both files.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-reclaim-'));
process.env.DATA_DIR = DATA_DIR;
process.env.DISCORD_TRANSPORT = 'mock';

require('../bootstrap');

const db = require('../src/db');
const reclaim = require('../src/reclaim');

test.after(() => {
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* best-effort */ }
});

const ORIGINAL = { videoCodec: 'h264', duration: 3827.812, audioCodecs: ['aac'], width: 1920, height: 1080 };
const PREVIEW = { videoCodec: 'h264', duration: 3827.79, audioCodecs: ['aac'], width: 1920, height: 1080 };

test('the same bitstream in a new container is a duplicate', () => {
  assert.equal(reclaim.duplicateVerdict(ORIGINAL, PREVIEW).duplicate, true);
});

test('a re-encoded video is never a duplicate, even if it plays the same', () => {
  const vp9 = { ...ORIGINAL, videoCodec: 'vp9', audioCodecs: ['opus'] };
  const verdict = reclaim.duplicateVerdict(vp9, PREVIEW);
  assert.equal(verdict.duplicate, false);
  assert.match(verdict.reason, /re-encoded/);
});

test('rebuilt audio keeps the original', () => {
  const ac3 = { ...ORIGINAL, audioCodecs: ['ac3'] };
  const verdict = reclaim.duplicateVerdict(ac3, PREVIEW);
  assert.equal(verdict.duplicate, false);
  assert.match(verdict.reason, /audio/);
});

test('a duration that does not line up keeps the original', () => {
  const short = { ...PREVIEW, duration: 3000 };
  assert.equal(reclaim.duplicateVerdict(ORIGINAL, short).duplicate, false);
});

test('a probe that fails is not a licence to delete anything', () => {
  assert.equal(reclaim.duplicateVerdict(null, PREVIEW).duplicate, false);
  assert.equal(reclaim.duplicateVerdict(ORIGINAL, null).duplicate, false);
  assert.equal(reclaim.duplicateVerdict(ORIGINAL, { duration: 1 }).duplicate, false);
});

test('the sweep deletes only the proven duplicate and records it', async () => {
  db.getDb();
  const name = 'dup.mkv';
  await db.recordFile({
    name,
    ownerHash: null,
    originalName: 'dup.mkv',
    mime: 'video/x-matroska',
    size: 1000,
    sha256: 'x',
    expiresAt: null,
    storage: 'hf',
    accountId: 'pub',
    objectKey: 'f/aa/bb/dup.mkv',
    attachmentId: null,
    cdnUrl: 'https://bucket.example/f/aa/bb/dup.mkv',
  });
  await db.setFilePreview(name, {
    previewKey: 'f/aa/bb/dup.mp4',
    previewMime: 'video/mp4',
    previewUrl: 'https://bucket.example/f/aa/bb/dup.mp4',
    previewSize: 900,
    status: 'ready',
  });

  const removed = [];
  const pool = { get: () => ({ publicUrl: key => `https://bucket.example/${key}`, visibility: 'public' }), removeObject: async (account, key) => { removed.push(key); } };
  const probe = async url => (String(url).endsWith('.mp4') ? PREVIEW : ORIGINAL);

  const result = await reclaim.sweep({ limit: 5, probe, pool, log: { log: () => {} } });
  assert.ok(result.dropped >= 1);
  assert.deepEqual(removed, ['f/aa/bb/dup.mkv']);
  const row = await db.getFile(name);
  assert.equal(Number(row.original_dropped), 1);
});

test('a file whose probe disagrees is left alone and drops out of the queue', async () => {
  db.getDb();
  const name = 'keep.mkv';
  await db.recordFile({
    name, ownerHash: null, originalName: 'keep.mkv', mime: 'video/x-matroska', size: 1000,
    sha256: 'y', expiresAt: null, storage: 'hf', accountId: 'pub', objectKey: 'f/cc/dd/keep.mkv',
    attachmentId: null, cdnUrl: 'https://bucket.example/f/cc/dd/keep.mkv',
  });
  await db.setFilePreview(name, {
    previewKey: 'f/cc/dd/keep.mp4', previewMime: 'video/mp4',
    previewUrl: 'https://bucket.example/f/cc/dd/keep.mp4', previewSize: 900, status: 'ready',
  });

  const removed = [];
  const pool = { get: () => ({ publicUrl: key => `https://bucket.example/${key}`, visibility: 'public' }), removeObject: async (a, key) => { removed.push(key); } };
  // The preview was re-encoded: different video codec.
  const probe = async url => (String(url).endsWith('.mp4') ? { ...PREVIEW, videoCodec: 'vp9' } : ORIGINAL);

  const result = await reclaim.sweep({ limit: 5, probe, pool, log: { log: () => {} } });
  assert.equal(result.dropped, 0);
  assert.deepEqual(removed, []);
  assert.equal(Number((await db.getFile(name)).original_dropped), 0);
});

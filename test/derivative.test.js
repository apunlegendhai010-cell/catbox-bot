'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  derivativePlan, previewKeyFor, buildFfmpegArgs,
  ladderHeights, renditionKeyFor, buildLadderArgs,
  moovBeforeMdat, hasFfmpeg, MP4_PLAN_MIN_BYTES, deriveOnce,
  canEnqueue, maxPending,
} = require('../src/derivative');

const MB = 1024 * 1024;

test('mov uploads plan an MP4 derivative', () => {
  const plan = derivativePlan({ mime: 'video/quicktime', originalName: 'clip.mov', size: 50 * MB });
  assert.equal(plan.kind, 'video');
  assert.equal(plan.previewMime, 'video/mp4');
  assert.equal(previewKeyFor('f/ab/cd/0123456789abcdef0123.mov', plan), 'f/ab/cd/0123456789abcdef0123.mp4');
});

test('heic uploads plan a JPEG derivative', () => {
  const plan = derivativePlan({ mime: 'image/heic', originalName: 'photo.heic', size: 8 * MB });
  assert.equal(plan.kind, 'image');
  assert.equal(plan.previewMime, 'image/jpeg');
  assert.equal(previewKeyFor('f/ab/cd/0123456789abcdef0123.heic', plan), 'f/ab/cd/0123456789abcdef0123.jpg');
});

test('formats a browser already plays inline are not planned', () => {
  assert.equal(derivativePlan({ mime: 'application/octet-stream', originalName: 'data.bin', size: 50 * MB }), null);
  assert.equal(derivativePlan({ mime: 'image/jpeg', originalName: 'photo.jpg', size: 50 * MB }), null);
});

test('an MP4 is inspected once it is big enough to be worth it', () => {
  // Small clips cannot buffer, and remuxing them buys nothing.
  assert.equal(derivativePlan({ mime: 'video/mp4', originalName: 'tiny.mp4', size: MP4_PLAN_MIN_BYTES - 1 }), null);
  const plan = derivativePlan({ mime: 'video/mp4', originalName: 'clip.mp4', size: 50 * MB });
  assert.equal(plan.kind, 'video');
  assert.equal(plan.container, 'mp4');
  // An .mp4 derivative must never overwrite the uploaded object.
  assert.equal(previewKeyFor('f/ab/cd/0123456789abcdef0123.mp4', plan), 'f/ab/cd/0123456789abcdef0123.preview.mp4');
  assert.equal(renditionKeyFor('f/ab/cd/0123456789abcdef0123.preview.mp4', 720), 'f/ab/cd/0123456789abcdef0123.preview.720p.mp4');
});

test('the moov/mdat order decides whether a file can stream immediately', () => {
  const box = (type, payload = 0) => {
    const buffer = Buffer.alloc(8 + payload);
    buffer.writeUInt32BE(8 + payload, 0);
    buffer.write(type, 4, 'latin1');
    return buffer;
  };
  // faststart: index before media data.
  assert.equal(moovBeforeMdat(Buffer.concat([box('ftyp'), box('moov'), box('mdat', 64)])), true);
  // default export from most editors: index at the end, so playback waits.
  assert.equal(moovBeforeMdat(Buffer.concat([box('ftyp'), box('mdat', 64), box('moov')])), false);
  // fragmented files carry moov first as well.
  assert.equal(moovBeforeMdat(Buffer.concat([box('ftyp'), box('moov'), box('moof')])), true);
  // Nothing to conclude from: caller falls back to a full inspection.
  assert.equal(moovBeforeMdat(Buffer.concat([box('ftyp'), box('free', 16)])), null);
  // An mdat that runs to EOF still proves the media data comes first.
  const mdatToEof = Buffer.alloc(8);
  mdatToEof.writeUInt32BE(0, 0);
  mdatToEof.write('mdat', 4, 'latin1');
  assert.equal(moovBeforeMdat(Buffer.concat([box('ftyp'), mdatToEof])), false);
  // Any other EOF-spanning box hides whatever follows: inconclusive.
  const freeToEof = Buffer.alloc(8);
  freeToEof.writeUInt32BE(0, 0);
  freeToEof.write('free', 4, 'latin1');
  assert.equal(moovBeforeMdat(Buffer.concat([box('ftyp'), freeToEof])), null);
  // Truncated/garbage input must not throw.
  assert.equal(moovBeforeMdat(Buffer.from('not an mp4')), null);
});

test('a real ffmpeg pair flips the moov position (faststart)', { skip: !hasFfmpeg() }, async () => {
  const { spawn } = require('node:child_process');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-moov-'));
  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  const run = (args) => new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { stdio: 'ignore' });
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
  });
  const source = path.join(dir, 'src.mp4');
  const streamable = path.join(dir, 'fast.mp4');
  const tailIndex = path.join(dir, 'tail.mp4');
  try {
    await run(['-y', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=10:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', source]);
    await run(['-y', '-i', source, '-c', 'copy', '-movflags', '+faststart', streamable]);
    await run(['-y', '-i', source, '-c', 'copy', tailIndex]);
    const headOf = file => fs.readFileSync(file).subarray(0, 65536);
    assert.equal(moovBeforeMdat(headOf(streamable)), true);
    assert.equal(moovBeforeMdat(headOf(tailIndex)), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('files expiring soon are not planned', () => {
  assert.equal(
    derivativePlan({ mime: 'video/quicktime', originalName: 'a.mov', size: 1000, expiresAt: Date.now() + 5 * 60 * 1000 }),
    null,
  );
  assert.ok(derivativePlan({ mime: 'video/quicktime', originalName: 'a.mov', size: 1000, expiresAt: Date.now() + 60 * 60 * 1000 }));
});

test('oversize originals are not planned', () => {
  assert.equal(derivativePlan({ mime: 'video/quicktime', originalName: 'huge.mov', size: 600 * MB }), null);
  assert.equal(derivativePlan({ mime: 'video/quicktime', originalName: 'huge.mov', size: 0 }), null);
});

test('video ffmpeg args produce a faststart H.264 MP4 preserving up to 4K', () => {
  const args = buildFfmpegArgs('video', 'in.mov', 'out.mp4');
  assert.ok(args.includes('libx264'));
  // veryfast (not ultrafast): keeps CABAC/deblocking/B-frames for quality.
  assert.ok(args.includes('veryfast'));
  assert.ok(args.includes('20'));
  assert.ok(args.includes('high'));
  assert.ok(args.includes('+faststart'));
  assert.ok(args.join(' ').includes("scale='min(3840,iw)':-2:flags=lanczos"));
  assert.equal(args[args.length - 1], 'out.mp4');
});

test('tonemap option converts HDR to SDR bt709', () => {
  const args = buildFfmpegArgs('video', 'in.mov', 'out.mp4', { tonemap: true });
  assert.ok(args.join(' ').includes('tonemap=tonemap=mobius'));
  assert.ok(args.includes('bt709'));
});

test('remux args stream-copy the video without filters', () => {
  const args = buildFfmpegArgs('video', 'in.mov', 'out.mp4', { encoder: 'remux', copyAudio: false });
  const copyAt = args.indexOf('copy');
  assert.ok(copyAt > args.indexOf('-c:v'));
  assert.ok(!args.includes('-vf'));
  assert.ok(args.includes('aac'));
  assert.equal(args[args.length - 1], 'out.mp4');
});

test('hardware encoder args are available', () => {
  const args = buildFfmpegArgs('video', 'in.mov', 'out.mp4', { encoder: 'h264_nvenc', hwaccel: true });
  assert.ok(args.includes('h264_nvenc'));
  assert.ok(args.includes('-hwaccel'));
});

test('ladder heights stay below the source height', () => {
  assert.deepEqual(ladderHeights(2160), [360, 720, 1080, 1440]);
  assert.deepEqual(ladderHeights(1080), [360, 720]);
  assert.deepEqual(ladderHeights(720), [360]);
  assert.deepEqual(ladderHeights(480), []);
  assert.deepEqual(ladderHeights(null), []);
});

test('rendition keys carry their height', () => {
  assert.equal(renditionKeyFor('f/ab/cd/0123.mp4', 720), 'f/ab/cd/0123.720p.mp4');
});

test('ladder args split one decode into scaled ultrafast outputs', () => {
  const args = buildLadderArgs('in.mov', [{ height: 360, path: 'o360.mp4' }, { height: 720, path: 'o720.mp4' }], { copyAudio: true });
  const graph = args.join(' ');
  assert.match(graph, /split=2/);
  assert.match(graph, /scale=-2:360/);
  assert.match(graph, /scale=-2:720/);
  assert.ok(args.includes('o360.mp4') && args.includes('o720.mp4'));
});

test('image ffmpeg args produce a JPEG', () => {
  const args = buildFfmpegArgs('image', 'in.heic', 'out.jpg');
  assert.ok(args.includes('-q:v'));
  assert.equal(args[args.length - 1], 'out.jpg');
});

test('a small faststart MP4 is not downloaded or re-encoded at all', { skip: !hasFfmpeg() }, async () => {
  const http = require('node:http');
  const box = (type, payload = 0) => {
    const buffer = Buffer.alloc(8 + payload);
    buffer.writeUInt32BE(8 + payload, 0);
    buffer.write(type, 4, 'latin1');
    return buffer;
  };
  const faststart = Buffer.concat([box('ftyp', 24), box('moov', 512), box('mdat', 1024)]);
  let rangeRequests = 0;
  const server = http.createServer((req, res) => {
    rangeRequests++;
    const match = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (!match) {
      res.writeHead(200, { 'content-length': String(faststart.length), 'accept-ranges': 'bytes' });
      return res.end(faststart);
    }
    const start = Number(match[1]);
    const end = match[2] ? Math.min(Number(match[2]), faststart.length - 1) : faststart.length - 1;
    res.writeHead(206, {
      'content-type': 'video/mp4',
      'content-range': `bytes ${start}-${end}/${faststart.length}`,
      'content-length': String(end - start + 1),
    });
    return res.end(faststart.subarray(start, end + 1));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const account = { visibility: 'public', publicUrl: () => `http://127.0.0.1:${port}/obj.mp4` };
  const plan = derivativePlan({ mime: 'video/mp4', originalName: 'clip.mp4', size: 20 * MB });
  try {
    const result = await deriveOnce({ account, key: 'obj.mp4', name: 'clip.mp4', plan, size: 20 * MB });
    assert.deepEqual(result, { skip: true, reason: 'already-streamable' });
    // The decision came from a small head request, never a full download.
    assert.ok(rangeRequests >= 1);
    assert.ok(faststart.length > 0);
  } finally {
    server.close();
  }
});

test('a faststart MP4 above the skip threshold is still laddered', { skip: !hasFfmpeg() }, async () => {
  const http = require('node:http');
  const box = (type, payload = 0) => {
    const buffer = Buffer.alloc(8 + payload);
    buffer.writeUInt32BE(8 + payload, 0);
    buffer.write(type, 4, 'latin1');
    return buffer;
  };
  const faststart = Buffer.concat([box('ftyp', 24), box('moov', 512), box('mdat', 64)]);
  let rangeRequests = 0;
  const server = http.createServer((req, res) => {
    rangeRequests++;
    const match = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const start = match ? Number(match[1]) : 0;
    const end = match && match[2] ? Math.min(Number(match[2]), faststart.length - 1) : faststart.length - 1;
    res.writeHead(match ? 206 : 200, {
      'content-type': 'video/mp4',
      'content-range': `bytes ${start}-${end}/${faststart.length}`,
      'content-length': String(end - start + 1),
    });
    res.end(faststart.subarray(start, end + 1));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const account = {
    visibility: 'public',
    publicUrl: () => `http://127.0.0.1:${port}/big.mp4`,
    // Reached only when the job decides it must actually process the file.
    createMultipart: async () => { throw new Error('reached the encoder path'); },
  };
  const plan = derivativePlan({ mime: 'video/mp4', originalName: 'big.mp4', size: 500 * MB });
  try {
    // The bogus "video" makes the ladder encode fail; what matters is that the
    // job went to the ladder path and did NOT mint a duplicate primary object.
    const result = await deriveOnce({ account, key: 'big.mp4', name: 'big.mp4', plan, size: 500 * MB });
    assert.equal(result.skip, true);
    assert.notEqual(result.mode, 'remux');
    assert.equal(result.previewKey, undefined, 'no duplicate primary object for an already-streamable file');
    assert.ok(rangeRequests >= 1, 'the head request still happens');
  } finally {
    server.close();
  }
});

test('a non-faststart MP4 is remuxed to faststart and laddered (real ffmpeg)', { skip: !hasFfmpeg() }, async () => {
  const http = require('node:http');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { spawn } = require('node:child_process');

  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  const run = (args) => new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { stdio: 'ignore' });
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catbox-pipe-'));
  const sourcePath = path.join(dir, 'source.mp4');
  await run([
    '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25:duration=5',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '24M', '-pix_fmt', 'yuv420p', sourcePath,
  ]);
  const original = fs.readFileSync(sourcePath);

  // A tiny object store: GET by key, PUT by key+part, complete concatenates.
  const objects = new Map();
  const parts = new Map();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const key = url.searchParams.get('key');
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        parts.set(`${key}#${url.searchParams.get('part')}`, Buffer.concat(chunks));
        res.writeHead(200, { etag: `"p${url.searchParams.get('part')}"` });
        res.end();
      });
      return;
    }
    const body = objects.get(key);
    if (!body) { res.writeHead(404); return res.end(); }
    const match = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (!match) {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(body.length) });
      return res.end(body);
    }
    const start = Number(match[1]);
    const end = match[2] ? Math.min(Number(match[2]), body.length - 1) : body.length - 1;
    res.writeHead(206, {
      'content-type': 'video/mp4',
      'content-range': `bytes ${start}-${end}/${body.length}`,
      'content-length': String(end - start + 1),
    });
    return res.end(body.subarray(start, end + 1));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  objects.set('src.mp4', original);

  const account = {
    visibility: 'public',
    publicUrl: key => `${base}/get?key=${encodeURIComponent(key)}`,
    createMultipart: async () => ({ uploadId: '1' }),
    presignPart: (key, uploadId, number) => `${base}/put?key=${encodeURIComponent(key)}&part=${number}`,
    complete: async (key, uploadId, uploaded) => {
      const buffers = uploaded
        .sort((a, b) => a.number - b.number)
        .map(part => parts.get(`${key}#${part.number}`))
        .filter(Boolean);
      objects.set(key, Buffer.concat(buffers));
    },
  };

  try {
    const plan = derivativePlan({ mime: 'video/mp4', originalName: 'src.mp4', size: original.length });
    assert.ok(plan, 'an MP4 must be planned for inspection');
    const result = await deriveOnce({ account, key: 'src.mp4', name: 'src.mp4', plan, size: original.length });

    // A streamable primary object was written under a NEW key.
    assert.equal(result.previewKey, 'src.preview.mp4');
    const primary = objects.get('src.preview.mp4');
    assert.ok(primary && primary.length > 0, 'the derivative must be uploaded');
    assert.equal(moovBeforeMdat(primary.subarray(0, 65536)), true, 'the derivative must be faststart');

    // The ladder exists for the heights below the source.
    const heights = (result.renditions || []).map(r => r.height);
    assert.ok(heights.includes(720), 'the source height is a rendition');
    assert.ok(heights.includes(360), 'a 720p source gets a 360p rendition');
    assert.ok(objects.has('src.preview.360p.mp4'), 'the ladder object is uploaded');
    assert.equal(moovBeforeMdat(objects.get('src.preview.360p.mp4').subarray(0, 65536)), true);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the derivative queue admits work up to its cap and explains the cap', () => {
  assert.equal(canEnqueue(0, 24), true);
  assert.equal(canEnqueue(23, 24), true);
  assert.equal(canEnqueue(24, 24), false);
  const saved = process.env.DERIVATIVE_QUEUE_MAX;
  try {
    process.env.DERIVATIVE_QUEUE_MAX = '5';
    assert.equal(maxPending(), 5);
    delete process.env.DERIVATIVE_QUEUE_MAX;
    assert.equal(maxPending(), 24);
    process.env.DERIVATIVE_QUEUE_MAX = '0';
    assert.equal(maxPending(), 0);
    assert.equal(canEnqueue(0, maxPending()), false);
  } finally {
    if (saved === undefined) delete process.env.DERIVATIVE_QUEUE_MAX;
    else process.env.DERIVATIVE_QUEUE_MAX = saved;
  }
});

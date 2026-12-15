'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  derivativePlan, previewKeyFor, buildFfmpegArgs,
  ladderHeights, renditionKeyFor, buildLadderArgs,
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

test('already-playable formats are not planned', () => {
  assert.equal(derivativePlan({ mime: 'video/mp4', originalName: 'clip.mp4', size: 50 * MB }), null);
  assert.equal(derivativePlan({ mime: 'application/octet-stream', originalName: 'data.bin', size: 50 * MB }), null);
  assert.equal(derivativePlan({ mime: 'image/jpeg', originalName: 'photo.jpg', size: 50 * MB }), null);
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

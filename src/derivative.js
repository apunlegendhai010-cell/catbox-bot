'use strict';

// Derivative transcoding for formats that browsers and Discord clients
// cannot play inline (QuickTime .mov, HEIC/HEIF photos).
//
// The large-upload path sends bytes browser -> bucket, so the server only
// learns a derivative is needed at completion time. This module then, as a
// background job (never blocking the upload response):
//   1. downloads the original object (stall-guarded),
//   2. converts it with ffmpeg — remux-only when the video is already
//      H.264 (bitstream copy, audio transcoded only if needed), otherwise
//      hardware encode when available, else quality software encode,
//   3. uploads the derivative next to the original in the same bucket,
//   4. reports back so the caller can mark the row ready.
// Serving prefers the derivative once ready; the original object is kept
// untouched (reachable with ?original=1). Any failure leaves the original
// serving exactly as before. Every stage has a timeout so one bad file can
// never wedge the (sequential) queue.

const { spawn } = require('child_process');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { config } = require('./config');
const {
  planCompression, acceptResult, ladderHeightsFor, bitrateForHeight,
} = require('./compressPlan');

const MINUTE = 60 * 1000;

// A plain <video> can only start playing once the browser has the `moov` atom.
// When an upload puts it at the end of the file, the browser must pull the whole
// object first — which is indistinguishable from "it never starts". So an MP4
// gets the same treatment QuickTime files always got: inspect it, remux to
// faststart, and build the ladder. Small MP4s are left alone (a 2 MiB clip
// cannot buffer).
const MP4_PLAN_MIN_BYTES = 8 * 1024 * 1024;

// Containers/codecs that must be normalised to MP4 before they are served.
// Sources: MDN "Web video codec guide" — H.264 in MP4 is the only combination
// every browser, phone and desktop player decodes; VP9/AV1 are conditional
// (Safari needs hardware or 17.4+) and HEVC/MPEG-2/VC-1 are not web formats.
const NOT_PLAYABLE_VIDEO = /^(mkv|avi|wmv|asf|flv|f4v|mpg|mpeg|mpe|m2v|ts|mts|m2ts|vob|ogv|webm|3gp|3g2|divx|rmvb?)$/;

// Above this size a faststart MP4 is still laddered: it is probably long or
// high-bitrate, and that is exactly the file that stalls on a phone.
const FASTSTART_SKIP_BYTES = 120 * 1024 * 1024;

// A conversion is only worth doing while it finishes in minutes. Above this the
// runner would spend an hour decoding and the queue behind it would stall, so
// the original is served instead (it still plays in Chrome and in VLC).
const MAX_CONVERT_BYTES = Number(process.env.DERIVATIVE_MAX_SOURCE_BYTES) > 0
  ? Number(process.env.DERIVATIVE_MAX_SOURCE_BYTES)
  : 1536 * 1024 * 1024;

function derivativePlan({ mime, originalName, size, expiresAt } = {}) {
  if (!config.large.derivativesEnabled) return null;
  if (!Number.isFinite(size) || size <= 0 || size > config.large.derivativeMaxBytes) return null;
  // Transcoding a file that is about to expire buys nothing.
  if (expiresAt && Number(expiresAt) - Date.now() < 15 * MINUTE) return null;
  const name = String(originalName || '').toLowerCase();
  const type = String(mime || '').toLowerCase();
  const ext = name.includes('.') ? name.split('.').pop() : '';
  if (ext === 'mov' || type === 'video/quicktime') {
    return { kind: 'video', container: 'mov', previewMime: 'video/mp4', previewExt: 'mp4' };
  }
  if (ext === 'mp4' || ext === 'm4v' || type === 'video/mp4' || type === 'video/x-m4v') {
    if (size < MP4_PLAN_MIN_BYTES) return null;
    return { kind: 'video', container: 'mp4', previewMime: 'video/mp4', previewExt: 'mp4' };
  }
  // Everything the browser cannot be relied on to decode becomes MP4/H.264:
  // Matroska, AVI, WMV/ASF, FLV, MPEG program/transport streams, 3GP, Ogg and
  // WebM (VP8/VP9/AV1 play in modern browsers but not in QuickTime, Windows
  // Media Player or older Safari — MP4 is the only format that plays
  // everywhere, which is what this service promises).
  // No size floor here: a 3 MiB .mkv does not play at all, unlike a small MP4.
  if (NOT_PLAYABLE_VIDEO.test(ext) || NOT_PLAYABLE_VIDEO.test(type)) {
    return { kind: 'video', container: 'other', previewMime: 'video/mp4', previewExt: 'mp4' };
  }
  if (ext === 'heic' || ext === 'heif' || type.includes('heic') || type.includes('heif')) {
    return { kind: 'image', previewMime: 'image/jpeg', previewExt: 'jpg' };
  }
  return null;
}

function previewKeyFor(key, plan) {
  const clean = String(key || '');
  if (!/\.[a-z0-9]{1,8}$/i.test(clean)) return `${clean}.${plan.previewExt}`;
  const next = clean.replace(/\.[a-z0-9]{1,8}$/i, `.${plan.previewExt}`);
  // An MP4 source already ends in .mp4: the derivative must be a NEW object,
  // never an overwrite of the bytes the user uploaded.
  return next === clean
    ? clean.replace(/\.[a-z0-9]{1,8}$/i, `.preview.${plan.previewExt}`)
    : next;
}

// Additional ladder renditions below the source height, gated by the
// compression policy: no rungs for short or small sources, and at most two,
// so the ladder cannot multiply storage for a clip that already streams fine.
function ladderHeights(sourceHeight, size, durationSeconds) {
  return ladderHeightsFor({ height: sourceHeight, size: size === undefined ? Infinity : size, durationSeconds });
}

function renditionKeyFor(primaryKey, height) {
  return String(primaryKey).replace(/\.mp4$/i, `.${height}p.mp4`);
}

// Video bitrate ceiling per ladder rung (kbit/s). Chosen to match what the
// rung can actually show, so a slow connection streams a small file instead of
// a large one scaled down.
const RUNG_MAX_KBPS = { 360: 900, 480: 1400, 720: 2800, 1080: 5500, 1440: 9000, 2160: 18000 };

// One ffmpeg invocation, one decode, N scaled encodes (split filter).
function buildLadderArgs(input, outputs, opts = {}) {
  const { copyAudio = false, tonemap = false, fps } = opts;
  const splits = outputs.map((_, i) => `[f${i}]`).join('');
  const prefix = tonemap ? 'tonemap=tonemap=mobius:desat=0,' : '';
  const filters = outputs
    .map((out, i) => `[f${i}]${prefix}scale=-2:${out.height}:flags=lanczos,setsar=1[v${i}]`)
    .join(';');
  const args = ['-y', '-i', input, '-filter_complex', `[0:v]split=${outputs.length}${splits};${filters}`];
  outputs.forEach((out, i) => {
    const crf = out.height <= 480 ? '22' : out.height <= 720 ? '20' : '19';
    // medium for rungs too: superfast roughly doubles the size of the rung it
    // produces, and a rung exists to be small.
    const preset = 'medium';
    args.push('-map', `[v${i}]`, '-map', '0:a:0?', '-c:v', 'libx264', '-preset', preset, '-crf', crf, '-profile:v', 'high');
    // CRF alone lets a noisy source produce a 1080p rung bigger than its 4K
    // parent. A ceiling per rung keeps the ladder meaningful on slow links.
    const cap = bitrateForHeight(out.height);
    if (cap) args.push('-maxrate', `${cap}k`, '-bufsize', `${cap * 2}k`);
    appendGop(args, fps);
    if (copyAudio) args.push('-c:a', 'copy');
    else {
      args.push('-c:a', 'aac', '-ar', '48000', '-b:a', `${(opts.audio && opts.audio.bitrateKbps) || 96}k`);
      if (opts.audio && opts.audio.channels) args.push('-ac', String(opts.audio.channels));
    }
    if (tonemap) args.push('-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv');
    args.push('-tag:v', 'avc1', '-pix_fmt', 'yuv420p', '-sn', '-dn', '-movflags', '+faststart', out.path);
  });
  return args;
}

const HW_ENCODERS = ['h264_nvenc', 'h264_qsv', 'h264_amf'];

function buildFfmpegArgs(kind, input, output, {
  encoder = 'libx264', hwaccel = false, copyAudio = false,
  preset = 'medium', crf = '20', tonemap = false, fps, maxrateKbps = null, audio = null,
} = {}) {
  if (kind === 'image') return ['-y', '-i', input, '-q:v', '3', output];
  const args = [];
  if (hwaccel) args.push('-hwaccel', 'd3d11va');
  args.push('-y', '-i', input);
  if (encoder === 'remux') {
    // Bitstream copy: no decode/encode at all, just a container change.
    args.push('-c:v', 'copy');
  } else if (encoder === 'libx264') {
    // Software path: lanczos downscale, optional HDR->SDR tonemap, High
    // Profile + CABAC (both lost under ultrafast) for quality/compat.
    const chain = [];
    if (tonemap) chain.push('tonemap=tonemap=mobius:desat=0');
    // Both dimensions must end up even: yuv420p 4:2:0 cannot store an odd
    // width or height, and ffmpeg fails hard when it happens.
    chain.push("scale='trunc(min(3840,iw)/2)*2':'trunc(min(2160,ih)/2)*2':flags=lanczos", 'setsar=1', 'format=yuv420p');
    args.push('-vf', chain.join(','), '-c:v', 'libx264', '-preset', preset, '-crf', crf, '-profile:v', 'high');
    if (maxrateKbps) args.push('-maxrate', `${maxrateKbps}k`, '-bufsize', `${maxrateKbps * 2}k`);
    appendGop(args, fps);
  } else {
    args.push('-vf', "scale='trunc(min(3840,iw)/2)*2':'trunc(min(2160,ih)/2)*2':flags=lanczos,setsar=1,format=yuv420p");
    if (encoder === 'h264_nvenc') {
      args.push('-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', '-cq', '19', '-profile:v', 'high', '-pix_fmt', 'yuv420p');
    } else if (encoder === 'h264_qsv') {
      args.push('-c:v', 'h264_qsv', '-preset', 'veryfast', '-global_quality', '20', '-profile:v', 'high');
    } else if (encoder === 'h264_amf') {
      args.push('-c:v', 'h264_amf', '-quality', 'speed', '-rc', 'cqp', '-qp', '20', '-profile:v', 'high');
    } else {
      args.push('-c:v', 'libx264', '-preset', preset, '-crf', crf, '-profile:v', 'high');
    }
    if (maxrateKbps) args.push('-maxrate', `${maxrateKbps}k`, '-bufsize', `${maxrateKbps * 2}k`);
    appendGop(args, fps);
  }
  if (copyAudio) args.push('-c:a', 'copy');
  else {
    // AAC-LC 48 kHz: the audio half of "plays everywhere". The bitrate never
    // exceeds what the source already spent (a 64k voice track re-encoded at
    // 160k is 2.5x the bytes for nothing), and mono stays mono.
    args.push('-c:a', 'aac', '-ar', '48000', '-b:a', `${(audio && audio.bitrateKbps) || 128}k`);
    if (audio && audio.channels) args.push('-ac', String(audio.channels));
  }
  if (tonemap && encoder === 'libx264') {
    args.push('-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv');
  }
  appendMp4Tail(args, output);
  return args;
}

// Everything an MP4 needs to be a *universal* file rather than merely valid:
//   avc1    - the sample entry QuickTime/Windows expect for H.264
//   yuv420p - 8-bit 4:2:0; 4:2:2 / 10-bit / 4:4:4 fail in Firefox and Safari
//   +faststart - index before media data, so playback starts immediately
//   -sn -dn - no subtitle/data tracks (MP4 subtitle tracks confuse players and
//             often come from a Matroska source)
// A 2 second GOP keeps seeking snappy (the edge chunk cache hands the player
// 4 MiB pieces; a long GOP makes every seek a decode from the last keyframe).
function appendGop(args, fps) {
  const sourceFps = Number(fps);
  if (!Number.isFinite(sourceFps) || sourceFps <= 0) return;
  const target = Math.min(60, sourceFps);
  if (sourceFps > 60) args.push('-r', String(target));
  args.push('-g', String(Math.max(1, Math.round(target * 2))));
}

function appendMp4Tail(args, output) {
  if (!args.includes('-tag:v')) args.push('-tag:v', 'avc1');
  const copyingVideo = args.includes('copy') && args.includes('-c:v');
  if (!copyingVideo) args.push('-pix_fmt', 'yuv420p');
  args.push(
    '-sn', '-dn',
    '-max_muxing_queue_size', '1024',
    '-movflags', '+faststart',
    output,
  );
}

function ffprobePath() {
  const p = config.large.ffmpegPath;
  return /ffmpeg(\.exe)?$/i.test(p)
    ? p.replace(/ffmpeg(\.exe)?$/i, m => (m.toLowerCase().includes('.exe') ? 'ffprobe.exe' : 'ffprobe'))
    : p;
}

let ffmpegPromise = null;
function hasFfmpeg() {
  if (!ffmpegPromise) {
    ffmpegPromise = new Promise(resolve => {
      const child = spawn(config.large.ffmpegPath, ['-version'], { stdio: 'ignore' });
      child.on('error', () => resolve(false));
      child.on('close', code => resolve(code === 0));
    });
  }
  return ffmpegPromise;
}

let encoderPromise = null;
function detectVideoEncoder() {
  if (!encoderPromise) {
    encoderPromise = new Promise(resolve => {
      const child = spawn(config.large.ffmpegPath, ['-hide_banner', '-encoders'], { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.on('data', d => { out += d; });
      child.on('error', () => resolve('libx264'));
      child.on('close', () => {
        for (const encoder of HW_ENCODERS) {
          if (new RegExp(`^\\s*V\\S*\\s+${encoder}\\b`, 'm').test(out)) { resolve(encoder); return; }
        }
        resolve('libx264');
      });
    });
  }
  return encoderPromise;
}

function probeMedia(input) {
  return new Promise(resolve => {
    const child = spawn(ffprobePath(), [
      '-v', 'error',
      '-show_entries', 'stream=codec_type,codec_name,width,height,avg_frame_rate,bit_rate,channels,profile,pix_fmt,color_space,color_transfer,color_primaries:format=duration,bit_rate',
      '-of', 'json', input,
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(null); }, 60 * 1000);
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const parsed = JSON.parse(out);
        const streams = (parsed.streams || []).map(s => ({
          type: s.codec_type, codec: s.codec_name, width: s.width, height: s.height,
          frameRate: s.avg_frame_rate, colorSpace: s.color_space,
          colorTransfer: s.color_transfer, colorPrimaries: s.color_primaries,
          bitRate: Number(s.bit_rate) || null, channels: Number(s.channels) || null,
          profile: s.profile || null, pixFmt: s.pix_fmt || null,
        }));
        const video = streams.find(s => s.type === 'video');
        let fps = null;
        if (video && video.frameRate) {
          const [num, den] = String(video.frameRate).split('/').map(Number);
          if (num > 0 && den > 0) fps = num / den;
        }
        const transfer = video && video.colorTransfer ? String(video.colorTransfer) : '';
        const space = video && video.colorSpace ? String(video.colorSpace) : '';
        const isHdr = ['smpte2084', 'arib-std-b67', 'bt2020_10', 'bt2020_12'].includes(transfer)
          || space === 'bt2020nc' || space === 'bt2020c';
        const audioStream = streams.find(s => s.type === 'audio');
        resolve({
          videoCodec: video ? video.codec : null,
          videoBitrate: video && video.bitRate ? video.bitRate : null,
          profile: video ? video.profile : null,
          pixFmt: video ? video.pixFmt : null,
          audioBitrate: audioStream && audioStream.bitRate ? audioStream.bitRate : null,
          channels: audioStream && audioStream.channels ? audioStream.channels : null,
          width: video ? video.width : null,
          height: video ? video.height : null,
          fps,
          isHdr,
          duration: parsed.format && Number(parsed.format.duration) || null,
          audioCodecs: streams.filter(s => s.type === 'audio').map(s => s.codec),
        });
      } catch {
        resolve(null);
      }
    });
  });
}

function runFfmpegArgs(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(config.large.ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let tail = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`ffmpeg timed out after ${Math.round(timeoutMs / 1000)}s: ${tail.slice(-300)}`));
    }, timeoutMs);
    child.stderr.on('data', d => {
      tail = (tail + d.toString()).slice(-8192);
    });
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

function attemptBudgetMs(sizeBytes, msPerMb, minMs, maxMs) {
  const mb = (Number(sizeBytes) || 0) / (1024 * 1024);
  return Math.max(minMs, Math.min(maxMs, Math.round(mb * msPerMb)));
}

// Conversion strategy, in order:
//   1. 'remux' from the planner (H.264 that only sits in the wrong container)
//      -> stream-copy the video, transcode audio only if the MP4 cannot carry
//      it. Seconds, lossless, and the result is not bigger than the source.
//   2. Hardware encode (NVENC/QSV/AMF) when the build offers it; failure falls
//      through automatically.
//   3. Software libx264 at the planner's CRF/preset with a bitrate ceiling, so
//      the output can never be larger than the source had room for.
async function transcodeVideo(input, output, sizeBytes, probe, decision) {
  const meta = probe || await probeMedia(input).catch(() => null);
  const plan = decision || planCompression({ probe: meta, size: sizeBytes, container: 'other' });
  const copyAudio = Boolean(meta && meta.audioCodecs.every(c => c === 'aac' || c === 'mp3'));
  if (plan.mode === 'remux') {
    const args = buildFfmpegArgs('video', input, output, { encoder: 'remux', copyAudio, audio: plan.audio });
    await runFfmpegArgs(args, attemptBudgetMs(sizeBytes, 600, 2 * MINUTE, 15 * MINUTE));
    return 'remux';
  }
  const preferred = await detectVideoEncoder();
  const attempts = [];
  if (preferred !== 'libx264') {
    attempts.push({
      label: preferred,
      args: buildFfmpegArgs('video', input, output, {
        encoder: preferred, hwaccel: true, copyAudio, audio: plan.audio,
        maxrateKbps: plan.maxrateKbps, fps: meta && meta.fps,
      }),
      timeoutMs: attemptBudgetMs(sizeBytes, 2000, 5 * MINUTE, 30 * MINUTE),
    });
  }
  attempts.push({
    label: 'libx264',
    args: buildFfmpegArgs('video', input, output, {
      encoder: 'libx264',
      copyAudio,
      audio: plan.audio,
      // medium, not veryfast: at matched quality the fast preset needed 6-55%
      // more bytes, and small sources get slow outright.
      preset: plan.preset,
      crf: String(plan.crf),
      maxrateKbps: plan.maxrateKbps,
      tonemap: plan.tonemap,
      fps: meta && meta.fps,
    }),
    timeoutMs: attemptBudgetMs(sizeBytes, 9000, 5 * MINUTE, 60 * MINUTE),
  });
  let lastErr = null;
  for (const attempt of attempts) {
    try {
      await runFfmpegArgs(attempt.args, attempt.timeoutMs);
      return attempt.label;
    } catch (err) {
      lastErr = err;
      await fsp.rm(output, { force: true }).catch(() => {});
    }
  }
  throw lastErr || new Error('transcode failed');
}

async function download(account, key, dest) {
  // Public buckets download anonymously; header-signed GETs against the HF
  // gateway can stall on the redirect chain, so only private buckets use
  // the signed request. Manual reader loop with a stall watchdog (stream
  // pipeline hung in tests).
  let url;
  let headers = {};
  if (account.visibility === 'public') {
    url = account.publicUrl(key);
  } else {
    const signed = account.signedGetRequest(key);
    url = signed.url;
    headers = signed.headers;
  }
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15 * MINUTE) });
  if (!res.ok || !res.body) throw new Error(`derivative source fetch failed (${res.status})`);
  const ws = fs.createWriteStream(dest);
  const finished = new Promise((resolve, reject) => {
    ws.once('finish', resolve);
    ws.once('error', reject);
  });
  const STALL_MS = 90 * 1000;
  try {
    const reader = res.body.getReader();
    for (;;) {
      let stallTimer = null;
      const stall = new Promise((_, reject) => {
        stallTimer = setTimeout(() => reject(new Error('derivative download stalled')), STALL_MS);
      });
      let chunk;
      try {
        chunk = await Promise.race([reader.read(), stall]);
      } catch (err) {
        reader.cancel().catch(() => {});
        throw err;
      } finally {
        clearTimeout(stallTimer);
      }
      if (chunk.done) break;
      if (!ws.write(chunk.value)) await new Promise(r => ws.once('drain', r));
    }
  } catch (err) {
    ws.destroy();
    await finished.catch(() => {});
    throw err;
  }
  ws.end();
  await finished;
}

async function uploadFile(account, key, mime, localPath) {
  const { size } = await fsp.stat(localPath);
  if (!size) throw new Error('derivative output is empty');
  const uploadId = await account.createMultipart(key, { mime });
  const partSize = config.large.partSize;
  const parts = [];
  const handle = await fsp.open(localPath, 'r');
  try {
    for (let offset = 0, number = 1; offset < size; offset += partSize, number++) {
      const len = Math.min(partSize, size - offset);
      const buf = Buffer.alloc(len);
      await handle.read(buf, 0, len, offset);
      const url = account.presignPart(key, uploadId, number);
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: buf,
        signal: AbortSignal.timeout(10 * MINUTE),
      });
      if (res.status !== 200) throw new Error(`derivative part ${number} failed (${res.status})`);
      parts.push({ number, etag: res.headers.get('etag') });
    }
  } finally {
    await handle.close();
  }
  await account.complete(key, uploadId, parts);
  return size;
}

// Encode the below-source ladder renditions in one decode pass and upload
// them next to the primary derivative. Best-effort: callers keep the primary
// even if the ladder fails.
async function buildAdditionalRenditions({ account, job, input, inputBytes, probe, previewKey, dir, heights, decision }) {
  const rungs = heights || ladderHeights(probe && probe.height);
  if (!rungs.length) return [];
  if (job.stillExists && !(await job.stillExists())) throw new Error('source file no longer exists');
  const copyAudio = Boolean(probe && probe.audioCodecs.every(c => c === 'aac' || c === 'mp3'));
  const outputs = rungs.map(h => ({ height: h, path: path.join(dir, `out-${h}.mp4`) }));
  await runFfmpegArgs(
    buildLadderArgs(input, outputs, {
      copyAudio,
      audio: decision && decision.audio,
      tonemap: Boolean(probe && probe.isHdr),
      fps: probe && probe.fps,
    }),
    attemptBudgetMs(inputBytes, 10000, 5 * MINUTE, 60 * MINUTE),
  );
  const uploaded = [];
  for (const out of outputs) {
    const key = renditionKeyFor(previewKey, out.height);
    const size = await uploadFile(account, key, 'video/mp4', out.path);
    uploaded.push({ height: out.height, key, mime: 'video/mp4', size, url: account.publicUrl(key) });
  }
  return uploaded;
}

// Read the first bytes of the stored object without downloading it.
async function readSourceHead(account, key, length = 64 * 1024) {
  let url;
  let headers = {};
  if (account.visibility === 'public') {
    url = account.publicUrl(key);
  } else {
    const signed = account.signedGetRequest(key);
    url = signed.url;
    headers = signed.headers;
  }
  const res = await fetch(url, {
    // A signed header request is bound to its own Range; never add a second.
    headers: Object.keys(headers).some(n => n.toLowerCase() === 'range')
      ? headers
      : { ...headers, range: `bytes=0-${length - 1}` },
    signal: AbortSignal.timeout(30 * 1000),
  });
  if (!res.ok && res.status !== 206) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  return Buffer.from(await res.arrayBuffer());
}

// Where does `moov` sit relative to `mdat`? That single fact decides whether a
// browser can start playing after the first kilobyte or must fetch the whole
// file first.
//
//   true  - moov before mdat: streams from byte 0
//   false - mdat first: the index is at the end, playback waits for the file
//   null  - not determinable from this window (caller falls back to encoding)
function moovBeforeMdat(buffer) {
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    const size = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    if (type === 'moov') return true;
    if (type === 'mdat' || type === 'moof') return false;
    let boxSize = size;
    let headerSize = 8;
    if (size === 1) {
      if (offset + 16 > buffer.length) return null;
      boxSize = Number(buffer.readBigUInt64BE(offset + 8));
      headerSize = 16;
    }
    if (size === 0) return null; // "to end of file": nothing readable after it
    if (!Number.isFinite(boxSize) || boxSize < headerSize) return null;
    offset += boxSize;
  }
  return null;
}

async function deriveOnce(job) {
  const { account, key, plan } = job;
  if (!(await hasFfmpeg())) {
    const err = new Error('ffmpeg is not available on this server');
    err.code = 'NO_FFMPEG';
    throw err;
  }
  if (plan.container === 'other' && Number(job.size) > MAX_CONVERT_BYTES) {
    // Refuse up front, before spending an hour of CPU on it.
    return { skip: true, reason: 'too-large-to-convert' };
  }
  const previewKey = previewKeyFor(key, plan);
  // A playable MP4 under the skip threshold needs no work at all. Answer that
  // from the first 64 KiB instead of downloading the whole object to find out.
  let faststart = null;
  if (plan.container === 'mp4') {
    const head = await readSourceHead(account, key).catch(() => null);
    faststart = head ? moovBeforeMdat(head) : null;
    const sourceSize = Number(job.size) || 0;
    if (faststart === true && sourceSize > 0 && sourceSize <= FASTSTART_SKIP_BYTES) {
      return { skip: true, reason: 'already-streamable' };
    }
  }
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'catbox-deriv-'));
  try {
    const input = path.join(dir, plan.kind === 'video' ? 'source.mov' : 'source.heic');
    const output = path.join(dir, `out.${plan.previewExt}`);
    await download(account, key, input);
    const { size: inputBytes } = await fsp.stat(input);
    if (job.stillExists && !(await job.stillExists())) throw new Error('source file no longer exists');

    if (plan.kind !== 'video') {
      await runFfmpegArgs(buildFfmpegArgs('image', input, output), attemptBudgetMs(inputBytes, 2000, 2 * MINUTE, 10 * MINUTE));
      const previewSize = await uploadFile(account, previewKey, plan.previewMime, output);
      const renditions = [{ height: null, key: previewKey, mime: plan.previewMime, size: previewSize, url: account.publicUrl(previewKey) }];
      console.log(`[derivative] ${job.name || key} via image`);
      return { previewKey, previewMime: plan.previewMime, previewUrl: account.publicUrl(previewKey), previewSize, renditions, mode: 'image' };
    }

    // One probe decides everything: remux, encode, or nothing at all.
    const probe = await probeMedia(input).catch(() => null);
    const decision = planCompression({
      probe,
      size: inputBytes,
      container: plan.container,
      durationSeconds: probe && probe.duration,
    });
    if ((!probe || !probe.videoCodec) && faststart === true) {
      // Playable already and unanalysable: converting blind could only make it
      // worse. Leave it exactly as uploaded.
      return { skip: true, reason: 'already-streamable' };
    }
    if (decision.mode === 'skip' && plan.container === 'mp4' && faststart !== true) {
      // The bitstream is fine but the index sits at the end: remux moves it for
      // a few seconds of CPU and changes no pixel.
      decision.mode = 'remux';
      decision.reason = 'faststart';
    }
    if (decision.mode === 'skip') {
      // Nothing to convert. A big playable file may still deserve its lower
      // rungs; anything else needs no work at all.
      if (!decision.ladder.length) {
        return { skip: true, reason: decision.reason };
      }
      let renditions = [];
      try {
        renditions = await buildAdditionalRenditions({
          account, job, input, inputBytes, probe, previewKey, dir, heights: decision.ladder, decision,
        });
      } catch (err) {
        console.warn(`[derivative] ladder for ${job.name || key} failed: ${err.message}`);
      }
      if (!renditions.length) return { skip: true, reason: decision.reason };
      renditions.sort((a, b) => (b.height || 0) - (a.height || 0));
      const total = renditions.reduce((sum, r) => sum + (Number(r.size) || 0), 0);
      return { previewKey: null, previewMime: null, previewUrl: null, previewSize: total, renditions, mode: 'ladder-only' };
    }

    const mode = await transcodeVideo(input, output, inputBytes, probe, decision);
    const outputBytes = (await fsp.stat(output)).size;

    // Never replace something that already works with something that is not
    // smaller. In every normal path the source is unplayable (that is why we
    // are here), so this only fires if the policy ever gets it wrong.
    const verdict = acceptResult({
      sourceBytes: inputBytes,
      outputBytes,
      sourcePlayable: decision.playable,
      remuxed: mode === 'remux',
    });
    if (!verdict.accept) {
      console.warn(`[derivative] ${job.name || key} produced no gain (${verdict.reason}: ${outputBytes} vs ${inputBytes} bytes), keeping the original`);
      return { skip: true, reason: verdict.reason };
    }

    const primarySize = await uploadFile(account, previewKey, plan.previewMime, output);
    const renditions = [{
      height: probe && probe.height ? probe.height : null,
      key: previewKey, mime: plan.previewMime, size: primarySize, url: account.publicUrl(previewKey),
    }];
    // A pure container rewrite copies the video bitstream and every audio
    // track, so the "original" is now a second copy of the same streams in a
    // container nothing could play. That is storage for nothing. A remux that
    // had to re-encode the audio keeps the original: those bytes are unique.
    const audioCopied = !probe || !probe.audioCodecs || probe.audioCodecs.length === 0
      || probe.audioCodecs.every(c => c === 'aac' || c === 'mp3');
    const dropOriginal = mode === 'remux' && audioCopied;
    let totalSize = primarySize;
    if (decision.ladder.length) {
      try {
        for (const rendition of await buildAdditionalRenditions({
          account, job, input, inputBytes, probe, previewKey, dir, heights: decision.ladder, decision,
        })) {
          renditions.push(rendition);
          totalSize += rendition.size;
        }
      } catch (err) {
        console.warn(`[derivative] ladder for ${job.name || key} failed: ${err.message}`);
      }
    }
    renditions.sort((a, b) => (b.height || 0) - (a.height || 0));
    console.log(`[derivative] ${job.name || key} via ${mode} (${decision.reason}, crf ${decision.crf || '-'}, ${renditions.length} rendition(s), ${Math.round(outputBytes / 1024)} KiB${dropOriginal ? ', original redundant' : ''})`);
    return {
      previewKey,
      previewMime: plan.previewMime,
      previewUrl: account.publicUrl(previewKey),
      previewSize: totalSize,
      renditions,
      mode,
      dropOriginal,
    };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// Sequential queue: transcoding is CPU-heavy and the runner is also the web
// server, so derivatives run one at a time in the background.
const queue = [];
let pumping = false;

// A burst of bulk uploads must not turn into a multi-day encode backlog. Each
// MP4 job costs a download plus an ffmpeg pass, and this queue is sequential:
// 1000 uploads would be ~17 hours at a minute each. Past this depth an *MP4*
// job is dropped (the file already plays as delivered) and marked skipped.
//
// QuickTime and HEIC jobs are never dropped here: for those the derivative is
// what makes the file playable at all, so they go to the queue regardless.
const DEFAULT_MAX_PENDING = 24;
let droppedForCapacity = 0;

function maxPending() {
  const configured = Number(process.env.DERIVATIVE_QUEUE_MAX);
  return Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_MAX_PENDING;
}

function canEnqueue(pending, max) {
  return pending < max;
}

function queueDepth() {
  return queue.length;
}

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (queue.length) {
      const job = queue.shift();
      try {
        const result = await deriveOnce(job);
        if (result && result.skip) {
          // Terminal, not retryable: without this the boot-time sweep would
          // re-queue the same already-fine file on every session forever.
          console.log(`[derivative] ${job.name || job.key} left as uploaded (${result.reason})`);
          if (job.onSkip) await job.onSkip(result);
        } else if (job.onReady) {
          await job.onReady(result);
        }
      } catch (err) {
        // Missing ffmpeg is an environment gap, not a file failure: leave the
        // row pending so a later session (with ffmpeg) retries it.
        if (err.code !== 'NO_FFMPEG') {
          console.warn(`[derivative] ${job.name || job.key} failed: ${err.message}`);
          try { if (job.onFail) await job.onFail(err); } catch { /* best-effort */ }
        } else {
          console.warn(`[derivative] skipped, ffmpeg unavailable: ${job.name || job.key}`);
        }
      }
    }
  } finally {
    pumping = false;
  }
}

function enqueueDerive(job) {
  const droppable = Boolean(job && job.plan && job.plan.container === 'mp4');
  if (droppable && !canEnqueue(queue.length, maxPending())) {
    droppedForCapacity += 1;
    // Only noisy on the first drop, then every 25th: a burst would otherwise
    // write a thousand identical lines.
    if (droppedForCapacity === 1 || droppedForCapacity % 25 === 0) {
      console.warn(`[derivative] queue full (${queue.length}/${maxPending()}), skipping MP4 work for ${job.name || job.key} (${droppedForCapacity} dropped)`);
    }
    // Terminal, so the boot-time sweep does not retry it: the original bytes
    // are already playable, there is just no ladder for this file.
    if (job.onSkip) {
      Promise.resolve()
        .then(() => job.onSkip({ reason: 'queue-full', dropped: droppedForCapacity }))
        .catch(() => {});
    }
    return false;
  }
  queue.push(job);
  void pump();
  return true;
}

module.exports = {
  derivativePlan, previewKeyFor, buildFfmpegArgs, enqueueDerive, hasFfmpeg,
  probeMedia, detectVideoEncoder, ladderHeights, renditionKeyFor, buildLadderArgs,
  moovBeforeMdat, readSourceHead, MP4_PLAN_MIN_BYTES, FASTSTART_SKIP_BYTES,
  // Exported for the integration test that pins the "no work needed" decision.
  deriveOnce,
  // Queue visibility for /api/metrics and for the capacity rules' tests.
  queueDepth, maxPending, canEnqueue, droppedCount: () => droppedForCapacity,
};

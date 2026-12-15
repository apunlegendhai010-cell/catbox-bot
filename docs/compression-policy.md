# Compression policy: what happens to an uploaded video, and why

Every upload is a trade between three things: it has to **play everywhere**, it
must not **eat storage**, and the conversion must not **lose quality it did not
have to**. This file is the rulebook for those trade-offs. The code lives in
`src/compressPlan.js` (decisions, no I/O) and `src/derivative.js` (ffmpeg).

## The decision, in order

| # | condition | action | bytes added |
|---|---|---|---|
| 1 | MP4 + H.264 8-bit 4:2:0 + AAC/MP3 + index at the front, ≤ 120 MiB | **skip** | 0 |
| 2 | as above but larger, or a source whose rungs are worth having | **ladder only** | 2 rungs, capped |
| 3 | as above but the index is at the end | **remux** | ~0 (same bitstream), original deleted |
| 4 | H.264 8-bit 4:2:0 in any other container (`.mkv`, `.mov`, …) | **remux** | ~0, original deleted |
| 5 | H.264 but the audio is Opus/Vorbis/AC-3/DTS | **remux + audio-only encode** | a few hundred KB |
| 6 | HEVC, VP9, AV1, MPEG-4, VC-1/WMV, MPEG-2, H.264 High 10 / 4:2:2 / 4:4:4 | **encode** | bounded by a bitrate ceiling |
| 7 | anything above 1.5 GiB that still needs to be converted | **left as uploaded** | 0 |

Rules 3 and 4 are the point: a `.mkv` that already contains H.264 costs a
container rewrite and **no quality**, not a re-encode. Before this policy every
non-MP4 file went through a full encode even when a copy would have done.

## The encoder settings, and where the numbers come from

| setting | value | why |
|---|---|---|
| preset | `medium`, `slow` for sources ≤ 64 MiB | measured at matched VMAF 90 on 1080p25: `veryfast` needed **106–155%** of medium's size, `superfast` roughly **2×**. `slow` only reaches 95–98% of medium for 1.4–1.9× the time |
| CRF | 20 (≤720p), 21 (1080p), 22 (≥1440p) | a 4K frame hides artefacts at a CRF that a 480p frame does not; uniform CRF 19 on 2160p is where huge files come from |
| `-maxrate` | source-aware, see below | CRF alone has no ceiling: a noisy source can produce a "compressed" file larger than its input |
| rung caps | 900k / 1400k / 2800k / 5500k / 9000k / 18000k at 360/480/720/1080/1440/2160 | what the rung can actually show |
| audio | copy when AAC/MP3; else AAC at `min(128k, source bitrate)` | re-encoding a 48k voice track at 128k is 2.6× the bytes for nothing |
| channels | downmix to 2 only when the source has more | mono stays mono |
| GOP | 2 s (`-g fps*2`), fps capped at 60 | short GOP = quick seeks through the chunk cache |
| colour | `yuv420p`, `avc1`, `+faststart`, `-sn -dn` | see `video-streaming-cache.md`; 4:2:2 / 10-bit / subtitle tracks are silent killers |

### The bitrate ceiling is the anti-bloat rule

Density is measured as bits per pixel per frame — `video bitrate / (w × h × fps)`
— normalised for resolution (×0.6 at 4K, ×0.8 at 1080p), because the same Mbps
is generous at 720p and starved at 2160p.

- **Below ~0.10–0.12 bpp** the file is already lean. Measured elsewhere: every
  source under ~0.10 bpp *grew* when re-encoded (1.34× to 6.67×), because the
  encoder had to spend more bits than the source already did. So the ceiling
  becomes **1.25 × the source bitrate**: enough to match it, not to bloat.
- **Above it** the source has real headroom, so the ceiling is **min(source
  bitrate, rung bitrate)**: the output can never be bigger than what it replaced.
- **Unknown bitrate** (ffprobe silent, or unprobed): fall back to the rung table
  rather than inventing a number.

## What was measured on this machine

1080p30, 12 s, x264 source at CRF 16 (15.9 MB) and CRF 30 (3.4 MB):

| case | old policy | new policy | change |
|---|---|---|---|
| fat source → MP4 | 10.33 MB, 2.4 s | 8.68 MB, 4.2 s | **−16%** |
| lean source → MP4 | 7.03 MB (2.05× the source) | 6.36 MB | −10% |
| lean VP9 that must be converted | 8.86 MB (**2.73×** the source) | 4.29 MB (1.32×) | **−52%** |
| 2-rung ladder (360p + 720p) | 5.84 MB, 1.9 s | 4.34 MB, 3.1 s | **−26%** |

And the rungs that are no longer built at all: a clip under 32 MiB or under 45 s
gets none, and no source gets more than two.

## Edge cases that are handled explicitly

| case | behaviour |
|---|---|
| 10-bit / 4:2:2 / 4:4:4 H.264 in MP4 | **not** treated as playable: browsers cannot decode it, so it is re-encoded (profile and pix_fmt are both inspected) |
| H.264 + Opus | video is copied, only the audio is rebuilt — a re-encode here would be pure generation loss |
| no audio stream | no audio arguments at all, no silent 128k track |
| mono / 5.1 source | mono stays mono, 5.1 is downmixed to stereo |
| source bitrate unknown | density is `null`, no source-relative ceiling is invented |
| fps unknown, width 0, duration 0 | every one of these returns `null` rather than dividing by zero; the file still converts for compatibility |
| odd frame dimensions | the scale filter forces even width *and* height (`yuv420p` cannot store an odd one) |
| unprobed file that is already faststart | left alone — converting blind can only make it worse |
| output not smaller than a playable source | discarded (`no-gain`) and the original kept |
| output larger than the source, source unplayable | kept: playability outranks size |
| remux of identical size | always accepted; a remux changes no pixel and fixes seeking |
| huge source (> 1.5 GiB) | left as uploaded rather than blocking the queue for an hour |
| HDR (PQ/HLG) | tonemapped to BT.709 before encoding |
| queue under pressure | only work on an **already playable** MP4 may be dropped; a file that cannot play is never dropped |

## The original is deleted when it becomes a duplicate

A pure container rewrite copies the video bitstream **and** every audio track,
so after it succeeds the stored original is a second copy of the same streams in
a container nothing could play. That is storage spent for nothing, and it is
removed:

- **Only for a pure rewrite.** If the audio had to be rebuilt (Opus/Vorbis/
  AC-3/DTS), those bytes exist nowhere else and the original is kept. The rule
  is `mode === 'remux' && every audio codec was copied`.
- **Metadata first.** `original_dropped` is written before the object is
  deleted, so a crash between the two steps leaves a row that already points at
  the preview — never a dead link.
- **Readers follow it.** `?original=1` resolves to the preview when the flag is
  set (and the `Content-Type` follows the preview too, not the old extension),
  the watch page relabels the link "Download", and the boot-time sweep skips
  rows whose original is gone instead of retrying a download that cannot work.
- **A failed delete is not fatal.** The file keeps serving; the duplicate is
  simply still there and the failure is logged.
- **Visible cost saving.** `/api/metrics.derivative.storageEconomy` reports
  `originalsDropped` and `bytesFreed` for the running process.

## Not done yet, on purpose
1. **Content-hash dedup.** Re-uploading the same file stores it twice today. A
   `content_hash` column with reference counting before delete would remove that
   entirely, but delete (user, admin, expiry) has to become refcount-aware first.
2. **AV1 as a second `<source>`.** 30–50% smaller at equal quality, but ~4× the
   encode time, and Safari only decodes it on hardware. The watch page already
   emits multiple sources, so this is a contained change when it becomes worth it.

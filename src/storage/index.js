'use strict';

// Storage facade.
//
// Two byte backends coexist:
//   - Discord for files at or below MAX_FILE_SIZE (the original path)
//   - An S3-compatible bucket (Hugging Face Storage Buckets) for larger files
//
// Callers stay unchanged: they still call upload/resolve/remove. Dispatch is by
// the row's `storage` column, so old Discord rows and new bucket rows can be
// served and deleted side by side with no data migration.

const { config } = require('../config');
const { DiscordStorage } = require('./discord');
const { MockStorage } = require('./mock');
const { HfPool } = require('./pool');

let instance = null;

function createPool() {
  if (!config.large.enabled) return null;
  let usageProvider = null;
  try {
    // Required lazily so storage can be constructed in tests that stub the DB.
    const db = require('../dbAdapter');
    if (typeof db.storageUsage === 'function') usageProvider = () => db.storageUsage();
  } catch { /* no metadata backend yet; usage starts at zero */ }
  return new HfPool(config.large.accounts, { logger: console, usageProvider });
}

// A specific ladder rendition by height (the ?q=720 player selector), or
// null when the row has no such rendition stored.
function renditionFor(row, quality) {
  const wanted = Number(quality);
  if (!wanted || !row || !row.preview_renditions) return null;
  try {
    const list = JSON.parse(row.preview_renditions);
    if (!Array.isArray(list)) return null;
    return list.find(r => Number(r.height) === wanted) || null;
  } catch { return null; }
}

function getStorage() {
  if (instance) return instance;
  const discord = config.discord.transport === 'mock'
    ? new MockStorage()
    : new DiscordStorage(config);
  const hf = createPool();

  instance = {
    discord,
    hf,

    // The Discord path is unchanged: staging file in, message metadata out.
    upload: (...args) => discord.upload(...args),

    // Everything a caller needs to fetch the bytes. Public objects are a plain
    // URL. A private object is either a presigned URL (redirect mode) or a
    // header-signed request the caller must fetch itself (proxy mode).
    async resolveRequest(row, { range, method, original, quality } = {}) {
      const verb = method === 'HEAD' ? 'HEAD' : 'GET';
      if (row && row.storage === 'hf') {
        const account = hf && hf.get(row.account_id);
        if (account && account.visibility === 'private'
          && typeof account.signedGetUrl === 'function') {
          // Private objects can never be served by a stable URL. Proxy mode
          // streams them through this origin; redirect mode hands the browser a
          // signature bound to this exact HTTP method (S3 presigned URLs are not
          // method-agnostic, so a HEAD must be signed as HEAD).
          const rendition = !original ? renditionFor(row, quality) : null;
          const key = rendition
            ? rendition.key
            : (!original && row.preview_status === 'ready' && row.preview_key ? row.preview_key : row.object_key);
          if (config.large.privateDelivery === 'proxy'
            && typeof account.signedGetRequest === 'function') {
            // ttlSeconds: 0 tells callers this result is request-bound and must
            // never be shared between requests.
            return { ...account.signedGetRequest(key, { range, method: verb }), ttlSeconds: 0 };
          }
          return {
            url: account.signedGetUrl(key, {
              expires: config.large.presignTtlSeconds,
              method: verb,
            }),
            headers: null,
            ttlSeconds: 0,
          };
        }
      }
      return { url: await this.resolve(row, { original, quality }), headers: null };
    },

    // A large-path row carries its bucket account and object key. Public
    // buckets resolve to a stable CDN URL; private buckets to a presigned GET.
    // Once a transcoded derivative is ready it is served instead of the
    // original (MP4/JPG plays inline where QuickTime/HEIC does not), unless
    // the caller asks for the original bytes.
    resolve(row, { original, quality } = {}) {
      if (row && row.storage === 'hf') {
        const rendition = !original ? renditionFor(row, quality) : null;
        const usePreview = !original && row.preview_status === 'ready' && row.preview_key;
        const account = hf && hf.get(row.account_id);
        if (!account) {
          // The account may have been retired from config after the upload. The
          // stored CDN URLs still work for public buckets, so keep serving the
          // file instead of breaking every existing link.
          if (rendition && rendition.url) return rendition.url;
          if (usePreview && row.preview_url) return row.preview_url;
          if (row.cdn_url) return row.cdn_url;
          throw new Error(`Unknown storage account for ${row.name}`);
        }
        if (account.visibility === 'private' && typeof account.signedGetUrl === 'function') {
          // Private buckets are not anonymously readable, so every request
          // gets a fresh short-lived signature. Flipping a bucket from public
          // to private therefore takes effect immediately, with no backfill.
          const key = rendition ? rendition.key : (usePreview ? row.preview_key : row.object_key);
          return account.signedGetUrl(key, {
            expires: config.large.presignTtlSeconds,
          });
        }
        if (rendition) return rendition.url || account.publicUrl(rendition.key);
        if (usePreview) return row.preview_url || account.publicUrl(row.preview_key);
        // Public buckets keep the stable, cacheable URL stored at upload time.
        return row.cdn_url || account.publicUrl(row.object_key);
      }
      return discord.resolve(row);
    },

    async remove(row) {
      if (row && row.storage === 'hf') {
        await hf.removeObject(row.account_id, row.object_key, row.size);
        if (row.preview_key) {
          // Derivative bytes count toward pool usage like originals; a failure
          // here must not block deleting the original or its metadata row.
          try { await hf.removeObject(row.account_id, row.preview_key, Number(row.preview_size) || 0); } catch { /* best-effort */ }
        }
        return;
      }
      return discord.remove(row);
    },

    stats() {
      return {
        transport: config.discord.transport,
        discord: typeof discord.stats === 'function' ? discord.stats() : null,
        large: hf ? hf.stats() : null,
      };
    },

    // Test-only mock CDN lookup; real backends do not expose stored bytes.
    get(id) {
      return typeof discord.get === 'function' ? discord.get(id) : null;
    },

    hfPool() {
      return hf;
    },
  };
  return instance;
}

module.exports = { getStorage };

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
    async resolveRequest(row, { range, method } = {}) {
      const verb = method === 'HEAD' ? 'HEAD' : 'GET';
      if (row && row.storage === 'hf') {
        const account = hf && hf.get(row.account_id);
        if (account && account.visibility === 'private'
          && typeof account.signedGetUrl === 'function') {
          // Private objects can never be served by a stable URL. Proxy mode
          // streams them through this origin; redirect mode hands the browser a
          // signature bound to this exact HTTP method (S3 presigned URLs are not
          // method-agnostic, so a HEAD must be signed as HEAD).
          if (config.large.privateDelivery === 'proxy'
            && typeof account.signedGetRequest === 'function') {
            return account.signedGetRequest(row.object_key, { range, method: verb });
          }
          return {
            url: account.signedGetUrl(row.object_key, {
              expires: config.large.presignTtlSeconds,
              method: verb,
            }),
            headers: null,
          };
        }
      }
      return { url: await this.resolve(row), headers: null };
    },

    // A large-path row carries its bucket account and object key. Public
    // buckets resolve to a stable CDN URL; private buckets to a presigned GET.
    resolve(row) {
      if (row && row.storage === 'hf') {
        const account = hf && hf.get(row.account_id);
        if (!account) {
          // The account may have been retired from config after the upload. The
          // stored CDN URL still works for public buckets, so keep serving the
          // file instead of breaking every existing link.
          if (row.cdn_url) return row.cdn_url;
          throw new Error(`Unknown storage account for ${row.name}`);
        }
        if (account.visibility === 'private' && typeof account.signedGetUrl === 'function') {
          // Private buckets are not anonymously readable, so every request
          // gets a fresh short-lived signature. Flipping a bucket from public
          // to private therefore takes effect immediately, with no backfill.
          return account.signedGetUrl(row.object_key, {
            expires: config.large.presignTtlSeconds,
          });
        }
        // Public buckets keep the stable, cacheable URL stored at upload time.
        return row.cdn_url || account.publicUrl(row.object_key);
      }
      return discord.resolve(row);
    },

    async remove(row) {
      if (row && row.storage === 'hf') {
        await hf.removeObject(row.account_id, row.object_key, row.size);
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

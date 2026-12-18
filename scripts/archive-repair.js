'use strict';

// Repair: drop archive parts that cannot be addressed any more, so the blob is
// re-uploaded instead of staying "verified" and unrestorable.
//
// The case this exists for: a part recorded without an access hash. The message is
// fine in Telegram, but a fresh process cannot build an inputPeer for it, so every
// restore fails with CHANNEL_INVALID. Re-uploading is cheap and certain; guessing
// an access hash is neither.
//
// Usage: node scripts/archive-repair.js [--dry-run] [--limit 50]

const { formatBytes } = require('../src/archive/inventory');

function parseArgs(argv) {
  const args = { dryRun: false, limit: 50 };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i] === '--limit') args.limit = Math.max(1, parseInt(argv[++i], 10) || 50);
    else if (argv[i] === '--help' || argv[i] === '-h') args.help = true;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/archive-repair.js [--dry-run] [--limit 50]');
    return;
  }

  const db = require('../src/dbAdapter');
  const blobs = await db.archiveVerifiedBlobs(args.limit);
  let repaired = 0;
  let bytes = 0;

  for (const row of blobs) {
    const parts = await db.archivePartsFor(row.blob_id);
    const unaddressable = parts.filter(part => !part.access_hash);
    if (!unaddressable.length) continue;
    console.log(
      `${args.dryRun ? 'would repair' : 'repairing'} ${String(row.blob_id).slice(0, 12)}…  ` +
      `${formatBytes(row.size)}  ${unaddressable.length}/${parts.length} part(s) without an access hash`
    );
    if (args.dryRun) continue;
    // Order matters: drop the parts first, then the state. A crash in between
    // leaves a "pending" blob with no parts, which the uploader handles; the
    // reverse would leave a "verified" blob with unusable parts.
    await db.archiveDeleteParts(row.blob_id);
    await db.archiveSetBlobState(row.blob_id, 'pending', { parts: 0, last_error: 'repaired: parts had no access hash' });
    repaired += 1;
    bytes += Number(row.size) || 0;
  }

  if (!repaired && !args.dryRun) {
    console.log('nothing to repair');
    return;
  }
  console.log(`\n${args.dryRun ? 'would re-upload' : 'queued for re-upload'}: ${repaired} blob(s), ${formatBytes(bytes)}`);
}

main().catch(error => {
  console.error(`repair failed: ${error.message}`);
  process.exitCode = 1;
});

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { promisify } from "node:util";
import { extractDriveFolderId } from "../../services/supabaseBackupService.js";

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);
const APP_ROOT = path.resolve(process.cwd());

export const name = "cat151-stage2-backups-drive-vault-retention";

export async function run() {
  // 1. extractDriveFolderId accepts empty, Drive URL, and raw ID, and rejects malformed inputs
  assert.equal(extractDriveFolderId(""), "");
  assert.equal(extractDriveFolderId("   "), "");
  assert.equal(
    extractDriveFolderId("https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz?usp=sharing"),
    "1AbCdEfGhIjKlMnOpQrStUvWxYz"
  );
  assert.equal(
    extractDriveFolderId("https://drive.google.com/drive/u/0/folders/1ZzYyXxWwVvUuTtSsRrQq"),
    "1ZzYyXxWwVvUuTtSsRrQq"
  );
  assert.equal(
    extractDriveFolderId("https://drive.google.com/open?id=1AbCdEfGhIjKlMnOpQrSt"),
    "1AbCdEfGhIjKlMnOpQrSt"
  );
  assert.equal(extractDriveFolderId("1AbCdEfGhIjKlMnOpQrStUvWxYz"), "1AbCdEfGhIjKlMnOpQrStUvWxYz");
  assert.throws(() => extractDriveFolderId("bad"), /Invalid Google Drive folder/);
  assert.throws(() => extractDriveFolderId("https://evil.example/../../etc"), /Invalid Google Drive folder/);

  // 2. Async GZIP round-trip preserves JSON fidelity and enforces maxOutputLength
  const sample = JSON.stringify({ formatVersion: 2, snapshotKind: "control_plane", ok: true, count: 42 });
  const gz = await gzipAsync(Buffer.from(sample, "utf8"), { level: zlib.constants.Z_BEST_SPEED });
  const out = (await gunzipAsync(gz, { maxOutputLength: 1024 * 1024 })).toString("utf8");
  assert.deepEqual(JSON.parse(out), { formatVersion: 2, snapshotKind: "control_plane", ok: true, count: 42 });

  // 3. Verify supabaseBackupService uses async gzip/gunzip, control-plane snapshot, Drive mirror, and rollback
  const backupSrc = fs.readFileSync(path.join(APP_ROOT, "services/supabaseBackupService.js"), "utf8");
  assert.ok(!backupSrc.includes("zlib.gzipSync("), "supabaseBackupService must not use synchronous gzipSync");
  assert.ok(!backupSrc.includes("zlib.gunzipSync("), "supabaseBackupService must not use synchronous gunzipSync");
  assert.ok(backupSrc.includes("createControlPlaneSnapshot"), "Must export createControlPlaneSnapshot");
  assert.ok(backupSrc.includes("BACKUP_INDEX_CONFIG_KEY"), "Must exclude backup index from control-plane snapshot");
  assert.ok(backupSrc.includes("mirrorSnapshotToDriveVault_"), "Must mirror backups to locked Google Drive vault");
  assert.ok(backupSrc.includes("deleteMirroredDriveSnapshot_"), "Must delete mirrored Drive files on retention prune");
  assert.ok(backupSrc.includes("trashed: true"), "Must move expired Shared Drive backups to Trash for Content manager compatibility");
  assert.ok(backupSrc.includes("auto_pre_write"), "Must include auto_pre_write in prunable trigger types");
  assert.ok(backupSrc.includes("control_plane_auto"), "Must include control_plane_auto in prunable trigger types");
  assert.ok(backupSrc.includes("auto-rollback"), "restoreClientSnapshot must auto-rollback from preRestoreSnapshot on error");

  // 4. Verify demoClientRefreshService tags automated pre-write snapshots as auto_pre_write (not manual)
  const demoSrc = fs.readFileSync(path.join(APP_ROOT, "services/demoClients/demoClientRefreshService.js"), "utf8");
  assert.ok(demoSrc.includes('triggerType: "auto_pre_write"'), "demoClientRefreshService must tag pre-write snapshots as auto_pre_write");
  assert.ok(demoSrc.includes("Clean demo baseline"), "demoClientRefreshService must retain manual baseline snapshot");

  // 5. Verify cron.js prunes ai_usage_logs older than 365 days
  const cronSrc = fs.readFileSync(path.join(APP_ROOT, "pages/api/cron.js"), "utf8");
  assert.ok(cronSrc.includes('.from("ai_usage_logs")'), "cron.js must prune ai_usage_logs");
  assert.ok(cronSrc.includes("365 * 86400000"), "cron.js must use 365-day retention for ai_usage_logs");
  assert.ok(cronSrc.includes("prunedAiUsageLogs"), "cron.js must record prunedAiUsageLogs telemetry");

  return { passed: true, checks: 5 };
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("cat151-stage2-backups-drive-vault-retention.test.mjs")) {
  run()
    .then((res) => {
      console.log(`PASS ${name}:`, JSON.stringify(res));
    })
    .catch((err) => {
      console.error(`FAIL ${name}:`, err);
      process.exit(1);
    });
}

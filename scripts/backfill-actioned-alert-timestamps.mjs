/**
 * ============================================================================
 * BACKFILL ACTIONED ALERT TIMESTAMPS & DUPLICATE SIBLINGS
 * ============================================================================
 * Restores true original resolution/acknowledgment timestamps (and marks old
 * row-shifted duplicate siblings as "superseded") on historical alert_memory
 * rows whose last_seen was bumped by sweeps or fingerprint migrations.
 *
 * Strictly `--dry-run` by default (ZERO database writes).
 * Pass `--apply` explicitly to persist updates to Supabase.
 *
 * Usage:
 *   node scripts/backfill-actioned-alert-timestamps.mjs
 *   node scripts/backfill-actioned-alert-timestamps.mjs --apply
 * ============================================================================
 */

import fs from "fs";
import path from "path";
import { createClient } from "@supabase/supabase-js";

const APPLY = process.argv.includes("--apply");
const PAGE_SIZE = 1000;
const POST_ACTIONED_META_CUTOFF_ISO = "2026-12-13T23:15:00Z";

const TASK_RESOLVED_ACTIONS = new Set(["Task Resolved", "Tasks Resolved (Bulk)"]);
const ACCEPTED_ACTIONS = new Set([
  "Proactive Alert Acknowledged",
  "Proactive Alerts Acknowledged",
  "Proactive Alert Resolved",
  "Alert Option Accepted",
  "Flag Resolved",
  "Flags Resolved",
]);
const ALL_RESOLUTION_ACTIONS = [...TASK_RESOLVED_ACTIONS, ...ACCEPTED_ACTIONS];

function loadEnvLocalIfNeeded() {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) return;
  const candidates = [
    path.join(process.cwd(), ".env.local"),
    path.join(process.cwd(), "pulse-management-system", ".env.local"),
  ];
  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) process.env[key] = val;
    }
  }
}

function parseSnapshot(raw) {
  if (!raw) return {};
  if (typeof raw === "object") return { ...raw };
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function parseMs(iso) {
  if (!iso) return NaN;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : NaN;
}

async function fetchPaginated(buildQuery) {
  const rows = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await buildQuery().range(from, from + PAGE_SIZE - 1);
    if (error) {
      throw new Error(error.message || "Supabase paginated query failed");
    }
    if (!Array.isArray(data) || data.length === 0) break;
    rows.push(...data);
    if (data.length < PAGE_SIZE) break;
  }
  return rows;
}

function findMatchingActivityLog(groupRows, logs, status) {
  const isTask = status === "task_resolved";
  const allowedActions = isTask ? TASK_RESOLVED_ACTIONS : ACCEPTED_ACTIONS;
  const clientLower = String(groupRows[0]?.client_name || "").trim().toLowerCase();
  const groupHashes = new Set(groupRows.map((r) => r.fingerprint_hash).filter(Boolean));
  const groupAlertKeys = new Set(
    groupRows.flatMap((r) => [r.snap.alertKey, r.snap.proactiveAlertKey, r.snap.legacyAlertKey].filter(Boolean))
  );
  const groupRawRefs = new Set(
    groupRows
      .filter((r) => r.alert_type === "part_paid_balance")
      .map((r) => String(r.snap.rawRef || "").trim())
      .filter(Boolean)
  );

  const matched = [];
  for (const act of logs) {
    if (!allowedActions.has(act.action)) continue;
    const actClientLower = String(act.client_name || "").trim().toLowerCase();
    const details = act.details && typeof act.details === "object" ? act.details : {};
    const detailClientLower = String(details.clientName || "").trim().toLowerCase();
    if (actClientLower && actClientLower !== "multiple clients" && actClientLower !== clientLower) continue;
    if (!actClientLower || actClientLower === "multiple clients") {
      if (detailClientLower && detailClientLower !== clientLower) continue;
    }

    const fp = String(details.fingerprintHash || "").trim();
    const bulkHashes = Array.isArray(details.hashes) ? details.hashes.map((h) => String(h || "").trim()) : [];
    const aKey = String(details.alertKey || "").trim();

    let isMatch = false;
    if (fp && groupHashes.has(fp)) isMatch = true;
    else if (bulkHashes.some((h) => groupHashes.has(h))) isMatch = true;
    else if (aKey && groupAlertKeys.has(aKey)) isMatch = true;
    else if (
      groupRawRefs.size > 0 &&
      aKey &&
      aKey.toLowerCase().startsWith(`part_paid_balance|${clientLower}|`) &&
      [...groupRawRefs].some((rawRef) => aKey.endsWith(`|${rawRef}`))
    ) {
      isMatch = true;
    }

    if (isMatch) matched.push(act);
  }

  if (matched.length === 0) return null;
  matched.sort((a, b) => (parseMs(a.logged_at) || 0) - (parseMs(b.logged_at) || 0));
  return matched[0];
}

async function main() {
  loadEnvLocalIfNeeded();
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in environment or .env.local");
  }

  const sb = createClient(url, key, { auth: { persistSession: false } });

  console.log(`=== Actioned Alerts Timestamp Backfill (${APPLY ? "APPLY MODE" : "DRY RUN — no database changes written"}) ===\n`);

  const [memoryRows, activityLogs] = await Promise.all([
    fetchPaginated(() =>
      sb
        .from("alert_memory")
        .select(
          "id, fingerprint_hash, alert_type, client_name, alert_summary, status, ignore_reason, first_seen, last_seen, last_rechecked, data_snapshot, created_at"
        )
        .in("status", ["task_resolved", "accepted"])
        .order("id", { ascending: true })
    ),
    fetchPaginated(() =>
      sb
        .from("activity_logs")
        .select("id, logged_at, source, category, action, user_email, client_name, summary, details")
        .in("action", ALL_RESOLUTION_ACTIONS)
        .order("logged_at", { ascending: false })
        .order("id", { ascending: false })
    ),
  ]);

  const candidates = [];
  for (const row of memoryRows) {
    const snap = parseSnapshot(row.data_snapshot);
    if (row.status === "task_resolved") {
      if (!snap.autoResolvedReason && !snap.actionedAt && !snap.resolvedAt) {
        candidates.push({ ...row, snap });
      }
    } else if (row.status === "accepted") {
      if (snap.actionedAt || snap.resolvedAt) continue;
      if (row.alert_type === "part_paid_balance" || String(row.last_seen || "") > POST_ACTIONED_META_CUTOFF_ISO) {
        candidates.push({ ...row, snap });
      }
    }
  }

  // Group candidates by (client_name, alert_type, legacyAlertKey, status) when legacyAlertKey exists
  const groups = new Map();
  for (const row of candidates) {
    const legacyKey = String(row.snap.legacyAlertKey || "").trim();
    const groupKey = legacyKey
      ? `${row.client_name}::${row.alert_type}::${legacyKey}::${row.status}`
      : `unique::${row.fingerprint_hash}`;
    if (!groups.has(groupKey)) groups.set(groupKey, []);
    groups.get(groupKey).push(row);
  }

  const timestampUpdates = [];
  const supersedeUpdates = [];
  const unmatched = [];

  for (const groupRows of groups.values()) {
    const sorted = [...groupRows].sort((a, b) => {
      const lDiff = (parseMs(b.last_seen) || 0) - (parseMs(a.last_seen) || 0);
      if (lDiff !== 0) return lDiff;
      return (parseMs(b.created_at) || 0) - (parseMs(a.created_at) || 0);
    });

    const authoritative = sorted[0];
    const olderDuplicates = sorted.slice(1);
    for (const dup of olderDuplicates) {
      supersedeUpdates.push({
        id: dup.id,
        fingerprintHash: dup.fingerprint_hash,
        clientName: dup.client_name,
        alertType: dup.alert_type,
        oldStatus: dup.status,
        supersededBy: authoritative.fingerprint_hash,
        lastSeen: dup.last_seen,
      });
    }

    const matchedAct = findMatchingActivityLog(sorted, activityLogs, authoritative.status);
    if (!matchedAct?.logged_at) {
      unmatched.push({
        fingerprintHash: authoritative.fingerprint_hash,
        clientName: authoritative.client_name,
        alertType: authoritative.alert_type,
        status: authoritative.status,
        lastSeen: authoritative.last_seen,
        alertKey: authoritative.snap.alertKey || "",
      });
      continue;
    }

    const loggedAtIso = new Date(matchedAct.logged_at).toISOString();
    const loggedMs = parseMs(loggedAtIso);
    const currentLastSeenMs = parseMs(authoritative.last_seen);
    const isTask = authoritative.status === "task_resolved";

    if (!isTask) {
      const isPartPaid = authoritative.alert_type === "part_paid_balance";
      const wasBumpedLater = Number.isFinite(loggedMs) && Number.isFinite(currentLastSeenMs) && loggedMs < currentLastSeenMs;
      if (!wasBumpedLater && !isPartPaid) {
        continue;
      }
    }

    const isAck =
      authoritative.status === "accepted" &&
      (matchedAct.action === "Proactive Alert Acknowledged" ||
        matchedAct.action === "Proactive Alerts Acknowledged" ||
        matchedAct.action === "Flag Resolved" ||
        matchedAct.action === "Flags Resolved");

    const updatedSnap = { ...authoritative.snap };
    if (isTask) {
      updatedSnap.resolvedAt = loggedAtIso;
      updatedSnap.actionedAt = loggedAtIso;
      updatedSnap.actionKind = "actioned";
      updatedSnap.actionTaken = updatedSnap.actionTaken || "Resolved";
    } else {
      updatedSnap.actionedAt = loggedAtIso;
      updatedSnap.actionKind = isAck ? "acknowledged" : "actioned";
      updatedSnap.actionTaken = isAck ? "Acknowledged" : "Resolved";
    }
    const actorEmail = String(matchedAct.user_email || "").trim();
    if (actorEmail && actorEmail !== "PMA Admin" && !updatedSnap.actionedByEmail) {
      updatedSnap.actionedByEmail = actorEmail;
    }

    timestampUpdates.push({
      id: authoritative.id,
      fingerprintHash: authoritative.fingerprint_hash,
      clientName: authoritative.client_name,
      alertType: authoritative.alert_type,
      status: authoritative.status,
      oldLastSeen: authoritative.last_seen,
      newTimestamp: loggedAtIso,
      matchedAction: matchedAct.action,
      matchedLogAt: matchedAct.logged_at,
      updatedSnapStr: JSON.stringify(updatedSnap),
    });
  }

  console.log(`Scanned: ${memoryRows.length} alert_memory rows (${candidates.length} candidates), ${activityLogs.length} resolution logs.`);
  console.log(`Proposed timestamp backfills: ${timestampUpdates.length}`);
  console.log(`Proposed duplicate supersessions: ${supersedeUpdates.length}`);
  console.log(`Unmatched candidates (skipped): ${unmatched.length}\n`);

  if (timestampUpdates.length > 0) {
    console.log("--- Proposed timestamp backfills ---");
    for (const u of timestampUpdates) {
      console.log(
        `  [${u.status}] ${u.clientName} | ${u.alertType} (${u.fingerprintHash}): ${u.oldLastSeen} -> ${u.newTimestamp} (matched "${u.matchedAction}" @ ${u.matchedLogAt})`
      );
    }
    console.log("");
  }

  if (supersedeUpdates.length > 0) {
    console.log("--- Proposed duplicate sibling supersessions ---");
    for (const s of supersedeUpdates) {
      console.log(
        `  [${s.oldStatus} -> superseded] ${s.clientName} | ${s.alertType} (${s.fingerprintHash}, last_seen=${s.lastSeen}) superseded by ${s.supersededBy}`
      );
    }
    console.log("");
  }

  if (unmatched.length > 0) {
    console.log("--- Unmatched candidates (skipped) ---");
    for (const u of unmatched) {
      console.log(`  [${u.status}] ${u.clientName} | ${u.alertType} (${u.fingerprintHash}, last_seen=${u.lastSeen}) key=${u.alertKey}`);
    }
    console.log("");
  }

  if (!APPLY) {
    console.log("Dry run complete — 0 rows modified. Re-run with --apply to write these changes.");
    return;
  }

  let appliedTimestamps = 0;
  for (const u of timestampUpdates) {
    const { error } = await sb
      .from("alert_memory")
      .update({
        last_seen: u.newTimestamp,
        data_snapshot: u.updatedSnapStr,
      })
      .eq("client_name", u.clientName)
      .eq("id", u.id);
    if (error) {
      throw new Error(`Failed updating timestamp for ${u.fingerprintHash}: ${error.message}`);
    }
    appliedTimestamps++;
  }

  let appliedSuperseded = 0;
  for (const s of supersedeUpdates) {
    const { error } = await sb
      .from("alert_memory")
      .update({ status: "superseded" })
      .eq("client_name", s.clientName)
      .eq("id", s.id);
    if (error) {
      throw new Error(`Failed superseding ${s.fingerprintHash}: ${error.message}`);
    }
    appliedSuperseded++;
  }

  console.log(`Applied ${appliedTimestamps} timestamp backfill(s) and ${appliedSuperseded} duplicate supersession(s).`);
}

main().catch((err) => {
  console.error("Backfill failed:", err?.message || err);
  process.exit(1);
});

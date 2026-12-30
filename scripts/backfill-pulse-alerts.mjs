/**
 * ============================================================================
 * BACKFILL LEGACY `alert_memory` + `pma_tasks` -> `public.pulse_alerts`
 * (`scripts/backfill-pulse-alerts.mjs`)
 * ============================================================================
 * Defaults strictly to `--dry-run` (0 writes, safe before Migration 0061 DDL).
 * Pass `--apply` explicitly once Migration 0061 is live in Supabase.
 *
 * Usage:
 *   cd pulse-management-system
 *   node scripts/backfill-pulse-alerts.mjs --dry-run
 *   node scripts/backfill-pulse-alerts.mjs --dry-run --client "APPTEST"
 *   node scripts/backfill-pulse-alerts.mjs --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";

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
    break;
  }
}

function parseArgs(argv) {
  const opts = { apply: false, client: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") opts.apply = true;
    else if (a === "--dry-run") opts.apply = false;
    else if (a === "--client" && argv[i + 1]) opts.client = String(argv[++i]).trim();
  }
  return opts;
}

function statusPriority(pulseStatus) {
  if (pulseStatus === "ignored" || pulseStatus === "accepted" || pulseStatus === "snoozed") return 3;
  if (pulseStatus === "active" || pulseStatus === "pending_automation") return 2;
  return 1;
}

function shouldReplaceBackfillCandidate_(prev, next) {
  const isSticky = (x) =>
    x.status === "ignored" ||
    x.status === "snoozed" ||
    (x.status === "accepted" && Boolean(String(x.ignore_reason || "").trim()));
  const prevSticky = isSticky(prev);
  const nextSticky = isSticky(next);
  if (nextSticky !== prevSticky) return nextSticky;

  const isResolvedStatus = (x) =>
    x.status === "auto_resolved" || x.status === "snoozed_resolved";
  if (
    (prev._isLegacyGenericV1Accepted && isResolvedStatus(next)) ||
    (next._isLegacyGenericV1Accepted && isResolvedStatus(prev))
  ) {
    return (Date.parse(next.last_seen_at) || 0) >= (Date.parse(prev.last_seen_at) || 0);
  }

  const pDiff = statusPriority(next.status) - statusPriority(prev.status);
  const tDiff = (Date.parse(next.last_seen_at) || 0) - (Date.parse(prev.last_seen_at) || 0);
  return pDiff > 0 || (pDiff === 0 && tDiff >= 0);
}

function safeJson(raw, fallback = {}) {
  if (!raw) return fallback;
  if (typeof raw === "object") return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function toIsoOrNull(raw) {
  if (!raw) return null;
  const d = new Date(String(raw));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

async function run() {
  loadEnvLocalIfNeeded();
  const opts = parseArgs(process.argv.slice(2));

  const [
    { getSupabaseAdmin, fetchAllPagedRows },
    { checkPulseAlertsSchemaStatus },
    { ALERT_TYPE_MANIFEST, deriveAlertSubjectAndCondition },
    { loadClientAlertEntityLookups, mapLegacyStatusToPulseAlertStatus },
  ] = await Promise.all([
    import("../services/supabaseClient.js"),
    import("../services/pulseAlertsSchemaStatus.js"),
    import("../services/relationalAlertsIdentityService.js"),
    import("../services/relationalAlertsService.js"),
  ]);

  const sb = getSupabaseAdmin();
  if (!sb) throw new Error("Supabase admin client unavailable.");

  const schema = await checkPulseAlertsSchemaStatus(sb, { forceRefresh: true });
  console.log(
    `\nPulse Alerts Backfill (${opts.apply ? "APPLY MODE — WRITES ENABLED" : "DRY-RUN — 0 WRITES"})`
  );
  console.log(
    `  Migration 0061 status: schemaReady=${schema.schemaReady} (pulse_alerts=${schema.alertsTableReady}, clients.alerts_exec_mode=${schema.clientsModeColReady}, pma_tasks_fks=${schema.tasksFkReady})`
  );

  if (opts.apply && !schema.alertsTableReady) {
    throw new Error(
      "Cannot run --apply before Migration 0061 (supabase/migrations/0061_relational_pulse_alerts.sql) is applied in Supabase."
    );
  }

  const [clientsRes, memRes, tasksRes] = await Promise.all([
    fetchAllPagedRows(() =>
      sb.from("clients").select("id, client_name, status, metadata").order("client_name", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      sb
        .from("alert_memory")
        .select(
          "id, fingerprint_hash, alert_type, client_name, alert_summary, status, ignore_reason, first_seen, last_seen, last_rechecked, data_snapshot, category, sheet_row_index"
        )
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      sb
        .from("pma_tasks")
        .select("id, fingerprint_hash, client_name, alert_type, status, snoozed_until, data_snapshot")
        .order("id", { ascending: true })
    ),
  ]);

  if (clientsRes?.error) throw new Error(`Failed loading clients: ${clientsRes.error.message || clientsRes.error}`);
  if (memRes?.error) throw new Error(`Failed loading alert_memory: ${memRes.error.message || memRes.error}`);
  if (tasksRes?.error) throw new Error(`Failed loading pma_tasks: ${tasksRes.error.message || tasksRes.error}`);

  const clientsByLower = new Map();
  for (const c of clientsRes?.data || []) {
    if (c?.client_name) {
      clientsByLower.set(String(c.client_name).trim().toLowerCase(), c);
    }
  }

  const filterLower = opts.client ? opts.client.toLowerCase() : null;
  let skippedAuditRows = 0;
  const memRows = (memRes?.data || []).filter((r) => {
    const cLower = String(r.client_name || "").trim().toLowerCase();
    if (!cLower) return false;
    if (filterLower && cLower !== filterLower) return false;
    if (r.alert_type === "flag_cleared") {
      skippedAuditRows++;
      return false;
    }
    return clientsByLower.has(cLower);
  });

  const orphanRowsCount = (memRes?.data || []).filter((r) => {
    const cLower = String(r.client_name || "").trim().toLowerCase();
    if (filterLower && cLower !== filterLower) return false;
    return !cLower || !clientsByLower.has(cLower);
  }).length;

  const uniqueClientIds = [
    ...new Set(memRows.map((r) => clientsByLower.get(String(r.client_name).trim().toLowerCase())?.id).filter(Boolean)),
  ];
  const lookupsByClientId = new Map();
  for (const cid of uniqueClientIds) {
    lookupsByClientId.set(cid, await loadClientAlertEntityLookups(sb, cid));
  }

  const unknownAlertTypes = new Map();
  const unknownStatuses = new Map();
  const dedupedByKey = new Map();
  const fkCounts = {
    job_id: 0,
    accounting_invoice_id: 0,
    accounting_direct_cost_id: 0,
    crm_deal_id: 0,
    employee_id: 0,
    outgoing_item_id: 0,
  };
  const staleFksClearedCounts = {};

  for (const row of memRows) {
    const cl = clientsByLower.get(String(row.client_name).trim().toLowerCase());
    if (!cl?.id) continue;

    const rawStatus = String(row.status || "cached").trim().toLowerCase();
    if (!["cached", "active", "pending_automation", "task", "snoozed", "task_resolved", "snoozed_resolved", "ignored", "accepted", "auto_resolved", "superseded"].includes(rawStatus)) {
      unknownStatuses.set(rawStatus, (unknownStatuses.get(rawStatus) || 0) + 1);
    }

    const snap = safeJson(row.data_snapshot, {});
    const pulseStatus = mapLegacyStatusToPulseAlertStatus(rawStatus);
    const derived = deriveAlertSubjectAndCondition(
      {
        ...snap,
        clientName: cl.client_name,
        alertType: row.alert_type || snap.alertType || "",
        flagType: snap.flagType || row.alert_type || "",
        fingerprintHash: row.fingerprint_hash || "",
        alertSummary: row.alert_summary || "",
      },
      {
        clientId: cl.id,
        clientName: cl.client_name,
        alertTypeOverride: row.alert_type || "",
        categoryOverride: row.category || "",
        entityLookups: lookupsByClientId.get(cl.id) || null,
      }
    );

    if (!Object.prototype.hasOwnProperty.call(ALERT_TYPE_MANIFEST, derived.alertType)) {
      unknownAlertTypes.set(derived.alertType, (unknownAlertTypes.get(derived.alertType) || 0) + 1);
    }
    if (Array.isArray(derived.staleFksCleared)) {
      for (const col of derived.staleFksCleared) {
        staleFksClearedCounts[col] = (staleFksClearedCounts[col] || 0) + 1;
      }
    }

    const nowIso = new Date().toISOString();
    const candidate = {
      client_id: cl.id,
      client_name: cl.client_name,
      category: derived.category,
      alert_type: derived.alertType,
      subject_key: derived.subjectKey,
      condition_hash: derived.conditionHash,
      handled_condition_hash: pulseStatus === "ignored" || pulseStatus === "accepted" ? derived.conditionHash : "",
      legacy_fingerprint_hash: row.fingerprint_hash || derived.legacyFingerprintHash || "",
      legacy_alert_key: derived.legacyAlertKey || "",
      status: pulseStatus,
      alert_summary: String(row.alert_summary || "").slice(0, 1000),
      ignore_reason: String(row.ignore_reason || ""),
      previous_ignore_reason: snap.previousIgnoreReason || null,
      previous_ack_info: snap.previousAckInfo || null,
      review_after_date: /^\d{4}-\d{2}-\d{2}$/.test(String(snap.reviewAfterDate || "").trim())
        ? String(snap.reviewAfterDate).trim()
        : "",
      snoozed_until: toIsoOrNull(snap.snoozedUntil),
      task_note: String(snap.taskNote || ""),
      further_notes: Array.isArray(snap.furtherNotes) ? snap.furtherNotes : [],
      job_id: derived.entityFks.job_id,
      secondary_job_id: derived.entityFks.secondary_job_id,
      job_invoice_id: derived.entityFks.job_invoice_id,
      job_expense_id: derived.entityFks.job_expense_id,
      retainer_series_id: derived.entityFks.retainer_series_id,
      retainer_period_id: derived.entityFks.retainer_period_id,
      outgoing_item_id: derived.entityFks.outgoing_item_id,
      contractor_entry_id: derived.entityFks.contractor_entry_id,
      employee_id: derived.entityFks.employee_id,
      accounting_invoice_id: derived.entityFks.accounting_invoice_id,
      accounting_direct_cost_id: derived.entityFks.accounting_direct_cost_id,
      crm_deal_id: derived.entityFks.crm_deal_id,
      period_ym: derived.entityFks.period_ym || "",
      beyond_legacy_grid_cap: false,
      auto_resolved_reason: String(snap.autoResolvedReason || ""),
      was_accepted: Boolean(snap.wasAccepted),
      permanently_ignored_in_inbox: Boolean(snap.permanentlyIgnoredInInbox),
      payload: snap,
      history: [{ at: toIsoOrNull(row.last_seen) || nowIso, event: "backfilled_from_alert_memory", status: pulseStatus }],
      first_seen_at: toIsoOrNull(row.first_seen) || nowIso,
      last_seen_at: toIsoOrNull(row.last_seen) || nowIso,
      last_rechecked_at: toIsoOrNull(row.last_rechecked) || nowIso,
      actioned_at: toIsoOrNull(snap.actionedAt || snap.ignoredAt || snap.resolvedAt),
      actioned_by_email: String(snap.actionedByEmail || snap.ignoredByEmail || ""),
      actioned_by_name: String(snap.actionedByName || snap.ignoredByName || ""),
      action_kind: String(snap.actionKind || ""),
      action_taken: String(snap.actionTaken || ""),
      _isLegacyGenericV1Accepted:
        ["invoice", "crm", "expense"].includes(String(row.alert_type || "").trim()) &&
        pulseStatus === "accepted" &&
        !String(row.ignore_reason || "").trim(),
    };

    const dedupeKey = `${candidate.client_id}|${candidate.alert_type}|${candidate.subject_key}`;
    const prev = dedupedByKey.get(dedupeKey);
    if (!prev) {
      dedupedByKey.set(dedupeKey, candidate);
    } else if (shouldReplaceBackfillCandidate_(prev, candidate)) {
      if (candidate.status === "auto_resolved" && (prev.status === "accepted" || prev.was_accepted)) {
        candidate.was_accepted = true;
      }
      dedupedByKey.set(dedupeKey, candidate);
    } else if (prev.status === "auto_resolved" && (candidate.status === "accepted" || candidate.was_accepted)) {
      prev.was_accepted = true;
    }
  }

  const canonicalRows = Array.from(dedupedByKey.values()).map(
    ({ _isLegacyGenericV1Accepted, ...clean }) => clean
  );
  const byStatus = {};
  for (const r of canonicalRows) {
    byStatus[r.status] = (byStatus[r.status] || 0) + 1;
    for (const k of Object.keys(fkCounts)) {
      if (r[k]) fkCounts[k]++;
    }
  }

  const tasksToLink = (tasksRes?.data || []).filter((t) => {
    const cLower = String(t.client_name || "").trim().toLowerCase();
    if (filterLower && cLower !== filterLower) return false;
    return clientsByLower.has(cLower);
  });

  console.log(`  Legacy alert_memory rows matched: ${memRows.length} (skipped orphaned/unmatched: ${orphanRowsCount}, skipped flag_cleared audit markers: ${skippedAuditRows})`);
  console.log(`  Canonical pulse_alerts rows: ${canonicalRows.length} (duplicates collapsed: ${memRows.length - canonicalRows.length})`);
  console.log(`  Status breakdown:`, byStatus);
  console.log(`  Resolved entity FKs:`, fkCounts);
  if (Object.keys(staleFksClearedCounts).length > 0) {
    console.log(`  Cleared historical deleted-entity FKs (set to NULL):`, staleFksClearedCounts);
  }
  console.log(`  pma_tasks eligible for FK link: ${tasksToLink.length}`);

  if (unknownAlertTypes.size > 0) {
    console.log(`  Non-manifest alert_type values seen:`, Object.fromEntries(unknownAlertTypes));
  }
  if (unknownStatuses.size > 0) {
    console.log(`  Non-standard status values seen:`, Object.fromEntries(unknownStatuses));
  }

  if (!opts.apply) {
    console.log("\nDry-run complete. No writes executed.\n");
    return;
  }

  console.log(`\nUpserting ${canonicalRows.length} row(s) into public.pulse_alerts...`);
  for (let i = 0; i < canonicalRows.length; i += 200) {
    const chunk = canonicalRows.slice(i, i + 200);
    const { error } = await sb
      .from("pulse_alerts")
      .upsert(chunk, { onConflict: "client_id,alert_type,subject_key" });
    if (error) throw new Error(`Batch upsert failed at offset ${i}: ${error.message}`);
  }

  // Prune obsolete duplicate subject_key rows for the backfilled client(s) (non-uncapped only)
  const targetClientIds = opts.client
    ? [...uniqueClientIds]
    : [...new Set((clientsRes?.data || []).map((c) => c.id).filter(Boolean))];
  if (targetClientIds.length > 0) {
    let prunedCount = 0;
    const { data: existingAll, error: existingErr } = await fetchAllPagedRows(() =>
      sb
        .from("pulse_alerts")
        .select("id, client_id, alert_type, subject_key, beyond_legacy_grid_cap")
        .in("client_id", targetClientIds)
        .order("id", { ascending: true })
    );
    if (existingErr) throw new Error(`Failed loading existing pulse_alerts for prune: ${existingErr.message}`);
    if (canonicalRows.length === 0 && (existingAll || []).length > 0) {
      console.warn(
        `  Skipping obsolete-row prune: 0 alert_memory rows loaded while ${(existingAll || []).length} pulse_alerts row(s) exist.`
      );
    } else {
      const obsoleteIds = (existingAll || [])
        .filter((r) => !r.beyond_legacy_grid_cap && !dedupedByKey.has(`${r.client_id}|${r.alert_type}|${r.subject_key}`))
        .map((r) => r.id);
      const targetClientIds = [...new Set(
        [...dedupedByKey.values()].map((r) => r.client_id).filter(Boolean)
      )];
      for (let i = 0; i < obsoleteIds.length; i += 200) {
        const idChunk = obsoleteIds.slice(i, i + 200);
        let delQ = sb.from("pulse_alerts").delete().in("id", idChunk);
        if (targetClientIds.length > 0) delQ = delQ.in("client_id", targetClientIds);
        const { error: delErr } = await delQ;
        if (delErr) throw new Error(`Failed pruning obsolete rows at offset ${i}: ${delErr.message}`);
        prunedCount += idChunk.length;
      }
      if (prunedCount > 0) {
        console.log(`  Pruned ${prunedCount} obsolete duplicate subject_key row(s).`);
      }
    }
  }

  if (schema.tasksFkReady && tasksToLink.length > 0) {
    const { data: persistedAlerts, error: persistedErr } = await fetchAllPagedRows(() =>
      sb
        .from("pulse_alerts")
        .select("id, client_id, legacy_fingerprint_hash, subject_key")
        .order("id", { ascending: true })
    );
    if (persistedErr) throw new Error(`Failed loading persisted pulse_alerts for task linking: ${persistedErr.message}`);
    const alertByFp = new Map();
    for (const a of persistedAlerts || []) {
      if (a.legacy_fingerprint_hash) alertByFp.set(a.legacy_fingerprint_hash, a);
    }
    let linkedCount = 0;
    for (const t of tasksToLink) {
      const cl = clientsByLower.get(String(t.client_name).trim().toLowerCase());
      const matched = t.fingerprint_hash ? alertByFp.get(t.fingerprint_hash) : null;
      const patch = {
        client_id: cl?.id || matched?.client_id || null,
        alert_id: matched?.id || null,
        subject_key: matched?.subject_key || "",
        snoozed_until_ts: toIsoOrNull(t.snoozed_until),
      };
      if (!patch.client_id) continue;
      const { error } = await sb.from("pma_tasks").update(patch).eq("id", t.id).eq("client_name", t.client_name);
      if (error) {
        throw new Error(`Failed linking pma_tasks row ${t.id}: ${error.message}`);
      }
      linkedCount++;
    }
    console.log(`  Linked ${linkedCount}/${tasksToLink.length} pma_tasks row(s) to clients & pulse_alerts.`);
  }

  console.log("\nBackfill complete.\n");
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Backfill error:", err?.message || err);
    process.exit(1);
  });

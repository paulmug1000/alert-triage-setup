/**
 * ============================================================================
 * PHASE 7B CONTROL PLANE: DIRECT RELATIONAL WRITE PARITY & MODE TOGGLE
 * ============================================================================
 * Split from `services/relationalWorkspaceCatalogService.js` to keep modules
 * strictly under the 5,000-line static guard limit.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15). Zero `sheetsClient` imports.
 * ============================================================================
 */

import { getSupabaseAdmin } from "./supabaseClient.js";
import { verifyRelationalJobsParity } from "./relationalJobsService.js";
import { verifyRelationalInputsParity } from "./relationalInputsService.js";
import { invalidateSheetContextCache } from "./masterEngineService.js";
import {
  ALLOWED_JOBS_WRITE_MODES,
  PROTOTYPE_KEYS,
  checkPhase7bDirectWritesSchemaStatus,
} from "./relationalWorkspaceCore.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/relationalWorkspaceWriteParityService.js must never run in browser code."
  );
}

export async function verifyDirectRelationalWriteParity({ clientName = null, onlyActive = false } = {}) {
  const schema = await checkPhase7bDirectWritesSchemaStatus();
  const [jobsParity, inputsParity] = await Promise.all([
    verifyRelationalJobsParity({ clientName, source: "db", onlyActive }),
    verifyRelationalInputsParity({ clientName, source: "db", onlyActive }),
  ]);

  const supabase = getSupabaseAdmin();
  const byClient = new Map();
  for (const r of jobsParity?.results || []) {
    if (!PROTOTYPE_KEYS.has(r.clientName)) {
      byClient.set(r.clientName, { clientName: r.clientName, jobsOk: r.matched, inputsOk: true, issues: r.matched ? [] : ["Jobs parity diff"] });
    }
  }
  for (const r of inputsParity?.results || []) {
    const prev = byClient.get(r.clientName) || { clientName: r.clientName, jobsOk: true, inputsOk: true, issues: [] };
    prev.inputsOk = Boolean(r.matched);
    if (!r.matched) prev.issues.push("Inputs parity diff");
    byClient.set(r.clientName, prev);
  }

  // Verify zero duplicate sheet_row_num coordinates per client across pulse_jobs
  if (supabase && byClient.size > 0) {
    const jobCoords = [];
    const PAGE_SIZE = 1000;
    for (let from = 0; ; from += PAGE_SIZE) {
      let q = supabase.from("pulse_jobs").select("client_name, tab_type, sheet_row_num");
      if (clientName) q = q.eq("client_name", clientName);
      const { data: page, error: coordErr } = await q.order("id", { ascending: true }).range(from, from + PAGE_SIZE - 1);
      if (coordErr) throw new Error(coordErr.message);
      if (Array.isArray(page) && page.length > 0) jobCoords.push(...page);
      if (!Array.isArray(page) || page.length < PAGE_SIZE) break;
    }
    const seen = new Set();
    for (const row of jobCoords || []) {
      if (row.sheet_row_num === null || row.sheet_row_num === undefined) continue;
      const k = `${row.client_name}::${row.tab_type}::${row.sheet_row_num}`;
      if (seen.has(k)) {
        const entry = byClient.get(row.client_name);
        if (entry) entry.issues.push(`Duplicate job coordinate ${row.tab_type} row ${row.sheet_row_num}`);
      }
      seen.add(k);
    }
  }

  const results = [...byClient.values()].map((r) => ({
    ...r,
    matched: r.jobsOk && r.inputsOk && r.issues.length === 0,
  }));
  const passedClients = results.filter((r) => r.matched).length;
  return {
    schemaReady: schema.schemaReady,
    checkedClients: results.length,
    passedClients,
    failedClients: results.length - passedClients,
    results,
  };
}

export async function setClientJobsWriteMode(clientName, jobsWriteMode) {
  if (!ALLOWED_JOBS_WRITE_MODES.has(jobsWriteMode)) {
    throw new Error(`Invalid jobs_write_mode '${jobsWriteMode}'. Must be 'grid_virtual' or 'relational_direct'.`);
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  if (jobsWriteMode === "relational_direct") {
    const schema = await checkPhase7bDirectWritesSchemaStatus();
    if (!schema.schemaReady) {
      throw new Error("Migration 0024 must be applied in Supabase SQL Editor before enabling 'relational_direct' write mode.");
    }
    const check = await verifyDirectRelationalWriteParity({ clientName });
    if (check.failedClients > 0) {
      throw new Error(`Cannot enable 'relational_direct' for ${clientName}: parity/coordinate verification failed.`);
    }
  }

  const { data: clRow, error: clErr } = await supabase
    .from("clients")
    .select("id, client_name, metadata")
    .eq("client_name", clientName)
    .maybeSingle();
  if (clErr || !clRow) {
    throw new Error(`Client '${clientName}' not found.`);
  }

  const nextMeta = {
    ...(clRow.metadata && typeof clRow.metadata === "object" ? clRow.metadata : {}),
    jobs_write_mode: jobsWriteMode,
  };
  const { error } = await supabase
    .from("clients")
    .update({ metadata: nextMeta })
    .eq("id", clRow.id);
  if (error) throw new Error(`Failed updating jobs_write_mode for ${clientName}: ${error.message}`);

  invalidateSheetContextCache();
  return { clientName: clRow.client_name, jobsWriteMode };
}

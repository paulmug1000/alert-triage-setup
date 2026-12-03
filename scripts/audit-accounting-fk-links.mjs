/**
 * ============================================================================
 * PULSE ACCOUNTING FK AUDIT & REPAIR CLI SCRIPT (SAFE --dry-run DEFAULT)
 * ============================================================================
 * Audits and optionally repairs/relinks stale, unlinked, or dangling foreign
 * keys across normalized Pulse entities (`pulse_job_expenses`,
 * `pulse_contractor_entries`, `pulse_job_invoices`) against accounting source
 * tables (`accounting_direct_costs`, `accounting_invoices`).
 *
 * Strictly read-only (`--dry-run`) unless `--apply` is explicitly passed.
 *
 * Usage:
 *   node scripts/audit-accounting-fk-links.mjs --client "Incredibble"
 *   node scripts/audit-accounting-fk-links.mjs --all-active
 *   node scripts/audit-accounting-fk-links.mjs --client "Incredibble" --verbose
 *   node scripts/audit-accounting-fk-links.mjs --client "Incredibble" --apply
 * ============================================================================
 */

import fs from "fs";
import path from "path";

const INACTIVE_STATUSES = new Set(["archived", "inactive", "suspended"]);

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
  const opts = {
    client: null,
    allActive: false,
    apply: false,
    dryRun: true,
    verbose: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--client" && argv[i + 1]) {
      opts.client = String(argv[++i]).trim();
    } else if (a === "--all-active") {
      opts.allActive = true;
    } else if (a === "--apply") {
      opts.apply = true;
      opts.dryRun = false;
    } else if (a === "--dry-run") {
      opts.apply = false;
      opts.dryRun = true;
    } else if (a === "--verbose") {
      opts.verbose = true;
    }
  }
  if (!opts.client) opts.allActive = true;
  return opts;
}

function normKey(val) {
  return String(val ?? "").trim().toLowerCase();
}

async function fetchPaginated(supabase, table, cols, filters = {}) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    let q = supabase.from(table).select(cols);
    for (const [k, v] of Object.entries(filters)) {
      q = q.eq(k, v);
    }
    q = q.order("id", { ascending: true });
    const { data, error } = await q.range(from, from + 999);
    if (error) throw new Error(`${table} query failed: ${error.message}`);
    if (!Array.isArray(data) || data.length === 0) break;
    out.push(...data);
    if (data.length < 1000) break;
  }
  return out;
}

function buildTargetIndex(rows, keyField) {
  const byId = new Map();
  const byKey = new Map();
  for (const r of rows) {
    if (r.id) byId.set(r.id, r);
    const k = normKey(r[keyField]);
    if (k && !byKey.has(k)) byKey.set(k, r);
  }
  return { byId, byKey };
}

function inspectTableLinks({
  tableName,
  rows,
  fkField,
  keyField,
  targetById,
  targetByKey,
  targetKeyField,
  targetAmtField,
  targetVatField = null,
  sourceVatField = null,
}) {
  const stats = {
    table: tableName,
    totalRows: rows.length,
    nonPlaceholderWithKey: 0,
    validFks: 0,
    staleMismatched: 0,
    unlinkedMatchable: 0,
    danglingUnmatchable: 0,
    placeholderWithFk: 0,
  };
  const findings = [];

  for (const r of rows) {
    const rawKey = String(r[keyField] ?? "").trim();
    const k = normKey(rawKey);
    const currentFk = r[fkField] || null;
    const isPlaceholder = Boolean(r.is_placeholder);

    if (isPlaceholder) {
      if (currentFk) {
        stats.placeholderWithFk++;
        const oldTarget = targetById.get(currentFk) || null;
        findings.push({
          table: tableName,
          id: r.id,
          key: rawKey,
          action: "clear_placeholder",
          oldFkId: currentFk,
          oldTargetKey: oldTarget ? String(oldTarget[targetKeyField] ?? "") : null,
          oldRowNum: oldTarget?.sheet_row_num ?? null,
          newFkId: null,
          newTargetKey: null,
          newRowNum: null,
          rowDelta: null,
          sourceAmt: Number(r.amount) || 0,
          targetAmt: null,
          amtMatch: null,
          vatMatch: null,
          description: String(r.description ?? "").slice(0, 60),
        });
      }
      continue;
    }

    if (k) stats.nonPlaceholderWithKey++;
    const target = k ? targetByKey.get(k) || null : null;
    const oldTarget = currentFk ? targetById.get(currentFk) || null : null;

    if (target && currentFk === target.id) {
      stats.validFks++;
    } else if (target && currentFk !== target.id) {
      const isStale = Boolean(currentFk);
      if (isStale) stats.staleMismatched++;
      else stats.unlinkedMatchable++;

      const srcAmt = Number(r.amount) || 0;
      const tgtAmt = Number(target[targetAmtField]) || 0;
      const amtMatch = Math.abs(srcAmt - tgtAmt) <= 0.01;
      let vatMatch = null;
      if (sourceVatField && targetVatField) {
        const expYes = String(r[sourceVatField] ?? "").trim().toLowerCase() === "yes";
        const tgtHasVat = Math.abs(Number(target[targetVatField]) || 0) > 0.005;
        vatMatch = expYes === tgtHasVat;
      }
      const oldRow = oldTarget?.sheet_row_num ?? null;
      const newRow = target.sheet_row_num ?? null;
      findings.push({
        table: tableName,
        id: r.id,
        key: rawKey,
        action: isStale ? "repair_stale" : "link_unlinked",
        oldFkId: currentFk,
        oldTargetKey: oldTarget ? String(oldTarget[targetKeyField] ?? "") : currentFk ? "<missing>" : null,
        oldRowNum: oldRow,
        newFkId: target.id,
        newTargetKey: String(target[targetKeyField] ?? ""),
        newRowNum: newRow,
        rowDelta: oldRow !== null && newRow !== null ? newRow - oldRow : null,
        sourceAmt: srcAmt,
        targetAmt: tgtAmt,
        amtMatch,
        vatMatch,
        description: String(r.description ?? r.invoice_ref ?? "").slice(0, 60),
      });
    } else if (!target && currentFk) {
      const oldKey = oldTarget ? normKey(oldTarget[targetKeyField]) : "";
      if (!oldTarget || (k && oldKey !== k)) {
        stats.danglingUnmatchable++;
        findings.push({
          table: tableName,
          id: r.id,
          key: rawKey,
          action: "clear_dangling",
          oldFkId: currentFk,
          oldTargetKey: oldTarget ? String(oldTarget[targetKeyField] ?? "") : "<missing>",
          oldRowNum: oldTarget?.sheet_row_num ?? null,
          newFkId: null,
          newTargetKey: null,
          newRowNum: null,
          rowDelta: null,
          sourceAmt: Number(r.amount) || 0,
          targetAmt: null,
          amtMatch: null,
          vatMatch: null,
          description: String(r.description ?? r.invoice_ref ?? "").slice(0, 60),
        });
      } else {
        stats.validFks++;
      }
    }
  }

  return { stats, findings };
}

async function auditClientAccountingFks(supabase, client) {
  const [adcs, ainvs, exps, ces, invs] = await Promise.all([
    fetchPaginated(
      supabase,
      "accounting_direct_costs",
      "id, external_id, supplier_name, net_amount, vat_amount, txn_date, sheet_row_num",
      { client_id: client.id }
    ),
    fetchPaginated(
      supabase,
      "accounting_invoices",
      "id, invoice_number, contact_name, sub_total, tax_total, issue_date, sheet_row_num",
      { client_id: client.id, record_kind: "invoice" }
    ),
    fetchPaginated(
      supabase,
      "pulse_job_expenses",
      "id, job_id, accounting_direct_cost_id, external_app_id, amount, vat_applicable, description, received_date, is_placeholder",
      { client_id: client.id }
    ),
    fetchPaginated(
      supabase,
      "pulse_contractor_entries",
      "id, outgoing_item_id, accounting_direct_cost_id, external_app_id, amount, description, is_placeholder",
      { client_id: client.id }
    ),
    fetchPaginated(
      supabase,
      "pulse_job_invoices",
      "id, job_id, accounting_invoice_id, invoice_ref, amount, send_date, status, is_placeholder",
      { client_id: client.id }
    ),
  ]);

  const adcIdx = buildTargetIndex(adcs, "external_id");
  const ainvIdx = buildTargetIndex(ainvs, "invoice_number");

  const expRes = inspectTableLinks({
    tableName: "pulse_job_expenses",
    rows: exps,
    fkField: "accounting_direct_cost_id",
    keyField: "external_app_id",
    targetById: adcIdx.byId,
    targetByKey: adcIdx.byKey,
    targetKeyField: "external_id",
    targetAmtField: "net_amount",
    targetVatField: "vat_amount",
    sourceVatField: "vat_applicable",
  });

  const ceRes = inspectTableLinks({
    tableName: "pulse_contractor_entries",
    rows: ces,
    fkField: "accounting_direct_cost_id",
    keyField: "external_app_id",
    targetById: adcIdx.byId,
    targetByKey: adcIdx.byKey,
    targetKeyField: "external_id",
    targetAmtField: "net_amount",
  });

  const invRes = inspectTableLinks({
    tableName: "pulse_job_invoices",
    rows: invs,
    fkField: "accounting_invoice_id",
    keyField: "invoice_ref",
    targetById: ainvIdx.byId,
    targetByKey: ainvIdx.byKey,
    targetKeyField: "invoice_number",
    targetAmtField: "sub_total",
  });

  const allFindings = [...expRes.findings, ...ceRes.findings, ...invRes.findings];
  return {
    clientId: client.id,
    clientName: client.client_name,
    statsByTable: [expRes.stats, ceRes.stats, invRes.stats],
    findings: allFindings,
    totalIssues: allFindings.length,
  };
}

function formatRowRef(key, rowNum) {
  if (!key) return "NULL";
  return rowNum != null ? `${key} (row ${rowNum})` : String(key);
}

async function main() {
  loadEnvLocalIfNeeded();
  const opts = parseArgs(process.argv.slice(2));

  const { getSupabaseAdmin } = await import("../services/supabaseClient.js");
  const { relinkAccountingForeignKeysForClient_ } = await import("../services/relationalMasterService.js");
  const { closeRedis } = await import("../services/redisClient.js").catch(() => ({ closeRedis: null }));

  const supabase = getSupabaseAdmin();
  if (!supabase) {
    console.error("Supabase admin client is not configured.");
    process.exit(1);
  }

  const allClients = await fetchPaginated(supabase, "clients", "id, client_name, metadata, phase9_calc_mode");
  const targetClients = allClients.filter((c) => {
    const name = String(c.client_name || "").trim();
    if (!name) return false;
    if (opts.client) {
      return name.toLowerCase() === opts.client.toLowerCase();
    }
    const status = String(c?.metadata?.status || c?.metadata?.Status || "").trim().toLowerCase();
    return !INACTIVE_STATUSES.has(status);
  });

  if (targetClients.length === 0) {
    console.error(opts.client ? `Client not found: "${opts.client}"` : "No active clients found.");
    process.exit(1);
  }

  console.log(
    `\nAccounting FK Audit (${opts.apply ? "APPLY MODE" : "READ-ONLY --dry-run"}) — ${targetClients.length} client(s)\n`
  );

  const summaryRows = [];
  let totalIssuesAcrossFleet = 0;

  for (const client of targetClients) {
    const audit = await auditClientAccountingFks(supabase, client);
    totalIssuesAcrossFleet += audit.totalIssues;

    for (const s of audit.statsByTable) {
      summaryRows.push({
        client: audit.clientName,
        table: s.table,
        withKey: s.nonPlaceholderWithKey,
        valid: s.validFks,
        stale: s.staleMismatched,
        unlinked: s.unlinkedMatchable,
        dangling: s.danglingUnmatchable,
        placeholderFk: s.placeholderWithFk,
      });
    }

    if (audit.totalIssues > 0 || opts.client) {
      console.log(`=== ${audit.clientName} (${audit.totalIssues} issue(s)) ===`);
      for (const s of audit.statsByTable) {
        console.log(
          `  ${s.table}: withKey=${s.nonPlaceholderWithKey}, valid=${s.validFks}, stale=${s.staleMismatched}, unlinked=${s.unlinkedMatchable}, dangling=${s.danglingUnmatchable}, placeholderFk=${s.placeholderWithFk}`
        );
      }

      if (audit.findings.length > 0 && (opts.client || opts.verbose)) {
        const limit = opts.client || opts.verbose ? audit.findings.length : 20;
        for (const f of audit.findings.slice(0, limit)) {
          const deltaStr = f.rowDelta != null ? ` delta=${f.rowDelta >= 0 ? "+" : ""}${f.rowDelta}` : "";
          const amtStr = f.amtMatch === null ? "" : ` amt=${f.sourceAmt}/${f.targetAmt}${f.amtMatch ? " (match)" : " (diff)"}`;
          const vatStr = f.vatMatch === null ? "" : ` vatMatch=${f.vatMatch}`;
          console.log(
            `    [${f.table}:${f.action}] id=${f.id} key=${f.key || "-"} : ${formatRowRef(f.oldTargetKey, f.oldRowNum)} -> ${formatRowRef(f.newTargetKey, f.newRowNum)}${deltaStr}${amtStr}${vatStr}`
          );
        }
        if (audit.findings.length > limit) {
          console.log(`    ... and ${audit.findings.length - limit} more row(s) (pass --verbose to print all).`);
        }
      } else if (audit.findings.length > 0) {
        for (const f of audit.findings.slice(0, 10)) {
          console.log(
            `    [${f.table}:${f.action}] id=${f.id} key=${f.key || "-"} : ${formatRowRef(f.oldTargetKey, f.oldRowNum)} -> ${formatRowRef(f.newTargetKey, f.newRowNum)}`
          );
        }
        if (audit.findings.length > 10) {
          console.log(`    ... and ${audit.findings.length - 10} more row(s) (pass --verbose or --client to inspect all).`);
        }
      }
    }

    if (opts.apply && audit.totalIssues > 0) {
      const relinkRes = await relinkAccountingForeignKeysForClient_(supabase, client.id, {
        domains: ["inv", "dir"],
        dryRun: false,
      });
      const verifyAfter = await auditClientAccountingFks(supabase, client);
      console.log(
        `  [APPLIED] repaired(exp=${relinkRes.repairedJobExpenses}, ce=${relinkRes.repairedContractorEntries}, inv=${relinkRes.repairedJobInvoices}) linked(exp=${relinkRes.linkedJobExpenses}, ce=${relinkRes.linkedContractorEntries}, inv=${relinkRes.linkedJobInvoices}) cleared(exp=${relinkRes.clearedJobExpenses}, ce=${relinkRes.clearedContractorEntries}, inv=${relinkRes.clearedJobInvoices}) | remainingIssues=${verifyAfter.totalIssues}`
      );
      if (verifyAfter.totalIssues > 0) {
        console.error(`  [ERROR] ${verifyAfter.totalIssues} FK issue(s) remain after --apply on ${client.client_name}`);
        if (typeof closeRedis === "function") await closeRedis().catch(() => {});
        process.exit(1);
      }
    }
  }

  if (summaryRows.length > 0 && !opts.client) {
    const issueRows = summaryRows.filter((r) => r.stale + r.unlinked + r.dangling + r.placeholderFk > 0);
    if (issueRows.length > 0) {
      console.log("\nClients/tables with FK findings:");
      console.table(issueRows);
    } else {
      console.log("\nAll active clients have 0 FK drift or unlinked issues.");
    }
  }

  if (!opts.apply && totalIssuesAcrossFleet > 0) {
    console.log(`\nDry-run complete: ${totalIssuesAcrossFleet} total FK issue(s) detected, 0 rows modified. Re-run with --apply to repair.`);
  } else if (opts.apply) {
    console.log("\nApply & read-back verification complete cleanly.");
  }

  if (typeof closeRedis === "function") await closeRedis().catch(() => {});
  process.exit(0);
}

main().catch((err) => {
  console.error("audit-accounting-fk-links failed:", err);
  process.exit(1);
});

/**
 * ============================================================================
 * CLEANUP INITIAL TAX SENTINEL PLACEHOLDERS (-£1,000,000 CT & +£50,000 VAT)
 * ============================================================================
 * Removes legacy -1000000 Corporation Tax and +50000 VAT placeholder sentinels
 * (and their bright-yellow NUMBER_EQ conditional format rules) from:
 *   - Client Google Sheet Template (when --include-template is passed)
 *   - All clients in Supabase (`pulse_cash_adjustments`, `pulse_vat_schedules`,
 *     recomputed `pulse_metric_series`, and stale `alert_memory` rows)
 *   - Paired live Client Google Sheets (`Cash!J19`, `Cash!J61`, `VAT!G32:J35`,
 *     and `Cash` conditional formatting rules)
 *
 * Strictly read-only (`--dry-run`) by default. Pass `--apply` to execute writes.
 *
 * Usage:
 *   node scripts/cleanup-initial-tax-placeholders.mjs --include-template
 *   node scripts/cleanup-initial-tax-placeholders.mjs --client "The Anteroom"
 *   node scripts/cleanup-initial-tax-placeholders.mjs --include-template --apply
 * ============================================================================
 */

import fs from "fs";
import path from "path";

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
    apply: false,
    includeTemplate: false,
    client: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") opts.apply = true;
    else if (a === "--dry-run") opts.apply = false;
    else if (a === "--include-template") opts.includeTemplate = true;
    else if (a === "--client" && argv[i + 1]) opts.client = String(argv[++i]).trim();
  }
  return opts;
}

const DEFAULT_CLIENT_TEMPLATE_ID = "1KE0CRs8a92WMzyxy6rMZtr6d9D7cGMpUB3YLV89xjno";

function isVirtualSheetId(id) {
  const s = String(id || "").trim().toLowerCase();
  return !s || s.startsWith("sb-");
}

function isSentinelCfRule(rule) {
  const cond = rule?.booleanRule?.condition;
  if (!cond || cond.type !== "NUMBER_EQ") return false;
  const vals = Array.isArray(cond.values) ? cond.values : [];
  return vals.some((v) => {
    const s = String(v?.userEnteredValue ?? "").trim();
    return s === "50000" || s === "-1000000";
  });
}

const CT_PLACEHOLDER_RE = /(?<![0-9.])-1000000(?![0-9.])/g;

function replaceCtFormulaPlaceholder(rawFormula) {
  const str = String(rawFormula ?? "").trim();
  if (!str) return null;
  if (/(?<![0-9.])-1000000(?![0-9.])/.test(str)) {
    return str.replace(CT_PLACEHOLDER_RE, "0");
  }
  return null;
}

function replaceVatFormulaPlaceholder(rawVal) {
  if (typeof rawVal === "number") {
    return Math.abs(rawVal - 50000) < 0.01 ? 0 : null;
  }
  const str = String(rawVal ?? "").trim();
  if (!str) return null;
  if (/^=\s*if\s*\([^,]+,\s*50000\s*,\s*0\s*\)$/i.test(str)) {
    return str.replace(/,\s*50000\s*,/i, ",0,");
  }
  if (str === "50000") return 0;
  return null;
}

async function inspectAndCleanSheet(sheets, spreadsheetId, label, { apply = false, fixTemplateB63 = false } = {}) {
  const summary = {
    label,
    spreadsheetId,
    cellChanges: [],
    cfDeletes: [],
    error: null,
  };
  try {
    const ranges = fixTemplateB63
      ? ["Cash!J19", "Cash!J61", "Cash!B63", "VAT!G32:J35"]
      : ["Cash!J19", "Cash!J61", "VAT!G32:J35"];
    const [valResp, metaResp] = await Promise.all([
      sheets.spreadsheets.values.batchGet({
        spreadsheetId,
        ranges,
        valueRenderOption: "FORMULA",
      }),
      sheets.spreadsheets.get({
        spreadsheetId,
        fields: "sheets(properties(sheetId,title),conditionalFormats)",
      }),
    ]);

    const dataUpdates = [];
    const vrMap = new Map();
    for (const vr of valResp.data?.valueRanges || []) {
      const key = String(vr.range || "").split("!").slice(0, 2).join("!").replace(/^'([^']+)'!/, "$1!");
      vrMap.set(key, vr.values || []);
    }

    for (const cellRef of ["Cash!J19", "Cash!J61"]) {
      const cur = vrMap.get(cellRef)?.[0]?.[0];
      const next = replaceCtFormulaPlaceholder(cur);
      if (next !== null) {
        summary.cellChanges.push({ range: cellRef, from: cur, to: next });
        dataUpdates.push({ range: cellRef, values: [[next]] });
      }
    }

    if (fixTemplateB63) {
      const curB63 = vrMap.get("Cash!B63")?.[0]?.[0];
      if (curB63 === 0 || String(curB63 ?? "").trim() === "0") {
        const nextB63 = '=if(KeyInfo!$B$10="Transfers",0,if(KeyInfo!$B$8="Accrual",VAT!G$33,VAT!G$35))';
        summary.cellChanges.push({ range: "Cash!B63", from: curB63, to: nextB63 });
        dataUpdates.push({ range: "Cash!B63", values: [[nextB63]] });
      }
    }

    const vatGrid = vrMap.get("VAT!G32:J35") || [];
    const vatCols = ["G", "H", "I", "J"];
    for (let rOff = 0; rOff < 4; rOff++) {
      for (let cOff = 0; cOff < 4; cOff++) {
        const cur = vatGrid?.[rOff]?.[cOff];
        const next = replaceVatFormulaPlaceholder(cur);
        if (next !== null) {
          const range = `VAT!${vatCols[cOff]}${32 + rOff}`;
          summary.cellChanges.push({ range, from: cur, to: next });
          dataUpdates.push({ range, values: [[next]] });
        }
      }
    }

    // Conditional formatting cleanup on Cash tab (delete in descending index order!)
    const cashMeta = (metaResp.data?.sheets || []).find((s) => s.properties?.title === "Cash");
    const cashSheetId = cashMeta?.properties?.sheetId;
    const cfRules = Array.isArray(cashMeta?.conditionalFormats) ? cashMeta.conditionalFormats : [];
    const matchedRuleIndices = [];
    for (let i = 0; i < cfRules.length; i++) {
      if (isSentinelCfRule(cfRules[i])) {
        const valStr = cfRules[i].booleanRule.condition.values.map((v) => v.userEnteredValue).join(",");
        matchedRuleIndices.push({ index: i, value: valStr });
      }
    }
    summary.cfDeletes = matchedRuleIndices;

    if (apply) {
      if (dataUpdates.length > 0) {
        await sheets.spreadsheets.values.batchUpdate({
          spreadsheetId,
          requestBody: {
            valueInputOption: "USER_ENTERED",
            data: dataUpdates,
          },
        });
      }
      if (matchedRuleIndices.length > 0 && Number.isInteger(cashSheetId)) {
        const requests = matchedRuleIndices
          .map((m) => m.index)
          .sort((a, b) => b - a)
          .map((index) => ({
            deleteConditionalFormatRule: {
              sheetId: cashSheetId,
              index,
            },
          }));
        await sheets.spreadsheets.batchUpdate({
          spreadsheetId,
          requestBody: { requests },
        });
      }
    }
  } catch (err) {
    summary.error = err?.message || String(err);
  }
  return summary;
}

async function main() {
  loadEnvLocalIfNeeded();
  const opts = parseArgs(process.argv.slice(2));
  const modeLabel = opts.apply ? "APPLY" : "DRY-RUN";
  console.log(`=== Initial Tax Placeholder Cleanup [${modeLabel}] ===`);

  const { getSupabaseAdmin, fetchAllPagedRows } = await import("../services/supabaseClient.js");
  const { getPrimaryRawGoogleClients } = await import("../services/sheetsClient.js");
  const { resolveSupabaseSheetContext, commitDirectRelationalProjectionToEngine_ } = await import("../services/masterEngineService.js");
  const { invalidatePmaClientCache } = await import("../services/cacheService.js");
  const { checkSubZeroCashDips_, checkUnconfiguredInitialTaxPlaceholders_ } = await import("../services/proactiveChecks.js");
  const { escapeIlikeExact } = await import("../utils/helpers.js");

  const sb = getSupabaseAdmin();
  const { rawSheets: sheets } = getPrimaryRawGoogleClients();
  if (!sheets) throw new Error("Primary raw Google Sheets client unavailable.");
  const report = {
    mode: modeLabel,
    template: null,
    clients: [],
  };

  // 1. Template cleanup
  if (opts.includeTemplate) {
    const templateId = String(process.env.CLIENT_TEMPLATE_SHEET_ID || DEFAULT_CLIENT_TEMPLATE_ID).trim();
    report.template = await inspectAndCleanSheet(sheets, templateId, "CLIENT_TEMPLATE", {
      apply: opts.apply,
      fixTemplateB63: true,
    });
  }

  // 2. Load target clients
  let query = sb
    .from("clients")
    .select("id, client_name, status, client_sheet_id, master_sheet_id, metadata")
    .order("client_name", { ascending: true });
  if (opts.client) {
    query = query.ilike("client_name", escapeIlikeExact(opts.client));
  }
  const { data: clients, error: clErr } = await query;
  if (clErr) throw new Error(`Failed loading clients: ${clErr.message}`);

  const [cashAdjRes, vatSchedRes] = await Promise.all([
    fetchAllPagedRows(() =>
      sb
        .from("pulse_cash_adjustments")
        .select("id, client_id, sheet_row_num, sheet_col_idx, period_ym, formula, raw_value, numeric_value")
        .in("sheet_row_num", [19, 61])
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      sb
        .from("pulse_vat_schedules")
        .select("id, client_id, row_index, fy1_months, fy_months_by_index, raw_row")
        .in("row_index", [32, 33, 34, 35])
        .order("id", { ascending: true })
    ),
  ]);

  if (cashAdjRes?.error) throw new Error(`Failed loading pulse_cash_adjustments: ${cashAdjRes.error.message || cashAdjRes.error}`);
  if (vatSchedRes?.error) throw new Error(`Failed loading pulse_vat_schedules: ${vatSchedRes.error.message || vatSchedRes.error}`);

  for (const c of clients || []) {
    const cRep = {
      client: c.client_name,
      status: c.status,
      dbCashAdjChanges: [],
      dbVatChanges: [],
      dbSeriesCleaned: 0,
      sheet: null,
      recomputed: false,
      staleAlertCleared: 0,
    };

    // Inspect Supabase pulse_cash_adjustments
    const myAdjs = (cashAdjRes.data || []).filter((a) => a.client_id === c.id);
    const adjUpdates = [];
    for (const a of myAdjs) {
      const fStr = String(a.formula ?? "");
      const hasFormulaPh = /(?<![0-9.])-1000000(?![0-9.])/.test(fStr);
      const hasNumPh = a.numeric_value !== null && a.numeric_value !== undefined && Math.abs(Number(a.numeric_value) + 1000000) < 1;
      if (!hasFormulaPh && !hasNumPh) continue;

      const nextFormula = hasFormulaPh ? fStr.replace(CT_PLACEHOLDER_RE, "0") : fStr;
      const isTransfersFormula = nextFormula.toUpperCase().includes('KEYINFO!$B$10="TRANSFERS"');
      const nextRaw = hasNumPh ? (isTransfersFormula ? null : 0) : a.raw_value;
      const nextNum = hasNumPh ? (isTransfersFormula ? null : 0) : a.numeric_value;
      cRep.dbCashAdjChanges.push({
        id: a.id,
        row: a.sheet_row_num,
        ym: a.period_ym,
        fromFormula: fStr,
        toFormula: nextFormula,
        fromNum: a.numeric_value,
        toNum: nextNum,
      });
      adjUpdates.push({ id: a.id, formula: nextFormula, raw_value: nextRaw, numeric_value: nextNum });
    }

    // Inspect Supabase pulse_vat_schedules
    const myVat = (vatSchedRes.data || []).filter((v) => v.client_id === c.id);
    const vatUpdates = [];
    for (const vr of myVat) {
      const fy1 = Array.isArray(vr.fy1_months) ? [...vr.fy1_months] : [];
      const fy0Map =
        vr.fy_months_by_index && typeof vr.fy_months_by_index === "object" && !Array.isArray(vr.fy_months_by_index)
          ? { ...vr.fy_months_by_index }
          : null;
      const fy0Arr = fy0Map && Array.isArray(fy0Map["0"]) ? [...fy0Map["0"]] : null;
      const rawRow = Array.isArray(vr.raw_row) ? [...vr.raw_row] : [];
      let changed = false;

      for (let m = 0; m < 4; m++) {
        if (m < fy1.length && Math.abs(Number(fy1[m]) - 50000) < 0.01) {
          fy1[m] = 0;
          changed = true;
        }
        if (fy0Arr && m < fy0Arr.length && Math.abs(Number(fy0Arr[m]) - 50000) < 0.01) {
          fy0Arr[m] = 0;
          changed = true;
        }
        if (6 + m < rawRow.length) {
          const nextRaw = replaceVatFormulaPlaceholder(rawRow[6 + m]);
          if (nextRaw !== null) {
            rawRow[6 + m] = nextRaw;
            changed = true;
          }
        }
      }
      if (changed) {
        if (fy0Map && fy0Arr) fy0Map["0"] = fy0Arr;
        cRep.dbVatChanges.push({ id: vr.id, row: vr.row_index });
        vatUpdates.push({
          id: vr.id,
          fy1_months: fy1,
          ...(fy0Map ? { fy_months_by_index: fy0Map } : {}),
          raw_row: rawRow,
        });
      }
    }

    // Apply DB updates
    const dbChanged = adjUpdates.length > 0 || vatUpdates.length > 0;
    if (opts.apply && dbChanged) {
      for (const u of adjUpdates) {
        const { error } = await sb
          .from("pulse_cash_adjustments")
          .update({ formula: u.formula, raw_value: u.raw_value, numeric_value: u.numeric_value })
          .eq("client_id", c.id)
          .eq("id", u.id);
        if (error) throw new Error(`[${c.client_name}] Failed updating cash adjustment ${u.id}: ${error.message}`);
      }
      for (const u of vatUpdates) {
        const patch = { fy1_months: u.fy1_months, raw_row: u.raw_row };
        if (u.fy_months_by_index) patch.fy_months_by_index = u.fy_months_by_index;
        const { error } = await sb
          .from("pulse_vat_schedules")
          .update(patch)
          .eq("client_id", c.id)
          .eq("id", u.id);
        if (error) throw new Error(`[${c.client_name}] Failed updating vat schedule ${u.id}: ${error.message}`);
      }
    }

    // Check paired Google Sheet
    if (!isVirtualSheetId(c.client_sheet_id)) {
      cRep.sheet = await inspectAndCleanSheet(sheets, c.client_sheet_id, c.client_name, {
        apply: opts.apply,
        fixTemplateB63: false,
      });
    }

    // Recompute statements & metric series for affected clients
    const isLive = String(c.status || "").toLowerCase() === "live";
    if (opts.apply && dbChanged) {
      if (isLive) {
        const sbCtx = await resolveSupabaseSheetContext({ clientId: c.id, clientName: c.client_name }).catch(() => null);
        if (sbCtx?.clientId) {
          await commitDirectRelationalProjectionToEngine_(sbCtx, ["Cash", "VAT"], {
            deferComparisonRecompute: true,
          });
          await invalidatePmaClientCache(c.client_sheet_id || c.id, c.master_sheet_id || "", [
            "cash",
            "views",
            "dashboard",
            "all",
          ]).catch(() => {});
          cRep.recomputed = true;
        }
      } else {
        // Archived clients: zero residual -1000000 / 50000 tax metric_series rows directly
        const { data: badSeries, error: badSeriesErr } = await fetchAllPagedRows(() =>
          sb
            .from("pulse_metric_series")
            .select("id, metric_key, numeric_value")
            .eq("client_id", c.id)
            .eq("statement_scope", "cashflow")
            .in("metric_key", ["R19", "R21", "R61", "R63"])
            .order("id", { ascending: true })
        );
        if (badSeriesErr) throw new Error(`Failed loading tax metric_series for ${c.client_name}: ${badSeriesErr.message}`);
        const toZeroIds = (badSeries || [])
          .filter(
            (r) =>
              ((r.metric_key === "R19" || r.metric_key === "R61") && Math.abs(Number(r.numeric_value) + 1000000) < 1) ||
              ((r.metric_key === "R21" || r.metric_key === "R63") && Math.abs(Number(r.numeric_value) - 50000) < 1)
          )
          .map((r) => r.id);
        if (toZeroIds.length > 0) {
          const { error: seriesErr } = await sb
            .from("pulse_metric_series")
            .update({ numeric_value: 0 })
            .eq("client_id", c.id)
            .in("id", toZeroIds);
          if (seriesErr) {
            throw new Error(`Failed zeroing pulse_metric_series for ${c.client_name}: ${seriesErr.message}`);
          }
          cRep.dbSeriesCleaned = toZeroIds.length;
        }
      }
    }

    // Re-evaluate & clean stale alert_memory rows for live clients that no longer trigger
    if (opts.apply && isLive) {
      const subZeroNow = await checkSubZeroCashDips_({ supabase: sb, clientId: c.id, clientName: c.client_name }).catch(() => null);
      if (Array.isArray(subZeroNow) && subZeroNow.length === 0) {
        const { data: delRows, error: delSubErr } = await sb
          .from("alert_memory")
          .delete()
          .eq("client_name", c.client_name)
          .eq("alert_type", "sub_zero_cash_dip")
          .select("id");
        if (delSubErr) {
          console.warn(`[cleanup-initial-tax-placeholders] Failed clearing sub_zero_cash_dip alert_memory for ${c.client_name}:`, delSubErr.message);
        }
        cRep.staleAlertCleared += (delRows || []).length;
      }
      const taxNow = await checkUnconfiguredInitialTaxPlaceholders_({ supabase: sb, clientId: c.id, clientName: c.client_name }).catch(() => null);
      if (Array.isArray(taxNow) && taxNow.length === 0) {
        const { data: delTax, error: delTaxErr } = await sb
          .from("alert_memory")
          .delete()
          .eq("client_name", c.client_name)
          .eq("alert_type", "unconfigured_initial_tax_placeholder")
          .select("id");
        if (delTaxErr) {
          console.warn(`[cleanup-initial-tax-placeholders] Failed clearing unconfigured_initial_tax_placeholder alert_memory for ${c.client_name}:`, delTaxErr.message);
        }
        cRep.staleAlertCleared += (delTax || []).length;
      }
    }

    report.clients.push(cRep);
  }

  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

main().catch((err) => {
  console.error("Cleanup failed:", err);
  process.exit(1);
});

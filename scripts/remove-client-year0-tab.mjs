/**
 * ============================================================================
 * PULSE PHASE 2 (HORIZON EXTENSION): CLIENT SHEET RETIRED TABS CLEANUP CLI
 * ============================================================================
 * Removes deprecated legacy tabs (`Year0Data`, `Report`, `DataForReport`,
 * `Welcome`, `AppData`, `Monthly`, `Sessions`, `AppLog`, `GPbyPL`) from an explicitly named Client Google Sheet
 * (`--client "<Name>"`), the Client Template (`--template`), and/or all linked
 * client Google Sheets (`--all-clients`) via the raw Google Sheets API
 * (`rawSheets`), and strips matching tab snapshots from
 * `pulse_sheet_bridge_baselines` (and `provisioning_template_snapshots` if
 * `--template --apply` is used).
 *
 * Security & Safety (`AGENTS.md` Rule 15):
 *   - Strictly defaults to `--dry-run` (requires explicit `--apply` to mutate).
 *   - Requires at least one of `--client "<Name>"`, `--template`, or `--all-clients`.
 *
 * Usage:
 *   node scripts/remove-client-year0-tab.mjs --client "APPTEST"
 *   node scripts/remove-client-year0-tab.mjs --template --all-clients
 *   node scripts/remove-client-year0-tab.mjs --template --all-clients --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";

export const RETIRED_CLIENT_TABS = ["Year0Data", "Report", "DataForReport", "Welcome", "AppData", "Monthly", "Sessions", "AppLog", "GPbyPL"];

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

export function parseCliArgs(argv = []) {
  const opts = {
    clientName: "",
    template: false,
    allClients: false,
    dryRun: true,
    apply: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i] || "").trim();
    if (a === "--apply") {
      opts.apply = true;
      opts.dryRun = false;
    } else if (a === "--dry-run") {
      opts.apply = false;
      opts.dryRun = true;
    } else if (a === "--template") {
      opts.template = true;
    } else if (a === "--all-clients") {
      opts.allClients = true;
    } else if (a === "--client" && argv[i + 1]) {
      opts.clientName = String(argv[++i]).trim();
    } else if (a.startsWith("--client=")) {
      opts.clientName = a.slice("--client=".length).trim();
    }
  }
  return opts;
}

async function processSpreadsheetTarget_({
  rawSheets,
  supabase,
  targetName,
  spreadsheetId,
  ctx = null,
  isTemplate = false,
  dryRun = true,
  loadBaselineRecord_,
  saveBaselineRecord_,
}) {
  const metaResp = await rawSheets.spreadsheets.get({
    spreadsheetId,
    fields: "properties.title,sheets.properties(sheetId,title,hidden)",
  });
  const sheetTitle = metaResp?.data?.properties?.title || spreadsheetId;
  const allSheets = metaResp?.data?.sheets || [];
  const retiredSet = new Set(RETIRED_CLIENT_TABS);
  const targetTabs = allSheets
    .filter((s) => retiredSet.has(s?.properties?.title))
    .map((s) => ({
      title: s.properties.title,
      sheetId: s.properties.sheetId,
      hidden: Boolean(s.properties.hidden),
    }));

  const baseline = !isTemplate && ctx ? await loadBaselineRecord_(supabase, ctx).catch(() => null) : null;
  const baselineRetiredKeys = RETIRED_CLIENT_TABS.filter((t) =>
    Boolean(baseline?.tabs && Object.prototype.hasOwnProperty.call(baseline.tabs, t))
  );

  const summary = {
    mode: dryRun ? "DRY_RUN" : "APPLY",
    isTemplate,
    targetName,
    spreadsheetId,
    spreadsheetTitle: sheetTitle,
    tabCountBefore: allSheets.length,
    retiredTabsFound: targetTabs,
    baselineRetiredKeys,
    deletedTabs: [],
    snapshotCleaned: false,
  };

  if (dryRun) {
    return summary;
  }

  const deleteRequests = targetTabs
    .filter((t) => Number.isInteger(t.sheetId))
    .map((t) => ({ deleteSheet: { sheetId: t.sheetId } }));

  if (deleteRequests.length > 0) {
    await rawSheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests: deleteRequests },
    });
    summary.deletedTabs = targetTabs.map((t) => t.title);
  }

  if (!isTemplate && baselineRetiredKeys.length > 0 && baseline?.tabs && ctx) {
    const nextTabs = { ...baseline.tabs };
    for (const k of baselineRetiredKeys) delete nextTabs[k];
    await saveBaselineRecord_(supabase, ctx, { ...baseline, tabs: nextTabs });
  }

  if (isTemplate) {
    const { data: snapRow } = await supabase
      .from("system_config")
      .select("value")
      .eq("key", "provisioning_template_snapshots")
      .maybeSingle();
    if (snapRow?.value && typeof snapRow.value === "object") {
      const nextVal = JSON.parse(JSON.stringify(snapRow.value));
      let changed = false;
      for (const branchKey of ["clientTabs", "client"]) {
        if (nextVal[branchKey] && typeof nextVal[branchKey] === "object") {
          for (const t of RETIRED_CLIENT_TABS) {
            if (Object.prototype.hasOwnProperty.call(nextVal[branchKey], t)) {
              delete nextVal[branchKey][t];
              changed = true;
            }
          }
        }
      }
      if (changed) {
        const { error: snapUpdErr } = await supabase
          .from("system_config")
          .update({ value: nextVal, updated_at: new Date().toISOString() })
          .eq("key", "provisioning_template_snapshots");
        if (snapUpdErr) {
          throw new Error(`Failed updating provisioning_template_snapshots: ${snapUpdErr.message}`);
        }
        summary.snapshotCleaned = true;
      }
    }
  }

  return summary;
}

async function main() {
  loadEnvLocalIfNeeded();
  const opts = parseCliArgs(process.argv.slice(2));

  if (!opts.clientName && !opts.template && !opts.allClients) {
    console.error(
      'Error: at least one of --client "<Name>", --template, or --all-clients is required (defaults to --dry-run; pass --apply to execute).'
    );
    process.exit(1);
  }

  const [{ getSupabaseAdmin }, { resolveSupabaseSheetContext, isVirtualSupabaseSheetId }, { getPrimaryRawGoogleClients }, { loadBaselineRecord_, saveBaselineRecord_ }] =
    await Promise.all([
      import("../services/supabaseClient.js"),
      import("../services/masterEngineCore.js"),
      import("../services/sheetsClient.js"),
      import("../services/clientSheetBridgeService.js"),
    ]);

  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const { rawSheets } = getPrimaryRawGoogleClients();
  if (!rawSheets) {
    throw new Error("Raw Google Sheets Service Account client unavailable.");
  }

  const targets = [];

  if (opts.template) {
    const { data: tplRow, error: tplErr } = await supabase
      .from("system_config")
      .select("value")
      .eq("key", "client_provisioning_templates")
      .maybeSingle();
    if (tplErr) throw new Error(`Failed loading template config: ${tplErr.message}`);
    const tplId = String(tplRow?.value?.clientTemplateId || "").trim();
    if (!tplId) throw new Error("clientTemplateId not configured in system_config.");
    targets.push({ targetName: "[TEMPLATE] Client Template", spreadsheetId: tplId, isTemplate: true, ctx: null });
  }

  if (opts.allClients) {
    const { data: rows, error: cliErr } = await supabase
      .from("clients")
      .select("id, client_name, client_sheet_id, status, metadata")
      .order("client_name", { ascending: true });
    if (cliErr) throw new Error(`Failed loading clients: ${cliErr.message}`);
    for (const row of rows || []) {
      const sid = String(row?.client_sheet_id || "").trim();
      if (!sid || isVirtualSupabaseSheetId(sid)) continue;
      const ctx = await resolveSupabaseSheetContext({ clientName: row.client_name }).catch(() => null);
      targets.push({
        targetName: row.client_name,
        spreadsheetId: sid,
        isTemplate: false,
        ctx,
      });
    }
  } else if (opts.clientName) {
    const ctx = await resolveSupabaseSheetContext({ clientName: opts.clientName });
    if (!ctx?.clientId) {
      throw new Error(`Client "${opts.clientName}" not found in Supabase.`);
    }
    if (!ctx.clientSheetId || isVirtualSupabaseSheetId(ctx.clientSheetId)) {
      console.log(`[dryRun=${opts.dryRun}] "${ctx.clientName}" has no Google Client Sheet linked.`);
      return;
    }
    targets.push({
      targetName: ctx.clientName,
      spreadsheetId: ctx.clientSheetId,
      isTemplate: false,
      ctx,
    });
  }

  const results = [];
  for (const t of targets) {
    const res = await processSpreadsheetTarget_({
      rawSheets,
      supabase,
      targetName: t.targetName,
      spreadsheetId: t.spreadsheetId,
      ctx: t.ctx,
      isTemplate: t.isTemplate,
      dryRun: opts.dryRun,
      loadBaselineRecord_,
      saveBaselineRecord_,
    });
    results.push(res);
  }

  console.log(JSON.stringify({ mode: opts.dryRun ? "DRY_RUN" : "APPLY", count: results.length, results }, null, 2));
}

const isDirectRun =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  import.meta.url.endsWith(path.basename(process.argv[1]).replace(/\\/g, "/"));

if (isDirectRun) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error("remove-client-year0-tab failed:", err);
      process.exit(1);
    });
}

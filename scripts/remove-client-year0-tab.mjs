/**
 * ============================================================================
 * PULSE PHASE 2 (HORIZON EXTENSION): CLIENT SHEET `Year0Data` TAB CLEANUP CLI
 * ============================================================================
 * Removes the deprecated `Year0Data` tab from an explicitly named Client
 * Google Sheet (`--client "<Name>"`) and strips `tabs.Year0Data` from its
 * `pulse_sheet_bridge_baselines` snapshot. Year 0 data lives permanently in
 * Supabase (`pulse_year0_lines`) for Pulse and P&L reporting.
 *
 * Security & Safety (`AGENTS.md` Rules 8 & 15):
 *   - Strictly defaults to `--dry-run` (requires explicit `--apply` to mutate).
 *   - Requires explicit `--client "<Name>"` (refuses mass/fleet execution).
 *
 * Usage:
 *   node scripts/remove-client-year0-tab.mjs --client "APPTEST"
 *   node scripts/remove-client-year0-tab.mjs --client "APPTEST" --apply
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

export function parseCliArgs(argv = []) {
  const opts = {
    clientName: "",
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
    } else if (a === "--client" && argv[i + 1]) {
      opts.clientName = String(argv[++i]).trim();
    } else if (a.startsWith("--client=")) {
      opts.clientName = a.slice("--client=".length).trim();
    }
  }
  return opts;
}

async function main() {
  loadEnvLocalIfNeeded();
  const opts = parseCliArgs(process.argv.slice(2));

  if (!opts.clientName) {
    console.error('Error: --client "<Client Name>" is required (defaults to --dry-run; pass --apply to execute).');
    process.exit(1);
  }

  const [{ getSupabaseAdmin }, { resolveSupabaseSheetContext, isVirtualSupabaseSheetId }, { getSheetsClient }, { loadBaselineRecord_, saveBaselineRecord_ }] =
    await Promise.all([
      import("../services/supabaseClient.js"),
      import("../services/masterEngineCore.js"),
      import("../services/sheetsClient.js"),
      import("../services/clientSheetBridgeService.js"),
    ]);

  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");

  const ctx = await resolveSupabaseSheetContext({ clientName: opts.clientName });
  if (!ctx?.clientId) {
    throw new Error(`Client "${opts.clientName}" not found in Supabase.`);
  }
  if (!ctx.clientSheetId || isVirtualSupabaseSheetId(ctx.clientSheetId)) {
    console.log(`[dryRun=${opts.dryRun}] "${ctx.clientName}" has no Google Client Sheet linked. Nothing to remove.`);
    return;
  }

  const sheets = await getSheetsClient();
  const metaResp = await sheets.spreadsheets.get({
    spreadsheetId: ctx.clientSheetId,
    fields: "properties.title,sheets.properties(sheetId,title)",
  });
  const sheetTitle = metaResp?.data?.properties?.title || ctx.clientSheetId;
  const allSheets = metaResp?.data?.sheets || [];
  const targetTab = allSheets.find((s) => s?.properties?.title === "Year0Data");

  const baseline = await loadBaselineRecord_(supabase, ctx).catch(() => null);
  const hasBaselineYear0 = Boolean(baseline?.tabs && Object.prototype.hasOwnProperty.call(baseline.tabs, "Year0Data"));

  console.log(JSON.stringify({
    mode: opts.dryRun ? "DRY_RUN" : "APPLY",
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    clientSheetId: ctx.clientSheetId,
    spreadsheetTitle: sheetTitle,
    tabCountBefore: allSheets.length,
    year0TabPresent: Boolean(targetTab),
    year0SheetId: targetTab?.properties?.sheetId ?? null,
    baselineHasYear0Tab: hasBaselineYear0,
  }, null, 2));

  if (opts.dryRun) {
    console.log('Dry-run complete (0 mutations). Re-run with "--apply" to remove Year0Data.');
    return;
  }

  if (targetTab && Number.isInteger(targetTab.properties?.sheetId)) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: ctx.clientSheetId,
      requestBody: {
        requests: [{ deleteSheet: { sheetId: targetTab.properties.sheetId } }],
      },
    });
    console.log(`Deleted "Year0Data" (sheetId=${targetTab.properties.sheetId}) from "${sheetTitle}".`);
  } else {
    console.log(`"Year0Data" tab already absent from "${sheetTitle}".`);
  }

  if (hasBaselineYear0 && baseline?.tabs) {
    const nextTabs = { ...baseline.tabs };
    delete nextTabs.Year0Data;
    await saveBaselineRecord_(supabase, ctx, { ...baseline, tabs: nextTabs });
    console.log(`Removed tabs.Year0Data from pulse_sheet_bridge_baselines for "${ctx.clientName}".`);
  }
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

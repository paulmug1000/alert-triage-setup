/**
 * ============================================================================
 * PULSE: DELETE RETIRED & UNREFERENCED CLIENT SHEET TABS
 * ============================================================================
 * Idempotent, --dry-run by default (--apply required to mutate).
 *
 * Deletes the following retired / unreferenced tabs across the Client Template
 * and live bridged Client Google Sheets:
 *   Sessions, AppLog, GPbyPL, MthlyClient, Report-SSC,
 *   ConfirmedUS, PipelineUS, OutgoingsUS, Copy of Dashboard, Copy of Outgoings
 *
 * Safety invariants:
 *   1. Pre-flight scans ALL kept tabs (formulas, INDIRECT, charts, conditional
 *      formats, and namedRanges) for any incoming reference to a target tab.
 *      Fails closed (`BLOCKED`) before deleting if any reference exists.
 *   2. Captures baseline fatal formula errors across all kept tabs before
 *      deletion, deletes matched tabs, waits 3s, and verifies zero new
 *      fatal formula errors (`#REF!`, `#ERROR!`, `#NAME?`, `#VALUE!`, `#NUM!`).
 *   3. Cleans deleted tab keys from `pulse_sheet_bridge_baselines` (client
 *      targets) and `system_config.provisioning_template_snapshots` (template).
 *
 * Usage:
 *   cd pulse-management-system
 *   node --env-file=.env.local scripts/delete-retired-client-tabs.mjs --template --all-clients
 *   node --env-file=.env.local scripts/delete-retired-client-tabs.mjs --only=APPTEST --apply
 *   node --env-file=.env.local scripts/delete-retired-client-tabs.mjs --template --all-clients --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";

export const DEFAULT_CLIENT_TEMPLATE_ID = "1KE0CRs8a92WMzyxy6rMZtr6d9D7cGMpUB3YLV89xjno";

export const TARGET_DELETE_TABS = [
  "Sessions",
  "AppLog",
  "GPbyPL",
  "MthlyClient",
  "Report-SSC",
  "ConfirmedUS",
  "PipelineUS",
  "OutgoingsUS",
  "Copy of Dashboard",
  "Copy of Outgoings",
];

export const FATAL_SHEET_ERRORS = new Set(["#REF!", "#ERROR!", "#NAME?", "#VALUE!", "#NUM!"]);

const RECALC_WAIT_MS = 3000;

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
    apply: false,
    dryRun: true,
    template: false,
    allClients: false,
    only: "",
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
    } else if (a === "--only" && argv[i + 1]) {
      opts.only = String(argv[++i]).trim();
    } else if (a.startsWith("--only=")) {
      opts.only = a.slice("--only=".length).trim();
    }
  }
  return opts;
}

export function matchTabsToDelete(sheetPropsList = [], targetTabNames = TARGET_DELETE_TABS) {
  const wantedLower = new Set(
    (Array.isArray(targetTabNames) ? targetTabNames : [])
      .map((t) => String(t || "").trim().toLowerCase())
      .filter(Boolean)
  );
  const matched = [];
  for (const s of Array.isArray(sheetPropsList) ? sheetPropsList : []) {
    const props = s?.properties || s;
    const title = String(props?.title || "").trim();
    if (!title) continue;
    if (wantedLower.has(title.toLowerCase())) {
      matched.push({
        sheetId: props.sheetId,
        title: props.title,
        hidden: Boolean(props.hidden),
      });
    }
  }
  return matched;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function colIdx1ToLetter(col1) {
  let n = Number(col1) || 1;
  let s = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export function findIncomingTabReferences({
  targetTabs = [],
  keptTabFormulasByTab = {},
  keptSheetsMeta = [],
  namedRanges = [],
} = {}) {
  const refs = [];
  const targets = (Array.isArray(targetTabs) ? targetTabs : [])
    .map((t) => ({ sheetId: t.sheetId, title: String(t.title || "") }))
    .filter((t) => t.title);
  if (targets.length === 0) return { refs, blocked: false };

  const sortedTitles = [...targets]
    .map((t) => t.title)
    .sort((a, b) => b.length - a.length);
  const escapedUnion = sortedTitles.map(escapeRegExp).join("|");
  const directRefRe = new RegExp(`(?:^|[^A-Za-z0-9_])'?(${escapedUnion})'?!`, "gi");
  const targetByLower = new Map(targets.map((t) => [t.title.toLowerCase(), t.title]));
  const targetBySheetId = new Map(
    targets.filter((t) => t.sheetId !== undefined && t.sheetId !== null).map((t) => [Number(t.sheetId), t.title])
  );

  for (const [srcTab, rows] of Object.entries(keptTabFormulasByTab || {})) {
    if (targetByLower.has(String(srcTab || "").trim().toLowerCase())) continue;
    for (let r = 0; r < (rows || []).length; r++) {
      const row = rows[r] || [];
      for (let c = 0; c < row.length; c++) {
        const val = row[c];
        if (typeof val !== "string" || !val.startsWith("=")) continue;
        const cell = `${colIdx1ToLetter(c + 1)}${r + 1}`;
        directRefRe.lastIndex = 0;
        let m;
        const matchedThisCell = new Set();
        while ((m = directRefRe.exec(val)) !== null) {
          const targetTitle = targetByLower.get(String(m[1] || "").toLowerCase());
          if (targetTitle && !matchedThisCell.has(targetTitle)) {
            matchedThisCell.add(targetTitle);
            refs.push({ kind: "formula", srcTab, cell, targetTab: targetTitle, formula: val.slice(0, 140) });
          }
        }
        if (/INDIRECT/i.test(val)) {
          for (const t of targets) {
            if (matchedThisCell.has(t.title)) continue;
            const indirectRe = new RegExp(`(?:^|[^A-Za-z0-9_])${escapeRegExp(t.title)}(?:[^A-Za-z0-9_]|$)`, "i");
            if (indirectRe.test(val)) {
              matchedThisCell.add(t.title);
              refs.push({ kind: "indirect", srcTab, cell, targetTab: t.title, formula: val.slice(0, 140) });
            }
          }
        }
      }
    }
  }

  for (const s of Array.isArray(keptSheetsMeta) ? keptSheetsMeta : []) {
    const srcTab = String(s?.properties?.title || "");
    if (targetByLower.has(srcTab.trim().toLowerCase())) continue;
    for (const metaKey of ["charts", "conditionalFormats"]) {
      const items = Array.isArray(s?.[metaKey]) ? s[metaKey] : [];
      if (items.length === 0) continue;
      const jsonStr = JSON.stringify(items);
      for (const [sid, tTitle] of targetBySheetId.entries()) {
        if (jsonStr.includes(`"sheetId":${sid}`)) {
          refs.push({ kind: metaKey, srcTab, cell: null, targetTab: tTitle, formula: `sheetId=${sid}` });
        }
      }
    }
  }

  for (const nr of Array.isArray(namedRanges) ? namedRanges : []) {
    const sid = nr?.range?.sheetId;
    if (sid !== undefined && sid !== null && targetBySheetId.has(Number(sid))) {
      refs.push({
        kind: "namedRange",
        srcTab: nr.name || "(namedRange)",
        cell: null,
        targetTab: targetBySheetId.get(Number(sid)),
        formula: `namedRange=${nr.name || ""}`,
      });
    }
  }

  return { refs, blocked: refs.length > 0 };
}

function quoteSheetName(name) {
  return `'${String(name).replace(/'/g, "''")}'`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function scanKeptTabs(rawSheets, spreadsheetId, keptTabNames, withRetry, { includeFormulas = true } = {}) {
  const formulasByTab = {};
  const fatalErrors = new Set();

  for (let i = 0; i < keptTabNames.length; i += 8) {
    const chunk = keptTabNames.slice(i, i + 8);
    const ranges = chunk.map((t) => quoteSheetName(t));
    const [fResp, vResp] = await Promise.all([
      includeFormulas
        ? withRetry(() =>
            rawSheets.spreadsheets.values.batchGet({
              spreadsheetId,
              ranges,
              valueRenderOption: "FORMULA",
            })
          )
        : Promise.resolve(null),
      withRetry(() =>
        rawSheets.spreadsheets.values.batchGet({
          spreadsheetId,
          ranges,
          valueRenderOption: "FORMATTED_VALUE",
        })
      ),
    ]);

    const fVrs = fResp?.data?.valueRanges || [];
    const vVrs = vResp?.data?.valueRanges || [];
    for (let ti = 0; ti < chunk.length; ti++) {
      const tab = chunk[ti];
      if (includeFormulas) {
        formulasByTab[tab] = fVrs[ti]?.values || [];
      }
      const vRows = vVrs[ti]?.values || [];
      for (let r = 0; r < vRows.length; r++) {
        const vRow = vRows[r] || [];
        for (let c = 0; c < vRow.length; c++) {
          const vStr = String(vRow[c] ?? "").trim();
          if (FATAL_SHEET_ERRORS.has(vStr)) {
            fatalErrors.add(`${tab}!${colIdx1ToLetter(c + 1)}${r + 1}=${vStr}`);
          }
        }
      }
    }
  }

  return { formulasByTab, fatalErrors };
}

async function resolveTargets(supabase, opts, resolveSupabaseSheetContext) {
  const { data: tplRow, error: tplErr } = await supabase
    .from("system_config")
    .select("value")
    .eq("key", "client_provisioning_templates")
    .maybeSingle();
  if (tplErr) throw new Error(`Failed loading client_provisioning_templates: ${tplErr.message}`);
  const templateId = String(tplRow?.value?.clientTemplateId || DEFAULT_CLIENT_TEMPLATE_ID).trim();

  const onlyLower = String(opts.only || "").trim().toLowerCase();
  const targets = [];

  if (opts.template || onlyLower === "client_template") {
    targets.push({
      name: "CLIENT_TEMPLATE",
      spreadsheetId: templateId,
      isTemplate: true,
      ctx: null,
    });
  }

  if (opts.allClients || (onlyLower && onlyLower !== "client_template")) {
    const { data: rows, error: cliErr } = await supabase
      .from("clients")
      .select("id, client_name, client_sheet_id, status, metadata")
      .eq("status", "live")
      .order("client_name", { ascending: true });
    if (cliErr) throw new Error(`Failed loading live clients: ${cliErr.message}`);

    for (const row of rows || []) {
      const sid = String(row?.client_sheet_id || "").trim();
      if (!sid || sid.startsWith("sb-")) continue;
      if (onlyLower && String(row.client_name || "").trim().toLowerCase() !== onlyLower) continue;
      const ctx = await resolveSupabaseSheetContext({ clientName: row.client_name }).catch(() => null);
      targets.push({
        name: row.client_name,
        spreadsheetId: sid,
        isTemplate: false,
        ctx,
      });
    }
  }

  return targets;
}

async function cleanBaselinesAndSnapshots({
  supabase,
  target,
  deletedTabNames,
  loadBaselineRecord_,
  saveBaselineRecord_,
}) {
  if (deletedTabNames.length === 0) return false;
  if (!target.isTemplate && target.ctx) {
    const baseline = await loadBaselineRecord_(supabase, target.ctx).catch(() => null);
    if (baseline?.tabs && typeof baseline.tabs === "object") {
      const nextTabs = { ...baseline.tabs };
      let changed = false;
      for (const t of deletedTabNames) {
        if (Object.prototype.hasOwnProperty.call(nextTabs, t)) {
          delete nextTabs[t];
          changed = true;
        }
      }
      if (changed) {
        await saveBaselineRecord_(supabase, target.ctx, { ...baseline, tabs: nextTabs });
        return true;
      }
    }
    return false;
  }

  if (target.isTemplate) {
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
          for (const t of deletedTabNames) {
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
        return true;
      }
    }
  }
  return false;
}

async function processTarget({
  target,
  opts,
  rawSheets,
  supabase,
  withRetry,
  loadBaselineRecord_,
  saveBaselineRecord_,
}) {
  const meta = await withRetry(() =>
    rawSheets.spreadsheets.get({
      spreadsheetId: target.spreadsheetId,
      fields: "properties.title,namedRanges,sheets(properties(sheetId,title,hidden),charts,conditionalFormats)",
    })
  );
  const allSheets = meta?.data?.sheets || [];
  const matched = matchTabsToDelete(allSheets, TARGET_DELETE_TABS);
  if (matched.length === 0) {
    return {
      target: target.name,
      status: "ALREADY_DONE",
      tabsToDelete: [],
      deletedTabs: [],
      newFatalErrors: [],
    };
  }

  const matchedTitleSet = new Set(matched.map((t) => t.title));
  const keptSheetsMeta = allSheets.filter((s) => !matchedTitleSet.has(s?.properties?.title));
  const keptTabNames = keptSheetsMeta.map((s) => s?.properties?.title).filter(Boolean);

  const preScan = await scanKeptTabs(rawSheets, target.spreadsheetId, keptTabNames, withRetry, {
    includeFormulas: true,
  });

  const incoming = findIncomingTabReferences({
    targetTabs: matched,
    keptTabFormulasByTab: preScan.formulasByTab,
    keptSheetsMeta,
    namedRanges: meta?.data?.namedRanges || [],
  });

  if (incoming.blocked) {
    return {
      target: target.name,
      status: "BLOCKED",
      tabsToDelete: matched.map((t) => t.title),
      incomingRefs: incoming.refs,
      deletedTabs: [],
    };
  }

  if (opts.dryRun) {
    return {
      target: target.name,
      status: "READY",
      tabsToDelete: matched.map((t) => t.title),
      baselineFatalErrorCount: preScan.fatalErrors.size,
    };
  }

  await withRetry(() =>
    rawSheets.spreadsheets.batchUpdate({
      spreadsheetId: target.spreadsheetId,
      requestBody: {
        requests: matched.map((t) => ({ deleteSheet: { sheetId: t.sheetId } })),
      },
    })
  );
  const deletedTabs = matched.map((t) => t.title);

  const cleanedMeta = await cleanBaselinesAndSnapshots({
    supabase,
    target,
    deletedTabNames: deletedTabs,
    loadBaselineRecord_,
    saveBaselineRecord_,
  });

  await sleep(RECALC_WAIT_MS);
  const postScan = await scanKeptTabs(rawSheets, target.spreadsheetId, keptTabNames, withRetry, {
    includeFormulas: false,
  });
  const newFatalErrors = [...postScan.fatalErrors].filter((err) => !preScan.fatalErrors.has(err));

  return {
    target: target.name,
    status: newFatalErrors.length === 0 ? "APPLIED_VERIFIED" : "POST_DELETE_ERROR",
    deletedTabs,
    cleanedMeta,
    newFatalErrors,
  };
}

async function main() {
  loadEnvLocalIfNeeded();
  const opts = parseCliArgs(process.argv.slice(2));

  if (!opts.template && !opts.allClients && !opts.only) {
    console.error(
      'Error: pass at least one of --template, --all-clients, or --only="<Name>" (defaults to --dry-run; pass --apply to execute).'
    );
    process.exit(1);
  }

  const [
    { getSupabaseAdmin },
    { resolveSupabaseSheetContext },
    { getPrimaryRawGoogleClients, withRetry },
    { loadBaselineRecord_, saveBaselineRecord_ },
  ] = await Promise.all([
    import("../services/supabaseClient.js"),
    import("../services/masterEngineCore.js"),
    import("../services/sheetsClient.js"),
    import("../services/clientSheetBridgeService.js"),
  ]);

  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase admin client unavailable.");
  const { rawSheets } = getPrimaryRawGoogleClients();
  if (!rawSheets) throw new Error("Raw Google Sheets Service Account client unavailable.");

  const targets = await resolveTargets(supabase, opts, resolveSupabaseSheetContext);
  if (targets.length === 0) {
    console.log("No matching targets found.");
    process.exit(0);
  }

  console.log(
    `\n=== Delete Retired Client Tabs (${opts.apply ? "APPLY" : "DRY-RUN"}, targets=${targets.length}) ===`
  );

  const results = [];
  let hasFailure = false;
  for (const target of targets) {
    console.log(`\n-> Processing ${target.name} (${target.spreadsheetId})...`);
    const res = await processTarget({
      target,
      opts,
      rawSheets,
      supabase,
      withRetry,
      loadBaselineRecord_,
      saveBaselineRecord_,
    });
    results.push(res);
    console.log("  Result:", JSON.stringify(res));
    if (res.status === "BLOCKED" || res.status === "POST_DELETE_ERROR") {
      hasFailure = true;
    }
  }

  console.log("\n=== SUMMARY ===");
  for (const r of results) {
    console.log(`  ${r.target}: ${r.status}${r.tabsToDelete?.length ? ` [${r.tabsToDelete.join(", ")}]` : r.deletedTabs?.length ? ` [deleted: ${r.deletedTabs.join(", ")}]` : ""}`);
  }
  process.exit(hasFailure ? 1 : 0);
}

const isDirectRun =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  import.meta.url.endsWith(path.basename(process.argv[1]).replace(/\\/g, "/"));

if (isDirectRun) {
  main().catch((err) => {
    console.error("delete-retired-client-tabs failed:", err);
    process.exit(1);
  });
}

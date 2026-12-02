/**
 * ============================================================================
 * REPAIR FORMULA ERRORS: THRIVE SALARIES & GET BETTER MASTER KEYINFO
 * ============================================================================
 * Targeted repair for two verified critical formula errors:
 *   1. Thrive Recruitment Marketing (`Salaries!J360:JC360` & `Salaries!I361:JC362`):
 *      Clears static hardcoded overrides blocking the array spill `I360 = ={I73:JC75}`,
 *      then syncs `pulse_client_tab_blueprints` and `pulse_sheet_bridge_baselines`.
 *   2. Get Better (Master Sheet `KeyInfo!I32`):
 *      Clears literal hardcoded string `"#REF! ()"` under "Unique lead sources:",
 *      then syncs `pulse_master_sync_configs.master_key_info_grid`.
 *
 * Defaults to `--dry-run`. Pass `--apply` to execute live writes.
 *
 * Usage:
 *   node --env-file=.env.local scripts/repair-formula-errors-thrive-getbetter.mjs [--target "all"|"thrive"|"getbetter"] [--dry-run|--apply]
 */

import { createClient } from "@supabase/supabase-js";
import { google } from "googleapis";
import {
  isBlueprintV2FormulasPayload,
  expandFormulasGridV2_,
  resolveSupabaseSheetContext,
  invalidateMasterEngineCache,
  bumpCrossInstanceTabRevision_,
} from "../services/masterEngineService.js";
import {
  saveNativeClientTabBlueprint,
  loadNativeClientTabRecordsBatch,
  invalidateClientNativeCalcCache,
} from "../services/nativeClientCalcService.js";
import { recalculateClientGrids } from "../services/gasRuntime/clientFormulaEngine.js";
import { withClientSheetBridgeLock } from "../services/clientSheetBridgeService.js";
import { redisClient } from "../services/redisClient.js";

const CRIT_ERROR_RE = /^#(REF!|ERROR!|NAME\?|VALUE!|NUM!)/i;

function parseCliArgs(argv) {
  let targetArg = "all";
  let apply = false;
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") apply = true;
    else if (a === "--dry-run") apply = false;
    else if (a === "--target" && i + 1 < argv.length) {
      targetArg = String(argv[++i] || "").trim().toLowerCase();
    } else if (a.startsWith("--target=")) {
      targetArg = String(a.slice("--target=".length) || "").trim().toLowerCase();
    }
  }
  return { targetArg, apply };
}

function getDirectGoogleClients() {
  const email = process.env.SERVICE_ACCOUNT_EMAIL;
  const rawKey = process.env.SERVICE_ACCOUNT_PRIVATE_KEY;
  if (!email || !rawKey) {
    throw new Error("Missing SERVICE_ACCOUNT_EMAIL or SERVICE_ACCOUNT_PRIVATE_KEY in environment.");
  }
  const auth = new google.auth.JWT({
    email,
    key: rawKey.replace(/\\n/g, "\n"),
    scopes: [
      "https://www.googleapis.com/auth/spreadsheets",
      "https://www.googleapis.com/auth/drive.readonly",
    ],
  });
  return {
    sheets: google.sheets({ version: "v4", auth }),
    drive: google.drive({ version: "v3", auth }),
  };
}

async function withRetry(fn, retries = 4, delayMs = 800) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const code = Number(err?.code || err?.status || err?.response?.status || 0);
      const retryable =
        code === 429 ||
        code === 500 ||
        code === 502 ||
        code === 503 ||
        /ECONNRESET|ETIMEDOUT|quota/i.test(String(err?.message || ""));
      if (!retryable || i === retries) throw err;
      await new Promise((r) => setTimeout(r, delayMs * (i + 1)));
    }
  }
  throw lastErr;
}

function normalizeCmpVal(v) {
  if (v === undefined || v === null) return "";
  if (typeof v === "number") return Math.abs(v) < 1e-12 ? 0 : Number(v.toFixed(10));
  return String(v);
}

async function repairThriveSalaries({ sb, sheets, drive, apply }) {
  const clientName = "Thrive Recruitment Marketing";
  const { data: clientRow, error: cErr } = await sb
    .from("clients")
    .select("id, client_name, client_sheet_id, metadata")
    .eq("client_name", clientName)
    .maybeSingle();
  if (cErr || !clientRow) {
    throw new Error(`Failed loading ${clientName}: ${cErr?.message || "not found"}`);
  }

  const [{ data: salBp, error: bpErr }, { data: baseRow, error: baseErr }, { data: nbRow, error: nbErr }, valRes, formRes, driveBeforeRes] =
    await Promise.all([
      sb
        .from("pulse_client_tab_blueprints")
        .select("id, row_count, col_count, base_values_grid, formulas_blueprint, notes_meta")
        .eq("client_id", clientRow.id)
        .eq("tab_name", "Salaries")
        .maybeSingle(),
      sb
        .from("pulse_sheet_bridge_baselines")
        .select("client_id, drive_version, tabs")
        .eq("client_id", clientRow.id)
        .maybeSingle(),
      sb
        .from("pulse_nb_to_find")
        .select("salaries_rollups, reconciled_rollups")
        .eq("client_id", clientRow.id)
        .maybeSingle(),
      withRetry(() =>
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: clientRow.client_sheet_id,
          ranges: ["Salaries!I73:JC75", "Salaries!I360:JC362"],
          valueRenderOption: "UNFORMATTED_VALUE",
        })
      ),
      withRetry(() =>
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: clientRow.client_sheet_id,
          ranges: ["Salaries!I73:JC75", "Salaries!I360:JC362"],
          valueRenderOption: "FORMULA",
        })
      ),
      withRetry(() =>
        drive.files.get({
          fileId: clientRow.client_sheet_id,
          fields: "version",
          supportsAllDrives: true,
        })
      ),
    ]);

  if (bpErr || !salBp) {
    throw new Error(`Failed loading Salaries blueprint for ${clientName}: ${bpErr?.message || "not found"}`);
  }
  if (baseErr) {
    throw new Error(`Failed loading bridge baseline for ${clientName}: ${baseErr.message}`);
  }
  if (nbErr) {
    throw new Error(`Failed loading pulse_nb_to_find for ${clientName}: ${nbErr.message}`);
  }

  const v73 = valRes.data.valueRanges[0].values || [];
  const v360 = valRes.data.valueRanges[1].values || [];
  const f360 = formRes.data.valueRanges[1].values || [];
  const driveVersionBefore = String(driveBeforeRes?.data?.version ?? "");
  const baselineDriveVersion = String(baseRow?.drive_version ?? "");

  const i360Formula = String(f360[0]?.[0] ?? "").trim();
  if (i360Formula !== "={I73:JC75}") {
    throw new Error(`Aborting ${clientName}: expected Salaries!I360 formula "={I73:JC75}", found ${JSON.stringify(i360Formula)}`);
  }

  let staticBlockingCells = 0;
  let staleDiffsVs73 = 0;
  for (let r = 0; r < 3; r++) {
    const rowF = f360[r] || [];
    const rowV = v360[r] || [];
    const srcV = v73[r] || [];
    const maxC = Math.max(rowF.length, rowV.length, srcV.length);
    for (let c = 0; c < maxC; c++) {
      if (r === 0 && c === 0) continue; // preserve I360 spill formula
      const fv = rowF[c];
      const vv = rowV[c];
      const sv = srcV[c];
      if (fv !== undefined && fv !== "") {
        staticBlockingCells++;
        if (normalizeCmpVal(vv) !== normalizeCmpVal(sv)) staleDiffsVs73++;
      }
    }
  }

  const bpHasRef = String(salBp?.base_values_grid?.[359]?.[8] ?? "").includes("#REF!");
  const salRollupHasRef = JSON.stringify(nbRow?.salaries_rollups || {}).includes("#REF!");
  const recRollupHasRef = JSON.stringify(nbRow?.reconciled_rollups || {}).includes("#REF!");
  const needsSupabaseRollupSync = bpHasRef || salRollupHasRef || recRollupHasRef;

  console.log(`\n----------------------------------------------------------------`);
  console.log(`Target A: ${clientName} (${clientRow.id}) Salaries!I360:JC362`);
  console.log(`Sheet: ${clientRow.client_sheet_id} | Drive version: liveBefore=${driveVersionBefore || "?"}, baseline=${baselineDriveVersion || "?"}`);
  console.log(`Live I360 formula=${JSON.stringify(i360Formula)}, value=${JSON.stringify(v360[0]?.[0] ?? "")}`);
  console.log(`Static blocking cells in J360:JC360 & I361:JC362 = ${staticBlockingCells}, stale vs I73:JC75 = ${staleDiffsVs73}`);
  console.log(`Supabase stale #REF!: salariesBp=${bpHasRef}, salaries_rollups=${salRollupHasRef}, reconciled_rollups=${recRollupHasRef}`);

  if (staticBlockingCells === 0 && !needsSupabaseRollupSync) {
    console.log(`[OK] ${clientName} live sheet and Supabase rollups are already clean.`);
    return { applied: false, target: "thrive", staticBlockingCells, staleDiffsVs73, needsSupabaseRollupSync };
  }

  if (!apply) {
    return { applied: false, target: "thrive", staticBlockingCells, staleDiffsVs73, needsSupabaseRollupSync };
  }

  let rbV360 = v360;
  let driveVersionAfter = driveVersionBefore;

  await withClientSheetBridgeLock(clientName, async () => {
    // Clear blocking static cells on Live Sheet only if still present
    if (staticBlockingCells > 0) {
      await withRetry(() =>
        sheets.spreadsheets.values.batchClear({
          spreadsheetId: clientRow.client_sheet_id,
          requestBody: {
            ranges: ["Salaries!J360:JC360", "Salaries!I361:JC362"],
          },
        })
      );
      console.log(`[APPLY] Cleared Salaries!J360:JC360 and Salaries!I361:JC362.`);
    }

    // Read back live I360:JC362 to verify array spill is clean
    const [rbValRes, rbFormRes, driveAfterRes] = await Promise.all([
      withRetry(() =>
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: clientRow.client_sheet_id,
          ranges: ["Salaries!I73:JC75", "Salaries!I360:JC362"],
          valueRenderOption: "UNFORMATTED_VALUE",
        })
      ),
      withRetry(() =>
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: clientRow.client_sheet_id,
          ranges: ["Salaries!I73:JC75", "Salaries!I360:JC362"],
          valueRenderOption: "FORMULA",
        })
      ),
      withRetry(() =>
        drive.files.get({
          fileId: clientRow.client_sheet_id,
          fields: "version",
          supportsAllDrives: true,
        })
      ),
    ]);

    const rbV73 = rbValRes.data.valueRanges[0].values || [];
    rbV360 = rbValRes.data.valueRanges[1].values || [];
    const rbF360 = rbFormRes.data.valueRanges[1].values || [];
    driveVersionAfter = String(driveAfterRes?.data?.version ?? "");

    if (String(rbF360[0]?.[0] ?? "").trim() !== "={I73:JC75}") {
      throw new Error(`Verification failed: I360 formula changed unexpectedly to ${JSON.stringify(rbF360[0]?.[0])}`);
    }
    if (String(rbV360[0]?.[0] ?? "").trim() !== "Total leaving bank account for payroll:") {
      throw new Error(`Verification failed: expected I360="Total leaving bank account for payroll:", got ${JSON.stringify(rbV360[0]?.[0])}`);
    }

    let postErrorCells = 0;
    let postFormulaCellsAfterClear = 0;
    let postValueMismatchesVs73 = 0;
    for (let r = 0; r < 3; r++) {
      const rowV = rbV360[r] || [];
      const rowF = rbF360[r] || [];
      const srcV = rbV73[r] || [];
      const maxC = Math.max(rowV.length, srcV.length, rowF.length);
      for (let c = 0; c < maxC; c++) {
        const vv = rowV[c] ?? "";
        const fv = rowF[c] ?? "";
        const sv = srcV[c] ?? "";
        if (typeof vv === "string" && CRIT_ERROR_RE.test(vv.trim())) postErrorCells++;
        if (!(r === 0 && c === 0) && fv !== "" && fv !== undefined) postFormulaCellsAfterClear++;
        if (normalizeCmpVal(vv) !== normalizeCmpVal(sv)) postValueMismatchesVs73++;
      }
    }
    console.log(
      `[VERIFY] Live read-back: I360=${JSON.stringify(rbV360[0]?.[0])}, errorCells=${postErrorCells}, nonI360FormulaCells=${postFormulaCellsAfterClear}, valueMismatchesVs73=${postValueMismatchesVs73}`
    );
    if (postErrorCells > 0 || postFormulaCellsAfterClear > 0 || postValueMismatchesVs73 > 0) {
      throw new Error(
        `Thrive verification failed (errors=${postErrorCells}, extraFormulas=${postFormulaCellsAfterClear}, valueMismatches=${postValueMismatchesVs73})`
      );
    }

    // Scrub stale #REF! in pulse_nb_to_find.salaries_rollups & reconciled_rollups._salariesRollups
    if (nbRow) {
      const patchSparseRows = (rowsObj) => {
        if (!rowsObj || typeof rowsObj !== "object") return rowsObj;
        const nextRows = { ...rowsObj };
        for (let r = 0; r < 3; r++) {
          const rKey = String(359 + r);
          const cleanMap = {};
          const rowVals = rbV360[r] || [];
          for (let c = 0; c <= 254; c++) {
            const v = rowVals[c];
            if (v !== undefined && v !== null && v !== "") {
              cleanMap[String(8 + c)] = v;
            }
          }
          nextRows[rKey] = { ...(nextRows[rKey] || {}), ...cleanMap };
          for (const [colK, colV] of Object.entries(nextRows[rKey])) {
            if (typeof colV === "string" && CRIT_ERROR_RE.test(colV.trim())) {
              delete nextRows[rKey][colK];
            }
          }
        }
        return nextRows;
      };

      const nextSalRollups = nbRow.salaries_rollups
        ? { ...nbRow.salaries_rollups, rows: patchSparseRows(nbRow.salaries_rollups.rows) }
        : nbRow.salaries_rollups;
      const nextRecRollups = nbRow.reconciled_rollups
        ? {
            ...nbRow.reconciled_rollups,
            ...(nbRow.reconciled_rollups._salariesRollups
              ? {
                  _salariesRollups: {
                    ...nbRow.reconciled_rollups._salariesRollups,
                    rows: patchSparseRows(nbRow.reconciled_rollups._salariesRollups.rows),
                  },
                }
              : {}),
          }
        : nbRow.reconciled_rollups;

      const { error: nbUpErr } = await sb
        .from("pulse_nb_to_find")
        .update({
          salaries_rollups: nextSalRollups,
          reconciled_rollups: nextRecRollups,
          updated_at: new Date().toISOString(),
        })
        .eq("client_id", clientRow.id);
      if (nbUpErr) throw new Error(`Failed updating pulse_nb_to_find for ${clientName}: ${nbUpErr.message}`);
      console.log(`[APPLY] Cleaned Thrive pulse_nb_to_find salaries_rollups & reconciled_rollups.`);
    }

    // Update Supabase pulse_client_tab_blueprints (`Salaries`)
    const ctx = await resolveSupabaseSheetContext({ clientName });
    const nextVals = (salBp.base_values_grid || []).map((row) => (Array.isArray(row) ? [...row] : []));
    const rawForms = salBp.formulas_blueprint;
    const expandedForms = isBlueprintV2FormulasPayload(rawForms)
      ? expandFormulasGridV2_(rawForms, nextVals, 0, "Salaries")
      : (Array.isArray(rawForms) ? rawForms.map((r) => (Array.isArray(r) ? [...r] : [])) : []);

    const totalCols = Math.max(263, Number(salBp.col_count) || 263);
    for (let r = 0; r < 3; r++) {
      const r0 = 359 + r;
      while (nextVals.length <= r0) nextVals.push(new Array(totalCols).fill(""));
      while (expandedForms.length <= r0) expandedForms.push(new Array(totalCols).fill(""));
      while (nextVals[r0].length < totalCols) nextVals[r0].push("");
      while (expandedForms[r0].length < totalCols) expandedForms[r0].push("");
      for (let c = 0; c <= 254; c++) {
        const colIdx = 8 + c;
        nextVals[r0][colIdx] = rbV360[r]?.[c] ?? "";
        expandedForms[r0][colIdx] = r === 0 && c === 0 ? "={I73:JC75}" : "";
      }
    }

    await saveNativeClientTabBlueprint(ctx, "Salaries", nextVals, expandedForms, salBp.notes_meta || {}, {
      notesLoaded: false,
    });
    invalidateMasterEngineCache(clientName, "client");
    invalidateClientNativeCalcCache(clientName);
    await bumpCrossInstanceTabRevision_(clientName, "client", "Salaries");

    // Sync pulse_sheet_bridge_baselines (`Salaries`) & Drive version if uncontested
    if (baseRow && baseRow.tabs && typeof baseRow.tabs === "object") {
      const nextTabs = { ...baseRow.tabs };
      const prevSalBase = nextTabs.Salaries && typeof nextTabs.Salaries === "object" ? nextTabs.Salaries : {};
      const prevBaseVals = Array.isArray(prevSalBase.values)
        ? prevSalBase.values.map((row) => (Array.isArray(row) ? [...row] : []))
        : nextVals.map((row) => [...row]);
      for (let r = 0; r < 3; r++) {
        const r0 = 359 + r;
        prevBaseVals[r0] = [...nextVals[r0]];
      }
      nextTabs.Salaries = {
        ...prevSalBase,
        values: prevBaseVals,
      };

      const canAdvanceDriveVer = Boolean(
        staticBlockingCells > 0 && driveVersionBefore && baselineDriveVersion && driveVersionBefore === baselineDriveVersion && driveVersionAfter
      );
      const nowIso = new Date().toISOString();
      const { error: upBaseErr } = await sb
        .from("pulse_sheet_bridge_baselines")
        .update({
          tabs: nextTabs,
          updated_at: nowIso,
          ...(canAdvanceDriveVer ? { drive_version: driveVersionAfter } : {}),
        })
        .eq("client_id", clientRow.id);
      if (upBaseErr) {
        throw new Error(`Failed updating bridge baseline for ${clientName}: ${upBaseErr.message}`);
      }

      if (canAdvanceDriveVer) {
        const prevMeta = clientRow.metadata && typeof clientRow.metadata === "object" ? clientRow.metadata : {};
        const prevBridge =
          prevMeta.sheet_bridge_state && typeof prevMeta.sheet_bridge_state === "object"
            ? prevMeta.sheet_bridge_state
            : {};
        const { error: upCliErr } = await sb
          .from("clients")
          .update({
            metadata: {
              ...prevMeta,
              sheet_bridge_state: {
                ...prevBridge,
                lastSyncedDriveVersion: driveVersionAfter,
                lastPulseWrittenVersion: driveVersionAfter,
              },
            },
          })
          .eq("id", clientRow.id);
        if (upCliErr) {
          throw new Error(`Failed updating client metadata drive version for ${clientName}: ${upCliErr.message}`);
        }
      }
      console.log(
        `[VERIFY] Updated Supabase Salaries blueprint & bridge baseline (driveVersion: ${driveVersionBefore} -> ${driveVersionAfter}, synced=${canAdvanceDriveVer}).`
      );
    }

    // Verify cold relational load + recalculateClientGrids produce clean I360 with zero #REF!
    invalidateMasterEngineCache(clientName, "client");
    invalidateClientNativeCalcCache(clientName);
    await bumpCrossInstanceTabRevision_(clientName, "client", "Salaries");
    const cold = await loadNativeClientTabRecordsBatch(ctx, ["KeyInfo", "Salaries"], {
      source: "db",
      valuesOnly: false,
      includeNotes: false,
    });
    const localGrids = {
      KeyInfo: { values: cold.KeyInfo.values_grid.map((r) => [...r]), formulas: cold.KeyInfo.formulas_grid.map((r) => [...r]), notes: {} },
      Salaries: { values: cold.Salaries.values_grid.map((r) => [...r]), formulas: cold.Salaries.formulas_grid.map((r) => [...r]), notes: {} },
    };
    recalculateClientGrids(localGrids, { changedTabs: ["Salaries"], onlyTabs: new Set(["Salaries"]) });
    const evalI360 = String(localGrids.Salaries.values?.[359]?.[8] ?? "").trim();
    if (evalI360 !== "Total leaving bank account for payroll:") {
      throw new Error(`Cold Salaries recalculation check failed: I360=${JSON.stringify(evalI360)}`);
    }
    console.log(`[VERIFY] Cold relational load & recalculateClientGrids confirm Salaries!I360=${JSON.stringify(evalI360)} (zero #REF!).`);
  });

  return {
    applied: true,
    target: "thrive",
    staticBlockingCells,
    staleDiffsVs73,
    driveVersionAfter,
  };
}

async function repairGetBetterKeyInfo({ sb, sheets, apply }) {
  const clientName = "Get Better";
  const { data: clientRow, error: cErr } = await sb
    .from("clients")
    .select("id, client_name, master_sheet_id")
    .eq("client_name", clientName)
    .maybeSingle();
  if (cErr || !clientRow) {
    throw new Error(`Failed loading ${clientName}: ${cErr?.message || "not found"}`);
  }

  const [{ data: mcfg, error: mErr }, valRes, formRes] = await Promise.all([
    sb
      .from("pulse_master_sync_configs")
      .select("client_id, master_key_info_grid")
      .eq("client_id", clientRow.id)
      .maybeSingle(),
    withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: clientRow.master_sheet_id,
        range: "KeyInfo!I29:J75",
        valueRenderOption: "UNFORMATTED_VALUE",
      })
    ),
    withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: clientRow.master_sheet_id,
        range: "KeyInfo!I29:J75",
        valueRenderOption: "FORMULA",
      })
    ),
  ]);

  if (mErr || !mcfg) {
    throw new Error(`Failed loading pulse_master_sync_configs for ${clientName}: ${mErr?.message || "not found"}`);
  }

  const vRows = valRes.data.values || [];
  const fRows = formRes.data.values || [];
  const i29Val = vRows[0]?.[0] ?? "";
  const i29Form = fRows[0]?.[0] ?? "";
  const i32Val = vRows[3]?.[0] ?? "";
  const i32Form = fRows[3]?.[0] ?? "";

  let nonEmptyI33ToJ75 = 0;
  for (let r = 4; r < Math.max(vRows.length, fRows.length); r++) {
    if ((vRows[r]?.[0] ?? "") !== "" || (vRows[r]?.[1] ?? "") !== "") nonEmptyI33ToJ75++;
  }

  console.log(`\n----------------------------------------------------------------`);
  console.log(`Target B: ${clientName} (${clientRow.id}) Master KeyInfo!I32`);
  console.log(`Master Sheet: ${clientRow.master_sheet_id}`);
  console.log(`Live I29 val=${JSON.stringify(String(i29Val).slice(0, 80))}, hasFormula=${String(i29Form).startsWith("=")}`);
  console.log(`Live I32 val=${JSON.stringify(i32Val)}, form=${JSON.stringify(i32Form)} | nonEmpty in I33:J75=${nonEmptyI33ToJ75}`);

  if (String(i32Val) !== "#REF! ()" || String(i32Form) !== "#REF! ()" || String(i32Form).startsWith("=")) {
    throw new Error(
      `Aborting ${clientName}: expected literal "#REF! ()" in KeyInfo!I32, found val=${JSON.stringify(i32Val)}, form=${JSON.stringify(i32Form)}`
    );
  }

  if (!apply) {
    return { applied: false, target: "getbetter" };
  }

  await withRetry(() =>
    sheets.spreadsheets.values.clear({
      spreadsheetId: clientRow.master_sheet_id,
      range: "KeyInfo!I32",
    })
  );
  console.log(`[APPLY] Cleared Master KeyInfo!I32.`);

  const [rbValRes, rbFormRes] = await Promise.all([
    withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: clientRow.master_sheet_id,
        range: "KeyInfo!I29:I33",
        valueRenderOption: "UNFORMATTED_VALUE",
      })
    ),
    withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: clientRow.master_sheet_id,
        range: "KeyInfo!I29:I33",
        valueRenderOption: "FORMULA",
      })
    ),
  ]);

  const rbV = rbValRes.data.values || [];
  const rbF = rbFormRes.data.values || [];
  const rbI29Val = rbV[0]?.[0] ?? "";
  const rbI29Form = rbF[0]?.[0] ?? "";
  const rbI32Val = rbV[3]?.[0] ?? "";

  if (String(rbI32Val) !== "" || !String(rbI29Form).startsWith("=") || CRIT_ERROR_RE.test(String(rbI29Val).trim())) {
    throw new Error(
      `Get Better read-back verification failed: I32=${JSON.stringify(rbI32Val)}, I29Val=${JSON.stringify(rbI29Val)}, I29Form=${JSON.stringify(rbI29Form)}`
    );
  }

  const nextGrid = Array.isArray(mcfg.master_key_info_grid)
    ? mcfg.master_key_info_grid.map((row) => (Array.isArray(row) ? [...row] : []))
    : [];
  while (nextGrid.length <= 31) nextGrid.push([]);
  while (nextGrid[28].length <= 8) nextGrid[28].push("");
  while (nextGrid[31].length <= 8) nextGrid[31].push("");
  nextGrid[28][8] = rbI29Val;
  nextGrid[31][8] = "";

  const { error: upErr } = await sb
    .from("pulse_master_sync_configs")
    .update({ master_key_info_grid: nextGrid })
    .eq("client_id", clientRow.id);
  if (upErr) {
    throw new Error(`Failed updating pulse_master_sync_configs for ${clientName}: ${upErr.message}`);
  }
  invalidateMasterEngineCache(clientName, "master");
  console.log(`[VERIFY] Live & Supabase Master KeyInfo!I32 cleared cleanly; I29 formula preserved.`);

  return { applied: true, target: "getbetter", i29Val: rbI29Val };
}

async function main() {
  const { targetArg, apply } = parseCliArgs(process.argv);
  if (!["all", "thrive", "getbetter"].includes(targetArg)) {
    console.error('Usage: node --env-file=.env.local scripts/repair-formula-errors-thrive-getbetter.mjs [--target "all"|"thrive"|"getbetter"] [--dry-run|--apply]');
    process.exit(1);
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) throw new Error("Missing Supabase credentials.");

  const sb = createClient(supabaseUrl, serviceKey);
  const { sheets, drive } = getDirectGoogleClients();

  console.log(`================================================================`);
  console.log(`Formula Error Repair (${apply ? "LIVE APPLY" : "DRY-RUN PREVIEW"})`);
  console.log(`================================================================`);

  if (targetArg === "all" || targetArg === "thrive") {
    await repairThriveSalaries({ sb, sheets, drive, apply });
  }
  if (targetArg === "all" || targetArg === "getbetter") {
    await repairGetBetterKeyInfo({ sb, sheets, apply });
  }

  if (!apply) {
    console.log(`\n[DRY-RUN] No writes were performed. Re-run with --apply to repair.`);
  } else {
    console.log(`\n[APPLY] Completed repair and verification cleanly.`);
  }
}

main()
  .catch((err) => {
    console.error("REPAIR FAILED:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (redisClient?.isOpen) {
      await redisClient.quit().catch(() => {});
    }
    process.exit(process.exitCode || 0);
  });

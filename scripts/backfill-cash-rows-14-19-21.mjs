/**
 * Recovers and backfills Cash rows 14, 19, and 21 (`Direct costs outgoing`,
 * `Corporation tax`, `VAT`) across all clients using each tenant's latest
 * pre-2026-12-02T06:50Z daily snapshot in Supabase Storage (`pulse-backups`).
 *
 * Defaults to `--dry-run`. Pass `--apply` to execute database, Google Sheet,
 * and cache updates. Optional `--client=<name>` scopes to a single tenant.
 */

import zlib from "zlib";
import { createClient } from "@supabase/supabase-js";
import { redisClient } from "../services/redisClient.js";
import {
  resolveSupabaseSheetContext,
  expandClientTabFromStorage_,
  invalidateMasterEngineCache,
  bumpCrossInstanceTabRevision_,
  isVirtualSupabaseSheetId,
} from "../services/masterEngineService.js";
import {
  parseCashTabToAdjustments,
} from "../services/relationalInputsService.js";
import { invalidateClientRelationalFinancialsCache } from "../services/relationalFinancialsService.js";
import { syncPhase5FinancialsIfEnabled_ } from "../services/masterEngineRecomputeService.js";
import {
  loadNativeClientTabRecordsBatch,
  invalidateClientNativeCalcCache,
} from "../services/nativeClientCalcService.js";
import { recalculateClientGrids } from "../services/gasRuntime/clientFormulaEngine.js";
import { withClientSheetBridgeLock } from "../services/clientSheetBridgeService.js";
import { getPrimaryRawGoogleClients } from "../services/sheetsClient.js";
import { colIdxToLetter } from "../services/cashEditService.js";

const APPLY = process.argv.includes("--apply");
const ONLY_CLIENT_ARG = process.argv.find((a) => a.startsWith("--client="));
const ONLY_CLIENT = ONLY_CLIENT_ARG ? ONLY_CLIENT_ARG.slice("--client=".length).trim() : null;
const TARGET_ROWS = [14, 19, 21];
const PRE_WIPE_CUTOFF = "2026-12-02T06-50";

function normalizeFolder_(name) {
  return String(name || "")
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
}

function isNonEmpty_(v) {
  return v !== undefined && v !== null && String(v).trim() !== "";
}

function countNonEmptyInRows_(grid, rows1) {
  let n = 0;
  for (const r1 of rows1) {
    const row = Array.isArray(grid?.[r1 - 1]) ? grid[r1 - 1] : [];
    for (let c = 1; c <= 36; c++) {
      if (isNonEmpty_(row[c])) n++;
    }
  }
  return n;
}

function countFormulasInRows_(grid, rows1) {
  let n = 0;
  for (const r1 of rows1) {
    const row = Array.isArray(grid?.[r1 - 1]) ? grid[r1 - 1] : [];
    for (let c = 1; c <= 36; c++) {
      const cell = row[c];
      if (typeof cell === "string" && cell.trim().startsWith("=")) n++;
    }
  }
  return n;
}

async function main() {
  const sb = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY
  );
  const { rawSheets: sheets, rawDrive: drive } = await getPrimaryRawGoogleClients();

  console.log(`\n=== Cash Rows 14/19/21 Recovery (${APPLY ? "APPLY" : "DRY-RUN"}) ===`);

  const { data: clients, error: clErr } = await sb
    .from("clients")
    .select("id, client_name, client_sheet_id, metadata")
    .order("client_name");
  if (clErr) throw new Error(`Failed loading clients: ${clErr.message}`);

  const { data: folders, error: fldErr } = await sb.storage
    .from("pulse-backups")
    .list("snapshots", { limit: 100 });
  if (fldErr) throw new Error(`Failed listing snapshot folders: ${fldErr.message}`);
  const folderSet = new Set((folders || []).map((f) => f.name));

  let totalToInsert = 0;
  let totalBpToRestore = 0;
  let totalSheetCellsToRestore = 0;

  for (const cl of clients || []) {
    if (ONLY_CLIENT && cl.client_name.toLowerCase() !== ONLY_CLIENT.toLowerCase()) continue;

    const folder = folderSet.has(normalizeFolder_(cl.client_name))
      ? normalizeFolder_(cl.client_name)
      : (folders || []).find((f) => f.name.toLowerCase() === normalizeFolder_(cl.client_name).toLowerCase())?.name;
    if (!folder) {
      console.warn(`SKIP ${cl.client_name}: snapshot folder not found`);
      continue;
    }

    const { data: files, error: fErr } = await sb.storage
      .from("pulse-backups")
      .list(`snapshots/${folder}`, { limit: 100 });
    if (fErr) throw new Error(`Failed listing snapshots for ${cl.client_name}: ${fErr.message}`);

    const candidateFiles = (files || [])
      .map((f) => f.name)
      .filter((n) => n.endsWith(".json.gz") && n < PRE_WIPE_CUTOFF)
      .sort()
      .reverse();
    if (candidateFiles.length === 0) {
      console.warn(`SKIP ${cl.client_name}: no pre-${PRE_WIPE_CUTOFF} snapshot found`);
      continue;
    }

    let snapFile = null;
    let snap = null;
    let snapCashBp = null;
    let snapExp = null;
    let bestCount = -1;
    for (const cand of candidateFiles) {
      const { data: blob, error: dlErr } = await sb.storage
        .from("pulse-backups")
        .download(`snapshots/${folder}/${cand}`);
      if (dlErr) continue;
      const parsedSnap = JSON.parse(zlib.gunzipSync(Buffer.from(await blob.arrayBuffer())).toString("utf8"));
      const bp = (parsedSnap.tables?.pulse_client_tab_blueprints || []).find((b) => b.tab_name === "Cash");
      if (!bp) continue;
      const expanded = expandClientTabFromStorage_(
        {
          values_grid: bp.base_values_grid,
          formulas_grid: bp.formulas_blueprint,
          notes_grid: bp.notes_meta,
          row_count: bp.row_count,
          col_count: bp.col_count,
        },
        "Cash"
      );
      const cnt = countNonEmptyInRows_(expanded.formulas_grid, TARGET_ROWS);
      if (cnt > bestCount) {
        bestCount = cnt;
        snapFile = cand;
        snap = parsedSnap;
        snapCashBp = bp;
        snapExp = expanded;
      }
      if (cnt >= 90) break; // Prefer the newest snapshot with intact rows 14/19/21
    }
    if (!snapCashBp || !snapExp) {
      console.warn(`SKIP ${cl.client_name}: no Cash blueprint in pre-${PRE_WIPE_CUTOFF} snapshots`);
      continue;
    }

    const snapBaselineCash = snap.tables?.pulse_sheet_bridge_baselines?.[0]?.tabs?.Cash || null;
    const rawSnapValues =
      Array.isArray(snapBaselineCash?.values) && snapBaselineCash.values.length > 0
        ? snapBaselineCash.values
        : snapExp.values_grid;
    const snapCashValues = (Array.isArray(rawSnapValues) ? rawSnapValues : []).map((r) => (Array.isArray(r) ? [...r] : []));
    const snapCashNotes = {
      ...(snapBaselineCash?.notes && typeof snapBaselineCash.notes === "object" ? snapBaselineCash.notes : {}),
      ...(snapExp.notes_grid && typeof snapExp.notes_grid === "object" ? snapExp.notes_grid : {}),
    };

    const isVirtualSheet = !cl.client_sheet_id || isVirtualSupabaseSheetId(cl.client_sheet_id);

    // Fetch Live Google Sheet Cash!A1:AK25 (both FORMULA and UNFORMATTED_VALUE)
    let liveSheetRows = [];
    let liveUnfRows = [];
    if (!isVirtualSheet) {
      const [liveSheetResp, liveUnformattedResp] = await Promise.all([
        sheets.spreadsheets.values.get({
          spreadsheetId: cl.client_sheet_id,
          range: "Cash!A1:AK25",
          valueRenderOption: "FORMULA",
        }),
        sheets.spreadsheets.values.get({
          spreadsheetId: cl.client_sheet_id,
          range: "Cash!A1:AK25",
          valueRenderOption: "UNFORMATTED_VALUE",
        }),
      ]);
      liveSheetRows = liveSheetResp.data.values || [];
      liveUnfRows = liveUnformattedResp.data.values || [];
    }

    // Backfill missing row 0 date headers or col 0 row labels from live sheet UNFORMATTED_VALUE
    if (!Array.isArray(snapCashValues[0]) || snapCashValues[0].length < 2) {
      snapCashValues[0] = [...(liveUnfRows[0] || [])];
    } else {
      for (let c = 1; c <= 36; c++) {
        if (!isNonEmpty_(snapCashValues[0][c]) && isNonEmpty_(liveUnfRows[0]?.[c])) {
          snapCashValues[0][c] = liveUnfRows[0][c];
        }
      }
    }
    for (const r1 of TARGET_ROWS) {
      const r0 = r1 - 1;
      while (snapCashValues.length <= r0) snapCashValues.push([]);
      if (!isNonEmpty_(snapCashValues[r0][0]) && isNonEmpty_(liveUnfRows[r0]?.[0])) {
        snapCashValues[r0][0] = liveUnfRows[r0][0];
      }
    }

    const parsedTargetRows = parseCashTabToAdjustments({
      clientId: cl.id,
      clientName: cl.client_name,
      valuesGrid: snapCashValues,
      formulasGrid: snapExp.formulas_grid,
      notesGrid: snapCashNotes,
    }).filter((r) => TARGET_ROWS.includes(r.sheet_row_num));

    // Load live pulse_cash_adjustments for rows 14/19/21
    const { data: liveAdjs, error: adjErr } = await sb
      .from("pulse_cash_adjustments")
      .select("id, sheet_row_num, sheet_col_idx, section_key, period_ym, semantic_line_key, raw_value, formula, cell_note")
      .eq("client_id", cl.id)
      .in("sheet_row_num", TARGET_ROWS);
    if (adjErr) throw new Error(`Failed querying live pulse_cash_adjustments for ${cl.client_name}: ${adjErr.message}`);

    const existingCoordSet = new Set(
      (liveAdjs || [])
        .filter((a) => a.sheet_row_num != null && a.sheet_col_idx != null)
        .map((a) => `${a.sheet_row_num}:${a.sheet_col_idx}`)
    );
    const existingSemSet = new Set(
      (liveAdjs || []).map((a) => `${a.section_key || "primary"}\u0000${a.period_ym}\u0000${a.semantic_line_key}`)
    );

    const missingAdjs = [];
    for (const row of parsedTargetRows) {
      const ck = `${row.sheet_row_num}:${row.sheet_col_idx}`;
      const sk = `${row.section_key}\u0000${row.period_ym}\u0000${row.semantic_line_key}`;
      if (existingCoordSet.has(ck) || existingSemSet.has(sk)) continue;
      missingAdjs.push(row);
      existingCoordSet.add(ck);
      existingSemSet.add(sk);
    }

    // Check current pulse_client_tab_blueprints for Cash
    const { data: liveBp, error: lbpErr } = await sb
      .from("pulse_client_tab_blueprints")
      .select("base_values_grid, formulas_blueprint, notes_meta, row_count, col_count")
      .eq("client_id", cl.id)
      .eq("tab_name", "Cash")
      .single();
    if (lbpErr) throw new Error(`Failed querying live Cash BP for ${cl.client_name}: ${lbpErr.message}`);

    const liveExp = expandClientTabFromStorage_(
      {
        values_grid: liveBp.base_values_grid,
        formulas_grid: liveBp.formulas_blueprint,
        notes_grid: liveBp.notes_meta,
        row_count: liveBp.row_count,
        col_count: liveBp.col_count,
      },
      "Cash"
    );
    const snapFormCount = countFormulasInRows_(snapExp.formulas_grid, TARGET_ROWS);
    const liveFormCount = countFormulasInRows_(liveExp.formulas_grid, TARGET_ROWS);
    const needsBpRestore = liveFormCount < snapFormCount;

    const liveByRow1 = {
      14: liveSheetRows[13] || [],
      19: liveSheetRows[18] || [],
      21: liveSheetRows[20] || [],
    };

    const existingAdjByCoord = new Map(
      (liveAdjs || [])
        .filter((a) => a.sheet_row_num != null && a.sheet_col_idx != null)
        .map((a) => [`${a.sheet_row_num}:${a.sheet_col_idx}`, a])
    );

    const sheetRestoreCells = [];
    if (!isVirtualSheet) {
      for (const r1 of TARGET_ROWS) {
        const liveArr = liveByRow1[r1] || [];
        const snapFormArr = snapExp.formulas_grid?.[r1 - 1] || [];
        const snapValArr = snapCashValues?.[r1 - 1] || [];
        for (let c = 1; c <= 36; c++) {
          const curLive = liveArr[c];
          if (isNonEmpty_(curLive)) continue; // never overwrite non-empty live cells
          const existingOverride = existingAdjByCoord.get(`${r1}:${c}`);
          // If there's an explicit live override with empty formula & empty raw_value, respect it
          if (existingOverride && !isNonEmpty_(existingOverride.formula) && !isNonEmpty_(existingOverride.raw_value)) {
            continue;
          }
          const snapF = snapFormArr[c];
          const snapV = snapValArr[c];
          const desiredInput = isNonEmpty_(snapF) ? String(snapF) : isNonEmpty_(snapV) ? snapV : null;
          if (desiredInput === null) continue;
          sheetRestoreCells.push({ r1, c, val: desiredInput });
        }
      }
    }

    // Group contiguous column runs per row into range updates
    const sheetRestoreUpdates = [];
    for (const r1 of TARGET_ROWS) {
      const rowItems = sheetRestoreCells.filter((x) => x.r1 === r1).sort((a, b) => a.c - b.c);
      let idx = 0;
      while (idx < rowItems.length) {
        let endIdx = idx;
        while (endIdx + 1 < rowItems.length && rowItems[endIdx + 1].c === rowItems[endIdx].c + 1) {
          endIdx++;
        }
        const startCol = rowItems[idx].c;
        const endCol = rowItems[endIdx].c;
        const range =
          startCol === endCol
            ? `Cash!${colIdxToLetter(startCol)}${r1}`
            : `Cash!${colIdxToLetter(startCol)}${r1}:${colIdxToLetter(endCol)}${r1}`;
        sheetRestoreUpdates.push({
          range,
          values: [rowItems.slice(idx, endIdx + 1).map((x) => x.val)],
        });
        idx = endIdx + 1;
      }
    }

    // Also identify any existing adjustment rows on 14/19/21 that have a formula but blank raw_value
    const staleBlankRawAdjIds = (liveAdjs || []).filter(
      (a) => /^=/.test(String(a.formula || "").trim()) && !isNonEmpty_(a.raw_value)
    );

    const r14Missing = missingAdjs.filter((r) => r.sheet_row_num === 14).length;
    const r19Missing = missingAdjs.filter((r) => r.sheet_row_num === 19).length;
    const r21Missing = missingAdjs.filter((r) => r.sheet_row_num === 21).length;
    const sampleBadYm = missingAdjs.filter((r) => !/^\d{4}-\d{2}$/.test(r.period_ym)).length;

    totalToInsert += missingAdjs.length;
    if (needsBpRestore) totalBpToRestore++;
    totalSheetCellsToRestore += sheetRestoreCells.length;

    console.log(
      `${cl.client_name.padEnd(32)} snap=${snapFile.slice(0, 19)} | insertAdjs=${String(missingAdjs.length).padStart(3)} (R14:${r14Missing},R19:${r19Missing},R21:${r21Missing}, badYm:${sampleBadYm}, blankRaw:${staleBlankRawAdjIds.length}) | bpRestore=${needsBpRestore ? `YES(${liveFormCount}->${snapFormCount})` : "no"} | sheetCells=${sheetRestoreCells.length}`
    );

    if (!APPLY) continue;

    if (
      missingAdjs.length === 0 &&
      staleBlankRawAdjIds.length === 0 &&
      !needsBpRestore &&
      sheetRestoreUpdates.length === 0
    ) {
      continue;
    }

    await withClientSheetBridgeLock(cl.client_name, async () => {
      const [driveBeforeRes, { data: baseBefore }] = await Promise.all([
        isVirtualSheet
          ? Promise.resolve(null)
          : drive.files.get({
              fileId: cl.client_sheet_id,
              fields: "version",
              supportsAllDrives: true,
            }),
        sb
          .from("pulse_sheet_bridge_baselines")
          .select("drive_version, tabs")
          .eq("client_id", cl.id)
          .maybeSingle(),
      ]);
      const driveVersionBefore = String(driveBeforeRes?.data?.version ?? "");
      const baselineDriveVersion = String(baseBefore?.drive_version ?? "");

      // 1. Insert missing pulse_cash_adjustments rows FIRST
      for (let i = 0; i < missingAdjs.length; i += 200) {
        const chunk = missingAdjs.slice(i, i + 200);
        const { error: insErr } = await sb.from("pulse_cash_adjustments").insert(chunk);
        if (insErr) throw new Error(`Failed inserting pulse_cash_adjustments for ${cl.client_name}: ${insErr.message}`);
      }

      // 2. Restore pulse_client_tab_blueprints Cash formulas if wiped
      if (needsBpRestore) {
        const { error: bpUpdErr } = await sb
          .from("pulse_client_tab_blueprints")
          .update({
            formulas_blueprint: snapCashBp.formulas_blueprint,
            blueprint_format_version: snapCashBp.blueprint_format_version,
            row_count: snapCashBp.row_count,
            col_count: snapCashBp.col_count,
            updated_at: new Date().toISOString(),
          })
          .eq("id", liveBp.id);
        if (bpUpdErr) throw new Error(`Failed restoring Cash BP for ${cl.client_name}: ${bpUpdErr.message}`);
      }

      // 3. Restore blanked Live Google Sheet Cash cells as contiguous ranges
      if (!isVirtualSheet && sheetRestoreUpdates.length > 0) {
        await sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: cl.client_sheet_id,
          requestBody: {
            valueInputOption: "USER_ENTERED",
            includeValuesInResponse: true,
            responseValueRenderOption: "UNFORMATTED_VALUE",
            data: sheetRestoreUpdates,
          },
        });
      }

      const driveAfterRes = isVirtualSheet
        ? null
        : await drive.files.get({
            fileId: cl.client_sheet_id,
            fields: "version",
            supportsAllDrives: true,
          });
      const driveVersionAfter = String(driveAfterRes?.data?.version ?? "");

      // 4. Invalidate ALL caches + bump cross-instance tab rev before recalculation
      invalidateClientNativeCalcCache(cl.client_name);
      invalidateClientRelationalFinancialsCache(cl.client_name);
      invalidateMasterEngineCache(cl.client_name);
      await bumpCrossInstanceTabRevision_(cl.client_name, "client", "Cash");

      // 5. Recompute Cash directly (without overwriting Cash BP / adjustments) & sync baseline + Drive version
      if (missingAdjs.length > 0 || staleBlankRawAdjIds.length > 0 || needsBpRestore || sheetRestoreUpdates.length > 0) {
        const ctx = await resolveSupabaseSheetContext({ clientName: cl.client_name });
        const neededTabs = ["KeyInfo", "Dashboard", "Performance", "VAT", "Calcs", "Cash"];
        const loaded = await loadNativeClientTabRecordsBatch(ctx, neededTabs, {
          source: "db",
          valuesOnly: false,
          includeNotes: true,
        });
        if (!String(loaded?.Cash?.formulas_grid?.[13]?.[1] || "").startsWith("=")) {
          throw new Error(`Fail-closed ${cl.client_name}: Cash B14 formula missing after BP restore`);
        }

        const localGrids = {};
        for (const t of neededTabs) {
          if (!loaded?.[t]) continue;
          localGrids[t] = {
            values: (loaded[t].values_grid || []).map((r) => (Array.isArray(r) ? [...r] : [])),
            formulas: (loaded[t].formulas_grid || []).map((r) => (Array.isArray(r) ? [...r] : [])),
            notes: { ...(loaded[t].notes_grid || {}) },
          };
        }
        recalculateClientGrids(localGrids, {
          changedTabs: ["Cash"],
          onlyTabs: new Set(["Cash"]),
        });

        await syncPhase5FinancialsIfEnabled_(ctx, ["Cash"], localGrids);

        // Populate evaluated raw_value & numeric_value for any rows in pulse_cash_adjustments (14/19/21) with blank raw_value
        const { data: postAdjs } = await sb
          .from("pulse_cash_adjustments")
          .select("id, sheet_row_num, sheet_col_idx, raw_value, numeric_value, formula")
          .eq("client_id", cl.id)
          .in("sheet_row_num", TARGET_ROWS);
        const rawUpdates = [];
        for (const a of postAdjs || []) {
          if (!/^=/.test(String(a.formula || "").trim()) || isNonEmpty_(a.raw_value)) continue;
          const r0 = Number(a.sheet_row_num) - 1;
          const c = Number(a.sheet_col_idx);
          const calcV = localGrids.Cash?.values?.[r0]?.[c];
          if (calcV === undefined || calcV === null || calcV === "") continue;
          const numV = typeof calcV === "number" && Number.isFinite(calcV) ? calcV : Number.isFinite(Number(calcV)) ? Number(calcV) : null;
          rawUpdates.push({ id: a.id, raw_value: calcV, numeric_value: numV, updated_at: new Date().toISOString() });
        }
        for (const u of rawUpdates) {
          const { error: uErr } = await sb
            .from("pulse_cash_adjustments")
            .update({ raw_value: u.raw_value, numeric_value: u.numeric_value, updated_at: u.updated_at })
            .eq("id", u.id);
          if (uErr) throw new Error(`Failed updating raw_value on pulse_cash_adjustments (${u.id}): ${uErr.message}`);
        }

        const nowIso = new Date().toISOString();
        const canAdvanceDrive = Boolean(
          sheetRestoreUpdates.length > 0 &&
            driveVersionAfter &&
            (!baselineDriveVersion || !driveVersionBefore || driveVersionBefore === baselineDriveVersion)
        );

        if (baseBefore?.tabs?.Cash && Array.isArray(localGrids.Cash?.values)) {
          const nextTabs = {
            ...baseBefore.tabs,
            Cash: {
              ...baseBefore.tabs.Cash,
              values: localGrids.Cash.values,
            },
          };
          await sb
            .from("pulse_sheet_bridge_baselines")
            .update({
              tabs: nextTabs,
              updated_at: nowIso,
              ...(canAdvanceDrive ? { drive_version: driveVersionAfter } : {}),
            })
            .eq("client_id", cl.id);
        }

        if (canAdvanceDrive) {
          const prevMeta = cl.metadata && typeof cl.metadata === "object" ? cl.metadata : {};
          const prevBridge =
            prevMeta.sheet_bridge_state && typeof prevMeta.sheet_bridge_state === "object"
              ? prevMeta.sheet_bridge_state
              : {};
          await sb
            .from("clients")
            .update({
              metadata: {
                ...prevMeta,
                sheet_bridge_state: {
                  ...prevBridge,
                  lastSyncedDriveVersion: driveVersionAfter,
                  lastPulseWrittenVersion: driveVersionAfter,
                  lastOutboundAt: nowIso,
                },
              },
            })
            .eq("id", cl.id);
        }

        invalidateClientNativeCalcCache(cl.client_name);
        invalidateClientRelationalFinancialsCache(cl.client_name);
        invalidateMasterEngineCache(cl.client_name);
        await bumpCrossInstanceTabRevision_(cl.client_name, "client", "Cash");
      }
    });
  }

  console.log(`\nSummary (${APPLY ? "APPLIED" : "DRY-RUN"}): insertAdjs=${totalToInsert}, bpRestored=${totalBpToRestore}, sheetCellsRestored=${totalSheetCellsToRestore}`);
}

let exitCode = 0;
try {
  await main();
} catch (err) {
  console.error("CASH RECOVERY FAILED:", err);
  exitCode = 1;
} finally {
  if (redisClient?.isOpen) await redisClient.quit().catch(() => {});
  process.exit(exitCode);
}

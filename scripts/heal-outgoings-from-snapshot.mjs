import zlib from "node:zlib";
import { createClient } from "@supabase/supabase-js";
import { getPrimaryRawGoogleClients, withRetry } from "../services/sheetsClient.js";
import {
  resolveSupabaseSheetContext,
  invalidateMasterEngineCache,
  recomputeClientFormulasForBridge,
  colIdx0ToLetter,
} from "../services/masterEngineService.js";
import {
  loadNativeClientTabRecordsBatch,
  saveNativeClientTabBlueprint,
  invalidateClientNativeCalcCache,
} from "../services/nativeClientCalcService.js";
import {
  projectOutgoingItemsToGrid,
  reconcileClientOperatingInputsFromGrids,
} from "../services/relationalInputsService.js";
import { computePullOutgoingsNotesGrid_ } from "../services/nativeOutgoingsSyncService.js";
import { createClientSnapshot } from "../services/supabaseBackupService.js";
import { setClientSheetBridgeMode } from "../services/clientSheetBridgeService.js";
import {
  computeAndPersistNativeMasterComparisons,
  invalidateClientNativeMasterCompCache,
} from "../services/nativeMasterComparisonService.js";
import { invalidatePmaClientCache } from "../services/cacheService.js";
import { sanitizeFormulaInput } from "../utils/helpers.js";

const CLIENT_SPECS = {
  "thrive recruitment marketing": {
    clientId: "53206151-b8f6-4797-b5c8-1dc814c4a6c5",
    clientName: "Thrive Recruitment Marketing",
    snapshotPath:
      "snapshots/Thrive_Recruitment_Marketing/2026-12-01T00-52-50-144Z_snap_1796086370144_8cc1719e.json.gz",
    kind: "thrive",
  },
  "rascal ventures": {
    clientId: null,
    clientName: "Rascal Ventures",
    snapshotPath:
      "snapshots/Rascal_Ventures/2026-12-01T00-52-38-289Z_snap_1796086358289_b122d391.json.gz",
    kind: "rascal",
  },
  "measurable marketing consultancy": {
    clientId: "d31e25e7-f6a3-4fcd-b1f8-4b1c093cf1d7",
    clientName: "Measurable Marketing Consultancy",
    snapshotPath:
      "snapshots/Measurable_Marketing_Consultancy/2026-12-01T00-52-26-455Z_snap_1796086346455_30ae536b.json.gz",
    kind: "mmc",
  },
};

const MONTHLY_48_COLS = [];
for (const [startC, count] of [
  [6, 12],
  [21, 12],
  [36, 12],
]) {
  for (let i = 0; i < count; i++) MONTHLY_48_COLS.push(startC + i);
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function parseCliArgs(argv) {
  let clientArg = "";
  let apply = false;
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") {
      apply = true;
    } else if (a === "--dry-run") {
      apply = false;
    } else if (a === "--client" && i + 1 < argv.length) {
      clientArg = argv[++i];
    } else if (a.startsWith("--client=")) {
      clientArg = a.slice("--client=".length);
    }
  }
  return { clientArg: clientArg.trim(), apply };
}

function clone2D(grid) {
  if (!Array.isArray(grid)) return [];
  return grid.map((r) => (Array.isArray(r) ? [...r] : []));
}

function cloneNotes(notesObj) {
  if (!notesObj || typeof notesObj !== "object") return {};
  return JSON.parse(JSON.stringify(notesObj));
}

function isFormulaStr(v) {
  return typeof v === "string" && v.trim().startsWith("=");
}

function ensureGridCell(grid, r0, c0) {
  while (grid.length <= r0) grid.push([]);
  while (grid[r0].length <= c0) grid[r0].push("");
}

function setGridValueAndFormula(vals, forms, r0, c0, nextVal) {
  ensureGridCell(vals, r0, c0);
  ensureGridCell(forms, r0, c0);
  const v = nextVal === undefined || nextVal === null ? "" : nextVal;
  vals[r0][c0] = v;
  forms[r0][c0] = v;
}

function cellsDiffer(a, b) {
  const na = a === undefined || a === null ? "" : a;
  const nb = b === undefined || b === null ? "" : b;
  if (na === nb) return false;
  if (na === "" && nb === "") return false;
  const numA = typeof na === "number" ? na : typeof na === "string" && na.trim() !== "" ? Number(na) : NaN;
  const numB = typeof nb === "number" ? nb : typeof nb === "string" && nb.trim() !== "" ? Number(nb) : NaN;
  if (Number.isFinite(numA) && Number.isFinite(numB)) {
    return Math.abs(numA - numB) > 0.0001;
  }
  return String(na) !== String(nb);
}

function parseNoteCoord(key) {
  if (!key || typeof key !== "string" || key.startsWith("__") || PROTOTYPE_KEYS.has(key)) return null;
  const idx = key.indexOf(":");
  if (idx <= 0) return null;
  const r0 = parseInt(key.slice(0, idx), 10);
  const c0 = parseInt(key.slice(idx + 1), 10);
  if (!Number.isInteger(r0) || !Number.isInteger(c0) || r0 < 0 || c0 < 0) return null;
  return { r0, c0 };
}

function extractNoteBlockByAppId(noteText, appId) {
  const lines = String(noteText || "").split(/\n+/);
  for (const line of lines) {
    if (line.includes(`{App ID: ${appId}}`)) {
      return line.trim();
    }
  }
  const m = String(noteText || "").match(
    new RegExp(`\\{App ID:\\s*${appId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\}[^\\n]*`)
  );
  return m ? m[0].trim() : "";
}

function shiftPlaceholderPayDatesNovToDec(noteText) {
  return String(noteText || "").replace(
    /(\{App ID:\s*(?:PLACE-EXP-|MANUAL-EXP-)[^}]+\}[^\n]*?)\{Pay date:\s*28-Nov-26\}/g,
    "$1{Pay date: 28-Dec-26}"
  );
}

function summarizeContractorNotes(notesObj) {
  let noteCells = 0;
  let realBlocks = 0;
  let manualBlocks = 0;
  let placeBlocks = 0;
  let otherBlocks = 0;
  const uniqueRealIds = new Set();

  for (const [k, raw] of Object.entries(notesObj || {})) {
    const coord = parseNoteCoord(k);
    if (!coord) continue;
    if (coord.r0 < 12 || coord.r0 > 110 || coord.c0 < 6 || coord.c0 > 47) continue;
    const txt = String(raw || "").trim();
    if (!txt) continue;
    noteCells++;
    const matches = [...txt.matchAll(/\{App ID:\s*([^}]*)\}/gi)];
    if (matches.length === 0) {
      otherBlocks++;
      continue;
    }
    for (const m of matches) {
      const id = String(m[1] || "").trim();
      if (/^PLACE-/i.test(id)) placeBlocks++;
      else if (/^MANUAL-/i.test(id)) manualBlocks++;
      else if (/^UNRECON-GAP/i.test(id)) otherBlocks++;
      else if (id) {
        realBlocks++;
        uniqueRealIds.add(id);
      }
    }
  }
  return { noteCells, realBlocks, uniqueRealCount: uniqueRealIds.size, manualBlocks, placeBlocks, otherBlocks };
}

async function downloadSnapshotTables(sb, snapshotPath) {
  const { data: blob, error } = await sb.storage.from("pulse-backups").download(snapshotPath);
  if (error || !blob) {
    throw new Error(`Failed to download snapshot ${snapshotPath}: ${error?.message || "Missing blob"}`);
  }
  const parsed = JSON.parse(zlib.gunzipSync(Buffer.from(await blob.arrayBuffer())).toString("utf8"));
  return {
    clientId: parsed.clientId || null,
    tables: parsed.tables || {},
  };
}

function buildSnapshotOutgoingsGrid(tables) {
  const outBp = (tables.pulse_client_tab_blueprints || []).find((b) => b.tab_name === "Outgoings");
  if (!outBp) throw new Error("Snapshot missing Outgoings tab blueprint.");

  const proj = projectOutgoingItemsToGrid({
    items: tables.pulse_outgoing_items || [],
    baseValuesGrid: outBp.base_values_grid || [],
    baseFormulasGrid: outBp.formulas_blueprint || [],
    baseNotesGrid: outBp.notes_meta || {},
  });

  const mergedNotes = cloneNotes(proj.notesGrid);
  for (const [k, v] of Object.entries(outBp.notes_meta || {})) {
    const coord = parseNoteCoord(k);
    if (!coord) continue;
    if (coord.r0 >= 12 && coord.r0 <= 110 && v && !mergedNotes[k]) {
      mergedNotes[k] = String(v);
    }
  }

  return {
    valuesGrid: clone2D(proj.valuesGrid),
    formulasGrid: clone2D(proj.formulasGrid),
    notesGrid: mergedNotes,
  };
}

function buildHealedOutgoings({ spec, liveOutRec, liveOutgNotesRec, snapGrid }) {
  const liveVals = clone2D(liveOutRec?.values_grid || []);
  const liveForms = clone2D(
    Array.isArray(liveOutRec?.formulas_grid) && liveOutRec.formulas_grid.length > 0
      ? liveOutRec.formulas_grid
      : liveVals
  );
  const liveNotes = cloneNotes(liveOutRec?.notes_grid || {});

  const healedVals = clone2D(liveVals);
  const healedForms = clone2D(liveForms);
  const healedNotes = cloneNotes(liveNotes);
  const auditLogs = [];

  if (spec.kind === "thrive" || spec.kind === "rascal") {
    for (let r0 = 12; r0 <= 109; r0++) {
      for (const c0 of MONTHLY_48_COLS) {
        if (isFormulaStr(liveForms[r0]?.[c0])) continue;
        const sv = snapGrid.valuesGrid[r0]?.[c0] ?? "";
        const lv = healedVals[r0]?.[c0] ?? "";
        if (cellsDiffer(sv, lv)) {
          setGridValueAndFormula(healedVals, healedForms, r0, c0, sv);
        }
      }
    }

    // Replace only contractor-zone notes (r0=12..110, c0=6..47), preserving rows >= 112 and __* metadata
    for (const k of Object.keys(healedNotes)) {
      const coord = parseNoteCoord(k);
      if (coord && coord.r0 >= 12 && coord.r0 <= 110 && coord.c0 >= 6 && coord.c0 <= 47) {
        delete healedNotes[k];
      }
    }
    for (const [k, v] of Object.entries(snapGrid.notesGrid || {})) {
      const coord = parseNoteCoord(k);
      if (coord && coord.r0 >= 12 && coord.r0 <= 110 && coord.c0 >= 6 && coord.c0 <= 47 && String(v || "").trim()) {
        healedNotes[k] = String(v);
      }
    }

    if (spec.kind === "thrive") {
      auditLogs.push("Restored Thrive contractor values & notes (rows 13..110) from 00:52 UTC snapshot; preserved rows 113+ notes & all other tabs.");
    }

    if (spec.kind === "rascal") {
      // 1) Re-apply 01:17 UTC stale placeholder pay-date shifts (28-Nov-26 -> 28-Dec-26) in rows 13..110
      let shiftedPayDateCount = 0;
      for (const [k, v] of Object.entries(healedNotes)) {
        const coord = parseNoteCoord(k);
        if (!coord || coord.r0 < 12 || coord.r0 > 109 || coord.c0 < 6 || coord.c0 > 47) continue;
        const nextV = shiftPlaceholderPayDatesNovToDec(v);
        if (nextV !== v) {
          healedNotes[k] = nextV;
          shiftedPayDateCount++;
        }
      }
      auditLogs.push(`Re-applied 01:17 UTC stale placeholder Pay date updates (28-Nov-26 -> 28-Dec-26) on ${shiftedPayDateCount} contractor cell(s).`);

      // 2) Re-apply 06:51:44 UTC Salo Creative Oct-26 (AB26 -> r0=25, c0=27)
      setGridValueAndFormula(healedVals, healedForms, 25, 27, 3600);
      healedNotes["25:27"] =
        "{App ID: MANUAL-EXP-Oct-26-SaloC-6611}{Amt: 3600}{Status:}{Rec date: 5-Nov-26}{Pay date: 28-Dec-26}{Description: Salo Creative expense}";
      auditLogs.push("Re-applied 06:51:44 UTC edit: AB26 (Salo Creative, Oct-26) = £3,600 + MANUAL-EXP note.");

      // 3) Re-apply 06:52 UTC FH1 Consulting Oct-26 (AB18 -> r0=17, c0=27)
      setGridValueAndFormula(healedVals, healedForms, 17, 27, 3937.5);
      healedNotes["17:27"] =
        "{App ID: MANUAL-EXP-Oct-26-FH1Co-2521}{Amt: 3937.50}{Status:}{Rec date: 5-Oct-26}{Pay date: 28-Dec-26}{Description: FHI Consulting October}";
      auditLogs.push("Re-applied 06:52 UTC edit: AB18 (FH1 Consulting, Oct-26) = £3,937.50 + updated MANUAL-EXP note.");

      // 4) Re-apply 06:53:46 UTC Smile Digital - Melissa Oct-26 (AB27 -> r0=26, c0=27; col A already 'Smile Digital - Melissa')
      setGridValueAndFormula(healedVals, healedForms, 26, 27, 720);
      healedNotes["26:27"] =
        "{App ID: MANUAL-EXP-Oct-26-Smile-3031}{Amt: 720}{Status:}{Rec date: 5-Nov-26}{Pay date: 28-Dec-26}{Description: Smile Digital - Melissa expense}";
      auditLogs.push("Re-applied 06:53:46 UTC edit: AB27 (Smile Digital - Melissa, Oct-26) = £720 + MANUAL-EXP note.");

      // 5) Preserve 06:54:36 & 07:30:34 UTC actualization: AB112="Zero" and AB111=0 with no note
      delete healedNotes["110:27"];
      auditLogs.push("Preserved Oct-26 actualization: AB112='Zero' and AB111 (Making up CoS) cleared of placeholder note.");
    }
  } else if (spec.kind === "mmc") {
    // Merge ONLY the 2 missing real PAID bills from 00:52 snapshot onto live MMC grid (preserving 13:37-13:40 user work)
    const mmcTargets = [
      {
        r0: 15,
        c0: 7,
        cellRef: "H16",
        vendor: "FORGN",
        appId: "43f701ef-1e56-4313-8ec3-9558e0e1d766",
        expectedVal: 5000,
      },
      {
        r0: 17,
        c0: 7,
        cellRef: "H18",
        vendor: "Jeremy Hunt",
        appId: "017b6e16-0531-4082-8131-2823e3902f0a",
        expectedVal: 1500,
      },
    ];

    for (const t of mmcTargets) {
      const k = `${t.r0}:${t.c0}`;
      const curNote = String(healedNotes[k] || "").trim();
      if (curNote.includes(t.appId)) {
        throw new Error(`MMC ${t.cellRef} already contains App ID ${t.appId}; aborting merge.`);
      }
      const snapNote = snapGrid.notesGrid[k] || "";
      const block = extractNoteBlockByAppId(snapNote, t.appId);
      if (!block) {
        throw new Error(`Could not extract App ID ${t.appId} block from MMC snapshot ${t.cellRef}.`);
      }
      healedNotes[k] = curNote ? `${curNote}\n${block}` : block;
      setGridValueAndFormula(healedVals, healedForms, t.r0, t.c0, t.expectedVal);
      auditLogs.push(`Merged missing bill ${t.appId} into ${t.cellRef} (${t.vendor}, Oct-26) and restored value £${t.expectedVal}.`);
    }
  }

  // Build OutgNotes A1:AV111 mirror (cols 0..47 only, preserving cols >= 48 parser formulas)
  const { safeNotes } = computePullOutgoingsNotesGrid_({ outgoingsNotesGrid: healedNotes });
  const healedOutgNotesVals = clone2D(liveOutgNotesRec?.values_grid || []);
  const healedOutgNotesForms = clone2D(
    Array.isArray(liveOutgNotesRec?.formulas_grid) && liveOutgNotesRec.formulas_grid.length > 0
      ? liveOutgNotesRec.formulas_grid
      : healedOutgNotesVals
  );
  const liveOutgNotesNotes = cloneNotes(liveOutgNotesRec?.notes_grid || {});

  for (let r0 = 0; r0 < 111; r0++) {
    ensureGridCell(healedOutgNotesVals, r0, 47);
    ensureGridCell(healedOutgNotesForms, r0, 47);
    for (let c0 = 0; c0 < 48; c0++) {
      const txt = safeNotes[r0]?.[c0] ?? "";
      healedOutgNotesVals[r0][c0] = txt;
      if (!isFormulaStr(healedOutgNotesForms[r0]?.[c0])) {
        healedOutgNotesForms[r0][c0] = txt;
      }
    }
  }

  // Collect exact value & note diffs inside contractor range (rows 13..111)
  const valueDiffs = [];
  for (let r0 = 12; r0 <= 111; r0++) {
    for (const c0 of MONTHLY_48_COLS) {
      const prevV = liveVals[r0]?.[c0] ?? "";
      const nextV = healedVals[r0]?.[c0] ?? "";
      if (cellsDiffer(prevV, nextV)) {
        if (isFormulaStr(liveForms[r0]?.[c0])) {
          throw new Error(`Refusing to overwrite formula cell at Outgoings!${colIdx0ToLetter(c0)}${r0 + 1}: ${liveForms[r0][c0]}`);
        }
        valueDiffs.push({
          r0,
          c0,
          r1: r0 + 1,
          colLetter: colIdx0ToLetter(c0),
          rowName: String(healedVals[r0]?.[0] || liveVals[r0]?.[0] || `Row ${r0 + 1}`),
          from: prevV,
          to: nextV,
        });
      }
    }
  }

  const noteDiffs = [];
  for (let r0 = 12; r0 <= 110; r0++) {
    for (let c0 = 6; c0 <= 47; c0++) {
      const k = `${r0}:${c0}`;
      const prevN = String(liveNotes[k] || "");
      const nextN = String(healedNotes[k] || "");
      if (prevN !== nextN) {
        noteDiffs.push({
          r0,
          c0,
          r1: r0 + 1,
          colLetter: colIdx0ToLetter(c0),
          rowName: String(healedVals[r0]?.[0] || liveVals[r0]?.[0] || `Row ${r0 + 1}`),
          from: prevN,
          to: nextN,
        });
      }
    }
  }

  return {
    healedVals,
    healedForms,
    healedNotes,
    safeNotes,
    healedOutgNotesVals,
    healedOutgNotesForms,
    liveOutgNotesNotes,
    valueDiffs,
    noteDiffs,
    auditLogs,
  };
}

function validateHealedClient(spec, healed) {
  const errors = [];
  const stats = summarizeContractorNotes(healed.healedNotes);

  for (let r0 = 12; r0 <= 111; r0++) {
    const vr = healed.healedVals[r0] || [];
    for (let c0 = 0; c0 <= 50; c0++) {
      const v = vr[c0];
      if (typeof v === "string" && /^#(REF|ERROR|NAME\?|VALUE!|DIV\/0!|N\/A)/.test(v.trim())) {
        errors.push(`Formula error value at Outgoings!${colIdx0ToLetter(c0)}${r0 + 1}: ${v}`);
      }
    }
  }

  if (spec.kind === "thrive") {
    if (stats.realBlocks !== 23) errors.push(`Expected Thrive realBlocks=23, got ${stats.realBlocks}`);
    if (healed.valueDiffs.length !== 3) errors.push(`Expected Thrive valueDiffs=3, got ${healed.valueDiffs.length}`);
  } else if (spec.kind === "rascal") {
    if (stats.uniqueRealCount !== 40 || stats.realBlocks !== 43) {
      errors.push(`Expected Rascal uniqueRealCount=40 & realBlocks=43, got ${stats.uniqueRealCount} & ${stats.realBlocks}`);
    }
    if (stats.manualBlocks !== 5) errors.push(`Expected Rascal manualBlocks=5, got ${stats.manualBlocks}`);
    if (healed.valueDiffs.length !== 28) errors.push(`Expected Rascal valueDiffs=28, got ${healed.valueDiffs.length}`);
  } else if (spec.kind === "mmc") {
    if (stats.realBlocks !== 14) errors.push(`Expected MMC realBlocks=14, got ${stats.realBlocks}`);
    if (healed.valueDiffs.length !== 2) errors.push(`Expected MMC valueDiffs=2, got ${healed.valueDiffs.length}`);
  }

  return { stats, errors };
}

async function applyHealToClient({ ctx, spec, healed }) {
  console.log(`\n[APPLY] 1. Creating pre-heal safety snapshot for ${ctx.clientName}...`);
  const safetySnap = await createClientSnapshot({
    clientName: ctx.clientName,
    triggerType: "pre_restore",
    label: "Pre-Outgoings contractor notes heal (2026-12-01)",
    createdBy: "Admin (CLI heal)",
  });
  console.log(`[APPLY]    Safety snapshot created: ${safetySnap?.id}`);

  const isBridgedLive =
    String(ctx.sheetBridgeMode || "").toLowerCase() === "live" &&
    Boolean(ctx.clientSheetId) &&
    !String(ctx.clientSheetId).startsWith("sb-");

  const { rawSheets } = getPrimaryRawGoogleClients();
  if (isBridgedLive) {
    if (!rawSheets) throw new Error("Failed to acquire raw Google Sheets client.");
    console.log(`[APPLY] 2. Pausing live Google Sheet bridge for ${ctx.clientName}...`);
    await setClientSheetBridgeMode(rawSheets, ctx.clientName, "off");

    try {
      // Double-check live sheet formulas before writing any cell values
      const [liveFormulaRes, metaRes] = await Promise.all([
        withRetry(() =>
          rawSheets.spreadsheets.values.get({
            spreadsheetId: ctx.clientSheetId,
            range: "Outgoings!A13:AX112",
            valueRenderOption: "FORMULA",
          })
        ),
        withRetry(() =>
          rawSheets.spreadsheets.get({
            spreadsheetId: ctx.clientSheetId,
            fields: "sheets(properties(sheetId,title))",
          })
        ),
      ]);

      const liveSheetForms = liveFormulaRes.data.values || [];
      const outMeta = (metaRes.data.sheets || []).find((s) => s.properties?.title === "Outgoings");
      if (!outMeta?.properties) throw new Error(`Outgoings tab not found in spreadsheet ${ctx.clientSheetId}`);
      const outGid = outMeta.properties.sheetId;

      for (const vd of healed.valueDiffs) {
        const sheetCellFormula = liveSheetForms[vd.r0 - 12]?.[vd.c0];
        if (isFormulaStr(sheetCellFormula)) {
          throw new Error(
            `ABORT: Live Google Sheet cell Outgoings!${vd.colLetter}${vd.r1} contains a formula (${sheetCellFormula}).`
          );
        }
      }

      if (healed.valueDiffs.length > 0) {
        console.log(`[APPLY] 3. Writing ${healed.valueDiffs.length} corrected value cell(s) to live Outgoings sheet...`);
        const valueRanges = healed.valueDiffs.map((vd) => {
          const v = vd.to;
          const outVal =
            v === undefined || v === null
              ? ""
              : typeof v === "string"
                ? sanitizeFormulaInput(v)
                : v;
          return {
            range: `'Outgoings'!${vd.colLetter}${vd.r1}`,
            values: [[outVal]],
          };
        });
        await withRetry(() =>
          rawSheets.spreadsheets.values.batchUpdate({
            spreadsheetId: ctx.clientSheetId,
            requestBody: {
              valueInputOption: "USER_ENTERED",
              data: valueRanges,
            },
          })
        );
      }

      console.log(`[APPLY] 4. Clearing contractor-zone notes (Outgoings!G13:AV111) and writing healed notes...`);
      const batchRequests = [
        {
          updateCells: {
            range: {
              sheetId: outGid,
              startRowIndex: 12,
              endRowIndex: 111,
              startColumnIndex: 6,
              endColumnIndex: 48,
            },
            fields: "note",
          },
        },
      ];

      for (const [k, rawNote] of Object.entries(healed.healedNotes || {})) {
        const coord = parseNoteCoord(k);
        if (!coord || coord.r0 < 12 || coord.r0 > 110 || coord.c0 < 6 || coord.c0 > 47) continue;
        const txt = String(rawNote || "");
        if (!txt.trim()) continue;
        batchRequests.push({
          updateCells: {
            range: {
              sheetId: outGid,
              startRowIndex: coord.r0,
              endRowIndex: coord.r0 + 1,
              startColumnIndex: coord.c0,
              endColumnIndex: coord.c0 + 1,
            },
            rows: [{ values: [{ note: txt }] }],
            fields: "note",
          },
        });
      }

      await withRetry(() =>
        rawSheets.spreadsheets.batchUpdate({
          spreadsheetId: ctx.clientSheetId,
          requestBody: { requests: batchRequests },
        })
      );

      console.log(`[APPLY] 5. Mirroring healed notes to live OutgNotes!A1:AV111...`);
      await withRetry(() =>
        rawSheets.spreadsheets.values.update({
          spreadsheetId: ctx.clientSheetId,
          range: "'OutgNotes'!A1:AV111",
          valueInputOption: "RAW",
          requestBody: { values: healed.safeNotes },
        })
      );

      // Read back Outgoings!A1:AX115 UNFORMATTED_VALUE to verify zero formula errors
      const rbRes = await withRetry(() =>
        rawSheets.spreadsheets.values.get({
          spreadsheetId: ctx.clientSheetId,
          range: "Outgoings!A1:AX115",
          valueRenderOption: "UNFORMATTED_VALUE",
        })
      );
      const rbVals = rbRes.data.values || [];
      const sheetErrs = [];
      for (let r0 = 0; r0 < rbVals.length; r0++) {
        for (let c0 = 0; c0 < (rbVals[r0] || []).length; c0++) {
          const val = rbVals[r0][c0];
          if (typeof val === "string" && /^#(REF|ERROR|NAME\?|VALUE!|DIV\/0!|N\/A)/.test(val.trim())) {
            sheetErrs.push(`Outgoings!${colIdx0ToLetter(c0)}${r0 + 1}=${val}`);
          }
        }
      }
      if (sheetErrs.length > 0) {
        throw new Error(`Live Google Sheet readback detected formula errors: ${sheetErrs.slice(0, 10).join(", ")}`);
      }
    } catch (sheetErr) {
      console.error(`[APPLY] Error during Google Sheet heal for ${ctx.clientName}:`, sheetErr?.message || sheetErr);
      throw sheetErr;
    }
  } else {
    console.log(`[APPLY] 2-5. Skipping Google Sheet writes for ${ctx.clientName} (pure Supabase / bridge=${ctx.sheetBridgeMode}).`);
  }

  console.log(`[APPLY] 6. Persisting Outgoings & OutgNotes blueprints and relational inputs to Supabase...`);
  await saveNativeClientTabBlueprint(ctx, "Outgoings", healed.healedVals, healed.healedForms, healed.healedNotes, {
    allowClearAllNotes: true,
    notesLoaded: true,
  });
  await saveNativeClientTabBlueprint(
    ctx,
    "OutgNotes",
    healed.healedOutgNotesVals,
    healed.healedOutgNotesForms,
    healed.liveOutgNotesNotes,
    { notesLoaded: true }
  );

  await reconcileClientOperatingInputsFromGrids(ctx, ["Outgoings", "OutgNotes"], {
    preloadedGrids: {
      Outgoings: {
        values: healed.healedVals,
        formulas: healed.healedForms,
        notes: healed.healedNotes,
      },
      OutgNotes: {
        values: healed.healedOutgNotesVals,
        formulas: healed.healedOutgNotesForms,
        notes: healed.liveOutgNotesNotes,
      },
    },
    forceFullUpsert: true,
    allowClearAllNotes: true,
  });

  console.log(`[APPLY] 7. Invalidating caches, recomputing dependent tabs & native master comparisons...`);
  invalidateMasterEngineCache(ctx.clientName, "client");
  invalidateClientNativeCalcCache(ctx.clientName);
  invalidateClientNativeMasterCompCache(ctx.clientName);
  if (ctx.clientSheetId) {
    await invalidatePmaClientCache(ctx.clientSheetId, ctx.masterSheetId || null, ["all"]).catch(() => {});
  }

  await recomputeClientFormulasForBridge(ctx.clientName, ["Outgoings", "OutgNotes"], {
    allowClearAllNotesTabs: ["Outgoings"],
  });
  await computeAndPersistNativeMasterComparisons(ctx, { domains: ["dir"], source: "db" }).catch((err) => {
    console.warn(`[APPLY] Warning during master comparison recompute (${ctx.clientName}): ${err?.message || err}`);
  });

  if (isBridgedLive) {
    console.log(`[APPLY] 8. Restoring sheet_bridge_mode='live' (capturing fresh baseline)...`);
    await setClientSheetBridgeMode(rawSheets, ctx.clientName, "live");
  }

  console.log(`[APPLY] Completed full Outgoings heal for ${ctx.clientName}!`);
}

async function processOneClient(sb, spec, apply) {
  const ctx = await resolveSupabaseSheetContext({ clientName: spec.clientName });
  if (!ctx?.clientId) {
    throw new Error(`Could not resolve client context for "${spec.clientName}".`);
  }
  if (spec.clientId && ctx.clientId !== spec.clientId) {
    throw new Error(`Client ID mismatch for ${spec.clientName}: expected ${spec.clientId}, got ${ctx.clientId}`);
  }

  console.log(`\n================================================================`);
  console.log(`Pulse Outgoings Heal (${apply ? "LIVE APPLY" : "DRY-RUN PREVIEW"})`);
  console.log(`Client: ${ctx.clientName} (${ctx.clientId})`);
  console.log(`Sheet: ${ctx.clientSheetId} | Bridge: ${ctx.sheetBridgeMode} | Compute: ${ctx.clientComputeMode}`);
  console.log(`Snapshot: ${spec.snapshotPath}`);
  console.log(`================================================================`);

  const [{ clientId: snapClientId, tables }, liveTabs] = await Promise.all([
    downloadSnapshotTables(sb, spec.snapshotPath),
    loadNativeClientTabRecordsBatch(ctx, ["Outgoings", "OutgNotes"], {
      source: "db",
      valuesOnly: false,
      includeNotes: true,
    }),
  ]);
  if (snapClientId && snapClientId !== ctx.clientId) {
    throw new Error(`Snapshot clientId mismatch: ${snapClientId} vs ${ctx.clientId}`);
  }

  const snapGrid = buildSnapshotOutgoingsGrid(tables);
  const liveOutRec = liveTabs?.Outgoings;
  const liveOutgNotesRec = liveTabs?.OutgNotes;
  if (!liveOutRec?.values_grid?.length) {
    throw new Error(`Live Outgoings blueprint missing for ${ctx.clientName}`);
  }

  const healed = buildHealedOutgoings({ spec, liveOutRec, liveOutgNotesRec, snapGrid });
  const validation = validateHealedClient(spec, healed);

  const liveNoteStats = summarizeContractorNotes(liveOutRec.notes_grid || {});
  console.log(`\nLive contractor notes:   ${JSON.stringify(liveNoteStats)}`);
  console.log(`Healed contractor notes: ${JSON.stringify(validation.stats)}`);
  console.log(`Integrity errors: ${validation.errors.length}`);
  if (validation.errors.length > 0) {
    console.error("VALIDATION ERRORS:", validation.errors);
    throw new Error(`Validation failed for ${ctx.clientName}: ${validation.errors.join("; ")}`);
  }

  console.log("\nTransformations:");
  for (const l of healed.auditLogs) console.log(`  - ${l}`);

  console.log(`\nValue Diffs (${healed.valueDiffs.length} cell(s)):`);
  for (const d of healed.valueDiffs) {
    console.log(`  ${d.colLetter}${d.r1} (${d.rowName}): ${JSON.stringify(d.from)} -> ${JSON.stringify(d.to)}`);
  }

  console.log(`\nNote Diffs (${healed.noteDiffs.length} cell(s)); showing up to 8 samples:`);
  for (const d of healed.noteDiffs.slice(0, 8)) {
    console.log(
      `  ${d.colLetter}${d.r1} (${d.rowName}): ${JSON.stringify(d.from.slice(0, 75))} -> ${JSON.stringify(d.to.slice(0, 75))}`
    );
  }

  if (apply) {
    await applyHealToClient({ ctx, spec, healed });
  } else {
    console.log(`\n[DRY-RUN] No writes performed for ${ctx.clientName}.`);
  }
}

async function main() {
  const { clientArg, apply } = parseCliArgs(process.argv);
  const key = clientArg.toLowerCase();

  let targetSpecs = [];
  if (key === "all") {
    targetSpecs = Object.values(CLIENT_SPECS);
  } else if (CLIENT_SPECS[key]) {
    targetSpecs = [CLIENT_SPECS[key]];
  } else {
    console.error(
      'Usage: node --env-file=.env.local scripts/heal-outgoings-from-snapshot.mjs --client <"Thrive Recruitment Marketing"|"Rascal Ventures"|"Measurable Marketing Consultancy"|"all"> [--dry-run|--apply]'
    );
    process.exit(1);
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    throw new Error("Missing Supabase credentials in environment.");
  }

  const sb = createClient(supabaseUrl, serviceKey);
  for (const spec of targetSpecs) {
    await processOneClient(sb, spec, apply);
  }
  console.log("\nAll requested client(s) processed successfully.");
  process.exit(0);
}

main().catch((err) => {
  console.error("OUTGOINGS HEAL FAILED:", err);
  process.exit(1);
});

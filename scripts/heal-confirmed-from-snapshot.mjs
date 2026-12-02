import zlib from "node:zlib";
import { createClient } from "@supabase/supabase-js";
import { getPrimaryRawGoogleClients, withRetry } from "../services/sheetsClient.js";
import {
  resolveSupabaseSheetContext,
  invalidateMasterEngineCache,
  recomputeClientFormulasForBridge,
} from "../services/masterEngineService.js";
import {
  projectRelationalModelToTabGrid,
  reconcileClientRelationalJobsFromGrids,
} from "../services/relationalJobsService.js";
import { saveNativeClientTabBlueprint } from "../services/nativeClientCalcService.js";
import {
  setClientSheetBridgeMode,
  clearPendingStructuralOpsById_,
  loadPendingStructuralOps_,
} from "../services/clientSheetBridgeService.js";
import { computeAndPersistNativeMasterComparisons } from "../services/nativeMasterComparisonService.js";
import { sanitizeFormulaInput, formatTextForSheetUserEntered } from "../utils/helpers.js";

const EPOCH_1899_MS = Date.UTC(1899, 11, 30);
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const CLIENT_SPECS = {
  incredibble: {
    clientId: "6c84e141-f0f0-46fa-8d52-2213a4f6ce3c",
    clientName: "Incredibble",
    snapshotPath: "snapshots/Incredibble/2026-12-01T00-52-21-110Z_snap_1796086341110_691ebb54.json.gz",
    kind: "incredibble",
  },
  "beyond the blueprint": {
    clientId: "08af3ed1-579d-483f-958e-e8840e33dcd1",
    clientName: "Beyond the Blueprint",
    snapshotPath: "snapshots/Beyond_the_Blueprint/2026-12-01T00-51-35-927Z_snap_1796086295927_9ec9ee24.json.gz",
    kind: "btb",
  },
};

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

function toExcelSerialUTC(year, month0, day) {
  return Math.round((Date.UTC(year, month0, day) - EPOCH_1899_MS) / 86400000);
}

function serialToIso(serial) {
  if (typeof serial !== "number" || !Number.isFinite(serial) || serial < 20000) return String(serial ?? "");
  return new Date(EPOCH_1899_MS + Math.round(serial) * 86400000).toISOString().slice(0, 10);
}

function colIdxToLetter(idx0) {
  let s = "";
  let n = idx0 + 1;
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function clone2D(grid, minCols = 98) {
  const rows = Array.isArray(grid) ? grid : [];
  return rows.map((r) => {
    const arr = Array.isArray(r) ? [...r] : [];
    while (arr.length < minCols) arr.push("");
    return arr;
  });
}

function cloneNotes(notesObj) {
  if (!notesObj || typeof notesObj !== "object") return {};
  return JSON.parse(JSON.stringify(notesObj));
}

function isRowNonEmpty(valRow, formRow) {
  for (let c = 0; c < Math.max(valRow?.length || 0, formRow?.length || 0); c++) {
    const v = valRow?.[c];
    const f = formRow?.[c];
    if (v !== "" && v !== null && v !== undefined) return true;
    if (typeof f === "string" && f.startsWith("=")) return true;
  }
  return false;
}

/**
 * Rewrites same-sheet A1 cell row references in a formula according to rowMap1 (oldRow1 -> newRow1).
 * Leaves external sheet refs (e.g. KeyInfo!$D$12, 'Yondr'!F184) and quoted string literals untouched.
 */
function rewriteSameSheetFormulaRows(formula, rowMap1) {
  if (typeof formula !== "string" || !formula.startsWith("=")) return formula;
  // Split around quoted string literals and external Sheet!A1 refs so neither is touched
  const parts = formula.split(/("(?:""|[^"])*"|(?:[A-Za-z0-9_]+|'[^']+')!\$?[A-Z]{1,3}\$?\d+)/g);
  return parts
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg; // string literal or cross-sheet ref
      return seg.replace(/(?<![A-Za-z0-9_!'])(\$?[A-Z]{1,3})(\$?)(\d+)\b/g, (full, colPart, rowDollar, numStr) => {
        const oldRow = Number(numStr);
        if (!Number.isInteger(oldRow) || !rowMap1.has(oldRow)) return full;
        const mapped = rowMap1.get(oldRow);
        return `${colPart}${rowDollar}${mapped}`;
      });
    })
    .join("");
}

function setCell(valuesGrid, formulasGrid, row1, col0, val, formula = val) {
  const r0 = row1 - 1;
  while (valuesGrid.length <= r0) valuesGrid.push(Array(98).fill(""));
  while (formulasGrid.length <= r0) formulasGrid.push(Array(98).fill(""));
  while (valuesGrid[r0].length <= col0) valuesGrid[r0].push("");
  while (formulasGrid[r0].length <= col0) formulasGrid[r0].push("");
  valuesGrid[r0][col0] = val;
  formulasGrid[r0][col0] = formula;
}

function clearRow(valuesGrid, formulasGrid, row1) {
  const r0 = row1 - 1;
  if (valuesGrid[r0]) valuesGrid[r0] = Array(valuesGrid[r0].length || 98).fill("");
  if (formulasGrid[r0]) formulasGrid[r0] = Array(formulasGrid[r0].length || 98).fill("");
}

function findJobRow1(valuesGrid, customerExact, jobNameExact) {
  const cTarget = String(customerExact || "").trim().toLowerCase();
  const jTarget = String(jobNameExact || "").trim().toLowerCase();
  for (let r0 = 1; r0 < valuesGrid.length; r0++) {
    const r = valuesGrid[r0] || [];
    const c = String(r[0] || "").trim().toLowerCase();
    const j = String(r[1] || "").trim().toLowerCase();
    if (c === cTarget && j === jTarget && (r[32] !== "" || r[37] !== "")) {
      return r0 + 1;
    }
  }
  return -1;
}

function mkMapByJobId(arr) {
  const m = new Map();
  for (const x of arr || []) {
    if (!m.has(x.job_id)) m.set(x.job_id, []);
    m.get(x.job_id).push(x);
  }
  return m;
}

async function downloadSnapshotTables(sb, snapshotPath) {
  const { data: blob, error } = await sb.storage.from("pulse-backups").download(snapshotPath);
  if (error || !blob) throw new Error(`Failed to download snapshot ${snapshotPath}: ${error?.message}`);
  const parsed = JSON.parse(zlib.gunzipSync(Buffer.from(await blob.arrayBuffer())).toString("utf8"));
  return parsed.tables || {};
}

function projectCleanSnapshotConfirmed(tables) {
  const confBp = (tables.pulse_client_tab_blueprints || []).find((b) => b.tab_name === "Confirmed");
  if (!confBp) throw new Error("Snapshot missing Confirmed tab blueprint");
  const proj = projectRelationalModelToTabGrid({
    tabName: "Confirmed",
    jobs: (tables.pulse_jobs || []).filter((j) => j.tab_type === "confirmed"),
    invoicesByJobId: mkMapByJobId(tables.pulse_job_invoices),
    expensesByJobId: mkMapByJobId(tables.pulse_job_expenses),
    baseValuesGrid: confBp.base_values_grid || [],
    baseFormulasGrid: confBp.formulas_blueprint || [],
    baseNotesGrid: confBp.notes_meta || {},
  });
  return {
    valuesGrid: clone2D(proj.valuesGrid, 98),
    formulasGrid: clone2D(proj.formulasGrid, 98),
    notesGrid: cloneNotes(proj.notesGrid),
  };
}

function buildIncredibbleHealedConfirmed(snapGrid) {
  const srcVals = snapGrid.valuesGrid;
  const srcForms = snapGrid.formulasGrid;
  const srcNotes = snapGrid.notesGrid;

  const lastPopR1 = (() => {
    for (let r = srcVals.length - 1; r >= 0; r--) {
      if (isRowNonEmpty(srcVals[r], srcForms[r])) return r + 1;
    }
    return 95;
  })();

  // Locate Yondr | Editorial work - Dec 2027 in snapshot (expected row 66) and Jan-May 2028 (rows 91-95)
  const dec27Row1 = findJobRow1(srcVals, "Yondr | Editorial", "Editorial work - Dec 2027");
  if (dec27Row1 !== 66) {
    throw new Error(`Expected Editorial work - Dec 2027 at snapshot row 66, found ${dec27Row1}`);
  }
  const bottom2028Rows1 = [];
  for (let r1 = 88; r1 <= lastPopR1; r1++) {
    const c = String(srcVals[r1 - 1]?.[0] || "").trim();
    const j = String(srcVals[r1 - 1]?.[1] || "").trim();
    if (c === "Yondr | Editorial" && /Editorial work - (Jan|Feb|Mar|Apr|May) 2028/.test(j)) {
      bottom2028Rows1.push(r1);
    }
  }
  if (bottom2028Rows1.length !== 5) {
    throw new Error(`Expected 5 orphaned 2028 runway rows at bottom of snapshot, found ${JSON.stringify(bottom2028Rows1)}`);
  }

  // Row mapping (1-indexed):
  // - Rows 1..66 stay at 1..66
  // - New rows 67..72 become Yondr Editorial Jan..Jun 2028 (6 contiguous rows)
  // - Old rows 67..90 shift +6 -> 73..96 (note old rows 91..95 moved into 67..71)
  const rowMap1 = new Map();
  for (let r1 = 1; r1 <= 66; r1++) rowMap1.set(r1, r1);
  for (let i = 0; i < 5; i++) rowMap1.set(bottom2028Rows1[i], 67 + i);
  for (let r1 = 67; r1 < bottom2028Rows1[0]; r1++) rowMap1.set(r1, r1 + 6);

  const totalOutRows = Math.max(srcVals.length + 6, 120);
  const totalOutCols = Math.max(98, ...srcVals.map((r) => r?.length || 0), ...srcForms.map((r) => r?.length || 0));
  const outVals = Array.from({ length: totalOutRows }, () => Array(totalOutCols).fill(""));
  const outForms = Array.from({ length: totalOutRows }, () => Array(totalOutCols).fill(""));
  const outNotes = {};

  // Copy preserved metadata keys (prefixed with __)
  for (const [k, v] of Object.entries(srcNotes)) {
    if (k.startsWith("__")) outNotes[k] = v;
  }

  // Place mapped rows (excluding moved 91..95 which we construct cleanly in 67..72 from Dec 2027 template)
  for (const [oldR1, newR1] of rowMap1.entries()) {
    if (oldR1 >= bottom2028Rows1[0] && oldR1 <= bottom2028Rows1[4]) continue;
    const vr = srcVals[oldR1 - 1] || [];
    const fr = srcForms[oldR1 - 1] || [];
    for (let c = 0; c < Math.max(vr.length, fr.length, 98); c++) {
      outVals[newR1 - 1][c] = vr[c] ?? "";
      const rawF = fr[c] ?? "";
      outForms[newR1 - 1][c] = typeof rawF === "string" && rawF.startsWith("=") ? rewriteSameSheetFormulaRows(rawF, rowMap1) : rawF;
    }
  }

  // Shift notes according to rowMap1
  for (const [k, v] of Object.entries(srcNotes)) {
    if (k.startsWith("__")) continue;
    const m = /^(\d+)[:,](\d+)$/.exec(k);
    if (!m) {
      outNotes[k] = v;
      continue;
    }
    const oldR1 = Number(m[1]) + 1;
    const col0 = Number(m[2]);
    const newR1 = rowMap1.get(oldR1);
    if (newR1) outNotes[`${newR1 - 1}:${col0}`] = v;
  }

  // Construct clean Jan 2028 .. Jun 2028 on rows 67..72 using Dec 2027 (row 66) pattern
  const dec27RowV = outVals[65];
  const auditLogs = [];
  for (let mIdx = 0; mIdx < 6; mIdx++) {
    const r1 = 67 + mIdx;
    const r0 = r1 - 1;
    const monShort = MONTHS_SHORT[mIdx];
    const startSerial = toExcelSerialUTC(2028, mIdx, 1);
    const endDay = new Date(Date.UTC(2028, mIdx + 1, 0)).getUTCDate();
    const endSerial = toExcelSerialUTC(2028, mIdx, endDay);
    const rowV = outVals[r0];
    const rowF = outForms[r0];

    rowV[0] = "Yondr | Editorial";
    rowF[0] = "Yondr | Editorial";
    rowV[1] = `Editorial work - ${monShort} 2028`;
    rowF[1] = `Editorial work - ${monShort} 2028`;
    rowV[30] = "[VarRetainer] Editorial work | baseRev:4170 | baseDC:2250 | end:31-Dec-2050 | day:28";
    rowF[30] = rowV[30];
    rowV[32] = 4170;
    rowF[32] = 4170;
    rowV[33] = 2250;
    rowF[33] = 2250;
    rowV[34] = dec27RowV[34] || "Yes";
    rowF[34] = rowV[34];
    rowV[35] = "Retainer";
    rowF[35] = "Retainer";
    if (dec27RowV[36]) {
      rowV[36] = dec27RowV[36];
      rowF[36] = dec27RowV[36];
    }

    // AL / AM dates with EOMONTH formulas chained cleanly from Dec 2027 (row 66)
    rowV[37] = startSerial;
    rowF[37] = `=eomonth(AL${r1 - 1},0)+1`;
    rowV[38] = endSerial;
    rowF[38] = `=eomonth(AL${r1},0)`;

    // Invoice slot 0 matching Dec 2027: AP = =AG<row>, AR = =AM<row>, AS = 30
    rowV[41] = 4170;
    rowF[41] = `=AG${r1}`;
    rowV[42] = "";
    rowF[42] = "";
    rowV[43] = endSerial;
    rowF[43] = `=AM${r1}`;
    rowV[44] = 30;
    rowF[44] = 30;

    // Preserve/set two 1125 placeholder direct cost slots matching Dec 2027 (75..89)
    const expSeed0 = 2000 + mIdx * 100 + 17;
    const expSeed1 = 2000 + mIdx * 100 + 64;
    setCell(outVals, outForms, r1, 75, "Placeholder Entry - Project Direct Cost");
    setCell(outVals, outForms, r1, 76, 1125);
    setCell(outVals, outForms, r1, 77, "No");
    setCell(outVals, outForms, r1, 78, startSerial);
    setCell(outVals, outForms, r1, 79, 30);
    setCell(outVals, outForms, r1, 81, `PLACE-EXP-${monShort}-28-${expSeed0}`);

    setCell(outVals, outForms, r1, 82, "Placeholder Entry - Project Direct Cost");
    setCell(outVals, outForms, r1, 83, 1125);
    setCell(outVals, outForms, r1, 84, "No");
    setCell(outVals, outForms, r1, 85, endSerial);
    setCell(outVals, outForms, r1, 86, 30);
    setCell(outVals, outForms, r1, 88, `PLACE-EXP-${monShort}-28-${expSeed1}`);
  }
  auditLogs.push("Relocated Jan–May 2028 from rows 91–95 + added Jun 2028 contiguously at rows 67–72 with AH=2250, AL/AM dates, AP=AG, and paired 1125 expense slots.");

  // Re-apply post-00:52 UTC verified live updates (matched strictly by job name / row relation, NOT old hardcoded rows)

  // 1) Yondr | Editorial | Editorial work - Nov 2026: live sheet has =Yondr!I220 -> 1590 (Ebony-Storm 550 + PLACE-EXP-Nov-26-4581 1040 on 5-Dec-26)
  const nov26R1 = findJobRow1(outVals, "Yondr | Editorial", "Editorial work - Nov 2026");
  if (nov26R1 > 0) {
    setCell(outVals, outForms, nov26R1, 33, 1590, "=Yondr!I220");
    setCell(outVals, outForms, nov26R1, 75, "Ebony-Storm Halladay (Yondr)");
    setCell(outVals, outForms, nov26R1, 76, 550);
    setCell(outVals, outForms, nov26R1, 77, "No");
    setCell(outVals, outForms, nov26R1, 78, toExcelSerialUTC(2026, 10, 25)); // 25-Nov-26
    setCell(outVals, outForms, nov26R1, 79, 30);
    setCell(outVals, outForms, nov26R1, 80, "Received");
    setCell(outVals, outForms, nov26R1, 81, "7543");
    setCell(outVals, outForms, nov26R1, 82, "Placeholder Entry - Project Direct Cost");
    setCell(outVals, outForms, nov26R1, 83, 1040);
    setCell(outVals, outForms, nov26R1, 84, "No");
    setCell(outVals, outForms, nov26R1, 85, toExcelSerialUTC(2026, 11, 5)); // 5-Dec-26
    setCell(outVals, outForms, nov26R1, 86, 30);
    setCell(outVals, outForms, nov26R1, 88, "PLACE-EXP-Nov-26-4581");
    auditLogs.push(`Updated Nov 2026 (Row ${nov26R1}): AH=1590 [=Yondr!I220], Slot 0 Ebony-Storm=550 (#7543), Slot 1 PLACE-EXP-Nov-26-4581=1040 (5-Dec-26).`);
  }

  // 2) Yondr | Editorial | Editorial work - Oct 2026: Inv Slot 0 (#9583) Days -> 38; Exp Slot 1 Days -> 38
  const oct26R1 = findJobRow1(outVals, "Yondr | Editorial", "Editorial work - Oct 2026");
  if (oct26R1 > 0) {
    setCell(outVals, outForms, oct26R1, 44, 38); // AS: Inv 1 days to pay
    setCell(outVals, outForms, oct26R1, 86, 38); // CI: Exp 2 days to pay
    auditLogs.push(`Updated Oct 2026 (Row ${oct26R1}): Inv #9583 days -> 38, Exp Slot 2 days -> 38.`);
  }

  // 3) Judilica UK LTD | Jyoti Patel (Aug 26 - Jan 27): child row (R+1) Slot 1 (AW..BA) = #9587, 17355, 30-Nov-26, 30, Sent
  const judParentR1 = findJobRow1(outVals, "Judilica UK LTD", "Jyoti Patel (Aug 26 - Jan 27)");
  if (judParentR1 > 0) {
    const judChildR1 = judParentR1 + 1;
    setCell(outVals, outForms, judChildR1, 48, 17355);
    setCell(outVals, outForms, judChildR1, 49, "9587");
    setCell(outVals, outForms, judChildR1, 50, toExcelSerialUTC(2026, 10, 30)); // 30-Nov-26
    setCell(outVals, outForms, judChildR1, 51, 30);
    setCell(outVals, outForms, judChildR1, 52, "Sent");
    auditLogs.push(`Updated Judilica Jyoti Patel child (Row ${judChildR1}): Slot 2 -> #9587 £17,355 (30-Nov-26, Sent).`);
  }

  // 4) Calibre One | Rob Grimsey/Amplify This: Slot 2 (#9578, BD..BH) Status -> Paid, Days -> 33
  const calR1 = findJobRow1(outVals, "Calibre One", "Rob Grimsey/Amplify This");
  if (calR1 > 0) {
    setCell(outVals, outForms, calR1, 58, 33); // BG: Inv 3 days to pay
    setCell(outVals, outForms, calR1, 59, "Paid"); // BH: Inv 3 status
    auditLogs.push(`Updated Calibre One (Row ${calR1}): Inv #9578 Status -> Paid, Days -> 33.`);
  }

  // 5) Placefirst | Oxfordshire | Nuneaton | Edinburgh: Exp Slots 0, 1, 2 days -> 38
  const pfOxR1 = findJobRow1(outVals, "Placefirst", "Oxfordshire | Nuneaton | Edinburgh");
  if (pfOxR1 > 0) {
    setCell(outVals, outForms, pfOxR1, 79, 38); // CB
    setCell(outVals, outForms, pfOxR1, 86, 38); // CI
    setCell(outVals, outForms, pfOxR1, 93, 38); // CP
    auditLogs.push(`Updated Placefirst Oxfordshire (Row ${pfOxR1}): Exp Slots 1-3 days -> 38.`);
  }

  // 6) Placefirst | Rightmove listings | Rightmove listings - Sunderland: Exp Slot 0 rec date -> 5-Dec-26
  const pfSunR1 = findJobRow1(outVals, "Placefirst | Rightmove listings", "Rightmove listings - Sunderland");
  if (pfSunR1 > 0) {
    setCell(outVals, outForms, pfSunR1, 78, toExcelSerialUTC(2026, 11, 5)); // CA -> 5-Dec-26
    auditLogs.push(`Updated Placefirst Sunderland (Row ${pfSunR1}): Exp Slot 1 rec date -> 5-Dec-26.`);
  }

  return {
    valuesGrid: outVals,
    formulasGrid: outForms,
    notesGrid: outNotes,
    auditLogs,
    shiftedRowCount: rowMap1.size,
  };
}

function buildBtbHealedConfirmed(snapGrid) {
  const outVals = clone2D(snapGrid.valuesGrid, 98);
  const outForms = clone2D(snapGrid.formulasGrid, 98);
  const outNotes = cloneNotes(snapGrid.notesGrid);
  const auditLogs = [];

  // Re-apply the 3 verified Dec 1 legitimate post-00:51 automation updates:
  // 1) R37: DC Thomson | Al Robson Coaching - phase 1a -> CA (col 78) 46331 -> 46361 (5-Dec-26)
  const r37 = findJobRow1(outVals, "DC Thomson", "Al Robson Coaching - phase 1a");
  if (r37 > 0) {
    setCell(outVals, outForms, r37, 78, 46361);
    auditLogs.push(`Updated DC Thomson Al Robson (Row ${r37}): Exp Slot 1 rec date -> 5-Dec-26 (46361).`);
  }

  // 2) R97: Transform UK | Continuing dialogue with Domains team child row (parent is R96) -> CB (col 79) 159 -> 188
  const r96Parent = findJobRow1(
    outVals,
    "Transform UK",
    'Continuing dialogue with Domains team ("Additional Prophet reports and debriefs as part of DD team coaching work")'
  );
  if (r96Parent > 0) {
    const r97Child = r96Parent + 1;
    setCell(outVals, outForms, r97Child, 79, 188);
    auditLogs.push(`Updated Transform UK Continuing dialogue child (Row ${r97Child}): Exp Slot 1 overdue days -> 188.`);
  }

  // 3) R102: Transform UK | Domains team way forward -> AZ (col 51) 37 -> 66 (#0093)
  const r102 = findJobRow1(outVals, "Transform UK", "Domains team way forward");
  if (r102 > 0) {
    setCell(outVals, outForms, r102, 51, 66);
    auditLogs.push(`Updated Transform UK Domains team way forward (Row ${r102}): Inv #0093 overdue days -> 66.`);
  }

  return {
    valuesGrid: outVals,
    formulasGrid: outForms,
    notesGrid: outNotes,
    auditLogs,
    shiftedRowCount: 0,
  };
}

function validateHealedGrid(valuesGrid, formulasGrid, notesGrid) {
  const errors = [];
  const formulaErrors = [];
  let maxRow1 = 1;
  for (let r0 = 0; r0 < valuesGrid.length; r0++) {
    const vr = valuesGrid[r0] || [];
    const fr = formulasGrid[r0] || [];
    if (isRowNonEmpty(vr, fr)) maxRow1 = r0 + 1;
    for (let c0 = 0; c0 < Math.max(vr.length, fr.length); c0++) {
      const f = fr[c0];
      const v = vr[c0];
      if (typeof v === "string" && /^#(REF|ERROR|NAME\?|VALUE!|DIV\/0!|N\/A)/.test(v.trim())) {
        formulaErrors.push(`R${r0 + 1}${colIdxToLetter(c0)}=${v}`);
      }
      if (typeof f === "string" && f.startsWith("=")) {
        if (/#REF!/i.test(f)) errors.push(`Formula #REF! at R${r0 + 1}${colIdxToLetter(c0)}: ${f}`);
      } else if (typeof v === "string" && v !== "" && v.trim() !== "-" && sanitizeFormulaInput(v) !== v) {
        errors.push(`Formula-trigger non-formula string at R${r0 + 1}${colIdxToLetter(c0)}: ${JSON.stringify(v)}`);
      }
    }
  }
  const noteCount = Object.keys(notesGrid || {}).filter((k) => !k.startsWith("__")).length;
  return { maxRow1, errors, formulaErrors, noteCount };
}

const SKIP_TEMPLATE_DIFF_COLS = new Set([40, 74, 106]); // AO, BW, DC are row-level sheet check formulas

function isStandardTemplateFormulaForRow(formula, row1) {
  if (typeof formula !== "string" || !formula.startsWith("=")) return false;
  // Standard row-indexed Confirmed formulas: e.g. =M53*KeyInfo!$D$13, =if(I53=0,"",I53), =F53, =if(AL53>AM53,"Err","")
  const rowRe = new RegExp(`(?<![0-9])${row1}(?![0-9])`);
  return rowRe.test(formula);
}

function summarizeDiffAgainstLiveSheet(healedVals, healedForms, liveVals, liveForms, maxRow1) {
  const maxCheck = Math.max(maxRow1, liveVals.length, liveForms.length);
  const diffRows = [];
  for (let r0 = 1; r0 < maxCheck; r0++) {
    const r1 = r0 + 1;
    const hv = healedVals[r0] || [];
    const hf = healedForms[r0] || [];
    const lv = liveVals[r0] || [];
    const lf = liveForms[r0] || [];
    const hc = `${String(hv[0] || "").trim()}|${String(hv[1] || "").trim()}`;
    const lc = `${String(lv[0] || "").trim()}|${String(lv[1] || "").trim()}`;
    const isBlankBoth = hc === "|" && lc === "|";
    const hAg = hv[32] ?? "";
    const hAh = hv[33] ?? "";
    const hAp = hv[41] ?? "";
    const lAg = lv[32] ?? "";
    const lAh = lv[33] ?? "";
    const lAp = lv[41] ?? "";
    const diffCols = [];
    const maxC = Math.max(hv.length, lv.length, hf.length, lf.length);
    for (let c = 0; c < maxC; c++) {
      if (SKIP_TEMPLATE_DIFF_COLS.has(c)) continue;
      if (isBlankBoth && isStandardTemplateFormulaForRow(lf[c], r1) && (hf[c] === "" || hf[c] === undefined || hf[c] === 0 || hf[c] === "0")) {
        continue;
      }
      const a = typeof hf[c] === "string" && hf[c].startsWith("=") ? hf[c] : String(hv[c] ?? "");
      const b = typeof lf[c] === "string" && lf[c].startsWith("=") ? lf[c] : String(lv[c] ?? "");
      if (a !== b) diffCols.push(c);
    }
    if (diffCols.length > 0) {
      diffRows.push({
        row1: r1,
        liveJob: lc === "|" ? "(blank)" : lc,
        healedJob: hc === "|" ? "(blank)" : hc,
        liveSummary: `AG=${lAg}, AH=${lAh}, AL=${lv[37] ?? ""}, AP=${lAp}`,
        healedSummary: `AG=${hAg}, AH=${hAh}, AL=${serialToIso(hv[37])}, AP=${hAp}`,
        changedColsCount: diffCols.length,
        changedColsSample: diffCols.slice(0, 8).map(colIdxToLetter).join(","),
      });
    }
  }
  return diffRows;
}

async function applyHealedToClient({
  ctx,
  sheets,
  healed,
  maxRow1,
}) {
  const sid = ctx.clientSheetId;
  console.log(`\n[APPLY] 1. Pausing bridge for ${ctx.clientName} and clearing pending structural ops...`);
  await setClientSheetBridgeMode(sheets, ctx.clientName, "off");
  const pendingOps = await loadPendingStructuralOps_(ctx.clientName).catch(() => []);
  if (pendingOps.length > 0) {
    await clearPendingStructuralOpsById_(
      ctx.clientName,
      pendingOps.map((o) => o.id),
      { clientName: ctx.clientName }
    );
  }

  console.log(`[APPLY] 2. Inspecting Google Sheet ${sid} Confirmed tab...`);
  const metaRes = await sheets.spreadsheets.get({
    spreadsheetId: sid,
    fields: "sheets(properties(sheetId,title,gridProperties))",
  });
  const confMeta = (metaRes.data.sheets || []).find((s) => s.properties?.title === "Confirmed");
  if (!confMeta?.properties) throw new Error(`Confirmed tab not found in spreadsheet ${sid}`);
  const confSheetId = confMeta.properties.sheetId;
  const currentMaxRows = confMeta.properties.gridProperties?.rowCount || 200;
  const targetMaxRows = Math.max(maxRow1 + 10, 120);

  if (currentMaxRows < targetMaxRows) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: sid,
      requestBody: {
        requests: [
          {
            appendDimension: {
              sheetId: confSheetId,
              dimension: "ROWS",
              length: targetMaxRows - currentMaxRows,
            },
          },
        ],
      },
    });
  }

  // Build USER_ENTERED matrix (preserve formulas on formula cells + canonical row-check formulas on AO/BW/DC)
  const liveTemplateRes = await sheets.spreadsheets.values.get({
    spreadsheetId: sid,
    range: `Confirmed!A1:${colIdxToLetter(Math.max(107, (healed.valuesGrid[0]?.length || 98) - 1))}${maxRow1}`,
    valueRenderOption: "FORMULA",
  });
  const liveTemplateForms = liveTemplateRes.data.values || [];
  const colCount = Math.max(98, healed.valuesGrid[0]?.length || 98, healed.formulasGrid[0]?.length || 98, ...(liveTemplateForms.slice(0, 5).map((r) => r?.length || 0)));
  const row3Template = liveTemplateForms[2] || [];
  const rowMapFrom3 = (c0, r1) => {
    const f3 = row3Template[c0];
    if (typeof f3 !== "string" || !f3.startsWith("=")) return null;
    return f3.replace(/(?<=[A-Z$])3\b/g, String(r1));
  };

  const writeMatrix = [];
  for (let r0 = 0; r0 < maxRow1; r0++) {
    const r1 = r0 + 1;
    const vr = healed.valuesGrid[r0] || [];
    const fr = healed.formulasGrid[r0] || [];
    const lfr = liveTemplateForms[r0] || [];
    const isHealedBlankRow = r1 >= 2 && !String(vr[0] || "").trim() && !String(vr[1] || "").trim() && !vr[32] && !vr[41] && !vr[76];
    const rowOut = [];
    for (let c0 = 0; c0 < colCount; c0++) {
      const f = fr[c0];
      if (r1 >= 2 && SKIP_TEMPLATE_DIFF_COLS.has(c0)) {
        const tmplF = rowMapFrom3(c0, r1);
        if (tmplF) {
          rowOut.push(tmplF);
          continue;
        }
      }
      if (isHealedBlankRow && isStandardTemplateFormulaForRow(lfr[c0], r1) && (f === "" || f === undefined || f === 0 || f === "0")) {
        rowOut.push(lfr[c0]);
        continue;
      }
      if (typeof f === "string" && f.startsWith("=")) {
        rowOut.push(f);
      } else {
        const v = vr[c0];
        const HEAL_TEXT_ONLY_COLS = new Set([
          0, 1, 2, 4, 7, 27, 30, 34, 35, 36,
          42, 45, 49, 52, 56, 59,
          75, 77, 80, 81, 82, 84, 87, 88, 89, 91, 94, 95,
        ]);
        if (v === undefined || v === null) rowOut.push("");
        else if (r1 >= 2 && HEAL_TEXT_ONLY_COLS.has(c0)) {
          rowOut.push(formatTextForSheetUserEntered(String(v)));
        } else if (typeof v === "string") rowOut.push(v.trim() === "-" ? "-" : sanitizeFormulaInput(v));
        else rowOut.push(v);
      }
    }
    writeMatrix.push(rowOut);
  }

  // Clear stale rows beyond maxRow1 up to populated+500 (never 5000+ blank rows if not needed, or bounded)
  if (currentMaxRows > maxRow1) {
    const clearEndRow = Math.min(currentMaxRows, Math.max(maxRow1 + 500, 600));
    await withRetry(() =>
      sheets.spreadsheets.values.clear({
        spreadsheetId: sid,
        range: `Confirmed!A${maxRow1 + 1}:${colIdxToLetter(colCount - 1)}${clearEndRow}`,
      })
    );
  }

  console.log(`[APPLY] 3. Writing ${writeMatrix.length} rows x ${colCount} cols to Confirmed!A1...`);
  await withRetry(() =>
    sheets.spreadsheets.values.update({
      spreadsheetId: sid,
      range: `Confirmed!A1`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values: writeMatrix },
    })
  );

  // Unhide job rows 25..maxRow1 and update cell notes in Confirmed (keep range tight so Sheets never 503s)
  const noteClearEndRow = Math.min(currentMaxRows, maxRow1 + 60);
  const noteCols = Math.min(colCount, 98);
  const batchRequests = [
    {
      updateDimensionProperties: {
        range: {
          sheetId: confSheetId,
          dimension: "ROWS",
          startIndex: 24,
          endIndex: maxRow1,
        },
        properties: { hiddenByUser: false },
        fields: "hiddenByUser",
      },
    },
    {
      updateCells: {
        range: {
          sheetId: confSheetId,
          startRowIndex: 1,
          endRowIndex: noteClearEndRow,
          startColumnIndex: 0,
          endColumnIndex: noteCols,
        },
        fields: "note",
      },
    },
  ];
  for (const [key, noteText] of Object.entries(healed.notesGrid || {})) {
    if (key.startsWith("__") || !String(noteText ?? "").trim()) continue;
    const m = /^(\d+)[:,](\d+)$/.exec(key);
    if (!m) continue;
    const r0 = Number(m[1]);
    const c0 = Number(m[2]);
    if (r0 < 1 || r0 >= noteClearEndRow || c0 < 0 || c0 >= noteCols) continue;
    batchRequests.push({
      updateCells: {
        range: {
          sheetId: confSheetId,
          startRowIndex: r0,
          endRowIndex: r0 + 1,
          startColumnIndex: c0,
          endColumnIndex: c0 + 1,
        },
        rows: [{ values: [{ note: String(noteText) }] }],
        fields: "note",
      },
    });
  }
  await withRetry(() =>
    sheets.spreadsheets.batchUpdate({
      spreadsheetId: sid,
      requestBody: { requests: batchRequests },
    })
  );

  console.log(`[APPLY] 4. Reading back live Confirmed tab to verify Google Sheets evaluation...`);
  const [rbValsRes, rbFormsRes] = await Promise.all([
    sheets.spreadsheets.values.get({
      spreadsheetId: sid,
      range: `Confirmed!A1:${colIdxToLetter(colCount - 1)}${maxRow1}`,
      valueRenderOption: "UNFORMATTED_VALUE",
    }),
    sheets.spreadsheets.values.get({
      spreadsheetId: sid,
      range: `Confirmed!A1:${colIdxToLetter(colCount - 1)}${maxRow1}`,
      valueRenderOption: "FORMULA",
    }),
  ]);
  const rbVals = clone2D(rbValsRes.data.values || [], colCount);
  const rbForms = clone2D(rbFormsRes.data.values || [], colCount);

  // Preserve cached external values ONLY for cells whose formula references an external/missing tab (e.g. =Yondr!F184)
  for (let r0 = 0; r0 < maxRow1; r0++) {
    for (let c0 = 0; c0 < colCount; c0++) {
      const f = rbForms[r0]?.[c0];
      const v = rbVals[r0]?.[c0];
      const hv = healed.valuesGrid[r0]?.[c0];
      if (typeof f === "string" && /^=.*Yondr!/i.test(f) && (typeof v === "string" && v.startsWith("#") || v === "")) {
        rbVals[r0][c0] = hv;
      }
    }
  }

  console.log(`[APPLY] 5. Persisting healed Confirmed blueprint & relational jobs into Supabase...`);
  await saveNativeClientTabBlueprint(ctx, "Confirmed", rbVals, rbForms, healed.notesGrid, {
    allowClearAllNotes: true,
    notesLoaded: true,
  });

  await reconcileClientRelationalJobsFromGrids(ctx, ["Confirmed"], {
    preloadedGrids: {
      Confirmed: {
        values: rbVals,
        formulas: rbForms,
        notes: healed.notesGrid,
      },
    },
    forceFullUpsert: true,
  });
  invalidateMasterEngineCache(ctx.clientName, "client");

  console.log(`[APPLY] 6. Recomputing dependent client tabs & native master comparisons...`);
  await recomputeClientFormulasForBridge(ctx.clientName, ["Confirmed"], {
    allowClearAllNotesTabs: ["Confirmed"],
  });
  await computeAndPersistNativeMasterComparisons(ctx, { source: "heal_script" }).catch((err) => {
    console.warn(`[APPLY] Warning during master comparison recompute: ${err?.message || err}`);
  });

  console.log(`[APPLY] 7. Restoring sheet_bridge_mode='live' (capturing full multi-tab bridge baseline)...`);
  await setClientSheetBridgeMode(sheets, ctx.clientName, "live");
  console.log(`[APPLY] Completed full heal & verification for ${ctx.clientName}!`);
}

async function main() {
  const { clientArg, apply } = parseCliArgs(process.argv);
  const spec = CLIENT_SPECS[clientArg.toLowerCase()];
  if (!spec) {
    console.error('Usage: node --env-file=.env.local scripts/heal-confirmed-from-snapshot.mjs --client <"Incredibble"|"Beyond the Blueprint"> [--dry-run|--apply]');
    process.exit(1);
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) throw new Error("Missing Supabase credentials in environment.");

  const sb = createClient(supabaseUrl, serviceKey);
  const ctx = await resolveSupabaseSheetContext({ clientName: spec.clientName });
  if (!ctx || ctx.clientId !== spec.clientId) {
    throw new Error(`Client context mismatch for ${spec.clientName}: expected ${spec.clientId}, got ${ctx?.clientId}`);
  }

  console.log(`================================================================`);
  console.log(`Pulse Confirmed Heal (${apply ? "LIVE APPLY" : "DRY-RUN PREVIEW"})`);
  console.log(`Client: ${ctx.clientName} (${ctx.clientId})`);
  console.log(`Client Sheet: ${ctx.clientSheetId} | Bridge Mode: ${ctx.sheetBridgeMode}`);
  console.log(`Snapshot: ${spec.snapshotPath}`);
  console.log(`================================================================`);

  const tables = await downloadSnapshotTables(sb, spec.snapshotPath);
  const snapGrid = projectCleanSnapshotConfirmed(tables);
  const healed =
    spec.kind === "incredibble"
      ? buildIncredibbleHealedConfirmed(snapGrid)
      : buildBtbHealedConfirmed(snapGrid);

  const validation = validateHealedGrid(healed.valuesGrid, healed.formulasGrid, healed.notesGrid);
  console.log(`\nValidation: lastPopulatedRow=${validation.maxRow1}, notes=${validation.noteCount}, integrityErrors=${validation.errors.length}, valueErrors=${validation.formulaErrors.length}`);
  if (validation.errors.length > 0) {
    console.error("INTEGRITY ERRORS:", validation.errors);
    process.exit(2);
  }
  if (validation.formulaErrors.length > 0) {
    console.warn("Formula value warnings in projected grid:", validation.formulaErrors.slice(0, 10));
  }

  console.log("\nHeal Transformations Applied:");
  for (const l of healed.auditLogs) console.log(`  - ${l}`);

  // Read real live Google Sheet Confirmed via rawSheets (bypasses Supabase virtual sheets proxy)
  const { rawSheets: sheets } = getPrimaryRawGoogleClients();
  if (!sheets) throw new Error("Failed to acquire raw Google Sheets client.");
  const [liveValRes, liveFormRes] = await Promise.all([
    sheets.spreadsheets.values.get({
      spreadsheetId: ctx.clientSheetId,
      range: `Confirmed!A1:CT${Math.max(validation.maxRow1 + 15, 170)}`,
      valueRenderOption: "UNFORMATTED_VALUE",
    }),
    sheets.spreadsheets.values.get({
      spreadsheetId: ctx.clientSheetId,
      range: `Confirmed!A1:CT${Math.max(validation.maxRow1 + 15, 170)}`,
      valueRenderOption: "FORMULA",
    }),
  ]);
  const liveVals = clone2D(liveValRes.data.values || [], 98);
  const liveForms = clone2D(liveFormRes.data.values || [], 98);

  const diffRows = summarizeDiffAgainstLiveSheet(healed.valuesGrid, healed.formulasGrid, liveVals, liveForms, validation.maxRow1);
  console.log(`\nDiff vs Live Google Sheet (${diffRows.length} rows differ across Confirmed, excluding row-check formulas AO/BW/DC!):`);
  for (const d of diffRows.slice(0, 80)) {
    console.log(`  R${d.row1}: LIVE=[${d.liveJob}] (${d.liveSummary}) -> HEALED=[${d.healedJob}] (${d.healedSummary}) [${d.changedColsCount} cols: ${d.changedColsSample}]`);
  }
  if (diffRows.length > 80) {
    console.log(`  ... and ${diffRows.length - 80} more rows.`);
  }

  if (spec.kind === "incredibble") {
    console.log("\nSpot-Check Healed Incredibble Key Rows:");
    for (const r1 of [45, 47, 48, 49, 51, 52, 53, 55, 66, 67, 68, 69, 70, 71, 72, 74, 76, 83, 84, 88, 90]) {
      const vr = healed.valuesGrid[r1 - 1] || [];
      const fr = healed.formulasGrid[r1 - 1] || [];
      console.log(
        `  R${r1}: ${vr[0] || ""} | ${vr[1] || ""} | AG=${vr[32] ?? ""} (${fr[32] ?? ""}) | AH=${vr[33] ?? ""} (${fr[33] ?? ""}) | AL=${serialToIso(vr[37])} | AM=${serialToIso(vr[38])} | AP=${vr[41] ?? ""} (${fr[41] ?? ""}) | BY=${fr[76] ?? ""}`
      );
    }
  }

  if (!apply) {
    console.log("\n[DRY-RUN] No writes were performed to Google Sheets or Supabase. Re-run with --apply to execute.");
    process.exit(0);
  }

  await applyHealedToClient({
    ctx,
    sheets,
    healed,
    maxRow1: validation.maxRow1,
  });
  process.exit(0);
}

main().catch((err) => {
  console.error("HEAL FAILED:", err);
  process.exit(1);
});

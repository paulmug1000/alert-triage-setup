/**
 * ============================================================================
 * PULSE PHASE 10 STAGE 0: SHEET BRIDGE FORMATTING & ROW-GROUP SYNC
 * ============================================================================
 * Builds Google Sheets API `batchUpdate` formatting & outline requests for:
 *   1. Slot formatting (`repeatCell`): toggles `bold` + `underline` on
 *      `PLACE-INV` / `MANUAL-INV` / `PLACE-EXP` auto-placeholder slots (and
 *      resets them on real/manual/empty slots), plus date (`d-mmm-yy`), ref
 *      (`TEXT`), Confirmed `ofWhichRechgd` (`[$£]#,##0.00`), and `costMonth`
 *      (`CLIP`) formats whenever slots shift or clear on outbound sync.
 *   2. Child-row `rowGroups` (`addDimensionGroup` / `deleteDimensionGroup` /
 *      `updateDimensionProperties` `hiddenByUser: false`) when multi-row jobs
 *      grow or shrink — keeping empty spacer rows in place (never emitting
 *      `deleteDimension`, per User Decision #4).
 *
 * Strictly isolated inside `services/sheetBridge/`.
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/sheetBridge/sheetBridgeFormattingSync.js must never run in browser code."
  );
}

const INV_SLOT_STARTS_0 = [41, 48, 55];
const EXP_SLOT_STARTS_0 = [75, 82, 89];

function isAutoInvoicePlaceholderRef_(ref) {
  const s = String(ref || "").trim().toUpperCase();
  return s.includes("PLACE-INV") || s.includes("MANUAL-INV");
}

function isAutoExpensePlaceholderId_(id) {
  const s = String(id || "").trim().toUpperCase();
  return s.includes("PLACE-EXP") || s.includes("MANUAL-EXP");
}

function classifySlotValuesForFormatting_(vals, kind, isConfTab) {
  if (kind === "invoice") {
    const ref = String(vals[1] ?? "").trim();
    const isAuto = isAutoInvoicePlaceholderRef_(ref);
    const tier = isAuto ? 2 : 0;
    return { tier, isAuto };
  }
  const desc = String(vals[0] ?? "").trim();
  const st = String(vals[5] ?? "").trim();
  const id = String(vals[6] ?? "").trim();
  const isPaid = ["paid", "complete", "part-paid (paid)"].includes(st.toLowerCase());
  const isAuto = !isPaid && (isAutoExpensePlaceholderId_(id) || (!id && /^placeholder/i.test(desc)));
  const tier = isAuto ? 2 : 0;
  return { tier, isAuto };
}

function resolveTouchedSlotFromCol_(tabName, col0) {
  const isConfTab = tabName === "Confirmed";
  const invWidth = isConfTab ? 7 : 5;
  for (let i = 0; i < INV_SLOT_STARTS_0.length; i++) {
    const base = INV_SLOT_STARTS_0[i];
    if (col0 >= base && col0 < base + invWidth) {
      return { kind: "invoice", slotNum: i + 1, base, width: invWidth };
    }
  }
  for (let i = 0; i < EXP_SLOT_STARTS_0.length; i++) {
    const base = EXP_SLOT_STARTS_0[i];
    if (col0 >= base && col0 < base + 7) {
      return { kind: "expense", slotNum: i + 1, base, width: 7 };
    }
  }
  return null;
}

/**
 * Builds Google Sheets `repeatCell` formatting requests for all invoice/expense
 * slots touched by outbound cell changes on `Confirmed` or `Pipeline`.
 */
export function buildOutboundSlotFormattingRequests({
  tabName,
  sheetId,
  outboundCellChanges = [],
  supaValues = [],
  maxRowCount = null,
} = {}) {
  if ((tabName !== "Confirmed" && tabName !== "Pipeline") || !Number.isInteger(sheetId)) {
    return [];
  }
  if (!Array.isArray(outboundCellChanges) || outboundCellChanges.length === 0) {
    return [];
  }

  const isConfTab = tabName === "Confirmed";
  const touchedSlots = new Map();

  for (const ch of outboundCellChanges) {
    if (!ch || ch.tabName !== tabName) continue;
    const r0 = Number(ch.row0);
    const c0 = Number(ch.col0);
    if (!Number.isInteger(r0) || r0 < 1 || !Number.isInteger(c0) || c0 < 41) continue;
    if (Number.isInteger(maxRowCount) && maxRowCount > 0 && r0 >= maxRowCount) continue;

    const slotMeta = resolveTouchedSlotFromCol_(tabName, c0);
    if (!slotMeta) continue;
    const k = `${r0}:${slotMeta.kind}:${slotMeta.slotNum}`;
    if (!touchedSlots.has(k)) {
      touchedSlots.set(k, { row0: r0, ...slotMeta });
    }
  }

  if (touchedSlots.size === 0) return [];

  const requests = [];
  for (const slot of touchedSlots.values()) {
    const { row0, kind, base, width } = slot;
    const rowArr = Array.isArray(supaValues[row0]) ? supaValues[row0] : [];
    const vals = new Array(width);
    for (let k = 0; k < width; k++) {
      vals[k] = rowArr[base + k] ?? "";
    }
    const { tier } = classifySlotValuesForFormatting_(vals, kind, isConfTab);
    const isAutoPh = tier === 2;

    requests.push({
      repeatCell: {
        range: {
          sheetId,
          startRowIndex: row0,
          endRowIndex: row0 + 1,
          startColumnIndex: base,
          endColumnIndex: base + width,
        },
        cell: {
          userEnteredFormat: {
            textFormat: { bold: isAutoPh, underline: isAutoPh, italic: false, strikethrough: false },
          },
        },
        fields:
          "userEnteredFormat.textFormat.bold,userEnteredFormat.textFormat.underline,userEnteredFormat.textFormat.italic,userEnteredFormat.textFormat.strikethrough",
      },
    });

    const dateColOffset = kind === "invoice" ? 2 : 3;
    requests.push({
      repeatCell: {
        range: {
          sheetId,
          startRowIndex: row0,
          endRowIndex: row0 + 1,
          startColumnIndex: base + dateColOffset,
          endColumnIndex: base + dateColOffset + 1,
        },
        cell: {
          userEnteredFormat: { numberFormat: { type: "DATE", pattern: "d-mmm-yy" } },
        },
        fields: "userEnteredFormat.numberFormat",
      },
    });

    if (kind === "invoice") {
      requests.push({
        repeatCell: {
          range: {
            sheetId,
            startRowIndex: row0,
            endRowIndex: row0 + 1,
            startColumnIndex: base + 1,
            endColumnIndex: base + 2,
          },
          cell: {
            userEnteredFormat: { numberFormat: { type: "TEXT" } },
          },
          fields: "userEnteredFormat.numberFormat",
        },
      });
      if (isConfTab) {
        requests.push(
          {
            repeatCell: {
              range: {
                sheetId,
                startRowIndex: row0,
                endRowIndex: row0 + 1,
                startColumnIndex: base + 5,
                endColumnIndex: base + 6,
              },
              cell: {
                userEnteredFormat: { numberFormat: { type: "CURRENCY", pattern: "[$£]#,##0.00" } },
              },
              fields: "userEnteredFormat.numberFormat",
            },
          },
          {
            repeatCell: {
              range: {
                sheetId,
                startRowIndex: row0,
                endRowIndex: row0 + 1,
                startColumnIndex: base + 6,
                endColumnIndex: base + 7,
              },
              cell: {
                userEnteredFormat: { wrapStrategy: "CLIP" },
              },
              fields: "userEnteredFormat.wrapStrategy",
            },
          }
        );
      }
    }
  }

  return requests;
}

function isRowCellPopulated_(val) {
  return val !== undefined && val !== null && String(val).trim() !== "";
}

function isChildRowActiveInGrid_(row = [], tabName = "Confirmed") {
  if (!Array.isArray(row) || row.length === 0) return false;
  // Retainer period summary cols (F/G or AG/AH/AL/AM/AN)
  if (
    isRowCellPopulated_(row[32]) ||
    isRowCellPopulated_(row[33]) ||
    isRowCellPopulated_(row[37]) ||
    isRowCellPopulated_(row[38]) ||
    isRowCellPopulated_(row[39])
  ) {
    return true;
  }
  const isConfTab = tabName === "Confirmed";
  const invWidth = isConfTab ? 7 : 5;
  for (const base of INV_SLOT_STARTS_0) {
    for (let k = 0; k < invWidth; k++) {
      if (isRowCellPopulated_(row[base + k])) return true;
    }
  }
  for (const base of EXP_SLOT_STARTS_0) {
    for (let k = 0; k < 7; k++) {
      if (isRowCellPopulated_(row[base + k])) return true;
    }
  }
  return false;
}

/**
 * Builds `addDimensionGroup`, `deleteDimensionGroup`, and `updateDimensionProperties`
 * (`hiddenByUser: false`) requests for multi-row jobs on `Confirmed`/`Pipeline` so
 * `+/-` outlines grow with new child rows and shrink/unhide when overflow rows empty
 * out into safe blank spacer rows (never issuing `deleteDimension`, per User Answer #4).
 */
export function buildJobRowGroupSyncRequests({
  tabName,
  sheetId,
  jobs = [],
  bridgeLayoutByEntityKey = null,
  supaValues = [],
  liveRowGroups = [],
  touchedRows0 = null,
  fullSweep = false,
  maxRowCount = null,
} = {}) {
  if ((tabName !== "Confirmed" && tabName !== "Pipeline") || !Number.isInteger(sheetId)) {
    return [];
  }

  const touchedSet = touchedRows0 instanceof Set ? touchedRows0 : null;
  const requests = [];
  const activeBands = [];
  const rowCap = Number.isInteger(maxRowCount) && maxRowCount > 0 ? maxRowCount : supaValues.length;

  for (const job of jobs || []) {
    if (!job?.id) continue;
    const pin = bridgeLayoutByEntityKey?.get?.(`job:${job.id}`) || null;
    const parentRow1 = Number(pin?.sheet_row_num || job.sheet_row_num || 0);
    if (!Number.isInteger(parentRow1) || parentRow1 < 2) continue;
    const parentRow0 = parentRow1 - 1;
    const maxSpan = Math.max(
      Number(pin?.child_row_count || 0),
      Number(job.sheet_child_row_count || 0)
    );

    if (!fullSweep && touchedSet) {
      let overlaps = false;
      const scanEnd = parentRow0 + Math.max(maxSpan, 1) + 2;
      for (let r = parentRow0; r <= scanEnd; r++) {
        if (touchedSet.has(r)) {
          overlaps = true;
          break;
        }
      }
      if (!overlaps) continue;
    }

    let activeChildCount = 0;
    const checkLimit = Math.min(rowCap - 1 - parentRow0, Math.max(maxSpan, 0));
    for (let off = 1; off <= checkLimit; off++) {
      const r0 = parentRow0 + off;
      const row = Array.isArray(supaValues[r0]) ? supaValues[r0] : [];
      // Stop if a sibling job row begins here unexpectedly
      if (isRowCellPopulated_(row[0]) && isRowCellPopulated_(row[1])) {
        // Double check it's not a retainer child repeating customer/job names? Wait: retainer children leave A/B blank in Confirmed/Pipeline!
        // Still, only stop if A & B match a different job than the current parent
        const cA = String(row[0] ?? "").trim().toLowerCase();
        const cB = String(row[1] ?? "").trim().toLowerCase();
        const pA = String(job.customer_name ?? "").trim().toLowerCase();
        const pB = String(job.job_name ?? "").trim().toLowerCase();
        if (cA !== pA || cB !== pB) break;
      }
      if (isChildRowActiveInGrid_(row, tabName)) {
        activeChildCount = off;
      }
    }

    if (activeChildCount > 0) {
      const startIndex = parentRow0 + 1;
      const endIndex = parentRow0 + 1 + activeChildCount;
      activeBands.push([startIndex, endIndex]);
      requests.push({
        addDimensionGroup: {
          range: {
            sheetId,
            dimension: "ROWS",
            startIndex,
            endIndex,
          },
        },
      });
    }

    if (maxSpan > activeChildCount) {
      const spacerStart = parentRow0 + 1 + activeChildCount;
      const spacerEnd = Math.min(rowCap, parentRow0 + 1 + maxSpan);
      if (spacerEnd > spacerStart) {
        requests.push(
          {
            deleteDimensionGroup: {
              range: {
                sheetId,
                dimension: "ROWS",
                startIndex: spacerStart,
                endIndex: spacerEnd,
              },
            },
          },
          {
            updateDimensionProperties: {
              range: {
                sheetId,
                dimension: "ROWS",
                startIndex: spacerStart,
                endIndex: spacerEnd,
              },
              properties: { hiddenByUser: false },
              fields: "hiddenByUser",
            },
          }
        );
      }
    }
  }

  // Also detect any orphaned depth-1 rowGroup on the live sheet whose rows are now all blank
  // when fullSweep === true or touchedRows0 intersects that live group
  for (const lg of liveRowGroups || []) {
    if ((lg?.depth ?? 1) !== 1 || lg?.range?.dimension === "COLUMNS") continue;
    const s = Number(lg.range?.startIndex ?? -1);
    const e = Number(lg.range?.endIndex ?? -1);
    if (!Number.isInteger(s) || !Number.isInteger(e) || e <= s || s < 1) continue;
    if (!fullSweep && touchedSet) {
      let hits = false;
      for (let r = s; r < e; r++) {
        if (touchedSet.has(r)) {
          hits = true;
          break;
        }
      }
      if (!hits) continue;
    }
    const coveredByActive = activeBands.some(([as, ae]) => s >= as && e <= ae);
    if (coveredByActive) continue;
    let hasAnyActive = false;
    for (let r = s; r < Math.min(e, rowCap); r++) {
      const row = Array.isArray(supaValues[r]) ? supaValues[r] : [];
      if (isRowCellPopulated_(row[0]) || isRowCellPopulated_(row[1]) || isChildRowActiveInGrid_(row, tabName)) {
        hasAnyActive = true;
        break;
      }
    }
    if (!hasAnyActive) {
      requests.push(
        {
          deleteDimensionGroup: {
            range: { sheetId, dimension: "ROWS", startIndex: s, endIndex: e },
          },
        },
        {
          updateDimensionProperties: {
            range: { sheetId, dimension: "ROWS", startIndex: s, endIndex: e },
            properties: { hiddenByUser: false },
            fields: "hiddenByUser",
          },
        }
      );
    }
  }

  return requests;
}

const SAME_SHEET_TEMPLATE_REF_RE_ =
  /"(?:""|[^"])*"|((?:'(?:''|[^'])*'|[A-Za-z0-9_]+)!\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d+)?)|(?<![A-Za-z0-9_$'!])(\$?[A-Za-z]{1,3})(\$?)(\d+)(?![0-9A-Za-z_(!])/g;

function formulaReferencesRow_(formula, row1) {
  const f = String(formula || "").trim();
  const target = Number(row1);
  if (!f.startsWith("=") || !Number.isInteger(target) || target < 1) return false;
  let found = false;
  f.replace(SAME_SHEET_TEMPLATE_REF_RE_, (match, crossSheetRef, colPart, dollarRow, rowStr) => {
    if (!crossSheetRef && colPart && dollarRow !== "$" && Number(rowStr) === target) {
      found = true;
    }
    return match;
  });
  return found;
}

export function extractCanonicalJobTabFormulaTemplates_(formulasGrid = []) {
  let canonicalBwTemplate = null;
  let canonicalDcTemplate = null;
  const maxScan = Math.min(Array.isArray(formulasGrid) ? formulasGrid.length : 0, 100);
  for (let r0 = 1; r0 < maxScan; r0++) {
    const row = formulasGrid[r0];
    if (!Array.isArray(row)) continue;
    const r1 = r0 + 1;
    if (!canonicalBwTemplate && typeof row[74] === "string" && row[74].trim().startsWith("=")) {
      const candidate = row[74].trim();
      if (formulaReferencesRow_(candidate, r1)) {
        canonicalBwTemplate = { row1: r1, formula: candidate };
      }
    }
    if (!canonicalDcTemplate && typeof row[106] === "string" && row[106].trim().startsWith("=")) {
      const candidate = row[106].trim();
      if (formulaReferencesRow_(candidate, r1)) {
        canonicalDcTemplate = { row1: r1, formula: candidate };
      }
    }
    if (canonicalBwTemplate && canonicalDcTemplate) break;
  }
  return { canonicalBwTemplate, canonicalDcTemplate };
}

export function rewriteRow2TemplateFormula_(templateFormula, targetRow1, fromRow1 = 2) {
  const f = String(templateFormula || "").trim();
  if (!f.startsWith("=")) return "";
  const srcRow = Number(fromRow1);
  const dstRow = Number(targetRow1);
  if (!Number.isInteger(srcRow) || srcRow < 1 || !Number.isInteger(dstRow) || dstRow < 1) return f;
  if (srcRow === dstRow) return f;
  return f.replace(
    SAME_SHEET_TEMPLATE_REF_RE_,
    (match, crossSheetRef, colPart, dollarRow, rowStr) => {
      if (crossSheetRef || !colPart || dollarRow === "$") return match;
      if (Number(rowStr) !== srcRow) return match;
      return `${colPart}${dstRow}`;
    }
  );
}

function defaultBwFormulaForRow_(tabName, row1) {
  if (tabName === "Confirmed") {
    return (
      `=IF(OR(A${row1}="", B${row1}=""), "-",\n` +
      `  IF(AND(LEN(AL${row1})=0, N(AG${row1})=0, N(R${row1})=0), "-",\n` +
      `    IF(AJ${row1}<>"Project", "NA",\n` +
      `      (N(AG${row1}) + N(R${row1})) - (N(AP${row1}) + N(AW${row1}) + N(BD${row1})) - (SUMIFS(AP:AP, A:A, A${row1}, B:B, B${row1}, AL:AL, "") + SUMIFS(AW:AW, A:A, A${row1}, B:B, B${row1}, AL:AL, "") + SUMIFS(BD:BD, A:A, A${row1}, B:B, B${row1}, AL:AL, ""))\n` +
      `    )\n` +
      `  )\n` +
      `)`
    );
  }
  return (
    `=IF(OR(A${row1}="", B${row1}=""), "-",\n` +
    `  IF(AND(LEN(AL${row1})=0, N(AG${row1})=0), "-",\n` +
    `    IF(AJ${row1}<>"Project", "NA",\n` +
    `      AG${row1} - (N(AP${row1}) + N(AW${row1}) + N(BD${row1})) - (SUMIFS(AP:AP, A:A, A${row1}, B:B, B${row1}, AL:AL, "") + SUMIFS(AW:AW, A:A, A${row1}, B:B, B${row1}, AL:AL, "") + SUMIFS(BD:BD, A:A, A${row1}, B:B, B${row1}, AL:AL, ""))\n` +
    `    )\n` +
    `  )\n` +
    `)`
  );
}

function defaultDcFormulaForRow_(row1) {
  return (
    `=IF(OR(A${row1}="", B${row1}=""), "-",\n` +
    `  IF(AND(LEN(AL${row1})=0, N(AH${row1})=0), "-",\n` +
    `    IF(AJ${row1}<>"Project", "NA",\n` +
    `      AH${row1} - (N(BY${row1}) + N(CF${row1}) + N(CM${row1})) - (SUMIFS(BY:BY, A:A, A${row1}, B:B, B${row1}, AL:AL, "") + SUMIFS(CF:CF, A:A, A${row1}, B:B, B${row1}, AL:AL, "") + SUMIFS(CM:CM, A:A, A${row1}, B:B, B${row1}, AL:AL, ""))\n` +
    `    )\n` +
    `  )\n` +
    `)`
  );
}

/**
 * Builds `updateCells` requests (`fields: "userEnteredValue"`) populating canonical
 * row formulas on newly inserted `Confirmed`/`Pipeline` rows so `insertDimension`
 * never creates formula-less rows even if the row above had missing formulas.
 */
export function buildCanonicalInsertedRowFormulaRequests_({
  tabName,
  sheetId,
  startIndex,
  endIndex,
  isJobCosting = false,
  commissionsEnabled = false,
  canonicalBwTemplate = null,
  canonicalDcTemplate = null,
} = {}) {
  if ((tabName !== "Confirmed" && tabName !== "Pipeline") || !Number.isInteger(sheetId)) {
    return [];
  }
  const sIdx = Math.max(1, Number(startIndex) || 0);
  const eIdx = Number(endIndex) || 0;
  if (eIdx <= sIdx) return [];

  const bwBase =
    canonicalBwTemplate && typeof canonicalBwTemplate.formula === "string" && canonicalBwTemplate.formula.startsWith("=")
      ? canonicalBwTemplate
      : null;
  const dcBase =
    canonicalDcTemplate && typeof canonicalDcTemplate.formula === "string" && canonicalDcTemplate.formula.startsWith("=")
      ? canonicalDcTemplate
      : null;

  const requests = [];
  for (let r0 = sIdx; r0 < eIdx; r0++) {
    const r1 = r0 + 1;
    const cellEntries = [];
    if (isJobCosting) {
      if (tabName === "Confirmed") {
        cellEntries.push(
          [10, `=M${r1}*KeyInfo!$D$13`],
          [12, `=I${r1}/KeyInfo!$D$12`],
          [13, `=M${r1}*KeyInfo!$D$13`],
          [14, `=N${r1}-K${r1}`],
          [20, `=(I${r1}-Q${r1})*T${r1}`],
          [32, `=if(I${r1}=0,"",I${r1})`],
          [33, `=if(K${r1}+Q${r1}+U${r1}=0,"",K${r1}+Q${r1}+U${r1})`],
          [37, `=F${r1}`],
          [38, `=G${r1}`]
        );
      } else {
        cellEntries.push(
          [32, `=I${r1}`],
          [
            33,
            commissionsEnabled
              ? `=if(AG${r1}="","",((AG${r1}/KeyInfo!$D$12)*KeyInfo!$D$13))`
              : `=if(AG${r1}="","",((AG${r1}/KeyInfo!$D$12)*KeyInfo!$D$13)+(AG${r1}*0.1))`,
          ],
          [37, `=F${r1}`],
          [38, `=G${r1}`]
        );
      }
    }
    cellEntries.push(
      [40, `=if(AL${r1}>AM${r1},"Err","")`],
      [74, bwBase ? rewriteRow2TemplateFormula_(bwBase.formula, r1, bwBase.row1) : defaultBwFormulaForRow_(tabName, r1)],
      [106, dcBase ? rewriteRow2TemplateFormula_(dcBase.formula, r1, dcBase.row1) : defaultDcFormulaForRow_(r1)]
    );

    for (const [col0, formulaValue] of cellEntries) {
      requests.push({
        updateCells: {
          range: {
            sheetId,
            startRowIndex: r0,
            endRowIndex: r0 + 1,
            startColumnIndex: col0,
            endColumnIndex: col0 + 1,
          },
          rows: [{ values: [{ userEnteredValue: { formulaValue } }] }],
          fields: "userEnteredValue",
        },
      });
    }
  }
  return requests;
}

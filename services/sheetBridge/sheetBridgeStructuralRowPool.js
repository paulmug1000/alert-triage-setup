/**
 * ============================================================================
 * PULSE SHEET BRIDGE — STRUCTURAL ROW POOL HELPERS
 * ============================================================================
 * Enforces the strict Pulse spreadsheet invariant on fixed-height job tabs
 * (`Confirmed` = 5,002 rows, `Pipeline` = 1,000 rows):
 *
 *   NEVER insert or delete rows inside the grid — ALWAYS move blank rows up
 *   from the trailing blank pool or move cleared rows down to the pool via
 *   `moveDimension`, keeping both row 1 (index 0) and the final anchor row
 *   (`rowCount - 1`) stationary so `ConfCalcs!A1` (`={Confirmed!A1:DD5002}`)
 *   and `PipeCalcs!A1` (`={Pipeline!A1:DD1000}`) never shift or `#REF!`.
 *
 * Only if active populated jobs genuinely exhaust the entire pre-allocated
 * grid does this helper fall back to appending capacity at the tail (AND
 * simultaneously appending matching headroom on `ConfCalcs` / `PipeCalcs`).
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/sheetBridge/sheetBridgeStructuralRowPool.js must never run in browser code."
  );
}

export const CANONICAL_JOB_TAB_ROW_COUNTS = Object.freeze({
  Confirmed: 5002,
  Pipeline: 1000,
});

export const JOB_TAB_TO_CALC_TAB = Object.freeze({
  Confirmed: "ConfCalcs",
  Pipeline: "PipeCalcs",
});

export const JOB_CALC_TAB_TAIL_BUFFER = 20;

export function isFixedPoolJobTab(tabName) {
  return tabName === "Confirmed" || tabName === "Pipeline";
}

/**
 * Scans a 2D tab values grid from the bottom up and returns the highest
 * 0-based row index that contains any non-empty cell (or 0 if empty).
 */
export function findLastPopulatedRow0(valuesGrid) {
  if (!Array.isArray(valuesGrid) || valuesGrid.length === 0) return 0;
  for (let r0 = valuesGrid.length - 1; r0 >= 0; r0--) {
    const row = valuesGrid[r0];
    if (!Array.isArray(row)) continue;
    for (let c0 = 0; c0 < row.length; c0++) {
      if (String(row[c0] ?? "").trim() !== "") {
        return r0;
      }
    }
  }
  return 0;
}

/**
 * Builds a `moveDimension` request that pulls `count` blank rows from the
 * trailing blank pool (leaving row 0 and the final anchor row stationary) up
 * to `destStartIndex0`.
 */
export function buildBlankPoolRowMoveRequest({
  tabName,
  sheetId,
  destStartIndex0,
  count,
  maxActiveRow1 = 1,
  sheetRowCount = 0,
}) {
  const safeCount = Math.max(1, Math.trunc(Number(count) || 0));
  const safeDest0 = Math.max(1, Math.trunc(Number(destStartIndex0) || 1));
  const canonicalRows = tabName === "Pipeline" ? CANONICAL_JOB_TAB_ROW_COUNTS.Pipeline : CANONICAL_JOB_TAB_ROW_COUNTS.Confirmed;
  const safeActiveRow1 = Math.max(1, Math.trunc(Number(maxActiveRow1) || 1));
  const safeSheetRows = Math.max(0, Math.trunc(Number(sheetRowCount) || 0));
  const minSafeRows = Math.max(
    canonicalRows,
    safeSheetRows,
    Math.max(safeDest0 + 1, safeActiveRow1) + safeCount + 8
  );
  const poolAnchor0 = minSafeRows - 1;
  const sourceStart0 = Math.max(safeDest0 + 1, poolAnchor0 - safeCount);
  return {
    moveDimension: {
      source: {
        sheetId,
        dimension: "ROWS",
        startIndex: sourceStart0,
        endIndex: sourceStart0 + safeCount,
      },
      destinationIndex: safeDest0,
    },
  };
}

export const JOB_CALC_TAB_FORMULA_START_COL0 = 108;
export const JOB_CALC_TAB_PER_ROW_FORMULA_END_COL0 = 253; // DE..IS; cols >= 253 are Row-2 ARRAYFORMULAs that auto-expand on insertDimension

/**
 * Expands a fixed-pool job tab (`Confirmed` / `Pipeline`) at its tail while
 * keeping `A1:DD{rowCount}` auto-expanded by inserting before row `curRows - 1`,
 * restoring the displaced last row back to `curRows - 1` when occupied, and
 * expanding + formula-seeding the paired `ConfCalcs` / `PipeCalcs` tab (`cols >= 108`).
 */
export function buildFixedPoolTailExpansionRequests({
  realGid,
  curRows,
  neededRows,
  calcTabMeta = null,
  isLastRowOccupied = false,
  calcMaxColCount = 280,
}) {
  const safeCurRows = Math.max(1, Math.trunc(Number(curRows) || 0));
  const safeNeededRows = Math.max(safeCurRows, Math.trunc(Number(neededRows) || safeCurRows));
  const requests = [];
  let nextCalcRowCount = calcTabMeta?.rowCount ?? null;
  let formulaSeedRange = null;
  const addedRows = safeNeededRows - safeCurRows;
  if (addedRows > 0) {
    const insAt = Math.max(1, safeCurRows - 1);
    requests.push({
      insertDimension: { // tail-capacity-append-only
        range: {
          sheetId: realGid,
          dimension: "ROWS",
          startIndex: insAt,
          endIndex: insAt + addedRows,
        },
        inheritFromBefore: true,
      },
    });
    if (isLastRowOccupied && safeCurRows >= 2) {
      requests.push({
        copyPaste: {
          source: { sheetId: realGid, startRowIndex: safeNeededRows - 1, endRowIndex: safeNeededRows },
          destination: { sheetId: realGid, startRowIndex: safeCurRows - 1, endRowIndex: safeCurRows },
          pasteType: "PASTE_NORMAL",
          pasteOrientation: "NORMAL",
        },
      });
      requests.push({
        repeatCell: {
          range: { sheetId: realGid, startRowIndex: safeNeededRows - 1, endRowIndex: safeNeededRows },
          cell: { userEnteredValue: {}, note: "" },
          fields: "userEnteredValue,note",
        },
      });
      formulaSeedRange = { startIndex: safeCurRows, endIndex: safeNeededRows };
    } else {
      formulaSeedRange = { startIndex: insAt, endIndex: insAt + addedRows };
    }
  }
  const desiredCalcRows = safeNeededRows + JOB_CALC_TAB_TAIL_BUFFER;
  if (
    calcTabMeta &&
    calcTabMeta.sheetId !== null &&
    calcTabMeta.sheetId !== undefined &&
    Number(calcTabMeta.rowCount || 0) < desiredCalcRows
  ) {
    const calcCurRows = Math.max(1, Number(calcTabMeta.rowCount || 0));
    const calcAdded = desiredCalcRows - calcCurRows;
    const calcInsAt = Math.max(1, calcCurRows - 1);
    requests.push({
      insertDimension: { // tail-capacity-append-only
        range: {
          sheetId: calcTabMeta.sheetId,
          dimension: "ROWS",
          startIndex: calcInsAt,
          endIndex: calcInsAt + calcAdded,
        },
        inheritFromBefore: true,
      },
    });
    const maxGridCols = Number(calcTabMeta?.columnCount) > 0
      ? Math.trunc(Number(calcTabMeta.columnCount))
      : (Number(calcMaxColCount) > 0 ? Math.trunc(Number(calcMaxColCount)) : JOB_CALC_TAB_PER_ROW_FORMULA_END_COL0);
    const safeCalcEndCol = Math.min(JOB_CALC_TAB_PER_ROW_FORMULA_END_COL0, maxGridCols);
    const srcRow0 = calcInsAt === 1 ? desiredCalcRows - 1 : 1;
    const dstEndRow = calcInsAt === 1 ? desiredCalcRows - 1 : desiredCalcRows;
    if (safeCalcEndCol > JOB_CALC_TAB_FORMULA_START_COL0 && dstEndRow > calcInsAt) {
      requests.push({
        copyPaste: {
          source: {
            sheetId: calcTabMeta.sheetId,
            startRowIndex: srcRow0,
            endRowIndex: srcRow0 + 1,
            startColumnIndex: JOB_CALC_TAB_FORMULA_START_COL0,
            endColumnIndex: safeCalcEndCol,
          },
          destination: {
            sheetId: calcTabMeta.sheetId,
            startRowIndex: calcInsAt,
            endRowIndex: dstEndRow,
            startColumnIndex: JOB_CALC_TAB_FORMULA_START_COL0,
            endColumnIndex: safeCalcEndCol,
          },
          pasteType: "PASTE_FORMULA",
          pasteOrientation: "NORMAL",
        },
      });
    }
    nextCalcRowCount = desiredCalcRows;
  }
  return { requests, nextCalcRowCount, formulaSeedRange };
}

function buildTailCapacityRequests_({
  realGid,
  curRows,
  neededRows,
  calcTabMeta,
  isLastRowOccupied = false,
}) {
  return buildFixedPoolTailExpansionRequests({
    realGid,
    curRows,
    neededRows,
    calcTabMeta,
    isLastRowOccupied,
    calcMaxColCount: Number(calcTabMeta?.columnCount) || JOB_CALC_TAB_PER_ROW_FORMULA_END_COL0,
  });
}

/**
 * Normalizes a structural ROWS request on `Confirmed` or `Pipeline` before it
 * executes against the live Google Sheet so mid-sheet `insertDimension` and
 * `deleteDimension` calls are always converted into `moveDimension` against
 * the trailing blank row pool (preserving `rowCount` and anchor row).
 *
 * Returns:
 *   {
 *     requests: Array<object>,           // Google Sheets batchUpdate requests (excluding formula seeds)
 *     formulaSeedRanges: Array<{startIndex:number, endIndex:number}>,
 *     baselineOp: object | null,         // Normalized op for applyCoreRowShiftOpsToTabBaseline_
 *     nextCurRows: number,
 *     nextCalcRowCount: number | null,
 *   }
 */
export function normalizeJobTabStructuralOpForPool({
  op,
  rewrittenReq,
  realGid,
  curRows,
  lastPopulatedRow0 = 0,
  calcTabMeta = null,
}) {
  const safeCurRows = Math.max(0, Math.trunc(Number(curRows) || 0));
  const safeLastPop0 = Math.max(0, Math.trunc(Number(lastPopulatedRow0) || 0));
  const baseResult = {
    requests: [rewrittenReq],
    preMoveFormulaSeedRanges: [],
    formulaSeedRanges: [],
    baselineOp: op,
    nextCurRows: safeCurRows,
    nextCalcRowCount: calcTabMeta?.rowCount ?? null,
  };

  if (!op || !isFixedPoolJobTab(op.tabName) || !rewrittenReq || typeof rewrittenReq !== "object") {
    return baseResult;
  }

  const insRange = rewrittenReq.insertDimension?.range;
  const delRange = rewrittenReq.deleteDimension?.range;
  const mov = rewrittenReq.moveDimension;

  // Case 1: Mid-sheet insertDimension -> moveDimension from trailing blank pool
  if (insRange?.dimension === "ROWS") {
    const insStart = Math.max(0, Math.trunc(Number(insRange.startIndex ?? 0)));
    const insEnd = Math.max(insStart, Math.trunc(Number(insRange.endIndex ?? insStart + 1)));
    const count = insEnd - insStart;
    if (count <= 0) {
      return {
        requests: [],
        preMoveFormulaSeedRanges: [],
        formulaSeedRanges: [],
        baselineOp: null,
        nextCurRows: safeCurRows,
        nextCalcRowCount: calcTabMeta?.rowCount ?? null,
      };
    }

    // Pure tail append (explicit capacity growth)
    if (safeCurRows > 0 && insStart >= safeCurRows) {
      const targetRows = Math.max(safeCurRows, insEnd);
      const isLastOcc = safeLastPop0 >= safeCurRows - 1;
      const { requests, nextCalcRowCount, formulaSeedRange } = buildTailCapacityRequests_({
        realGid,
        curRows: safeCurRows,
        neededRows: targetRows,
        calcTabMeta,
        isLastRowOccupied: isLastOcc,
      });
      return {
        requests,
        preMoveFormulaSeedRanges: formulaSeedRange ? [formulaSeedRange] : [],
        formulaSeedRanges: [],
        baselineOp: op,
        nextCurRows: targetRows,
        nextCalcRowCount,
      };
    }

    // Normal mid-sheet open: pull `count` blank rows from trailing pool keeping last row stationary
    const poolFitsInPlace = safeCurRows > 0 && safeCurRows - 1 - count > Math.max(insStart, safeLastPop0 + 1);
    const effectiveRows = poolFitsInPlace
      ? safeCurRows
      : Math.max(safeCurRows, safeLastPop0 + 2 + count + JOB_CALC_TAB_TAIL_BUFFER, insStart + count + JOB_CALC_TAB_TAIL_BUFFER);
    const srcStart0 = effectiveRows - 1 - count;
    const srcEnd0 = effectiveRows - 1;
    const requests = [];
    const preMoveFormulaSeedRanges = [];
    const formulaSeedRanges = [];
    let nextCalcRowCount = calcTabMeta?.rowCount ?? null;

    if (!poolFitsInPlace) {
      const cap = buildTailCapacityRequests_({
        realGid,
        curRows: safeCurRows,
        neededRows: effectiveRows,
        calcTabMeta,
        isLastRowOccupied: safeLastPop0 >= safeCurRows - 1,
      });
      requests.push(...cap.requests);
      nextCalcRowCount = cap.nextCalcRowCount;
      if (effectiveRows > safeCurRows && cap.formulaSeedRange) {
        preMoveFormulaSeedRanges.push(cap.formulaSeedRange);
      }
    }

    const moveReq = {
      moveDimension: {
        source: {
          sheetId: realGid,
          dimension: "ROWS",
          startIndex: srcStart0,
          endIndex: srcEnd0,
        },
        destinationIndex: insStart,
      },
    };
    requests.push(moveReq);
    requests.push({
      updateDimensionProperties: {
        range: {
          sheetId: realGid,
          dimension: "ROWS",
          startIndex: insStart,
          endIndex: insStart + count,
        },
        properties: { hiddenByUser: false },
        fields: "hiddenByUser",
      },
    });
    formulaSeedRanges.push({ startIndex: insStart, endIndex: insStart + count });

    return {
      requests,
      preMoveFormulaSeedRanges,
      formulaSeedRanges,
      baselineOp: { ...op, req: moveReq },
      nextCurRows: effectiveRows,
      nextCalcRowCount,
    };
  }

  // Case 2: moveDimension -> clamp source inside trailing pool if room exists; expand tail + CalcTab only if full
  if (mov?.source?.dimension === "ROWS") {
    let srcStart0 = Math.max(0, Math.trunc(Number(mov.source.startIndex ?? 0)));
    let srcEnd0 = Math.max(srcStart0, Math.trunc(Number(mov.source.endIndex ?? srcStart0 + 1)));
    const count = srcEnd0 - srcStart0;
    const dest0 = Math.max(0, Math.trunc(Number(mov.destinationIndex ?? 0)));
    if (count <= 0) {
      return {
        requests: [],
        preMoveFormulaSeedRanges: [],
        formulaSeedRanges: [],
        baselineOp: null,
        nextCurRows: safeCurRows,
        nextCalcRowCount: calcTabMeta?.rowCount ?? null,
      };
    }

    // Remap pulling-up blank pool moves inside the existing sheet when room exists
    if (
      srcStart0 > dest0 &&
      safeCurRows > 0 &&
      srcEnd0 >= safeCurRows &&
      safeCurRows - 1 - count > Math.max(dest0, safeLastPop0 + 1)
    ) {
      srcStart0 = safeCurRows - 1 - count;
      srcEnd0 = safeCurRows - 1;
    }

    const neededMax = Math.max(srcEnd0, dest0);
    const requests = [];
    const preMoveFormulaSeedRanges = [];
    const formulaSeedRanges = [];
    let effectiveRows = safeCurRows;
    let nextCalcRowCount = calcTabMeta?.rowCount ?? null;

    if (safeCurRows > 0 && neededMax > safeCurRows) {
      const targetRows = neededMax + 15;
      const cap = buildTailCapacityRequests_({
        realGid,
        curRows: safeCurRows,
        neededRows: targetRows,
        calcTabMeta,
        isLastRowOccupied: safeLastPop0 >= safeCurRows - 1,
      });
      requests.push(...cap.requests);
      nextCalcRowCount = cap.nextCalcRowCount;
      if (cap.formulaSeedRange) preMoveFormulaSeedRanges.push(cap.formulaSeedRange);
      effectiveRows = targetRows;
    }

    const remappedMoveReq = {
      moveDimension: {
        source: {
          sheetId: realGid,
          dimension: "ROWS",
          startIndex: srcStart0,
          endIndex: srcEnd0,
        },
        destinationIndex: dest0,
      },
    };

    if (dest0 > srcEnd0) {
      requests.push({
        updateDimensionProperties: {
          range: {
            sheetId: realGid,
            dimension: "ROWS",
            startIndex: srcStart0,
            endIndex: srcEnd0,
          },
          properties: { hiddenByUser: false },
          fields: "hiddenByUser",
        },
      });
    }

    requests.push(remappedMoveReq);

    if (dest0 < srcStart0) {
      requests.push({
        updateDimensionProperties: {
          range: {
            sheetId: realGid,
            dimension: "ROWS",
            startIndex: dest0,
            endIndex: dest0 + count,
          },
          properties: { hiddenByUser: false },
          fields: "hiddenByUser",
        },
      });
      formulaSeedRanges.push({ startIndex: dest0, endIndex: dest0 + count });
    }

    return {
      requests,
      preMoveFormulaSeedRanges,
      formulaSeedRanges,
      baselineOp: { ...op, req: remappedMoveReq },
      nextCurRows: effectiveRows,
      nextCalcRowCount,
    };
  }

  // Case 3: Mid-sheet deleteDimension -> clear + moveDimension down to trailing pool (never delete rows!)
  if (delRange?.dimension === "ROWS") {
    const delStart = Math.max(0, Math.trunc(Number(delRange.startIndex ?? 0)));
    const delEnd = Math.max(delStart, Math.trunc(Number(delRange.endIndex ?? delStart + 1)));
    const clampedEnd = safeCurRows > 1 ? Math.min(delEnd, safeCurRows - 1) : delEnd;
    const count = clampedEnd - delStart;
    if (count <= 0) {
      return {
        requests: [],
        preMoveFormulaSeedRanges: [],
        formulaSeedRanges: [],
        baselineOp: null,
        nextCurRows: safeCurRows,
        nextCalcRowCount: calcTabMeta?.rowCount ?? null,
      };
    }

    const canMoveToPool = safeCurRows > 1 && clampedEnd < safeCurRows - 1;
    /** @type {any[]} */
    const requests = [
      {
        repeatCell: {
          range: {
            sheetId: realGid,
            startRowIndex: delStart,
            endRowIndex: clampedEnd,
          },
          cell: { userEnteredValue: {}, note: "" },
          fields: "userEnteredValue,note",
        },
      },
      {
        updateDimensionProperties: {
          range: {
            sheetId: realGid,
            dimension: "ROWS",
            startIndex: delStart,
            endIndex: clampedEnd,
          },
          properties: { hiddenByUser: false },
          fields: "hiddenByUser",
        },
      },
    ];

    if (!canMoveToPool) {
      return {
        requests,
        preMoveFormulaSeedRanges: [],
        formulaSeedRanges: [{ startIndex: delStart, endIndex: clampedEnd }],
        baselineOp: { ...op, req: null, clearStart0: delStart, clearEnd0: clampedEnd },
        nextCurRows: safeCurRows,
        nextCalcRowCount: calcTabMeta?.rowCount ?? null,
      };
    }

    const dest0 = safeCurRows - 1;
    const moveReq = {
      moveDimension: {
        source: {
          sheetId: realGid,
          dimension: "ROWS",
          startIndex: delStart,
          endIndex: clampedEnd,
        },
        destinationIndex: dest0,
      },
    };
    requests.push(moveReq);

    return {
      requests,
      preMoveFormulaSeedRanges: [],
      formulaSeedRanges: [{ startIndex: Math.max(1, dest0 - count), endIndex: dest0 }],
      baselineOp: { ...op, req: moveReq, clearStart0: delStart, clearEnd0: clampedEnd },
      nextCurRows: safeCurRows,
      nextCalcRowCount: calcTabMeta?.rowCount ?? null,
    };
  }

  return baseResult;
}

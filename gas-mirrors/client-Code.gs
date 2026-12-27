/**
 * ============================================================================
 * PULSE CLIENT SHEET CODE
 * ============================================================================
 * Version 1.37 (Align isSheetErrorToken_ with all 11 spreadsheet error tokens including #CALC!, #SPILL!, and #GETTING_DATA)
 * Version 1.36 (Preserve evaluative user formulas in Outgoings contractor cells Rows 13..110 on underflow instead of overwriting with static snappedValue; align row comment)
 * Version 1.35 (Align 1-indexed Outgoings contractor rows to 13..110, scope OutgNotes sync to A13:AV111 to preserve Row 1 month headers and formulas, escape leading apostrophes, and guard sheet bounds)
 * Version 1.34 (Preserve leading whitespace and eliminate perpetual OutgNotes apostrophe rewrite churn on @-formatted cells)
 * Version 1.33 (Fix perpetual OutgNotes apostrophe diff churn and guard onSelectionChange with LockService + 15s DocumentCache throttle)
 * Version 1.32 (Batch onEdit reads/writes and targeted OutgNotes sync to prevent multi-cell timeout, and preserve trailing human notes below metadata blocks)
 * Version 1.31 (Guard syncMakingUpCosCell_ and syncOutgoingsCellAndCos_ against spreadsheet error tokens and collapsed formula cells before clearing notes)
 * Version 1.30 (Sanitize contractor description fields inside unformatted pure-placeholder note blocks in Code.gs)
 * Version 1.29 (Sanitize curly braces and newlines in serialized Outgoings note block fields)
 * Version 1.28 (Sync Outgoings cell notes to local hidden OutgNotes tab A1:AV111 on edit, selection change, and AMD menu)
 * Version 1.27 (Preserve real expense notes in onEdit, snap cell amount to real expense total on clear/underflow, and generate fresh placeholder IDs/dates on month-to-month paste)
 * Version 1.26 (Populate calculated Rec date, Pay date, and month tag on Outgoings placeholder notes in onEdit so notes are never created with blank dates)
 * Version 1.25 (Watch Outgoings Row 112 in onEdit so entering ZERO clears the Making up CoS note on Row 111/112)
 * Version 1.24 (Optimize onEdit: remove per-cell flush from syncOutgoingsCellAndCos_ to prevent sheet freezing on paste)
 * Version 1.23 (Delete cell notes entirely when contractor or Making up CoS values are deleted/zero)
 * 
 * All code is (C) 2026 Thrive Organisational Consulting Ltd
 * 
 * ============================================================================
 */


function expandAllGroups() {
  SpreadsheetApp.getActiveSheet().expandAllRowGroups();
}

function collapseAllGroups() {
  SpreadsheetApp.getActiveSheet().collapseAllRowGroups();
}

function onOpen() {
  const ui = SpreadsheetApp.getUi();
  const menu = ui.createMenu('AMD');

  // --- TOP LEVEL UTILITIES ---
  menu.addItem('Expand All', 'expandAllGroups');
  menu.addItem('Collapse All', 'collapseAllGroups');
  menu.addItem('Sync Outgoings notes', 'syncAllOutgoingsNotesToLocalTab');
  menu.addToUi();

}


/**
 * Applies standard currency formatting across specified sheets and ranges
 * based on a comma-separated configuration string in the local 'KeyInfo' tab.
 */
function applyGlobalCurrencyFormat() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const keyInfoSheet = ss.getSheetByName('KeyInfo');
  const ui = SpreadsheetApp.getUi();
  
  if (!keyInfoSheet) {
    ui.alert("Error: 'KeyInfo' sheet not found.");
    return;
  }
  
  // 1. Get the Currency Symbol (e.g., "£", "$", "€")
  const currencySymbol = String(keyInfoSheet.getRange('D4').getValue()).trim() || '£';
  
  // 2. Get the Configuration List from D6
  const configText = String(keyInfoSheet.getRange('D6').getValue()).trim();
  
  if (!configText) {
    ui.alert("Error: No configuration string found in KeyInfo!D6.");
    return;
  }
  
  // 3. Parse the Configuration List (split by comma)
  const configItems = configText.split(',');
  let successCount = 0;
  let errorList = [];
  
  for (let i = 0; i < configItems.length; i++) {
    const item = configItems[i].trim();
    if (!item) continue; // Skip empty chunks caused by trailing commas
    
    // Split the specific rule by the pipe character
    const parts = item.split('|');
    if (parts.length !== 3) {
      errorList.push(`Rule ${i + 1} is invalid (Needs 3 parts separated by '|'): ${item}`);
      continue;
    }
    
    const targetSheetName = parts[0].trim();
    const targetRangeNotation = parts[1].trim();
    const decimalPlaces = parseInt(parts[2].trim(), 10);
    
    const targetSheet = ss.getSheetByName(targetSheetName);
    if (!targetSheet) {
      errorList.push(`Sheet not found: ${targetSheetName}`);
      continue;
    }
    
    try {
      const targetRange = targetSheet.getRange(targetRangeNotation);
      
      // 4. Build the exact Format String
      let formatString = '';
      if (decimalPlaces === 0) {
        formatString = `[$${currencySymbol}]#,##0`;
      } else {
        formatString = `[$${currencySymbol}]#,##0.00`;
      }
      
      // 5. Apply the format
      targetRange.setNumberFormat(formatString);
      successCount++;
      
    } catch (e) {
      errorList.push(`Invalid Range on ${targetSheetName}: ${targetRangeNotation}`);
    }
  }
  
  // 6. Report results via popup
  let resultMessage = `Successfully applied global currency formatting to ${successCount} ranges!`;
  if (errorList.length > 0) {
    resultMessage += `\n\nHowever, there were some errors:\n` + errorList.join('\n');
  }
  ui.alert("Formatting Complete", resultMessage, ui.ButtonSet.OK);
}

/**
 * Checks if a 1-indexed column index corresponds to an Outgoings monthly data column.
 * Year 1: cols 7-18 (G:R)
 * Year 2: cols 22-33 (V:AG)
 * Year 3: cols 37-48 (AK:AV)
 */
function isOutgoingsMonthCol_(c) {
  return (c >= 7 && c <= 18) || (c >= 22 && c <= 33) || (c >= 37 && c <= 48);
}

/**
 * Formats a Date object as d-MMM-yy (e.g., 5-Nov-26, 28-Nov-26).
 */
function fmtOutgoingsDate_(d) {
  if (!d || !(d instanceof Date) || isNaN(d.getTime())) return "";
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return d.getDate() + "-" + months[d.getMonth()] + "-" + String(d.getFullYear()).slice(-2);
}

/**
 * Formats a Date object as MMM-yy (e.g., Oct-26) for placeholder App IDs.
 */
function fmtOutgoingsMonthTag_(d) {
  if (!d || !(d instanceof Date) || isNaN(d.getTime())) return "";
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return months[d.getMonth()] + "-" + String(d.getFullYear()).slice(-2);
}

/**
 * Parses an Outgoings Row 1 header cell into a Date (1st of month).
 */
function parseOutgoingsHeaderDate_(headerVal) {
  if (headerVal instanceof Date && !isNaN(headerVal.getTime())) {
    return new Date(headerVal.getFullYear(), headerVal.getMonth(), 1);
  }
  const s = String(headerVal || "").trim();
  if (!s) return null;
  const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const m = s.match(/([a-zA-Z]{3})[\s\-]*(\d{2,4})/);
  if (m) {
    const mIdx = months.indexOf(m[1].toLowerCase());
    let yr = parseInt(m[2], 10);
    if (yr < 100) yr += 2000;
    if (mIdx !== -1 && !isNaN(yr)) return new Date(yr, mIdx, 1);
  }
  const parsed = new Date(s);
  return !isNaN(parsed.getTime()) ? new Date(parsed.getFullYear(), parsed.getMonth(), 1) : null;
}

/**
 * Calculates default Rec date (5th) and Pay date (28th) for an Outgoings cell,
 * matching Master GAS calculateEstDates + current-month floor.
 */
function computeOutgoingsEstDates_(headerVal, recTimingStr, payTimingStr) {
  const baseDate = parseOutgoingsHeaderDate_(headerVal);
  if (!baseDate) return { rec: "", pay: "", monthTag: "" };

  const today = new Date();
  const currentMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);

  const recDate = new Date(baseDate.getFullYear(), baseDate.getMonth(), 1);
  if (String(recTimingStr || "Curr").trim().toLowerCase().includes("next")) {
    recDate.setMonth(recDate.getMonth() + 1);
  }
  recDate.setDate(5);
  if (recDate < currentMonthStart) {
    recDate.setFullYear(today.getFullYear(), today.getMonth(), 5);
  }

  const payDate = new Date(baseDate.getFullYear(), baseDate.getMonth(), 1);
  if (String(payTimingStr || "Curr").trim().toLowerCase().includes("next")) {
    payDate.setMonth(payDate.getMonth() + 1);
  }
  payDate.setDate(28);
  if (payDate < currentMonthStart) {
    const targetPayMonth = today.getDate() > 20 ? today.getMonth() + 1 : today.getMonth();
    payDate.setFullYear(today.getFullYear(), targetPayMonth, 28);
  }

  return {
    rec: fmtOutgoingsDate_(recDate),
    pay: fmtOutgoingsDate_(payDate),
    monthTag: fmtOutgoingsMonthTag_(baseDate)
  };
}

/**
 * Checks if an App ID represents a placeholder or manual gap entry.
 */
function isPlaceholderAppId_(idStr) {
  const s = String(idStr || "").trim();
  return s.includes("PLACE-EXP") || s.includes("MANUAL-ENTRY") || s.includes("UNRECON-GAP") || s.includes("PLACE-GAP") || s.includes("MANUAL-GAP");
}

/**
 * Parses note text into top audit text and individual structured data blocks.
 */
function parseNoteData_(note) {
  if (!note || typeof note !== "string") {
    return { headerText: "", blocks: [], footerText: "" };
  }
  const firstAppIdx = note.indexOf("{App ID:");
  if (firstAppIdx === -1) {
    return { headerText: note.trim(), blocks: [], footerText: "" };
  }
  const headerText = note.substring(0, firstAppIdx).trim();
  const blocksText = note.substring(firstAppIdx).trim();
  const rawBlocks = blocksText.split(/(?=\{App ID:)/).map(s => s.trim()).filter(s => s.length > 0);
  const footerParts = [];

  const blocks = rawBlocks.map(raw => {
    const lastBrace = raw.lastIndexOf("}");
    const blockOnly = lastBrace !== -1 ? raw.slice(0, lastBrace + 1).trim() : raw;
    const trailing = lastBrace !== -1 ? raw.slice(lastBrace + 1).trim() : "";
    if (trailing) {
      footerParts.push(trailing);
    }

    const idMatch = blockOnly.match(/\{App ID:\s*([^}]*)\}/);
    const amtMatch = blockOnly.match(/\{Amt:\s*([^}]*)\}/);
    const statusMatch = blockOnly.match(/\{Status:\s*([^}]*)\}/);
    const recMatch = blockOnly.match(/\{Rec date:\s*([^}]*)\}/);
    const payMatch = blockOnly.match(/\{Pay date:\s*([^}]*)\}/);
    const descMatch = blockOnly.match(/\{Description:\s*([^}]*)\}/);
    const id = idMatch ? idMatch[1].trim() : "";
    const rawAmt = amtMatch ? amtMatch[1].replace(/,/g, "").trim() : "0";
    const amt = parseFloat(rawAmt) || 0;
    return {
      raw: blockOnly,
      id: id,
      amt: amt,
      status: statusMatch ? statusMatch[1].trim() : "",
      recDate: recMatch ? recMatch[1].trim() : "",
      payDate: payMatch ? payMatch[1].trim() : "",
      description: descMatch ? descMatch[1].trim() : "",
      isPlaceholder: isPlaceholderAppId_(id)
    };
  });

  return { headerText: headerText, blocks: blocks, footerText: footerParts.join("\n\n") };
}

function sanitizeNoteField_(val) {
  if (val === null || val === undefined) return "";
  return String(val).replace(/[{}]/g, "").replace(/[\r\n]+/g, " ").trim();
}

/**
 * Serializes note audit text, data blocks, and any trailing human notes back into standard note format.
 */
function serializeNoteData_(headerText, blocks, footerText) {
  const parts = [];
  if (headerText && String(headerText).trim()) {
    parts.push(String(headerText).trim());
  }
  blocks.forEach(b => {
    if (b.raw && !b.isPlaceholder) {
      parts.push(b.raw.trim());
    } else {
      const id = sanitizeNoteField_(b.id);
      const amtStr = (parseFloat(b.amt) || 0).toFixed(2);
      const desc = sanitizeNoteField_(b.description);
      const status = sanitizeNoteField_(b.status);
      const rec = sanitizeNoteField_(b.recDate);
      const pay = sanitizeNoteField_(b.payDate);
      parts.push(`{App ID: ${id}}{Amt: ${amtStr}}{Status: ${status}}{Rec date: ${rec}}{Pay date: ${pay}}{Description: ${desc}}`);
    }
  });
  if (footerText && String(footerText).trim()) {
    parts.push(String(footerText).trim());
  }
  return parts.join("\n\n").trim();
}

/**
 * Synchronizes Row 111 (Making up CoS) note in the given column.
 * NOTE: NEVER call setValue() on Row 111 because Row 111 contains a formula.
 */
function isSheetErrorToken_(v) {
  return typeof v === "string" && /^#(?:REF!|ERROR!|NAME\?|VALUE!|N\/A|NUM!|DIV\/0!|NULL!|CALC!|SPILL!|GETTING_DATA(?:\b|\s|\(|$))/i.test(v.trim());
}

/**
 * Pure in-memory evaluator for Row 111 (Making up CoS) note synchronization.
 * Returns null if no note change is needed (or cell is error/collapsed formula),
 * "" to clear the note, or the updated note string.
 */
function computeMakingUpCosNote_(rawCosVal, cosFormula, cosNote, headerVal, cosMeta, isOverrideZero) {
  const fStr = String(cosFormula || "").trim();
  if (isSheetErrorToken_(rawCosVal) || (fStr.startsWith("=") && (rawCosVal === "" || rawCosVal === null || rawCosVal === undefined))) {
    return null;
  }
  const cosVal = parseFloat(rawCosVal) || 0;
  const noteStr = cosNote || "";
  const cosEst = computeOutgoingsEstDates_(headerVal, cosMeta[0], cosMeta[1]);
  const targetMonthTag = cosEst.monthTag || "";

  const parsed = parseNoteData_(noteStr);
  const realBlocks = parsed.blocks.filter(b => !b.isPlaceholder);
  const placeholderBlocks = parsed.blocks.filter(b => b.isPlaceholder);

  if (isOverrideZero || Math.abs(cosVal) <= 0.001) {
    if (realBlocks.length > 0) {
      const newNote = serializeNoteData_(parsed.headerText, realBlocks, parsed.footerText);
      return newNote !== noteStr ? newNote : null;
    } else if (noteStr) {
      return "";
    }
    return null;
  }

  let pBlock = placeholderBlocks.length > 0 ? placeholderBlocks[0] : null;
  const isFromAnotherMonth = pBlock && targetMonthTag && !pBlock.id.includes(targetMonthTag);
  const isNotMakingPrefix = pBlock && !pBlock.id.includes("Makin-");

  if (!pBlock || isFromAnotherMonth || isNotMakingPrefix || !pBlock.id.includes("PLACE-EXP")) {
    const rand = Math.floor(1000 + Math.random() * 9000);
    const cosPrefix = targetMonthTag ? ("PLACE-EXP-" + targetMonthTag + "-Makin-") : "PLACE-EXP-Makin-";
    pBlock = {
      id: cosPrefix + rand,
      amt: cosVal,
      status: "",
      recDate: cosEst.rec,
      payDate: cosEst.pay,
      description: "Placeholder Entry - Making up CoS",
      isPlaceholder: true
    };
  } else {
    pBlock.amt = cosVal;
    if (!pBlock.recDate && cosEst.rec) pBlock.recDate = cosEst.rec;
    if (!pBlock.payDate && cosEst.pay) pBlock.payDate = cosEst.pay;
    if (!pBlock.description) pBlock.description = "Placeholder Entry - Making up CoS";
  }

  const finalBlocks = [...realBlocks, pBlock];
  const newNote = serializeNoteData_(parsed.headerText, finalBlocks, parsed.footerText);
  return newNote !== noteStr ? newNote : null;
}

function syncMakingUpCosCell_(sheet, col, getHeaderVal, isOverrideZero) {
  const cosCell = sheet.getRange(111, col);
  const rawCosVal = cosCell.getValue();
  const cosFormula = cosCell.getFormula();
  const cosNote = cosCell.getNote() || "";
  const headerVal = getHeaderVal();
  const cosMeta = sheet.getRange(111, 3, 1, 2).getValues()[0];
  const nextNote = computeMakingUpCosNote_(rawCosVal, cosFormula, cosNote, headerVal, cosMeta, isOverrideZero);
  if (nextNote === null) return;
  if (nextNote === "") {
    cosCell.clearNote();
  } else {
    cosCell.setNote(nextNote);
  }
}

/**
 * Pure in-memory evaluator for an Outgoings contractor cell (Rows 13..110).
 * Returns { skip, snappedValue, newNote } where newNote is null if unchanged, "" to clear, or string.
 */
function computeContractorCellSync_(rowMeta, headerVal, cellValue, cellFormula, currentNote) {
  if (isSheetErrorToken_(cellValue)) return { skip: true, snappedValue: null, newNote: null };
  const fStr = String(cellFormula || "").trim();
  if (fStr.startsWith("=") && (cellValue === "" || cellValue === null || cellValue === undefined)) {
    return { skip: true, snappedValue: null, newNote: null };
  }
  const isDeleted = cellValue === "" || cellValue === null || cellValue === undefined || (typeof cellValue === "string" && cellValue.trim() === "");
  const isZeroKeyword = typeof cellValue === "string" && cellValue.trim().toUpperCase() === "ZERO";
  const numVal = parseFloat(cellValue) || 0;
  const note = currentNote || "";

  const rawName = String(rowMeta[0] || "Row").trim();
  const shortName = rawName.slice(0, 5).replace(/[^a-zA-Z0-9]/g, "") || "Contr";
  const est = computeOutgoingsEstDates_(headerVal, rowMeta[2], rowMeta[3]);
  const targetMonthTag = est.monthTag || "";

  const parsed = parseNoteData_(note);
  const realBlocks = parsed.blocks.filter(b => !b.isPlaceholder);
  const placeholderBlocks = parsed.blocks.filter(b => b.isPlaceholder);
  const totalRealAmt = Math.round(realBlocks.reduce((sum, b) => sum + (parseFloat(b.amt) || 0), 0) * 100) / 100;

  let finalBlocks = [];
  let snappedValue = null;

  if (realBlocks.length > 0) {
    finalBlocks = [...realBlocks];

    if (isDeleted || isZeroKeyword || numVal <= (totalRealAmt + 0.001)) {
      if (!fStr.startsWith("=") && (Math.abs(numVal - totalRealAmt) > 0.001 || isDeleted || isZeroKeyword)) {
        snappedValue = totalRealAmt;
      }
    } else {
      const placeholderAmt = Math.round((numVal - totalRealAmt) * 100) / 100;
      let pBlock = placeholderBlocks.length > 0 ? placeholderBlocks[0] : null;

      const isFromAnotherMonth = pBlock && targetMonthTag && !pBlock.id.includes(targetMonthTag);
      const isFromAnotherRow = pBlock && !pBlock.id.includes(shortName);

      if (!pBlock || isFromAnotherMonth || isFromAnotherRow || !pBlock.id.includes("PLACE-EXP")) {
        const rand = Math.floor(1000 + Math.random() * 9000);
        const idPrefix = targetMonthTag ? ("PLACE-EXP-" + targetMonthTag + "-") : "PLACE-EXP-";
        pBlock = {
          id: idPrefix + shortName + "-" + rand,
          amt: placeholderAmt,
          status: "",
          recDate: est.rec,
          payDate: est.pay,
          description: "Placeholder Entry - " + sanitizeNoteField_(rawName),
          isPlaceholder: true
        };
      } else {
        pBlock.amt = placeholderAmt;
        if (!pBlock.recDate && est.rec) pBlock.recDate = est.rec;
        if (!pBlock.payDate && est.pay) pBlock.payDate = est.pay;
        if (!pBlock.description) pBlock.description = "Placeholder Entry - " + sanitizeNoteField_(rawName);
      }

      finalBlocks.push(pBlock);
    }

    const newNote = serializeNoteData_(parsed.headerText, finalBlocks, parsed.footerText);
    return { skip: false, snappedValue, newNote: newNote !== note ? newNote : null };
  }

  if (isDeleted || isZeroKeyword || numVal <= 0.001) {
    return { skip: false, snappedValue: null, newNote: note ? "" : null };
  }

  let pBlock = placeholderBlocks.length > 0 ? placeholderBlocks[0] : null;
  const isFromAnotherMonth = pBlock && targetMonthTag && !pBlock.id.includes(targetMonthTag);
  const isFromAnotherRow = pBlock && !pBlock.id.includes(shortName);

  if (!pBlock || isFromAnotherMonth || isFromAnotherRow || !pBlock.id.includes("PLACE-EXP")) {
    const rand = Math.floor(1000 + Math.random() * 9000);
    const idPrefix = targetMonthTag ? ("PLACE-EXP-" + targetMonthTag + "-") : "PLACE-EXP-";
    pBlock = {
      id: idPrefix + shortName + "-" + rand,
      amt: numVal,
      status: "",
      recDate: est.rec,
      payDate: est.pay,
      description: "Placeholder Entry - " + sanitizeNoteField_(rawName),
      isPlaceholder: true
    };
  } else {
    pBlock.amt = numVal;
    if (!pBlock.recDate && est.rec) pBlock.recDate = est.rec;
    if (!pBlock.payDate && est.pay) pBlock.payDate = est.pay;
    if (!pBlock.description) pBlock.description = "Placeholder Entry - " + sanitizeNoteField_(rawName);
  }

  finalBlocks.push(pBlock);
  const newNote = serializeNoteData_(parsed.headerText, finalBlocks, parsed.footerText);
  return { skip: false, snappedValue: null, newNote: newNote !== note ? newNote : null };
}

/**
 * Synchronizes an Outgoings contractor cell note and Row 111/112 Making up CoS note.
 * - Protects REAL expense notes: never changes their amounts and never deletes them.
 * - If value is deleted/zeroed or <= totalRealAmt, snaps cell value to totalRealAmt and clears placeholders.
 * - If value > totalRealAmt, calculates placeholder excess (value - totalRealAmt) and updates/creates PLACE-EXP.
 * - On copy/paste across months or rows, detects month tag / shortName mismatch and generates a fresh ID and dates.
 * - Row 111 formulas are strictly protected from setValue().
 */
function syncOutgoingsCellAndCos_(sheet, row, col, cellValue, currentNote) {
  if (isSheetErrorToken_(cellValue)) return;
  const cellFormula = String(sheet.getRange(row, col).getFormula() || "").trim();
  if (cellFormula.startsWith("=") && (cellValue === "" || cellValue === null || cellValue === undefined)) {
    return;
  }
  const isDeleted = cellValue === "" || cellValue === null || cellValue === undefined || (typeof cellValue === "string" && cellValue.trim() === "");
  const isZeroKeyword = typeof cellValue === "string" && cellValue.trim().toUpperCase() === "ZERO";
  const numVal = parseFloat(cellValue) || 0;
  const note = currentNote || "";
  let cachedHeaderVal = undefined;
  const getHeaderVal = () => {
    if (cachedHeaderVal === undefined) {
      cachedHeaderVal = sheet.getRange(1, col).getValue();
    }
    return cachedHeaderVal;
  };

  const sheetMaxRows = typeof sheet.getMaxRows === "function" ? sheet.getMaxRows() : 1000;
  const sheetMaxCols = typeof sheet.getMaxColumns === "function" ? sheet.getMaxColumns() : 55;
  if (row >= 13 && row <= 110) {
    const rowMeta = sheetMaxCols >= 4 ? sheet.getRange(row, 1, 1, 4).getValues()[0] : ["", "", "", ""];
    const headerVal = getHeaderVal();
    const res = computeContractorCellSync_(rowMeta, headerVal, cellValue, cellFormula, note);
    if (res.skip) return;
    if (res.snappedValue !== null) {
      sheet.getRange(row, col).setValue(res.snappedValue);
    }
    if (res.newNote !== null) {
      if (res.newNote === "") {
        sheet.getRange(row, col).clearNote();
      } else {
        sheet.getRange(row, col).setNote(res.newNote);
      }
    }
    if (sheetMaxRows >= 111 && sheetMaxCols >= 4) {
      syncMakingUpCosCell_(sheet, col, getHeaderVal, false);
    }
  } else if (row === 111) {
    if (sheetMaxRows >= 111 && sheetMaxCols >= 4) {
      syncMakingUpCosCell_(sheet, col, getHeaderVal, isZeroKeyword);
    }
  } else if (row === 112) {
    if (note && (isDeleted || isZeroKeyword || Math.abs(numVal) <= 0.001)) {
      sheet.getRange(112, col).clearNote();
    }
    if (sheetMaxRows >= 111 && sheetMaxCols >= 4) {
      syncMakingUpCosCell_(sheet, col, getHeaderVal, isZeroKeyword);
    }
  }
}

/**
 * Simple onEdit trigger: synchronizes contractor cell notes and Row 111/112 (Making up CoS)
 * notes whenever manual amounts are changed directly in the Outgoings sheet.
 * Uses batched reads/writes and targeted OutgNotes mirroring so multi-cell pastes
 * complete well within the 30-second simple-trigger timeout.
 */
function onEdit(e) {
  if (!e || !e.range) return;
  const range = e.range;
  const sheet = range.getSheet();
  if (sheet.getName() !== "Outgoings") return;

  const startRow = range.getRow();
  const numRows = range.getNumRows();
  const endRow = startRow + numRows - 1;
  const startCol = range.getColumn();
  const numCols = range.getNumColumns();
  const endCol = startCol + numCols - 1;

  if (endRow < 13 || startRow > 112) return;

  let intersects = false;
  for (let c = startCol; c <= endCol; c++) {
    if (isOutgoingsMonthCol_(c)) {
      intersects = true;
      break;
    }
  }
  if (!intersects) return;

  const sheetMaxRows = typeof sheet.getMaxRows === "function" ? sheet.getMaxRows() : 1000;
  const sheetMaxCols = typeof sheet.getMaxColumns === "function" ? sheet.getMaxColumns() : 55;
  const values = range.getValues();
  const notes = range.getNotes();
  const formulas = range.getFormulas();
  const headers = sheet.getRange(1, startCol, 1, numCols).getValues()[0];

  const contrStart = Math.max(13, startRow);
  const contrEnd = Math.min(110, endRow);
  const rowMetas = (contrStart <= contrEnd && sheetMaxCols >= 4)
    ? sheet.getRange(contrStart, 1, contrEnd - contrStart + 1, 4).getValues()
    : [];

  const updatedNotes = notes.map(rowArr => rowArr.slice());
  let anyNoteChanged = false;
  const snappedWrites = [];
  const touchedCosCols = new Map(); // col (1-indexed) -> { isOverrideZero }

  for (let r = 0; r < numRows; r++) {
    const currentRow = startRow + r;
    if (currentRow < 13 || currentRow > 112) continue;
    for (let c = 0; c < numCols; c++) {
      const currentCol = startCol + c;
      if (!isOutgoingsMonthCol_(currentCol)) continue;

      const cellValue = values[r][c];
      const cellFormula = formulas[r][c];
      const currentNote = notes[r][c] || "";
      const isDeleted = cellValue === "" || cellValue === null || cellValue === undefined || (typeof cellValue === "string" && cellValue.trim() === "");
      const isZeroKeyword = typeof cellValue === "string" && cellValue.trim().toUpperCase() === "ZERO";
      const numVal = parseFloat(cellValue) || 0;

      if (currentRow >= 13 && currentRow <= 110) {
        const rowMeta = rowMetas[currentRow - contrStart] || ["", "", "", ""];
        const res = computeContractorCellSync_(rowMeta, headers[c], cellValue, cellFormula, currentNote);
        if (res.skip) continue;
        if (res.snappedValue !== null) {
          snappedWrites.push({ row: currentRow, col: currentCol, value: res.snappedValue });
        }
        if (res.newNote !== null && res.newNote !== currentNote) {
          updatedNotes[r][c] = res.newNote;
          anyNoteChanged = true;
        }
        if (!touchedCosCols.has(currentCol)) {
          touchedCosCols.set(currentCol, { isOverrideZero: false });
        }
      } else if (currentRow === 111) {
        if (isSheetErrorToken_(cellValue)) continue;
        const fStr = String(cellFormula || "").trim();
        if (fStr.startsWith("=") && (cellValue === "" || cellValue === null || cellValue === undefined)) continue;
        if (!touchedCosCols.has(currentCol)) {
          touchedCosCols.set(currentCol, { isOverrideZero: isZeroKeyword });
        }
      } else if (currentRow === 112) {
        if (isSheetErrorToken_(cellValue)) continue;
        const fStr = String(cellFormula || "").trim();
        if (fStr.startsWith("=") && (cellValue === "" || cellValue === null || cellValue === undefined)) continue;
        if (currentNote && (isDeleted || isZeroKeyword || Math.abs(numVal) <= 0.001)) {
          updatedNotes[r][c] = "";
          anyNoteChanged = true;
        }
        touchedCosCols.set(currentCol, { isOverrideZero: isZeroKeyword });
      }
    }
  }

  for (let i = 0; i < snappedWrites.length; i++) {
    const sw = snappedWrites[i];
    sheet.getRange(sw.row, sw.col).setValue(sw.value);
  }
  if (anyNoteChanged) {
    range.setNotes(updatedNotes);
  }
  if (snappedWrites.length > 0) {
    SpreadsheetApp.flush();
  }

  let cosNotesToMirror = null;
  if (touchedCosCols.size > 0 && sheetMaxRows >= 111 && sheetMaxCols >= 4) {
    const cosRange = sheet.getRange(111, startCol, 1, numCols);
    const cosValues = cosRange.getValues()[0];
    const cosFormulas = cosRange.getFormulas()[0];
    const cosNotes = cosRange.getNotes()[0];
    const cosMeta = sheet.getRange(111, 3, 1, 2).getValues()[0];
    let anyCosNoteChanged = false;

    for (let c = 0; c < numCols; c++) {
      const currentCol = startCol + c;
      const cosInfo = touchedCosCols.get(currentCol);
      if (!cosInfo) continue;
      const nextCosNote = computeMakingUpCosNote_(
        cosValues[c],
        cosFormulas[c],
        cosNotes[c],
        headers[c],
        cosMeta,
        cosInfo.isOverrideZero
      );
      if (nextCosNote !== null && nextCosNote !== (cosNotes[c] || "")) {
        cosNotes[c] = nextCosNote;
        anyCosNoteChanged = true;
      }
    }

    if (anyCosNoteChanged) {
      cosRange.setNotes([cosNotes]);
      if (startRow <= 111 && endRow >= 111) {
        updatedNotes[111 - startRow] = cosNotes.slice();
      } else {
        cosNotesToMirror = cosNotes;
      }
    }
  }

  const ss = sheet.getParent();
  syncOutgoingsSubrangeNotesToLocalTab_(ss, startRow, startCol, updatedNotes);
  if (cosNotesToMirror && (startRow > 111 || endRow < 111)) {
    syncOutgoingsSubrangeNotesToLocalTab_(ss, 111, startCol, [cosNotesToMirror]);
  }
  SpreadsheetApp.flush();
}

/**
 * Sanitizes a note string so spreadsheet formula prefixes cannot execute in OutgNotes!A13:AV111.
 * Also escapes literal leading apostrophes so GAS .setValues() preserves them verbatim.
 */
function sanitizeOutgNotesCell_(cell) {
  if (typeof cell !== "string" || !cell) return "";
  if (/^[=+\-@]/.test(cell)) return "'" + cell;
  if (/^[\s'’]*[=+\-@]/.test(cell)) {
    const stripped = cell.replace(/^'+/, "");
    return "'" + stripped;
  }
  if (cell.startsWith("'")) return "'" + cell;
  return cell;
}

function outgNotesCellMatches_(safe, currentRaw) {
  const cur = String(currentRaw === null || currentRaw === undefined ? "" : currentRaw);
  const expectedDisplay = safe.startsWith("'") ? safe.slice(1) : safe;
  return cur === expectedDisplay || cur === safe;
}

/**
 * Mirrors only the edited subrange of Outgoings notes (clipped to A13:AV111) into the local OutgNotes tab,
 * preserving OutgNotes Rows 1..12 (including Row 1 month headers) and any formula cells.
 */
function syncOutgoingsSubrangeNotesToLocalTab_(ss, startRow, startCol, notesMatrix) {
  try {
    if (!ss || !Array.isArray(notesMatrix) || notesMatrix.length === 0) return;
    if (startRow > 111 || startCol > 48) return;

    const helperSheet = ss.getSheetByName("OutgNotes");
    if (!helperSheet) return;
    const maxRow = Math.min(111, typeof helperSheet.getMaxRows === "function" ? helperSheet.getMaxRows() : 111);
    const maxCol = Math.min(48, typeof helperSheet.getMaxColumns === "function" ? helperSheet.getMaxColumns() : 48); // Col AV
    if (maxRow < 13 || startRow > maxRow || startCol > maxCol) return;

    const rStart = Math.max(13, startRow);
    const cStart = Math.max(1, startCol);
    const rOffset = rStart - startRow;
    const cOffset = cStart - startCol;
    const rEnd = Math.min(maxRow, startRow + notesMatrix.length - 1);
    const rawCols = (notesMatrix[0] || []).length;
    const cEnd = Math.min(maxCol, startCol + rawCols - 1);
    const rowCount = rEnd - rStart + 1;
    const colCount = cEnd - cStart + 1;
    if (rowCount <= 0 || colCount <= 0) return;

    const outgRange = helperSheet.getRange(rStart, cStart, rowCount, colCount);
    const currentVals = outgRange.getValues();

    let hasDiff = false;
    const safeNotes = new Array(rowCount);
    for (let r = 0; r < rowCount; r++) {
      const sRow = notesMatrix[r + rOffset] || [];
      const cRow = currentVals[r] || [];
      const newRow = new Array(colCount);
      for (let c = 0; c < colCount; c++) {
        const safe = sanitizeOutgNotesCell_(sRow[c + cOffset]);
        newRow[c] = safe;
        if (!hasDiff && !outgNotesCellMatches_(safe, cRow[c])) {
          hasDiff = true;
        }
      }
      safeNotes[r] = newRow;
    }

    if (hasDiff) {
      const currentFormulas = typeof outgRange.getFormulas === "function" ? outgRange.getFormulas() : null;
      let hasAnyFormula = false;
      let nonFormulaDiff = false;
      for (let r = 0; r < rowCount; r++) {
        const fRow = currentFormulas ? (currentFormulas[r] || []) : [];
        const cRow = currentVals[r] || [];
        for (let c = 0; c < colCount; c++) {
          const fStr = String(fRow[c] || "").trim();
          if (fStr.startsWith("=")) {
            hasAnyFormula = true;
            safeNotes[r][c] = fRow[c];
          } else if (!outgNotesCellMatches_(safeNotes[r][c], cRow[c])) {
            nonFormulaDiff = true;
          }
        }
      }
      if (nonFormulaDiff) {
        if (!hasAnyFormula) {
          outgRange.setNumberFormat("@");
        }
        outgRange.setValues(safeNotes);
      }
    }
  } catch (err) {
    console.warn("syncOutgoingsSubrangeNotesToLocalTab_ warning:", err && err.message ? err.message : String(err));
  }
}

/**
 * Simple onSelectionChange trigger: when the user navigates within the Outgoings tab,
 * checks if any cell note in Outgoings!A13:AV111 has been manually edited (e.g. copy-pasting
 * expense strings directly into a cell note) and syncs any delta to the local OutgNotes tab.
 */
function onSelectionChange(e) {
  if (!e || !e.range) return;
  const sheet = e.range.getSheet();
  if (!sheet || sheet.getName() !== "Outgoings") return;
  const row = e.range.getRow();
  if (row < 1 || row > 120) return;
  const cache = CacheService.getDocumentCache();
  if (cache && cache.get("outg_sel_sync_ts")) return;
  const lock = LockService.getDocumentLock();
  if (!lock || !lock.tryLock(0)) return;
  try {
    if (cache) cache.put("outg_sel_sync_ts", "1", 15);
    syncAllOutgoingsNotesToLocalTab_(sheet.getParent(), sheet);
  } finally {
    try { lock.releaseLock(); } catch (err) {}
  }
}

/**
 * Menu entry point: manually syncs Outgoings!A13:AV111 cell notes to the local OutgNotes tab.
 */
function syncAllOutgoingsNotesToLocalTab() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const outgoingsSheet = ss.getSheetByName("Outgoings");
  if (!outgoingsSheet) return;
  syncAllOutgoingsNotesToLocalTab_(ss, outgoingsSheet);
  SpreadsheetApp.flush();
}

/**
 * Mirrors Outgoings!A13:AV111 cell notes to OutgNotes!A13:AV111 only when a delta exists,
 * preserving OutgNotes Rows 1..12 (including Row 1 month headers), formula cells, and OutgNotes!CH:HG.
 */
function syncAllOutgoingsNotesToLocalTab_(ss, outgoingsSheet) {
  try {
    const helperSheet = ss.getSheetByName("OutgNotes");
    if (!helperSheet) return;
    const outMaxRows = typeof outgoingsSheet.getMaxRows === "function" ? outgoingsSheet.getMaxRows() : 111;
    const outMaxCols = typeof outgoingsSheet.getMaxColumns === "function" ? outgoingsSheet.getMaxColumns() : 48;
    const hlpMaxRows = typeof helperSheet.getMaxRows === "function" ? helperSheet.getMaxRows() : 111;
    const hlpMaxCols = typeof helperSheet.getMaxColumns === "function" ? helperSheet.getMaxColumns() : 48;
    const rEnd = Math.min(111, outMaxRows, hlpMaxRows);
    const cEnd = Math.min(48, outMaxCols, hlpMaxCols);
    if (rEnd < 13 || cEnd < 1) return;
    const rowCount = rEnd - 13 + 1;

    const sourceNotes = outgoingsSheet.getRange(13, 1, rowCount, cEnd).getNotes();
    const outgRange = helperSheet.getRange(13, 1, rowCount, cEnd);
    const currentVals = outgRange.getValues();

    let hasDiff = false;
    const safeNotes = new Array(sourceNotes.length);
    for (let r = 0; r < sourceNotes.length; r++) {
      const sRow = sourceNotes[r];
      const cRow = currentVals[r] || [];
      const newRow = new Array(sRow.length);
      for (let c = 0; c < sRow.length; c++) {
        const safe = sanitizeOutgNotesCell_(sRow[c]);
        newRow[c] = safe;
        if (!hasDiff && !outgNotesCellMatches_(safe, cRow[c])) {
          hasDiff = true;
        }
      }
      safeNotes[r] = newRow;
    }

    if (hasDiff) {
      const currentFormulas = typeof outgRange.getFormulas === "function" ? outgRange.getFormulas() : null;
      let hasAnyFormula = false;
      let nonFormulaDiff = false;
      for (let r = 0; r < sourceNotes.length; r++) {
        const fRow = currentFormulas ? (currentFormulas[r] || []) : [];
        const cRow = currentVals[r] || [];
        for (let c = 0; c < (sourceNotes[r] || []).length; c++) {
          const fStr = String(fRow[c] || "").trim();
          if (fStr.startsWith("=")) {
            hasAnyFormula = true;
            safeNotes[r][c] = fRow[c];
          } else if (!outgNotesCellMatches_(safeNotes[r][c], cRow[c])) {
            nonFormulaDiff = true;
          }
        }
      }
      if (nonFormulaDiff) {
        if (!hasAnyFormula) {
          outgRange.setNumberFormat("@");
        }
        outgRange.setValues(safeNotes);
      }
    }
  } catch (err) {
    console.warn("syncAllOutgoingsNotesToLocalTab_ warning:", err && err.message ? err.message : String(err));
  }
}



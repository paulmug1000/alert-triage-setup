function clone(val) {
  return val === undefined ? undefined : structuredClone(val);
}

export function colLetterToIndex(colStr) {
  let num = 0;
  const s = String(colStr || "").toUpperCase();
  for (let i = 0; i < s.length; i++) {
    num = num * 26 + (s.charCodeAt(i) - 64);
  }
  return num - 1;
}

export function indexToColLetter(idx) {
  let c = Number(idx) + 1;
  let out = "";
  while (c > 0) {
    const rem = (c - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    c = Math.floor((c - rem - 1) / 26);
  }
  return out || "A";
}

export function parseA1Range(a1Range, defaultTab = null) {
  const raw = String(a1Range || "").trim();
  let tabName = defaultTab;
  let cellPart = raw;
  const bangIdx = raw.lastIndexOf("!");
  if (bangIdx !== -1) {
    tabName = raw.slice(0, bangIdx).replace(/^'(.*)'$/, "$1").replace(/''/g, "'");
    cellPart = raw.slice(bangIdx + 1).trim();
  }
  if (!cellPart) {
    return { tabName, startRow0: 0, endRow0: null, startCol0: 0, endCol0: null };
  }
  const parts = cellPart.split(":");
  const parseRef = (ref, isEnd) => {
    const m = String(ref || "").trim().match(/^\$?([A-Za-z]{0,3})\$?(\d*)$/);
    if (!m) return { col0: isEnd ? null : 0, row0: isEnd ? null : 0 };
    const col0 = m[1] ? colLetterToIndex(m[1]) : isEnd ? null : 0;
    const row0 = m[2] ? parseInt(m[2], 10) - 1 : isEnd ? null : 0;
    return { col0, row0 };
  };
  const start = parseRef(parts[0], false);
  const end = parts.length > 1 ? parseRef(parts[1], true) : { col0: start.col0, row0: start.row0 };
  return {
    tabName,
    startRow0: start.row0 ?? 0,
    endRow0: end.row0,
    startCol0: start.col0 ?? 0,
    endCol0: end.col0,
  };
}

function ensureGridSize(tab, minRows, minCols) {
  while (tab.values.length < minRows) tab.values.push([]);
  while (tab.formulas.length < minRows) tab.formulas.push([]);
  if (minCols > 0) {
    for (let r = 0; r < tab.values.length; r++) {
      while (tab.values[r].length < minCols) tab.values[r].push("");
      while (tab.formulas[r].length < minCols) tab.formulas[r].push("");
    }
  }
  if (tab.properties.gridProperties.rowCount < minRows) {
    tab.properties.gridProperties.rowCount = minRows;
  }
  if (tab.properties.gridProperties.columnCount < minCols) {
    tab.properties.gridProperties.columnCount = minCols;
  }
}

function trimTrailingEmptyRows(grid) {
  let last = grid.length - 1;
  while (last >= 0) {
    const row = grid[last] || [];
    if (row.some((v) => v !== "" && v !== null && v !== undefined)) break;
    last--;
  }
  return grid.slice(0, last + 1);
}

export function createInMemorySheets(initialBooks = {}, options = {}) {
  const books = new Map();
  const calls = [];
  const failureQueue = [];
  const emulateUserEnteredCoercion = Boolean(options?.emulateUserEnteredCoercion);

  function initBook(spreadsheetId, spec = {}) {
    const sheets = [];
    let nextSheetId = 1;
    const tabEntries = Array.isArray(spec.sheets)
      ? spec.sheets
      : Object.entries(spec.tabs || spec || {}).map(([title, t]) => ({ title, ...t }));

    for (const t of tabEntries) {
      const values = Array.isArray(t.values) ? t.values.map((r) => [...r]) : [];
      const formulas = Array.isArray(t.formulas)
        ? t.formulas.map((r) => [...r])
        : values.map((r) => r.map((v) => (typeof v === "string" && v.startsWith("=") ? v : "")));
      const notes = t.notes && typeof t.notes === "object" ? clone(t.notes) : {};
      const explicitRowCount = Number(t.rowCount || t.properties?.gridProperties?.rowCount || 0);
      const rowCount = explicitRowCount > 0
        ? Math.max(explicitRowCount, values.length)
        : Math.max(values.length, 100);
      const explicitColCount = Number(t.colCount || t.properties?.gridProperties?.columnCount || 0);
      const colCount = explicitColCount > 0
        ? Math.max(explicitColCount, values.reduce((m, r) => Math.max(m, r.length), 0))
        : Math.max(values.reduce((m, r) => Math.max(m, r.length), 0), 50);
      sheets.push({
        properties: {
          sheetId: t.sheetId ?? t.properties?.sheetId ?? nextSheetId++,
          title: t.title || t.properties?.title || `Sheet${nextSheetId}`,
          index: t.index ?? sheets.length,
          gridProperties: {
            rowCount,
            columnCount: colCount,
            frozenRowCount: t.frozenRowCount ?? 0,
          },
          hidden: Boolean(t.hidden),
        },
        values,
        formulas,
        notes, // Map-like object keyed by "r0:c0" or 2D array normalized to object
        formats: t.formats && typeof t.formats === "object" ? clone(t.formats) : {},
        rowGroups: Array.isArray(t.rowGroups) ? clone(t.rowGroups) : [],
        hiddenRows: new Set(t.hiddenRows || []),
      });
    }

    // Normalize array notes into "r0:c0" map
    for (const s of sheets) {
      if (Array.isArray(s.notes)) {
        const obj = {};
        for (let r = 0; r < s.notes.length; r++) {
          const row = s.notes[r] || [];
          for (let c = 0; c < row.length; c++) {
            if (row[c]) obj[`${r}:${c}`] = String(row[c]);
          }
        }
        s.notes = obj;
      }
    }

    books.set(spreadsheetId, {
      spreadsheetId,
      properties: { title: spec.title || spreadsheetId, timeZone: "Europe/London" },
      sheets,
    });
  }

  for (const [id, spec] of Object.entries(initialBooks || {})) {
    initBook(id, spec);
  }

  function getBook(spreadsheetId) {
    const b = books.get(spreadsheetId);
    if (!b) {
      const err = new Error(`Requested entity was not found: ${spreadsheetId}`);
      err.code = 404;
      throw err;
    }
    return b;
  }

  function findTab(book, tabName) {
    if (!tabName) return book.sheets[0];
    const target = String(tabName).trim();
    return (
      book.sheets.find((s) => s.properties.title === target) ||
      book.sheets.find((s) => s.properties.title.toLowerCase() === target.toLowerCase()) ||
      null
    );
  }

  function findTabById(book, sheetId) {
    return book.sheets.find((s) => Number(s.properties.sheetId) === Number(sheetId)) || null;
  }

  function parseBookRange(book, rangeStr, defaultTab = book.sheets[0]?.properties?.title) {
    const raw = String(rangeStr || "").trim();
    if (raw && !raw.includes("!")) {
      const unquoted = raw.replace(/^'(.*)'$/, "$1").replace(/''/g, "'");
      const matched = findTab(book, unquoted);
      if (matched) {
        return {
          tabName: matched.properties.title,
          startRow0: 0,
          endRow0: null,
          startCol0: 0,
          endCol0: null,
        };
      }
    }
    return parseA1Range(raw, defaultTab);
  }

  function maybeFail(method) {
    const idx = failureQueue.findIndex((f) => f.method === method || f.method === "*");
    if (idx !== -1) {
      const [rule] = failureQueue.splice(idx, 1);
      throw rule.error instanceof Error ? rule.error : new Error(String(rule.error || `Injected ${method} error`));
    }
  }

  function readRange(book, rangeStr, valueRenderOption = "FORMATTED_VALUE") {
    const parsed = parseBookRange(book, rangeStr, book.sheets[0]?.properties?.title);
    const tab = findTab(book, parsed.tabName);
    if (!tab) return [];
    const maxR = tab.values.length;
    const maxC = tab.values.reduce((m, r) => Math.max(m, r.length), 0);
    const r0Start = Math.max(0, parsed.startRow0);
    const r0End = parsed.endRow0 != null ? parsed.endRow0 : Math.max(r0Start, maxR - 1);
    const c0Start = Math.max(0, parsed.startCol0);
    const c0End = parsed.endCol0 != null ? parsed.endCol0 : Math.max(c0Start, maxC - 1);

    const out = [];
    for (let r = r0Start; r <= r0End; r++) {
      const row = [];
      for (let c = c0Start; c <= c0End; c++) {
        const f = tab.formulas[r]?.[c] || "";
        const v = tab.values[r]?.[c];
        if (valueRenderOption === "FORMULA" && typeof f === "string" && f.startsWith("=")) {
          row.push(f);
        } else {
          row.push(v === undefined ? "" : v);
        }
      }
      out.push(row);
    }
    return parsed.endRow0 == null ? trimTrailingEmptyRows(out) : out;
  }

  function writeRange(book, rangeStr, values, valueInputOption = "RAW") {
    const parsed = parseBookRange(book, rangeStr, book.sheets[0]?.properties?.title);
    const tab = findTab(book, parsed.tabName);
    if (!tab) throw new Error(`Unable to parse range: ${rangeStr}`);
    const rows = Array.isArray(values) ? values : [];
    const neededRows = parsed.startRow0 + rows.length;
    const neededCols =
      parsed.startCol0 + rows.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0);
    ensureGridSize(tab, neededRows, neededCols);
    let updatedCells = 0;
    for (let ri = 0; ri < rows.length; ri++) {
      const row = Array.isArray(rows[ri]) ? rows[ri] : [];
      const r0 = parsed.startRow0 + ri;
      for (let ci = 0; ci < row.length; ci++) {
        const c0 = parsed.startCol0 + ci;
        const val = row[ci];
        if (typeof val === "string" && valueInputOption === "USER_ENTERED" && val.startsWith("'")) {
          tab.formulas[r0][c0] = "";
          tab.values[r0][c0] = val.slice(1);
        } else if (typeof val === "string" && val.startsWith("=")) {
          tab.formulas[r0][c0] = val;
          tab.values[r0][c0] = val;
        } else if (typeof val === "string" && valueInputOption === "USER_ENTERED" && emulateUserEnteredCoercion) {
          tab.formulas[r0][c0] = "";
          const trimmed = val.trim();
          const ymM = trimmed.match(/^(\d{3,4})-(\d{1,2})$/);
          if (ymM && Number(ymM[2]) >= 1 && Number(ymM[2]) <= 12) {
            const serial = Math.round((Date.UTC(Number(ymM[1]), Number(ymM[2]) - 1, 1) - Date.UTC(1899, 11, 30)) / 86400000);
            tab.values[r0][c0] = serial;
          } else if (/^[-+]?\d+(?:\.\d+)?$/.test(trimmed)) {
            tab.values[r0][c0] = Number(trimmed);
          } else if (/^[-+]?\d+(?:\.\d+)?%$/.test(trimmed)) {
            const n = Number(trimmed.slice(0, -1));
            tab.values[r0][c0] = Number.isFinite(n) ? (n === 0 ? 0 : n / 100) : val;
          } else {
            tab.values[r0][c0] = val;
          }
        } else {
          tab.formulas[r0][c0] = "";
          tab.values[r0][c0] = val === undefined || val === null ? "" : val;
        }
        updatedCells++;
      }
    }
    return {
      updatedRange: rangeStr,
      updatedRows: rows.length,
      updatedCells,
    };
  }

  function clearRange(book, rangeStr) {
    const parsed = parseBookRange(book, rangeStr, book.sheets[0]?.properties?.title);
    const tab = findTab(book, parsed.tabName);
    if (!tab) return;
    const r0End = parsed.endRow0 != null ? Math.min(parsed.endRow0, tab.values.length - 1) : tab.values.length - 1;
    const c0End =
      parsed.endCol0 != null
        ? parsed.endCol0
        : tab.values.reduce((m, r) => Math.max(m, r.length), 0) - 1;
    for (let r = parsed.startRow0; r <= r0End; r++) {
      if (!tab.values[r]) continue;
      for (let c = parsed.startCol0; c <= c0End; c++) {
        if (c < tab.values[r].length) tab.values[r][c] = "";
        if (tab.formulas[r] && c < tab.formulas[r].length) tab.formulas[r][c] = "";
      }
    }
  }

  function remapNotesAfterInsert(notesObj, startIdx, count) {
    const next = {};
    for (const [k, v] of Object.entries(notesObj || {})) {
      const [rStr, cStr] = k.split(":");
      const r = parseInt(rStr, 10);
      const c = parseInt(cStr, 10);
      if (Number.isNaN(r) || Number.isNaN(c)) continue;
      next[`${r >= startIdx ? r + count : r}:${c}`] = v;
    }
    return next;
  }

  function remapNotesAfterDelete(notesObj, startIdx, endIdx) {
    const count = endIdx - startIdx;
    const next = {};
    for (const [k, v] of Object.entries(notesObj || {})) {
      const [rStr, cStr] = k.split(":");
      const r = parseInt(rStr, 10);
      const c = parseInt(cStr, 10);
      if (Number.isNaN(r) || Number.isNaN(c)) continue;
      if (r >= startIdx && r < endIdx) continue;
      next[`${r >= endIdx ? r - count : r}:${c}`] = v;
    }
    return next;
  }

  function remapNotesAfterMove(notesObj, startIdx, endIdx, destIdx) {
    const count = endIdx - startIdx;
    const adjDest = destIdx > startIdx ? destIdx - count : destIdx;
    const next = {};
    for (const [k, v] of Object.entries(notesObj || {})) {
      const [rStr, cStr] = k.split(":");
      const r = parseInt(rStr, 10);
      const c = parseInt(cStr, 10);
      if (Number.isNaN(r) || Number.isNaN(c)) continue;
      let newR = r;
      if (r >= startIdx && r < endIdx) {
        newR = adjDest + (r - startIdx);
      } else {
        let removed = r >= endIdx ? r - count : r;
        newR = removed >= adjDest ? removed + count : removed;
      }
      next[`${newR}:${c}`] = v;
    }
    return next;
  }

  const rawSheets = {
    spreadsheets: {
      async get(params = {}) {
        calls.push({ method: "spreadsheets.get", params: clone(params) });
        maybeFail("spreadsheets.get");
        const book = getBook(params.spreadsheetId);
        const rangeTabs = Array.isArray(params.ranges)
          ? params.ranges.map((r) => parseBookRange(book, r).tabName).filter(Boolean)
          : null;

        const includeGridData = Boolean(
          params.includeGridData ||
            (typeof params.fields === "string" && /\bdata\b/.test(params.fields))
        );
        const outSheets = book.sheets
          .filter((s) => !rangeTabs || rangeTabs.includes(s.properties.title))
          .map((s) => {
            const entry = {
              properties: clone(s.properties),
              rowGroups: clone(s.rowGroups),
            };
            if (includeGridData) {
              const matchedRanges = (params.ranges || [`${s.properties.title}`]).filter(
                (r) => parseBookRange(book, r, s.properties.title).tabName === s.properties.title
              );
              entry.data = matchedRanges.map((rStr) => {
                const parsed = parseBookRange(book, rStr, s.properties.title);
                const maxR =
                  parsed.endRow0 != null
                    ? Math.min(parsed.endRow0, s.properties.gridProperties.rowCount - 1)
                    : Math.max(s.values.length - 1, 0);
                const maxC =
                  parsed.endCol0 != null
                    ? parsed.endCol0
                    : Math.max(s.values.reduce((m, row) => Math.max(m, row.length), 0) - 1, 0);
                const rowData = [];
                for (let r = parsed.startRow0; r <= maxR; r++) {
                  const vals = [];
                  for (let c = parsed.startCol0; c <= maxC; c++) {
                    const v = s.values[r]?.[c];
                    const f = s.formulas[r]?.[c];
                    const note = s.notes?.[`${r}:${c}`];
                    const cellObj = {};
                    if (note) cellObj.note = note;
                    const fmt = s.formats?.[`${r}:${c}`];
                    if (fmt) {
                      cellObj.userEnteredFormat = clone(fmt);
                      if (fmt.numberFormat) {
                        cellObj.effectiveFormat = { numberFormat: clone(fmt.numberFormat) };
                      }
                    }
                    if (typeof f === "string" && f.startsWith("=")) {
                      cellObj.userEnteredValue = { formulaValue: f };
                    } else if (typeof v === "number") {
                      cellObj.userEnteredValue = { numberValue: v };
                    } else if (typeof v === "boolean") {
                      cellObj.userEnteredValue = { boolValue: v };
                    } else if (v !== "" && v !== undefined && v !== null) {
                      cellObj.userEnteredValue = { stringValue: String(v) };
                    }
                    if (v !== "" && v !== undefined && v !== null) {
                      cellObj.formattedValue = String(v);
                      if (typeof v === "number") cellObj.effectiveValue = { numberValue: v };
                      else if (typeof v === "boolean") cellObj.effectiveValue = { boolValue: v };
                      else cellObj.effectiveValue = { stringValue: String(v) };
                    }
                    vals.push(cellObj);
                  }
                  rowData.push({ values: vals });
                }
                return { startRow: parsed.startRow0, startColumn: parsed.startCol0, rowData };
              });
            }
            return entry;
          });

        return {
          status: 200,
          data: {
            spreadsheetId: book.spreadsheetId,
            properties: clone(book.properties),
            sheets: outSheets,
          },
        };
      },

      async batchUpdate(params = {}) {
        calls.push({ method: "spreadsheets.batchUpdate", params: clone(params) });
        maybeFail("spreadsheets.batchUpdate");
        const book = getBook(params.spreadsheetId);
        const body = params.requestBody || params.resource || {};
        const requests = Array.isArray(body.requests) ? body.requests : [];
        const replies = [];

        for (let i = 0; i < requests.length; i++) {
          const req = requests[i];
          if (req.insertDimension) {
            const { range } = req.insertDimension;
            const tab = findTabById(book, range.sheetId);
            if (!tab) throw new Error(`SheetId ${range.sheetId} not found`);
            if (range.dimension === "ROWS") {
              const count = range.endIndex - range.startIndex;
              ensureGridSize(tab, range.startIndex, tab.properties.gridProperties.columnCount);
              const blankRows = Array.from({ length: count }, () =>
                new Array(tab.properties.gridProperties.columnCount).fill("")
              );
              tab.values.splice(range.startIndex, 0, ...blankRows);
              tab.formulas.splice(range.startIndex, 0, ...blankRows.map((r) => [...r]));
              tab.notes = remapNotesAfterInsert(tab.notes, range.startIndex, count);
              tab.properties.gridProperties.rowCount += count;
            }
            replies.push({});
          } else if (req.deleteDimension) {
            const { range } = req.deleteDimension;
            const tab = findTabById(book, range.sheetId);
            if (!tab) throw new Error(`SheetId ${range.sheetId} not found`);
            if (range.dimension === "ROWS") {
              const count = range.endIndex - range.startIndex;
              tab.values.splice(range.startIndex, count);
              tab.formulas.splice(range.startIndex, count);
              tab.notes = remapNotesAfterDelete(tab.notes, range.startIndex, range.endIndex);
              tab.properties.gridProperties.rowCount = Math.max(
                1,
                tab.properties.gridProperties.rowCount - count
              );
            }
            replies.push({});
          } else if (req.moveDimension) {
            const { source, destinationIndex } = req.moveDimension;
            const tab = findTabById(book, source.sheetId);
            if (!tab) throw new Error(`SheetId ${source.sheetId} not found`);
            if (source.dimension === "ROWS") {
              const rowCount = tab.properties.gridProperties.rowCount;
              if (destinationIndex > rowCount) {
                throw new Error(
                  `Invalid requests[${i}].moveDimension: destination_index (${destinationIndex}) must be <= rowCount (${rowCount})`
                );
              }
              ensureGridSize(tab, Math.max(source.endIndex, destinationIndex), tab.properties.gridProperties.columnCount);
              const count = source.endIndex - source.startIndex;
              const movedVals = tab.values.splice(source.startIndex, count);
              const movedForms = tab.formulas.splice(source.startIndex, count);
              const adjDest = destinationIndex > source.startIndex ? destinationIndex - count : destinationIndex;
              tab.values.splice(adjDest, 0, ...movedVals);
              tab.formulas.splice(adjDest, 0, ...movedForms);
              tab.notes = remapNotesAfterMove(tab.notes, source.startIndex, source.endIndex, destinationIndex);
            }
            replies.push({});
          } else if (req.addDimensionGroup) {
            const { range } = req.addDimensionGroup;
            const tab = findTabById(book, range.sheetId);
            if (tab) {
              tab.rowGroups.push({ range: clone(range), depth: 1 });
            }
            replies.push({});
          } else if (req.deleteDimensionGroup) {
            const { range } = req.deleteDimensionGroup;
            const tab = findTabById(book, range.sheetId);
            if (tab) {
              tab.rowGroups = tab.rowGroups.filter(
                (g) => !(g.range.startIndex === range.startIndex && g.range.endIndex === range.endIndex)
              );
            }
            replies.push({});
          } else if (req.updateDimensionGroup) {
            const { dimensionGroup } = req.updateDimensionGroup;
            const tab = findTabById(book, dimensionGroup?.range?.sheetId);
            if (tab) {
              const existing = tab.rowGroups.find(
                (g) =>
                  g.range.startIndex === dimensionGroup.range.startIndex &&
                  g.range.endIndex === dimensionGroup.range.endIndex
              );
              if (existing) Object.assign(existing, clone(dimensionGroup));
            }
            replies.push({});
          } else if (req.updateDimensionProperties) {
            const { range, properties } = req.updateDimensionProperties;
            const tab = findTabById(book, range.sheetId);
            if (tab && range.dimension === "ROWS") {
              for (let r = range.startIndex; r < range.endIndex; r++) {
                if (properties?.hiddenByUser) tab.hiddenRows.add(r);
                else tab.hiddenRows.delete(r);
              }
            }
            replies.push({});
          } else if (req.updateCells) {
            const { range, rows = [] } = req.updateCells;
            const tab = findTabById(book, range?.sheetId);
            if (tab && range) {
              for (let ri = 0; ri < rows.length; ri++) {
                const r0 = (range.startRowIndex || 0) + ri;
                const cells = rows[ri]?.values || [];
                for (let ci = 0; ci < cells.length; ci++) {
                  const c0 = (range.startColumnIndex || 0) + ci;
                  if (Object.prototype.hasOwnProperty.call(cells[ci], "note")) {
                    if (cells[ci].note) tab.notes[`${r0}:${c0}`] = cells[ci].note;
                    else delete tab.notes[`${r0}:${c0}`];
                  }
                }
              }
            }
            replies.push({});
          } else if (req.updateSheetProperties) {
            const props = req.updateSheetProperties.properties || {};
            const tab = findTabById(book, props.sheetId);
            if (tab) {
              if (props.gridProperties?.rowCount != null) {
                tab.properties.gridProperties.rowCount = props.gridProperties.rowCount;
              }
              if (props.title) tab.properties.title = props.title;
            }
            replies.push({});
          } else if (req.repeatCell) {
            const { range, cell, fields } = req.repeatCell;
            const tab = findTabById(book, range?.sheetId);
            if (
              tab &&
              range &&
              cell?.userEnteredFormat?.numberFormat &&
              (!fields || fields.includes("numberFormat"))
            ) {
              const sR = Math.max(0, Number(range.startRowIndex || 0));
              const eR = Number(range.endRowIndex || sR);
              const sC = Math.max(0, Number(range.startColumnIndex || 0));
              const eC = Number(range.endColumnIndex || sC);
              if (!tab.formats || typeof tab.formats !== "object") tab.formats = {};
              for (let r = sR; r < eR; r++) {
                for (let c = sC; c < eC; c++) {
                  const key = `${r}:${c}`;
                  tab.formats[key] = {
                    ...(tab.formats[key] || {}),
                    numberFormat: clone(cell.userEnteredFormat.numberFormat),
                  };
                }
              }
            }
            replies.push({});
          } else {
            replies.push({});
          }
        }

        return { status: 200, data: { spreadsheetId: book.spreadsheetId, replies } };
      },

      values: {
        async get(params = {}) {
          calls.push({ method: "values.get", params: clone(params) });
          maybeFail("values.get");
          const book = getBook(params.spreadsheetId);
          const values = readRange(book, params.range, params.valueRenderOption);
          return { status: 200, data: { range: params.range, majorDimension: "ROWS", values } };
        },

        async batchGet(params = {}) {
          calls.push({ method: "values.batchGet", params: clone(params) });
          maybeFail("values.batchGet");
          const book = getBook(params.spreadsheetId);
          const ranges = Array.isArray(params.ranges) ? params.ranges : [];
          const valueRanges = ranges.map((range) => ({
            range,
            majorDimension: "ROWS",
            values: readRange(book, range, params.valueRenderOption),
          }));
          return { status: 200, data: { spreadsheetId: book.spreadsheetId, valueRanges } };
        },

        async update(params = {}) {
          calls.push({ method: "values.update", params: clone(params) });
          maybeFail("values.update");
          const book = getBook(params.spreadsheetId);
          const body = params.requestBody || params.resource || {};
          const inputOpt = params.valueInputOption || body.valueInputOption || "RAW";
          const res = writeRange(book, params.range, body.values || [], inputOpt);
          return { status: 200, data: { spreadsheetId: book.spreadsheetId, ...res } };
        },

        async batchUpdate(params = {}) {
          calls.push({ method: "values.batchUpdate", params: clone(params) });
          maybeFail("values.batchUpdate");
          const book = getBook(params.spreadsheetId);
          const body = params.requestBody || params.resource || {};
          const inputOpt = body.valueInputOption || params.valueInputOption || "RAW";
          const dataList = Array.isArray(body.data) ? body.data : [];
          const responses = dataList.map((item) => writeRange(book, item.range, item.values || [], inputOpt));
          return {
            status: 200,
            data: {
              spreadsheetId: book.spreadsheetId,
              totalUpdatedRows: responses.reduce((s, r) => s + r.updatedRows, 0),
              totalUpdatedCells: responses.reduce((s, r) => s + r.updatedCells, 0),
              responses,
            },
          };
        },

        async append(params = {}) {
          calls.push({ method: "values.append", params: clone(params) });
          maybeFail("values.append");
          const book = getBook(params.spreadsheetId);
          const parsed = parseA1Range(params.range, book.sheets[0]?.properties?.title);
          const tab = findTab(book, parsed.tabName);
          if (!tab) throw new Error(`Tab not found: ${parsed.tabName}`);
          const startRow0 = trimTrailingEmptyRows(tab.values).length;
          const body = params.requestBody || params.resource || {};
          const inputOpt = params.valueInputOption || body.valueInputOption || "RAW";
          const rows = Array.isArray(body.values) ? body.values : [];
          const targetRange = `${tab.properties.title}!${indexToColLetter(parsed.startCol0)}${startRow0 + 1}`;
          const res = writeRange(book, targetRange, rows, inputOpt);
          return { status: 200, data: { spreadsheetId: book.spreadsheetId, updates: res } };
        },

        async clear(params = {}) {
          calls.push({ method: "values.clear", params: clone(params) });
          maybeFail("values.clear");
          const book = getBook(params.spreadsheetId);
          clearRange(book, params.range);
          return { status: 200, data: { spreadsheetId: book.spreadsheetId, clearedRange: params.range } };
        },

        async batchClear(params = {}) {
          calls.push({ method: "values.batchClear", params: clone(params) });
          maybeFail("values.batchClear");
          const book = getBook(params.spreadsheetId);
          const body = params.requestBody || params.resource || {};
          const ranges = Array.isArray(body.ranges) ? body.ranges : [];
          for (const r of ranges) clearRange(book, r);
          return { status: 200, data: { spreadsheetId: book.spreadsheetId, clearedRanges: ranges } };
        },
      },
    },
    __getBook(id) {
      return books.get(id);
    },
    __setBook(id, spec) {
      initBook(id, spec);
    },
    __calls: calls,
    __failNext(rule) {
      failureQueue.push(rule);
    },
  };

  const rawDrive = {
    files: {
      async get({ fileId }) {
        calls.push({ method: "drive.files.get", fileId });
        return { data: { id: fileId, name: fileId, version: "1" } };
      },
      async list() {
        calls.push({ method: "drive.files.list" });
        return { data: { files: [] } };
      },
    },
    revisions: {
      async list({ fileId }) {
        calls.push({ method: "drive.revisions.list", fileId });
        return { data: { revisions: [{ id: "1" }] } };
      },
    },
  };

  return { rawSheets, rawDrive };
}

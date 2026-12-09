import { resetOfflineHarness } from "./helpers/offline-harness.mjs";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPureRelationalPhase9TenantFixture,
  makeSyntheticUuid,
} from "./fixtures/format-v2-snapshots.mjs";

const { invalidateSheetContextCache } = await import("../../services/masterEngineService.js");
const { invalidateClientRelationalFinancialsCache } = await import("../../services/relationalFinancialsService.js");
const { invalidateTenantKeyInfoCache } = await import("../../services/tenantKeyInfoService.js");
const { invalidateMasterEngineCache } = await import("../../services/masterEngineCore.js");
const { invalidateClientNativeMasterCompCache } = await import("../../services/nativeMasterComparisonService.js");
const { invalidateClientRelationalMasterCache } = await import("../../services/relationalMasterService.js");
const { memoryCache } = await import("../../services/cacheService.js");

const { parseOutgoingsNoteParts_ } = await import("../../services/workspacesShared.js");
const { handleGetOutgoings } = await import("../../services/workspacesOutgoingsService.js");
const {
  parseOutgoingsNotePartsLocal_,
  updateOutgoingNoteDirect,
} = await import("../../services/relationalWorkspaceInputsService.js");

function excelSerialUtc(year, month1, day = 1) {
  return Math.round((Date.UTC(year, month1 - 1, day) - Date.UTC(1899, 11, 30)) / 86400000);
}

function buildCanonicalOutgoingsHeaderRow0() {
  const row0 = { "0": "Category", "1": "VAT", "2": "Inv", "3": "Pay", "4": "Del%", "5": "COGS" };
  for (let m = 0; m < 36; m++) {
    const col = m < 12 ? 6 + m : m < 24 ? 21 + (m - 12) : 36 + (m - 24);
    row0[String(col)] = excelSerialUtc(2025, 2 + m, 1);
  }
  return row0;
}

function makeMockSpreadsheetEnv({ outgoingsValues = {}, outgoingsFormulas = {}, outgoingsNotes = {}, outgNotesValues = {} } = {}) {
  const rpcCounts = { total: 0, byMethod: {} };
  const bump = (name) => {
    rpcCounts.total++;
    rpcCounts.byMethod[name] = (rpcCounts.byMethod[name] || 0) + 1;
  };

  const makeStore = (init) => {
    const map = new Map();
    for (const [k, v] of Object.entries(init)) map.set(k, v);
    return map;
  };

  const outV = makeStore(outgoingsValues);
  const outF = makeStore(outgoingsFormulas);
  const outN = makeStore(outgoingsNotes);
  const onV = makeStore(outgNotesValues);

  const makeSheet = (sheetName, valMap, formMap, noteMap) => {
    const sheetObj = {
      getName: () => sheetName,
      getParent: () => ssObj,
      getRange(rowOrA1, col, numRows = 1, numCols = 1) {
        let r1 = rowOrA1;
        let c1 = col;
        let nr = numRows;
        let nc = numCols;
        if (typeof rowOrA1 === "string") {
          const m = /^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/i.exec(rowOrA1.trim());
          const colToN = (s) => s.toUpperCase().split("").reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0);
          c1 = colToN(m[1]);
          r1 = parseInt(m[2], 10);
          if (m[3] && m[4]) {
            nc = colToN(m[3]) - c1 + 1;
            nr = parseInt(m[4], 10) - r1 + 1;
          } else {
            nr = 1;
            nc = 1;
          }
        }
        return {
          getSheet: () => sheetObj,
          getRow: () => r1,
          getColumn: () => c1,
          getNumRows: () => nr,
          getNumColumns: () => nc,
          getValue: () => {
            bump(`${sheetName}.getValue`);
            const v = valMap.get(`${r1}:${c1}`);
            return v === undefined ? "" : v;
          },
          getValues: () => {
            bump(`${sheetName}.getValues`);
            const out = [];
            for (let r = 0; r < nr; r++) {
              const rowArr = [];
              for (let c = 0; c < nc; c++) {
                const v = valMap.get(`${r1 + r}:${c1 + c}`);
                rowArr.push(v === undefined ? "" : v);
              }
              out.push(rowArr);
            }
            return out;
          },
          getFormula: () => {
            bump(`${sheetName}.getFormula`);
            return formMap.get(`${r1}:${c1}`) || "";
          },
          getFormulas: () => {
            bump(`${sheetName}.getFormulas`);
            const out = [];
            for (let r = 0; r < nr; r++) {
              const rowArr = [];
              for (let c = 0; c < nc; c++) {
                rowArr.push(formMap.get(`${r1 + r}:${c1 + c}`) || "");
              }
              out.push(rowArr);
            }
            return out;
          },
          getNote: () => {
            bump(`${sheetName}.getNote`);
            return noteMap.get(`${r1}:${c1}`) || "";
          },
          getNotes: () => {
            bump(`${sheetName}.getNotes`);
            const out = [];
            for (let r = 0; r < nr; r++) {
              const rowArr = [];
              for (let c = 0; c < nc; c++) {
                rowArr.push(noteMap.get(`${r1 + r}:${c1 + c}`) || "");
              }
              out.push(rowArr);
            }
            return out;
          },
          setValue: (v) => {
            bump(`${sheetName}.setValue`);
            valMap.set(`${r1}:${c1}`, v);
          },
          setValues: (matrix) => {
            bump(`${sheetName}.setValues`);
            for (let r = 0; r < matrix.length; r++) {
              for (let c = 0; c < matrix[r].length; c++) {
                valMap.set(`${r1 + r}:${c1 + c}`, matrix[r][c]);
              }
            }
          },
          setNote: (n) => {
            bump(`${sheetName}.setNote`);
            if (!n) noteMap.delete(`${r1}:${c1}`);
            else noteMap.set(`${r1}:${c1}`, n);
          },
          setNotes: (matrix) => {
            bump(`${sheetName}.setNotes`);
            for (let r = 0; r < matrix.length; r++) {
              for (let c = 0; c < matrix[r].length; c++) {
                const n = matrix[r][c];
                if (!n) noteMap.delete(`${r1 + r}:${c1 + c}`);
                else noteMap.set(`${r1 + r}:${c1 + c}`, n);
              }
            }
          },
          clearNote: () => {
            bump(`${sheetName}.clearNote`);
            noteMap.delete(`${r1}:${c1}`);
          },
          setNumberFormat: () => {
            bump(`${sheetName}.setNumberFormat`);
          },
        };
      },
    };
    return sheetObj;
  };

  const outgoingsSheet = makeSheet("Outgoings", outV, outF, outN);
  const outgNotesSheet = makeSheet("OutgNotes", onV, new Map(), new Map());
  const ssObj = {
    getSheetByName: (name) => {
      if (name === "Outgoings") return outgoingsSheet;
      if (name === "OutgNotes") return outgNotesSheet;
      return null;
    },
  };

  const codePath = path.resolve(process.cwd(), "../client-GAS-scripts/Code.gs");
  const src = fs.readFileSync(codePath, "utf8");
  const context = vm.createContext({
    SpreadsheetApp: {
      flush: () => bump("SpreadsheetApp.flush"),
      getActiveSpreadsheet: () => ssObj,
      getUi: () => ({ createMenu: () => ({ addItem: () => ({ addToUi: () => {} }), addToUi: () => {} }) }),
    },
    console,
    Date,
    Math,
    String,
    Number,
    Array,
    RegExp,
    parseFloat,
    parseInt,
    isNaN,
  });
  vm.runInContext(src, context, { filename: "Code.gs" });

  return {
    context,
    outgoingsSheet,
    outV,
    outF,
    outN,
    onV,
    rpcCounts,
    resetRpcCounts: () => {
      rpcCounts.total = 0;
      rpcCounts.byMethod = {};
    },
  };
}

test("Cat54.1 (Code.gs onEdit batching): multi-cell paste AL21:AV21 creates notes on all 11 cells in <= 15 RPCs and mirrors OutgNotes", () => {
  const monthNames = ["Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec", "Jan"];
  const outgoingsValues = {
    "21:1": "TOTAL EMMERL EXPENSES",
    "21:2": "No",
    "21:3": "Curr",
    "21:4": "Curr",
    "111:3": "Curr",
    "111:4": "Curr",
  };
  const outgoingsFormulas = {};
  const outgoingsNotes = {};
  for (let i = 0; i < 12; i++) {
    const col = 37 + i; // AK=37 .. AV=48
    const yr = i === 11 ? 2028 : 2027;
    const mIdx = i === 11 ? 0 : i + 1;
    outgoingsValues[`1:${col}`] = new Date(yr, mIdx, 1);
    outgoingsValues[`21:${col}`] = 16200;
    outgoingsFormulas[`21:${col}`] = "=23200-6500-500";
    outgoingsValues[`111:${col}`] = 0;
    outgoingsFormulas[`111:${col}`] = "=0";
    if (i > 0) {
      outgoingsNotes[`21:${col}`] = `{App ID: PLACE-EXP-Feb-27-TOTAL-6100}{Amt: 16200.00}{Status: }{Rec date: 5-Feb-27}{Pay date: 28-Feb-27}{Description: Placeholder Entry - TOTAL EMMERL EXPENSES}`;
    }
  }

  const env = makeMockSpreadsheetEnv({ outgoingsValues, outgoingsFormulas, outgoingsNotes });
  const pasteRange = env.outgoingsSheet.getRange(21, 38, 1, 11); // AL21:AV21
  env.resetRpcCounts();

  env.context.onEdit({ range: pasteRange });

  assert.ok(env.rpcCounts.total <= 15, `Expected <= 15 RPC calls for 11-cell paste, got ${env.rpcCounts.total}: ${JSON.stringify(env.rpcCounts.byMethod)}`);
  assert.equal(env.rpcCounts.byMethod["Outgoings.setValue"] || 0, 0, "Formula cells must not be overwritten with setValue");

  for (let i = 1; i < 12; i++) {
    const col = 37 + i;
    const expectedTag = `${monthNames[i]}-${i === 11 ? "28" : "27"}`;
    const note = env.outN.get(`21:${col}`) || "";
    assert.ok(note.includes(`PLACE-EXP-${expectedTag}-TOTAL-`), `Cell col ${col} expected fresh ${expectedTag} ID, got ${note}`);
    assert.ok(note.includes("{Amt: 16200.00}"), `Cell col ${col} expected Amt 16200.00, got ${note}`);
    assert.equal(env.onV.get(`21:${col}`), note, `OutgNotes col ${col} must mirror Outgoings note`);
  }
});

test("Cat54.2 (Code.gs edge cases): preserves trailing & leading human text, protects real bills, guards errors/collapsed formulas, and updates Row 111/112", () => {
  const outgoingsValues = {
    "1:37": new Date(2027, 1, 1),
    "1:38": new Date(2027, 2, 1),
    "1:39": new Date(2027, 3, 1),
    "1:40": new Date(2027, 4, 1),
    "21:1": "TOTAL EMMERL EXPENSES",
    "21:2": "No",
    "21:3": "Curr",
    "21:4": "Curr",
    "21:37": 16200, // trailing human text below block
    "21:38": 100,   // real bill underflow snap (real=500 -> snap to 500)
    "21:39": "#REF!", // formula error token -> must keep note
    "21:40": "",      // collapsed formula cell -> must keep note
    "111:3": "Curr",
    "111:4": "Curr",
    "111:37": 1500,
    "111:38": 0,
    "111:39": 0,
    "111:40": 0,
    "112:38": "ZERO",
  };
  const outgoingsFormulas = {
    "21:37": "=23200-6500-500",
    "21:40": "=SUM(A1:A2)",
    "111:37": "=1500",
    "111:38": '=IF(AL112="ZERO",0,900)',
  };
  const outgoingsNotes = {
    "21:37": "{App ID: PLACE-EXP-Feb-27-TOTAL-6100}{Amt: 16700.00}{Status: }{Rec date: 5-Feb-27}{Pay date: 28-Feb-27}{Description: Placeholder Entry - TOTAL EMMERL EXPENSES}\n\nReduced by £6.5k for Angela",
    "21:38": "Top audit line\n\n{App ID: xero-bill-500}{Amt: 500.00}{Status: Paid}{Rec date: 5-Mar-27}{Pay date: 28-Mar-27}{Description: Real Bill}\n\n{App ID: PLACE-EXP-Mar-27-TOTAL-1111}{Amt: 200.00}{Status: }{Rec date: 5-Mar-27}{Pay date: 28-Mar-27}{Description: Old placeholder}",
    "21:39": "{App ID: PLACE-EXP-Apr-27-TOTAL-2222}{Amt: 400.00}{Status: }{Rec date: 5-Apr-27}{Pay date: 28-Apr-27}{Description: Keep on error}",
    "21:40": "{App ID: PLACE-EXP-May-27-TOTAL-3333}{Amt: 400.00}{Status: }{Rec date: 5-May-27}{Pay date: 28-May-27}{Description: Keep on collapsed formula}",
    "111:38": "{App ID: PLACE-EXP-Mar-27-Makin-9999}{Amt: 900.00}{Status: }{Rec date: 5-Mar-27}{Pay date: 28-Mar-27}{Description: Placeholder Entry - Making up CoS}",
  };

  const env = makeMockSpreadsheetEnv({ outgoingsValues, outgoingsFormulas, outgoingsNotes });
  env.context.onEdit({ range: env.outgoingsSheet.getRange(21, 37, 1, 4) });

  const akNote = env.outN.get("21:37") || "";
  assert.ok(akNote.includes("{Amt: 16200.00}"), "AK21 placeholder updated to 16200.00");
  assert.ok(akNote.includes("Reduced by £6.5k for Angela"), "Trailing human comment preserved");

  assert.equal(env.outV.get("21:38"), 500, "Underflow below real bill snapped back to 500");
  const alNote = env.outN.get("21:38") || "";
  assert.ok(alNote.includes("Top audit line"), "Leading human text preserved");
  assert.ok(alNote.includes("xero-bill-500"), "Real bill preserved");
  assert.ok(!alNote.includes("PLACE-EXP-Mar-27-TOTAL-1111"), "Excess placeholder cleared on snap");

  assert.ok((env.outN.get("21:39") || "").includes("Keep on error"), "#REF! cell note preserved");
  assert.ok((env.outN.get("21:40") || "").includes("Keep on collapsed formula"), "Collapsed formula note preserved");

  const r111Ak = env.outN.get("111:37") || "";
  assert.ok(r111Ak.includes("PLACE-EXP-Feb-27-Makin-") && r111Ak.includes("{Amt: 1500.00}"), "Row 111 note created for AK111");
  assert.equal(env.outV.get("111:37"), 1500, "Row 111 value untouched");

  // Row 112 ZERO override clears Row 111 placeholder note
  env.context.onEdit({ range: env.outgoingsSheet.getRange(112, 38, 1, 1) });
  assert.equal(env.outN.get("111:38") || "", "", "Row 112 ZERO clears Row 111 placeholder note");

  // Direct Row 111 edit mirrors new Row 111 note directly into OutgNotes
  env.outV.set("111:39", 2100);
  env.outF.set("111:39", "=2100");
  env.context.onEdit({ range: env.outgoingsSheet.getRange(111, 39, 1, 1) });
  const r111Am = env.outN.get("111:39") || "";
  assert.ok(r111Am.includes("PLACE-EXP-Apr-27-Makin-") && r111Am.includes("{Amt: 2100.00}"), "Direct Row 111 edit creates note");
  assert.equal(env.onV.get("111:39"), r111Am, "Direct Row 111 edit mirrors note to OutgNotes");

  // OutgNotes formula-prefix sanitization
  env.outV.set("21:37", 16200);
  env.outN.set("21:37", "=HYPERLINK(\"http://evil\")\n\n{App ID: PLACE-EXP-Feb-27-TOTAL-6100}{Amt: 16200.00}{Status: }{Rec date: 5-Feb-27}{Pay date: 28-Feb-27}{Description: Placeholder Entry - TOTAL EMMERL EXPENSES}");
  env.context.onEdit({ range: env.outgoingsSheet.getRange(21, 37, 1, 1) });
  assert.ok(String(env.onV.get("21:37") || "").startsWith("'="), "OutgNotes prefixes leading '=' with apostrophe");
});

test("Cat54.3 (Backend parsers & pure-relational Outgoings): trailing text parsed, contractorsMethod & numericValue exposed, formula preserved on matching total", async () => {
  const trailingSample = "{App ID: PLACE-EXP-Feb-27-TOTAL-6100}{Amt: 16700.00}{Status: }{Rec date: 5-Feb-27}{Pay date: 28-Feb-27}{Description: Placeholder Entry - TOTAL EMMERL EXPENSES}\n\nReduced by £6.5k for Angela";
  const parsedShared = parseOutgoingsNoteParts_(trailingSample);
  const parsedLocal = parseOutgoingsNotePartsLocal_(trailingSample);
  assert.equal(parsedShared.topNote, "Reduced by £6.5k for Angela");
  assert.equal(parsedLocal.topNote, "Reduced by £6.5k for Angela");
  assert.equal(parsedShared.blocks.length, 1);
  assert.equal(parsedLocal.blocks.length, 1);

  invalidateSheetContextCache();
  invalidateClientRelationalFinancialsCache();
  invalidateTenantKeyInfoCache();
  invalidateMasterEngineCache();
  invalidateClientNativeMasterCompCache();
  invalidateClientRelationalMasterCache();
  if (typeof memoryCache?.clear === "function") memoryCache.clear();

  const fixture = buildPureRelationalPhase9TenantFixture({ includeTabHeaders: false });
  fixture.tables.tenant_key_info[0].cashflow_contractors_method = "Cell values";
  fixture.tables.pulse_nb_to_find[0].outgoings_rollups = {
    rowCount: 305,
    rows: { "0": buildCanonicalOutgoingsHeaderRow0() },
  };
  const contrId = makeSyntheticUuid(54001);
  fixture.tables.pulse_outgoing_items.push({
    id: contrId,
    client_id: fixture.clientId,
    client_name: fixture.clientName,
    section: "contractor",
    sort_order: 21,
    sheet_row_num: 21,
    name: "TOTAL EMMERL EXPENSES",
    vat_applicable: "No",
    invoice_timing: "Curr",
    payment_timing: "Curr",
    delivery_pct: 1,
    is_hidden: false,
    is_system_row: false,
    monthly_amounts: { "6": 11079.52, "36": 16200 },
    monthly_ym_amounts: { "2025-02": 11079.52, "2027-08": 16200 },
    fy_totals: {},
    raw_scalars: { "0": "TOTAL EMMERL EXPENSES", "1": "No", "2": "Curr", "3": "Curr", "4": "100%" },
    custom_formulas: { "36": "=23200-6500-500" },
    cell_notes: {
      "36": "{App ID: PLACE-EXP-Feb-27-TOTAL-6100}{Amt: 16700.00}{Status: }{Rec date: 5-Feb-27}{Pay date: 28-Feb-27}{Description: Placeholder Entry - TOTAL EMMERL EXPENSES}",
    },
    field_formulas: { "2027-08": "=23200-6500-500" },
    field_notes: {},
  });

  const { rawSheets, supabase } = resetOfflineHarness({
    supabaseSeed: fixture.tables,
    supabaseOptions: { strictSchema: true },
    sheetsOptions: { emulateUserEnteredCoercion: true },
  });
  rawSheets.__failNext({ method: "*", error: new Error("FATAL: Sheets called during Cat54.3") });

  const resObj = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await handleGetOutgoings({ body: { clientSheetId: fixture.clientSheetId, bypassCache: true } }, resObj, rawSheets);

  assert.equal(resObj.statusCode, 200);
  assert.equal(resObj.body.contractorsMethod, "Cell values");
  assert.equal(resObj.body.isNotesMode, false);

  const row21 = resObj.body.contractors.find((c) => c.sheetRow === 21);
  assert.ok(row21, "Row 21 returned");
  assert.equal(row21.cells.G.value, "£11,080", "Formatted value preserves rounded display");
  assert.equal(row21.cells.G.numericValue, 11079.52, "numericValue preserves exact pence");
  assert.deepEqual(row21.cells.G.blocks, [], "Value-only cell has empty blocks");

  // Note-only update on value-only cell G21 (blocks: undefined) must preserve monthly_amounts["6"] = 11079.52
  await updateOutgoingNoteDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    sheetRow: 21,
    colLetter: "G",
    blocks: undefined,
    topNote: "Value-only comment",
    isAdmin: true,
  });
  let afterNoteOnly = supabase.__getRows("pulse_outgoing_items").find((it) => it.id === contrId);
  assert.equal(afterNoteOnly.monthly_amounts["6"], 11079.52, "Note-only save must preserve value-only cell amount");
  assert.equal(afterNoteOnly.cell_notes["6"], "Value-only comment");

  // Reconciling AK21 note from 16700 -> 16200 (matching existing evaluated formula value 16200) must preserve custom_formulas["36"]
  await updateOutgoingNoteDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    sheetRow: 21,
    colLetter: "AK",
    blocks: [{
      appId: "PLACE-EXP-Feb-27-TOTAL-6100",
      amount: 16200,
      status: "",
      recDate: "5-Feb-27",
      payDate: "28-Feb-27",
      description: "Placeholder Entry - TOTAL EMMERL EXPENSES",
    }],
    topNote: "Reduced by £6.5k for Angela",
    isAdmin: true,
  });
  const afterReconcile = supabase.__getRows("pulse_outgoing_items").find((it) => it.id === contrId);
  assert.equal(afterReconcile.custom_formulas["36"], "=23200-6500-500", "Matching cellTotal preserves existing formula");

  // Changing AK21 to a different amount (15000) overwrites the formula with 15000
  await updateOutgoingNoteDirect({
    clientSheetId: fixture.clientSheetId,
    clientName: fixture.clientName,
    sheetRow: 21,
    colLetter: "AK",
    blocks: [{
      appId: "PLACE-EXP-Feb-27-TOTAL-6100",
      amount: 15000,
      status: "",
      recDate: "5-Feb-27",
      payDate: "28-Feb-27",
      description: "Placeholder Entry - TOTAL EMMERL EXPENSES",
    }],
    topNote: "Changed amount",
    isAdmin: true,
  });
  const afterChange = supabase.__getRows("pulse_outgoing_items").find((it) => it.id === contrId);
  assert.equal(afterChange.custom_formulas["36"], undefined, "Changed cellTotal replaces old formula");
  assert.equal(afterChange.monthly_amounts["36"], 15000);
});

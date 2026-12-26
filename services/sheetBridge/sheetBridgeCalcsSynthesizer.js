/**
 * ============================================================================
 * PULSE STAGE 9C-1: PURE-RELATIONAL `ConfCalcs` / `PipeCalcs` / `Monthly`
 *                   & `Outgoings!R111` IN-MEMORY SYNTHESIZER
 * ============================================================================
 * Eliminates runtime dependence on retired `pulse_client_tab_blueprints` rows
 * for `ConfCalcs`, `PipeCalcs`, `Monthly`, and in-memory automator `Outgoings`
 * Row 111 ("Making up CoS") refreshes; provides focused synthesis helpers for
 * `sheetBridgeInboundCommitter.js`, `mgmtRepEngine.js`, and `eomRevenueCheckService.js`.
 *
 * Strictly zero Google Sheets API calls and zero blueprint DB queries.
 * ============================================================================
 */

import {
  NO_END_DATE_SERIAL,
  computeParentJobDatesAndMonths_,
  daysInUtcMonth,
  edateSerial,
  eomonthSerial,
  excelSerialToYmd,
  getLondonTodaySerial_,
  isYes_,
  monthStartSerial,
  normalizeLikelihoodPct_,
  normalizePlCode_,
  parseDateToExcelSerial,
  roundHalfAway_,
  toNum_,
} from "../calcEngine/jobVectors.js";
import { computeFyCalendar } from "../tenantKeyInfoService.js";
import { colIdxForMonth36 } from "../calcEngine/outgoingsCalc.js";

if (typeof window !== "undefined") {
  throw new Error("sheetBridge/sheetBridgeCalcsSynthesizer.js is server-only and must not be imported in client code.");
}

const DERIVED_COMMON_HEADERS = Object.freeze({
  144: "Revenue",
  145: "Income",
  146: "Start month",
  147: "End month",
  148: "Months",
  149: "Revenue pm",
  150: "Income pm",
  151: "Output VAT pm",
  152: "3P costs pm",
  174: "Invoice 1 payment date",
  175: "Invoice 1 payment month start date",
  176: "Invoice 1 payment month end date",
  178: "Invoice 2 payment date",
  179: "Invoice 2 payment month start date",
  180: "Invoice 2 payment month end date",
  182: "Invoice 3 payment date",
  183: "Invoice 3 payment month start date",
  184: "Invoice 3 payment month end date",
  187: "Invoice 1 sent month start date",
  188: "Invoice 1 sent month end date",
  190: "Invoice 2 sent month start date",
  191: "Invoice 2 sent month end date",
  193: "Invoice 3 sent month start date",
  194: "Invoice 3 sent month end date",
  198: "3P inv 1 received month start date",
  199: "3P inv 1 received month end date",
  200: "3P inv 1 payment date",
  201: "3P inv 1 payment month start date",
  202: "3P inv 1 payment month end date",
  205: "3P inv 2 received month start date",
  206: "3P inv 2 received month end date",
  207: "3P inv 2 payment date",
  208: "3P inv 2 payment month start date",
  209: "3P inv 2 payment month end date",
  212: "3P inv 3 received month start date",
  213: "3P inv 3 received month end date",
  214: "3P inv 3 payment date",
  215: "3P inv 3 payment month start date",
  216: "3P inv 3 payment month end date",
  228: "PL",
  229: "PL1 Income pm - retainer",
  230: "PL1 Income pm - project",
  231: "PL1 Revenue pm - retainer",
  232: "PL1 Revenue pm - project",
  233: "PL2 Income pm - retainer",
  234: "PL2 Income pm - project",
  235: "PL2 Revenue pm - retainer",
  236: "PL2 Revenue pm - project",
  237: "PL3 Income pm - retainer",
  238: "PL3 Income pm - project",
  239: "PL3 Revenue pm - retainer",
  240: "PL3 Revenue pm - project",
  241: "PL4 Income pm - retainer",
  242: "PL4 Income pm - project",
  243: "PL4 Revenue pm - retainer",
  244: "PL4 Revenue pm - project",
  253: "Has Split",
  254: "Total Days",
  255: "Daily Rev",
  256: "Daily Income",
  257: "Orig Active Months",
  258: "Orig Base Rev",
  259: "Orig Base Income",
  260: "Total Flat Months",
  261: "Flat Base Rev",
  262: "Flat Base Income",
});

function buildDerivedHeaderRow_(sourceHeader = [], isPipeline = false, fallbackHeader = null) {
  const row = new Array(263).fill("");
  const srcHdr = Array.isArray(sourceHeader) && sourceHeader.length > 0
    ? sourceHeader
    : Array.isArray(fallbackHeader)
      ? fallbackHeader
      : [];
  for (let c = 0; c <= 107; c++) {
    row[c] = srcHdr[c] ?? "";
  }
  if (!row[0]) row[0] = "Client";
  if (!row[1]) row[1] = "Job name";
  if (!row[2]) row[2] = "Project code";
  if (!row[3]) row[3] = isPipeline ? "Date originally added to pipeline" : "Date conf";
  if (!row[4]) row[4] = "Lead src";
  if (!row[32]) row[32] = "Revenue (Proj total / Ongoing pm) - excl VAT";
  if (!row[33]) row[33] = "Direct costs (Proj total / Ongoing pm) - excl VAT";
  if (!row[34]) row[34] = "VAT?";
  if (!row[35]) row[35] = "Project / retainer";
  if (!row[36]) row[36] = "Prod. line";
  if (!row[37]) row[37] = "Start date";
  if (!row[38]) row[38] = "End date";
  if (isPipeline && !row[39]) row[39] = "% likel.";
  if (isPipeline && !row[107]) row[107] = "Copied to confirmed tab?";

  for (const [idxStr, label] of Object.entries(DERIVED_COMMON_HEADERS)) {
    row[Number(idxStr)] = label;
  }

  row[153] = isPipeline ? "Input VAT" : "Input VAT pm";
  if (isPipeline) {
    row[155] = "Invoice 1 amount (incl VAT if appr)";
    row[156] = "Invoice 1 payment date";
    row[157] = "Invoice 2 amount (incl VAT if appr)";
    row[158] = "Invoice 2 payment date";
    row[159] = "Invoice 3 amount (incl VAT if appr)";
    row[160] = "Invoice 3 payment date";
    row[162] = "Total revenue @ %";
    row[163] = "Total income @ %";
    row[164] = "Start month";
    row[165] = "End month";
    row[166] = "Months";
    row[167] = "Revenue pm @ %";
    row[168] = "Income pm @ %";
    row[169] = "Output VAT pm @ %";
    row[170] = "3P costs pm @ %";
    row[171] = "Input VAT pm @ %";
  }

  const pctSuffix = isPipeline ? " @ %" : "";
  row[173] = `Invoice 1 amount (incl VAT if appr)${pctSuffix}`;
  row[177] = `Invoice 2 amount (incl VAT if appr)${pctSuffix}`;
  row[181] = `Invoice 3 amount (incl VAT if appr)${pctSuffix}`;
  row[186] = `Invoice 1 VAT amount${pctSuffix}`;
  row[189] = `Invoice 2 VAT amount${pctSuffix}`;
  row[192] = `Invoice 3 VAT amount${pctSuffix}`;
  row[196] = `3P inv 1 amount (incl VAT if appr)${pctSuffix}`;
  row[197] = `3P inv 1 VAT amount${pctSuffix}`;
  row[203] = `3P inv 2 amount (incl VAT if appr)${pctSuffix}`;
  row[204] = `3P inv 2 VAT amount${pctSuffix}`;
  row[210] = `3P inv 3 amount (incl VAT if appr)${pctSuffix}`;
  row[211] = `3P inv 3 VAT amount${pctSuffix}`;

  row[218] = isPipeline ? "Date added - start of month" : "Date confirmed - start of month";
  row[219] = isPipeline ? "Date added - end of month" : "Date confirmed - end of month";
  row[220] = isPipeline ? "Income - amount added" : "Income - total amount confirmed";
  row[221] = isPipeline ? "Revenue - amount confirmed" : "Revenue - total amount confirmed";

  const pmPctSuffix = isPipeline ? " - @%" : "";
  row[223] = `Income pm - retainer${pmPctSuffix}`;
  row[224] = `Income pm - project${pmPctSuffix}`;
  row[225] = `Revenue pm - retainer${pmPctSuffix}`;
  row[226] = `Revenue pm - project${pmPctSuffix}`;

  return row;
}

function parseRawOrExcelSerial_(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  return parseDateToExcelSerial(raw);
}

function findLastActiveRow_(grid = [], maxCol = 107) {
  for (let r = (grid?.length || 0) - 1; r >= 1; r--) {
    const row = grid[r];
    if (!Array.isArray(row)) continue;
    const limit = Math.min(row.length, maxCol + 1);
    for (let c = 0; c < limit; c++) {
      const v = row[c];
      if (v !== "" && v !== null && v !== undefined) {
        return r;
      }
    }
  }
  return 0;
}

/**
 * Synthesizes a verbatim `ConfCalcs` or `PipeCalcs` 2D grid (`0..262`) from a
 * live `Confirmed` or `Pipeline` `valuesGrid` + typed `tenantKeyInfo`.
 */
export function synthesizeJobCalcsGrid({
  tabName = "ConfCalcs",
  sourceValuesGrid = [],
  tenantKeyInfo = /** @type {any} */ ({}),
  asOfDate = null,
  fallbackHeaderRow = null,
} = {}) {
  const isPipeline = String(tabName || "ConfCalcs").toLowerCase().includes("pipe");
  const todaySerial = asOfDate !== null && asOfDate !== undefined
    ? parseDateToExcelSerial(asOfDate)
    : getLondonTodaySerial_();

  const vatRate = toNum_(tenantKeyInfo.vat_rate, 0.2);
  const noEndDateRetainerMonths = Math.max(
    1,
    Math.trunc(
      toNum_(
        tenantKeyInfo.no_end_date_retainer_months ?? tenantKeyInfo.date_adjustment_rules?.noEndDateRetainerMonths,
        18
      )
    )
  );
  const dateRules = tenantKeyInfo.date_adjustment_rules || {};

  const lastRow = findLastActiveRow_(sourceValuesGrid, 107);
  const out = new Array(lastRow + 1);
  out[0] = buildDerivedHeaderRow_(sourceValuesGrid?.[0] || [], isPipeline, fallbackHeaderRow);

  const lastRetainerParentByKey = new Map();
  const firstRetainerPlByKey = new Map();
  for (let r0 = 1; r0 <= lastRow; r0++) {
    const src = Array.isArray(sourceValuesGrid?.[r0]) ? sourceValuesGrid[r0] : [];
    const jt = String(src[35] ?? "").trim().toLowerCase();
    if (jt === "retainer") {
      const k = `${String(src[0] ?? "").trim().toLowerCase()}|${String(src[1] ?? "").trim().toLowerCase()}`;
      if (!firstRetainerPlByKey.has(k)) {
        firstRetainerPlByKey.set(k, String(src[36] ?? "").trim());
      }
    }
  }

  for (let r0 = 1; r0 <= lastRow; r0++) {
    const src = Array.isArray(sourceValuesGrid?.[r0]) ? sourceValuesGrid[r0] : [];
    const row = new Array(263).fill("");
    for (let c = 0; c <= 107; c++) {
      if (src[c] !== undefined && src[c] !== null) {
        row[c] = src[c];
      }
    }

    const clientVal = String(src[0] ?? "").trim();
    const jobVal = String(src[1] ?? "").trim();
    const custJobKey = `${clientVal.toLowerCase()}|${jobVal.toLowerCase()}`;
    const jobType = String(src[35] ?? "").trim(); // AJ
    const jtLower = jobType.toLowerCase();
    const isProject = jtLower === "project";
    const isRetainer = jtLower === "retainer";

    const revenue = toNum_(src[32], 0); // AG
    const directCosts = toNum_(src[33], 0); // AH
    const aiYes = isYes_(src[34]); // AI
    const eoRev = src[32] === "" || src[32] === null || src[32] === undefined ? "" : revenue;
    const epInc = revenue - directCosts;

    const alRaw = parseRawOrExcelSerial_(src[37]); // AL (preserve fractional float for Total Days arithmetic)
    const amRaw = parseRawOrExcelSerial_(src[38]); // AM
    const alSerial = parseDateToExcelSerial(src[37]); // AL integer day
    const amSerial = parseDateToExcelSerial(src[38]); // AM integer day
    const dSerial = parseDateToExcelSerial(src[3]); // D
    const likelihoodPct = normalizeLikelihoodPct_(src[39], isPipeline ? "pipeline" : "confirmed"); // AN
    const ddCopied = isPipeline && isYes_(src[107]); // DD
    const activeMult = isPipeline ? (ddCopied ? 0 : 1) : 1;
    const pipeMult = isPipeline ? likelihoodPct * activeMult : 1;

    /** @type {any} */
    let eqSerial = "";
    /** @type {any} */
    let erSerial = "";
    /** @type {any} */
    let esMonths = 0;
    /** @type {any} */
    let etRevPm = "";
    /** @type {any} */
    let euIncPm = 0;
    let ewCostPm = 0;

    if (jobType !== "") {
      const parentDates = computeParentJobDatesAndMonths_({
        jobType,
        alSerial,
        amSerial,
        likelihoodPct,
        copiedToConfirmed: ddCopied,
        dateRules,
        isPipeline,
        todaySerial,
      });
      eqSerial = parentDates.eqSerial !== null ? parentDates.eqSerial : "";
      erSerial = parentDates.erSerial !== null ? parentDates.erSerial : "";
      esMonths = parentDates.esMonths || 0;

      if (isProject) {
        if (isPipeline) {
          etRevPm = esMonths > 0 ? revenue / esMonths : "";
          euIncPm = esMonths > 0 ? epInc / esMonths : "";
        } else {
          etRevPm = esMonths > 0 ? revenue / esMonths : 0;
          euIncPm = esMonths > 0 ? epInc / esMonths : 0;
        }
      } else {
        etRevPm = eoRev;
        euIncPm = epInc;
      }
      ewCostPm = (typeof etRevPm === "number" ? etRevPm : 0) - (typeof euIncPm === "number" ? euIncPm : 0);

      if (!isPipeline && isRetainer && clientVal && jobVal) {
        lastRetainerParentByKey.set(custJobKey, {
          eqSerial: typeof eqSerial === "number" ? eqSerial : null,
          revenue,
          ak: String(src[36] ?? "").trim(),
          cumApNet: 0,
        });
      }
    } else if (!isPipeline) {
      // Confirmed blank/child row (`AJ === ""`): sum net fee across all 3 slots (AP/AU, AW/BB, BD/BI)
      const s1 = toNum_(src[41], 0) - toNum_(src[46], 0);
      const s2 = toNum_(src[48], 0) - toNum_(src[53], 0);
      const s3 = toNum_(src[55], 0) - toNum_(src[60], 0);
      const netFee = s1 + s2 + s3;
      const posFee = Math.max(0, s1) + Math.max(0, s2) + Math.max(0, s3);
      const spanFee = netFee > 1e-9 ? netFee : posFee;
      const hasRowInv = posFee > 1e-9 || Math.abs(netFee) > 1e-9;
      const parent = lastRetainerParentByKey.get(custJobKey);
      if (hasRowInv) {
        if (parent && parent.eqSerial && parent.eqSerial > 0) {
          const prevM = parent.revenue > 0 ? roundHalfAway_(parent.cumApNet / parent.revenue, 0) : 0;
          if (posFee > 1e-9) {
            eqSerial = edateSerial(parent.eqSerial, prevM);
          } else {
            const sentSer =
              parseRawOrExcelSerial_(src[43]) ??
              parseRawOrExcelSerial_(src[50]) ??
              parseRawOrExcelSerial_(src[57]);
            eqSerial = sentSer !== null && Number.isFinite(sentSer) && sentSer > 0
              ? monthStartSerial(sentSer)
              : edateSerial(parent.eqSerial, Math.max(0, prevM - 1));
          }
          esMonths = parent.revenue > 0 && spanFee > 1e-9
            ? Math.max(1, roundHalfAway_(spanFee / parent.revenue, 0))
            : 1;
          erSerial = eomonthSerial(edateSerial(eqSerial, esMonths - 1), 0);
          etRevPm = netFee / Math.max(1, esMonths);
          const exp3p = toNum_(src[76], 0) + toNum_(src[83], 0) + toNum_(src[90], 0);
          euIncPm = etRevPm - exp3p / Math.max(1, esMonths);
          ewCostPm = etRevPm - euIncPm;
        } else {
          etRevPm = 0;
          euIncPm = 0;
          ewCostPm = 0;
        }
      } else {
        etRevPm = 0;
        euIncPm = 0;
        ewCostPm = 0;
      }
      if (parent) parent.cumApNet += spanFee;
    } else {
      // PipeCalcs!ET/EU with AJ="": `=iferror(if(AJ="project", EO/ES, EO))` -> returns EO / EP directly
      etRevPm = eoRev;
      euIncPm = epInc;
      ewCostPm = (typeof etRevPm === "number" ? etRevPm : 0) - euIncPm;
    }

    const etNum = typeof etRevPm === "number" ? etRevPm : 0;
    const euNum = typeof euIncPm === "number" ? euIncPm : 0;
    const evVat = aiYes ? etNum * vatRate : 0;
    const exVat = aiYes ? ewCostPm * vatRate : 0;

    // Cols 144..153
    row[144] = eoRev;
    row[145] = epInc;
    row[146] = eqSerial;
    row[147] = erSerial;
    row[148] = esMonths;
    row[149] = etRevPm;
    row[150] = euIncPm;
    row[151] = evVat;
    row[152] = ewCostPm;
    row[153] = exVat;

    // PipeCalcs cols 155..171
    if (isPipeline) {
      const inv1Amt = toNum_(src[41], 0);
      const inv2Amt = toNum_(src[48], 0);
      const inv3Amt = toNum_(src[55], 0);
      const inv1Send = parseRawOrExcelSerial_(src[43]);
      const inv2Send = parseRawOrExcelSerial_(src[50]);
      const inv3Send = parseRawOrExcelSerial_(src[57]);
      const vatMult = aiYes ? 1 + vatRate : 1;

      row[155] = inv1Amt * vatMult;
      row[156] = inv1Send !== null ? inv1Send + toNum_(src[44], 0) : "";
      row[157] = inv2Amt * vatMult;
      row[158] = inv2Send !== null ? inv2Send + toNum_(src[51], 0) : "";
      row[159] = inv3Amt * vatMult;
      row[160] = inv3Send !== null ? inv3Send + toNum_(src[58], 0) : "";

      const fl = etNum * pipeMult;
      const fm = euNum * pipeMult;
      const fo = fl - fm * activeMult;
      row[162] = revenue * pipeMult;
      row[163] = epInc * pipeMult;
      row[164] = eqSerial;
      row[165] = erSerial;
      row[166] = esMonths;
      row[167] = fl;
      row[168] = fm;
      row[169] = aiYes ? fl * vatRate * activeMult : 0;
      row[170] = fo;
      row[171] = aiYes ? fo * vatRate * activeMult : 0;
    }

    // Invoices Slots 1..3 (Cols 173..194)
    const invSpecs = [
      { amtCol: 41, sendCol: 43, daysCol: 44, outBase: 173, vatOut: 186, sentOut: 187, isSlot1: true },
      { amtCol: 48, sendCol: 50, daysCol: 51, outBase: 177, vatOut: 189, sentOut: 190, isSlot1: false },
      { amtCol: 55, sendCol: 57, daysCol: 58, outBase: 181, vatOut: 192, sentOut: 193, isSlot1: false },
    ];
    const invVatMult = aiYes ? 1 + vatRate : 1;
    const invVatRate = aiYes ? vatRate : 0;
    for (const sp of invSpecs) {
      const amt = toNum_(src[sp.amtCol], 0);
      const sendSerial = parseRawOrExcelSerial_(src[sp.sendCol]);
      const sendDaySerial = sendSerial !== null ? Math.floor(sendSerial) : null;
      const daysToPay = toNum_(src[sp.daysCol], 0);
      const paySerial = sendSerial !== null ? sendSerial + daysToPay : null;
      const payDaySerial = paySerial !== null ? Math.floor(paySerial) : null;

      row[sp.outBase] = amt * pipeMult * invVatMult;
      row[sp.outBase + 1] = paySerial !== null ? paySerial : "";
      row[sp.outBase + 2] = payDaySerial !== null ? monthStartSerial(payDaySerial) : "";
      if (payDaySerial !== null) {
        const endOff = sp.isSlot1 && isRetainer ? esMonths - 1 : 0;
        row[sp.outBase + 3] = eomonthSerial(payDaySerial, endOff);
      } else {
        row[sp.outBase + 3] = "";
      }
      row[sp.vatOut] = amt * pipeMult * invVatRate;
      row[sp.sentOut] = sendDaySerial !== null ? monthStartSerial(sendDaySerial) : "";
      if (sendDaySerial !== null) {
        const sentOff = sp.isSlot1 && isPipeline && isRetainer
          ? (esMonths === 0 ? 0 : esMonths - 1)
          : 0;
        row[sp.sentOut + 1] = eomonthSerial(sendDaySerial, sentOff);
      } else {
        row[sp.sentOut + 1] = "";
      }
    }

    // 3P Direct Costs Slots 1..3 (Cols 196..216)
    const expSpecs = [
      { amtCol: 76, vatCol: 77, recCol: 78, daysCol: 79, gCol: 196, vCol: 197, rSCol: 198, rECol: 199, pCol: 200, pSCol: 201, pECol: 202, isSlot1: true },
      { amtCol: 83, vatCol: 84, recCol: 85, daysCol: 86, gCol: 203, vCol: 204, rSCol: 205, rECol: 206, pCol: 207, pSCol: 208, pECol: 209, isSlot1: false },
      { amtCol: 90, vatCol: 91, recCol: 92, daysCol: 93, gCol: 210, vCol: 211, rSCol: 212, rECol: 213, pCol: 214, pSCol: 215, pECol: 216, isSlot1: false },
    ];
    for (const sp of expSpecs) {
      const amt = toNum_(src[sp.amtCol], 0);
      const eVatYes = isYes_(src[sp.vatCol]);
      const recSerial = parseRawOrExcelSerial_(src[sp.recCol]);
      const recDaySerial = recSerial !== null ? Math.floor(recSerial) : null;
      const daysToPay = toNum_(src[sp.daysCol], 0);
      const paySerial = recSerial !== null ? recSerial + daysToPay : null;
      const payDaySerial = paySerial !== null ? Math.floor(paySerial) : null;

      row[sp.gCol] = amt * pipeMult * (eVatYes ? 1 + vatRate : 1);
      row[sp.vCol] = amt * pipeMult * (eVatYes ? vatRate : 0);
      row[sp.rSCol] = recDaySerial !== null ? monthStartSerial(recDaySerial) : "";
      if (recDaySerial !== null) {
        row[sp.rECol] = eomonthSerial(recDaySerial, sp.isSlot1 && isRetainer ? esMonths - 1 : 0);
      } else {
        row[sp.rECol] = "";
      }
      row[sp.pCol] = paySerial !== null ? paySerial : "";
      row[sp.pSCol] = payDaySerial !== null ? monthStartSerial(payDaySerial) : "";
      if (payDaySerial !== null) {
        row[sp.pECol] = eomonthSerial(payDaySerial, sp.isSlot1 && isRetainer ? esMonths - 1 : 0);
      } else {
        row[sp.pECol] = "";
      }
    }

    // Cols 218..221 (HK..HN Bookings)
    row[218] = dSerial !== null ? monthStartSerial(dSerial) : "";
    row[219] = dSerial !== null ? eomonthSerial(dSerial, 0) : "";
    const bookedMult = amSerial === NO_END_DATE_SERIAL || Boolean(src.no_end_date) ? noEndDateRetainerMonths : esMonths;
    row[220] = isProject ? epInc : epInc * bookedMult;
    row[221] = isProject ? eoRev : revenue * bookedMult;

    // Cols 223..226 (HP..HS Retainer vs Project Income/Rev pm) & 228..244 (HU..IK PL splits)
    const hpBaseInc = isPipeline ? euNum * pipeMult : euNum;
    const hrBaseRev = isPipeline ? etNum * pipeMult : etNum;
    const childHasAp = !isPipeline && jtLower === "" && Number(esMonths) > 0;
    const hp = isRetainer || childHasAp ? hpBaseInc : 0;
    const hq = !isRetainer && !childHasAp ? hpBaseInc : 0;
    const hr = isRetainer || childHasAp ? hrBaseRev : 0;
    const hs = !isRetainer && !childHasAp ? hrBaseRev : 0;
    row[223] = hp;
    row[224] = hq;
    row[225] = hr;
    row[226] = hs;

    let rawPl = "";
    if (!isPipeline && jtLower === "") {
      rawPl = firstRetainerPlByKey.get(custJobKey) || "";
    } else {
      rawPl = String(src[36] ?? "").trim();
    }
    const plCode = normalizePlCode_(rawPl);
    row[228] = plCode;
    const plBuckets = ["PL1", "PL2", "PL3", "PL4"];
    for (let b = 0; b < 4; b++) {
      const match = plCode === plBuckets[b];
      const baseC = 229 + b * 4;
      row[baseC] = match ? hp : 0;
      row[baseC + 1] = match ? hq : 0;
      row[baseC + 2] = match ? hr : 0;
      row[baseC + 3] = match ? hs : 0;
    }

    // Cols 253..262 (IT..JC Split & Flat/Orig Base ARRAYFORMULAs)
    if (jobType !== "") {
      const hasSplit = /^\[split\]/i.test(String(src[30] ?? "").trim());
      row[253] = hasSplit;
      const effAl = alRaw !== null ? alRaw : 0;
      const effAm = amRaw !== null ? amRaw : 0;
      const totalDays = effAm - effAl + 1;
      row[254] = totalDays;
      const dailyMult = isPipeline ? pipeMult : 1;
      // ConfCalcs template IT..JC literally copies `AM-AL+1` into Col 255 ("Daily Rev") and `AG/JA` into Col 262 ("Flat Base Income")
      row[255] = isPipeline ? (totalDays > 0 ? (revenue / totalDays) * dailyMult : 0) : totalDays;
      row[256] = (totalDays > 0 ? (revenue - directCosts) / totalDays : 0) * dailyMult;

      const effEq = typeof eqSerial === "number" ? eqSerial : 0;
      const effEr = typeof erSerial === "number" ? erSerial : 0;
      const sY = excelSerialToYmd(Math.floor(effEq));
      const eY = excelSerialToYmd(Math.floor(effEr));
      const ixOrigMonths = sY && eY ? (eY.year * 12 + eY.month1) - (sY.year * 12 + sY.month1) + 1 : 0;
      row[257] = ixOrigMonths;
      row[258] =
        (isRetainer ? revenue : isProject && ixOrigMonths > 0 ? revenue / ixOrigMonths : 0) * dailyMult;
      row[259] =
        (isRetainer ? revenue - directCosts : isProject && ixOrigMonths > 0 ? (revenue - directCosts) / ixOrigMonths : 0) * dailyMult;

      const aS = excelSerialToYmd(Math.floor(effAl));
      const aE = excelSerialToYmd(Math.floor(effAm));
      let totalFlatMonths = 0;
      if (aS && aE) {
        const startMStart = monthStartSerial(Math.floor(effAl));
        const endMStart = monthStartSerial(Math.floor(effAm));
        const startMDays = daysInUtcMonth(aS.year, aS.month1);
        const endMDays = daysInUtcMonth(aE.year, aE.month1);
        if (startMStart === endMStart) {
          totalFlatMonths = (aE.day - aS.day + 1) / startMDays;
        } else {
          const startMFrac = (startMDays - aS.day + 1) / startMDays;
          const endMFrac = aE.day / endMDays;
          const rawMid = (aE.year * 12 + aE.month1) - (aS.year * 12 + aS.month1) - 1;
          totalFlatMonths = startMFrac + endMFrac + Math.max(0, rawMid);
        }
      }
      row[260] = totalFlatMonths;
      row[261] = (totalFlatMonths > 0 ? revenue / totalFlatMonths : 0) * dailyMult;
      row[262] = isPipeline
        ? (totalFlatMonths > 0 ? ((revenue - directCosts) / totalFlatMonths) * dailyMult : 0)
        : (totalFlatMonths > 0 ? revenue / totalFlatMonths : 0);
    }

    out[r0] = row;
  }

  return out;
}

/**
 * Builds the 36-month `Monthly` tab grid matching `mgmtRepEngine.js:1357-1435`
 * from `computeMonthlyClientBreakdown` output.
 * When `includeContractorFormulas` is true, also emits verbatim Google Sheets
 * `Monthly!FT:FX` (`$FW` contractor cash metadata `=FILTER(OutgNotes!...)`)
 * formulas, 70+ row blocks with 3 trailing blank rows, and a 37th sentinel
 * month header so `Outgoings!R243` (`XMATCH`/`CHOOSEROWS`/`SEQUENCE`) matches
 * across all 36 months.
 */
export function synthesizeMonthlyGrid({
  monthlyBreakdown = [],
  fyCalendar = null,
  includeContractorFormulas = false,
} = {}) {
  const months = fyCalendar?.months || [];
  const grid = [];
  const formulasGrid = includeContractorFormulas ? [] : null;

  for (let m = 0; m < months.length; m++) {
    const mInfo = months[m];
    const bd = monthlyBreakdown[m] || { confirmedItems: [], pipelineItems: [] };
    const confItems = Array.isArray(bd.confirmedItems) ? bd.confirmedItems : [];
    const pipeItems = Array.isArray(bd.pipelineItems) ? bd.pipelineItems : [];

    const mStart = mInfo.startSerial;
    const mEnd = mInfo.endSerial;
    const monthRow1 = grid.length + 1;
    const hdr0 = new Array(15).fill("");
    hdr0[0] = mStart;
    hdr0[4] = mStart;
    hdr0[5] = mEnd;
    grid.push(hdr0);
    if (formulasGrid) formulasGrid.push([...hdr0]);
    grid.push([]);
    if (formulasGrid) formulasGrid.push([]);

    const banner = new Array(includeContractorFormulas ? 180 : 15).fill("");
    banner[1] = "Confirmed";
    banner[9] = "Pipeline";
    if (includeContractorFormulas) {
      banner[175] = "Contractors paid in the month (notes metadata version)";
    }
    grid.push(banner);
    if (formulasGrid) formulasGrid.push([...banner]);

    const colHdr = [
      "", "Client", "", "Job", "Type", "Sales", "Income", "Costs",
      "", "Client", "", "Job", "Type", "Sales", "Income",
    ];
    if (includeContractorFormulas) {
      while (colHdr.length < 180) colHdr.push("");
      colHdr[175] = "Client";
      colHdr[176] = "Job";
      colHdr[177] = "Dir cost. description";
      colHdr[178] = "Gross Amount";
      colHdr[179] = "Total excl VAT";
    }
    grid.push(colHdr);
    if (formulasGrid) formulasGrid.push([...colHdr]);

    const rawRowCount = Math.max(confItems.length, pipeItems.length);
    const blockDataRows = includeContractorFormulas ? Math.max(rawRowCount, 70) : rawRowCount;
    for (let i = 0; i < blockDataRows; i++) {
      const r = new Array(15).fill("");
      const cIt = confItems[i];
      if (cIt) {
        r[2] = cIt.customerName || "";
        r[3] = cIt.jobName || "";
        r[4] = cIt.isRetainer ? "Retainer" : "Project";
        r[5] = Number(cIt.revenue) || 0;
        r[6] = Number(cIt.income) || 0;
        r[7] = Number(cIt.directCosts) || 0;
      }
      const pIt = pipeItems[i];
      if (pIt) {
        r[10] = pIt.customerName || "";
        r[11] = pIt.jobName || "";
        r[12] = pIt.isRetainer ? "Retainer" : "Project";
        r[13] = Number(pIt.revenue) || 0;
        r[14] = Number(pIt.income) || 0;
      }
      grid.push(r);

      if (formulasGrid) {
        const fRow = [...r];
        if (i === 0) {
          while (fRow.length < 180) fRow.push("");
          const dateCond = `(OutgNotes!$HD$3:$HD$1002<=$F$${monthRow1})*(OutgNotes!$HD$3:$HD$1002>=$E$${monthRow1})*REGEXMATCH(OutgNotes!$HG$3:$HG$1002,"OG")`;
          fRow[175] = `=FILTER(OutgNotes!$GW$3:$GW$1002,${dateCond})`;
          fRow[176] = `=FILTER(OutgNotes!$GX$3:$GX$1002,${dateCond})`;
          fRow[177] = `=FILTER(OutgNotes!$GY$3:$GY$1002,${dateCond})`;
          fRow[178] = `=FILTER(OutgNotes!$GZ$3:$GZ$1002,${dateCond})`;
          fRow[179] = `=FILTER(OutgNotes!$HA$3:$HA$1002,${dateCond})`;
        }
        formulasGrid.push(fRow);
      }
    }

    if (includeContractorFormulas) {
      // Three blank rows so _EndRow = _CheckEnd - 3 spans all data rows cleanly
      grid.push([], [], []);
      formulasGrid.push([], [], []);
    } else {
      grid.push([]);
    }
  }

  if (includeContractorFormulas) {
    if (months.length > 0) {
      // 37th sentinel month header row so Month 36 XMATCH(_NextDate, Monthly!$E:$E) resolves
      const nextStart = edateSerial(months[months.length - 1].startSerial, 1);
      const nextEnd = eomonthSerial(nextStart, 0);
      const sentinel = new Array(15).fill("");
      sentinel[0] = nextStart;
      sentinel[4] = nextStart;
      sentinel[5] = nextEnd;
      grid.push(sentinel);
      formulasGrid.push([...sentinel], [], [], []);
      grid.push([], [], []);
    }
    return {
      valuesGrid: grid,
      formulasGrid,
      colCount: 180,
    };
  }

  return grid;
}

/**
 * Recomputes `Outgoings` Row 111 ("Making up CoS") strictly in-memory over
 * `loadPureRelationalInputs` overlaid with the workspace's unsaved job &
 * Outgoings tabs (zero blueprint or `evaluateIncrementalFinancialCore` calls).
 */
export async function computeOutgoingsRow111InMemory({ ctx, supabase, workspace }) {
  if (!ctx?.clientId || !supabase || !workspace?.Outgoings) return null;

  const [{ loadPureRelationalInputs, runPureRelationalCalculation }, { parseTabGridToRelationalModel }, { parseOutgoingsTabToItems }, { extractFixedRetainerPeriodsForJob }] =
    await Promise.all([
      import("../calcEngine/pureRelationalCalcEngine.js"),
      import("../relationalJobsService.js"),
      import("../relationalInputsService.js"),
      import("../phase8BridgeLayoutService.js"),
    ]);

  const inputs = await loadPureRelationalInputs(supabase, ctx.clientId);
  if (workspace._tenantKeyInfo) {
    inputs.tenantKeyInfo = { ...(inputs.tenantKeyInfo || {}), ...workspace._tenantKeyInfo };
  }
  if (!inputs?.tenantKeyInfo) return null;

  const overlayJobsFromTab = (tabName, tabType) => {
    const tab = workspace[tabName];
    if (!tab?.valuesGrid) return null;
    const parsed = parseTabGridToRelationalModel({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      tabName,
      valuesGrid: tab.valuesGrid || [],
      formulasGrid: tab.formulasGrid || [],
      notesGrid: tab.notesGrid || {},
    });
    const flatJobs = [];
    const flatInvoices = [];
    const flatExpenses = [];
    const flatRetainerPeriods = [];
    (parsed.jobs || []).forEach((j, idx) => {
      const jobId = `mem_${tabType}_${idx}`;
      const jobRec = { ...j, id: jobId, tab_type: tabType };
      flatJobs.push(jobRec);
      const jobInvs = [];
      for (const inv of j.invoices || []) {
        const rec = { ...inv, job_id: jobId };
        jobInvs.push(rec);
        flatInvoices.push(rec);
      }
      const jobExps = [];
      for (const exp of j.expenses || []) {
        const rec = { ...exp, job_id: jobId };
        jobExps.push(rec);
        flatExpenses.push(rec);
      }
      if (tabType === "confirmed") {
        const { periods } = extractFixedRetainerPeriodsForJob({
          job: jobRec,
          invoicesForJob: jobInvs,
          expensesForJob: jobExps,
        });
        for (const p of periods || []) {
          flatRetainerPeriods.push({ ...p, job_id: jobId });
        }
      }
    });
    return {
      jobs: flatJobs,
      invoices: flatInvoices,
      expenses: flatExpenses,
      retainerPeriods: flatRetainerPeriods,
    };
  };

  const confOverlay = overlayJobsFromTab("Confirmed", "confirmed");
  const pipeOverlay = overlayJobsFromTab("Pipeline", "pipeline");
  if (confOverlay || pipeOverlay) {
    const keepJobs = (inputs.jobs || []).filter((j) => {
      const tt = String(j?.tab_type || "").toLowerCase();
      if (confOverlay && tt === "confirmed") return false;
      if (pipeOverlay && tt === "pipeline") return false;
      return true;
    });
    inputs.jobs = [
      ...keepJobs,
      ...(confOverlay?.jobs || []),
      ...(pipeOverlay?.jobs || []),
    ];

    const keptJobIds = new Set(keepJobs.map((j) => j.id));
    inputs.invoices = [
      ...(inputs.invoices || []).filter((r) => keptJobIds.has(r.job_id)),
      ...(confOverlay?.invoices || []),
      ...(pipeOverlay?.invoices || []),
    ];
    inputs.expenses = [
      ...(inputs.expenses || []).filter((r) => keptJobIds.has(r.job_id)),
      ...(confOverlay?.expenses || []),
      ...(pipeOverlay?.expenses || []),
    ];
    inputs.retainerPeriods = [
      ...(inputs.retainerPeriods || []).filter((r) => keptJobIds.has(r.job_id)),
      ...(confOverlay?.retainerPeriods || []),
      ...(pipeOverlay?.retainerPeriods || []),
    ];
  }

  if (workspace.Outgoings?.valuesGrid) {
    const outItems = parseOutgoingsTabToItems({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      valuesGrid: workspace.Outgoings.valuesGrid || [],
      formulasGrid: workspace.Outgoings.formulasGrid || [],
      notesGrid: workspace.Outgoings.notesGrid || {},
    });
    if (Array.isArray(outItems) && outItems.length > 0) {
      inputs.outgoingItems = outItems;
    }
  }

  const calcRes = runPureRelationalCalculation(inputs);
  const fyCalendar = computeFyCalendar(inputs.tenantKeyInfo.fy_start_date);
  return {
    r111: calcRes?.outgoingsResult?.R111 || null,
    fyCalendar,
    colIdxForMonth36,
  };
}

/**
 * ============================================================================
 * PULSE CLI — ROLL OUT REVENUE SPREAD METHOD FORMULAS TO CLIENT GOOGLE SHEETS
 * ============================================================================
 * Updates `ConfCalcs`, `PipeCalcs`, `Calcs` (27 project/total columns across rows
 * 2..37), `RevenueConf`, and `RevenuePipe` across the Client Template Sheet and
 * client Google Sheets so `KeyInfo!$D$15` (`EvenByMonth`, `EvenByDay`,
 * `EvenByDayFlatMonths`) drives monthly phasing identically to `jobVectors.js`.
 *
 * Also fixes two latent `ConfCalcs` array-formula defects found during audit:
 *   - `ConfCalcs!IV2` previously copied `Total Days` instead of computing `Daily Rev`.
 *   - `ConfCalcs!JC2` previously omitted `- AH2:AH5002` in `Flat Base Income`.
 *   - Standardizes `ConfCalcs!IT2:JE2` range references to `2:5002`.
 *
 * Safety & Hardening (Rule 15):
 *   - Defaults to `--dry-run` (0 Google Sheets mutations). Pass `--apply` to write.
 *   - Pre-flight validates exact `Calcs` headers on all 27 target columns before writing.
 *   - Expands `PipeCalcs` / `ConfCalcs` grid column count to >= 266 when needed (`JE`).
 *   - Verifies zero spreadsheet error tokens (`#REF!`, `#NAME?`, `#VALUE!`, `#N/A`,
 *     `#DIV/0!`, `#ERROR!`, `#NUM!`) across written tabs after every apply.
 *
 * Usage:
 *   node --env-file=.env.local scripts/update-sheets-revenue-spread-formulas.mjs --all --include-archived
 *   node --env-file=.env.local scripts/update-sheets-revenue-spread-formulas.mjs --client "APPTEST" --apply
 *   node --env-file=.env.local scripts/update-sheets-revenue-spread-formulas.mjs --client "Ayefour Design" --apply
 *   node --env-file=.env.local scripts/update-sheets-revenue-spread-formulas.mjs --all --include-archived --apply
 * ============================================================================
 */

import fs from "node:fs";
import path from "node:path";

const DEFAULT_CLIENT_TEMPLATE_ID = "1KE0CRs8a92WMzyxy6rMZtr6d9D7cGMpUB3YLV89xjno";
const MIN_CONF_HELPER_COL_COUNT = 276; // Through Col JM (273 cols, 1-indexed) + buffer
const MIN_PIPE_HELPER_COL_COUNT = 278; // Through Col JP (276 cols, 1-indexed) + buffer
const SHEET_ERROR_RE = /^#(REF!|NAME\?|VALUE!|N\/A|DIV\/0!|ERROR!|NUM!|NULL!)(?:\s|$)/;

export const CONF_HELPER_HEADERS = [
  "Has Split",
  "Total Days",
  "Daily Rev",
  "Daily Income",
  "Orig Active Months",
  "Orig Base Rev",
  "Orig Base Income",
  "Total Flat Months",
  "Flat Base Rev",
  "Flat Base Income",
  "Day Start",
  "Day End",
  "Day Start Month",
  "Day End Month",
  "Spread FirstM Rev",
  "Spread LastM Rev",
  "Spread MidM Rev Rate",
  "Spread FirstM Inc",
  "Spread LastM Inc",
  "Spread MidM Inc Rate",
];

export const PIPE_HELPER_HEADERS = [
  ...CONF_HELPER_HEADERS,
  "Spread FirstM Rev 100%",
  "Spread LastM Rev 100%",
  "Spread MidM Rev 100% Rate",
];

export const HELPER_HEADERS = CONF_HELPER_HEADERS;

export const EXPECTED_CALCS_HEADERS = {
  E: "Pipeline revenue @ %",
  F: "Pipeline income @ %",
  H: "Pipeline direct costs @ %",
  K: "Confirmed revenue",
  L: "Confirmed net income",
  N: "Confirmed direct costs",
  AL: "Pipeline revenue @ 100%",
  HT: "Confirmed income - project",
  HV: "Confirmed revenue - project",
  HX: "Pipeline income - project",
  HZ: "Pipeline revenue - project",
  IC: "Confirmed PL1 Income pm - project",
  IE: "Confirmed PL1 Revenue pm - project",
  IG: "Confirmed PL2 Income pm - project",
  II: "Confirmed PL2 Revenue pm - project",
  IK: "Confirmed PL3 Income pm - project",
  IM: "Confirmed PL3 Revenue pm - project",
  IO: "Confirmed PL4 Income pm - project",
  IQ: "Confirmed PL4 Revenue pm - project",
  IT: "Pipeline PL1 Income pm - project",
  IV: "Pipeline PL1 Revenue pm - project",
  IX: "Pipeline PL2 Income pm - project",
  IZ: "Pipeline PL2 Revenue pm - project",
  JB: "Pipeline PL3 Income pm - project",
  JD: "Pipeline PL3 Revenue pm - project",
  JF: "Pipeline PL4 Income pm - project",
  JH: "Pipeline PL4 Revenue pm - project",
};

function loadEnvLocalIfNeeded() {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) return;
  const candidates = [
    path.join(process.cwd(), ".env.local"),
    path.join(process.cwd(), "pulse-management-system", ".env.local"),
  ];
  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) process.env[key] = val;
    }
    break;
  }
}

export function colLetterToIdx0(colLetter) {
  let idx = 0;
  for (let i = 0; i < colLetter.length; i++) {
    idx = idx * 26 + (colLetter.charCodeAt(i) - 64);
  }
  return idx - 1;
}

export function buildConfCalcsHelperFormulas() {
  const col = (c) => `${c}2:${c}5002`;
  const aj = col("AJ");
  const ae = col("AE");
  const ag = col("AG");
  const ah = col("AH");
  const al = col("AL");
  const am = col("AM");
  const eq = col("EQ");
  const er = col("ER");
  const it = col("IT");
  const iu = col("IU");
  const iv = col("IV");
  const iw = col("IW");
  const ix = col("IX");
  const ja = col("JA");
  const jb = col("JB");
  const jc = col("JC");
  const jd = col("JD");
  const je = col("JE");
  const jf = col("JF");
  const jg = col("JG");
  const numAg = `IF(ISNUMBER(${ag}), ${ag}, 0)`;
  const numAh = `IF(ISNUMBER(${ah}), ${ah}, 0)`;

  const jdFormula = `=ARRAYFORMULA(IF((${aj}="")+NOT(ISNUMBER(${al}))+NOT(ISNUMBER(${am}))+NOT(ISNUMBER(${eq}))+NOT(ISNUMBER(${er})), "", LET(s, IF(${al}>${eq}, ${al}, ${eq}), e, IF(${am}<${er}, ${am}, ${er}), IF(e<s, ${eq}, s))))`;
  const jeFormula = `=ARRAYFORMULA(IF((${aj}="")+NOT(ISNUMBER(${al}))+NOT(ISNUMBER(${am}))+NOT(ISNUMBER(${eq}))+NOT(ISNUMBER(${er})), "", LET(s, IF(${al}>${eq}, ${al}, ${eq}), e, IF(${am}<${er}, ${am}, ${er}), IF(e<s, ${er}, e))))`;

  const jfFormula = `=ARRAYFORMULA(IF(NOT(ISNUMBER(${jd})), "", EOMONTH(IF(ISNUMBER(${jd}), ${jd}, 40000), -1) + 1))`;
  const jgFormula = `=ARRAYFORMULA(IF(NOT(ISNUMBER(${je})), "", EOMONTH(IF(ISNUMBER(${je}), ${je}, 40000), -1) + 1))`;

  const spExpr = `LOWER(SUBSTITUTE(TRIM(KeyInfo!$D$15), " ", ""))`;
  const wrapSpreadMode = (bodyExpr) =>
    `=IF(OR(${spExpr}="evenbyday", ${spExpr}="evenbydayflatmonths"), ARRAYFORMULA(LET(sp, ${spExpr}, is_std, (${aj}<>"") * (${aj}<>"Retainer") * (((${it}<>TRUE) + (KeyInfo!$D$16<>"Yes")) > 0) * ISNUMBER(${jd}) * ISNUMBER(${je}), jd_n, IF(ISNUMBER(${jd}), ${jd}, 40000), je_n, IF(ISNUMBER(${je}), ${je}, 40000), same_m, (${jf} = ${jg}), sm_days, DAY(EOMONTH(jd_n, 0)), start_ov, sm_days - DAY(jd_n) + 1, em_days, DAY(EOMONTH(je_n, 0)), end_ov, DAY(je_n), ${bodyExpr})), "")`;

  return [
    `=ARRAYFORMULA(IF(${aj}="", "", REGEXMATCH(LOWER(TRIM(${ae})), "^\\[split\\]")))`,
    `=ARRAYFORMULA(IF((${aj}="")+NOT(ISNUMBER(${jd}))+NOT(ISNUMBER(${je})), "", ${je} - ${jd} + 1))`,
    `=ARRAYFORMULA(IF(${aj}="", "", IF(${aj}<>"Retainer", IFERROR(IF(${iu}>0, ${numAg} / ${iu}, 0), 0), 0)))`,
    `=ARRAYFORMULA(IF(${aj}="", "", IF(${aj}<>"Retainer", IFERROR(IF(${iu}>0, (${numAg} - ${numAh}) / ${iu}, 0), 0), 0)))`,
    `=ARRAYFORMULA(IF(${aj}="", "", IFERROR((YEAR(${er})*12 + MONTH(${er})) - (YEAR(${eq})*12 + MONTH(${eq})) + 1, 0)))`,
    `=ARRAYFORMULA(IF(${aj}="", "", IF(${aj}="Retainer", ${numAg}, IF(${aj}="Project", IFERROR(IF(${ix}>0, ${numAg} / ${ix}, 0), 0), 0))))`,
    `=ARRAYFORMULA(IF(${aj}="", "", IF(${aj}="Retainer", ${numAg} - ${numAh}, IF(${aj}="Project", IFERROR(IF(${ix}>0, (${numAg} - ${numAh}) / ${ix}, 0), 0), 0))))`,
    `=ARRAYFORMULA(IF((${aj}="")+NOT(ISNUMBER(${jd}))+NOT(ISNUMBER(${je})), "", LET(act_start, IF(ISNUMBER(${jd}), ${jd}, 40000), act_end, IF(ISNUMBER(${je}), ${je}, 40000), start_m_start, act_start - DAY(act_start) + 1, end_m_start, act_end - DAY(act_end) + 1, is_same_month, start_m_start = end_m_start, start_m_days, DAY(EOMONTH(act_start, 0)), end_m_days, DAY(EOMONTH(act_end, 0)), start_m_frac, (start_m_days - DAY(act_start) + 1) / start_m_days, end_m_frac, DAY(act_end) / end_m_days, raw_mid_months, (YEAR(act_end)*12 + MONTH(act_end)) - (YEAR(act_start)*12 + MONTH(act_start)) - 1, mid_months, IF(raw_mid_months > 0, raw_mid_months, 0), IF(is_same_month, (DAY(act_end) - DAY(act_start) + 1) / start_m_days, start_m_frac + end_m_frac + mid_months))))`,
    `=ARRAYFORMULA(IF(${aj}="", "", IF(${aj}<>"Retainer", IFERROR(IF(${ja}>0, ${numAg} / ${ja}, 0), 0), 0)))`,
    `=ARRAYFORMULA(IF(${aj}="", "", IF(${aj}<>"Retainer", IFERROR(IF(${ja}>0, (${numAg} - ${numAh}) / ${ja}, 0), 0), 0)))`,
    jdFormula,
    jeFormula,
    jfFormula,
    jgFormula,
    wrapSpreadMode(`IF(is_std=0, 0, IF(same_m, ${numAg}, IF(sp="evenbyday", start_ov * ${iv}, (start_ov / sm_days) * ${jb})))`),
    wrapSpreadMode(`IF((is_std=0)+same_m, 0, IF(sp="evenbyday", end_ov * ${iv}, (end_ov / em_days) * ${jb}))`),
    wrapSpreadMode(`IF(is_std=0, 0, IF(sp="evenbyday", ${iv}, ${jb}))`),
    wrapSpreadMode(`IF(is_std=0, 0, IF(same_m, ${numAg} - ${numAh}, IF(sp="evenbyday", start_ov * ${iw}, (start_ov / sm_days) * ${jc})))`),
    wrapSpreadMode(`IF((is_std=0)+same_m, 0, IF(sp="evenbyday", end_ov * ${iw}, (end_ov / em_days) * ${jc}))`),
    wrapSpreadMode(`IF(is_std=0, 0, IF(sp="evenbyday", ${iw}, ${jc}))`),
  ];
}

export function buildPipeCalcsHelperFormulas() {
  const col = (c) => `${c}2:${c}1000`;
  const aj = col("AJ");
  const ae = col("AE");
  const ag = col("AG");
  const ah = col("AH");
  const al = col("AL");
  const am = col("AM");
  const an = col("AN");
  const dd = col("DD");
  const eq = col("EQ");
  const er = col("ER");
  const it = col("IT");
  const iu = col("IU");
  const iv = col("IV");
  const iw = col("IW");
  const ix = col("IX");
  const ja = col("JA");
  const jb = col("JB");
  const jc = col("JC");
  const jd = col("JD");
  const je = col("JE");
  const jf = col("JF");
  const jg = col("JG");
  const numAg = `IF(ISNUMBER(${ag}), ${ag}, 0)`;
  const numAh = `IF(ISNUMBER(${ah}), ${ah}, 0)`;
  const numAn = `IF(ISNUMBER(${an}), ${an}, 0)`;
  const pipeMult = `${numAn} * (LOWER(TRIM(${dd}))<>"yes")`;

  const makeVectorPipeDayBound = (which) =>
    `=ARRAYFORMULA(LET(ok, (${aj}<>"") * ISNUMBER(${al}) * ISNUMBER(${am}) * ISNUMBER(${eq}) * ISNUMBER(${er}), al_n, IF(ISNUMBER(${al}), ${al}, 40000), am_n, IF(ISNUMBER(${am}), ${am}, 40000), eq_n, IF(ISNUMBER(${eq}), ${eq}, 40000), er_n, IF(ISNUMBER(${er}), ${er}, 40000), orig_ms, EOMONTH(al_n, -1) + 1, ms, IF(eq_n <> orig_ms, (YEAR(eq_n) - YEAR(orig_ms)) * 12 + MONTH(eq_n) - MONTH(orig_ms), 0), al_ld, DAY(EOMONTH(DATE(YEAR(al_n), MONTH(al_n) + ms, 1), 0)), am_ld, DAY(EOMONTH(DATE(YEAR(am_n), MONTH(am_n) + ms, 1), 0)), al_sh, IF(ms <> 0, DATE(YEAR(al_n), MONTH(al_n) + ms, IF(DAY(al_n) < al_ld, DAY(al_n), al_ld)), al_n), am_sh, IF(ms <> 0, DATE(YEAR(am_n), MONTH(am_n) + ms, IF(DAY(am_n) < am_ld, DAY(am_n), am_ld)), am_n), s, IF(al_sh > eq_n, al_sh, eq_n), e, IF(am_sh < er_n, am_sh, er_n), IF(ok=0, "", IF(e < s, ${which === "start" ? "eq_n" : "er_n"}, ${which === "start" ? "s" : "e"}))))`;

  const jfFormula = `=ARRAYFORMULA(IF(NOT(ISNUMBER(${jd})), "", EOMONTH(IF(ISNUMBER(${jd}), ${jd}, 40000), -1) + 1))`;
  const jgFormula = `=ARRAYFORMULA(IF(NOT(ISNUMBER(${je})), "", EOMONTH(IF(ISNUMBER(${je}), ${je}, 40000), -1) + 1))`;

  const spExpr = `LOWER(SUBSTITUTE(TRIM(KeyInfo!$D$15), " ", ""))`;
  const wrapSpreadMode = (bodyExpr) =>
    `=IF(OR(${spExpr}="evenbyday", ${spExpr}="evenbydayflatmonths"), ARRAYFORMULA(LET(sp, ${spExpr}, is_std, (${aj}<>"") * (${aj}<>"Retainer") * (((${it}<>TRUE) + (KeyInfo!$D$16<>"Yes")) > 0) * (LOWER(TRIM(${dd}))<>"yes") * ISNUMBER(${jd}) * ISNUMBER(${je}), jd_n, IF(ISNUMBER(${jd}), ${jd}, 40000), je_n, IF(ISNUMBER(${je}), ${je}, 40000), same_m, (${jf} = ${jg}), sm_days, DAY(EOMONTH(jd_n, 0)), start_ov, sm_days - DAY(jd_n) + 1, em_days, DAY(EOMONTH(je_n, 0)), end_ov, DAY(je_n), ${bodyExpr})), "")`;

  const unwRateExpr = `IF(sp="evenbyday", IFERROR(IF(${iu}>0, ${numAg} / ${iu}, 0), 0), IFERROR(IF(${ja}>0, ${numAg} / ${ja}, 0), 0))`;

  return [
    `=ARRAYFORMULA(IF(${aj}="", "", REGEXMATCH(LOWER(TRIM(${ae})), "^\\[split\\]")))`,
    `=ARRAYFORMULA(IF((${aj}="")+NOT(ISNUMBER(${jd}))+NOT(ISNUMBER(${je})), "", ${je} - ${jd} + 1))`,
    `=ARRAYFORMULA(IF(${aj}="", "", IFERROR(IF(${iu}>0, (${numAg} / ${iu}) * ${pipeMult}, 0), 0)))`,
    `=ARRAYFORMULA(IF(${aj}="", "", IFERROR(IF(${iu}>0, ((${numAg} - ${numAh}) / ${iu}) * ${pipeMult}, 0), 0)))`,
    `=ARRAYFORMULA(IF(${aj}="", "", IFERROR((YEAR(${er})*12 + MONTH(${er})) - (YEAR(${eq})*12 + MONTH(${eq})) + 1, 0)))`,
    `=ARRAYFORMULA(IF(${aj}="", "", IF(${aj}="Retainer", ${numAg}, IF(${aj}="Project", IFERROR(IF(${ix}>0, ${numAg} / ${ix}, 0), 0), 0)) * ${pipeMult}))`,
    `=ARRAYFORMULA(IF(${aj}="", "", IF(${aj}="Retainer", ${numAg} - ${numAh}, IF(${aj}="Project", IFERROR(IF(${ix}>0, (${numAg} - ${numAh}) / ${ix}, 0), 0), 0)) * ${pipeMult}))`,
    `=ARRAYFORMULA(IF((${aj}="")+NOT(ISNUMBER(${jd}))+NOT(ISNUMBER(${je})), "", LET(act_start, IF(ISNUMBER(${jd}), ${jd}, 40000), act_end, IF(ISNUMBER(${je}), ${je}, 40000), start_m_start, act_start - DAY(act_start) + 1, end_m_start, act_end - DAY(act_end) + 1, is_same_month, start_m_start = end_m_start, start_m_days, DAY(EOMONTH(act_start, 0)), end_m_days, DAY(EOMONTH(act_end, 0)), start_m_frac, (start_m_days - DAY(act_start) + 1) / start_m_days, end_m_frac, DAY(act_end) / end_m_days, raw_mid_months, (YEAR(act_end)*12 + MONTH(act_end)) - (YEAR(act_start)*12 + MONTH(act_start)) - 1, mid_months, IF(raw_mid_months > 0, raw_mid_months, 0), IF(is_same_month, (DAY(act_end) - DAY(act_start) + 1) / start_m_days, start_m_frac + end_m_frac + mid_months))))`,
    `=ARRAYFORMULA(IF(${aj}="", "", IFERROR(IF(${ja}>0, (${numAg} / ${ja}) * ${pipeMult}, 0), 0)))`,
    `=ARRAYFORMULA(IF(${aj}="", "", IFERROR(IF(${ja}>0, ((${numAg} - ${numAh}) / ${ja}) * ${pipeMult}, 0), 0)))`,
    makeVectorPipeDayBound("start"),
    makeVectorPipeDayBound("end"),
    jfFormula,
    jgFormula,
    wrapSpreadMode(`IF(is_std=0, 0, IF(same_m, ${numAg} * ${numAn}, IF(sp="evenbyday", start_ov * ${iv}, (start_ov / sm_days) * ${jb})))`),
    wrapSpreadMode(`IF((is_std=0)+same_m, 0, IF(sp="evenbyday", end_ov * ${iv}, (end_ov / em_days) * ${jb}))`),
    wrapSpreadMode(`IF(is_std=0, 0, IF(sp="evenbyday", ${iv}, ${jb}))`),
    wrapSpreadMode(`IF(is_std=0, 0, IF(same_m, (${numAg} - ${numAh}) * ${numAn}, IF(sp="evenbyday", start_ov * ${iw}, (start_ov / sm_days) * ${jc})))`),
    wrapSpreadMode(`IF((is_std=0)+same_m, 0, IF(sp="evenbyday", end_ov * ${iw}, (end_ov / em_days) * ${jc}))`),
    wrapSpreadMode(`IF(is_std=0, 0, IF(sp="evenbyday", ${iw}, ${jc}))`),
    wrapSpreadMode(`IF(is_std=0, 0, IF(same_m, ${numAg}, IF(sp="evenbyday", start_ov * ${unwRateExpr}, (start_ov / sm_days) * ${unwRateExpr})))`),
    wrapSpreadMode(`IF((is_std=0)+same_m, 0, IF(sp="evenbyday", end_ov * ${unwRateExpr}, (end_ov / em_days) * ${unwRateExpr}))`),
    wrapSpreadMode(`IF(is_std=0, 0, ${unwRateExpr})`),
  ];
}

function buildNativeSumifsSpreadBlock_(rng, firstCol, lastCol, midCol, targetPl = null) {
  const plArg = targetPl ? `, ${rng("HU")}, target_pl` : "";
  return `(SUMIFS(${rng(firstCol)}, ${rng("JF")}, m_start${plArg}) + SUMIFS(${rng(lastCol)}, ${rng("JG")}, m_start${plArg}) + IF(sp="evenbyday", m_end - m_start + 1, 1) * SUMIFS(${rng(midCol)}, ${rng("JF")}, "<"&m_start, ${rng("JG")}, ">"&m_start${plArg}))`;
}

function buildConfSpreadSumExpr_(metric, targetPl = null) {
  const s = "ConfCalcs";
  const rng = (c) => `${s}!$${c}$2:$${c}$5002`;
  const evenByMonthSumIfs = (valCol) => {
    const plArg = targetPl ? `, ${rng("HU")}, target_pl` : "";
    return `IF(KeyInfo!$D$16="Yes", SUMIFS(${rng(valCol)}${plArg}, ${rng("AJ")}, "<>Retainer", ${rng("IT")}, "<>TRUE", ${rng("ER")}, ">="&m_start, ${rng("EQ")}, "<="&m_end), SUMIFS(${rng(valCol)}${plArg}, ${rng("AJ")}, "<>Retainer", ${rng("ER")}, ">="&m_start, ${rng("EQ")}, "<="&m_end))`;
  };

  let calcBlock;
  let fallbackExpr;
  if (metric === "rev") {
    calcBlock = buildNativeSumifsSpreadBlock_(rng, "JH", "JI", "JJ", targetPl);
    fallbackExpr = evenByMonthSumIfs("IY");
  } else if (metric === "inc") {
    calcBlock = buildNativeSumifsSpreadBlock_(rng, "JK", "JL", "JM", targetPl);
    fallbackExpr = evenByMonthSumIfs("IZ");
  } else {
    calcBlock = `(${buildNativeSumifsSpreadBlock_(rng, "JH", "JI", "JJ", targetPl)} - ${buildNativeSumifsSpreadBlock_(rng, "JK", "JL", "JM", targetPl)})`;
    fallbackExpr = `(${evenByMonthSumIfs("IY")} - ${evenByMonthSumIfs("IZ")})`;
  }

  return `LET(
    sp, LOWER(SUBSTITUTE(TRIM(KeyInfo!$D$15), " ", "")),
    IF(OR(sp="evenbyday", sp="evenbydayflatmonths"),
      ${calcBlock},
      ${fallbackExpr}
    )
  )`;
}

function buildPipeSpreadSumExpr_(metric, targetPl = null, { unweighted = false } = {}) {
  const s = "PipeCalcs";
  const rng = (c) => `${s}!$${c}$2:$${c}$1000`;
  const plCond = targetPl ? `(${rng("HU")}=target_pl) * ` : "";

  const evenByMonthProd = (valExpr) =>
    `SUMPRODUCT(${plCond}(${rng("AJ")}<>"Retainer") * ((${rng("IT")}<>TRUE) + (KeyInfo!$D$16<>"Yes") > 0) * (LOWER(TRIM(${rng("DD")}))<>"yes") * (${rng("ER")}>=m_start) * (${rng("EQ")}<=m_end) * ${valExpr})`;

  let calcBlock;
  let fallbackExpr;
  if (unweighted) {
    calcBlock = buildNativeSumifsSpreadBlock_(rng, "JN", "JO", "JP", targetPl);
    fallbackExpr = evenByMonthProd(`IFERROR(${rng("AG")} / ${rng("IX")}, 0)`);
  } else if (metric === "rev") {
    calcBlock = buildNativeSumifsSpreadBlock_(rng, "JH", "JI", "JJ", targetPl);
    fallbackExpr = evenByMonthProd(rng("IY"));
  } else if (metric === "inc") {
    calcBlock = buildNativeSumifsSpreadBlock_(rng, "JK", "JL", "JM", targetPl);
    fallbackExpr = evenByMonthProd(rng("IZ"));
  } else {
    calcBlock = `(${buildNativeSumifsSpreadBlock_(rng, "JH", "JI", "JJ", targetPl)} - ${buildNativeSumifsSpreadBlock_(rng, "JK", "JL", "JM", targetPl)})`;
    fallbackExpr = evenByMonthProd(`(${rng("IY")} - ${rng("IZ")})`);
  }

  return `LET(
    sp, LOWER(SUBSTITUTE(TRIM(KeyInfo!$D$15), " ", "")),
    IF(OR(sp="evenbyday", sp="evenbydayflatmonths"),
      ${calcBlock},
      ${fallbackExpr}
    )
  )`;
}

function buildConfRetainerBlock_(mode, targetPl = null) {
  const plComma = targetPl ? ` ConfCalcs!$HU$2:$HU$5002, target_pl,` : "";
  const plStar = targetPl ? ` * (ConfCalcs!$HU$2:$HU$5002 = target_pl)` : "";
  const revBlock = `  child_rev, SUMIFS(ConfCalcs!$ET$2:$ET$5002, ConfCalcs!$AJ$2:$AJ$5002, "",${plComma} ConfCalcs!$AP$2:$AP$5002, ">0", ConfCalcs!$ER$2:$ER$5002, ">="&m_start, ConfCalcs!$EQ$2:$EQ$5002, "<="&m_end),
  parent_rev, IF(has_child,
    LET(
      child_keys, FILTER(ConfCalcs!$A$2:$A$5002 & "|" & ConfCalcs!$B$2:$B$5002, c_mask = 1),
      p_mask, ARRAYFORMULA((ConfCalcs!$AJ$2:$AJ$5002 = "Retainer")${plStar} * (ConfCalcs!$ER$2:$ER$5002 >= m_start) * (ConfCalcs!$EQ$2:$EQ$5002 <= m_end) * (COUNTIF(child_keys, ConfCalcs!$A$2:$A$5002 & "|" & ConfCalcs!$B$2:$B$5002) = 0)),
      SUM(IFERROR(FILTER(ConfCalcs!$AG$2:$AG$5002, p_mask = 1), 0))
    ),
    SUMIFS(ConfCalcs!$AG$2:$AG$5002, ConfCalcs!$AJ$2:$AJ$5002, "Retainer",${plComma} ConfCalcs!$ER$2:$ER$5002, ">="&m_start, ConfCalcs!$EQ$2:$EQ$5002, "<="&m_end)
  ),`;
  const costBlock = `  child_cost, SUMIFS(ConfCalcs!$EW$2:$EW$5002, ConfCalcs!$AJ$2:$AJ$5002, "",${plComma} ConfCalcs!$AP$2:$AP$5002, ">0", ConfCalcs!$ER$2:$ER$5002, ">="&m_start, ConfCalcs!$EQ$2:$EQ$5002, "<="&m_end),
  parent_cost, IF(has_child,
    LET(
      child_keys, FILTER(ConfCalcs!$A$2:$A$5002 & "|" & ConfCalcs!$B$2:$B$5002, c_mask = 1),
      p_mask, ARRAYFORMULA((ConfCalcs!$AJ$2:$AJ$5002 = "Retainer")${plStar} * (ConfCalcs!$ER$2:$ER$5002 >= m_start) * (ConfCalcs!$EQ$2:$EQ$5002 <= m_end) * (COUNTIF(child_keys, ConfCalcs!$A$2:$A$5002 & "|" & ConfCalcs!$B$2:$B$5002) = 0)),
      SUM(IFERROR(FILTER(ConfCalcs!$AH$2:$AH$5002, p_mask = 1), 0))
    ),
    SUMIFS(ConfCalcs!$AH$2:$AH$5002, ConfCalcs!$AJ$2:$AJ$5002, "Retainer",${plComma} ConfCalcs!$ER$2:$ER$5002, ">="&m_start, ConfCalcs!$EQ$2:$EQ$5002, "<="&m_end)
  ),`;

  if (mode === "rev") {
    return `  c_mask, ARRAYFORMULA((ConfCalcs!$AJ$2:$AJ$5002 = "")${plStar} * (ConfCalcs!$AP$2:$AP$5002 > 0) * (ConfCalcs!$ER$2:$ER$5002 >= m_start) * (ConfCalcs!$EQ$2:$EQ$5002 <= m_end)),
  has_child, COUNTIF(c_mask, 1) > 0,
${revBlock}
  ret_sum, child_rev + parent_rev,`;
  }
  if (mode === "cost") {
    return `  c_mask, ARRAYFORMULA((ConfCalcs!$AJ$2:$AJ$5002 = "")${plStar} * (ConfCalcs!$AP$2:$AP$5002 > 0) * (ConfCalcs!$ER$2:$ER$5002 >= m_start) * (ConfCalcs!$EQ$2:$EQ$5002 <= m_end)),
  has_child, COUNTIF(c_mask, 1) > 0,
${costBlock}
  ret_sum, child_cost + parent_cost,`;
  }
  return `  c_mask, ARRAYFORMULA((ConfCalcs!$AJ$2:$AJ$5002 = "")${plStar} * (ConfCalcs!$AP$2:$AP$5002 > 0) * (ConfCalcs!$ER$2:$ER$5002 >= m_start) * (ConfCalcs!$EQ$2:$EQ$5002 <= m_end)),
  has_child, COUNTIF(c_mask, 1) > 0,
${revBlock}
  ret_rev, child_rev + parent_rev,
${costBlock}
  ret_cost, child_cost + parent_cost,
  ret_sum, ret_rev - ret_cost,`;
}

export function buildCalcsFormula(colLetter, rowNum) {
  const B = `B${rowNum}`;
  const C = `C${rowNum}`;

  if (colLetter === "K" || colLetter === "L" || colLetter === "N") {
    const mode = colLetter === "K" ? "rev" : colLetter === "L" ? "inc" : "cost";
    const splitBody =
      colLetter === "K"
        ? `VALUE(REGEXEXTRACT(LOWER(FILTER(ConfCalcs!$AE$2:$AE$5002, ConfCalcs!$AJ$2:$AJ$5002<>"Retainer", ConfCalcs!$IT$2:$IT$5002=TRUE, ConfCalcs!$ER$2:$ER$5002>=m_start, ConfCalcs!$EQ$2:$EQ$5002<=m_end)), LOWER(TEXT(m_start, "mmm-yy")) & "\\s*:\\s*(\\-?[0-9\\.]+)"))`
        : `LET(split_str, FILTER(ConfCalcs!$AE$2:$AE$5002, ConfCalcs!$AJ$2:$AJ$5002<>"Retainer", ConfCalcs!$IT$2:$IT$5002=TRUE, ConfCalcs!$ER$2:$ER$5002>=m_start, ConfCalcs!$EQ$2:$EQ$5002<=m_end), tot_rev, FILTER(ConfCalcs!$AG$2:$AG$5002, ConfCalcs!$AJ$2:$AJ$5002<>"Retainer", ConfCalcs!$IT$2:$IT$5002=TRUE, ConfCalcs!$ER$2:$ER$5002>=m_start, ConfCalcs!$EQ$2:$EQ$5002<=m_end), dir_costs, FILTER(ConfCalcs!$AH$2:$AH$5002, ConfCalcs!$AJ$2:$AJ$5002<>"Retainer", ConfCalcs!$IT$2:$IT$5002=TRUE, ConfCalcs!$ER$2:$ER$5002>=m_start, ConfCalcs!$EQ$2:$EQ$5002<=m_end), split_rev_val, VALUE(REGEXEXTRACT(LOWER(split_str), LOWER(TEXT(m_start, "mmm-yy")) & "\\s*:\\s*(\\-?[0-9\\.]+)")), ${colLetter === "L" ? "split_rev_val - (dir_costs * (split_rev_val / tot_rev))" : "dir_costs * (split_rev_val / tot_rev)"})`;
    return `=IF(OR(${B}="", ${C}=""), "", LET(
  m_start, ${B},
  m_end, ${C},
${buildConfRetainerBlock_(mode)}
  std_sum, ${buildConfSpreadSumExpr_(mode)},
  split_sum, IF(KeyInfo!$D$16<>"Yes", 0, SUM(ARRAYFORMULA(IFERROR(${splitBody}, 0)))),
  ret_sum + std_sum + split_sum
))`;
  }

  if (colLetter === "E" || colLetter === "F" || colLetter === "H" || colLetter === "AL") {
    const isUnweighted = colLetter === "AL";
    const metric = colLetter === "F" ? "inc" : colLetter === "H" ? "cost" : "rev";
    const retValExpr =
      colLetter === "E"
        ? "PipeCalcs!$AG$2:$AG$1000 * PipeCalcs!$AN$2:$AN$1000"
        : colLetter === "F"
          ? "(PipeCalcs!$AG$2:$AG$1000 - PipeCalcs!$AH$2:$AH$1000) * PipeCalcs!$AN$2:$AN$1000"
          : colLetter === "H"
            ? "PipeCalcs!$AH$2:$AH$1000 * PipeCalcs!$AN$2:$AN$1000"
            : "PipeCalcs!$AG$2:$AG$1000";
    const splitVal =
      colLetter === "AL"
        ? `VALUE(REGEXEXTRACT(LOWER(FILTER(PipeCalcs!$AE$2:$AE$1000, PipeCalcs!$AJ$2:$AJ$1000<>"Retainer", PipeCalcs!$IT$2:$IT$1000=TRUE, LOWER(TRIM(PipeCalcs!$DD$2:$DD$1000))<>"yes", PipeCalcs!$ER$2:$ER$1000>=m_start, PipeCalcs!$EQ$2:$EQ$1000<=m_end)), LOWER(TEXT(m_start, "mmm-yy")) & "\\s*:\\s*(\\-?[0-9\\.]+)"))`
        : colLetter === "E"
          ? `LET(split_str, FILTER(PipeCalcs!$AE$2:$AE$1000, PipeCalcs!$AJ$2:$AJ$1000<>"Retainer", PipeCalcs!$IT$2:$IT$1000=TRUE, LOWER(TRIM(PipeCalcs!$DD$2:$DD$1000))<>"yes", PipeCalcs!$ER$2:$ER$1000>=m_start, PipeCalcs!$EQ$2:$EQ$1000<=m_end), prob, FILTER(PipeCalcs!$AN$2:$AN$1000, PipeCalcs!$AJ$2:$AJ$1000<>"Retainer", PipeCalcs!$IT$2:$IT$1000=TRUE, LOWER(TRIM(PipeCalcs!$DD$2:$DD$1000))<>"yes", PipeCalcs!$ER$2:$ER$1000>=m_start, PipeCalcs!$EQ$2:$EQ$1000<=m_end), split_rev_val, VALUE(REGEXEXTRACT(LOWER(split_str), LOWER(TEXT(m_start, "mmm-yy")) & "\\s*:\\s*(\\-?[0-9\\.]+)")), split_rev_val * prob)`
          : `LET(split_str, FILTER(PipeCalcs!$AE$2:$AE$1000, PipeCalcs!$AJ$2:$AJ$1000<>"Retainer", PipeCalcs!$IT$2:$IT$1000=TRUE, LOWER(TRIM(PipeCalcs!$DD$2:$DD$1000))<>"yes", PipeCalcs!$ER$2:$ER$1000>=m_start, PipeCalcs!$EQ$2:$EQ$1000<=m_end), tot_rev, FILTER(PipeCalcs!$AG$2:$AG$1000, PipeCalcs!$AJ$2:$AJ$1000<>"Retainer", PipeCalcs!$IT$2:$IT$1000=TRUE, LOWER(TRIM(PipeCalcs!$DD$2:$DD$1000))<>"yes", PipeCalcs!$ER$2:$ER$1000>=m_start, PipeCalcs!$EQ$2:$EQ$1000<=m_end), dir_costs, FILTER(PipeCalcs!$AH$2:$AH$1000, PipeCalcs!$AJ$2:$AJ$1000<>"Retainer", PipeCalcs!$IT$2:$IT$1000=TRUE, LOWER(TRIM(PipeCalcs!$DD$2:$DD$1000))<>"yes", PipeCalcs!$ER$2:$ER$1000>=m_start, PipeCalcs!$EQ$2:$EQ$1000<=m_end), prob, FILTER(PipeCalcs!$AN$2:$AN$1000, PipeCalcs!$AJ$2:$AJ$1000<>"Retainer", PipeCalcs!$IT$2:$IT$1000=TRUE, LOWER(TRIM(PipeCalcs!$DD$2:$DD$1000))<>"yes", PipeCalcs!$ER$2:$ER$1000>=m_start, PipeCalcs!$EQ$2:$EQ$1000<=m_end), split_rev_val, VALUE(REGEXEXTRACT(LOWER(split_str), LOWER(TEXT(m_start, "mmm-yy")) & "\\s*:\\s*(\\-?[0-9\\.]+)")), ${colLetter === "F" ? "(split_rev_val - (dir_costs * (split_rev_val / tot_rev))) * prob" : "(dir_costs * (split_rev_val / tot_rev)) * prob"})`;
    return `=IF(OR(${B}="", ${C}=""), "", LET(
  m_start, ${B},
  m_end, ${C},
  ret_sum, SUMPRODUCT((PipeCalcs!$AJ$2:$AJ$1000="Retainer") * (LOWER(TRIM(PipeCalcs!$DD$2:$DD$1000))<>"yes") * (PipeCalcs!$ER$2:$ER$1000>=m_start) * (PipeCalcs!$EQ$2:$EQ$1000<=m_end) * ${retValExpr}),
  std_sum, ${buildPipeSpreadSumExpr_(metric, null, { unweighted: isUnweighted })},
  split_sum, IF(KeyInfo!$D$16<>"Yes", 0, SUM(ARRAYFORMULA(IFERROR(${splitVal}, 0)))),
  ret_sum + std_sum + split_sum
))`;
  }

  const confProjCols = {
    HT: { metric: "inc", pl: null },
    HV: { metric: "rev", pl: null },
    IC: { metric: "inc", pl: "PL1" },
    IE: { metric: "rev", pl: "PL1" },
    IG: { metric: "inc", pl: "PL2" },
    II: { metric: "rev", pl: "PL2" },
    IK: { metric: "inc", pl: "PL3" },
    IM: { metric: "rev", pl: "PL3" },
    IO: { metric: "inc", pl: "PL4" },
    IQ: { metric: "rev", pl: "PL4" },
  };
  if (confProjCols[colLetter]) {
    const { metric, pl } = confProjCols[colLetter];
    const plArg = pl ? " ConfCalcs!$HU$2:$HU$5002=target_pl," : "";
    const plLine = pl ? `\n  target_pl, "${pl}",` : "";
    const splitExpr =
      metric === "rev"
        ? `VALUE(REGEXEXTRACT(LOWER(FILTER(ConfCalcs!$AE$2:$AE$5002,${plArg} ConfCalcs!$AJ$2:$AJ$5002<>"Retainer", ConfCalcs!$IT$2:$IT$5002=TRUE, ConfCalcs!$ER$2:$ER$5002>=m_start, ConfCalcs!$EQ$2:$EQ$5002<=m_end)), LOWER(TEXT(m_start, "mmm-yy")) & "\\s*:\\s*(\\-?[0-9\\.]+)"))`
        : `LET(split_str, FILTER(ConfCalcs!$AE$2:$AE$5002,${plArg} ConfCalcs!$AJ$2:$AJ$5002<>"Retainer", ConfCalcs!$IT$2:$IT$5002=TRUE, ConfCalcs!$ER$2:$ER$5002>=m_start, ConfCalcs!$EQ$2:$EQ$5002<=m_end), tot_rev, FILTER(ConfCalcs!$AG$2:$AG$5002,${plArg} ConfCalcs!$AJ$2:$AJ$5002<>"Retainer", ConfCalcs!$IT$2:$IT$5002=TRUE, ConfCalcs!$ER$2:$ER$5002>=m_start, ConfCalcs!$EQ$2:$EQ$5002<=m_end), dir_costs, FILTER(ConfCalcs!$AH$2:$AH$5002,${plArg} ConfCalcs!$AJ$2:$AJ$5002<>"Retainer", ConfCalcs!$IT$2:$IT$5002=TRUE, ConfCalcs!$ER$2:$ER$5002>=m_start, ConfCalcs!$EQ$2:$EQ$5002<=m_end), split_rev_val, VALUE(REGEXEXTRACT(LOWER(split_str), LOWER(TEXT(m_start, "mmm-yy")) & "\\s*:\\s*(\\-?[0-9\\.]+)")), split_rev_val - (dir_costs * (split_rev_val / tot_rev)))`;
    return `=IF(OR(${B}="", ${C}=""), "", LET(${plLine}
  m_start, ${B},
  m_end, ${C},
  std_sum, ${buildConfSpreadSumExpr_(metric, pl)},
  split_sum, IF(KeyInfo!$D$16<>"Yes", 0, SUM(ARRAYFORMULA(IFERROR(${splitExpr}, 0)))),
  std_sum + split_sum
))`;
  }

  const pipeProjCols = {
    HX: { metric: "inc", pl: null },
    HZ: { metric: "rev", pl: null },
    IT: { metric: "inc", pl: "PL1" },
    IV: { metric: "rev", pl: "PL1" },
    IX: { metric: "inc", pl: "PL2" },
    IZ: { metric: "rev", pl: "PL2" },
    JB: { metric: "inc", pl: "PL3" },
    JD: { metric: "rev", pl: "PL3" },
    JF: { metric: "inc", pl: "PL4" },
    JH: { metric: "rev", pl: "PL4" },
  };
  if (pipeProjCols[colLetter]) {
    const { metric, pl } = pipeProjCols[colLetter];
    const plArg = pl ? " PipeCalcs!$HU$2:$HU$1000=target_pl," : "";
    const plLine = pl ? `\n  target_pl, "${pl}",` : "";
    const splitExpr =
      metric === "rev"
        ? `LET(split_str, FILTER(PipeCalcs!$AE$2:$AE$1000,${plArg} PipeCalcs!$AJ$2:$AJ$1000<>"Retainer", PipeCalcs!$IT$2:$IT$1000=TRUE, LOWER(TRIM(PipeCalcs!$DD$2:$DD$1000))<>"yes", PipeCalcs!$ER$2:$ER$1000>=m_start, PipeCalcs!$EQ$2:$EQ$1000<=m_end), prob, FILTER(PipeCalcs!$AN$2:$AN$1000,${plArg} PipeCalcs!$AJ$2:$AJ$1000<>"Retainer", PipeCalcs!$IT$2:$IT$1000=TRUE, LOWER(TRIM(PipeCalcs!$DD$2:$DD$1000))<>"yes", PipeCalcs!$ER$2:$ER$1000>=m_start, PipeCalcs!$EQ$2:$EQ$1000<=m_end), split_rev_val, VALUE(REGEXEXTRACT(LOWER(split_str), LOWER(TEXT(m_start, "mmm-yy")) & "\\s*:\\s*(\\-?[0-9\\.]+)")), split_rev_val * prob)`
        : `LET(split_str, FILTER(PipeCalcs!$AE$2:$AE$1000,${plArg} PipeCalcs!$AJ$2:$AJ$1000<>"Retainer", PipeCalcs!$IT$2:$IT$1000=TRUE, LOWER(TRIM(PipeCalcs!$DD$2:$DD$1000))<>"yes", PipeCalcs!$ER$2:$ER$1000>=m_start, PipeCalcs!$EQ$2:$EQ$1000<=m_end), tot_rev, FILTER(PipeCalcs!$AG$2:$AG$1000,${plArg} PipeCalcs!$AJ$2:$AJ$1000<>"Retainer", PipeCalcs!$IT$2:$IT$1000=TRUE, LOWER(TRIM(PipeCalcs!$DD$2:$DD$1000))<>"yes", PipeCalcs!$ER$2:$ER$1000>=m_start, PipeCalcs!$EQ$2:$EQ$1000<=m_end), dir_costs, FILTER(PipeCalcs!$AH$2:$AH$1000,${plArg} PipeCalcs!$AJ$2:$AJ$1000<>"Retainer", PipeCalcs!$IT$2:$IT$1000=TRUE, LOWER(TRIM(PipeCalcs!$DD$2:$DD$1000))<>"yes", PipeCalcs!$ER$2:$ER$1000>=m_start, PipeCalcs!$EQ$2:$EQ$1000<=m_end), prob, FILTER(PipeCalcs!$AN$2:$AN$1000,${plArg} PipeCalcs!$AJ$2:$AJ$1000<>"Retainer", PipeCalcs!$IT$2:$IT$1000=TRUE, LOWER(TRIM(PipeCalcs!$DD$2:$DD$1000))<>"yes", PipeCalcs!$ER$2:$ER$1000>=m_start, PipeCalcs!$EQ$2:$EQ$1000<=m_end), split_rev_val, VALUE(REGEXEXTRACT(LOWER(split_str), LOWER(TEXT(m_start, "mmm-yy")) & "\\s*:\\s*(\\-?[0-9\\.]+)")), (split_rev_val - (dir_costs * (split_rev_val / tot_rev))) * prob)`;
    return `=IF(OR(${B}="", ${C}=""), "", LET(${plLine}
  m_start, ${B},
  m_end, ${C},
  std_sum, ${buildPipeSpreadSumExpr_(metric, pl)},
  split_sum, IF(KeyInfo!$D$16<>"Yes", 0, SUM(ARRAYFORMULA(IFERROR(${splitExpr}, 0)))),
  std_sum + split_sum
))`;
  }

  throw new Error(`Unsupported Calcs column: ${colLetter}`);
}

export function buildRevenueConfFormula() {
  return `=IF(B2="", {"", "", "", "", "", ""}, LET(
  m_start, B2,
  m_end, EOMONTH(B2, 0),
  split_enabled, KeyInfo!$D$16="Yes",
  sp, LOWER(SUBSTITUTE(TRIM(KeyInfo!$D$15), " ", "")),
  is_spread_day, OR(sp="evenbyday", sp="evenbydayflatmonths"),

  child_mask, ARRAYFORMULA((ConfCalcs!$AJ$2:$AJ$5002 = "") * (ConfCalcs!$AP$2:$AP$5002 > 0) * (ConfCalcs!$ER$2:$ER$5002 >= m_start) * (ConfCalcs!$EQ$2:$EQ$5002 <= m_end)),
  has_child, COUNTIF(child_mask, 1) > 0,
  child_keys, IF(has_child, FILTER(ConfCalcs!$A$2:$A$5002 & "|" & ConfCalcs!$B$2:$B$5002, child_mask = 1), {""}),

  parent_mask, ARRAYFORMULA((ConfCalcs!$AJ$2:$AJ$5002 = "Retainer") * (ConfCalcs!$ER$2:$ER$5002 >= m_start) * (ConfCalcs!$EQ$2:$EQ$5002 <= m_end) * IF(has_child, COUNTIF(child_keys, ConfCalcs!$A$2:$A$5002 & "|" & ConfCalcs!$B$2:$B$5002) = 0, 1)),
  proj_mask, ARRAYFORMULA((ConfCalcs!$AJ$2:$AJ$5002 <> "") * (ConfCalcs!$AJ$2:$AJ$5002 <> "Retainer") * (ConfCalcs!$ER$2:$ER$5002 >= m_start) * (ConfCalcs!$EQ$2:$EQ$5002 <= m_end)),

  mask, ARRAYFORMULA((child_mask > 0) + (parent_mask > 0) + (proj_mask > 0)),

  IF(SUM(mask)=0, {"", "", "", "", "", ""},
    ARRAYFORMULA(LET(
      c_client, FILTER(ConfCalcs!$A$2:$A$5002, mask > 0),
      c_job, FILTER(ConfCalcs!$B$2:$B$5002, mask > 0),
      c_raw_type, FILTER(ConfCalcs!$AJ$2:$AJ$5002, mask > 0),
      c_type, IF(c_raw_type="", "Retainer", c_raw_type),

      c_rev_base, FILTER(ConfCalcs!$ET$2:$ET$5002, mask > 0),
      c_inc_base, FILTER(ConfCalcs!$EU$2:$EU$5002, mask > 0),
      c_cost_base, FILTER(ConfCalcs!$EW$2:$EW$5002, mask > 0),

      c_split_str, FILTER(ConfCalcs!$AE$2:$AE$5002, mask > 0),
      c_tot_rev, FILTER(ConfCalcs!$AG$2:$AG$5002, mask > 0),
      c_tot_cost, FILTER(ConfCalcs!$AH$2:$AH$5002, mask > 0),
      c_has_split, FILTER(ConfCalcs!$IT$2:$IT$5002, mask > 0),

      c_jd, FILTER(ConfCalcs!$JD$2:$JD$5002, mask > 0),
      c_je, FILTER(ConfCalcs!$JE$2:$JE$5002, mask > 0),
      c_day_rev, FILTER(ConfCalcs!$IV$2:$IV$5002, mask > 0),
      c_day_inc, FILTER(ConfCalcs!$IW$2:$IW$5002, mask > 0),
      c_flat_rev, FILTER(ConfCalcs!$JB$2:$JB$5002, mask > 0),
      c_flat_inc, FILTER(ConfCalcs!$JC$2:$JC$5002, mask > 0),

      c_ov, IF((c_je < m_start) + (c_jd > m_end) + NOT(ISNUMBER(c_jd)) + NOT(ISNUMBER(c_je)), 0, IF(c_je < m_end, c_je, m_end) - IF(c_jd > m_start, c_jd, m_start) + 1),
      c_mult, IF(sp="evenbyday", c_ov, c_ov / (m_end - m_start + 1)),
      spread_rev, IF(sp="evenbyday", c_mult * c_day_rev, c_mult * c_flat_rev),
      spread_inc, IF(sp="evenbyday", c_mult * c_day_inc, c_mult * c_flat_inc),
      spread_cost, spread_rev - spread_inc,

      m_str, TEXT(m_start, "mmm-yy"),
      is_split, (c_type <> "Retainer") * (c_has_split = TRUE) * split_enabled,
      use_spread, (c_type <> "Retainer") * (is_split = 0) * is_spread_day,

      split_rev_val, IFERROR(VALUE(REGEXEXTRACT(LOWER(c_split_str), LOWER(m_str) & "\\s*:\\s*(\\-?[0-9\\.]+)")), 0),
      split_cost_val, IFERROR(c_tot_cost * (split_rev_val / c_tot_rev), 0),
      split_inc_val, split_rev_val - split_cost_val,

      final_rev, IF(is_split, split_rev_val, IF(use_spread, spread_rev, c_rev_base)),
      final_inc, IF(is_split, split_inc_val, IF(use_spread, spread_inc, c_inc_base)),
      final_cost, IF(is_split, split_cost_val, IF(use_spread, spread_cost, c_cost_base)),

      HSTACK(c_client, c_job, c_type, final_rev, final_inc, final_cost)
    ))
  )
))`;
}

export function buildRevenuePipeFormula() {
  return `=IF(B2="", {"", "", "", "", "", ""}, LET(
  m_start, B2,
  m_end, EOMONTH(B2, 0),
  split_enabled, KeyInfo!$D$16="Yes",
  sp, LOWER(SUBSTITUTE(TRIM(KeyInfo!$D$15), " ", "")),
  is_spread_day, OR(sp="evenbyday", sp="evenbydayflatmonths"),

  mask, ARRAYFORMULA((PipeCalcs!$AJ$2:$AJ$1000 <> "") * (PipeCalcs!$EQ$2:$EQ$1000 <= m_end) * (PipeCalcs!$ER$2:$ER$1000 >= m_start) * (LOWER(TRIM(PipeCalcs!$DD$2:$DD$1000)) <> "yes") * (PipeCalcs!$AN$2:$AN$1000 > 0)),

  IF(SUM(mask)=0, {"", "", "", "", "", ""},
    ARRAYFORMULA(LET(
      c_client, FILTER(PipeCalcs!$A$2:$A$1000, mask > 0),
      c_job, FILTER(PipeCalcs!$B$2:$B$1000, mask > 0),
      c_type, FILTER(PipeCalcs!$AJ$2:$AJ$1000, mask > 0),

      c_rev_base, FILTER(PipeCalcs!$FL$2:$FL$1000, mask > 0),
      c_inc_base, FILTER(PipeCalcs!$FM$2:$FM$1000, mask > 0),
      c_cost_base, FILTER(PipeCalcs!$FO$2:$FO$1000, mask > 0),

      c_split_str, FILTER(PipeCalcs!$AE$2:$AE$1000, mask > 0),
      c_tot_rev, FILTER(PipeCalcs!$AG$2:$AG$1000, mask > 0),
      c_tot_cost, FILTER(PipeCalcs!$AH$2:$AH$1000, mask > 0),
      c_prob, FILTER(PipeCalcs!$AN$2:$AN$1000, mask > 0),
      c_has_split, FILTER(PipeCalcs!$IT$2:$IT$1000, mask > 0),

      c_jd, FILTER(PipeCalcs!$JD$2:$JD$1000, mask > 0),
      c_je, FILTER(PipeCalcs!$JE$2:$JE$1000, mask > 0),
      c_day_rev, FILTER(PipeCalcs!$IV$2:$IV$1000, mask > 0),
      c_day_inc, FILTER(PipeCalcs!$IW$2:$IW$1000, mask > 0),
      c_flat_rev, FILTER(PipeCalcs!$JB$2:$JB$1000, mask > 0),
      c_flat_inc, FILTER(PipeCalcs!$JC$2:$JC$1000, mask > 0),

      c_ov, IF((c_je < m_start) + (c_jd > m_end) + NOT(ISNUMBER(c_jd)) + NOT(ISNUMBER(c_je)), 0, IF(c_je < m_end, c_je, m_end) - IF(c_jd > m_start, c_jd, m_start) + 1),
      c_mult, IF(sp="evenbyday", c_ov, c_ov / (m_end - m_start + 1)),
      spread_rev, IF(sp="evenbyday", c_mult * c_day_rev, c_mult * c_flat_rev),
      spread_inc, IF(sp="evenbyday", c_mult * c_day_inc, c_mult * c_flat_inc),
      spread_cost, spread_rev - spread_inc,

      m_str, TEXT(m_start, "mmm-yy"),
      is_split, (c_type <> "Retainer") * (c_has_split = TRUE) * split_enabled,
      use_spread, (c_type <> "Retainer") * (is_split = 0) * is_spread_day,

      split_raw_rev, IFERROR(VALUE(REGEXEXTRACT(LOWER(c_split_str), LOWER(m_str) & "\\s*:\\s*(\\-?[0-9\\.]+)")), 0),
      split_raw_cost, IFERROR(c_tot_cost * (split_raw_rev / c_tot_rev), 0),

      split_rev_val, split_raw_rev * c_prob,
      split_cost_val, split_raw_cost * c_prob,
      split_inc_val, split_rev_val - split_cost_val,

      final_rev, IF(is_split, split_rev_val, IF(use_spread, spread_rev, c_rev_base)),
      final_inc, IF(is_split, split_inc_val, IF(use_spread, spread_inc, c_inc_base)),
      final_cost, IF(is_split, split_cost_val, IF(use_spread, spread_cost, c_cost_base)),

      HSTACK(c_client, c_job, c_type, final_rev, final_inc, final_cost)
    ))
  )
))`;
}

function hasBalancedParens_(formula) {
  let depth = 0;
  let inQuotes = false;
  for (let i = 0; i < formula.length; i++) {
    const ch = formula[i];
    if (ch === '"') {
      if (inQuotes && formula[i + 1] === '"') {
        i++;
        continue;
      }
      inQuotes = !inQuotes;
    } else if (!inQuotes) {
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth < 0) return false;
      }
    }
  }
  return depth === 0 && !inQuotes;
}

export function assertGeneratedFormulasValid() {
  const confHelpers = buildConfCalcsHelperFormulas();
  const pipeHelpers = buildPipeCalcsHelperFormulas();
  const calcsEntries = Object.keys(EXPECTED_CALCS_HEADERS).map((col) => ({
    label: `Calcs!${col}2`,
    f: buildCalcsFormula(col, 2),
  }));
  const entries = [
    ...confHelpers.map((f, i) => ({ label: `ConfCalcs[${i}]`, f })),
    ...pipeHelpers.map((f, i) => ({ label: `PipeCalcs[${i}]`, f })),
    ...calcsEntries,
    { label: "RevenueConf!A6", f: buildRevenueConfFormula() },
    { label: "RevenuePipe!A6", f: buildRevenuePipeFormula() },
  ];

  for (const { label, f } of entries) {
    if (typeof f !== "string" || !f.startsWith("=")) {
      throw new Error(`Invalid formula string at ${label}`);
    }
    if (/:[\$]?\d+\b/.test(f)) {
      throw new Error(`Row-only range endpoint detected in ${label}: ${f.match(/:[\$]?\d+\b/)?.[0]}`);
    }
    if (/\bN\([A-Z]{1,3}\d+:/.test(f)) {
      throw new Error(`N(range) detected inside array/range context in ${label}`);
    }
    if (!hasBalancedParens_(f)) {
      throw new Error(`Unbalanced parentheses or quotes in ${label}`);
    }
  }
  for (const { label, f } of [...confHelpers.map((x, i) => ({ label: `ConfCalcs[${i}]`, f: x })), ...pipeHelpers.map((x, i) => ({ label: `PipeCalcs[${i}]`, f: x }))]) {
    if (/\bMAP\s*\(/i.test(f)) {
      throw new Error(`MAP() detected in helper column ${label}`);
    }
  }
  for (const { label, f } of calcsEntries) {
    const stdMatch = f.match(/std_sum,\s*LET\(\s*sp,[\s\S]*?IF\(OR\(sp="evenbyday", sp="evenbydayflatmonths"\),([\s\S]*?)\n\s*\)\n\s*\)/);
    if (!stdMatch) {
      throw new Error(`Missing std_sum spread check in ${label}`);
    }
    const trueBranch = stdMatch[1];
    if (/FILTER\s*\(|ARRAYFORMULA\s*\(/i.test(trueBranch)) {
      throw new Error(`Disallowed FILTER/ARRAYFORMULA inside std_sum in ${label}`);
    }
    if (!/SUMIFS\s*\(/i.test(trueBranch)) {
      throw new Error(`Expected native SUMIFS inside std_sum in ${label}`);
    }
  }
  return entries.length;
}

function findSheetFormulaErrors(values2d) {
  const errs = [];
  for (let r = 0; r < (values2d || []).length; r++) {
    const row = values2d[r] || [];
    for (let c = 0; c < row.length; c++) {
      const s = String(row[c] ?? "").trim();
      if (SHEET_ERROR_RE.test(s)) errs.push({ r: r + 1, c: c + 1, value: s });
    }
  }
  return errs;
}

function buildCalcsColumnBlock(colLetter, startRow = 2, endRow = 37) {
  const rows = [];
  for (let r = startRow; r <= endRow; r++) {
    rows.push([buildCalcsFormula(colLetter, r)]);
  }
  return rows;
}

async function applyTargetSheet({ rawSheets, target, apply }) {
  const { name, sheetId } = target;
  const meta = await rawSheets.spreadsheets.get({
    spreadsheetId: sheetId,
    fields: "sheets(properties(sheetId,title,gridProperties))",
  });
  const sheetByName = new Map(
    (meta.data.sheets || []).map((s) => [s.properties.title, s.properties])
  );
  for (const requiredTab of ["Calcs", "ConfCalcs", "PipeCalcs", "RevenueConf", "RevenuePipe"]) {
    if (!sheetByName.has(requiredTab)) {
      throw new Error(`${name}: missing required tab '${requiredTab}'`);
    }
  }

  const headerRes = await rawSheets.spreadsheets.values.batchGet({
    spreadsheetId: sheetId,
    ranges: ["'Calcs'!A1:JH1", "'Calcs'!K2:K45", "'Calcs'!E2:E45"],
    valueRenderOption: "FORMULA",
  });
  const calcsH = headerRes.data.valueRanges[0].values?.[0] || [];
  const mismatches = [];
  for (const [col, expected] of Object.entries(EXPECTED_CALCS_HEADERS)) {
    const actual = String(calcsH[colLetterToIdx0(col)] || "").trim();
    if (actual !== expected) {
      mismatches.push(`${col}: expected "${expected}", got "${actual}"`);
    }
  }
  if (mismatches.length > 0) {
    throw new Error(`${name}: Calcs header mismatch (${mismatches.join("; ")})`);
  }

  const confProps = sheetByName.get("ConfCalcs");
  const pipeProps = sheetByName.get("PipeCalcs");
  const needExpandConf = (confProps?.gridProperties?.columnCount || 0) < MIN_CONF_HELPER_COL_COUNT;
  const needExpandPipe = (pipeProps?.gridProperties?.columnCount || 0) < MIN_PIPE_HELPER_COL_COUNT;

  if (!apply) {
    return {
      name,
      sheetId,
      mode: "dry-run",
      headerOk: true,
      needExpandConf,
      needExpandPipe,
      updates: 2 + 27 + 2,
      errors: [],
    };
  }

  const gridExpandReqs = [];
  if (needExpandConf) {
    gridExpandReqs.push({
      updateSheetProperties: {
        properties: {
          sheetId: confProps.sheetId,
          gridProperties: {
            rowCount: confProps.gridProperties.rowCount,
            columnCount: MIN_CONF_HELPER_COL_COUNT,
          },
        },
        fields: "gridProperties.columnCount",
      },
    });
  }
  if (needExpandPipe) {
    gridExpandReqs.push({
      updateSheetProperties: {
        properties: {
          sheetId: pipeProps.sheetId,
          gridProperties: {
            rowCount: pipeProps.gridProperties.rowCount,
            columnCount: MIN_PIPE_HELPER_COL_COUNT,
          },
        },
        fields: "gridProperties.columnCount",
      },
    });
  }
  if (gridExpandReqs.length > 0) {
    await rawSheets.spreadsheets.batchUpdate({
      spreadsheetId: sheetId,
      requestBody: { requests: gridExpandReqs },
    });
  }

  const dataUpdates = [
    {
      range: "'ConfCalcs'!IT1:JM2",
      values: [CONF_HELPER_HEADERS, buildConfCalcsHelperFormulas()],
    },
    {
      range: "'PipeCalcs'!IT1:JP2",
      values: [PIPE_HELPER_HEADERS, buildPipeCalcsHelperFormulas()],
    },
    ...Object.keys(EXPECTED_CALCS_HEADERS).map((col) => ({
      range: `'Calcs'!${col}2:${col}37`,
      values: buildCalcsColumnBlock(col, 2, 37),
    })),
    {
      range: "'RevenueConf'!A6",
      values: [[buildRevenueConfFormula()]],
    },
    {
      range: "'RevenuePipe'!A6",
      values: [[buildRevenuePipeFormula()]],
    },
  ];

  await rawSheets.spreadsheets.values.batchUpdate({
    spreadsheetId: sheetId,
    requestBody: {
      valueInputOption: "USER_ENTERED",
      data: dataUpdates,
    },
  });

  await new Promise((r) => setTimeout(r, 1500));

  if (sheetByName.has("Cash")) {
    const tailRes = await rawSheets.spreadsheets.values.batchGet({
      spreadsheetId: sheetId,
      ranges: ["'Cash'!AK4", "'Cash'!AK45"],
      valueRenderOption: "FORMULA",
    });
    const tailUpdates = [];
    for (const vr of tailRes.data.valueRanges || []) {
      const f = vr.values?.[0]?.[0];
      if (typeof f === "string" && f.startsWith("=")) {
        tailUpdates.push({ range: vr.range, values: [[f]] });
      }
    }
    if (tailUpdates.length > 0) {
      await rawSheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetId,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: tailUpdates,
        },
      });
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  let verifyRes = null;
  let lastVerifyErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      verifyRes = await rawSheets.spreadsheets.values.batchGet({
        spreadsheetId: sheetId,
        ranges: [
          "'ConfCalcs'!IT2:JM2",
          "'PipeCalcs'!IT2:JP2",
          "'Calcs'!E2:N37",
          "'Calcs'!AL2:AL37",
          "'Calcs'!HT2:JH37",
          "'RevenueConf'!A6:F12",
          "'RevenuePipe'!A6:F12",
        ],
        valueRenderOption: "UNFORMATTED_VALUE",
      });
      lastVerifyErr = null;
      break;
    } catch (err) {
      lastVerifyErr = err;
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 3000 * attempt));
      }
    }
  }
  if (lastVerifyErr) throw lastVerifyErr;

  const errorDetails = [];
  for (const vr of verifyRes.data.valueRanges || []) {
    const errs = findSheetFormulaErrors(vr.values || []);
    if (errs.length > 0) {
      errorDetails.push({ range: vr.range, count: errs.length, first: errs[0] });
    }
  }

  return {
    name,
    sheetId,
    mode: "applied",
    headerOk: true,
    expandedConf: needExpandConf,
    expandedPipe: needExpandPipe,
    updates: dataUpdates.length,
    errors: errorDetails,
  };
}

function parseArgs(argv) {
  const opts = {
    apply: false,
    all: false,
    includeArchived: false,
    templateOnly: false,
    client: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") opts.apply = true;
    else if (a === "--dry-run") opts.apply = false;
    else if (a === "--all") opts.all = true;
    else if (a === "--include-archived") opts.includeArchived = true;
    else if (a === "--template-only") opts.templateOnly = true;
    else if (a.startsWith("--client=")) opts.client = a.slice("--client=".length).trim();
    else if (a === "--client" && argv[i + 1]) opts.client = String(argv[++i]).trim();
  }
  return opts;
}

async function main() {
  loadEnvLocalIfNeeded();
  assertGeneratedFormulasValid();
  const opts = parseArgs(process.argv.slice(2));
  const [{ getSupabaseAdmin }, { getPrimaryRawGoogleClients }, { redisClient }] = await Promise.all([
    import("../services/supabaseClient.js"),
    import("../services/sheetsClient.js"),
    import("../services/redisClient.js"),
  ]);

  try {
    const sb = getSupabaseAdmin();
    const { rawSheets } = getPrimaryRawGoogleClients();

    const { data: sysRow } = await sb
      .from("system_config")
      .select("value")
      .eq("key", "client_provisioning_templates")
      .maybeSingle();
    const clientTemplateId = String(sysRow?.value?.clientTemplateId || DEFAULT_CLIENT_TEMPLATE_ID).trim();

    const { data: clients, error: clErr } = await sb
      .from("clients")
      .select("id, client_name, client_sheet_id, status, metadata")
      .order("client_name");
    if (clErr) throw clErr;

    const targets = [];
    if (opts.templateOnly) {
      targets.push({ name: "CLIENT_TEMPLATE", sheetId: clientTemplateId });
    } else if (opts.client) {
      const match = (clients || []).find(
        (c) => String(c.client_name || "").trim().toLowerCase() === opts.client.toLowerCase()
      );
      if (!match) throw new Error(`Client '${opts.client}' not found in Supabase.`);
      if (!match.client_sheet_id || String(match.client_sheet_id).startsWith("sb-")) {
        throw new Error(`Client '${match.client_name}' uses virtual sheet ID (${match.client_sheet_id}).`);
      }
      targets.push({ name: match.client_name, sheetId: match.client_sheet_id });
    } else {
      if (opts.all) {
        targets.push({ name: "CLIENT_TEMPLATE", sheetId: clientTemplateId });
      }
      for (const c of clients || []) {
        if (!c.client_sheet_id || String(c.client_sheet_id).startsWith("sb-")) continue;
        const effStatus = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
        if (effStatus !== "live" && !opts.includeArchived) continue;
        targets.push({ name: `${c.client_name} (${effStatus})`, sheetId: c.client_sheet_id });
      }
    }

    console.log(
      `\n[${opts.apply ? "APPLY" : "DRY-RUN"}] Processing ${targets.length} Google Sheet(s)...\n`
    );

    const results = [];
    for (const target of targets) {
      const r = await applyTargetSheet({ rawSheets, target, apply: opts.apply });
      results.push(r);
      console.log(
        `  ${r.errors.length === 0 ? "OK" : "ERROR"} | ${r.name} | mode=${r.mode} | expandedPipe=${Boolean(r.expandedPipe)} | updates=${r.updates} | errors=${r.errors.length}${r.errors.length ? " " + JSON.stringify(r.errors) : ""}`
      );
    }

    const totalErr = results.reduce((n, r) => n + r.errors.length, 0);
    if (totalErr > 0) {
      process.exitCode = 1;
    }
  } finally {
    try {
      if (redisClient?.isOpen && typeof redisClient.quit === "function") {
        await redisClient.quit().catch(() => {});
      }
    } catch {}
  }
}

const isCliEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() ===
    path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")).toLowerCase();

if (isCliEntry) {
  main().catch((err) => {
    console.error("update-sheets-revenue-spread-formulas failed:", err);
    process.exitCode = 1;
  });
}

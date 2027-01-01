/**
 * ============================================================================
 * WAVE 10 UNIFIED DUAL DIRECT COSTS — SHEET FORMULA BUILDERS (`v10.0`)
 * ============================================================================
 * Pure JS module (zero Sheets/Supabase imports).
 * Universal paired Client Google Sheet layout (`Rule 17`):
 *   - `KeyInfo!D8`  = `Use direct contractor costs?` ("Yes" | "No")
 *   - `KeyInfo!D9`  = `Setup warning` ("OK")
 *   - `KeyInfo!D11` = `Use direct pass-through costs?` ("Yes" | "No")
 *   - `KeyInfo!D12` = `Job costing %` (decimal ratio 0..10, e.g. 0.72727273)
 *   - `KeyInfo!D13` = "" (retired contractor day rate)
 *   - `Confirmed` / `Pipeline`:
 *       Col K (idx 10): Direct contractor costs
 *       Col M (idx 12): Retired (`""`, always hidden)
 *       Col N (idx 13): Equiv. contractor costs (`=IF(OR(AG{r}="",KeyInfo!$D$12=0),"",MAX(0,AG{r}-MAX(0,N(Q{r})))*KeyInfo!$D$12)`)
 *       Col O (idx 14): Contractor costs check (`=IF(AND(N{r}="",K{r}=""),"",N(N{r})-N(K{r}))`)
 *       Col Q (idx 16): Direct pass-through costs
 *       Col AG (idx 32): Revenue
 *       Col AH (idx 33): Total direct costs (`=IF(N(K{r})+N(Q{r})=0,"",N(K{r})+N(Q{r}))`)
 * ============================================================================
 */

export const WAVE10_JOB_COL_HEADERS = Object.freeze({
  10: "Direct contractor costs",
  12: "",
  13: "Equiv. contractor costs",
  14: "Contractor costs check",
  16: "Direct pass-through costs",
  33: "Total direct costs",
});

export function isWave10GrossAutoColKFormula(formulaStr) {
  if (typeof formulaStr !== "string" || !formulaStr.trim().startsWith("=")) return false;
  const s = formulaStr.trim().replace(/\s+/g, "").toLowerCase();
  return /^=if\(\$?ag\$?\d+="",\s*"",\s*(?:max\(0,\$?ag\$?\d+-n\(\$?q\$?\d+\)\)|\$?ag\$?\d+)\*keyinfo!\$?d\$?12\)$/.test(s);
}

export function isWave10GrossEquivColNFormula(formulaStr) {
  if (typeof formulaStr !== "string" || !formulaStr.trim().startsWith("=")) return false;
  const s = formulaStr.trim().replace(/\s+/g, "").toLowerCase();
  return /^=if\(or\(\$?ag\$?\d+="",keyinfo!\$?d\$?12=0\),"",(?:max\(0,\$?ag\$?\d+-n\(\$?q\$?\d+\)\)|\$?ag\$?\d+)\*keyinfo!\$?d\$?12\)$/.test(s);
}

export function buildWave10JobRowFormulas(row1) {
  const r = Math.max(2, Math.trunc(Number(row1) || 2));
  return {
    equivContractorFormula: `=IF(OR(AG${r}="",KeyInfo!$D$12=0),"",MAX(0,AG${r}-MAX(0,N(Q${r})))*KeyInfo!$D$12)`,
    contractorCheckFormula: `=IF(AND(N${r}="",K${r}=""),"",N(N${r})-N(K${r}))`,
    totalDirectCostsFormula: `=IF(N(K${r})+N(Q${r})=0,"",N(K${r})+N(Q${r}))`,
    autoContractorFormula: `=IF(AG${r}="","",MAX(0,AG${r}-MAX(0,N(Q${r})))*KeyInfo!$D$12)`,
  };
}

export function buildWave10PerformanceR30Formula(colLetter) {
  return `=IF(KeyInfo!$B$16="No","",IF(KeyInfo!$B$15="Income",Outgoings!${colLetter}227,${colLetter}18))`;
}

export function buildWave10PerformanceR31Formula(colLetter) {
  return `=IF(KeyInfo!$B$16="No","",IF(KeyInfo!$B$15="Income","",Outgoings!${colLetter}227))`;
}

export function buildWave10PerformanceR41Formula(colLetter) {
  return `=IF(KeyInfo!$B$16="No",IF(KeyInfo!$B$15="Income",Outgoings!${colLetter}227,Outgoings!${colLetter}227+${colLetter}18),Outgoings!${colLetter}228)`;
}

export function buildWave10OutgoingsR111Formula(colLetter, hasRow119 = false) {
  const divExpr = hasRow119
    ? `(${colLetter}$118*$E$118+${colLetter}$119*$E$119)`
    : `(${colLetter}$118*$E$118)`;
  return `=IF(OR($A$112=0,KeyInfo!$B$16="No"),"",IF(${colLetter}112="ZERO",0,MAX(0,(Dashboard!${colLetter}$9*$A$112)-Dashboard!${colLetter}$13-N(Dashboard!${colLetter}$14)-${colLetter}$6-${colLetter}$9-${colLetter}$235-SUMPRODUCT(${colLetter}$12:${colLetter}$110,$E$12:$E$110)-${divExpr})))`;
}

export function resolveWave10JobColumnVisibility({
  useDirectContractorCosts = false,
  useDirectPassthroughCosts = false,
  jobCostingPct = 0,
  hasNonZeroColK = false,
  hasNonZeroColQ = false,
} = {}) {
  const showK = Boolean(useDirectContractorCosts || hasNonZeroColK);
  const showQ = Boolean(useDirectPassthroughCosts || hasNonZeroColQ);
  const showNO = Number(jobCostingPct) > 0;
  return {
    hideCols0: [
      12, // Col M always hidden (retired Equiv days)
      ...(!showK ? [10] : []),
      ...(!showNO ? [13, 14] : []),
      ...(!showQ ? [16] : []),
    ],
    showCols0: [
      ...(showK ? [10] : []),
      ...(showNO ? [13, 14] : []),
      ...(showQ ? [16] : []),
      33, // Col AH Total direct costs
    ],
  };
}

/**
 * Rewrites `ConfCalcs`, `PipeCalcs`, and `Calcs` formulas that previously
 * subtracted total `AH` (`K + Q`) so `Income` and `Performance!R13:R18`
 * deduct ONLY `Col Q` (`Direct pass-through costs`).
 */
export function rewriteCalcsIncomeFormulaToPassthroughColQ(formulaStr) {
  if (typeof formulaStr !== "string" || !formulaStr.trim().startsWith("=")) return formulaStr;
  return formulaStr
    .replace(/\$AH\$2:\$AH\$/g, "$Q$2:$Q$")
    .replace(/(?<![A-Za-z0-9_])AH(\d+):AH(\d+)/g, "Q$1:Q$2")
    .replace(/(?<![A-Za-z0-9_$])AH(\d+)\b/g, "Q$1");
}

export const WAVE10_DASHBOARD_A13_FORMULA = '=IF(AND(KeyInfo!$B$15<>"Income",KeyInfo!$D$11="No",SUM(Performance!G18:AU18)=0),"Hide",Performance!A30)';
export const WAVE10_DASHBOARD_A14_FORMULA = '=IF(KeyInfo!$B$15="Income","Hide",Performance!A31)';

export function isWave10DualDirectCostsHeader(headers) {
  if (!Array.isArray(headers)) return false;
  const h10 = String(headers[10] || "").trim().toLowerCase();
  const h16 = String(headers[16] || "").trim().toLowerCase();
  const h33 = String(headers[33] || "").trim().toLowerCase();
  return h10 === "direct contractor costs" || h16 === "direct pass-through costs" || h33 === "total direct costs";
}

export function buildWave10PerformanceR63Formula(colLetter, monthIdx1Based) {
  const m1 = Math.max(1, Math.trunc(Number(monthIdx1Based) || 1));
  const calcsRow1 = m1 + 1;
  const taxCol = m1 <= 12 ? "G" : m1 <= 24 ? "V" : "AK";
  return `=(${colLetter}57-IF(KeyInfo!$B$15="Income",${colLetter}22-IF(KeyInfo!$D$8="Yes",N(Calcs!KA${calcsRow1}),0),${colLetter}6-(${colLetter}14+IF(KeyInfo!$D$8="Yes",N(Calcs!KA${calcsRow1}),0))))*$${taxCol}$55`;
}

/**
 * Builds exact standalone `Calcs!JZ` (Confirmed contractor costs) or `Calcs!KA`
 * (Pipeline contractor costs @ %) formula aggregating `Col K` directly across
 * retainers (including child-row contractor costs when pass-through is off),
 * standard projects (`EvenByMonth`, `EvenByDay`, `EvenByDayFlatMonths`), and
 * uneven `[SPLIT]` projects (`KeyInfo!$D$16="Yes"`).
 */
export function buildWave10CalcsContractorRollupFormula(_sourceFormula, { row1 = 2, isPipeline = false } = {}) {
  const r = Math.max(2, Math.trunc(Number(row1) || 2));
  if (isPipeline) {
    return `=IF(OR(B${r}="",C${r}=""),"",LET(m_start,B${r},m_end,C${r},sp,LOWER(SUBSTITUTE(TRIM(KeyInfo!$D$15)," ","")),is_day,OR(sp="evenbyday",sp="evenbydayflatmonths"),ret_k,SUMPRODUCT((PipeCalcs!$AJ$2:$AJ$1000="Retainer")*(LOWER(TRIM(PipeCalcs!$DD$2:$DD$1000))<>"yes")*(PipeCalcs!$ER$2:$ER$1000>=m_start)*(PipeCalcs!$EQ$2:$EQ$1000<=m_end)*N(PipeCalcs!$K$2:$K$1000)*N(PipeCalcs!$AN$2:$AN$1000)),std_k,SUM(ARRAYFORMULA(IFERROR(LET(not_spl,(PipeCalcs!$IT$2:$IT$1000<>TRUE)+(KeyInfo!$D$16<>"Yes")>0,ok,(PipeCalcs!$AJ$2:$AJ$1000<>"Retainer")*(PipeCalcs!$AJ$2:$AJ$1000<>"")*not_spl*(LOWER(TRIM(PipeCalcs!$DD$2:$DD$1000))<>"yes")*(PipeCalcs!$ER$2:$ER$1000>=m_start)*(PipeCalcs!$EQ$2:$EQ$1000<=m_end),k_col,IF(ISNUMBER(PipeCalcs!$K$2:$K$1000),PipeCalcs!$K$2:$K$1000,0),prob,IF(ISNUMBER(PipeCalcs!$AN$2:$AN$1000),PipeCalcs!$AN$2:$AN$1000,0),m_cnt,IF(ISNUMBER(PipeCalcs!$IX$2:$IX$1000)*(PipeCalcs!$IX$2:$IX$1000>0),PipeCalcs!$IX$2:$IX$1000,1),jd_n,IF(ISNUMBER(PipeCalcs!$JD$2:$JD$1000),PipeCalcs!$JD$2:$JD$1000,40000),je_n,IF(ISNUMBER(PipeCalcs!$JE$2:$JE$1000),PipeCalcs!$JE$2:$JE$1000,40000),iu_n,IF(ISNUMBER(PipeCalcs!$IU$2:$IU$1000)*(PipeCalcs!$IU$2:$IU$1000>0),PipeCalcs!$IU$2:$IU$1000,1),ja_n,IF(ISNUMBER(PipeCalcs!$JA$2:$JA$1000)*(PipeCalcs!$JA$2:$JA$1000>0),PipeCalcs!$JA$2:$JA$1000,1),same_m,(PipeCalcs!$JF$2:$JF$1000=PipeCalcs!$JG$2:$JG$1000),sm_days,DAY(EOMONTH(jd_n,0)),em_days,DAY(EOMONTH(je_n,0)),ov_d,IF(same_m,je_n-jd_n+1,IF(PipeCalcs!$JF$2:$JF$1000=m_start,sm_days-DAY(jd_n)+1,IF(PipeCalcs!$JG$2:$JG$1000=m_start,DAY(je_n),m_end-m_start+1))),frac,IF(is_day,IF(same_m,1,IF(sp="evenbyday",ov_d/iu_n,IF(PipeCalcs!$JF$2:$JF$1000=m_start,(ov_d/sm_days)/ja_n,IF(PipeCalcs!$JG$2:$JG$1000=m_start,(ov_d/em_days)/ja_n,1/ja_n)))),1/m_cnt),ok*k_col*frac*prob),0))),split_k,IF(KeyInfo!$D$16<>"Yes",0,SUM(ARRAYFORMULA(IFERROR(LET(split_str,FILTER(PipeCalcs!$AE$2:$AE$1000,PipeCalcs!$AJ$2:$AJ$1000<>"Retainer",PipeCalcs!$IT$2:$IT$1000=TRUE,LOWER(TRIM(PipeCalcs!$DD$2:$DD$1000))<>"yes",PipeCalcs!$ER$2:$ER$1000>=m_start,PipeCalcs!$EQ$2:$EQ$1000<=m_end),tot_rev,FILTER(PipeCalcs!$AG$2:$AG$1000,PipeCalcs!$AJ$2:$AJ$1000<>"Retainer",PipeCalcs!$IT$2:$IT$1000=TRUE,LOWER(TRIM(PipeCalcs!$DD$2:$DD$1000))<>"yes",PipeCalcs!$ER$2:$ER$1000>=m_start,PipeCalcs!$EQ$2:$EQ$1000<=m_end),k_amt,FILTER(PipeCalcs!$K$2:$K$1000,PipeCalcs!$AJ$2:$AJ$1000<>"Retainer",PipeCalcs!$IT$2:$IT$1000=TRUE,LOWER(TRIM(PipeCalcs!$DD$2:$DD$1000))<>"yes",PipeCalcs!$ER$2:$ER$1000>=m_start,PipeCalcs!$EQ$2:$EQ$1000<=m_end),prob,FILTER(PipeCalcs!$AN$2:$AN$1000,PipeCalcs!$AJ$2:$AJ$1000<>"Retainer",PipeCalcs!$IT$2:$IT$1000=TRUE,LOWER(TRIM(PipeCalcs!$DD$2:$DD$1000))<>"yes",PipeCalcs!$ER$2:$ER$1000>=m_start,PipeCalcs!$EQ$2:$EQ$1000<=m_end),split_rev_val,VALUE(REGEXEXTRACT(LOWER(split_str),LOWER(TEXT(m_start,"mmm-yy"))&"\\s*:\\s*(\\-?[0-9\\.]+)")),(IF(ISNUMBER(k_amt),k_amt,0)*(split_rev_val/tot_rev))*prob),0)))),ret_k+std_k+split_k))`;
  }
  return `=IF(OR(B${r}="",C${r}=""),"",LET(m_start,B${r},m_end,C${r},sp,LOWER(SUBSTITUTE(TRIM(KeyInfo!$D$15)," ","")),is_day,OR(sp="evenbyday",sp="evenbydayflatmonths"),c_mask,ARRAYFORMULA((ConfCalcs!$AJ$2:$AJ$5002="")*(ConfCalcs!$ES$2:$ES$5002>0)*(ConfCalcs!$ER$2:$ER$5002>=m_start)*(ConfCalcs!$EQ$2:$EQ$5002<=m_end)),has_child,COUNTIF(c_mask,1)>0,child_k,IF(KeyInfo!$D$8="Yes",SUM(ARRAYFORMULA(IFERROR(c_mask*((IF(ISNUMBER(ConfCalcs!$BY$2:$BY$5002),ConfCalcs!$BY$2:$BY$5002,0)+IF(ISNUMBER(ConfCalcs!$CF$2:$CF$5002),ConfCalcs!$CF$2:$CF$5002,0)+IF(ISNUMBER(ConfCalcs!$CM$2:$CM$5002),ConfCalcs!$CM$2:$CM$5002,0))/IF(ConfCalcs!$ES$2:$ES$5002>0,ConfCalcs!$ES$2:$ES$5002,1)),0))),0),parent_k,IF(has_child,LET(ck,FILTER(ConfCalcs!$A$2:$A$5002&"|"&ConfCalcs!$B$2:$B$5002,c_mask=1),SUM(IFERROR(FILTER(N(ConfCalcs!$K$2:$K$5002),(ConfCalcs!$AJ$2:$AJ$5002="Retainer")*(ConfCalcs!$ER$2:$ER$5002>=m_start)*(ConfCalcs!$EQ$2:$EQ$5002<=m_end)*(COUNTIF(ck,ConfCalcs!$A$2:$A$5002&"|"&ConfCalcs!$B$2:$B$5002)=0)),0))),SUMIFS(ConfCalcs!$K$2:$K$5002,ConfCalcs!$AJ$2:$AJ$5002,"Retainer",ConfCalcs!$ER$2:$ER$5002,">="&m_start,ConfCalcs!$EQ$2:$EQ$5002,"<="&m_end)),std_k,SUM(ARRAYFORMULA(IFERROR(LET(not_spl,(ConfCalcs!$IT$2:$IT$5002<>TRUE)+(KeyInfo!$D$16<>"Yes")>0,ok,(ConfCalcs!$AJ$2:$AJ$5002<>"Retainer")*(ConfCalcs!$AJ$2:$AJ$5002<>"")*not_spl*(ConfCalcs!$ER$2:$ER$5002>=m_start)*(ConfCalcs!$EQ$2:$EQ$5002<=m_end),k_col,IF(ISNUMBER(ConfCalcs!$K$2:$K$5002),ConfCalcs!$K$2:$K$5002,0),m_cnt,IF(ISNUMBER(ConfCalcs!$IX$2:$IX$5002)*(ConfCalcs!$IX$2:$IX$5002>0),ConfCalcs!$IX$2:$IX$5002,1),jd_n,IF(ISNUMBER(ConfCalcs!$JD$2:$JD$5002),ConfCalcs!$JD$2:$JD$5002,40000),je_n,IF(ISNUMBER(ConfCalcs!$JE$2:$JE$5002),ConfCalcs!$JE$2:$JE$5002,40000),iu_n,IF(ISNUMBER(ConfCalcs!$IU$2:$IU$5002)*(ConfCalcs!$IU$2:$IU$5002>0),ConfCalcs!$IU$2:$IU$5002,1),ja_n,IF(ISNUMBER(ConfCalcs!$JA$2:$JA$5002)*(ConfCalcs!$JA$2:$JA$5002>0),ConfCalcs!$JA$2:$JA$5002,1),same_m,(ConfCalcs!$JF$2:$JF$5002=ConfCalcs!$JG$2:$JG$5002),sm_days,DAY(EOMONTH(jd_n,0)),em_days,DAY(EOMONTH(je_n,0)),ov_d,IF(same_m,je_n-jd_n+1,IF(ConfCalcs!$JF$2:$JF$5002=m_start,sm_days-DAY(jd_n)+1,IF(ConfCalcs!$JG$2:$JG$5002=m_start,DAY(je_n),m_end-m_start+1))),frac,IF(is_day,IF(same_m,1,IF(sp="evenbyday",ov_d/iu_n,IF(ConfCalcs!$JF$2:$JF$5002=m_start,(ov_d/sm_days)/ja_n,IF(ConfCalcs!$JG$2:$JG$5002=m_start,(ov_d/em_days)/ja_n,1/ja_n)))),1/m_cnt),ok*k_col*frac),0))),split_k,IF(KeyInfo!$D$16<>"Yes",0,SUM(ARRAYFORMULA(IFERROR(LET(split_str,FILTER(ConfCalcs!$AE$2:$AE$5002,ConfCalcs!$AJ$2:$AJ$5002<>"Retainer",ConfCalcs!$IT$2:$IT$5002=TRUE,ConfCalcs!$ER$2:$ER$5002>=m_start,ConfCalcs!$EQ$2:$EQ$5002<=m_end),tot_rev,FILTER(ConfCalcs!$AG$2:$AG$5002,ConfCalcs!$AJ$2:$AJ$5002<>"Retainer",ConfCalcs!$IT$2:$IT$5002=TRUE,ConfCalcs!$ER$2:$ER$5002>=m_start,ConfCalcs!$EQ$2:$EQ$5002<=m_end),k_amt,FILTER(ConfCalcs!$K$2:$K$5002,ConfCalcs!$AJ$2:$AJ$5002<>"Retainer",ConfCalcs!$IT$2:$IT$5002=TRUE,ConfCalcs!$ER$2:$ER$5002>=m_start,ConfCalcs!$EQ$2:$EQ$5002<=m_end),split_rev_val,VALUE(REGEXEXTRACT(LOWER(split_str),LOWER(TEXT(m_start,"mmm-yy"))&"\\s*:\\s*(\\-?[0-9\\.]+)")),IF(ISNUMBER(k_amt),k_amt,0)*(split_rev_val/tot_rev)),0)))),child_k+parent_k+std_k+split_k))`;
}

/**
 * `ConfCalcs` / `PipeCalcs` col `EP` (Income = Revenue - Direct pass-through costs).
 */
export function buildWave10ConfCalcsEpFormula(row1) {
  const r = Math.max(2, Math.trunc(Number(row1) || 2));
  return `=AG${r}-N(Q${r})`;
}

/**
 * `ConfCalcs` col `EU` (Income pm): child rows deduct pass-through expenses only
 * when pass-through costs are enabled without contractor costs; parent rows use `EP`.
 */
export function buildWave10ConfCalcsEuFormula(row1) {
  const r = Math.max(2, Math.trunc(Number(row1) || 2));
  return `=IFERROR(IF(AJ${r}="",IF(EQ${r}<>"",ET${r}-IF(AND(KeyInfo!$D$11="Yes",KeyInfo!$D$8="No"),(N(BY${r})+N(CF${r})+N(CM${r}))/MAX(1,ES${r}),0),0),IF(LOWER(AJ${r})="project",EP${r}/ES${r},EP${r})),0)`;
}

/**
 * `Outgoings!R9` (Delivery contractor costs from jobs): always pulls `Col K`
 * contractor rollups from `Calcs!JZ` (Confirmed) + `Calcs!KA` (Pipeline @ %)
 * whenever `Use direct contractor costs?` (`KeyInfo!$D$8`) = `"Yes"`, under
 * BOTH `Revenue` focus and `Income` focus.
 */
export function buildWave10OutgoingsR9Formula(monthIdx1Based) {
  const row1 = Math.max(2, Math.trunc(Number(monthIdx1Based) || 1) + 1);
  return `=IF(KeyInfo!$D$8="Yes",N(Calcs!JZ${row1})+N(Calcs!KA${row1}),0)`;
}

/**
 * Canonical Wave 10 `Performance` & `Dashboard` label formulas.
 */
export const WAVE10_PERFORMANCE_LABEL_FORMULAS = Object.freeze({
  A12: "Direct pass-through costs",
  A13: "Confirmed direct pass-through costs",
  A14: "Pipeline direct pass-through costs",
  A15: "NB to find direct pass-through costs",
  A18: "Total direct pass-through costs",
  A30: '=IF(KeyInfo!$B$16="No","",IF(KeyInfo!$B$15="Income","Other expenses - delivery","Direct pass-through costs"))',
  A31: '=IF(KeyInfo!$B$16="No","",IF(KeyInfo!$B$15="Income","","Other expenses - delivery"))',
});

/**
 * Enriches a Wave 10 job object before `projectRelationalModelToTabGrid`:
 * - Leaves `Col M` (`12`) blank/retired
 * - Applies `Col K` auto-formula `=IF(AG{r}="","",MAX(0,AG{r}-MAX(0,N(Q{r})))*KeyInfo!$D$12)` when
 *   `useDirectContractorCosts && jobCostingPct > 0 && !job_costing_opt_out`
 *   and no explicit override is present
 * - Upgrades stale gross `AG{r}*KeyInfo!$D$12` auto-formulas while keeping custom formulas intact
 * - Projects `Col N`, `Col O`, `Col AH` Wave 10 formulas cleanly
 */
export function enrichWave10JobForSheetBridgeProjection(job, baseRow, dcCfg = {}, { optOut = false } = {}) {
  const r = Math.max(2, Math.trunc(Number(baseRow) || 2));
  const f = buildWave10JobRowFormulas(r);
  const nextCustom = { ...(job.custom_formulas || {}) };
  delete nextCustom["0:12"];
  delete nextCustom["fg:0:12"];
  nextCustom["0:13"] = f.equivContractorFormula;
  nextCustom["0:14"] = f.contractorCheckFormula;
  nextCustom["0:33"] = f.totalDirectCostsFormula;

  const isStaleGrossK = typeof nextCustom["0:10"] === "string" && isWave10GrossAutoColKFormula(nextCustom["0:10"]);
  if (isStaleGrossK) {
    if (dcCfg.useDirectContractorCosts && Number(dcCfg.jobCostingPct) > 0 && !optOut) {
      nextCustom["0:10"] = f.autoContractorFormula;
    } else {
      delete nextCustom["0:10"];
    }
  }

  const hasExplicitK =
    (job.jc_contractor_costs !== null && job.jc_contractor_costs !== undefined && String(job.jc_contractor_costs).trim() !== "") ||
    (typeof nextCustom["0:10"] === "string" && nextCustom["0:10"].trim().startsWith("="));
  if (!hasExplicitK && dcCfg.useDirectContractorCosts && Number(dcCfg.jobCostingPct) > 0 && !optOut) {
    nextCustom["0:10"] = f.autoContractorFormula;
  }

  const nextRawScalars =
    job.raw_scalars && typeof job.raw_scalars === "object" && !Array.isArray(job.raw_scalars)
      ? { ...job.raw_scalars }
      : {};
  delete nextRawScalars["12"];
  if (job.jc_contractor_costs === null || job.jc_contractor_costs === undefined) {
    delete nextRawScalars["10"];
  }
  if (job.jc_external_costs === null || job.jc_external_costs === undefined) {
    delete nextRawScalars["16"];
  }

  return {
    ...job,
    is_job_costing: true,
    raw_scalars: nextRawScalars,
    custom_formulas: nextCustom,
  };
}

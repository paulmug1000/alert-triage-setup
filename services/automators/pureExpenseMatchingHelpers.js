// @ts-check
/**
 * ============================================================================
 * PURE EXPENSE MATCHING HELPERS
 * ============================================================================
 * Extracted from `pureExpenseAutomatorService.js` to stay below the monolith
 * line cap and integrate Tier-C (`confirmed` only) learned routing for
 * destination preference, Outgoings contractor aliases (UUID-first), and
 * Confirmed job / retainer-series / phrase matching while preserving 100% of
 * existing `<= £5` and month-window financial guardrails verbatim.
 *
 * Strictly server-only (`typeof window !== "undefined"` throws).
 * ============================================================================
 */

import {
  evaluateLearnedExpenseDestination,
  evaluateLearnedExpenseJobMatch,
  evaluateLearnedSupplierContractorMatch,
} from "../../utils/matchingLearningEngine.js";
import { classifyExpenseCostCategoryFromCoa, getExpenseCostCategoryFromItem } from "../../utils/directCostCategoryHelper.js";
import { resolveDirectCostsSettings } from "../calcEngine/wave10DirectCostsVersion.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/automators/pureExpenseMatchingHelpers.js must never run in browser code."
  );
}

/**
 * Matches a direct cost bill to a Confirmed job expense slot on `repo`,
 * consulting `repo.matchingLearningBundle` at Tier C (`confirmed`) only.
 * Preserves exact `<= £5` tolerance, month window, and capacity guards.
 *
 * @param {any} repo
 * @param {any} appData
 * @param {number} toleranceMonths
 * @param {any} deps
 */
export function findConfirmedMatchOnRepo_(repo, appData, toleranceMonths, deps) {
  const {
    parseDateAnyLocal_,
    parseMoneyLocal_,
    getContractorItems_,
    isFuzzyMatch_,
    isPlaceholderExpenseId_,
    getExpRecDateNote_,
    extractJobExpenseOriginalReceivedDate,
    checkDateTolerance_,
    checkExpenseStaleNoteDateGrace_,
  } = deps;

  const appAmt = Math.round(appData.amt * 100);
  const appDate = parseDateAnyLocal_(appData.date);
  const appDesc = String(appData.desc || "");
  const appIdStr = String(appData.id || "").trim();
  const EXP_TOLERANCE_PENCE = 500;
  const learnedBundle = repo?.matchingLearningBundle || null;
  const fullDescForLearning = [appDesc, appData.rawDescription || ""].filter(Boolean).join(" ").trim();
  const billForLearning = {
    supplierName: appData.supplier || appData.supplierName || "",
    description: fullDescForLearning,
    reference: appData.reference || appData.ref || "",
  };
  const tki = repo?.tenantKeyInfo || {};
  const dcCfg = resolveDirectCostsSettings(tki);
  const isWave10 = Boolean(dcCfg?.wave10Active);
  const incomingCat = isWave10 && (appData.accountCode || appData.accountName)
    ? classifyExpenseCostCategoryFromCoa({
        accountCode: appData.accountCode || "",
        accountName: appData.accountName || "",
        contractorCategories: tki.contractor_categories || [],
        passthroughCategories: tki.passthrough_categories || [],
        defaultCategory: !dcCfg.useDirectContractorCosts && dcCfg.useDirectPassthroughCosts ? "passthrough" : "contractor",
      })
    : null;

  const contractors = getContractorItems_(repo);
  const matchesOutgoingsContractor = contractors.some((c) => {
    if (c.name && isFuzzyMatch_(appDesc, String(c.name).trim().toLowerCase())) return true;
    if (learnedBundle?.enabled) {
      const lc = evaluateLearnedSupplierContractorMatch(learnedBundle, billForLearning, {
        outgoingItemUuid: c.id,
        name: c.name,
      });
      return lc.matched && lc.tier === "confirmed";
    }
    return false;
  });
  const bracketHints = (appDesc.match(/\(([^)]+)\)/g) || []).map((b) => b.replace(/[()]/g, "").trim()).filter(Boolean);

  const checkJobWindow = (dTarget, jobStartRaw, jobEndRaw) => {
    if (!dTarget) return false;
    const sDate = parseDateAnyLocal_(jobStartRaw);
    const eDate = parseDateAnyLocal_(jobEndRaw);
    if (!sDate && !eDate) return false;
    const targetM = dTarget.getFullYear() * 12 + dTarget.getMonth();
    const startM = sDate ? sDate.getFullYear() * 12 + sDate.getMonth() - (toleranceMonths || 0) : targetM;
    const endM = eDate ? eDate.getFullYear() * 12 + eDate.getMonth() + (toleranceMonths || 0) : targetM;
    return targetM >= Math.min(startM, endM) && targetM <= Math.max(startM, endM);
  };

  const namedManual = [];
  const bufferOrNameless = [];

  for (const job of repo.confirmedJobs) {
    const learnedJobRes = learnedBundle?.enabled
      ? evaluateLearnedExpenseJobMatch(learnedBundle, billForLearning, job)
      : null;
    const hasConfirmedLearnedJob = Boolean(learnedJobRes?.matched && learnedJobRes.tier === "confirmed");

    const isMultiPeriodOrRetainer =
      (typeof repo.getPeriodsForJob === "function" && (repo.getPeriodsForJob(job.id) || []).length > 0) ||
      /retainer/i.test(String(job.job_type || ""));
    const billYm = appDate ? appDate.getFullYear() * 12 + appDate.getMonth() : null;

    const exps = repo.getExpensesForJob(job.id);
    for (const exp of exps) {
      const existingId = String(exp.external_app_id || "").trim();
      if (appIdStr && existingId === appIdStr) return { job, exp };

      const sheetAmt = Math.round(parseMoneyLocal_(exp.amount) * 100);
      if (sheetAmt === 0) continue;
      if ((sheetAmt > 0 && appAmt < 0) || (sheetAmt < 0 && appAmt > 0)) continue;
      const amtDiff = Math.abs(sheetAmt - appAmt);
      if (amtDiff > EXP_TOLERANCE_PENCE) continue;

      const isAutoPlaceholder = isPlaceholderExpenseId_(existingId);
      const isManualPlaceholder = existingId === "";
      if (existingId !== "" && !isAutoPlaceholder && existingId !== appIdStr) continue;

      const sheetDesc = String(exp.description || "").trim();
      const sheetDate = parseDateAnyLocal_(exp.received_date) || new Date(NaN);
      const hasValidSheetDate = !Number.isNaN(sheetDate.getTime());
      const isPlaceholderDesc = !sheetDesc || /^placeholder/i.test(sheetDesc);
      const recNote = getExpRecDateNote_(exp);
      const origRecYmd = extractJobExpenseOriginalReceivedDate(exp);
      const rawExpCat = getExpenseCostCategoryFromItem(exp, "");
      const expLockedCat = (exp.field_notes?._costCategoryExplicit || (!isAutoPlaceholder && rawExpCat === "passthrough"))
        ? String(exp.cost_category || rawExpCat || "").trim().toLowerCase()
        : "";

      if (isManualPlaceholder && !isPlaceholderDesc) {
        if (!appDate || (!checkDateTolerance_(appDate, sheetDate, toleranceMonths) && !checkExpenseStaleNoteDateGrace_(appDate, sheetDate, recNote, toleranceMonths, origRecYmd))) {
          continue;
        }
        const descMatched = isFuzzyMatch_(appDesc, sheetDesc);
        // Never allow job-level learned match to overwrite an explicitly named slot for a different vendor
        if (!descMatched) continue;
        const hasBracket = bracketHints.some((h) => (job.customer_name && isFuzzyMatch_(h, job.customer_name)) || (job.job_name && isFuzzyMatch_(h, job.job_name)));
        const catMismatch = Boolean(incomingCat && expLockedCat && expLockedCat !== incomingCat);
        if (catMismatch) continue;
        namedManual.push({ job, exp, groupId: job.id, amtDiff, hasBracket, descMatched, learnedPhrase: hasConfirmedLearnedJob && learnedJobRes?.matchedVia === "supplier_phrase" });
      } else if (isAutoPlaceholder || (isManualPlaceholder && isPlaceholderDesc)) {
        if (incomingCat && expLockedCat && expLockedCat !== incomingCat) continue;
        const inJobWin = checkJobWindow(appDate, job.start_date, job.end_date);
        const slotDateTolOk = Boolean(
          appDate && (
            checkDateTolerance_(appDate, sheetDate, toleranceMonths) ||
            checkExpenseStaleNoteDateGrace_(appDate, sheetDate, recNote, toleranceMonths, origRecYmd)
          )
        );
        const dateOk = (isMultiPeriodOrRetainer && hasValidSheetDate)
          ? slotDateTolOk
          : (slotDateTolOk || inJobWin);
        if (!dateOk) continue;
        if (matchesOutgoingsContractor && !hasConfirmedLearnedJob) continue;
        const textClientOk = Boolean(job.customer_name && (isFuzzyMatch_(appDesc, job.customer_name) || bracketHints.some((h) => isFuzzyMatch_(h, job.customer_name))));
        // Standalone `job:<uuid>` affinities must remain inside the job's delivery window on auto-placeholders
        if (!textClientOk && hasConfirmedLearnedJob && (learnedJobRes?.affinity?.target_kind || learnedJobRes?.targetKind) === "pulse_client_job" && isAutoPlaceholder && !inJobWin) {
          continue;
        }
        const clientOk = textClientOk || hasConfirmedLearnedJob;
        if (!clientOk) continue;
        const slotOrJobDate = hasValidSheetDate ? sheetDate : (parseDateAnyLocal_(job.start_date) || parseDateAnyLocal_(job.end_date) || null);
        const slotOrJobYm = slotOrJobDate && !Number.isNaN(slotOrJobDate.getTime()) ? slotOrJobDate.getFullYear() * 12 + slotOrJobDate.getMonth() : null;
        const monthDiff = billYm !== null && slotOrJobYm !== null ? Math.abs(billYm - slotOrJobYm) : 999;
        const inExactMonth = monthDiff === 0;
        const jobMatchesDesc = Boolean(
          hasConfirmedLearnedJob ||
          (job.job_name && (isFuzzyMatch_(appDesc, job.job_name) || bracketHints.some((h) => isFuzzyMatch_(h, job.job_name))))
        );
        bufferOrNameless.push({
          job,
          exp,
          groupId: job.id,
          amtDiff,
          monthDiff,
          inExactMonth,
          isAutoPlaceholder,
          jobMatchesDesc,
          learnedPhrase: Boolean(hasConfirmedLearnedJob && learnedJobRes?.matchedVia === "supplier_phrase"),
          learnedConfirmed: hasConfirmedLearnedJob,
        });
      }
    }
  }

  if (namedManual.length === 1) return { job: namedManual[0].job, exp: namedManual[0].exp };
  if (namedManual.length > 1) {
    const phraseFiltered = namedManual.filter((m) => m.learnedPhrase);
    if (phraseFiltered.length === 1) return { job: phraseFiltered[0].job, exp: phraseFiltered[0].exp };
    const bracketFiltered = namedManual.filter((m) => m.hasBracket);
    if (bracketFiltered.length === 1) return { job: bracketFiltered[0].job, exp: bracketFiltered[0].exp };
    const uniq = new Set(namedManual.map((m) => m.groupId));
    if (uniq.size === 1) {
      namedManual.sort((a, b) => a.amtDiff - b.amtDiff || (a.exp.slot_order || 0) - (b.exp.slot_order || 0));
      return { job: namedManual[0].job, exp: namedManual[0].exp };
    }
    return null;
  }

  if (bufferOrNameless.length > 0) {
    const uniq = new Set(bufferOrNameless.map((m) => m.groupId));
    let pool = bufferOrNameless;
    if (uniq.size > 1) {
      const pf = bufferOrNameless.filter((m) => m.learnedPhrase);
      if (new Set(pf.map((m) => m.groupId)).size === 1) pool = pf;
      else {
        const jf = bufferOrNameless.filter((m) => m.jobMatchesDesc);
        if (new Set(jf.map((m) => m.groupId)).size === 1) pool = jf;
        else {
          const em = bufferOrNameless.filter((m) => m.inExactMonth);
          if (new Set(em.map((m) => m.groupId)).size === 1) pool = em;
          else return null;
        }
      }
    }
    pool.sort((a, b) =>
      (a.learnedPhrase !== b.learnedPhrase ? (a.learnedPhrase ? -1 : 1) : 0) ||
      (a.isAutoPlaceholder !== b.isAutoPlaceholder ? (a.isAutoPlaceholder ? -1 : 1) : (a.monthDiff - b.monthDiff) || (a.amtDiff - b.amtDiff) || ((a.exp.slot_order || 0) - (b.exp.slot_order || 0)))
    );
    return { job: pool[0].job, exp: pool[0].exp };
  }

  return null;
}

/**
 * Matches a direct cost bill to an Outgoings monthly contractor row on `repo`,
 * consulting `repo.matchingLearningBundle` at Tier C (`confirmed`) UUID-first.
 * Preserves exact `<= £5` tolerance, month window, and duplicate App ID guards.
 *
 * @param {any} repo
 * @param {any} appData
 * @param {number} toleranceMonths
 * @param {string} modeStr
 * @param {any} deps
 */
export function findOutgoingsMatchOnRepo_(repo, appData, toleranceMonths, modeStr, deps) {
  const {
    parseDateAnyLocal_,
    parseMoneyLocal_,
    getContractorItems_,
    getOutgoingsMonthHeaders_,
    isFuzzyMatch_,
    checkDateTolerance_,
    readOutgoingNote_,
    readOutgoingAmount_,
  } = deps;

  const appAmt = Math.round(appData.amt * 100);
  const appDate = parseDateAnyLocal_(appData.date);
  if (!appDate) return null;
  const contractors = getContractorItems_(repo);
  const headerByCol = getOutgoingsMonthHeaders_(repo);
  const monthCols = [...headerByCol.keys()].sort((a, b) => a - b);
  if (monthCols.length === 0) return null;
  const earliestMonthDate = headerByCol.get(monthCols[0]);
  const learnedBundle = repo?.matchingLearningBundle || null;
  const fullDescForLearning = [String(appData.desc || ""), appData.rawDescription || ""].filter(Boolean).join(" ").trim();
  const billForLearning = {
    supplierName: appData.supplier || appData.supplierName || "",
    description: fullDescForLearning,
    reference: appData.reference || appData.ref || "",
  };
  const allowCreate = String(modeStr || "").toLowerCase().includes("create");
  let bestExactSlot = null;
  let firstPrimarySlot = null;
  let fallbackHiddenPrimarySlot = null;
  const ymToIdx_ = (s) => {
    const m = String(s || "").match(/^(\d{4})-(\d{2})/);
    return m ? Number(m[1]) * 12 + (Number(m[2]) - 1) : null;
  };

  for (const item of contractors) {
    if (item?.is_hidden === true) continue;
    const rowDesc = String(item.name || "").trim().toLowerCase();
    const fuzzyOk = Boolean(rowDesc && isFuzzyMatch_(appData.desc, rowDesc));
    const learnedOk = !fuzzyOk && Boolean(
      learnedBundle?.enabled &&
      (() => {
        const lc = evaluateLearnedSupplierContractorMatch(learnedBundle, billForLearning, {
          outgoingItemUuid: item.id,
          name: item.name,
        });
        return lc.matched && lc.tier === "confirmed";
      })()
    );
    if (!fuzzyOk && !learnedOk) continue;

    const fyVis = typeof deps.extractOutgoingFyVisibility === "function" ? deps.extractOutgoingFyVisibility(item) : null;
    const fyVisKeysDesc = fyVis
      ? Object.keys(fyVis)
          .filter((k) => /^\d{4}-\d{2}/.test(String(k)))
          .sort((a, b) => String(b).localeCompare(String(a)))
      : [];
    const recTiming = String(item.invoice_timing || "Curr").toLowerCase();
    const targetOffset = recTiming.includes("next") ? -1 : 0;
    let pDate = new Date(appDate.getFullYear(), appDate.getMonth() + targetOffset, 1);
    if (earliestMonthDate && pDate.getTime() < earliestMonthDate.getTime()) pDate = earliestMonthDate;

    for (const c of monthCols) {
      const hDate = headerByCol.get(c);
      if (!hDate) continue;
      const ym = typeof repo.getYmForColIdx === "function" ? repo.getYmForColIdx(c) : "";
      const note = readOutgoingNote_(repo, item, c);
      const rawVal = readOutgoingAmount_(repo, item, c);
      const parsedVal = rawVal !== undefined && rawVal !== null && String(rawVal).trim() !== "" ? parseMoneyLocal_(rawVal) : 0;
      const sheetAmtCent = Number.isFinite(parsedVal) ? Math.round(parsedVal * 100) : 0;
      const isPrimary = hDate.getFullYear() === pDate.getFullYear() && hDate.getMonth() === pDate.getMonth();
      if (fyVisKeysDesc.length > 0 && ym) {
        const ymIdx = ymToIdx_(ym);
        const fyStartKey = ymIdx !== null
          ? fyVisKeysDesc.find((k) => {
              const keyIdx = ymToIdx_(k);
              return keyIdx !== null && ymIdx - keyIdx >= 0 && ymIdx - keyIdx < 12;
            })
          : null;
        if (fyStartKey && fyVis[fyStartKey] === "hidden" && !note && sheetAmtCent === 0) {
          if (isPrimary && !fallbackHiddenPrimarySlot) fallbackHiddenPrimarySlot = { item, colIdx: c, headerDate: hDate };
          continue;
        }
      }
      if (isPrimary && !firstPrimarySlot) firstPrimarySlot = { item, colIdx: c, headerDate: hDate };
      if (!checkDateTolerance_(pDate, hDate, toleranceMonths)) continue;

      if (note.includes(`{App ID: ${appData.id}}`)) continue;

      let candDiff = null;
      const manMatches = note.match(/\{App ID: (?:PLACE-EXP|PLACE-COMMIT|PLACE-COMM|MANUAL-EXP|MANUAL-ENTRY|PLACE-GAP|MANUAL-GAP|UNRECON-GAP).*?\}.*?\{Amt:\s*(.*?)\}/gs);
      if (manMatches) {
        for (const blk of manMatches) {
          const m = blk.match(/\{Amt:\s*(.*?)\}/);
          if (m?.[1]) {
            const diff = Math.abs(Math.round(parseFloat(m[1]) * 100) - appAmt);
            if (diff <= 500 && (candDiff === null || diff < candDiff)) candDiff = diff;
          }
        }
      }
      const hasRealApps = /\{App ID: (?!UNRECON-GAP|PLACE-GAP|MANUAL-GAP|PLACE-EXP|PLACE-COMMIT|PLACE-COMM|MANUAL-EXP|MANUAL-ENTRY).*?\}/.test(note);
      const rawDiff = Math.abs(sheetAmtCent - appAmt);
      if (!hasRealApps && sheetAmtCent !== 0 && rawDiff <= 500 && (candDiff === null || rawDiff < candDiff)) candDiff = rawDiff;

      if (candDiff !== null) {
        const mDiff = Math.abs(hDate.getFullYear() * 12 + hDate.getMonth() - (pDate.getFullYear() * 12 + pDate.getMonth()));
        const score = (isPrimary ? 0 : 100000) + mDiff * 1000 + candDiff;
        if (!bestExactSlot || score < bestExactSlot.score) bestExactSlot = { item, colIdx: c, headerDate: hDate, score };
      }
    }
  }
  if (bestExactSlot) return bestExactSlot;
  if (firstPrimarySlot && allowCreate) return firstPrimarySlot;
  if (fallbackHiddenPrimarySlot && allowCreate) return fallbackHiddenPrimarySlot;
  return null;
}

/**
 * Returns whether a supplier's Tier-C (`confirmed`) learned destination preference
 * favors Outgoings contractor routing over Confirmed job routing.
 * Disabled when Wave 10 explicitly maps the bill's CoA account to `passthrough`.
 * @param {any} repo
 * @param {any} appData
 */
export function prefersOutgoingsDestinationConfirmed_(repo, appData) {
  const bundle = repo?.matchingLearningBundle;
  if (!bundle?.enabled) return false;
  const tki = repo?.tenantKeyInfo || {};
  const dcCfg = resolveDirectCostsSettings(tki);
  if (dcCfg?.wave10Active && (appData?.accountCode || appData?.accountName)) {
    const cat = classifyExpenseCostCategoryFromCoa({
      accountCode: appData.accountCode || "",
      accountName: appData.accountName || "",
      contractorCategories: tki.contractor_categories || [],
      passthroughCategories: tki.passthrough_categories || [],
      defaultCategory: !dcCfg.useDirectContractorCosts && dcCfg.useDirectPassthroughCosts ? "passthrough" : "contractor",
    });
    if (cat === "passthrough") return false;
  }
  const dest = evaluateLearnedExpenseDestination(bundle, {
    supplierName: appData?.supplier || appData?.supplierName || "",
    description: [String(appData?.desc || ""), appData?.rawDescription || ""].filter(Boolean).join(" ").trim(),
    reference: appData?.reference || appData?.ref || "",
  });
  return dest.preferredDestination === "outgoings_contractor" && dest.tier === "confirmed";
}

// Split module from services/proactiveEntityChecks.js — verbatim extraction (no logic changes).

import { isPlaceholderInvoice, isDraftInvoice, isPlaceholderExpense, isDraftExpense, toSheetDateFormat, toInputDateFormat, computeInclusiveRetainerMonths, isNoEndDateSentinel, resolveFixedRetainerPeriodTargetDirectCosts, DEFAULT_POST_MONTH_END_ALERT_DAYS, parsePostMonthEndAlertDays, parseSheetDate } from "../utils/helpers.js";
import { formatCellForDisplay } from "./utils/sheetValueUtils.js";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import { loadRelationalDiscrepancies } from "./relationalComparisonEngine.js";
import { computeFyCalendar } from "./tenantKeyInfoService.js";
import { colIdxToLetter, parseSalaryCellNum_ } from "./salariesService.js";
import { getEomPayrollRunTargetMonthsForClient_ } from "./eomTools.js";
import { detectPLSectionForAccount } from "./plQuarantineService.js";
import { classifyRetroactiveOutgoingsYeJournalLink } from "../utils/yeJournalHelpers.js";
import { computeFixedRetainerPeriodRecognitionSnapshot_ } from "../utils/proactiveFinancialImpact.js";
import { buildCleanCompletionByCategoryMap, isTransientLeaseTimeoutClearedByCleanRun } from "./alertFingerprint.js";
import { buildPayrollOverrideSignature, computeStandingFutureSheetOverrideMap } from "../utils/salariesPeriodUtils.js";
import { BRIDGE_GUARD_MAX_AGE_MS, DUP_MONTH_ENDED_CUTOFF_MS, FX_RETAINER_TOLERANCE_PCT, MONTHS_SHORT, PROTOTYPE_KEYS, SALARIES_SUBCOL_KEYS, analyzeRetainerInvoiceMixedLines_, buildAccountingInvoiceCurrencyIndex_, buildAccountingInvoiceLineItemsIndex_, buildCreditNoteAllocationIndex_, buildStableJobKey_, extractNoteBlocksFromMonth_, fmtDateShort_, formatAccountingToolName_, formatYmLabel_, getProactiveEntitiesFromBundle, getRetainerCommissionSummary_, hasForeignCurrencyRetainerInvoice_, hasValStr_, isFixedRetainerJob_, isFutureOrUnstartedDraftRetainerPeriod_, isNonEmptyVal_, isVariableRetainerJob_, lookupAccountingInvoiceLineItems_, normalizePersonName_, parseConfirmedDate_, parseDeliveryFraction_, parseLogEntryAgeMs_, parseMoney_, parseYmFromHeaderLabel_, resolveEffectiveFixedRetainerChildBuckets_, resolveFixedRetainerChildSchedule_, resolveProactiveBaseCurrency_, resolveSeriesIntervalForJob_, stripInvoiceRefPrefix_, sumEntityInvBreakdown_ } from "./proactiveEntityChecks.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/proactiveEntitySecondaryChecks.js must never run in browser code.");
}

export async function checkDeletedInvoicesFromEntities_(
  clientName,
  clientSheetId,
  masterSheetId,
  sharedData,
  filterCandidatesFn,
  loadActiveRefsFn
) {
  const alerts = [];
  try {
    const bundle = sharedData?.relationalBundle;
    let candidateRefs = [];
    const sbCtx = await resolveSupabaseSheetContext({
      clientName: bundle?.clientName || clientName,
      spreadsheetId: clientSheetId || masterSheetId,
    }).catch(() => null);

    if (sbCtx?.clientId && sbCtx.masterMode === "supabase" && sbCtx.comparisonExecMode === "relational") {
      try {
        const disc = await loadRelationalDiscrepancies(sbCtx, {
          domain: "inv",
          side: "pulse_vs_app",
          onlyFlagged: true,
        });
        for (const dRow of disc?.rows || []) {
          const ref = String(dRow.pulse_snapshot?.invNo || dRow.entity_key || "").trim();
          if (!ref || isPlaceholderInvoice(ref) || !dRow.discrepancy_flags?.missing) continue;
          candidateRefs.push(ref);
        }
      } catch (relErr) {
        console.warn(`[checkDeletedInvoicesFromEntities_] Phase 7A failure (${clientName}):`, relErr?.message);
        sharedData?._failedProactiveTypes?.add?.("deleted_invoice");
        candidateRefs = [];
      }
    }
    if (candidateRefs.length === 0) return alerts;

    let activeRefs =
      sharedData?.activeAccountingInvRefs instanceof Set
        ? sharedData.activeAccountingInvRefs
        : bundle?.activeAccountingInvRefs instanceof Set
          ? bundle.activeAccountingInvRefs
          : null;
    if (!activeRefs && sbCtx?.clientId && sbCtx.masterMode === "supabase" && typeof loadActiveRefsFn === "function") {
      activeRefs = await loadActiveRefsFn(sbCtx);
    }
    if (activeRefs instanceof Set && activeRefs.size > 0 && typeof filterCandidatesFn === "function") {
      candidateRefs = filterCandidatesFn(candidateRefs, activeRefs);
      if (candidateRefs.length === 0) return alerts;
    }

    const { confirmedJobs } = getProactiveEntitiesFromBundle(bundle);
    const invIndex = new Map();
    for (const job of confirmedJobs) {
      const isRet = job.jobType.toLowerCase().includes("retainer");
      const isFixedRet = isFixedRetainerJob_(job);
      const isVarRet = isVariableRetainerJob_(job);
      const jobTypeLabel = isRet ? "Retainer" : "Project";
      for (const inv of job.allInvoices) {
        if (!inv.invoiceRef) continue;
        if (!invIndex.has(inv.invoiceRef)) invIndex.set(inv.invoiceRef, []);
        invIndex.get(inv.invoiceRef).push({
          jobUuid: job.id || null,
          jobInvoiceId: inv.id || null,
          rowNum: inv.effectiveRowNum || job.baseRow || "",
          foundClientName: job.customerName,
          jobName: job.jobName,
          projectCode: job.projectCode,
          amount: inv.amountRaw,
          sentDate: inv.sendDateRaw,
          slotNum: inv.slotNum,
          jobType: jobTypeLabel,
          isRetainer: isRet,
          isVariableRetainer: isVarRet,
          isFixedRetainerPeriod: Boolean(isFixedRet && inv.rowOffset > 0),
        });
      }
    }

    const now = sharedData?.now instanceof Date ? sharedData.now : new Date();
    const bufferMs = 2 * 24 * 60 * 60 * 1000;
    const toolLabel = formatAccountingToolName_(sharedData?.accountingTool);

    for (const candidateRef of candidateRefs) {
      const foundList = invIndex.get(candidateRef);
      if (!foundList || foundList.length === 0) continue;
      const multiSplit = foundList.length > 1;
      for (const found of foundList) {

      const sentDateObj = parseConfirmedDate_(found.sentDate);
      const sentDateValid = sentDateObj !== null;
      if (sentDateValid && now.getTime() - sentDateObj.getTime() < bufferMs) continue;

      const amountNum = parseMoney_(found.amount);
      const sentDateStr = sentDateValid
        ? `${String(sentDateObj.getDate()).padStart(2, "0")}-${MONTHS_SHORT[sentDateObj.getMonth()]}-${String(sentDateObj.getFullYear()).slice(-2)}`
        : String(found.sentDate || "(unknown)");
      const isCreditNote =
        amountNum < -0.005 || /^(?:CN|CR)(?:[-_\s#]|\d)/i.test(String(candidateRef || "").trim());
      const docTitle = isCreditNote ? "Credit note" : "Invoice";
      const amtFmt =
        Math.abs(amountNum) > 0.005 ? `${amountNum < 0 ? "-" : ""}£${Math.abs(amountNum).toFixed(2)}` : "";
      const amtStr = Math.abs(amountNum) > 0.005 ? String(amountNum.toFixed(2)) : "";

      alerts.push({
        alertType: "deleted_invoice",
        alertKey: multiSplit
          ? `deleted_invoice|${clientName}|${candidateRef}|${found.jobInvoiceId || found.jobUuid || found.rowNum}`
          : `deleted_invoice|${clientName}|${candidateRef}`,
        ...(found.jobUuid ? { jobUuid: found.jobUuid } : {}),
        ...(found.jobInvoiceId ? { jobInvoiceId: found.jobInvoiceId } : {}),
        heading: isCreditNote
          ? "Credit note reference no longer found in accounting system"
          : "Invoice reference no longer found in accounting system",
        detail: `${docTitle} ${candidateRef} (${found.foundClientName}${found.jobName ? ` - ${found.jobName}` : ""}), ${isCreditNote ? "issued" : "sent"} ${sentDateStr}${amtFmt ? `, ${amtFmt}` : ""}, appears in Pulse confirmed jobs but no longer appears in the accounting system. It may have been deleted or voided - check ${toolLabel} directly.`,
        jobName: found.jobName,
        endClientName: found.foundClientName,
        projectCode: found.projectCode,
        confirmedRow: found.rowNum || "",
        stableJobKey: candidateRef,
        slotNum: found.slotNum,
        invoiceRef: candidateRef,
        amount: amtStr,
        sentDate: sentDateStr,
        accountingTool: toolLabel,
        jobType: found.jobType,
        isRetainer: found.isRetainer,
        ...(found.isVariableRetainer ? { isVariableRetainer: true } : {}),
        ...(found.isFixedRetainerPeriod ? { isFixedRetainerPeriod: true } : {}),
        ...(isCreditNote ? { isCreditNote: true } : {}),
        metadata: {
          ...(found.jobUuid ? { jobUuid: found.jobUuid } : {}),
          ...(found.jobInvoiceId ? { jobInvoiceId: found.jobInvoiceId } : {}),
          jobName: found.jobName,
          endClientName: found.foundClientName,
          projectCode: found.projectCode,
          confirmedRow: found.rowNum || "",
          stableJobKey: candidateRef,
          slotNum: found.slotNum,
          invoiceRef: candidateRef,
          amount: amtStr,
          sentDate: sentDateStr,
          accountingTool: toolLabel,
          jobType: found.jobType,
          isRetainer: found.isRetainer,
          ...(found.isVariableRetainer ? { isVariableRetainer: true } : {}),
          ...(found.isFixedRetainerPeriod ? { isFixedRetainerPeriod: true } : {}),
          ...(isCreditNote ? { isCreditNote: true } : {}),
          clientName,
        },
      });
      }
    }
  } catch { /* parity safe */ }
  return alerts;
}

export function checkJobStructureErrorsFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const bundle = sharedData?.relationalBundle;
    const { confirmedJobs } = getProactiveEntitiesFromBundle(bundle);
    if (confirmedJobs.length === 0) return alerts;

    const phase8Meta = sharedData?._phase8Meta || bundle?._phase8Meta || null;
    const enforceSheetSlotLayout =
      !phase8Meta ||
      phase8Meta.clientMode === "sheet" ||
      phase8Meta.sheetBridgeMode === "live";

    for (const job of confirmedJobs) {
      if (
        !job.customerName ||
        !job.jobName ||
        (!hasValStr_(job.revenueRaw) && !hasValStr_(job.rechargedRaw)) ||
        !hasValStr_(job.startRaw) ||
        !hasValStr_(job.endRaw)
      ) {
        continue;
      }

      const isRetainer = job.jobType.toLowerCase().includes("retainer");
      const isVarRetainer = isVariableRetainerJob_(job);
      const isFixedRetainer = isFixedRetainerJob_(job);
      const hasChildren = job.childBuckets.length > 0;
      const problems = [];
      let hasAutoFixableLayoutIssue = false;
      let hasDomainIssue = false;
      let hasSheetLayoutIssue = false;

      const parsedStart = parseConfirmedDate_(job.startRaw);
      const parsedEnd = parseConfirmedDate_(job.endRaw);
      let isSingleMonth = false;

      if (parsedStart && parsedEnd) {
        if (parsedEnd.getTime() < parsedStart.getTime()) {
          problems.push(
            `Job end date (${fmtDateShort_(parsedEnd)}) is before start date (${fmtDateShort_(parsedStart)})`
          );
          hasDomainIssue = true;
        } else {
          const monthsDiff = computeInclusiveRetainerMonths(
            parsedStart,
            parsedEnd,
            sharedData?.retainerDurationMode || "Raw date rounding"
          );
          isSingleMonth = monthsDiff === 1;
        }
      }

      if (isFixedRetainer && !hasChildren && job.periodCount === 0 && !isSingleMonth) {
        problems.push(
          "Retainer job has no scheduled billing entries (single-entry retainers are not allowed)"
        );
        hasDomainIssue = true;
      }

      if (enforceSheetSlotLayout) {
        const visualRows = [
          { isParent: true, invoices: job.parentInvoices, expenses: job.parentExpenses },
          ...job.childBuckets.map((cb) => ({
            isParent: false,
            invoices: cb.invoices,
            expenses: cb.expenses,
          })),
        ];

        for (const vr of visualRows) {
          const invBySlot = [
            vr.invoices.find((i) => i.slotIndex === 0) || null,
            vr.invoices.find((i) => i.slotIndex === 1) || null,
            vr.invoices.find((i) => i.slotIndex === 2) || null,
          ];
          const expBySlot = [
            vr.expenses.find((e) => e.slotIndex === 0) || null,
            vr.expenses.find((e) => e.slotIndex === 1) || null,
            vr.expenses.find((e) => e.slotIndex === 2) || null,
          ];

          if (isFixedRetainer && (hasValStr_(invBySlot[1]?.amountRaw) || hasValStr_(invBySlot[2]?.amountRaw))) {
            const s1Ref = invBySlot[0]?.invoiceRef || "";
            const s2Ref = invBySlot[1]?.invoiceRef || "";
            const s3Ref = invBySlot[2]?.invoiceRef || "";
            const s1Stat = (invBySlot[0]?.status || "").toLowerCase();
            const s2Stat = (invBySlot[1]?.status || "").toLowerCase();
            const s3Stat = (invBySlot[2]?.status || "").toLowerCase();
            const isSlotCN = (inv) =>
              Boolean(inv) &&
              (inv.amountNum < -0.004 || /^(?:CN|CR)(?:[-_\s#]|\d)/i.test(inv.invoiceRef));
            const s2Occ = hasValStr_(invBySlot[1]?.amountRaw);
            const s3Occ = hasValStr_(invBySlot[2]?.amountRaw);
            const isExtraSlotsCreditNotesOnly =
              (s2Occ || s3Occ) &&
              (!s2Occ || isSlotCN(invBySlot[1])) &&
              (!s3Occ || isSlotCN(invBySlot[2]));
            const isPartPayment =
              s1Stat.includes("part") ||
              s2Stat.includes("part") ||
              s3Stat.includes("part") ||
              (s2Ref && s1Ref && (s2Ref === s1Ref || s2Ref.startsWith(s1Ref) || s1Ref.startsWith(s2Ref))) ||
              (s3Ref && s1Ref && (s3Ref === s1Ref || s3Ref.startsWith(s1Ref) || s1Ref.startsWith(s3Ref)));
            if (!isPartPayment && !isExtraSlotsCreditNotesOnly) {
              problems.push(
                "Retainer has multiple invoices in the same period (only one invoice per period is allowed unless tracking part-payment installments)"
              );
              hasSheetLayoutIssue = true;
            }
          }

          if (isFixedRetainer && hasChildren && vr.isParent) {
            if (invBySlot.some((s) => s?.hasSlotData)) {
              problems.push("Retainer has scheduled billing entries but the parent job also holds an invoice");
              hasSheetLayoutIssue = true;
            }
            if (expBySlot.some((s) => s?.hasSlotData)) {
              problems.push("Retainer has scheduled billing entries but the parent job also holds a direct cost / expense");
              hasSheetLayoutIssue = true;
            }
          }

          if (invBySlot[1]?.hasSlotData && !invBySlot[0]?.hasSlotData) {
            problems.push("Invoice entry has a gap before a populated invoice");
            hasAutoFixableLayoutIssue = true;
            hasSheetLayoutIssue = true;
          }
          if (invBySlot[2]?.hasSlotData && (!invBySlot[0]?.hasSlotData || !invBySlot[1]?.hasSlotData)) {
            problems.push("Invoice entry has a gap before a populated invoice");
            hasAutoFixableLayoutIssue = true;
            hasSheetLayoutIssue = true;
          }
          if (expBySlot[1]?.hasSlotData && !expBySlot[0]?.hasSlotData) {
            problems.push("Expense entry has a gap before a populated expense");
            hasAutoFixableLayoutIssue = true;
            hasSheetLayoutIssue = true;
          }
          if (expBySlot[2]?.hasSlotData && (!expBySlot[0]?.hasSlotData || !expBySlot[1]?.hasSlotData)) {
            problems.push("Expense entry has a gap before a populated expense");
            hasAutoFixableLayoutIssue = true;
            hasSheetLayoutIssue = true;
          }
        }

        if (!isFixedRetainer) {
          let firstEmptyInv = null;
          let firstAutoInv = null;
          let reportedInvGap = false;
          let reportedInvOrder = false;

          let firstEmptyExp = null;
          let firstAutoExp = null;
          let reportedExpGap = false;
          let reportedExpOrder = false;

          for (let jr = 0; jr < visualRows.length; jr++) {
            const vr = visualRows[jr];
            for (let sIdx = 0; sIdx < 3; sIdx++) {
              const inv = vr.invoices.find((i) => i.slotIndex === sIdx) || null;
              const invOccupied = Boolean(inv?.hasSlotData);
              const invRef = inv?.invoiceRef || "";
              const isAutoInv = invRef !== "" && /^(PLACE|MANUAL-INV|UNRECON-GAP)/i.test(invRef);
              const isRealInv = invRef !== "" && !isAutoInv && !isPlaceholderInvoice(invRef, inv?.status || "");

              if (!invOccupied) {
                if (!firstEmptyInv) firstEmptyInv = { jr };
              } else {
                if (firstEmptyInv && firstEmptyInv.jr !== jr && !reportedInvGap) {
                  problems.push("Empty invoice entry ahead of populated invoice");
                  reportedInvGap = true;
                  hasAutoFixableLayoutIssue = true;
                  hasSheetLayoutIssue = true;
                }
                if (isAutoInv && !firstAutoInv) {
                  firstAutoInv = { jr };
                } else if (isRealInv && firstAutoInv && !reportedInvOrder) {
                  problems.push("Real invoice placed after an automatic placeholder");
                  reportedInvOrder = true;
                  hasAutoFixableLayoutIssue = true;
                  hasSheetLayoutIssue = true;
                }
              }

              const exp = vr.expenses.find((e) => e.slotIndex === sIdx) || null;
              const expOccupied = Boolean(exp?.hasSlotData);
              const expDesc = exp?.description || "";
              const expSt = (exp?.status || "").toLowerCase();
              const expId = exp?.externalAppId || "";
              const isPaidExp = ["paid", "complete", "part-paid (paid)"].includes(expSt);
              const isAutoExp =
                !isPaidExp &&
                (/^(PLACE-EXP|PLACE-GAP|MANUAL-ENTRY|MANUAL-GAP|UNRECON-GAP)/i.test(expId) ||
                  (!expId && /^placeholder/i.test(expDesc)));
              const isRealExp = Boolean(
                (expId && !isAutoExp && !isPlaceholderExpense(expId, expDesc, expSt)) || isPaidExp
              );

              if (!expOccupied) {
                if (!firstEmptyExp) firstEmptyExp = { jr };
              } else {
                if (firstEmptyExp && firstEmptyExp.jr !== jr && !reportedExpGap) {
                  problems.push("Empty expense entry ahead of populated expense");
                  reportedExpGap = true;
                  hasAutoFixableLayoutIssue = true;
                  hasSheetLayoutIssue = true;
                }
                if (isAutoExp && !firstAutoExp) {
                  firstAutoExp = { jr };
                } else if (isRealExp && firstAutoExp && !reportedExpOrder) {
                  problems.push("Real expense placed after an automatic placeholder");
                  reportedExpOrder = true;
                  hasAutoFixableLayoutIssue = true;
                  hasSheetLayoutIssue = true;
                }
              }
            }
          }
        }
      }

      if (problems.length > 0) {
        const problemFootprint = Buffer.from(problems.join("; ")).toString("base64");
        const typeLabel = isVarRetainer ? "Variable Retainer" : isRetainer ? "Retainer" : "Project";
        const scope = hasSheetLayoutIssue ? (hasDomainIssue ? "mixed" : "sheet") : "domain";
        const sheetBridgeMode = phase8Meta?.sheetBridgeMode || null;
        const heading =
          !hasSheetLayoutIssue && hasDomainIssue
            ? "Job dates or retainer schedule need review"
            : "Job structure doesn't match expected invoice/expense layout";

        alerts.push({
          alertType: "job_structure_error",
          alertKey: `job_structure_error|${clientName}|${job.customerName}|${job.jobName}${job.projectCode ? `|${job.projectCode}` : ""}|${problemFootprint}`,
          heading,
          detail: `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""} (${typeLabel}): ${problems.join("; ")}`,
          jobName: job.jobName,
          endClientName: job.customerName,
          projectCode: job.projectCode,
          confirmedRow: job.baseRow,
          ...(job.id ? { jobUuid: job.id } : {}),
          isRetainer: isFixedRetainer,
          isVariableRetainer: isVarRetainer,
          canAutoTidy: hasAutoFixableLayoutIssue,
          scope,
          sheetBridgeMode,
          metadata: {
            jobName: job.jobName,
            endClientName: job.customerName,
            projectCode: job.projectCode,
            confirmedRow: job.baseRow,
            ...(job.id ? { jobUuid: job.id } : {}),
            isRetainer: isFixedRetainer,
            isVariableRetainer: isVarRetainer,
            clientName,
            canAutoTidy: hasAutoFixableLayoutIssue,
            scope,
            sheetBridgeMode,
          },
        });
      }
    }
  } catch { /* parity safe */ }
  return alerts;
}

export async function checkDeletedExpensesFromEntities_(
  clientName,
  clientSheetId,
  masterSheetId,
  sharedData
) {
  const alerts = [];
  try {
    const bundle = sharedData?.relationalBundle;
    const candidateExpenses = [];
    const sbCtx = await resolveSupabaseSheetContext({
      clientName: bundle?.clientName || clientName,
      spreadsheetId: clientSheetId || masterSheetId,
    }).catch(() => null);

    if (sbCtx?.clientId && sbCtx.masterMode === "supabase" && sbCtx.comparisonExecMode === "relational") {
      try {
        const disc = await loadRelationalDiscrepancies(sbCtx, {
          domain: "dir",
          side: "pulse_vs_app",
          onlyFlagged: true,
        });
        for (const dRow of disc?.rows || []) {
          if (!dRow.discrepancy_flags?.missing) continue;
          const p = dRow.pulse_snapshot || {};
          const appId = String(p.appId || dRow.entity_key || "").trim();
          if (!appId || isPlaceholderExpense(appId)) continue;
          const row0 = 5 + (Number(dRow.row_index) || 0);
          candidateExpenses.push({
            appId,
            recDateRaw: formatCellForDisplay("master", "DirComp", row0, 116, p.recDate ?? ""),
            jobClientD: String(p.client || "").trim(),
            jobNameD: String(p.job || "").trim(),
            description: String(p.desc || "").trim(),
            grossAmount: parseMoney_(p.gross),
          });
        }
      } catch (relErr) {
        console.warn(`[checkDeletedExpensesFromEntities_] Phase 7A failure (${clientName}):`, relErr?.message);
        sharedData?._failedProactiveTypes?.add?.("deleted_expense");
        return alerts;
      }
    }
    if (candidateExpenses.length === 0) return alerts;

    const { confirmedJobs } = getProactiveEntitiesFromBundle(bundle);
    const expIndex = new Map();
    for (const job of confirmedJobs) {
      const isRet = job.jobType.toLowerCase().includes("retainer");
      const isFixedRet = isFixedRetainerJob_(job);
      const isVarRet = isVariableRetainerJob_(job);
      const jobTypeLabel = isRet ? "Retainer" : "Project";
      for (const exp of job.allExpenses) {
        if (!exp.externalAppId) continue;
        const entry = {
          foundRow: exp.effectiveRowNum || job.baseRow || null,
          foundSlot: exp.slotNum,
          jobUuid: job.id || null,
          jobExpenseUuid: exp.id || null,
          jobType: jobTypeLabel,
          isRetainer: isRet,
          isVariableRetainer: isVarRet,
          isFixedRetainerPeriod: Boolean(isFixedRet && exp.rowOffset > 0),
        };
        if (!expIndex.has(exp.externalAppId)) expIndex.set(exp.externalAppId, []);
        expIndex.get(exp.externalAppId).push(entry);
      }
    }

    const now = sharedData?.now instanceof Date ? sharedData.now : new Date();
    const bufferMs = 2 * 24 * 60 * 60 * 1000;
    const toolLabelExp = formatAccountingToolName_(sharedData?.accountingTool);

    for (const item of candidateExpenses) {
      const { appId, recDateRaw, jobClientD, jobNameD, description, grossAmount } = item;
      const recDateObj = /** @type {any} */ (recDateRaw) instanceof Date ? /** @type {any} */ (recDateRaw) : new Date(recDateRaw);
      const recDateValid = !isNaN(recDateObj.getTime());
      if (recDateValid && now.getTime() - recDateObj.getTime() < bufferMs) continue;

      const recDateStr = recDateValid
        ? `${String(recDateObj.getDate()).padStart(2, "0")}-${MONTHS_SHORT[recDateObj.getMonth()]}-${String(recDateObj.getFullYear()).slice(-2)}`
        : String(recDateRaw || "(unknown)");
      const hits = expIndex.get(appId) || [];
      const targets = hits.length > 0 ? hits : [null];
      const isMultiSlot = hits.length > 1;

      for (const hit of targets) {
        const foundRow = hit?.foundRow ?? null;
        const foundSlot = hit?.foundSlot ?? null;
        const jobUuid = hit?.jobUuid || null;
        const jobExpenseUuid = hit?.jobExpenseUuid || null;
        const isOutgoings = !foundRow && jobClientD.toLowerCase() === "outgoings";
        const alertKey = isMultiSlot && jobExpenseUuid
          ? `deleted_expense|${clientName}|${appId}|${jobExpenseUuid}`
          : `deleted_expense|${clientName}|${appId}`;

        alerts.push({
          alertType: "deleted_expense",
          alertKey,
          appId,
          ...(jobUuid ? { jobUuid } : {}),
          ...(jobExpenseUuid ? { jobExpenseUuid } : {}),
          heading: "Expense reference no longer found in accounting system",
          detail: `Expense ${appId} (${jobClientD}${jobNameD ? ` - ${jobNameD}` : ""})${description ? `, ${description}` : ""}, received ${recDateStr}${grossAmount > 0 ? `, £${grossAmount.toFixed(2)}` : ""}${foundRow ? " in Pulse" : ""} but no longer appears in the accounting system. It may have been deleted or voided - check ${toolLabelExp} directly.`,
          jobName: jobNameD,
          endClientName: jobClientD,
          confirmedRow: foundRow || "",
          slotNum: foundSlot || null,
          stableJobKey: appId,
          description,
          amount: grossAmount || "",
          recDate: recDateStr,
          isOutgoings,
          accountingTool: toolLabelExp,
          ...(hit ? { jobType: hit.jobType, isRetainer: hit.isRetainer, ...(hit.isVariableRetainer ? { isVariableRetainer: true } : {}), ...(hit.isFixedRetainerPeriod ? { isFixedRetainerPeriod: true } : {}) } : {}),
          metadata: {
            appId,
            expRef: appId,
            ...(jobUuid ? { jobUuid } : {}),
            ...(jobExpenseUuid ? { jobExpenseUuid } : {}),
            confirmedRow: foundRow || null,
            slotNum: foundSlot || null,
            endClientName: jobClientD,
            jobName: jobNameD,
            description,
            amount: grossAmount || "",
            recDate: recDateStr,
            isOutgoings,
            accountingTool: toolLabelExp,
            ...(hit ? { jobType: hit.jobType, isRetainer: hit.isRetainer, ...(hit.isVariableRetainer ? { isVariableRetainer: true } : {}), ...(hit.isFixedRetainerPeriod ? { isFixedRetainerPeriod: true } : {}) } : {}),
          },
        });
      }
    }
  } catch { /* parity safe */ }
  return alerts;
}

export function checkUnreceivedExpensesFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const { confirmedJobs } = getProactiveEntitiesFromBundle(sharedData?.relationalBundle);
    if (confirmedJobs.length === 0) return alerts;

    const today = sharedData?.now instanceof Date ? new Date(sharedData.now) : new Date();
    today.setHours(0, 0, 0, 0);
    const graceDays = parsePostMonthEndAlertDays(
      sharedData?.postMonthEndAlertDays ?? sharedData?.relationalBundle?.masterMeta?.postMonthEndAlertDays,
      DEFAULT_POST_MONTH_END_ALERT_DAYS
    );
    const postEndGraceMs = graceDays * 24 * 60 * 60 * 1000;
    const SIXTY_DAYS_MS = 60 * 24 * 60 * 60 * 1000;
    const TOLERANCE = 1.00;

    for (const job of confirmedJobs) {
      if (!job.startRaw) continue;
      const directCostsAmt = parseMoney_(job.directCostsRaw);
      if (directCostsAmt <= 0) continue;
      if (!job.jobName) continue;

      const isFixedRet = isFixedRetainerJob_(job);
      const stableKey = buildStableJobKey_(
        job.customerName,
        job.jobName,
        job.projectCode,
        job.startRaw,
        job.endRaw
      );

      if (isFixedRet) {
        const startDate = parseConfirmedDate_(job.startRaw);
        const rawEndIsNoEnd = isNoEndDateSentinel(job.endRaw) || Boolean(job.rawJob?.no_end_date);
        const jobEndDate = !rawEndIsNoEnd ? parseConfirmedDate_(job.endRaw) : null;
        const jobEndFinite = Boolean(jobEndDate && jobEndDate.getFullYear() < 2035);
        const revenueAmt = parseMoney_(job.revenueRaw);

        if (job.childBuckets.length === 0) {
          if (!jobEndFinite || today.getTime() - jobEndDate.getTime() <= postEndGraceMs) continue;
          const periodTarget = resolveFixedRetainerPeriodTargetDirectCosts({
            baseMonthlyDirectCosts: directCostsAmt,
            rowInterval: 1,
            hasActivePeriodInvoice: true,
            jobExtraFields: job.rawJob?.extra_fields,
            periodIndex: 0,
            rowOffset: 0,
          });
          if (periodTarget.targetDirectCosts <= 0) continue;

          let totalRealReceived = 0;
          let placeholderCount = 0;
          let placeholderTotal = 0;
          for (const exp of job.parentExpenses) {
            if (!isNonEmptyVal_(exp.amountRaw) || exp.amountNum === 0) continue;
            if (isPlaceholderExpense(exp.externalAppId, exp.description, exp.status)) {
              placeholderCount++;
              placeholderTotal += exp.amountNum;
            } else {
              totalRealReceived += exp.amountNum;
            }
          }
          const unreceived = Math.round((periodTarget.targetDirectCosts - totalRealReceived) * 100) / 100;
          if (unreceived > TOLERANCE) {
            const placeholderNote =
              placeholderCount > 0
                ? ` Note: ${placeholderCount} expense(s) totalling £${placeholderTotal.toFixed(2)} are placeholders - these are not counted as received.`
                : "";
            const endStr = fmtDateShort_(jobEndDate);
            alerts.push({
              alertType: "unreceived_expenses",
              alertKey: `unreceived_expenses|${clientName}|${job.customerName || ""}|${stableKey}|unrec:${unreceived.toFixed(2)}|budget:${periodTarget.targetDirectCosts.toFixed(2)}|ph:${placeholderCount}`,
              legacyAlertKey: `unreceived_expenses|${clientName}|${job.customerName || ""}|${stableKey}`,
              stableJobKey: stableKey,
              jobUuid: job.id || undefined,
              jobType: "Retainer",
              isRetainer: true,
              recognitionSource: "job_budget",
              recognisedDirectCosts: periodTarget.targetDirectCosts.toFixed(2),
              heading: "Completed retainer has unreceived expenses",
              detail: `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""}: job ended ${endStr}, direct cost budget = £${periodTarget.targetDirectCosts.toFixed(2)}, real received expenses (excl. estimates/gaps) = £${totalRealReceived.toFixed(2)} - £${unreceived.toFixed(2)} unreceived.${placeholderNote}`,
              jobName: job.jobName,
              endClientName: job.customerName,
              projectCode: job.projectCode,
              confirmedRow: job.baseRow,
              directCosts: periodTarget.targetDirectCosts.toFixed(2),
              baseMonthlyDirectCosts: directCostsAmt.toFixed(2),
              endDate: endStr,
              unreceivedAmount: String(unreceived.toFixed(2)),
              placeholderCount: String(placeholderCount),
              placeholderTotal: String(placeholderTotal.toFixed(2)),
              metadata: {
                jobClient: job.customerName,
                jobName: job.jobName,
                endClientName: job.customerName,
                projectCode: job.projectCode,
                confirmedRow: job.baseRow,
                jobUuid: job.id || undefined,
                jobType: "Retainer",
                isRetainer: true,
                recognitionSource: "job_budget",
                recognisedDirectCosts: periodTarget.targetDirectCosts.toFixed(2),
                directCosts: periodTarget.targetDirectCosts.toFixed(2),
                baseMonthlyDirectCosts: directCostsAmt.toFixed(2),
                endDate: endStr,
                unreceivedAmount: String(unreceived.toFixed(2)),
                placeholderCount: String(placeholderCount),
                placeholderTotal: String(placeholderTotal.toFixed(2)),
                stableJobKey: stableKey,
              },
            });
          }
          continue;
        }

        if (!startDate) continue;
        const periodsForJob = sharedData?.relationalBundle?.retainerPeriodsByJobId instanceof Map
          ? (sharedData.relationalBundle.retainerPeriodsByJobId.get(job.id) || [])
          : [];
        const scheduleUnrec = resolveFixedRetainerChildSchedule_({
          effectiveBuckets: job.childBuckets,
          feeBudget: revenueAmt,
          startDate,
          endDate: jobEndDate,
          jobEndFinite,
          seriesInterval: resolveSeriesIntervalForJob_(sharedData?.relationalBundle, job),
            retainerDurMode: sharedData?.retainerDurationMode || "Raw date rounding",
          customerName: job.customerName,
          lineItemsIndex: buildAccountingInvoiceLineItemsIndex_(sharedData),
          periodsForJob,
          jobExtraFields: job.rawJob?.extra_fields,
        });

        for (const entryUnrec of scheduleUnrec.entries) {
          const {
            ci,
            cb,
            expectedMult: mult,
            endMonthDate: monthEndDate,
            periodYm,
            periodLabel,
            matchedPeriod,
          } = entryUnrec;
          const isLastPeriod = ci === scheduleUnrec.entries.length - 1;
          const periodEndDate =
            isLastPeriod && jobEndFinite && jobEndDate > monthEndDate
              ? jobEndDate
              : monthEndDate;

          if (today.getTime() - periodEndDate.getTime() <= postEndGraceMs) continue;

          const hasActiveInv = cb.invoices.some((i) => i.amountNum > 0);
          const periodTarget = resolveFixedRetainerPeriodTargetDirectCosts({
            baseMonthlyDirectCosts: directCostsAmt,
            rowInterval: mult,
            hasActivePeriodInvoice: hasActiveInv,
            period: matchedPeriod,
            jobExtraFields: job.rawJob?.extra_fields,
            periodIndex: matchedPeriod ? Number(matchedPeriod.period_index) : ci,
            rowOffset: cb.rowOffset,
            periodYm: matchedPeriod?.period_ym || periodYm,
          });
          if (periodTarget.targetDirectCosts <= 0) continue;

          let totalRealReceived = 0;
          let placeholderCount = 0;
          let placeholderTotal = 0;
          for (const exp of cb.expenses) {
            if (!isNonEmptyVal_(exp.amountRaw) || exp.amountNum === 0) continue;
            if (isPlaceholderExpense(exp.externalAppId, exp.description, exp.status)) {
              placeholderCount++;
              placeholderTotal += exp.amountNum;
            } else {
              totalRealReceived += exp.amountNum;
            }
          }

          const unreceived = Math.round((periodTarget.targetDirectCosts - totalRealReceived) * 100) / 100;
          if (unreceived > TOLERANCE) {
            const recSnap = computeFixedRetainerPeriodRecognitionSnapshot_({
              periodInvoices: cb.invoices,
              periodExpenses: cb.expenses,
              baseMonthlyRevenue: revenueAmt,
              baseMonthlyDirectCosts: directCostsAmt,
              rowInterval: mult,
            });
            const placeholderNote =
              placeholderCount > 0
                ? ` Note: ${placeholderCount} expense(s) totalling £${placeholderTotal.toFixed(2)} are placeholders - these are not counted as received.`
                : "";
            const endStr = fmtDateShort_(periodEndDate);
            const periodStableKey = `${stableKey}|period:${periodYm}`;
            const periodIdxResolved = matchedPeriod ? Number(matchedPeriod.period_index) : ci;
            alerts.push({
              alertType: "unreceived_expenses",
              alertKey: `unreceived_expenses|${clientName}|${job.customerName || ""}|${periodStableKey}|unrec:${unreceived.toFixed(2)}|budget:${periodTarget.targetDirectCosts.toFixed(2)}|ph:${placeholderCount}`,
              legacyAlertKey: `unreceived_expenses|${clientName}|${job.customerName || ""}|${periodStableKey}`,
              stableJobKey: periodStableKey,
              jobUuid: job.id || undefined,
              retainerPeriodId: matchedPeriod?.id || undefined,
              jobType: "Retainer",
              isRetainer: true,
              isFixedRetainerPeriod: true,
              ...recSnap,
              periodIndex: periodIdxResolved,
              rowOffset: cb.rowOffset,
              periodYm,
              periodLabel,
              baseMonthlyDirectCosts: directCostsAmt.toFixed(2),
              heading: "Completed retainer period has unreceived expenses",
              detail: `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""} (${periodLabel}): period ended ${endStr}, direct cost budget = £${periodTarget.targetDirectCosts.toFixed(2)}, real received expenses (excl. estimates/gaps) = £${totalRealReceived.toFixed(2)} - £${unreceived.toFixed(2)} unreceived.${placeholderNote}`,
              jobName: job.jobName,
              endClientName: job.customerName,
              projectCode: job.projectCode,
              confirmedRow: cb.sheetRow,
              directCosts: periodTarget.targetDirectCosts.toFixed(2),
              endDate: endStr,
              unreceivedAmount: String(unreceived.toFixed(2)),
              placeholderCount: String(placeholderCount),
              placeholderTotal: String(placeholderTotal.toFixed(2)),
              metadata: {
                jobClient: job.customerName,
                jobName: job.jobName,
                endClientName: job.customerName,
                projectCode: job.projectCode,
                confirmedRow: cb.sheetRow,
                jobUuid: job.id || undefined,
                retainerPeriodId: matchedPeriod?.id || undefined,
                jobType: "Retainer",
                isRetainer: true,
                isFixedRetainerPeriod: true,
                ...recSnap,
                periodIndex: periodIdxResolved,
                rowOffset: cb.rowOffset,
                periodYm,
                periodLabel,
                baseMonthlyDirectCosts: directCostsAmt.toFixed(2),
                directCosts: periodTarget.targetDirectCosts.toFixed(2),
                endDate: endStr,
                unreceivedAmount: String(unreceived.toFixed(2)),
                placeholderCount: String(placeholderCount),
                placeholderTotal: String(placeholderTotal.toFixed(2)),
                stableJobKey: periodStableKey,
              },
            });
          }
        }
        continue;
      }

      const isVarRet = isVariableRetainerJob_(job);
      const rawEndIsNoEnd = !job.endRaw || isNoEndDateSentinel(job.endRaw) || Boolean(job.rawJob?.no_end_date);
      const endDate = !rawEndIsNoEnd ? parseConfirmedDate_(job.endRaw) : null;
      const endDateFinite = Boolean(endDate && endDate.getFullYear() < 2035);
      const startDate = parseConfirmedDate_(job.startRaw);

      let expTriggerKind = "";
      let earliestOverdueMilestoneDate = null;
      let displayEndDate = endDateFinite ? fmtDateShort_(endDate) : "No end date";
      if (isVarRet) {
        if (!endDateFinite || Math.round((today.getTime() - endDate.getTime()) / 86400000) <= graceDays) continue;
        expTriggerKind = "var_retainer";
      } else if (endDateFinite && Math.round((today.getTime() - endDate.getTime()) / 86400000) > graceDays) {
        expTriggerKind = "completed";
      } else if (!endDateFinite) {
        if (!startDate) continue;
        let latestAnchor = startDate;
        for (const exp of job.allExpenses) {
          if (/^PLACE-EXP/i.test(String(exp.externalAppId || "").trim())) continue;
          const rd = parseConfirmedDate_(exp.originalReceivedDate) || parseConfirmedDate_(exp.receivedDateRaw);
          if (rd && rd > latestAnchor) latestAnchor = rd;
        }
        if (Math.round((today.getTime() - latestAnchor.getTime()) / 86400000) > 60) {
          expTriggerKind = "open_ended";
        } else {
          continue;
        }
      } else {
        let overdueMilestoneAmt = 0;
        for (const exp of job.allExpenses) {
          if (!isNonEmptyVal_(exp.amountRaw) || exp.amountNum <= 0.005) continue;
          const idStr = String(exp.externalAppId || "").trim();
          const descStr = String(exp.description || "").trim();
          const stStr = String(exp.status || "").trim();
          if (/^PLACE-EXP/i.test(idStr)) continue;
          const hasExplicitMarker = Boolean(idStr || descStr || stStr);
          if (!hasExplicitMarker) continue;
          if (!isPlaceholderExpense(idStr, descStr, stStr) && !isDraftExpense(idStr, stStr)) continue;
          const rd = parseConfirmedDate_(exp.originalReceivedDate) || parseConfirmedDate_(exp.receivedDateRaw);
          if (rd && Math.round((today.getTime() - rd.getTime()) / 86400000) > graceDays) {
            overdueMilestoneAmt += exp.amountNum;
            if (!earliestOverdueMilestoneDate || rd < earliestOverdueMilestoneDate) {
              earliestOverdueMilestoneDate = rd;
            }
          }
        }
        if (overdueMilestoneAmt > TOLERANCE) {
          expTriggerKind = "overdue_milestone";
        } else {
          continue;
        }
      }

      let totalRealReceived = 0;
      let placeholderCount = 0;
      let placeholderTotal = 0;
      for (const exp of job.allExpenses) {
        if (!isNonEmptyVal_(exp.amountRaw) || exp.amountNum === 0) continue;
        if (isPlaceholderExpense(exp.externalAppId, exp.description, exp.status)) {
          placeholderCount++;
          placeholderTotal += exp.amountNum;
        } else {
          totalRealReceived += exp.amountNum;
        }
      }

      const unreceived = Math.round((directCostsAmt - totalRealReceived) * 100) / 100;
      if (unreceived > TOLERANCE) {
        const overdueMilestoneDateStr = earliestOverdueMilestoneDate
          ? fmtDateShort_(earliestOverdueMilestoneDate)
          : "";
        const placeholderNote =
          placeholderCount > 0
            ? ` Note: ${placeholderCount} expense(s) totalling £${placeholderTotal.toFixed(2)} are placeholders - these are not counted as received.`
            : "";
        const heading =
          expTriggerKind === "var_retainer"
            ? "Completed retainer month has unreceived expenses"
            : expTriggerKind === "open_ended"
              ? "Open-ended job has unreceived expenses"
              : expTriggerKind === "overdue_milestone"
                ? "Ongoing job has overdue expected direct cost"
                : "Completed job has unreceived expenses";
        const statusPhrase =
          expTriggerKind === "var_retainer"
            ? `month ended ${displayEndDate}`
            : expTriggerKind === "open_ended"
              ? "open-ended job has had no direct cost activity for over 60 days"
              : expTriggerKind === "overdue_milestone"
                ? graceDays === 0
                  ? `expected direct cost date${overdueMilestoneDateStr ? ` (${overdueMilestoneDateStr})` : ""} is overdue (job ends ${displayEndDate})`
                  : `expected direct cost date${overdueMilestoneDateStr ? ` (${overdueMilestoneDateStr})` : ""} is over ${graceDays} ${graceDays === 1 ? "day" : "days"} overdue (job ends ${displayEndDate})`
                : `job ended ${displayEndDate}`;
        alerts.push({
          alertType: "unreceived_expenses",
          alertKey: `unreceived_expenses|${clientName}|${job.customerName || ""}|${stableKey}|unrec:${unreceived.toFixed(2)}|budget:${directCostsAmt.toFixed(2)}|ph:${placeholderCount}`,
          legacyAlertKey: `unreceived_expenses|${clientName}|${job.customerName || ""}|${stableKey}`,
          stableJobKey: stableKey,
          ...(job.id ? { jobUuid: job.id } : {}),
          ...(job.startRaw ? { startDate: fmtDateShort_(parseConfirmedDate_(job.startRaw)) || String(job.startRaw) } : {}),
          jobType: isVarRet ? "Retainer" : "Project",
          isRetainer: isVarRet,
          recognitionSource: "job_budget",
          recognisedDirectCosts: directCostsAmt.toFixed(2),
          ...(isVarRet ? { isVariableRetainer: true } : {}),
          ...(expTriggerKind === "open_ended" ? { isOpenEndedProject: true } : {}),
          ...(expTriggerKind === "overdue_milestone" ? { isOverdueProjectMilestone: true } : {}),
          ...(expTriggerKind === "overdue_milestone" && overdueMilestoneDateStr ? { overdueMilestoneDate: overdueMilestoneDateStr } : {}),
          heading,
          detail: `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""}: ${statusPhrase}, direct cost budget = £${directCostsAmt.toFixed(2)}, real received expenses (excl. estimates/gaps) = £${totalRealReceived.toFixed(2)} - £${unreceived.toFixed(2)} unreceived.${placeholderNote}`,
          jobName: job.jobName,
          endClientName: job.customerName,
          projectCode: job.projectCode,
          confirmedRow: job.baseRow,
          directCosts: directCostsAmt.toFixed(2),
          endDate: displayEndDate,
          unreceivedAmount: String(unreceived.toFixed(2)),
          placeholderCount: String(placeholderCount),
          placeholderTotal: String(placeholderTotal.toFixed(2)),
          metadata: {
            jobClient: job.customerName,
            jobName: job.jobName,
            endClientName: job.customerName,
            projectCode: job.projectCode,
            confirmedRow: job.baseRow,
            ...(job.id ? { jobUuid: job.id } : {}),
            ...(job.startRaw ? { startDate: fmtDateShort_(parseConfirmedDate_(job.startRaw)) || String(job.startRaw) } : {}),
            jobType: isVarRet ? "Retainer" : "Project",
            isRetainer: isVarRet,
            recognitionSource: "job_budget",
            recognisedDirectCosts: directCostsAmt.toFixed(2),
            ...(isVarRet ? { isVariableRetainer: true } : {}),
            ...(expTriggerKind === "open_ended" ? { isOpenEndedProject: true } : {}),
            ...(expTriggerKind === "overdue_milestone" ? { isOverdueProjectMilestone: true } : {}),
            ...(expTriggerKind === "overdue_milestone" && overdueMilestoneDateStr ? { overdueMilestoneDate: overdueMilestoneDateStr } : {}),
            directCosts: directCostsAmt.toFixed(2),
            endDate: displayEndDate,
            unreceivedAmount: String(unreceived.toFixed(2)),
            placeholderCount: String(placeholderCount),
            placeholderTotal: String(placeholderTotal.toFixed(2)),
            stableJobKey: stableKey,
          },
        });
      }
    }
  } catch { /* parity safe */ }
  return alerts;
}

// ---------------------------------------------------------------------------
// 4 Pure-Entity Outgoings / P&L Quarantine / Part-Paid / Salaries Checks
// ---------------------------------------------------------------------------

export function checkStaleUnreconGapExpensesFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const bundle = sharedData?.relationalBundle;
    const { outgoingItems } = getProactiveEntitiesFromBundle(bundle);
    if (outgoingItems.length === 0) return alerts;

    const today = sharedData?.now instanceof Date ? new Date(sharedData.now) : new Date();
    today.setHours(0, 0, 0, 0);
    const graceDays = parsePostMonthEndAlertDays(
      sharedData?.postMonthEndAlertDays ?? bundle?.masterMeta?.postMonthEndAlertDays,
      DEFAULT_POST_MONTH_END_ALERT_DAYS
    );
    const postMonthEndMs = graceDays * 24 * 60 * 60 * 1000;

    for (const item of outgoingItems) {
      const contractor = item.name;
      if (!contractor) continue;
      const contrLower = contractor.toLowerCase();
      if (contrLower === "contractors" || contrLower.startsWith("total") || contrLower.startsWith("=")) {
        continue;
      }
      const isContractorRow = String(item.section || "").toLowerCase() === "contractor";

      for (const mo of item.months) {
        if (hasValStr_(mo.rawAmount) && Math.abs(mo.amountNum) < 0.01) continue;
        const blocks = extractNoteBlocksFromMonth_(mo);
        if (blocks.length === 0) continue;

        let realReceivedTotal = 0;
        for (const blk of blocks) {
          const bId = blk.match(/\{App ID:\s*([^}]+)\}/i)?.[1]?.trim() || "";
          const bDesc = blk.match(/\{Description:\s*([^}]*)\}/i)?.[1]?.trim() || "";
          const bSt = blk.match(/\{Status:\s*([^}]*)\}/i)?.[1]?.trim().toLowerCase() || "";
          const bAmt = parseMoney_(blk.match(/\{Amt:\s*([^}]+)\}/i)?.[1] || "");
          if (["void", "deleted", "cancelled"].includes(bSt)) continue;
          if (!isPlaceholderExpense(bId, bDesc, bSt) && bAmt > 0.005) {
            realReceivedTotal += bAmt;
          }
        }
        realReceivedTotal = Math.round(realReceivedTotal * 100) / 100;

        const monthYm = mo.ym || parseYmFromHeaderLabel_(mo.monthHeader);
        let monthEndDate = null;
        if (/^\d{4}-\d{2}$/.test(monthYm)) {
          const yr = parseInt(monthYm.slice(0, 4), 10);
          const mo0 = parseInt(monthYm.slice(5, 7), 10) - 1;
          monthEndDate = new Date(yr, mo0 + 1, 0);
          monthEndDate.setHours(0, 0, 0, 0);
        }

        for (const block of blocks) {
          const appId = block.match(/\{App ID:\s*([^}]+)\}/i)?.[1]?.trim() || "";
          const upperRef = (appId || block).toUpperCase();
          const isGapBlock =
            upperRef.includes("UNRECON-GAP") ||
            upperRef.includes("PLACE-GAP") ||
            upperRef.includes("MANUAL-GAP");
          const isContractorPlaceholderBlock =
            !isGapBlock &&
            isContractorRow &&
            !upperRef.includes("PLACE-COMM") &&
            (upperRef.includes("PLACE-EXP") ||
              upperRef.includes("MANUAL-EXP") ||
              upperRef.includes("MANUAL-ENTRY"));

          if (!isGapBlock && !isContractorPlaceholderBlock) continue;

          const amtStr = block.match(/\{Amt:\s*([^}]+)\}/i)?.[1] || "";
          const amount = parseMoney_(amtStr);
          const status = block.match(/\{Status:\s*([^}]*)\}/i)?.[1]?.trim().toLowerCase() || "";
          const recDateRaw = block.match(/\{Rec date:\s*([^}]*)\}/i)?.[1]?.trim() || "";
          const payDateRaw = block.match(/\{Pay date:\s*([^}]*)\}/i)?.[1]?.trim() || "";
          const desc = block.match(/\{Description:\s*([^}]*)\}/i)?.[1]?.trim() || "";

          if (["paid", "complete", "received", "part-paid (paid)", "void", "deleted", "cancelled"].includes(status)) {
            continue;
          }
          if (amount < 0.01) continue;

          const recDate = parseConfirmedDate_(recDateRaw) || parseConfirmedDate_(mo.monthHeader) || monthEndDate;
          const dueAnchor =
            monthEndDate && recDate
              ? recDate > monthEndDate
                ? recDate
                : monthEndDate
              : recDate || monthEndDate;
          if (!dueAnchor) continue;

          const diffMs = today.getTime() - dueAnchor.getTime();
          if (diffMs > postMonthEndMs) {
            const daysOverdue = Math.floor(diffMs / (24 * 60 * 60 * 1000));
            const weeksAgo = Math.floor(daysOverdue / 7);
            const recDateFormatted = fmtDateShort_(recDate || dueAnchor);
            const cellCoord = mo.cellCoord;
            const prefix = isGapBlock ? "UNRECON-GAP" : "PLACE-EXP";
            const safeAppId =
              appId && appId !== "UNRECON-GAP"
                ? appId
                : `${prefix}-${mo.monthHeader}-${contractor.replace(/[^a-zA-Z0-9]/g, "")}-${cellCoord}`;
            const overdueDesc = daysOverdue < 14
              ? `${daysOverdue} days overdue`
              : `${weeksAgo} weeks ago - overdue`;
            const heading = isGapBlock
              ? "Overdue contractor balance"
              : "Unreceived contractor placeholder";
            const detail = isGapBlock
              ? `${contractor} (${mo.monthHeader ? `${mo.monthHeader}` : "Outgoings"}): balance [${appId || "Gap"}] of £${amount.toFixed(2)} has expected date ${recDateFormatted} (${overdueDesc}).`
              : `${contractor} (${mo.monthHeader ? `${mo.monthHeader}` : "Contractors"}): placeholder [${appId || "Placeholder"}] of £${amount.toFixed(2)} has expected date ${recDateFormatted} (${overdueDesc}).`;
            const cellBudgetTotal = mo.amountNum > 0.005 ? mo.amountNum : Math.round((realReceivedTotal + amount) * 100) / 100;

            alerts.push({
              alertType: "stale_unrecon_gap",
              alertKey: `stale_unrecon_gap|${clientName}|${safeAppId}|${recDateFormatted}`,
              legacyAlertKey: `stale_unrecon_gap|${clientName}|${safeAppId}`,
              heading,
              detail,
              contractor,
              jobName: contractor,
              endClientName: contractor,
              month: mo.monthHeader,
              cellCoord,
              appId,
              amount: amount.toFixed(2),
              recDate: recDateFormatted,
              daysOverdue: String(daysOverdue),
              weeksAgo: String(weeksAgo),
              isGapBlock,
              realReceivedTotal: realReceivedTotal.toFixed(2),
              cellBudgetTotal: cellBudgetTotal.toFixed(2),
              sourceTab: "Outgoings",
              rowNum: item.sheetRowNum || null,
              outgoingItemUuid: item.id || null,
              periodYm: monthYm,
              stableJobKey: safeAppId,
              metadata: {
                sourceTab: "Outgoings",
                contractor,
                jobName: contractor,
                endClientName: contractor,
                month: mo.monthHeader,
                cellCoord,
                appId,
                amount: amount.toFixed(2),
                recDate: recDateFormatted,
                payDate: payDateRaw,
                daysOverdue: String(daysOverdue),
                weeksAgo: String(weeksAgo),
                isGapBlock,
                realReceivedTotal: realReceivedTotal.toFixed(2),
                cellBudgetTotal: cellBudgetTotal.toFixed(2),
                description: desc || (isGapBlock ? "Manual/Unaccounted balance (Gap)" : "Unreceived placeholder entry"),
                rowNum: item.sheetRowNum || null,
                outgoingItemUuid: item.id || null,
                periodYm: monthYm,
                stableJobKey: safeAppId,
              },
            });
          }
        }
      }
    }
  } catch (e) {
    console.error(`Error in checkStaleUnreconGapExpensesFromEntities_ for ${clientName}:`, e.message);
  }
  return alerts;
}

export function checkPartPaidBalancesFromEntities_(clientName, clientSheetId, masterSheetId, sharedData) {
  const alerts = [];
  const normalizeInvoiceRefKey_ = (raw) => {
    const cleaned = String(raw ?? "").trim().toUpperCase().replace(/[\s\u00A0]/g, "");
    if (!cleaned) return "";
    const stripped = cleaned.replace(/^INV[-_]?/i, "");
    return stripped || cleaned;
  };
  const normalizeExpenseBaseId_ = (raw) =>
    String(raw || "").trim().replace(/-(?:bal|p\d+)$/i, "").trim().toLowerCase();

  try {
    const bundle = sharedData?.relationalBundle;
    const { confirmedJobs, outgoingItems } = getProactiveEntitiesFromBundle(bundle);

    // 1. INVOICE PART-PAID BALANCES (all 1:N invoices, no 3-slot cap, no !clientSheetId guard)
    const jobRefTotals = new Map();
    const globalRefTotals = new Map();
    for (const job of confirmedJobs) {
      if (!job.customerName && !job.jobName) continue;
      for (const inv of job.allInvoices) {
        const normRef = normalizeInvoiceRefKey_(inv.invoiceRef);
        if (!normRef || inv.amountNum <= 0.005) continue;
        const jKey = `${job.customerName.toLowerCase()}|||${job.jobName.toLowerCase()}|||${normRef}`;
        const jb = jobRefTotals.get(jKey) || { total: 0, count: 0 };
        jb.total += inv.amountNum;
        jb.count += 1;
        jobRefTotals.set(jKey, jb);

        const gb = globalRefTotals.get(normRef) || { total: 0, count: 0 };
        gb.total += inv.amountNum;
        gb.count += 1;
        globalRefTotals.set(normRef, gb);
      }
    }

    for (const job of confirmedJobs) {
      if (!job.customerName && !job.jobName) continue;
      for (const inv of job.allInvoices) {
        const rawStatus = inv.status.toLowerCase();
        if (!rawStatus.includes("balance") || !rawStatus.includes("part")) continue;
        const balanceAmt = inv.amountNum;
        if (balanceAmt <= 0.005) continue;

        const refVal = inv.invoiceRef;
        const normRef = normalizeInvoiceRefKey_(refVal);
        const jobBucket = normRef
          ? jobRefTotals.get(`${job.customerName.toLowerCase()}|||${job.jobName.toLowerCase()}|||${normRef}`)
          : null;
        const globalBucket = normRef ? globalRefTotals.get(normRef) : null;
        let totalInvoiceAmt = null;
        if (jobBucket && jobBucket.count >= 2 && jobBucket.total > balanceAmt + 0.005) {
          totalInvoiceAmt = Math.round(jobBucket.total * 100) / 100;
        } else if (globalBucket && globalBucket.count >= 2 && globalBucket.total > balanceAmt + 0.005) {
          totalInvoiceAmt = Math.round(globalBucket.total * 100) / 100;
        }
        const totalAmountStr = totalInvoiceAmt !== null ? totalInvoiceAmt.toFixed(2) : "";

        const sendDateObj = parseConfirmedDate_(inv.sendDateRaw) || new Date();
        const daysToPay = parseInt(inv.daysToPayRaw, 10) || 0;
        const projectedDateObj = new Date(sendDateObj.getTime() + daysToPay * 86400000);
        const sendDateStr = fmtDateShort_(sendDateObj);
        const projectedDateStr = fmtDateShort_(projectedDateObj);
        const isoTargetDate = toInputDateFormat(projectedDateObj);
        const endClient = job.customerName || clientName;
        const displayRef = refVal
          ? /[A-Za-z]/.test(refVal)
            ? refVal
            : `INV-${refVal}`
          : "Unreferenced";
        const confRowNum = inv.effectiveRowNum || job.baseRow;
        const explanation = `Pulse has projected the remaining balance of £${balanceAmt.toFixed(2)} to be collected on ${projectedDateStr} based on the overdue mid-month collection rule (${daysToPay} days from send date). You can adjust this expected collection date below if agreed otherwise.`;

        alerts.push({
          alertType: "part_paid_balance",
          alertKey: `part_paid_balance|${clientName}|invoice|${confRowNum}|${inv.slotNum}|${refVal || "noref"}`,
          legacyAlertKey: `part_paid_balance|${clientName}|${job.id || confRowNum}|${refVal || confRowNum}`,
          heading: "Part-paid invoice balance",
          detail: `${endClient} | ${job.jobName}: invoice ${displayRef}${totalAmountStr ? ` (total £${totalAmountStr})` : ""} has an unpaid balance of £${balanceAmt.toFixed(2)}. Projected payment date: ${projectedDateStr}.`,
          itemType: "invoice",
          clientName,
          endClientName: endClient,
          jobName: job.jobName,
          confirmedRow: confRowNum,
          slot: inv.slotNum,
          ...(job.id ? { jobUuid: job.id } : {}),
          ...(inv.id ? { invoiceUuid: inv.id } : {}),
          ref: displayRef,
          rawRef: refVal,
          balanceAmount: balanceAmt.toFixed(2),
          ...(totalAmountStr ? { totalAmount: totalAmountStr } : {}),
          sendDate: sendDateStr,
          daysToPay: String(daysToPay),
          targetDate: projectedDateStr,
          isoTargetDate,
          explanation,
          stableJobKey: `${endClient}|${job.jobName}`,
          metadata: {
            itemType: "invoice",
            clientName,
            endClientName: endClient,
            jobName: job.jobName,
            confirmedRow: confRowNum,
            slot: inv.slotNum,
            ...(job.id ? { jobUuid: job.id } : {}),
            ...(inv.id ? { invoiceUuid: inv.id } : {}),
            ref: displayRef,
            rawRef: refVal,
            balanceAmount: balanceAmt.toFixed(2),
            ...(totalAmountStr ? { totalAmount: totalAmountStr } : {}),
            sendDate: sendDateStr,
            daysToPay: String(daysToPay),
            targetDate: projectedDateStr,
            isoTargetDate,
            explanation,
            clientSheetId,
            masterSheetId,
          },
        });
      }
    }

    // 2. EXPENSE PART-PAID BALANCES (all rows, all N FY months, no 350-row cap)
    for (const item of outgoingItems) {
      const contractor = item.name;
      if (
        !contractor ||
        contractor.toLowerCase() === "contractors" ||
        contractor.toLowerCase().startsWith("total")
      ) {
        continue;
      }

      const rowAppIdTotals = new Map();
      const blocksByMonth = [];
      for (const mo of item.months) {
        const blocks = extractNoteBlocksFromMonth_(mo);
        blocksByMonth.push({ mo, blocks });
        for (const sb of blocks) {
          const bAppId = sb.match(/\{App ID:\s*([^}]+)\}/i)?.[1]?.trim() || "";
          const bBaseId = normalizeExpenseBaseId_(bAppId);
          if (!bBaseId) continue;
          const bAmt = parseMoney_(sb.match(/\{Amt:\s*([^}]+)\}/i)?.[1] || "");
          if (bAmt <= 0.005) continue;
          const bucket = rowAppIdTotals.get(bBaseId) || { total: 0, count: 0 };
          bucket.total += bAmt;
          bucket.count += 1;
          rowAppIdTotals.set(bBaseId, bucket);
        }
      }

      for (const { mo, blocks } of blocksByMonth) {
        const cellAppIdTotals = new Map();
        for (const b of blocks) {
          const bAppId = b.match(/\{App ID:\s*([^}]+)\}/i)?.[1]?.trim() || "";
          const bBaseId = normalizeExpenseBaseId_(bAppId);
          if (!bBaseId) continue;
          const bAmt = parseMoney_(b.match(/\{Amt:\s*([^}]+)\}/i)?.[1] || "");
          if (bAmt <= 0.005) continue;
          const bucket = cellAppIdTotals.get(bBaseId) || { total: 0, count: 0 };
          bucket.total += bAmt;
          bucket.count += 1;
          cellAppIdTotals.set(bBaseId, bucket);
        }

        for (const block of blocks) {
          const status = block.match(/\{Status:\s*([^}]*)\}/i)?.[1]?.trim().toLowerCase() || "";
          if (!status.includes("balance") || !status.includes("part")) continue;

          const appId = block.match(/\{App ID:\s*([^}]+)\}/i)?.[1]?.trim() || "";
          const amount = parseMoney_(block.match(/\{Amt:\s*([^}]+)\}/i)?.[1] || "");
          if (amount <= 0.005) continue;

          const baseId = normalizeExpenseBaseId_(appId);
          const cellBucket = baseId ? cellAppIdTotals.get(baseId) : null;
          const rowBucket = baseId ? rowAppIdTotals.get(baseId) : null;
          let matchedBucket = null;
          if (cellBucket && cellBucket.count >= 2 && cellBucket.total > amount + 0.005) {
            matchedBucket = cellBucket;
          } else if (rowBucket && rowBucket.count >= 2 && rowBucket.total > amount + 0.005) {
            matchedBucket = rowBucket;
          }
          const totalAmountStr = matchedBucket ? (Math.round(matchedBucket.total * 100) / 100).toFixed(2) : "";
          const recDateRaw = block.match(/\{Rec date:\s*([^}]*)\}/i)?.[1]?.trim() || "";
          const payDateRaw = block.match(/\{Pay date:\s*([^}]*)\}/i)?.[1]?.trim() || "";
          const cellCoord = mo.cellCoord;
          const explanation = `Pulse has projected this remaining expense balance of £${amount.toFixed(2)} to be paid on ${payDateRaw || "the estimated date"} based on the contractor monthly pay run rule (28th of the month, cutoff 20th). You can adjust this expected payment date below if agreed otherwise.`;

          alerts.push({
            alertType: "part_paid_balance",
            alertKey: `part_paid_balance|${clientName}|expense|${cellCoord}|${appId || "part"}`,
            legacyAlertKey: `part_paid_balance|${clientName}|expense|${cellCoord}`,
            heading: "Part-paid expense balance",
            detail: `${contractor}${mo.monthHeader || mo.ym ? ` (${mo.monthHeader || mo.ym})` : ""}: expense ${appId || ""}${totalAmountStr ? ` (total £${totalAmountStr})` : ""} has an unpaid balance of £${amount.toFixed(2)}. Projected payment date: ${payDateRaw || "estimated"}.`,
            itemType: "expense",
            clientName,
            endClientName: contractor,
            jobName: contractor,
            contractor,
            cellCoord,
            rowNum: item.sheetRowNum || null,
            ...(item.id ? { outgoingItemUuid: item.id } : {}),
            ...(mo.ym ? { periodYm: mo.ym } : {}),
            appId,
            balanceAmount: amount.toFixed(2),
            ...(totalAmountStr ? { totalAmount: totalAmountStr } : {}),
            recDate: recDateRaw,
            targetDate: payDateRaw,
            isoTargetDate: toInputDateFormat(payDateRaw),
            explanation,
            stableJobKey: `${contractor}|${cellCoord}`,
            metadata: {
              itemType: "expense",
              clientName,
              endClientName: contractor,
              jobName: contractor,
              contractor,
              cellCoord,
              rowNum: item.sheetRowNum || null,
              ...(item.id ? { outgoingItemUuid: item.id } : {}),
              ...(mo.ym ? { periodYm: mo.ym } : {}),
              appId,
              balanceAmount: amount.toFixed(2),
              ...(totalAmountStr ? { totalAmount: totalAmountStr } : {}),
              recDate: recDateRaw,
              targetDate: payDateRaw,
              isoTargetDate: toInputDateFormat(payDateRaw),
              explanation,
              clientSheetId,
              masterSheetId,
            },
          });
        }
      }
    }
  } catch (err) {
    console.error(`Error in checkPartPaidBalancesFromEntities_ for ${clientName}:`, err.message);
  }
  return alerts;
}

export function checkQuarantinedPLCategoriesFromEntities_(clientName, masterSheetId, sharedData) {
  const alerts = [];
  try {
    const bundle = sharedData?.relationalBundle;
    const quarantinedCats = Array.isArray(bundle?.quarantinedPlCategories)
      ? bundle.quarantinedPlCategories
      : [];
    if (quarantinedCats.length === 0) return alerts;

    const plFromAppRows = Array.isArray(bundle?.orderedPlFromAppColA)
      ? bundle.orderedPlFromAppColA
      : [];

    const logEntries = Array.isArray(bundle?.automationLogEntries)
      ? bundle.automationLogEntries
      : [];
    const logDetailsMap = new Map();
    for (let i = 0; i < Math.min(logEntries.length, 100); i++) {
      const logSummary = String(logEntries[i]?.summary || "").trim();
      const match = logSummary.match(/New P&L Category Quarantined:\s*"([^"]+)"/i);
      if (match) {
        const catName = match[1].trim();
        if (!logDetailsMap.has(catName.toLowerCase())) {
          logDetailsMap.set(catName.toLowerCase(), {
            timestamp: String(logEntries[i]?.timestampFormatted || ""),
            details: String(logEntries[i]?.details || "").trim(),
          });
        }
      }
    }

    for (const q of quarantinedCats) {
      const catName = q.name;
      const cleanCat = String(catName || "").replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
      const isOtherExpenses = /^other\s+expenses?$/i.test(cleanCat);
      const logInfo = logDetailsMap.get(catName.toLowerCase());
      const tsStr = logInfo?.timestamp || new Date().toISOString();
      const alertKey = `unmapped_pl_category|${clientName}|${catName}`;
      const sectionInfo = detectPLSectionForAccount(plFromAppRows, catName);
      const suggestedChoice = isOtherExpenses
        ? "non_delivery_expense"
        : sectionInfo?.suggestedClassification || "delivery_expense";

      alerts.push({
        alertType: "unmapped_pl_category",
        alertKey,
        legacyAlertKey: alertKey,
        severity: "actionable",
        category: "Expenses",
        heading: `Unmapped P&L category: "${catName}"`,
        title: `Unmapped P&L category: "${catName}"`,
        categoryName: catName,
        cleanName: catName,
        quarantineRow: q.rowNum,
        plSection: sectionInfo?.rawSection || null,
        plSectionType: sectionInfo?.sectionType || null,
        suggestedClassification: suggestedChoice,
        detail: `The nominal account "${catName}" was detected in the P&L report${sectionInfo?.sectionType ? ` under ${sectionInfo.sectionType}` : ""} but has not yet been classified. It has been temporarily quarantined to protect expenses from unverified accounts. Please choose how this account should be classified.`,
        clientName,
        timestamp: tsStr,
        metadata: {
          clientName,
          categoryName: catName,
          cleanName: catName,
          quarantineRow: q.rowNum,
          masterSheetId,
          timestamp: tsStr,
          logDetails: logInfo?.details || "",
          plSection: sectionInfo?.rawSection || null,
          plSectionType: sectionInfo?.sectionType || null,
          suggestedClassification: suggestedChoice,
        },
      });
    }
  } catch (e) {
    console.error(`Error in checkQuarantinedPLCategoriesFromEntities_ for ${clientName}:`, e.message);
    sharedData?._failedProactiveTypes?.add?.("unmapped_pl_category");
  }
  return alerts;
}

function collectEmployeeMonthlyBuckets_(emp, salLookup) {
  const rawScalars =
    emp?.raw_scalars && typeof emp.raw_scalars === "object" ? emp.raw_scalars : {};
  const fcOverrideMonths = new Set();
  if (rawScalars._forecastOverrideMonths && typeof rawScalars._forecastOverrideMonths === "object") {
    for (const ym of Object.keys(rawScalars._forecastOverrideMonths)) {
      if (!PROTOTYPE_KEYS.has(ym) && /^\d{4}-\d{2}$/.test(ym)) {
        fcOverrideMonths.add(ym);
      }
    }
  }

  const colToKey = salLookup?.colToKey instanceof Map ? salLookup.colToKey : new Map();
  const actualByYm = new Map();
  const forecastByYm = new Map();

  const putSub = (targetMap, ym, subKey, val, skipIfFcOv = false) => {
    if (!isNonEmptyVal_(val) || String(val).trim() === "") return;
    if (skipIfFcOv && fcOverrideMonths.has(ym)) return;
    if (!targetMap.has(ym)) {
      targetMap.set(ym, {
        hasAny: false,
        salary: 0,
        ee_nic: 0,
        er_nic: 0,
        student_loan: 0,
        ee_pension: 0,
        er_pension: 0,
        paye: 0,
      });
    }
    const bucket = targetMap.get(ym);
    bucket.hasAny = true;
    const normSub = String(subKey || "salary").toLowerCase();
    if (SALARIES_SUBCOL_KEYS.includes(normSub)) {
      bucket[normSub] = parseSalaryCellNum_(val);
    }
  };

  const applyMap = (rawMap, targetMap, skipIfFcOv = false, isLegacyColMap = false) => {
    if (!rawMap || typeof rawMap !== "object") return;
    for (const [k, v] of Object.entries(rawMap)) {
      if (PROTOTYPE_KEYS.has(k) || !isNonEmptyVal_(v)) continue;
      if (isLegacyColMap) {
        const c = parseInt(k, 10);
        if (!Number.isInteger(c) || c < 11) continue;
        const semKey = colToKey.get(c);
        if (!semKey) continue;
        const [ym, sub] = semKey.split(":");
        putSub(targetMap, ym, sub, v, skipIfFcOv);
      } else if (/^\d{4}-\d{2}$/.test(k)) {
        putSub(targetMap, k, "salary", v, skipIfFcOv);
      } else if (k.length > 8 && k[7] === ":") {
        const ym = k.slice(0, 7);
        if (/^\d{4}-\d{2}$/.test(ym)) {
          putSub(targetMap, ym, k.slice(8), v, skipIfFcOv);
        }
      }
    }
  };

  // Legacy col-keyed maps first, then semantic YYYY-MM maps override (matching buildSalaryCheckData_)
  applyMap(emp?.monthly_overrides, actualByYm, true, true);
  applyMap(emp?.monthly_ym_overrides, actualByYm, true, false);
  applyMap(emp?.monthly_forecasts, forecastByYm, false, true);
  applyMap(emp?.monthly_ym_forecasts, forecastByYm, false, false);

  return { actualByYm, forecastByYm };
}

export async function checkSalaryForecastInActualMonthFromEntities_(
  clientName,
  clientSheetId,
  masterSheetId,
  sharedData,
  sheets
) {
  const alerts = [];
  try {
    const bundle = sharedData?.relationalBundle;
    const employees = Array.isArray(bundle?.employees) ? bundle.employees : [];
    if (employees.length === 0) return alerts;

    const salLookup = bundle?.ymLookups?.Salaries || null;
    const tki = bundle?.tenantKeyInfo || null;
    const { outgoingItems } = getProactiveEntitiesFromBundle(bundle);

    // Build contractor totals by (normalized name, ym) across ALL contractors & ALL N FYs (no 98-row cap)
    const contractorAmtByNameYm = new Map();
    for (const item of outgoingItems) {
      if (item.section !== "contractor" && item.section !== "making_up_cos") continue;
      if (!item.normName) continue;
      for (const mo of item.months) {
        const amt = parseSalaryCellNum_(mo.rawAmount);
        if (!amt) continue;
        const k = `${item.normName}|${mo.ym}`;
        contractorAmtByNameYm.set(k, (contractorAmtByNameYm.get(k) || 0) + amt);
      }
    }

    const now = sharedData?.now instanceof Date ? sharedData.now : new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const minCheckMonthStart = new Date(now.getFullYear(), now.getMonth() - 3, 1);

    // Collect ALL employee monthly buckets across ALL employees (no 50-employee cap!)
    const empRecords = [];
    const candidateYmSet = new Set();
    if (salLookup?.baseYmToCol instanceof Map) {
      for (const ym of salLookup.baseYmToCol.keys()) candidateYmSet.add(ym);
    }
    if (tki?.fy_start_date) {
      const fyCount = Math.max(3, Number(tki.fy_count) || 3);
      const cal = computeFyCalendar(tki.fy_start_date, { fyCount });
      for (const m of cal?.months || []) {
        if (m?.ym) candidateYmSet.add(m.ym);
      }
    }

    const empBucketsList = [];
    /** @type {Map<string, Map<string, string>>} */
    const untaggedOverrideSigsByEmp = new Map();
    for (let eIdx = 0; eIdx < employees.length; eIdx++) {
      const emp = employees[eIdx];
      const empKey = String(emp.id || `idx:${eIdx}`);
      const { actualByYm, forecastByYm } = collectEmployeeMonthlyBuckets_(emp, salLookup);
      empBucketsList.push({ emp, empKey, actualByYm, forecastByYm });
      const ymMap = new Map();
      for (const [ym, b] of actualByYm.entries()) {
        if (!b?.hasAny) continue;
        ymMap.set(
          ym,
          buildPayrollOverrideSignature([
            b.salary,
            b.ee_nic,
            b.er_nic,
            b.student_loan,
            b.ee_pension,
            b.er_pension,
            b.paye,
          ])
        );
      }
      if (ymMap.size > 0) untaggedOverrideSigsByEmp.set(empKey, ymMap);
    }
    const curCalYm = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
    const inferredStandingFutureOverrides = computeStandingFutureSheetOverrideMap({
      employeeOverrideSigsByYm: untaggedOverrideSigsByEmp,
      allIsoMonths: Array.from(candidateYmSet),
      currentCalendarYm: curCalYm,
    });

    for (const { emp, empKey, actualByYm, forecastByYm } of empBucketsList) {
      const rawScalars =
        emp?.raw_scalars && typeof emp.raw_scalars === "object" ? emp.raw_scalars : {};
      for (const ym of Array.from(actualByYm.keys())) {
        if (inferredStandingFutureOverrides.has(`${empKey}::${ym}`)) {
          actualByYm.delete(ym);
        }
      }
      const name = String(
        Object.prototype.hasOwnProperty.call(rawScalars, "0")
          ? rawScalars["0"]
          : (emp.employee_name || "")
      ).trim();
      if (!name || name.startsWith("Employee commissions (")) continue;

      for (const ym of actualByYm.keys()) candidateYmSet.add(ym);
      for (const ym of forecastByYm.keys()) candidateYmSet.add(ym);

      const role = String(
        Object.prototype.hasOwnProperty.call(rawScalars, "1")
          ? rawScalars["1"]
          : (emp.role_title || "")
      ).trim();
      const startRaw = Object.prototype.hasOwnProperty.call(rawScalars, "4")
        ? rawScalars["4"]
        : (emp.start_date || "");
      const endRaw = Object.prototype.hasOwnProperty.call(rawScalars, "5")
        ? rawScalars["5"]
        : (emp.end_date || "");
      const delRaw = Object.prototype.hasOwnProperty.call(rawScalars, "6")
        ? rawScalars["6"]
        : (emp.delivery_pct ?? "");
      const rawRowNum =
        emp.sheet_row_num !== null && emp.sheet_row_num !== undefined
          ? Number(emp.sheet_row_num)
          : NaN;

      empRecords.push({
        employeeUuid: emp.id || null,
        sheetRow: Number.isInteger(rawRowNum) && rawRowNum >= 4 && rawRowNum <= 53 ? rawRowNum : null,
        name,
        normName: normalizePersonName_(name),
        role,
        startRaw,
        endRaw,
        deliveryPct: Math.round(parseDeliveryFraction_(delRaw) * 100),
        actualByYm,
        forecastByYm,
      });
    }

    const sortedYms = Array.from(candidateYmSet).sort();
    const candidateMonths = [];
    for (const ym of sortedYms) {
      if (!/^\d{4}-\d{2}$/.test(ym)) continue;
      const year = parseInt(ym.slice(0, 4), 10);
      const monthIdx = parseInt(ym.slice(5, 7), 10) - 1;
      if (monthIdx < 0 || monthIdx > 11) continue;
      const monthStart = new Date(year, monthIdx, 1);
      if (monthStart < minCheckMonthStart) continue;

      const label = formatYmLabel_(ym);
      const nextMonth = new Date(year, monthIdx + 1, 1);
      const suggestedNextStartIso = `${nextMonth.getFullYear()}-${String(nextMonth.getMonth() + 1).padStart(2, "0")}-01`;

      let actualEmployeeCount = 0;
      const forecastOnlyEmployees = [];

      for (const rec of empRecords) {
        if (rec.actualByYm.get(ym)?.hasAny) {
          actualEmployeeCount++;
          continue;
        }
        const fc = rec.forecastByYm.get(ym);
        if (!fc) continue;
        const forecastEmployerCost = Math.round((fc.salary + fc.er_nic + fc.er_pension) * 100) / 100;
        if (
          Math.abs(forecastEmployerCost) <= 0.01 &&
          Math.abs(fc.ee_nic) <= 0.01 &&
          Math.abs(fc.paye) <= 0.01
        ) {
          continue;
        }

        const contractorAmount =
          Math.round((contractorAmtByNameYm.get(`${rec.normName}|${ym}`) || 0) * 100) / 100;
        const parsedStart = parseSheetDate(rec.startRaw);
        const parsedEnd = parseSheetDate(rec.endRaw);

        forecastOnlyEmployees.push({
          sheetRow: rec.sheetRow,
          employeeUuid: rec.employeeUuid,
          name: rec.name,
          role: rec.role,
          startDate: parsedStart ? toSheetDateFormat(parsedStart) : String(rec.startRaw || "").trim(),
          isoStartDate: parsedStart ? toInputDateFormat(parsedStart) : "",
          endDate: parsedEnd ? toSheetDateFormat(parsedEnd) : String(rec.endRaw || "").trim(),
          isoEndDate: parsedEnd ? toInputDateFormat(parsedEnd) : "",
          deliveryPct: rec.deliveryPct,
          forecastSalary: Math.round(fc.salary * 100) / 100,
          forecastErNic: Math.round(fc.er_nic * 100) / 100,
          forecastErPen: Math.round(fc.er_pension * 100) / 100,
          forecastEmployerCost,
          contractorAmount,
          suggestedNextStartIso,
        });
      }

      if (actualEmployeeCount < 1 || forecastOnlyEmployees.length === 0) continue;

      const subsequentMonth15th = new Date(year, monthIdx + 1, 15);
      const isOnOrAfter15thOfNextMonth = todayStart >= subsequentMonth15th;
      const baseCol = salLookup?.baseYmToCol?.get?.(ym);
      const colStartLetter = Number.isInteger(baseCol) ? colIdxToLetter(baseCol) : "";

      candidateMonths.push({
        targetMonthKey: ym,
        label,
        colStartLetter,
        actualEmployeeCount,
        forecastOnlyEmployees,
        isOnOrAfter15thOfNextMonth,
      });
    }

    if (candidateMonths.length === 0) return alerts;

    const monthsNeedingEomCheck = candidateMonths
      .filter((cm) => !cm.isOnOrAfter15thOfNextMonth)
      .map((cm) => cm.targetMonthKey);

    let payrollRunTargetMonths = new Set();
    if (monthsNeedingEomCheck.length > 0) {
      if (sharedData?.eomPayrollRunTargetMonths instanceof Set) {
        payrollRunTargetMonths = sharedData.eomPayrollRunTargetMonths;
      } else {
        payrollRunTargetMonths = await getEomPayrollRunTargetMonthsForClient_(
          sheets,
          clientName,
          monthsNeedingEomCheck
        );
      }
    }

    for (const cm of candidateMonths) {
      if (!payrollRunTargetMonths.has(cm.targetMonthKey) && !cm.isOnOrAfter15thOfNextMonth) {
        continue;
      }
      for (const emp of cm.forecastOnlyEmployees) {
        const contractorNote =
          emp.contractorAmount > 0
            ? ` Also has £${emp.contractorAmount.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} recorded under Contractors in ${cm.label}.`
            : "";
        const rolePart = emp.role ? ` (${emp.role})` : "";
        const costFmt = emp.forecastEmployerCost.toLocaleString("en-GB", {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        });
        const explanation = `Salary actuals are recorded for ${cm.actualEmployeeCount} team member${cm.actualEmployeeCount !== 1 ? "s" : ""} in ${cm.label}, but ${emp.name} has no actuals entered so Pulse is still including £${costFmt} from forecast (Salary £${emp.forecastSalary.toFixed(2)}, Er NICs £${emp.forecastErNic.toFixed(2)}, Er pension £${emp.forecastErPen.toFixed(2)}).${contractorNote}`;

        alerts.push({
          alertType: "salary_forecast_in_actual_month",
          alertKey: `salary_forecast_in_actual_month|${clientName}|${emp.sheetRow ?? emp.employeeUuid ?? emp.name}|${cm.label}`,
          legacyAlertKey: `salary_forecast_in_actual_month|${clientName}|${emp.name}|${cm.label}`,
          heading: `${emp.name} still on salary forecast in ${cm.label}`,
          detail: `${emp.name}${rolePart} has no salary actuals recorded for ${cm.label} and is still contributing £${costFmt} from forecast.${contractorNote}`,
          explanation,
          clientName,
          employeeName: emp.name,
          employeeUuid: emp.employeeUuid || null,
          role: emp.role,
          monthLabel: cm.label,
          monthKey: cm.targetMonthKey,
          sheetRow: emp.sheetRow,
          colStartLetter: cm.colStartLetter,
          forecastSalary: emp.forecastSalary,
          forecastErNic: emp.forecastErNic,
          forecastErPen: emp.forecastErPen,
          forecastEmployerCost: emp.forecastEmployerCost,
          deliveryPct: emp.deliveryPct,
          startDate: emp.startDate,
          isoStartDate: emp.isoStartDate,
          suggestedNextStartIso: emp.suggestedNextStartIso,
          contractorAmount: emp.contractorAmount,
          actualEmployeeCount: cm.actualEmployeeCount,
          metadata: {
            clientName,
            clientSheetId,
            masterSheetId,
            employeeName: emp.name,
            employeeUuid: emp.employeeUuid || null,
            role: emp.role,
            monthLabel: cm.label,
            monthKey: cm.targetMonthKey,
            sheetRow: emp.sheetRow,
            colStartLetter: cm.colStartLetter,
            forecastSalary: emp.forecastSalary,
            forecastErNic: emp.forecastErNic,
            forecastErPen: emp.forecastErPen,
            forecastEmployerCost: emp.forecastEmployerCost,
            deliveryPct: emp.deliveryPct,
            startDate: emp.startDate,
            isoStartDate: emp.isoStartDate,
            suggestedNextStartIso: emp.suggestedNextStartIso,
            contractorAmount: emp.contractorAmount,
            actualEmployeeCount: cm.actualEmployeeCount,
            explanation,
          },
        });
      }
    }
  } catch (err) {
    console.error(`Error in checkSalaryForecastInActualMonthFromEntities_ for ${clientName}:`, err.message);
  }
  return alerts;
}

// ---------------------------------------------------------------------------
// 7 Pure-Entity AutoLog / Sync-Prop Checks
// ---------------------------------------------------------------------------

function getLogEntriesFromBundle_(sharedData) {
  const typed = sharedData?.relationalBundle?.automationLogEntries;
  if (Array.isArray(typed)) return typed;
  const legacy = Array.isArray(sharedData?.autoLogData) ? sharedData.autoLogData : [];
  return legacy.map((row) => ({
    timestampFormatted: row?.[0] instanceof Date ? row[0].toISOString() : String(row?.[0] || ""),
    category: String(row?.[1] || "").trim(),
    summary: String(row?.[2] || "").trim(),
    details: String(row?.[3] || ""),
  }));
}

function getScriptPropFromBundle_(sharedData, key) {
  const sp = sharedData?.scriptProperties || sharedData?.relationalBundle?.masterMeta?.scriptProperties;
  if (sp && typeof sp === "object" && Object.prototype.hasOwnProperty.call(sp, key)) {
    return sp[key];
  }
  return undefined;
}

function cleanAutoLogVal_(v) {
  if (!v) return "";
  let s = String(v).trim();
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function normalizeAutoLogFieldName_(rawField) {
  const f = rawField.toLowerCase().trim();
  if (f.includes("day") || f.includes("extend")) return "invoice_days_to_pay";
  if (f.includes("paid date") || f.includes("fully paid")) return "invoice_paid_date";
  if (f.includes("client") || f.includes("customer")) return "client_name";
  if (f.includes("copied status") || f.includes("copied to conf")) return "copied_status";
  if (f.includes("revenue") || f.includes("amount")) return "amount";
  if (f.includes("status")) return "status";
  if (f.includes("date moved") || f.includes("sent date") || f.includes("invoice date")) return "invoice_date";
  return f.replace(/[^a-z0-9_]/g, "_");
}

function extractEntityFromAutoLogLine_(line) {
  const invMatch = line.match(/(?:Inv(?:oice)?\s*(?:#|no\.?)?\s*[:#]?\s*([A-Za-z0-9\-_]+))/i);
  let invNo = "";
  if (invMatch) {
    const candidate = invMatch[1].replace(/^#/, "").trim();
    if (candidate.toLowerCase() !== "s" && candidate.toLowerCase() !== "summary" && /\d/.test(candidate)) {
      invNo = candidate;
    }
  }
  const rowMatch = line.match(/Row\s*(\d+)/i);
  const rowNo = rowMatch ? rowMatch[1].trim() : "";
  let jobName = "";
  let endClientName = "";
  const clientJobMatch = line.match(
    /(?:Row\s*\d+,\s*|\(\s*)([^|\n]+)\s*\|\s*((?:[^,\n\-:()]+|\([^,\n\-:()]*\))+)/
  );
  if (clientJobMatch) {
    endClientName = clientJobMatch[1].trim();
    jobName = clientJobMatch[2].trim();
  }
  const slotMatch = line.match(/Slot\s*(\d+)/i);
  const slotNo = slotMatch ? slotMatch[1].trim() : "";
  return { invNo, rowNo, endClientName, jobName, slotNo };
}

function parseAutoLogLineTransitions_(line) {
  if (!line || !line.includes("->")) return [];
  const results = [];
  const matchedSpans = [];
  const seen = new Set();

  const recordMatch = (rawField, rawFrom, rawTo, span) => {
    const field = rawField.trim();
    const fromVal = cleanAutoLogVal_(rawFrom);
    const toVal = cleanAutoLogVal_(rawTo);
    if (field.length > 35 || !fromVal || !toVal || fromVal.toLowerCase() === toVal.toLowerCase()) {
      return;
    }
    const dedupKey = `${normalizeAutoLogFieldName_(field)}|${fromVal.toLowerCase()}|${toVal.toLowerCase()}`;
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);
    results.push({ rawField: field, fromVal, toVal });
    if (span) matchedSpans.push(span);
  };

  const pQuoted =
    /(?:[-–•,\n:]|^)\s*([A-Za-z0-9\s()%#&/_]+?)\s*:\s*'((?:[^'\r\n]|'(?!\s*(?:->|[,;\r\n]|$)))+)'\s*->\s*'((?:[^'\r\n]|'(?!\s*(?:->|[,;\r\n]|$)))+)'(?=\s*(?:[\r\n,;]|$))/g;
  let m;
  while ((m = pQuoted.exec(line)) !== null) {
    recordMatch(m[1], m[2], m[3], [m.index, m.index + m[0].length]);
  }
  const pUnquoted =
    /(?:[-–•,\n:]|^)\s*([A-Za-z0-9\s()%#&/_]+?)\s*:\s*([^':\r\n]+?)\s*->\s*([^':\r\n;]+?)(?=\s*(?:[\r\n,;]|$))/g;
  while ((m = pUnquoted.exec(line)) !== null) {
    const start = m.index;
    const end = m.index + m[0].length;
    if (matchedSpans.some(([qs, qe]) => start < qe && end > qs)) continue;
    recordMatch(m[1], m[2], m[3], [start, end]);
  }
  const p2 =
    /(?:[-–•,:\n]|^)\s*(Extended days|Date moved)\s+('?[^':\r\n]+?'?)\s*->\s*('?[^':\r\n;]+?'?)(?=\s*(?:[\r\n,;]|$))/gi;
  while ((m = p2.exec(line)) !== null) {
    const start = m.index;
    const end = m.index + m[0].length;
    if (matchedSpans.some(([qs, qe]) => start < qe && end > qs)) continue;
    recordMatch(m[1], m[2], m[3], [start, end]);
  }
  return results;
}

export function checkCRMWipeFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const entries = getLogEntriesFromBundle_(sharedData);
    const WARNING_TEXT = "WARNING: CRM wiped data blank!";
    for (const entry of entries) {
      const details = String(entry.details || "");
      if (!details.includes(WARNING_TEXT)) continue;
      const tsStr = String(entry.timestampFormatted || "");
      const jobMatch = details.match(/Job[:\s]+([^\n,]+)/i);
      const jobInfo = jobMatch ? jobMatch[1].trim() : "";
      alerts.push({
        alertType: "crm_wipe",
        alertKey: `crm_wipe|${clientName}|${tsStr}`,
        heading: "CRM data wipe warning",
        detail: `AutoLog entry at ${tsStr} contains: "${WARNING_TEXT}". Review CRM data for ${clientName}.`,
        timestamp: tsStr,
        sequenceType: String(entry.category || ""),
        summary: String(entry.summary || ""),
        jobInfo,
        detailsSnippet: details.slice(0, 300),
      });
    }
  } catch { /* parity safe */ }
  return alerts;
}

export function checkCrmSyncBlockedFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    let block = null;
    const rawDirect = getScriptPropFromBundle_(sharedData, "CRM_SYNC_SWING_BLOCK_JSON");
    if (rawDirect) {
      try {
        const parsed = typeof rawDirect === "string" ? JSON.parse(rawDirect) : rawDirect;
        if (parsed && typeof parsed === "object") block = parsed;
      } catch { /* ignore */ }
    }
    if (!block) {
      const entries = getLogEntriesFromBundle_(sharedData);
      for (const entry of entries) {
        if (String(entry.category || "").trim().toUpperCase() !== "CRM") continue;
        const details = String(entry.details || "");
        const marker = "[CRM Sync Guard] Sync paused:";
        const markerIdx = details.indexOf(marker);
        if (markerIdx !== -1) {
          const snippet = details.slice(markerIdx + marker.length, markerIdx + marker.length + 320);
          const m = snippet.match(
            /^\s*([^:\n]{1,60}?)\s+returned\s+(\d+)\s+jobs\s+vs\s+(\d+)\s+currently synced\s+\(([+\-]?\d+)\s+jobs,\s*([+\-]?\d+(?:\.\d+)?)%;\s*threshold\s+[^0-9]{0,4}(\d+(?:\.\d+)?)%\)/i
          );
          if (m) {
            block = {
              crmTool: String(m[1] || "CRM").trim(),
              incomingCount: Number(m[2]),
              existingCount: Number(m[3]),
              delta: Number(m[4]),
              pctChange: Number(m[5]),
              thresholdPct: Number(m[6]) || 25,
              blockedAt: String(entry.timestampFormatted || ""),
            };
          }
        }
        break;
      }
    }
    if (!block) return alerts;
    const existingCount = Number(block.existingCount);
    const incomingCount = Number(block.incomingCount);
    if (!Number.isFinite(existingCount) || !Number.isFinite(incomingCount)) return alerts;

    const crmTool = String(block.crmTool || "CRM").trim() || "CRM";
    const delta = incomingCount - existingCount;
    const pctChange = Number.isFinite(Number(block.pctChange))
      ? Number(block.pctChange)
      : Math.round((delta / Math.max(1, existingCount)) * 1000) / 10;
    const thresholdPct = Number(block.thresholdPct) || 25;
    const direction = delta < 0 ? "decrease" : "increase";
    const blockedAt = String(block.blockedAt || "");
    const sign = delta >= 0 ? "+" : "";

    alerts.push({
      alertType: "crm_sync_blocked",
      alertKey: `crm_sync_blocked|${clientName}|${crmTool}|${existingCount}|${incomingCount}`,
      heading: "CRM sync paused — large change in job count",
      detail: `${crmTool} sync was paused because the number of jobs changed from ${existingCount} to ${incomingCount} (${sign}${delta} jobs, ${sign}${pctChange}%), exceeding the ±${thresholdPct}% safety limit.`,
      crmTool,
      existingCount,
      incomingCount,
      delta,
      pctChange,
      thresholdPct,
      direction,
      blockedAt,
    });
  } catch { /* parity safe */ }
  return alerts;
}

export function checkCrmIllegalDataCorrectionsFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const rawDirect = getScriptPropFromBundle_(sharedData, "CRM_ILLEGAL_DATA_CORRECTIONS_JSON");
    if (!rawDirect) return alerts;
    let items = null;
    try {
      const parsed = typeof rawDirect === "string" ? JSON.parse(rawDirect) : rawDirect;
      if (Array.isArray(parsed)) items = parsed;
    } catch { /* ignore */ }
    if (!Array.isArray(items) || items.length === 0) return alerts;

    const crmModeLower = String(
      sharedData?.crmMode || sharedData?.relationalBundle?.masterMeta?.crmMode || ""
    ).trim().toLowerCase();
    const formatRawDateCell_ = (val) => {
      if (val === null || val === undefined || val === "") return "";
      const s = String(val).trim().replace(/^'+/, "");
      if (/^\d{5}(\.\d+)?$/.test(s)) {
        const num = Math.floor(Number(s));
        if (num === 55153) return "No end date";
        if (num >= 20000 && num <= 65000) {
          const dt = new Date((num - 25569) * 86400000);
          return `${dt.getUTCDate()}-${MONTHS_SHORT[dt.getUTCMonth()]}-${String(dt.getUTCFullYear()).slice(-2)}`;
        }
      }
      return String(val).trim();
    };

    for (const entry of items) {
      if (!entry || typeof entry !== "object" || !entry.projectCode || !entry.rawFingerprint) continue;
      const endClientName = String(entry.clientName || "").trim();
      const jobName = String(entry.jobName || "").trim();
      const projectCode = String(entry.projectCode || "").trim();
      const crmTool = String(entry.crmTool || "CRM").trim() || "CRM";
      const stage = entry.stage === "Confirmed" ? "Confirmed" : "Pipeline";
      const status = entry.status === "paused_closed_month" ? "paused_closed_month" : "auto_corrected";
      if (crmModeLower === "pipeline" && status === "paused_closed_month" && entry.existingValues) {
        continue;
      }
      const confidence = entry.confidence === "low" ? "low" : "high";
      const issues = Array.isArray(entry.issues) ? entry.issues : [];
      const jobLabel = [endClientName, jobName].filter(Boolean).join(" | ") || projectCode;
      const rawValuesSrc = entry.rawValues || {};
      const formattedRawValues = {
        ...rawValuesSrc,
        startDate: formatRawDateCell_(rawValuesSrc.startDate),
        endDate: formatRawDateCell_(rawValuesSrc.endDate),
      };
      const heading =
        status === "paused_closed_month"
          ? `Confirmed date change paused (${entry.closedMonthLabel || "closed month"}) — ${jobLabel}`
          : confidence === "low"
            ? `CRM job details auto-corrected (low confidence) — ${jobLabel}`
            : `CRM job details auto-corrected — ${jobLabel}`;
      const detail =
        String(entry.reason || "").trim() ||
        `${crmTool} supplied invalid details for ${jobLabel} [${projectCode}].`;

      alerts.push({
        alertType: "crm_data_auto_corrected",
        alertKey: `crm_data_auto_corrected|${clientName}|${projectCode}|${entry.rawFingerprint}`,
        heading,
        detail,
        clientName,
        endClientName,
        jobName,
        projectCode,
        crmTool,
        stage,
        status,
        confidence,
        issues,
        rawValues: formattedRawValues,
        appliedValues: entry.appliedValues || {},
        existingValues: entry.existingValues || null,
        proposedValues: entry.proposedValues || null,
        closedMonthLabel: entry.closedMonthLabel || null,
        firstOpenMonthIso: entry.firstOpenMonthIso || null,
        firstOpenMonthLabel: entry.firstOpenMonthLabel || null,
        isRetainer: Boolean(entry.isRetainer),
        alternatives: Array.isArray(entry.alternatives) ? entry.alternatives : [],
        rawFingerprint: entry.rawFingerprint,
        detectedAt: entry.detectedAt || null,
        metadata: {
          clientName,
          endClientName,
          jobName,
          projectCode,
          crmTool,
          stage,
          status,
          confidence,
          issues,
          reason: detail,
          rawValues: formattedRawValues,
          appliedValues: entry.appliedValues || {},
          existingValues: entry.existingValues || null,
          proposedValues: entry.proposedValues || null,
          closedMonthLabel: entry.closedMonthLabel || null,
          firstOpenMonthIso: entry.firstOpenMonthIso || null,
          firstOpenMonthLabel: entry.firstOpenMonthLabel || null,
          isRetainer: Boolean(entry.isRetainer),
          alternatives: Array.isArray(entry.alternatives) ? entry.alternatives : [],
          rawFingerprint: entry.rawFingerprint,
          detectedAt: entry.detectedAt || null,
        },
      });
    }
  } catch { /* parity safe */ }
  return alerts;
}

export function checkRetainerShrinkBlockedFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const entries = getLogEntriesFromBundle_(sharedData);
    const WARNING_FRAGMENT = "unable to trim excess child row";
    const seenKeys = Object.create(null);
    const confJobs = Array.isArray(sharedData?.relationalBundle?.confirmedJobs)
      ? sharedData.relationalBundle.confirmedJobs
      : [];

    for (const entry of entries) {
      const details = String(entry.details || "");
      if (!details.includes(WARNING_FRAGMENT)) continue;
      const tsStr = String(entry.timestampFormatted || "");

      for (const line of details.split(/\r?\n/)) {
        const lineMatch = line.match(/unable to trim excess child row(?:\s+(\d+))?\s+for\s+(.+?)\s+due to actuals/i);
        if (!lineMatch) continue;
        const childRowNum = lineMatch[1] ? parseInt(lineMatch[1], 10) : null;
        const clientJobStr = lineMatch[2].trim();
        let endClientStr = "";
        let jobName = "";
        if (clientJobStr.includes(" | ")) {
          endClientStr = clientJobStr.slice(0, clientJobStr.indexOf(" | ")).trim();
          jobName = clientJobStr.slice(clientJobStr.indexOf(" | ") + 3).trim();
        } else {
          jobName = clientJobStr;
        }

        const dedupeKey = childRowNum
          ? `row:${childRowNum}`
          : `job:${endClientStr.toLowerCase()}|${(jobName || clientJobStr).toLowerCase()}`;
        if (seenKeys[dedupeKey]) continue;
        seenKeys[dedupeKey] = true;

        const matchedJob = !childRowNum && confJobs.length > 0
          ? confJobs.find((j) => {
              const jc = String(j.customer_name || j.customerName || "").trim().toLowerCase();
              const jn = String(j.job_name || j.jobName || "").trim().toLowerCase();
              return (!endClientStr || jc === endClientStr.toLowerCase()) && jn === jobName.toLowerCase();
            })
          : null;
        const rowPart = childRowNum ? `|row${childRowNum}` : "";

        alerts.push({
          alertType: "retainer_shrink_blocked",
          alertKey: `retainer_shrink_blocked|${clientName}|${endClientStr || "unknown"}|${jobName || clientJobStr}${rowPart}${tsStr ? `|${tsStr}` : ""}`,
          legacyAlertKey: `retainer_shrink_blocked|${clientName}|${endClientStr || "unknown"}|${jobName || clientJobStr}${rowPart}`,
          heading: "Retainer billing entry blocked from trimming - manual review needed",
          detail: `Retainer contract shrunk but the system was unable to automatically trim a scheduled retainer billing entry because it contains actuals (expenses or invoices already recorded).\nJob: ${clientJobStr || clientName}.\nThis entry falls outside the new contract period and cannot be removed automatically.\nAction required: manually review this entry in confirmed jobs and decide whether to keep, adjust, or remove it.\nFirst detected: ${tsStr ? tsStr.slice(0, 10) : "(unknown date)"}.`,
          jobName,
          endClientName: endClientStr,
          childRowNum,
          clientJobStr,
          timestamp: tsStr,
          ...(childRowNum ? { confirmedRow: childRowNum } : {}),
          ...(matchedJob?.id ? { jobUuid: matchedJob.id } : {}),
        });
      }
    }
  } catch { /* parity safe */ }
  return alerts;
}

export function checkAutoLogErrorsFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const entries = getLogEntriesFromBundle_(sharedData).slice(0, 100);
    const gasLocks = sharedData?.gasLocks || null;
    if (!entries.length && !gasLocks) return alerts;
    const cleanByCategory = buildCleanCompletionByCategoryMap(entries.map((e) => ({ ...e, timestamp: e.timestamp || e.timestampFormatted })));

    const errorRegex = /error:\s*([^\n\r]+)/i;
    const secondaryFailureRegex = /\b((?:oauth\s+token\s+(?:expired|revoked|invalid)|token\s+refresh\s+failed|http\s+(?:401|403|429|5\d\d)\b|unhandled\s+exception|exception:|fatal:|failed\s+to\s+(?:pull|sync|fetch|refresh|authenticate|connect|write|load))[^\n\r]*)/i;
    const errorsBySignature = new Map();
    const normalizeSignature = (text) =>
      String(text || "")
        .replace(/\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}[^\s]*/g, "")
        .replace(/;\s*started at\s+\d{1,2}:\d{2}/gi, "")
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase()
        .slice(0, 80);

    for (let entryIdx = 0; entryIdx < entries.length; entryIdx++) {
      const entry = entries[entryIdx];
      const category = String(entry.category || "").trim();
      const summary = String(entry.summary || "").trim();
      const details = String(entry.details || "").trim();
      if (details.includes("[CRM Sync Guard]") || summary.toLowerCase().includes("crm sync paused")) {
        continue;
      }

      const detailsMatch = details.match(errorRegex);
      const summaryMatch = summary.match(errorRegex);
      let rawErrorText = "";
      if (detailsMatch && detailsMatch[1]?.trim()) {
        const detailsErr = detailsMatch[1].trim();
        const summaryErr = summaryMatch ? summaryMatch[1]?.trim() : "";
        rawErrorText = !summaryErr || detailsErr.length >= summaryErr.length ? detailsErr : summaryErr;
      } else if (summaryMatch && summaryMatch[1]?.trim()) {
        const summaryErr = summaryMatch[1].trim();
        if (details && !details.toLowerCase().includes(summaryErr.toLowerCase())) {
          rawErrorText = `${summaryErr} - ${details}`;
        } else if (details && details.length > summaryErr.length) {
          rawErrorText = details;
        } else {
          rawErrorText = summaryErr;
        }
      } else {
        const combined = `${summary}\n${details}`;
        const match = combined.match(errorRegex) || combined.match(secondaryFailureRegex);
        if (match && match[1]?.trim()) rawErrorText = match[1].trim();
      }
      rawErrorText = rawErrorText.replace(/[\r\n]+/g, " ").trim();
      if (!rawErrorText) continue;
      if (isTransientLeaseTimeoutClearedByCleanRun({ errorText: rawErrorText, category, entryTimestamp: entry.timestamp || entry.timestampFormatted, entryIndex: entryIdx, cleanByCategory, gasLocks })) continue;

      const cleanSignature = normalizeSignature(rawErrorText);
      const tsStr = String(entry.timestampFormatted || "");
      const detailsText = (details || rawErrorText).slice(0, 500);
      if (!errorsBySignature.has(cleanSignature)) {
        errorsBySignature.set(cleanSignature, {
          latestTs: tsStr,
          count: 1,
          category,
          summary,
          errorText: rawErrorText,
          detailsSnippet: detailsText,
        });
      } else {
        errorsBySignature.get(cleanSignature).count += 1;
      }
    }

    if (gasLocks && typeof gasLocks === "object") {
      for (const lockKey of ["invoice", "expense", "crm"]) {
        const staleTimeout = gasLocks[lockKey]?.staleTimeout;
        if (!staleTimeout || !staleTimeout.errorText) continue;
        const cleanSig = normalizeSignature(staleTimeout.errorText);
        if (!errorsBySignature.has(cleanSig)) {
          errorsBySignature.set(cleanSig, {
            latestTs: staleTimeout.startedAt || new Date().toISOString(),
            count: 1,
            category: staleTimeout.category || lockKey.toUpperCase(),
            summary: staleTimeout.summary || "Error: Sequence Timeout",
            errorText: staleTimeout.errorText,
            detailsSnippet: `Error: ${staleTimeout.errorText}`,
          });
        }
      }
    }

    for (const [signature, info] of errorsBySignature.entries()) {
      const countNote = info.count > 1 ? ` (occurred ${info.count} times in last 100 logs)` : "";
      alerts.push({
        alertType: "autolog_error",
        alertKey: `autolog_error|${clientName}|${signature}`,
        legacyAlertKey: `autolog_error|${clientName}|${signature}`,
        heading: `Automation error${info.category ? ` in ${info.category}` : ""}`,
        detail: `Error in AutoLog: "${info.errorText}"${countNote}. Latest: ${info.latestTs || "recently"}.`,
        clientName,
        timestamp: info.latestTs,
        category: info.category,
        summary: info.summary,
        errorSnippet: info.errorText,
        occurrenceCount: String(info.count),
        detailsSnippet: info.detailsSnippet,
        rawSnippet: info.detailsSnippet,
      });
    }
  } catch (e) {
    console.error(`Error in checkAutoLogErrorsFromEntities_ for ${clientName}:`, e.message);
  }
  return alerts;
}

export function checkRetroactiveOutgoingsChangesFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const entries = getLogEntriesFromBundle_(sharedData).slice(0, 100);
    if (!entries.length) return alerts;
    const fyStartDateRaw =
      sharedData?.relationalBundle?.tenantKeyInfo?.fy_start_date ||
      sharedData?.keyInfo?.fy_start_date ||
      "";
    const seenSummaries = new Set();
    for (const entry of entries) {
      const summary = String(entry.summary || "").trim();
      const details = String(entry.details || "").trim();
      if (details.includes("[CRM Sync Guard]") || summary.toLowerCase().includes("crm sync paused")) {
        continue;
      }
      const isOutgoingsUpdate = summary.toLowerCase().startsWith("p&l outgoings updated:");
      const isBankTxnFallback =
        summary.toLowerCase().includes("bank transaction added from unreconciled") ||
        summary.toLowerCase().includes("bank transaction added from unrecon");
      if (isOutgoingsUpdate || isBankTxnFallback) {
        const dedupeKey = summary.toLowerCase();
        if (seenSummaries.has(dedupeKey)) continue;
        seenSummaries.add(dedupeKey);
        const tsStr = String(entry.timestampFormatted || "");
        const alertKey = `retroactive_outgoings_update|${clientName}|${summary}`;
        const yeLink = classifyRetroactiveOutgoingsYeJournalLink({ summary, details, fyStartDateRaw });
        alerts.push({
          alertType: "retroactive_outgoings_update",
          alertKey,
          legacyAlertKey: alertKey,
          severity: "info",
          category: "Expenses",
          heading: summary,
          title: summary,
          detail: details,
          clientName,
          timestamp: tsStr,
          metadata: {
            summary,
            details,
            timestamp: tsStr,
            ...(yeLink.isYeJournalDriven
              ? {
                  yeJournalOrigin: yeLink.yeJournalOrigin,
                  yeJournalLabel: yeLink.yeJournalLabel,
                  yeJournalPeriodYm: yeLink.yeJournalPeriodYm,
                }
              : {}),
          },
        });
      }
    }
  } catch (e) {
    console.error(`Error in checkRetroactiveOutgoingsChangesFromEntities_ for ${clientName}:`, e.message);
  }
  return alerts;
}

export function checkAutoLogInfiniteLoopsFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const entries = getLogEntriesFromBundle_(sharedData).slice(0, 100);
    if (!entries.length) return alerts;
    const chronological = [...entries].reverse();
    const transitionHistory = new Map();

    for (let r = 0; r < chronological.length; r++) {
      const entry = chronological[r];
      const category = String(entry.category || "").trim();
      const details = String(entry.details || "");
      const lines = details.split(/\r?\n/);
      const tsStr = String(entry.timestampFormatted || "");
      let currentContext = { invNo: "", rowNo: "", endClientName: "", jobName: "", slotNo: "" };

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        const lineEntity = extractEntityFromAutoLogLine_(line);
        const isNewRow = Boolean(lineEntity.rowNo && lineEntity.rowNo !== currentContext.rowNo);
        const hasOwnEntityWithoutInv = Boolean(
          !lineEntity.invNo && (lineEntity.rowNo || lineEntity.endClientName || lineEntity.jobName)
        );
        if (isNewRow) {
          currentContext = { invNo: "", rowNo: "", endClientName: "", jobName: "", slotNo: "" };
        } else if (hasOwnEntityWithoutInv) {
          currentContext.invNo = "";
          currentContext.slotNo = "";
        }
        if (lineEntity.invNo) currentContext.invNo = lineEntity.invNo;
        if (lineEntity.rowNo) currentContext.rowNo = lineEntity.rowNo;
        if (lineEntity.endClientName) currentContext.endClientName = lineEntity.endClientName;
        if (lineEntity.jobName) currentContext.jobName = lineEntity.jobName;
        if (lineEntity.slotNo) currentContext.slotNo = lineEntity.slotNo;

        const transitions = parseAutoLogLineTransitions_(line);
        if (!transitions.length) continue;

        for (const t of transitions) {
          const invNo = lineEntity.invNo || currentContext.invNo;
          const rowNo = lineEntity.rowNo || currentContext.rowNo;
          const endClientName = lineEntity.endClientName || currentContext.endClientName;
          const jobName = lineEntity.jobName || currentContext.jobName;
          const entityKey = rowNo
            ? `row_${rowNo}`
            : invNo
              ? `inv_${invNo}`
              : jobName
                ? `job_${jobName.toLowerCase()}`
                : "unknown";
          if (entityKey === "unknown") continue;
          const displayEntity = invNo
            ? `Invoice #${invNo}${rowNo ? ` (Row ${rowNo})` : ""}`
            : rowNo
              ? `Row ${rowNo}${jobName ? ` (${jobName})` : ""}`
              : jobName || "Job";
          const normalizedField = normalizeAutoLogFieldName_(t.rawField);
          const key = `${entityKey}|${normalizedField}`;
          if (!transitionHistory.has(key)) transitionHistory.set(key, []);
          transitionHistory.get(key).push({
            runIndex: r,
            tsStr,
            category,
            line,
            rawField: t.rawField,
            fromVal: t.fromVal,
            toVal: t.toVal,
            displayEntity,
            endClientName: endClientName || "",
            jobName: jobName || "",
            rowNo: rowNo || "",
            invNo: invNo || "",
          });
        }
      }
    }

    for (const [key, history] of transitionHistory.entries()) {
      if (history.length < 2) continue;
      const completedOscillations = [];
      let i = history.length - 1;
      while (i >= 0) {
        const tEnd = history[i];
        let revIdx = -1;
        for (let j = i - 1; j >= 0; j--) {
          const tPrev = history[j];
          if (
            tPrev.fromVal.toLowerCase() === tEnd.toVal.toLowerCase() &&
            tPrev.toVal.toLowerCase() === tEnd.fromVal.toLowerCase()
          ) {
            revIdx = j;
            break;
          }
        }
        if (revIdx !== -1) {
          const tStart = history[revIdx];
          completedOscillations.push({
            tStart,
            tEnd,
            intraRun: tStart.runIndex === tEnd.runIndex,
          });
          i = revIdx - 1;
        } else {
          i--;
        }
      }
      completedOscillations.reverse();
      if (completedOscillations.length < 2) continue;

      const [, normalizedField] = key.split("|");
      const latestOsc = completedOscillations[completedOscillations.length - 1];
      const t1 = latestOsc.tStart;
      const t2 = latestOsc.tEnd;
      const allIntraRun = completedOscillations.every((o) => o.intraRun);
      const conflictType = allIntraRun ? "intra_run" : "inter_run";

      let suggestion = "";
      if (normalizedField === "invoice_days_to_pay" || normalizedField === "invoice_paid_date") {
        suggestion =
          "Likely caused by invoice having a pay date recorded without a 'Paid' status, causing payment terms to fight with the overdue date extender.";
      } else if (normalizedField === "client_name") {
        const isMultiInvoiceSlotConflict = completedOscillations.some(
          (o) =>
            o.tStart.category === "INVOICES" &&
            o.tEnd.category === "INVOICES" &&
            o.tStart.invNo &&
            o.tEnd.invNo &&
            o.tStart.invNo !== o.tEnd.invNo
        );
        suggestion = isMultiInvoiceSlotConflict
          ? "Likely caused by multiple linked invoices on the same job referencing different customer names in accounting software (Xero)."
          : "Likely caused by a naming mismatch between accounting software (Xero) and CRM.";
      } else if (normalizedField === "copied_status") {
        suggestion = "Likely caused by Pipeline source data reverting copied status.";
      }

      const transition1 = allIntraRun
        ? `${t1.rawField}: ${t1.fromVal} -> ${t1.toVal}`
        : `At ${t1.tsStr}: ${t1.rawField} '${t1.fromVal}' -> '${t1.toVal}'`;
      const transition2 = allIntraRun
        ? `${t2.rawField}: ${t2.fromVal} -> ${t2.toVal}`
        : `At ${t2.tsStr}: ${t2.rawField} '${t2.fromVal}' -> '${t2.toVal}'`;
      const hint = suggestion ? ` Possible cause: ${suggestion}` : "";
      const countNote = `${completedOscillations.length} full oscillations detected across recent runs`;

      alerts.push({
        alertType: "infinite_loop",
        alertKey: `infinite_loop|${clientName}|${key}`,
        legacyAlertKey: `infinite_loop|${clientName}|${key}`,
        heading: `Automation conflict: ${t2.displayEntity}`,
        detail: `The automation is fighting itself on ${t2.displayEntity} (${t2.rawField}). ${transition1} was reversed by ${transition2} (${countNote}).${hint}`,
        clientName,
        timestamp: t2.tsStr,
        jobName: t2.jobName || t1.jobName,
        endClientName: t2.endClientName || t1.endClientName,
        confirmedRow: t2.rowNo || t1.rowNo,
        invoiceNo: t2.invNo || t1.invNo,
        fieldName: t2.rawField,
        conflictType,
        transition1,
        transition2,
        suggestion,
        occurrenceCount: String(completedOscillations.length),
      });
    }
  } catch (e) {
    console.error(`Error in checkAutoLogInfiniteLoopsFromEntities_ for ${clientName}:`, e.message);
  }
  return alerts;
}

// ---------------------------------------------------------------------------
// Pure-Entity Placeholder Liveness Checks (Uncapped 1:N & N FYs)
// ---------------------------------------------------------------------------

function matchJobEntityForPlaceholderLine_(confirmedJobs, rowNum, clientNameLower, jobNameLower, rawJobNameLower) {
  const matchesNames = (j) => {
    if (j.customerName.toLowerCase() !== clientNameLower) return false;
    const jn = j.jobName.toLowerCase();
    return (
      jn === jobNameLower ||
      jn === rawJobNameLower ||
      (jobNameLower && jn.includes(jobNameLower)) ||
      (rawJobNameLower && jn.includes(rawJobNameLower))
    );
  };
  if (rowNum > 0) {
    const byRow = confirmedJobs.find(
      (j) =>
        matchesNames(j) &&
        (j.baseRow === rowNum || j.childBuckets.some((cb) => cb.sheetRow === rowNum))
    );
    if (byRow) return { job: byRow, matchedChildRow: byRow.baseRow === rowNum ? null : rowNum };
  }
  const byName = confirmedJobs.find(matchesNames);
  return byName ? { job: byName, matchedChildRow: null } : null;
}

export function isInvoicePlaceholderActiveFromEntities(line, bundle) {
  if (!line || !bundle) return true;
  if (!line.includes("[Confirmed]")) return true;

  const cMatch = line.match(
    /\[Confirmed\]\s*(?:Stale Invoice\s*[-–]\s*)?(?:Row\s*(\d+),\s*)?([^|]+)\|\s*(.+?),\s*Slot\s*(\d+)/i
  );
  if (!cMatch) return true;
  const rowNum = cMatch[1] ? parseInt(cMatch[1], 10) : 0;
  const clientNameLower = cMatch[2].trim().toLowerCase();
  const rawJobNameLower = cMatch[3].trim().toLowerCase();
  const jobNameLower = rawJobNameLower.replace(/\s*\((?:project|retainer)\)\s*$/i, "").trim();
  const slotNum = parseInt(cMatch[4], 10);
  if (!slotNum || slotNum < 1) return true;

  const { confirmedJobs } = getProactiveEntitiesFromBundle(bundle);
  if (confirmedJobs.length === 0) return true;

  const hit = matchJobEntityForPlaceholderLine_(
    confirmedJobs,
    rowNum,
    clientNameLower,
    jobNameLower,
    rawJobNameLower
  );
  if (!hit) return false;

  const wrapOff = Math.floor((slotNum - 1) / 3);
  const effSlotIdx = (slotNum - 1) % 3;
  const effRowOffset = hit.matchedChildRow
    ? hit.matchedChildRow - hit.job.baseRow
    : wrapOff;
  const targetInv =
    hit.job.allInvoices.find((i) => i.rowOffset === effRowOffset && i.slotIndex === effSlotIdx) ||
    hit.job.allInvoices.find((i) => i.slotIndex === slotNum - 1) ||
    null;
  if (!targetInv) return false;

  const currentRef = targetInv.invoiceRef;
  const currentAmt = String(targetInv.amountRaw ?? "").trim();
  const currentStatus = targetInv.status.toLowerCase();

  if (currentRef && !isPlaceholderInvoice(currentRef)) return false;
  if (currentStatus === "paid" || currentStatus === "sent") return false;
  if (!currentRef && (!currentAmt || currentAmt === "0" || currentAmt === "£0.00")) return false;
  return true;
}

export function isExpensePlaceholderActiveFromEntities(line, bundle) {
  if (!line || !bundle) return true;

  if (line.includes("[Confirmed]")) {
    const cMatch = line.match(
      /\[Confirmed\]\s*(?:Stale Expense\s*[-–]\s*)?(?:Row\s*(\d+),\s*)?([^|]+)\|\s*(.+?),\s*Slot\s*(\d+)/i
    );
    if (!cMatch) return true;
    const rowNum = cMatch[1] ? parseInt(cMatch[1], 10) : 0;
    const clientNameLower = cMatch[2].trim().toLowerCase();
    const rawJobNameLower = cMatch[3].trim().toLowerCase();
    const jobNameLower = rawJobNameLower.replace(/\s*\((?:project|retainer)\)\s*$/i, "").trim();
    const slotNum = parseInt(cMatch[4], 10);
    if (!slotNum || slotNum < 1) return true;

    const { confirmedJobs } = getProactiveEntitiesFromBundle(bundle);
    if (confirmedJobs.length === 0) return true;

    const hit = matchJobEntityForPlaceholderLine_(
      confirmedJobs,
      rowNum,
      clientNameLower,
      jobNameLower,
      rawJobNameLower
    );
    if (!hit) return false;

    const wrapOff = Math.floor((slotNum - 1) / 3);
    const effSlotIdx = (slotNum - 1) % 3;
    const effRowOffset = hit.matchedChildRow
      ? hit.matchedChildRow - hit.job.baseRow
      : wrapOff;
    const targetExp =
      hit.job.allExpenses.find((e) => e.rowOffset === effRowOffset && e.slotIndex === effSlotIdx) ||
      hit.job.allExpenses.find((e) => e.slotIndex === slotNum - 1) ||
      null;
    if (!targetExp) return false;

    const currentId = targetExp.externalAppId;
    const currentAmt = String(targetExp.amountRaw ?? "").trim();
    const currentStatus = targetExp.status.toLowerCase();

    if (currentId && !isPlaceholderExpense(currentId)) return false;
    if (currentStatus === "received" || currentStatus === "paid") return false;
    if (!currentId && (!currentAmt || currentAmt === "0")) return false;
    return true;
  }

  if (line.includes("[Outgoings]")) {
    const oMatch = line.match(
      /\[Outgoings\]\s*(?:(?:([A-Za-z]{3}\s*\d{2,4})\s*[-–]\s*)?(.+?)(?:\s*\((?:Row\s*)?(\d+)\))?:\s*(?:£[0-9.,]+\s*[-–]\s*)?Updated stale placeholder date|(?:Row\s*(\d+),\s*)?([^:]+):\s*Updated stale Placeholder\/Gap date)/i
    );
    if (!oMatch) return true;
    const monthLabel = (oMatch[1] || "").trim();
    const contractor = (oMatch[2] || oMatch[5] || "").trim().toLowerCase();
    const rowNum = parseInt(oMatch[3] || oMatch[4] || "0", 10);
    if (!contractor) return true;

    const hasPriorRec = /Rec:\s*[\d\-A-Za-z]+\s*->/i.test(line);
    const hasPriorPay = /Pay:\s*[\d\-A-Za-z]+\s*->/i.test(line);
    if ((/Rec:\s*->/i.test(line) || /Pay:\s*->/i.test(line)) && !hasPriorRec && !hasPriorPay) {
      return false;
    }

    const { outgoingItems } = getProactiveEntitiesFromBundle(bundle);
    let targetItem = null;
    if (rowNum > 0) {
      targetItem = outgoingItems.find(
        (it) => it.sheetRowNum === rowNum && it.name.toLowerCase() === contractor
      ) || null;
    }
    if (!targetItem) {
      targetItem = outgoingItems.find((it) => it.name.toLowerCase() === contractor) || null;
    }
    if (!targetItem) return false;

    const targetYm = monthLabel ? parseYmFromHeaderLabel_(monthLabel) : "";
    const monthsToInspect = targetYm
      ? targetItem.months.filter((m) => m.ym === targetYm)
      : targetItem.months;

    for (const mo of monthsToInspect) {
      if (Math.abs(mo.amountNum) < 0.001) continue;
      const blocks = extractNoteBlocksFromMonth_(mo);
      for (const blk of blocks) {
        if (
          blk.includes("PLACE-EXP") ||
          blk.includes("MANUAL-EXP") ||
          blk.includes("MANUAL-ENTRY") ||
          blk.includes("UNRECON-GAP") ||
          blk.includes("PLACE-GAP") ||
          blk.includes("MANUAL-GAP")
        ) {
          const st = (blk.match(/\{Status:\s*(.*?)\}/i)?.[1] || "").trim().toLowerCase();
          if (st !== "paid" && st !== "complete") return true;
        }
      }
    }
    return false;
  }

  return true;
}

// ---------------------------------------------------------------------------
// Uncapped P&L Quarantine Extractor (zero 50-row PLComp!B180:B229 ceiling)
// ---------------------------------------------------------------------------

function isQuarantineNameInvalid_(rawVal) {
  const val = String(rawVal ?? "").trim();
  if (!val) return true;
  const lower = val.toLowerCase();
  return (
    val.startsWith("#") ||
    lower.includes("#n/a") ||
    lower.includes("#ref!") ||
    lower.includes("#value!") ||
    lower.includes("#name?") ||
    lower.includes("#error!") ||
    lower === "extra ignore"
  );
}

/**
 * Extracts ALL quarantined P&L categories directly from `syncCfg.pl_comp_meta`
 * (without the legacy 50-row `180..229` ceiling or invoking `evaluateRelationalPLCompDirect`)
 * and `tki.accounting_category_mappings.quarantined`.
 */
export function extractUncappedQuarantinedPlCategories_(syncCfg = null, tki = null) {
  const out = [];
  const seen = new Set();
  const pushVal = (rawVal, rowNum) => {
    if (isQuarantineNameInvalid_(rawVal)) return;
    const trimmed = String(rawVal).trim();
    const norm = trimmed.toLowerCase();
    if (seen.has(norm)) return;
    seen.add(norm);
    out.push({ name: trimmed, rowNum });
  };

  const plMeta = syncCfg?.pl_comp_meta || {};
  const seed = Array.isArray(plMeta.seedColsAtoE) ? plMeta.seedColsAtoE : [];
  for (let r0 = 179; r0 < seed.length; r0++) {
    pushVal(seed[r0]?.[1], r0 + 1);
  }
  if (Array.isArray(plMeta.extraCells)) {
    for (const cell of plMeta.extraCells) {
      if (!cell) continue;
      const r = Array.isArray(cell) ? cell[0] : cell.r;
      const c = Array.isArray(cell) ? cell[1] : cell.c;
      const v = Array.isArray(cell) ? cell[2] : cell.v;
      if (Number.isInteger(r) && r >= 179 && c === 1) {
        pushVal(v, r + 1);
      }
    }
  }
  const extraOverflowQ = plMeta?.quarantinedCategories;
  if (Array.isArray(extraOverflowQ)) {
    for (let i = 0; i < extraOverflowQ.length; i++) {
      pushVal(extraOverflowQ[i], 180 + seed.length + i);
    }
  }
  const extraQ = tki?.accounting_category_mappings?.quarantined;
  if (Array.isArray(extraQ)) {
    for (let i = 0; i < extraQ.length; i++) {
      pushVal(extraQ[i], 180 + seed.length + i);
    }
  }
  return out;
}

/**
 * Builds uncapped ordered `PLFromApp` column-A rows from `accounting_pl_lines`
 * (no 350-row cap, preserving `sheet_row_num == null` overflow lines).
 */
export function buildOrderedPlFromAppColA_(plLinesRows = []) {
  const filtered = (plLinesRows || []).filter(
    (row) => (row?.source_tab || "PLFromApp") === "PLFromApp"
  );
  const pinned = [];
  const unpinned = [];
  for (const row of filtered) {
    const r0 =
      row?.sheet_row_num !== null && row?.sheet_row_num !== undefined
        ? Number(row.sheet_row_num) - 1
        : NaN;
    const col0Val =
      Array.isArray(row?.raw_row) && row.raw_row.length > 0
        ? row.raw_row[0]
        : (row?.account_name || "");
    const val = col0Val === null || col0Val === undefined ? "" : col0Val;
    if (Number.isInteger(r0) && r0 >= 0) {
      pinned.push({ r0, val });
    } else {
      unpinned.push(val);
    }
  }
  const result = [];
  for (const p of pinned) {
    while (result.length <= p.r0) result.push([]);
    result[p.r0] = [p.val];
  }
  for (const val of unpinned) {
    result.push([val]);
  }
  return result;
}

export async function loadActiveAccountingInvRefsFallback_(sbCtx, formatRuleFn) {
  try {
    const supabase = getSupabaseAdmin();
    if (!supabase || !sbCtx?.clientId) return null;
    const cfg = await loadTenantConnectorConfig(sbCtx, { supabase, throwOnError: true });
    const f1Format = String(cfg?.inv_app_list_meta?.headerRows?.[0]?.[5] || "Full").trim();
    const refs = new Set();
    const addRef = (val) => {
      const s = String(val ?? "").replace(/^'/, "").trim().toLowerCase();
      if (!s) return;
      refs.add(s);
      const noHash = s.replace(/^#/, "");
      if (noHash) refs.add(noHash);
    };
    const PAGE_SIZE = 1000;
    for (let from = 0; ; from += PAGE_SIZE) {
      const { data, error } = await supabase
        .from("accounting_invoices")
        .select("id, invoice_number, status")
        .eq("client_id", sbCtx.clientId)
        .eq("record_kind", "invoice")
        .order("id", { ascending: true })
        .range(from, from + PAGE_SIZE - 1);
      if (error) return null;
      const rows = Array.isArray(data) ? data : [];
      for (const row of rows) {
        const st = String(row?.status || "").trim().toLowerCase();
        if (st === "deleted" || st === "voided") continue;
        addRef(row?.invoice_number);
        if (typeof formatRuleFn === "function") addRef(formatRuleFn(row?.invoice_number, f1Format));
      }
      if (rows.length < PAGE_SIZE) break;
    }
    return refs;
  } catch {
    return null;
  }
}

/**
 * Detects fixed-retainer billing schedule anomalies across 3 sub-checks:
 *   1. `schedule_overflow`: raw multi-month heuristic exceeds contract duration
 *      (suppressed when an over-billed `revenue_mismatch` already fires on the job).
 *   2. `duplicate_month_invoices`: 2+ distinct positive real invoices share the same
 *      calendar month on a monthly retainer (`expectedCadence === 1`). Exempts pairs
 *      sitting on distinct retainer child rows (`rowOffset >= 1`) linked to distinct
 *      explicit `pulse_retainer_periods.period_ym` values where each is the sole real
 *      invoice on its row matching its scheduled monthly fee and the contract does not
 *      overflow.
 *   3. `full_month_date_shift`: `[Retainer Date Shift]` automation log entries from
 *      the last 30 days where an invoice's send date shifted by >= 25 days.
 */
export function checkRetainerScheduleAnomaliesFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const bundle = sharedData?.relationalBundle;
    const { confirmedJobs } = getProactiveEntitiesFromBundle(bundle);
    const today = sharedData?.now instanceof Date ? new Date(sharedData.now) : new Date();
    const nowMs = today.getTime();
    today.setHours(0, 0, 0, 0);

    const cnAllocIndex = buildCreditNoteAllocationIndex_(sharedData);
    const lineItemsIndex = buildAccountingInvoiceLineItemsIndex_(sharedData);
    const fxIndex = buildAccountingInvoiceCurrencyIndex_(sharedData);
    const baseCurrency = resolveProactiveBaseCurrency_(sharedData);
    const TOLERANCE = 1.00;
    const r2 = (n) => Math.round(n * 100) / 100;

    // Collect jobs that already trigger an over-billed revenue_mismatch so overflow doesn't double-alert
    const overBilledJobIds = new Set();
    const activeInvRefsOnJobs = new Map();

    for (const job of confirmedJobs) {
      for (const inv of job.allInvoices || []) {
        const ref = String(inv.invoiceRef || "").trim().toLowerCase();
        if (ref && !isPlaceholderInvoice(inv.invoiceRef, inv.status)) {
          const list = activeInvRefsOnJobs.get(ref) || [];
          list.push({ job, inv });
          activeInvRefsOnJobs.set(ref, list);
          const stripped = stripInvoiceRefPrefix_(ref);
          if (stripped && stripped !== ref) {
            const sList = activeInvRefsOnJobs.get(stripped) || [];
            sList.push({ job, inv });
            activeInvRefsOnJobs.set(stripped, sList);
          }
        }
      }

      if (!isFixedRetainerJob_(job)) continue;
      const feeBudget = r2(parseMoney_(job.revenueRaw));
      if (feeBudget <= 0 || !job.startRaw || !job.jobName) continue;
      const startDate = parseConfirmedDate_(job.startRaw);
      if (!startDate || startDate > today) continue;
      if (!Array.isArray(job.childBuckets) || job.childBuckets.length === 0) continue;

      const rawEndIsNoEnd = !job.endRaw || isNoEndDateSentinel(job.endRaw) || Boolean(job.rawJob?.no_end_date);
      const jobEndDate = !rawEndIsNoEnd ? parseConfirmedDate_(job.endRaw) : null;
      const jobEndFinite = Boolean(jobEndDate && jobEndDate.getFullYear() < 2035);
      const periodsForJob = bundle?.retainerPeriodsByJobId instanceof Map
        ? (bundle.retainerPeriodsByJobId.get(job.id) || [])
        : [];
      const effectiveBuckets = resolveEffectiveFixedRetainerChildBuckets_(
        job.childBuckets,
        job.customerName,
        cnAllocIndex
      );
      const schedule = resolveFixedRetainerChildSchedule_({
        effectiveBuckets,
        feeBudget,
        startDate,
        endDate: jobEndDate,
        jobEndFinite,
        seriesInterval: resolveSeriesIntervalForJob_(bundle, job),
        retainerDurMode: sharedData?.retainerDurationMode || "Raw date rounding",
        customerName: job.customerName,
        lineItemsIndex,
        periodsForJob,
        jobExtraFields: job.rawJob?.extra_fields,
      });

      const stableKey = buildStableJobKey_(
        job.customerName,
        job.jobName,
        job.projectCode,
        job.startRaw,
        job.endRaw
      );

      let hasOverbilledRevMismatch = false;
      for (const entry of schedule.entries) {
        if (jobEndFinite && entry.periodStartDate > jobEndDate) continue;
        if (isFutureOrUnstartedDraftRetainerPeriod_(entry.periodStartDate, entry.cb.invoices, today) && !entry.mixedLines?.isMixedRetainerInvoice) continue;
        const cbBd = sumEntityInvBreakdown_(entry.cb.invoices);
        const isFxPeriod = hasForeignCurrencyRetainerInvoice_(entry.cb.invoices, job.customerName, fxIndex, baseCurrency);
        const periodTol = isFxPeriod
          ? Math.max(TOLERANCE, r2(entry.periodTarget.targetRevenue * FX_RETAINER_TOLERANCE_PCT))
          : TOLERANCE;
        if (cbBd.feeTotal - entry.periodTarget.targetRevenue > periodTol && cbBd.actualFeeTotal > 0.005) {
          hasOverbilledRevMismatch = true;
          if (job.id) overBilledJobIds.add(job.id);
          break;
        }
      }

      // Sub-check 1: schedule_overflow (fallback only when no revenue_mismatch fires)
      if (schedule.scheduleOverflow && !hasOverbilledRevMismatch) {
        const endYmStr = jobEndDate
          ? `${jobEndDate.getFullYear()}-${String(jobEndDate.getMonth() + 1).padStart(2, "0")}`
          : "";
        alerts.push({
          alertType: "retainer_schedule_anomaly",
          anomalyKind: "schedule_overflow",
          alertKey: `retainer_schedule_anomaly|${clientName}|${job.customerName}|${job.jobName}${job.projectCode ? `|${job.projectCode}` : ""}|schedule_overflow|${schedule.totalRawMult}vs${schedule.contractMonths}`,
          legacyAlertKey: `retainer_schedule_anomaly|${clientName}|${job.customerName}|${job.jobName}${job.projectCode ? `|${job.projectCode}` : ""}|schedule_overflow`,
          stableJobKey: `${stableKey}|sched:overflow`,
          ...(job.id ? { jobUuid: job.id } : {}),
          jobType: "Retainer",
          isRetainer: true,
          confirmedRow: job.baseRow,
          jobName: job.jobName,
          endClientName: job.customerName,
          projectCode: job.projectCode,
          periodYm: endYmStr,
          endDate: jobEndDate ? fmtDateShort_(jobEndDate) : "",
          contractMonths: schedule.contractMonths,
          inferredMonths: schedule.totalRawMult,
          overflowMonths: schedule.overflowMonths,
          heading: "Retainer billing schedule overflows contract duration",
          detail: `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""}: inferred billing periods span ${schedule.totalRawMult} months across a ${schedule.contractMonths}-month contract (${schedule.overflowMonths} month${schedule.overflowMonths === 1 ? "" : "s"} past contract end). Review billing amounts for multi-month or combined invoices.`,
          metadata: {
            anomalyKind: "schedule_overflow",
            jobClient: job.customerName,
            endClientName: job.customerName,
            jobName: job.jobName,
            projectCode: job.projectCode,
            confirmedRow: job.baseRow,
            ...(job.id ? { jobUuid: job.id } : {}),
            periodYm: endYmStr,
            contractMonths: schedule.contractMonths,
            inferredMonths: schedule.totalRawMult,
            overflowMonths: schedule.overflowMonths,
            jobType: "Retainer",
            isRetainer: true,
          },
        });
      }

      // Sub-check 2: duplicate_month_invoices (monthly retainers only, not ended > 180d ago)
      if (schedule.expectedCadence === 1) {
        if (jobEndFinite && nowMs - jobEndDate.getTime() > DUP_MONTH_ENDED_CUTOFF_MS) {
          continue;
        }
        const periodById = new Map();
        for (const p of periodsForJob) {
          if (p?.id) periodById.set(String(p.id), p);
        }
        const entryByRowOffset = new Map();
        for (const entry of schedule.entries || []) {
          const off = Number(entry?.cb?.rowOffset || 0);
          if (off >= 1 && !entryByRowOffset.has(off)) {
            entryByRowOffset.set(off, entry);
          }
        }
        const byMonth = new Map();
        for (const inv of job.allInvoices || []) {
          const ref = String(inv.invoiceRef || "").trim();
          if (!ref || isPlaceholderInvoice(ref, inv.status) || isDraftInvoice(inv.status)) continue;
          if (!(Number(inv.amountNum) > 0.005)) continue;
          const sentDt = inv.sendDateRaw ? parseConfirmedDate_(inv.sendDateRaw) : null;
          if (!sentDt || isNaN(sentDt.getTime())) continue;
          const ym = `${sentDt.getFullYear()}-${String(sentDt.getMonth() + 1).padStart(2, "0")}`;
          if (!byMonth.has(ym)) byMonth.set(ym, new Map());
          const refKey = ref.toLowerCase();
          if (!byMonth.get(ym).has(refKey)) {
            const rowOffset = Number(inv.rowOffset || 0);
            const entry = rowOffset >= 1 ? (entryByRowOffset.get(rowOffset) || null) : null;
            const explicitPeriod =
              (inv.retainerPeriodId ? periodById.get(String(inv.retainerPeriodId)) : null) ||
              entry?.matchedPeriod ||
              null;
            const rawExplicitYm = String(explicitPeriod?.period_ym || "").trim();
            const explicitPeriodYm = /^\d{4}-\d{2}$/.test(rawExplicitYm) ? rawExplicitYm : "";
            const feeAmount = Math.max(0, r2(Number(inv.amountNum) - Number(inv.rechargedNum || 0)));
            const targetRevenue = entry?.periodTarget ? r2(Number(entry.periodTarget.targetRevenue || 0)) : feeBudget;
            const isFxRow = hasForeignCurrencyRetainerInvoice_(entry?.cb?.invoices || [inv], job.customerName, fxIndex, baseCurrency);
            const periodTol = isFxRow
              ? Math.max(TOLERANCE, r2(targetRevenue * FX_RETAINER_TOLERANCE_PCT))
              : TOLERANCE;
            const matchesScheduledFee =
              targetRevenue > 0.005 &&
              Math.abs(feeAmount - targetRevenue) <= periodTol &&
              Boolean(entry) &&
              entry.expectedMult === 1;
            const realInvRefsOnRow = new Set();
            for (const cbInv of entry?.cb?.invoices || []) {
              const cbRef = String(cbInv?.invoiceRef || "").trim();
              if (!cbRef || isPlaceholderInvoice(cbRef, cbInv?.status) || isDraftInvoice(cbInv?.status)) continue;
              if (!(Number(cbInv?.amountNum) > 0.005)) continue;
              realInvRefsOnRow.add(cbRef.toLowerCase());
            }
            const isSingleRealInvOnRow = Boolean(entry) && realInvRefsOnRow.size === 1;
            byMonth.get(ym).set(refKey, {
              ref,
              amount: r2(Number(inv.amountNum)),
              feeAmount,
              sendDate: fmtDateShort_(sentDt),
              sentTime: sentDt.getTime(),
              rowOffset,
              explicitPeriodYm,
              matchesScheduledFee,
              isSingleRealInvOnRow,
            });
          }
        }
        for (const [ym, invMap] of byMonth.entries()) {
          if (invMap.size < 2) continue;
          const items = Array.from(invMap.values());
          let hasCloseOrSameRowPair = false;
          for (let i = 0; i < items.length && !hasCloseOrSameRowPair; i++) {
            for (let j = i + 1; j < items.length; j++) {
              const a = items[i];
              const b = items[j];
              const dayGap = Math.abs(Math.round((a.sentTime - b.sentTime) / 86400000));
              if (a.rowOffset === b.rowOffset || dayGap < 21) {
                const isDistinctScheduledRetainerPeriods =
                  !schedule.scheduleOverflow &&
                  a.rowOffset >= 1 &&
                  b.rowOffset >= 1 &&
                  a.rowOffset !== b.rowOffset &&
                  Boolean(a.explicitPeriodYm) &&
                  Boolean(b.explicitPeriodYm) &&
                  a.explicitPeriodYm !== b.explicitPeriodYm &&
                  a.matchesScheduledFee &&
                  b.matchesScheduledFee &&
                  a.isSingleRealInvOnRow &&
                  b.isSingleRealInvOnRow;
                if (isDistinctScheduledRetainerPeriods) {
                  continue;
                }
                hasCloseOrSameRowPair = true;
                break;
              }
            }
          }
          if (!hasCloseOrSameRowPair) continue;
          const totalMonthAmt = r2(items.reduce((s, it) => s + it.amount, 0));
          const listStr = items.map((it) => `${it.ref} (£${it.amount.toFixed(2)})`).join(", ");
          const ymLabel = formatYmLabel_(ym);
          alerts.push({
            alertType: "retainer_schedule_anomaly",
            anomalyKind: "duplicate_month_invoices",
            alertKey: `retainer_schedule_anomaly|${clientName}|${job.customerName}|${job.jobName}${job.projectCode ? `|${job.projectCode}` : ""}|dup_month:${ym}|refs:${items.map((i) => i.ref.toLowerCase()).sort().join(",")}`,
            legacyAlertKey: `retainer_schedule_anomaly|${clientName}|${job.customerName}|${job.jobName}${job.projectCode ? `|${job.projectCode}` : ""}|dup_month:${ym}`,
            stableJobKey: `${stableKey}|dup_month:${ym}`,
            ...(job.id ? { jobUuid: job.id } : {}),
            jobType: "Retainer",
            isRetainer: true,
            confirmedRow: job.baseRow,
            jobName: job.jobName,
            endClientName: job.customerName,
            projectCode: job.projectCode,
            periodYm: ym,
            periodLabel: ymLabel,
            duplicateInvoiceRefs: items.map((i) => i.ref),
            totalInvoiced: totalMonthAmt.toFixed(2),
            heading: "Multiple invoices in the same month on monthly retainer",
            detail: `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""} (${ymLabel}): ${items.length} separate invoices dated in the same month (${listStr}, total £${totalMonthAmt.toFixed(2)}). Check whether an extra ad-hoc invoice should be moved to a separate project.`,
            metadata: {
              anomalyKind: "duplicate_month_invoices",
              jobClient: job.customerName,
              endClientName: job.customerName,
              jobName: job.jobName,
              projectCode: job.projectCode,
              confirmedRow: job.baseRow,
              ...(job.id ? { jobUuid: job.id } : {}),
              periodYm: ym,
              periodLabel: ymLabel,
              duplicateInvoiceRefs: items.map((i) => i.ref),
              totalInvoiced: totalMonthAmt.toFixed(2),
              jobType: "Retainer",
              isRetainer: true,
            },
          });
        }
      }
    }

    // Sub-check 3: full_month_date_shift from recent [Retainer Date Shift] automation log entries (last 30d)
    const logEntries = getLogEntriesFromBundle_(sharedData);
    const seenShiftKeys = new Set();
    for (const entry of logEntries) {
      const text = `${entry.summary || ""} ${entry.details || ""}`;
      if (!text.includes("[Retainer Date Shift]")) continue;
      const ageMs = parseLogEntryAgeMs_(entry, nowMs);
      if (ageMs !== null && ageMs > BRIDGE_GUARD_MAX_AGE_MS) continue;
      const m = text.match(/\[Retainer Date Shift\]\s*Invoice\s+(\S+)\s+on\s+([^|(]+?)(?:\s*\|\s*([^(]+?))?(?:\s+\[([^\]]+)\])?\s*\(RowOffset\s+(\d+)\):\s*send date shifted by\s+(-?\d+)\s+days\s*\(([^)]+?)\s*->\s*([^)]+?)\)/i);
      if (!m) continue;
      const invRef = String(m[1] || "").trim();
      const endClientName = String(m[2] || "").trim();
      const jobName = String(m[3] || "").trim();
      const projectCode = String(m[4] || "").trim();
      const rowOffset = parseInt(m[5], 10);
      const shiftDays = parseInt(m[6], 10);
      const oldSent = String(m[7] || "").trim();
      const nextSent = String(m[8] || "").trim();
      const refNorm = invRef.toLowerCase();
      const strippedRef = stripInvoiceRefPrefix_(refNorm);
      const liveMatches = activeInvRefsOnJobs.get(refNorm) || activeInvRefsOnJobs.get(strippedRef) || [];
      if (liveMatches.length === 0) continue; // Auto-resolve if invoice no longer exists on active jobs
      const dedupeKey = `${refNorm}|${nextSent}`;
      if (seenShiftKeys.has(dedupeKey)) continue;
      seenShiftKeys.add(dedupeKey);
      const liveJob = liveMatches[0].job;
      alerts.push({
        alertType: "retainer_schedule_anomaly",
        anomalyKind: "full_month_date_shift",
        alertKey: `retainer_schedule_anomaly|${clientName}|${endClientName}|${jobName}${projectCode ? `|${projectCode}` : ""}|shift:${invRef}|${nextSent}`,
        legacyAlertKey: `retainer_schedule_anomaly|${clientName}|${endClientName}|${jobName}${projectCode ? `|${projectCode}` : ""}|shift:${invRef}`,
        ...(liveJob?.id ? { jobUuid: liveJob.id } : {}),
        jobType: "Retainer",
        isRetainer: true,
        confirmedRow: liveJob?.baseRow || null,
        jobName: liveJob?.jobName || jobName,
        endClientName: liveJob?.customerName || endClientName,
        projectCode: liveJob?.projectCode || projectCode,
        invoiceRef: invRef,
        rowOffset,
        shiftDays,
        timestamp: String(entry.timestampFormatted || ""),
        heading: "Retainer invoice send date shifted by a full month",
        detail: `${liveJob?.customerName || endClientName} | ${liveJob?.jobName || jobName}${projectCode ? ` [${projectCode}]` : ""}: invoice ${invRef} send date shifted by ${shiftDays} days (${oldSent} to ${nextSent}) to match accounting. Confirm this invoice belongs to the right billing period.`,
        metadata: {
          anomalyKind: "full_month_date_shift",
          jobClient: liveJob?.customerName || endClientName,
          endClientName: liveJob?.customerName || endClientName,
          jobName: liveJob?.jobName || jobName,
          projectCode: liveJob?.projectCode || projectCode,
          confirmedRow: liveJob?.baseRow || null,
          ...(liveJob?.id ? { jobUuid: liveJob.id } : {}),
          invoiceRef: invRef,
          rowOffset,
          shiftDays,
          oldSendDate: oldSent,
          newSendDate: nextSent,
          jobType: "Retainer",
          isRetainer: true,
        },
      });
    }
  } catch { /* parity safe */ }
  return alerts;
}

/**
 * Admin-only check surfacing recent `[Sheet Bridge Retainer Guard]` log entries
 * from inbound Google Sheet edits to retainer child invoice rows. Automatically
 * clears once the live invoice is removed, un-mixed, or no longer over-billed.
 */
export function checkSheetBridgeRetainerEditsFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const bundle = sharedData?.relationalBundle;
    const { confirmedJobs } = getProactiveEntitiesFromBundle(bundle);
    const nowMs = (sharedData?.now instanceof Date ? sharedData.now : new Date()).getTime();
    const cnAllocIndex = buildCreditNoteAllocationIndex_(sharedData);
    const lineItemsIndex = buildAccountingInvoiceLineItemsIndex_(sharedData);
    const entries = getLogEntriesFromBundle_(sharedData);
    const seenKeys = new Set();

    for (const entry of entries) {
      const text = `${entry.summary || ""} ${entry.details || ""}`;
      if (!text.includes("[Sheet Bridge Retainer Guard]")) continue;
      const ageMs = parseLogEntryAgeMs_(entry, nowMs);
      if (ageMs !== null && ageMs > BRIDGE_GUARD_MAX_AGE_MS) continue;

      const m = text.match(/\[Sheet Bridge Retainer Guard\]\s*job=([^|]+)\|inv=([^|]+)\|off=(\d+)\|kind=([^|]+)\|client=([^|]+)\|name=([^|]+)(?:\|code=([^|]*))?(?:\|msg=(.+))?/i);
      if (!m) continue;
      const jobId = String(m[1] || "").trim();
      const invRef = String(m[2] || "").trim();
      const rowOffset = parseInt(m[3], 10);
      const editKind = String(m[4] || "").trim();
      const endClientName = String(m[5] || "").trim();
      const jobName = String(m[6] || "").trim();
      const projectCode = String(m[7] || "").trim();
      const msg = String(m[8] || "").trim();

      const dedupeKey = `${jobId}|${invRef.toLowerCase()}|${rowOffset}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      const job = confirmedJobs.find((j) => j.id === jobId) || null;
      if (!job) continue;

      // Verify live condition still exists so alert auto-resolves once fixed
      const liveBucket = (job.childBuckets || []).find((b) => b.rowOffset === rowOffset) || null;
      const liveInv = liveBucket
        ? (liveBucket.invoices || []).find((i) => String(i.invoiceRef || "").trim().toLowerCase() === invRef.toLowerCase())
        : null;
      if (!liveInv) continue;

      const feeBudget = Math.round(parseMoney_(job.revenueRaw) * 100) / 100;
      const effectiveBuckets = resolveEffectiveFixedRetainerChildBuckets_(
        job.childBuckets,
        job.customerName,
        cnAllocIndex
      );
      const startDate = job.startRaw ? parseConfirmedDate_(job.startRaw) : null;
      const rawEndIsNoEnd = !job.endRaw || isNoEndDateSentinel(job.endRaw) || Boolean(job.rawJob?.no_end_date);
      const jobEndDate = !rawEndIsNoEnd ? parseConfirmedDate_(job.endRaw) : null;
      const jobEndFinite = Boolean(jobEndDate && jobEndDate.getFullYear() < 2035);
      const periodsForJob = bundle?.retainerPeriodsByJobId instanceof Map
        ? (bundle.retainerPeriodsByJobId.get(job.id) || [])
        : [];
      const schedule = resolveFixedRetainerChildSchedule_({
        effectiveBuckets,
        feeBudget,
        startDate,
        endDate: jobEndDate,
        jobEndFinite,
        seriesInterval: resolveSeriesIntervalForJob_(bundle, job),
        retainerDurMode: sharedData?.retainerDurationMode || "Raw date rounding",
        customerName: job.customerName,
        lineItemsIndex,
        periodsForJob,
        jobExtraFields: job.rawJob?.extra_fields,
      });
      const schedEntry = schedule.entries.find((e) => e.cb.rowOffset === rowOffset) || null;
      const rawItems = lookupAccountingInvoiceLineItems_(liveInv, job.customerName, lineItemsIndex);
      const mixedAnalysis = rawItems ? analyzeRetainerInvoiceMixedLines_(rawItems, feeBudget) : null;
      const cbBd = liveBucket ? sumEntityInvBreakdown_(liveBucket.invoices) : { feeTotal: Number(liveInv.amountNum) || 0 };
      const stillOverbilled = feeBudget > 0 && cbBd.feeTotal > (schedEntry?.periodTarget?.targetRevenue ?? feeBudget) + 1.0;
      const stillMixed = Boolean(mixedAnalysis?.isMixedRetainerInvoice);
      const stillOverflow = Boolean(schedule.scheduleOverflow);
      if (!stillOverbilled && !stillMixed && !stillOverflow) continue;

      const commInfo = getRetainerCommissionSummary_(bundle, job);
      alerts.push({
        alertType: "sheet_bridge_retainer_edit",
        alertKey: `sheet_bridge_retainer_edit|${clientName}|${job.id}|${invRef}|off:${rowOffset}`,
        legacyAlertKey: `sheet_bridge_retainer_edit|${clientName}|${job.id}|${invRef}|off:${rowOffset}`,
        ...(job.id ? { jobUuid: job.id } : {}),
        jobType: "Retainer",
        isRetainer: true,
        isFixedRetainerPeriod: true,
        confirmedRow: liveBucket?.sheetRow || job.baseRow,
        rowOffset,
        jobName: job.jobName || jobName,
        endClientName: job.customerName || endClientName,
        projectCode: job.projectCode || projectCode,
        invoiceRef: invRef,
        primaryInvoiceRef: invRef,
        primaryJobInvoiceId: liveInv.id || "",
        primaryInvoiceSendDate: liveInv.sendDateRaw ? toSheetDateFormat(liveInv.sendDateRaw) : "",
        primaryInvoiceDaysToPay: liveInv.daysToPayRaw !== "" && liveInv.daysToPayRaw !== null && liveInv.daysToPayRaw !== undefined ? String(liveInv.daysToPayRaw) : "",
        primaryInvoiceStatus: liveInv.status || "",
        periodYm: schedEntry?.periodYm || "",
        periodLabel: schedEntry?.periodLabel || "",
        revenue: feeBudget.toFixed(2),
        feeRevenue: feeBudget.toFixed(2),
        totalInvoiced: cbBd.feeTotal.toFixed(2),
        feeInvoiced: cbBd.feeTotal.toFixed(2),
        diff: Math.max(0, Math.round((cbBd.feeTotal - feeBudget) * 100) / 100).toFixed(2),
        ...(stillMixed ? { mixedRetainerSplit: mixedAnalysis } : {}),
        hasRetainerCommission: commInfo.hasRetainerCommission,
        retainerCommissionSummary: commInfo.retainerCommissionSummary,
        editKind,
        timestamp: String(entry.timestampFormatted || ""),
        heading: "Direct sheet edit on retainer invoice",
        detail: msg || `${job.customerName} | ${job.jobName}${job.projectCode ? ` [${job.projectCode}]` : ""}: invoice ${invRef} was edited directly in the Google Sheet on a retainer billing row (${editKind}).`,
        metadata: {
          jobClient: job.customerName || endClientName,
          endClientName: job.customerName || endClientName,
          jobName: job.jobName || jobName,
          projectCode: job.projectCode || projectCode,
          confirmedRow: liveBucket?.sheetRow || job.baseRow,
          rowOffset,
          ...(job.id ? { jobUuid: job.id } : {}),
          invoiceRef: invRef,
          primaryInvoiceRef: invRef,
          primaryJobInvoiceId: liveInv.id || "",
          primaryInvoiceSendDate: liveInv.sendDateRaw ? toSheetDateFormat(liveInv.sendDateRaw) : "",
          primaryInvoiceDaysToPay: liveInv.daysToPayRaw !== "" && liveInv.daysToPayRaw !== null && liveInv.daysToPayRaw !== undefined ? String(liveInv.daysToPayRaw) : "",
          primaryInvoiceStatus: liveInv.status || "",
          periodYm: schedEntry?.periodYm || "",
          periodLabel: schedEntry?.periodLabel || "",
          revenue: feeBudget.toFixed(2),
          feeRevenue: feeBudget.toFixed(2),
          totalInvoiced: cbBd.feeTotal.toFixed(2),
          feeInvoiced: cbBd.feeTotal.toFixed(2),
          ...(stillMixed ? { mixedRetainerSplit: mixedAnalysis } : {}),
          hasRetainerCommission: commInfo.hasRetainerCommission,
          retainerCommissionSummary: commInfo.retainerCommissionSummary,
          editKind,
          jobType: "Retainer",
          isRetainer: true,
          isFixedRetainerPeriod: true,
        },
      });
    }
  } catch { /* parity safe */ }
  return alerts;
}

/**
 * Detects duplicate Confirmed parent job entries (`>= 2` copies sharing the same
 * customer, job name, type, project code, start/end dates, and revenue) where
 * revenue is likely being double-counted.
 *
 * Zero-false-positive rule:
 *   - Skips any group where EVERY copy has >= 1 real accounting invoice ref
 *     (non-placeholder, non-draft, non-"9999") AND those invoice refs are
 *     pairwise disjoint across copies (e.g. separate monthly Airwallex charges).
 */
export function checkDuplicateConfirmedJobsFromEntities_(clientName, sharedData) {
  const alerts = [];
  try {
    const bundle = sharedData?.relationalBundle;
    if (!bundle) return alerts;
    const confirmedJobs = Array.isArray(bundle.confirmedJobs)
      ? bundle.confirmedJobs
      : Array.isArray(bundle.jobsByTab?.Confirmed)
        ? bundle.jobsByTab.Confirmed
        : [];
    const invoicesByJobId = bundle.invoicesByJobId instanceof Map ? bundle.invoicesByJobId : new Map();

    const groups = new Map();
    for (const job of confirmedJobs) {
      if (!job || !job.id) continue;
      const cust = String(job.customer_name || "").trim();
      const jName = String(job.job_name || "").trim();
      if (!cust && !jName) continue;
      const rev = Math.round((parseMoney_(job.revenue) || 0) * 100) / 100;
      if (rev <= 0.01) continue;
      const jt = String(job.job_type || "").trim();
      const code = String(job.project_code || "").trim();
      const startDate = parseSheetDate(job.start_date);
      const endDate = parseSheetDate(job.end_date);
      const startKey = startDate ? toSheetDateFormat(startDate) : String(job.start_date || "").trim().toLowerCase();
      const endKey = endDate ? toSheetDateFormat(endDate) : String(job.end_date || "").trim().toLowerCase();
      const sig = [
        cust.toLowerCase(),
        jName.toLowerCase(),
        jt.toLowerCase(),
        code.toLowerCase(),
        startKey.toLowerCase(),
        endKey.toLowerCase(),
        rev.toFixed(2),
      ].join("|");
      if (!groups.has(sig)) groups.set(sig, []);
      groups.get(sig).push({
        job,
        cust,
        jName,
        jt,
        code,
        rev,
        dc: Math.round((parseMoney_(job.direct_costs) || 0) * 100) / 100,
        startDate,
        endDate,
        startDisplay: startDate ? toSheetDateFormat(startDate) : String(job.start_date || "").trim(),
        endDisplay: endDate ? toSheetDateFormat(endDate) : String(job.end_date || "").trim(),
      });
    }

    for (const [sig, items] of groups.entries()) {
      if (items.length < 2) continue;

      const realRefsByJob = items.map(({ job }) => {
        const invs = invoicesByJobId.get(job.id) || [];
        const refs = new Set();
        for (const inv of invs) {
          const ref = String(inv?.invoice_ref || "").trim();
          const st = String(inv?.status || "").trim();
          if (!ref || ref === "0" || ref === "9999") continue;
          if (isPlaceholderInvoice(ref, st) || isDraftInvoice(ref, st)) continue;
          refs.add(ref.toUpperCase());
        }
        return refs;
      });

      // If every copy has at least one real accounting invoice ref and all refs are pairwise disjoint, skip
      const allHaveReal = realRefsByJob.every((s) => s.size > 0);
      if (allHaveReal) {
        const seen = new Set();
        let hasOverlap = false;
        for (const s of realRefsByJob) {
          for (const ref of s) {
            if (seen.has(ref)) {
              hasOverlap = true;
              break;
            }
            seen.add(ref);
          }
          if (hasOverlap) break;
        }
        if (!hasOverlap) continue;
      }

      const first = items[0];
      const sortedItems = [...items].sort((a, b) => (Number(a.job.sheet_row_num) || 0) - (Number(b.job.sheet_row_num) || 0));
      const dupCount = sortedItems.length;
      const duplicatedRev = Math.round(first.rev * (dupCount - 1) * 100) / 100;
      const duplicatedDc = Math.round(first.dc * (dupCount - 1) * 100) / 100;
      const periodStr = first.startDisplay && first.endDisplay
        ? `${first.startDisplay} to ${first.endDisplay}`
        : (first.startDisplay || first.endDisplay || "");
      const hasSharedRef = allHaveReal;
      const reasonText = hasSharedRef
        ? "multiple entries reference the same invoice"
        : "at least one entry has only placeholder, draft, or missing invoice references";
      const rowNums = sortedItems.map((x) => Number(x.job.sheet_row_num) || 0).filter((n) => n >= 2);
      const isRet = first.jt.toLowerCase().includes("retainer");
      const jobIds = sortedItems.map((x) => x.job.id).sort();

      alerts.push({
        alertType: "duplicate_confirmed_job",
        alertKey: `duplicate_confirmed_job|${clientName}|${sig}|n:${dupCount}|ids:${jobIds.join(",")}`,
        legacyAlertKey: `duplicate_confirmed_job|${clientName}|${sig}`,
        heading: "Duplicate confirmed job entry is double-counting revenue",
        detail: `${first.cust} | ${first.jName}${first.code ? ` [${first.code}]` : ""} appears ${dupCount} times (${periodStr || "same dates"}, £${first.rev.toFixed(2)} ${isRet ? "per month" : "total"}) and ${reasonText}.`,
        jobName: first.jName,
        endClientName: first.cust,
        projectCode: first.code,
        confirmedRow: rowNums[0] || null,
        jobUuid: sortedItems[0].job.id,
        isRetainer: isRet,
        duplicateSignature: sig,
        duplicateCount: dupCount,
        revenue: first.rev.toFixed(2),
        directCosts: first.dc.toFixed(2),
        duplicatedRevenue: duplicatedRev.toFixed(2),
        duplicatedDirectCosts: duplicatedDc.toFixed(2),
        metadata: {
          jobName: first.jName,
          endClientName: first.cust,
          projectCode: first.code,
          confirmedRow: rowNums[0] || null,
          duplicateRows: rowNums,
          duplicateJobUuids: jobIds,
          duplicateSignature: sig,
          duplicateCount: dupCount,
          periodLabel: periodStr,
          jobType: isRet ? "Retainer" : "Project",
          isRetainer: isRet,
          revenue: first.rev.toFixed(2),
          directCosts: first.dc.toFixed(2),
          duplicatedRevenue: duplicatedRev.toFixed(2),
          duplicatedDirectCosts: duplicatedDc.toFixed(2),
          clientName,
        },
      });
    }
  } catch { /* parity safe */ }
  return alerts;
}

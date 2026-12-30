import { isQuickBooksAccountingTool } from "../../utils/accountingProviderRegistry.js";

/**
 * Helper utilities extracted from `services/relationalWorkspaceCatalogService.js`
 * to keep it under 5,000 lines and centralize cross-job slot metadata/tranche
 * preservation, FY4+ Outgoings contractor scanning, and Salaries table writes.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 14, 15, 18).
 */

/**
 * Snapshots payment-timing (`0068`) and bill-line allocation metadata from a
 * source `pulse_job_invoices` row before cross-job move.
 */
export function snapshotMovedInvoiceTimingMeta(srcInv) {
  if (!srcInv || typeof srcInv !== "object") return null;
  const meta = {
    sourceInvoiceId: srcInv.id || null,
    accountingInvoiceId: srcInv.accounting_invoice_id || null,
    termsDueDate: srcInv.terms_due_date ?? undefined,
    predictedPaymentDate: srcInv.predicted_payment_date ?? undefined,
    overridePaymentDate: srcInv.override_payment_date ?? undefined,
    overrideStatus: srcInv.override_status ?? undefined,
    paymentDateSource: srcInv.payment_date_source ?? undefined,
    overrideSetAt: srcInv.override_set_at ?? undefined,
    fieldPaymentTiming: srcInv.field_notes?._paymentTiming ?? null,
    fieldLineAllocations: srcInv.field_notes?._lineAllocations ?? null,
  };
  return meta;
}

/**
 * Snapshots payment-timing (`0073`) and bill-line allocation metadata from a
 * source `pulse_job_expenses` row before cross-job move.
 */
export function snapshotMovedExpenseTimingMeta(srcExp) {
  if (!srcExp || typeof srcExp !== "object") return null;
  return {
    sourceExpenseId: srcExp.id || null,
    accountingDirectCostId: srcExp.accounting_direct_cost_id || null,
    accountingLineIds: Array.isArray(srcExp.accounting_line_ids) ? srcExp.accounting_line_ids : null,
    overridePaymentDate: srcExp.override_payment_date ?? undefined,
    overrideStatus: srcExp.override_status ?? undefined,
    paymentDateSource: srcExp.payment_date_source ?? undefined,
    overrideSetAt: srcExp.override_set_at ?? undefined,
    fieldPaymentTiming: srcExp.field_notes?._paymentTiming ?? null,
    fieldLineAllocations: srcExp.field_notes?._lineAllocations ?? null,
  };
}

/**
 * Copies `0068`/`0073` payment timing metadata and repoints `pulse_payment_tranches`
 * (`job_invoice_id` or `job_expense_id`) from source slot IDs to newly created
 * destination slot IDs BEFORE source slots are deleted.
 */
export async function transferMovedSlotTimingAndTranches({
  supabase,
  clientId,
  targetJobId,
  itemType,
  movedEntries = [],
  relocations = [],
}) {
  if (!supabase || !clientId || !targetJobId || !Array.isArray(movedEntries) || movedEntries.length === 0) {
    return;
  }
  const isInv = itemType === "invoice";
  const tableName = isInv ? "pulse_job_invoices" : "pulse_job_expenses";
  const trancheFk = isInv ? "job_invoice_id" : "job_expense_id";

  const { data: tgtSlots, error: selErr } = await supabase
    .from(tableName)
    .select("*")
    .eq("client_id", clientId)
    .eq("job_id", targetJobId);
  if (selErr || !Array.isArray(tgtSlots) || tgtSlots.length === 0) return;

  const relocMap = new Map();
  for (const rel of Array.isArray(relocations) ? relocations : []) {
    if (rel && rel.fromOffset != null && rel.fromSlot != null && rel.toOffset != null && rel.toSlot != null) {
      relocMap.set(`${rel.fromOffset}:${rel.fromSlot}`, `${rel.toOffset}:${rel.toSlot}`);
    }
  }

  for (const item of movedEntries) {
    const meta = item?.meta;
    if (!meta) continue;
    const rawKey = `${Number(item.rowOffset || 0)}:${Number(item.slotIndex || 0)}`;
    const finalKey = relocMap.get(rawKey) || rawKey;
    const [fOff, fSlot] = finalKey.split(":").map(Number);
    const dstRow =
      tgtSlots.find((s) => Number(s.row_offset || 0) === fOff && Number(s.slot_index || 0) === fSlot) ||
      tgtSlots.find(
        (s) =>
          !s.is_placeholder &&
          String(isInv ? s.invoice_ref : s.external_app_id || "").trim().toLowerCase() ===
            String(item.matchKey || "").trim().toLowerCase()
      );
    if (!dstRow?.id) continue;

    const patch = {};
    if (isInv) {
      if (meta.termsDueDate !== undefined && dstRow.terms_due_date !== undefined) patch.terms_due_date = meta.termsDueDate;
      if (meta.predictedPaymentDate !== undefined && dstRow.predicted_payment_date !== undefined) patch.predicted_payment_date = meta.predictedPaymentDate;
      if (meta.overridePaymentDate !== undefined && dstRow.override_payment_date !== undefined) patch.override_payment_date = meta.overridePaymentDate;
      if (meta.overrideStatus !== undefined && dstRow.override_status !== undefined) patch.override_status = meta.overrideStatus;
      if (meta.paymentDateSource !== undefined && dstRow.payment_date_source !== undefined) patch.payment_date_source = meta.paymentDateSource;
      if (meta.overrideSetAt !== undefined && dstRow.override_set_at !== undefined) patch.override_set_at = meta.overrideSetAt;
    } else {
      if (meta.accountingDirectCostId && !dstRow.accounting_direct_cost_id) patch.accounting_direct_cost_id = meta.accountingDirectCostId;
      if (Array.isArray(meta.accountingLineIds) && meta.accountingLineIds.length > 0 && dstRow.accounting_line_ids !== undefined) {
        patch.accounting_line_ids = meta.accountingLineIds;
      }
      if (meta.overridePaymentDate !== undefined && dstRow.override_payment_date !== undefined) patch.override_payment_date = meta.overridePaymentDate;
      if (meta.overrideStatus !== undefined && dstRow.override_status !== undefined) patch.override_status = meta.overrideStatus;
      if (meta.paymentDateSource !== undefined && dstRow.payment_date_source !== undefined) patch.payment_date_source = meta.paymentDateSource;
      if (meta.overrideSetAt !== undefined && dstRow.override_set_at !== undefined) patch.override_set_at = meta.overrideSetAt;
    }

    if (meta.fieldPaymentTiming || meta.fieldLineAllocations) {
      const nextFn = dstRow.field_notes && typeof dstRow.field_notes === "object" ? { ...dstRow.field_notes } : {};
      if (meta.fieldPaymentTiming) nextFn._paymentTiming = meta.fieldPaymentTiming;
      if (meta.fieldLineAllocations) nextFn._lineAllocations = meta.fieldLineAllocations;
      patch.field_notes = nextFn;
    }

    if (Object.keys(patch).length > 0) {
      const { error: updErr } = await supabase
        .from(tableName)
        .update(patch)
        .eq("id", dstRow.id)
        .eq("client_id", clientId);
      if (updErr) console.warn(`[jobSlotMoveMetaHelpers] ${tableName} meta copy warning:`, updErr.message);
    }

    const srcId = isInv ? meta.sourceInvoiceId : meta.sourceExpenseId;
    if (srcId && srcId !== dstRow.id) {
      const { error: trErr } = await supabase
        .from("pulse_payment_tranches")
        .update({ [trancheFk]: dstRow.id })
        .eq("client_id", clientId)
        .eq(trancheFk, srcId);
      if (trErr && trErr.code !== "42P01" && trErr.code !== "PGRST205") {
        console.warn(`[jobSlotMoveMetaHelpers] tranche repoint warning:`, trErr.message);
      }
    }
  }
}

/**
 * Scans Outgoings contractor rows across both the 36-month Bridge columns AND
 * out-of-window `field_notes["ym:YYYY-MM"]` keys (plus normalized `pulse_contractor_entries`
 * where `sheet_col_idx IS NULL`) so FY4+ bills are visible to duplicate checks and moves.
 */
export async function scanOutgoingsContractorsMapExpanded({
  sbCtx,
  supabase,
  parseOutgNoteFn,
  fetchAllPagedRowsFn,
  ogLookup,
  monthlyColSet,
  colIdxToLetterFn,
}) {
  const outgoingsByAppId = new Map();
  const { data: ogRows, error: ogErr } = await fetchAllPagedRowsFn((from, to) =>
    supabase
      .from("pulse_outgoing_items")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .or("section.eq.contractor,and(sheet_row_num.gte.13,sheet_row_num.lte.110)")
      .order("sheet_row_num", { ascending: true, nullsFirst: false })
      .order("sort_order", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (ogErr) throw new Error(`Failed scanning Outgoings rows: ${ogErr.message}`);

  const pushEntry = (idKey, entry) => {
    if (!idKey) return;
    if (!outgoingsByAppId.has(idKey)) outgoingsByAppId.set(idKey, []);
    outgoingsByAppId.get(idKey).push(entry);
  };

  for (const og of ogRows || []) {
    if (og.sheet_row_num !== null && og.sheet_row_num !== undefined) {
      const sr = Number(og.sheet_row_num);
      const isContractorSec = String(og.section || "").trim().toLowerCase() === "contractor";
      if (!isContractorSec && (!Number.isInteger(sr) || sr < 13 || sr > 110)) continue;
    }
    const contractorName = String(og.name || "").trim() || "Contractor";
    const fieldNotes = og.field_notes && typeof og.field_notes === "object" ? og.field_notes : {};
    const cellNotes = og.cell_notes && typeof og.cell_notes === "object" ? og.cell_notes : {};
    const seenYms = new Set();
    for (const colIdx of monthlyColSet) {
      const ym = ogLookup.colToYm.get(colIdx) || "";
      if (ym) seenYms.add(ym);
      const noteStr = (ym && (fieldNotes[`ym:${ym}`] || fieldNotes[ym])) || cellNotes[String(colIdx)] || "";
      if (!noteStr || !noteStr.includes("{App ID:")) continue;
      const parsed = parseOutgNoteFn(noteStr);
      const colLetter = colIdxToLetterFn(colIdx);
      for (const blk of parsed.blocks || []) {
        pushEntry(String(blk.appId || "").trim().toLowerCase(), {
          ogRow: og,
          sheetRow: og.sheet_row_num !== null && og.sheet_row_num !== undefined ? Number(og.sheet_row_num) : null,
          colIdx,
          colLetter,
          ym,
          contractorName,
          block: blk,
          parsedNote: parsed,
        });
      }
    }
    // Also scan out-of-window FY4+ `ym:YYYY-MM` keys in field_notes
    for (const [fk, rawNote] of Object.entries(fieldNotes)) {
      if (!fk.startsWith("ym:")) continue;
      const ym = fk.slice(3).trim();
      if (!/^\d{4}-\d{2}$/.test(ym) || seenYms.has(ym)) continue;
      const noteStr = String(rawNote || "");
      if (!noteStr.includes("{App ID:")) continue;
      const parsed = parseOutgNoteFn(noteStr);
      for (const blk of parsed.blocks || []) {
        pushEntry(String(blk.appId || "").trim().toLowerCase(), {
          ogRow: og,
          sheetRow: og.sheet_row_num !== null && og.sheet_row_num !== undefined ? Number(og.sheet_row_num) : null,
          colIdx: null,
          colLetter: "",
          ym,
          contractorName,
          block: blk,
          parsedNote: parsed,
        });
      }
    }
  }

  return outgoingsByAppId;
}

/**
 * Applies `saveTableDataDirect` writes for `tabName === "Salaries"`, routing
 * scalar columns `c <= 8` to `raw_scalars` and monthly columns `c >= 11` to
 * `monthly_overrides` / `monthly_ym_overrides`.
 */
export function applySalaryTableRowWrites({
  emp,
  w,
  r,
  rowOffset,
  effTableSep,
  ymLookups,
  resolveSemanticSalariesColMapFn,
  mergePreservedOutOfWindowSalariesYmMapFn,
  convertSalariesColMapToSemanticMapFn,
  applyNormalizedCellWriteFn,
  parseNullableNumericFn,
  formatTableDateCellTextFn,
  parseDeliveryFractionFn,
  formatTablePctCellTextFn,
}) {
  const rawScalars = emp.raw_scalars && typeof emp.raw_scalars === "object" ? { ...emp.raw_scalars } : {};
  const monthlyOverrides = resolveSemanticSalariesColMapFn(
    emp,
    "monthly_ym_overrides",
    "monthly_overrides",
    ymLookups?.Salaries
  );
  const customFormulas = emp.custom_formulas && typeof emp.custom_formulas === "object" ? { ...emp.custom_formulas } : {};
  let touchedMonthly = false;
  for (let c = w.minColIdx; c <= w.maxColIdx; c++) {
    const val = w.values?.[rowOffset]?.[c - w.minColIdx] ?? "";
    if (c <= 8) {
      const norm = applyNormalizedCellWriteFn(rawScalars, customFormulas, String(c), "Salaries", r - 1, c, val, {
        thousandsSeparator: effTableSep,
      });
      const sv = norm.value;
      if (c === 0) emp.employee_name = String(sv ?? "").trim();
      else if (c === 1) emp.role_title = String(sv ?? "").trim();
      else if (c === 2) emp.fte_salary = parseNullableNumericFn(sv, effTableSep) ?? 0;
      else if (c === 3) emp.fte = parseNullableNumericFn(sv, effTableSep) ?? 1;
      else if (c === 4) emp.start_date = formatTableDateCellTextFn(sv);
      else if (c === 5) emp.end_date = formatTableDateCellTextFn(sv);
      else if (c === 6) emp.delivery_pct = parseDeliveryFractionFn(sv, 0);
      else if (c === 7) emp.student_loan_plan = String(sv ?? "").trim();
      else if (c === 8) emp.pension_pct = formatTablePctCellTextFn(sv, "");
    } else if (c >= 11 && c <= 263) {
      applyNormalizedCellWriteFn(monthlyOverrides, customFormulas, String(c), "Salaries", r - 1, c, val, {
        thousandsSeparator: effTableSep,
      });
      touchedMonthly = true;
    }
  }
  emp.raw_scalars = rawScalars;
  emp.custom_formulas = customFormulas;
  if (touchedMonthly) {
    emp.monthly_overrides = monthlyOverrides;
    emp.monthly_ym_overrides = mergePreservedOutOfWindowSalariesYmMapFn(
      emp.monthly_ym_overrides,
      convertSalariesColMapToSemanticMapFn(monthlyOverrides, ymLookups?.Salaries),
      ymLookups?.Salaries?.baseYmToCol
    );
  }
}

/**
 * Pure mapper converting `accounting_invoices` DB rows into normalized catalog items.
 * Extracted from `relationalWorkspaceCatalogService.js` to keep it comfortably under 5,000 lines.
 */
export function mapAccountingInvoiceRowsDirectHelper(
  invRows,
  cfg,
  tki,
  {
    buildInvFromAppMetaMapFn,
    lookupInvFromAppMetaFn,
    formatInvoiceRefForDisplayFn,
    parseSheetDateFn,
    toSheetDateFormatFn,
    canonicalizeInvoiceStatusFn,
  }
) {
  const headerRows = cfg?.inv_app_list_meta?.headerRows || [];
  const invFormatRule = String(
    tki?.automation_config?.invoiceNumberFormatting || headerRows?.[0]?.[5] || ""
  ).trim();
  const ca1Val = String(headerRows?.[0]?.[78] ?? "").trim().toLowerCase();
  const excludeDeleted = ca1Val !== "no";
  const accountingTool = String(tki?.accounting_tool ?? "None").trim() || "None";

  const invFromAppRows = [
    ["InvoiceNumber", "ContactName", "Reference", "Description", "Total", "SubTotal", "TotalTax", "Type", "DateString", "DueDateString", "FullyPaidOnDate", "Status", "CurrencyCode", "CurrencyRate", "RechargedAmount", "LineBreakdown"],
    ...invRows.map((r) => {
      const rateRaw = parseFloat(r.currency_rate);
      const rate = Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : 1;
      return [
        r.invoice_number, r.contact_name, r.reference, r.description,
        r.total, r.sub_total, r.tax_total, r.invoice_type,
        r.issue_date, r.due_date, r.fully_paid_date, r.status,
        r.currency_code, rate, r.recharged_amount,
        typeof r.line_items === "string" ? r.line_items : JSON.stringify(r.line_items || []),
      ];
    }),
  ];
  const metaIndex = buildInvFromAppMetaMapFn(invFromAppRows, invFormatRule, { accountingTool });
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

  const items = [];
  const byKey = new Map();
  for (const r of invRows) {
    const rawInvNo = String(r.invoice_number || "").replace(/^'/, "").trim();
    if (!rawInvNo) continue;
    const upperStatus = String(r.status || "").trim().toUpperCase();
    if (excludeDeleted && (upperStatus === "VOIDED" || upperStatus === "DELETED")) continue;

    const displayRef = (invFormatRule ? formatInvoiceRefForDisplayFn(rawInvNo, invFormatRule, { invoiceType: r.invoice_type }) : rawInvNo) || rawInvNo;

    const rateRaw = parseFloat(r.currency_rate);
    const rate = Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : 1;
    const isQb = isQuickBooksAccountingTool(accountingTool);
  const conv = (v) => round2(isQb ? (parseFloat(v) || 0) * rate : (parseFloat(v) || 0) / rate);
    const grossAmt = conv(r.total);
    const exclAmt = conv(r.sub_total);
    const vatAmt = conv(r.tax_total);
    const amount = exclAmt !== 0 ? exclAmt : grossAmt;

    const sentDateObj = parseSheetDateFn(r.issue_date);
    const dueDateObj = parseSheetDateFn(r.due_date);
    const sentDate = toSheetDateFormatFn(r.issue_date);
    const dueDate = toSheetDateFormatFn(r.due_date);
    const fullyPaidOn = toSheetDateFormatFn(r.fully_paid_date);

    let daysToPay = 30;
    if (sentDateObj && dueDateObj) {
      const diff = Math.round((dueDateObj.getTime() - sentDateObj.getTime()) / 86400000);
      if (Number.isFinite(diff) && diff >= 0 && diff <= 365) daysToPay = diff;
    }

    const isUnsentXeroAuth =
      /^xero$/i.test(accountingTool) &&
      upperStatus === "AUTHORISED" &&
      (r.sent_to_contact === false || String(r.sent_to_contact).toLowerCase() === "false");
    const status = isUnsentXeroAuth ? "Draft" : (canonicalizeInvoiceStatusFn(r.status) || "Sent");
    const meta = lookupInvFromAppMetaFn(metaIndex, rawInvNo) || lookupInvFromAppMetaFn(metaIndex, displayRef);
    const key = rawInvNo.toLowerCase();

    let rawLineItems = [];
    if (Array.isArray(r.line_items)) rawLineItems = r.line_items;
    else if (typeof r.line_items === "string" && r.line_items.trim().startsWith("[")) {
      try { rawLineItems = JSON.parse(r.line_items); } catch { rawLineItems = []; }
    }
    const item = {
      key,
      itemType: "invoice",
      accountingInvoiceId: r.id || null,
      invoiceNo: rawInvNo,
      rawInvoiceNo: rawInvNo,
      displayRef,
      client: String(r.contact_name || "").trim(),
      sentToContact: String(r.sent_to_contact ?? "").replace(/^'/, "").trim(),
      job: String(r.reference || "").trim(),
      reference: String(r.reference || "").trim(),
      amount,
      grossAmount: grossAmt,
      vatAmount: vatAmt,
      sentDate,
      dueDate,
      fullyPaidOn,
      daysToPay,
      status,
      currency: String(r.currency_code || "GBP").trim() || "GBP",
      currencyRate: rate,
      dateTs: sentDateObj ? sentDateObj.getTime() : 0,
      monthKey: sentDateObj ? `${sentDateObj.getFullYear()}-${String(sentDateObj.getMonth() + 1).padStart(2, "0")}` : "",
      detectedRechargedAmount: round2(meta?.rechargedAmountGbp ?? conv(r.recharged_amount)),
      lineItems: Array.isArray(meta?.lineItems) ? meta.lineItems : rawLineItems,
      rawLineItems,
    };
    if (!byKey.has(key)) {
      byKey.set(key, item);
      items.push(item);
    }
    const dispKey = displayRef.toLowerCase();
    if (dispKey && !byKey.has(dispKey)) byKey.set(dispKey, item);
    if (/^\d+$/.test(displayRef)) {
      const noZeroKey = displayRef.replace(/^0+(?=\d)/, "").toLowerCase();
      if (noZeroKey && !byKey.has(noZeroKey)) byKey.set(noZeroKey, item);
    }
  }

  return { accountingTool, items, byKey };
}

/**
 * Fail-safe wrapper initializing the locked bookings baseline (`0088`) on a newly
 * created Confirmed job row without failing the parent job write if the schema is
 * unapplied or temporarily unavailable.
 */
export async function initConfirmedJobBookingsSafe({
  supabase,
  sbCtx,
  jobId,
  preloadedJob = null,
  sessionUser = null,
  sourceOrigin = "pma",
  bookingOptions = null,
}) {
  void sessionUser;
  void sourceOrigin;
  void bookingOptions;
  if (!supabase || !sbCtx?.clientId || !jobId) return null;
  if (preloadedJob && String(preloadedJob.tab_type || "").trim().toLowerCase() !== "confirmed") return null;
  try {
    if (!preloadedJob) {
      const { data: row, error } = await supabase
        .from("pulse_jobs")
        .select("id, tab_type")
        .eq("client_id", sbCtx.clientId)
        .eq("id", jobId)
        .maybeSingle();
      if (error || !row?.id || String(row.tab_type || "").trim().toLowerCase() !== "confirmed") return null;
    }
    const [{ loadTenantKeyInfo }, { initializeConfirmedJobBookingsBaseline }] = await Promise.all([
      import("../tenantKeyInfoService.js"),
      import("../bookingAdjustmentsService.js"),
    ]);
    const tki = (await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null)) || {};
    return await initializeConfirmedJobBookingsBaseline({
      supabase,
      sbCtx,
      jobId,
      tenantKeyInfo: tki,
      preloadedJob,
    });
  } catch (err) {
    console.warn("[jobSlotMoveMetaHelpers] initConfirmedJobBookingsSafe warning:", err?.message || err);
    return null;
  }
}

/**
 * Fail-safe pre-mutation bookings snapshot capture for Confirmed jobs.
 * Returns `{ tki, beforeSnapshot }` or `null`.
 */
export async function captureConfirmedJobBookingsBeforeSafe({ supabase, clientId, job, tabName = "" }) {
  if (!supabase || !clientId || !job?.id) return null;
  const isConfirmed =
    String(tabName || "").trim().toLowerCase() === "confirmed" ||
    String(job.tab_type || "").trim().toLowerCase() === "confirmed";
  if (!isConfirmed) return null;
  try {
    const [{ loadTenantKeyInfo }, { captureJobBookingSnapshot }] = await Promise.all([
      import("../tenantKeyInfoService.js"),
      import("../bookingAdjustmentsService.js"),
    ]);
    const tki = (await loadTenantKeyInfo(clientId, { supabase }).catch(() => null)) || {};
    const beforeSnapshot = await captureJobBookingSnapshot(supabase, clientId, job.id, {
      tenantKeyInfo: tki,
      preloadedJob: job,
    });
    return beforeSnapshot ? { tki, beforeSnapshot } : null;
  } catch (err) {
    console.warn("[jobSlotMoveMetaHelpers] captureConfirmedJobBookingsBeforeSafe warning:", err?.message || err);
    return null;
  }
}

/**
 * Fail-safe pre-delete snapshot capture for Confirmed variable retainer series
 * (captures the full N-month series via `captureVariableRetainerSeriesSnapshot`,
 * falling back to aggregating `seriesJobs` for legacy untagged rows).
 */
export async function captureConfirmedSeriesBookingsBeforeSafe({
  supabase,
  clientId,
  retainerSeriesId = null,
  seriesJobs = [],
  fallbackJob = null,
}) {
  if (!supabase || !clientId) return null;
  try {
    const [{ loadTenantKeyInfo }, { captureVariableRetainerSeriesSnapshot, captureJobBookingSnapshot }] =
      await Promise.all([
        import("../tenantKeyInfoService.js"),
        import("../bookingAdjustmentsService.js"),
      ]);
    const tki = (await loadTenantKeyInfo(clientId, { supabase }).catch(() => null)) || {};
    let beforeSnapshot = null;
    if (retainerSeriesId) {
      beforeSnapshot = await captureVariableRetainerSeriesSnapshot(supabase, clientId, retainerSeriesId, {
        tenantKeyInfo: tki,
      });
    }
    if (!beforeSnapshot && Array.isArray(seriesJobs) && seriesJobs.length > 0) {
      const [{ extractJobBookingsMeta }, { isNoEndDateSentinel }, { parseBookingDateIso }] = await Promise.all([
        import("../bookingAdjustmentsSchemaStatus.js"),
        import("../../utils/helpers.js"),
        import("../../utils/bookingAdjustmentsEngine.js"),
      ]);
      const sorted = [...seriesJobs].sort((a, b) =>
        String(a?.start_date || "").localeCompare(String(b?.start_date || ""))
      );
      const anchor = sorted[0];
      const meta = extractJobBookingsMeta(anchor);
      const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
      let totalRev = 0;
      let totalInc = 0;
      let hasNoEnd = false;
      let latestEnd = "";
      for (const r of sorted) {
        const rev = Number(r?.revenue) || 0;
        const dc = Number(r?.direct_costs) || 0;
        totalRev = r2(totalRev + rev);
        totalInc = r2(totalInc + (rev - dc));
        if (r?.no_end_date || isNoEndDateSentinel(r?.end_date)) hasNoEnd = true;
        const endIso = parseBookingDateIso(r?.end_date);
        if (endIso && endIso > latestEnd) latestEnd = endIso;
      }
      beforeSnapshot = {
        jobId: anchor.id,
        retainerSeriesId: anchor.retainer_series_id || retainerSeriesId || null,
        tabType: "confirmed",
        customerName: String(anchor.customer_name || "").trim(),
        jobName: String(anchor.job_name || "").trim(),
        jobType: "Retainer",
        isRetainer: true,
        isProject: false,
        isNoEnd: hasNoEnd,
        leadSource: String(anchor.lead_source || "").trim(),
        dateConfirmed: String(anchor.date_confirmed || "").trim(),
        startDate: String(anchor.start_date || "").trim(),
        endDate: hasNoEnd ? "2050-12-31" : latestEnd,
        revenue: totalRev,
        income: totalInc,
        months: sorted.length,
        excludeFromBookings: sorted.some((r) => extractJobBookingsMeta(r).excludeFromBookings),
        excludeFromBookingsReason: meta.excludeFromBookingsReason,
        hasBaseline: meta.hasBaseline,
        baselineRevenue: meta.baselineRevenue,
        baselineIncome: meta.baselineIncome,
        baselineMonths: meta.baselineMonths,
        extraFields: anchor.extra_fields && typeof anchor.extra_fields === "object" ? { ...anchor.extra_fields } : {},
      };
    }
    if (!beforeSnapshot && fallbackJob?.id) {
      beforeSnapshot = await captureJobBookingSnapshot(supabase, clientId, fallbackJob.id, {
        tenantKeyInfo: tki,
        preloadedJob: fallbackJob,
      });
    }
    return beforeSnapshot ? { tki, beforeSnapshot } : null;
  } catch (err) {
    console.warn("[jobSlotMoveMetaHelpers] captureConfirmedSeriesBookingsBeforeSafe warning:", err?.message || err);
    return null;
  }
}

/**
 * Fail-safe post-mutation bookings delta reconciler for Confirmed jobs.
 */
export async function reconcileConfirmedJobBookingsAfterSafe({
  supabase,
  sbCtx,
  jobId,
  captured,
  sessionUser = null,
  sourceOrigin = "pma",
  bookingOptions = null,
  skipCacheAndDirty = false,
}) {
  if (!captured?.beforeSnapshot || !jobId || !supabase || !sbCtx?.clientId) return null;
  try {
    const { reconcileJobBookingAfterMutation } = await import("../bookingAdjustmentsService.js");
    return await reconcileJobBookingAfterMutation({
      supabase,
      sbCtx,
      beforeSnapshot: captured.beforeSnapshot,
      afterJobId: jobId,
      tenantKeyInfo: captured.tki || {},
      sessionUser,
      sourceOrigin,
      bookingOptions,
      skipCacheAndDirty,
    });
  } catch (err) {
    console.warn("[jobSlotMoveMetaHelpers] reconcileConfirmedJobBookingsAfterSafe warning:", err?.message || err);
    return null;
  }
}

/**
 * Fail-safe post-delete bookings reconciler for deleted Confirmed jobs or variable
 * retainer series. Returns `true` when reconciliation ran without error.
 */
export async function reconcileDeletedConfirmedJobOrSeriesSafe({
  supabase,
  sbCtx,
  beforeSnapshot,
  tenantKeyInfo = null,
  sessionUser = null,
  sourceOrigin = "pma",
  bookingOptions = null,
  skipCacheAndDirty = false,
}) {
  if (!beforeSnapshot || !supabase || !sbCtx?.clientId) return false;
  try {
    const { reconcileJobBookingOnDelete } = await import("../bookingAdjustmentsService.js");
    const tki = tenantKeyInfo
      ? tenantKeyInfo
      : (await (await import("../tenantKeyInfoService.js")).loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null)) || {};
    await reconcileJobBookingOnDelete({
      supabase,
      sbCtx,
      beforeSnapshot,
      tenantKeyInfo: tki,
      sessionUser,
      sourceOrigin,
      bookingOptions,
      skipCacheAndDirty,
    });
    return true;
  } catch (err) {
    console.warn("[jobSlotMoveMetaHelpers] reconcileDeletedConfirmedJobOrSeriesSafe warning:", err?.message || err);
    return false;
  }
}

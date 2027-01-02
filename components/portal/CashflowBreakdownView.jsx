import React, { useState, useMemo, useEffect, useCallback, useRef } from "react";
import Spinner from "../Spinner";
import { BreakdownViewSkeleton } from "../Skeleton";
import PortalErrorCard from "./PortalErrorCard";
import { CashDeepDiveEngine, DeepDiveEngine, formatMoney as universalFormatMoney, parseMoney } from "../../services/deepDiveHelper";
import { downloadCsv, sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { formatClientNameDisplay, normalizeEditableClientName } from "../../utils/noClientNameHelpers";
import PulseNoteTrigger from "./PulseNoteTrigger";
import { usePulseNotes } from "../../contexts/PulseNotesContext";
import { usePortalJobModal } from "../../contexts/PortalJobModalContext";
import { buildScreenNoteKey } from "../../utils/pulseNotesKeys";
import { PortalHeaderMobileOverflow } from "./PortalMobileDrawer";
import { resolveCashAdjustmentItems } from "./CashflowView";

const cfJobLinkBtnStyle = {
  background: "none",
  border: "none",
  padding: 0,
  margin: 0,
  font: "inherit",
  color: "#0047AB",
  textAlign: "left",
  cursor: "pointer",
  textDecoration: "underline",
  textDecorationColor: "rgba(0, 71, 171, 0.32)",
  textUnderlineOffset: "2px",
};
import {
  readPortalSearchParams,
  syncPortalViewParams,
  formatMonthParam,
  findMonthIndexByParam,
  matchCaseInsensitiveOption,
} from "../../utils/portalUrlState";
import { usePortalPopstateTick } from "../../hooks/usePortalPopstateTick";
import { useCustomerPaymentStatsHint, matchCustomerPaymentStat } from "../../utils/useCustomerPaymentStatsHint";

export default function CashflowBreakdownView({
  clientName,
  data,
  keyData,
  currencySymbol = "£",
  thousandsSeparator = ",",
  isLoading,
  error,
  onRefresh,
  isSenior = false,
}) {
  const [activeCategory, setActiveCategory] = useState("cashConfInc");
  const { openNotes, getEntitySummary } = usePulseNotes();
  const { openJobModal } = usePortalJobModal();
  const { statsByCustomer } = useCustomerPaymentStatsHint({
    enabled: Boolean(clientName && (activeCategory === "cashConfInc" || activeCategory === "cashPipeInc")),
    clientName: clientName || "",
  });

  const formatMoney = (val) => {
    return universalFormatMoney(val, 2, currencySymbol, thousandsSeparator);
  };

  // Support all financial months when available from Cash sheet (36 months across 3 financial years), falling back to rolling window
  const availableMonths = useMemo(() => {
    return data?.allMonths && data.allMonths.length > 0 ? data.allMonths : (data?.rollingMonths || []);
  }, [data?.allMonths, data?.rollingMonths]);

  const getRowValue = useCallback((row, idx) => {
    if (!row) return 0;
    const val = row.allValues ? row.allValues[idx] : row.rollingValues?.[idx];
    return parseMoney(val, thousandsSeparator);
  }, [thousandsSeparator]);

  const getRowNote = (row, idx) => {
    if (!row) return "";
    const note = row.allNotes ? row.allNotes[idx] : row.rollingNotes?.[idx];
    return typeof note === "string" ? note.trim() : "";
  };

  const renderStatusBadge = (status, isPartPayment = false) => {
    if (!status || status === "—") return <span style={{ color: "#94a3b8" }}>—</span>;
    const s = String(status).trim();
    const lower = s.toLowerCase();

    let bg = "#f1f5f9";
    let text = "#475569";
    let border = "#cbd5e1";
    let label = s;

    if (lower === "paid") {
      bg = "#ecfdf5";
      text = "#047857";
      border = "#a7f3d0";
      label = isPartPayment ? "Paid (part)" : "Paid";
    } else if (lower.includes("balance")) {
      bg = "#f5f3ff";
      text = "#6d28d9";
      border = "#ddd6fe";
      label = "Part-paid (balance)";
    } else if (lower === "part-paid (received)" || (lower.includes("received") && lower.includes("part"))) {
      bg = "#eff6ff";
      text = "#1d4ed8";
      border = "#bfdbfe";
      label = "Part-paid (received)";
    } else if (lower === "part-paid (paid)" || (lower.includes("paid") && lower.includes("part"))) {
      bg = "#ecfdf5";
      text = "#047857";
      border = "#a7f3d0";
      label = "Part-paid (paid)";
    } else if (lower === "received") {
      bg = "#f0fdf4";
      text = "#15803d";
      border = "#bbf7d0";
      label = "Received";
    } else if (lower === "sent") {
      bg = "#f0f9ff";
      text = "#0369a1";
      border = "#bae6fd";
      label = "Sent";
    } else if (lower === "draft") {
      bg = "#f8fafc";
      text = "#64748b";
      border = "#cbd5e1";
      label = "Draft";
    }

    return (
      <span
        style={{
          display: "inline-block",
          padding: "2px 8px",
          fontSize: "0.75rem",
          fontWeight: 600,
          borderRadius: "9999px",
          backgroundColor: bg,
          color: text,
          border: `1px solid ${border}`,
          whiteSpace: "nowrap",
          lineHeight: "1.25",
        }}
      >
        {label}
      </span>
    );
  };

  const isIncomeMode = useMemo(() => {
    const rawMode = data?.mode || keyData?.outgoingsMeta?.mode;
    if (rawMode) {
      return String(rawMode).toLowerCase().includes("income");
    }
    const allLabels = [
      ...(data?.excludingPipeline || []).map((r) => String(r.label || "").toLowerCase()),
      ...(data?.includingPipeline || []).map((r) => String(r.label || "").toLowerCase()),
    ];
    return allLabels.some((l) => l.includes("confirmed income") || l.includes("total income"));
  }, [keyData, data]);

  const isPassThrough = useMemo(() => {
    if (isIncomeMode) return true;
    const rawDc =
      data?.directCostsMode ||
      keyData?.outgoingsMeta?.directCostsMode ||
      keyData?.directCostsMode ||
      keyData?.nbtofind?.directCostsMode ||
      "";
    return String(rawDc).trim().toLowerCase().includes("pass");
  }, [isIncomeMode, data?.directCostsMode, keyData]);

  const isTransfersTaxMode = useMemo(() => {
    if (data?.isTransfersMode) return true;
    const rawTaxMethod =
      keyData?.outgoingsMeta?.taxPaymentMethod || keyData?.taxPaymentMethod || "";
    return String(rawTaxMethod).trim().toLowerCase().includes("transfer");
  }, [data?.isTransfersMode, keyData]);

  const cashCategories = useMemo(() => {
    const cats = [
      { id: "cashConfInc", name: "Confirmed cash incoming" },
      { id: "cashPipeInc", name: "Pipeline cash incoming" },
      { id: "cashInvoicesSent", name: "Invoices sent" },
      { id: "cashSalaries", name: "Salary payments" },
      { id: "cashContractors", name: "Contractor payments" },
    ];
    if (isPassThrough) {
      cats.push({ id: "cashDirCosts", name: "Pass-through cost payments" });
    }
    cats.push(
      { id: "cashOutgoings", name: "Other expenses" },
      { id: "cashTaxes", name: isTransfersTaxMode ? "Tax transfers" : "Tax payments" },
      { id: "cashOther", name: "Other cash movements" }
    );
    return cats;
  }, [isPassThrough, isTransfersTaxMode]);

  // Determine initial month: closest to current calendar date
  const defaultMonthIdx = useMemo(() => {
    if (availableMonths.length === 0) return 0;
    const now = new Date();
    const currMonthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();

    let closestIdx = 0;
    let closestDiff = Infinity;
    availableMonths.forEach((mStr, idx) => {
      const d = DeepDiveEngine.parseHeaderDate(mStr);
      if (d) {
        const diff = Math.abs(d.getTime() - currMonthStart);
        if (diff < closestDiff) {
          closestDiff = diff;
          closestIdx = idx;
        }
      }
    });
    return closestIdx;
  }, [availableMonths]);

  const [selectedMonthIdx, setSelectedMonthIdx] = useState(0);
  const [hasUserSelectedMonth, setHasUserSelectedMonth] = useState(false);
  const prevClientNameRef = useRef(clientName);
  const popstateTick = usePortalPopstateTick();
  const hydrateKey = `${clientName || ""}:${popstateTick}`;
  const [urlHydratedKey, setUrlHydratedKey] = useState("");
  const dataReady = availableMonths.length > 0;

  useEffect(() => {
    if (prevClientNameRef.current !== clientName) {
      prevClientNameRef.current = clientName;
      setHasUserSelectedMonth(false);
      setSelectedMonthIdx(defaultMonthIdx);
      setUrlHydratedKey("");
    }
  }, [clientName, defaultMonthIdx]);

  useEffect(() => {
    if (availableMonths.length > 0 && selectedMonthIdx >= availableMonths.length) {
      setSelectedMonthIdx(availableMonths.length - 1);
    }
  }, [availableMonths.length, selectedMonthIdx]);

  useEffect(() => {
    if (urlHydratedKey === hydrateKey && !hasUserSelectedMonth && availableMonths.length > 0) {
      setSelectedMonthIdx(defaultMonthIdx);
    }
  }, [urlHydratedKey, hydrateKey, defaultMonthIdx, hasUserSelectedMonth, availableMonths.length]);

  useEffect(() => {
    if (!dataReady || urlHydratedKey === hydrateKey) return;
    const sp = readPortalSearchParams();
    const validCategories = cashCategories.map((c) => c.id);
    const rawCategory = sp.get("category");
    const matchedCat = matchCaseInsensitiveOption(rawCategory, validCategories);
    if (matchedCat) {
      setActiveCategory(matchedCat);
    } else if (String(rawCategory || "").trim().toLowerCase() === "cashdircosts" && !isPassThrough) {
      setActiveCategory("cashContractors");
    } else if (popstateTick > 0) {
      setActiveCategory("cashConfInc");
    }

    const rawMonth = sp.get("month");
    const mIdx = rawMonth ? findMonthIndexByParam(availableMonths, rawMonth) : -1;
    if (mIdx >= 0) {
      setSelectedMonthIdx(mIdx);
      setHasUserSelectedMonth(true);
    } else if (!hasUserSelectedMonth || popstateTick > 0) {
      setHasUserSelectedMonth(false);
      setSelectedMonthIdx(defaultMonthIdx);
    }

    setUrlHydratedKey(hydrateKey);
  }, [dataReady, urlHydratedKey, hydrateKey, popstateTick, cashCategories, availableMonths, defaultMonthIdx, hasUserSelectedMonth, isPassThrough]);

  useEffect(() => {
    if (!isPassThrough && activeCategory === "cashDirCosts") {
      setActiveCategory("cashContractors");
    }
  }, [isPassThrough, activeCategory]);

  useEffect(() => {
    if (!dataReady || urlHydratedKey !== hydrateKey) return;
    syncPortalViewParams("cashBreakdown", {
      category: activeCategory,
      month: formatMonthParam(availableMonths, selectedMonthIdx),
    });
  }, [dataReady, urlHydratedKey, hydrateKey, activeCategory, availableMonths, selectedMonthIdx]);

  const [openAccordions, setOpenAccordions] = useState({});

  useEffect(() => {
    setOpenAccordions({});
  }, [selectedMonthIdx, activeCategory]);

  const toggleAccordion = (key) => {
    setOpenAccordions((prev) => ({
      ...prev,
      [key]: !prev[key],
    }));
  };

  const targetDate = useMemo(() => {
    if (availableMonths.length === 0) return new Date();
    const str = availableMonths[selectedMonthIdx] || availableMonths[0];
    return DeepDiveEngine.parseHeaderDate(str) || new Date();
  }, [availableMonths, selectedMonthIdx]);

  const periodLabel = useMemo(() => {
    return availableMonths[selectedMonthIdx] || `Month ${selectedMonthIdx + 1}`;
  }, [availableMonths, selectedMonthIdx]);

  const allJobs = useMemo(() => {
    return keyData?.jobs?.all || [
      ...(keyData?.jobs?.confirmed || []),
      ...(keyData?.jobs?.pipeline || []),
    ];
  }, [keyData]);

  const isNotesMode = useMemo(() => {
    return String(
      keyData?.outgoingsMeta?.contractorSource || keyData?.outgoings?.contractorSource || ""
    ).toLowerCase().includes("notes");
  }, [keyData]);

  // Extract sheet cell total from data.includingPipeline (to match original Google Sheets Cash tab exactly)
  const sheetTargetTotal = useMemo(() => {
    const rows = data?.includingPipeline || data?.excludingPipeline || [];
    if (rows.length === 0 || !availableMonths[selectedMonthIdx]) return null;

    const sumRows = (labelPatterns, metricKeys = []) => {
      const hasSemanticKeys = metricKeys.length > 0 && rows.some((r) => r?.metricKey && metricKeys.includes(r.metricKey));
      const matching = rows.filter((r) => {
        if (hasSemanticKeys && metricKeys.includes(r?.metricKey)) return true;
        if (hasSemanticKeys) return false;
        const l = (r.label || "").toLowerCase();
        return labelPatterns.some((p) => l === p.toLowerCase() || l.startsWith(p.toLowerCase()));
      });
      return matching.reduce((sum, r) => sum + getRowValue(r, selectedMonthIdx), 0);
    };

    if (activeCategory === "cashConfInc") return sumRows(["confirmed cash incoming", "cash incoming adjustment", "incoming cash adjustment"], ["confirmed_cash_incoming", "cash_incoming_adjustment"]);
    if (activeCategory === "cashPipeInc") return sumRows(["pipeline cash incoming"], ["pipeline_cash_incoming"]);
    if (activeCategory === "cashDirCosts") return sumRows(["direct costs outgoing", "direct costs adjustment", "pass-through costs outgoing", "pass-through costs adjustment"], ["direct_costs_outgoing", "direct_costs_adjustment"]);
    if (activeCategory === "cashSalaries") {
      const salVal = sumRows(["salaries outgoing", "salaries adjustment"], ["salaries_outgoing", "salaries_adjustment"]);
      const divVal = sumRows(["dividends as salary outgoing", "dividends as salary adjustment"], ["dividends_outgoing", "dividends_adjustment"]);
      return salVal + divVal;
    }
    if (activeCategory === "cashContractors") {
      return isPassThrough
        ? sumRows(["contractors outgoing", "contractors adjustment"], ["contractors_outgoing", "contractors_adjustment"])
        : sumRows(
            ["contractors outgoing", "contractors adjustment", "direct costs outgoing", "direct costs adjustment"],
            ["contractors_outgoing", "contractors_adjustment", "direct_costs_outgoing", "direct_costs_adjustment"]
          );
    }
    if (activeCategory === "cashOutgoings") return sumRows(["other expenses outgoing", "other expenses adjustment"], ["other_expenses_outgoing", "other_expenses_adjustment"]);
    if (activeCategory === "cashTaxes") return sumRows(["corporation tax", "corporation tax adjustment", "vat", "vat adjustment"], ["corp_tax", "corp_tax_adjustment", "vat", "vat_adjustment"]);
    if (activeCategory === "cashOther") return sumRows(["non-operating income", "non-operating expenses", "other cash movements", "other adjustments"], ["non_op_income", "non_op_income_adjustment", "non_op_expenses", "non_op_expenses_adjustment", "other_cash_movements", "other_cash_adjustments"]);
    return null;
  }, [data, activeCategory, selectedMonthIdx, availableMonths, getRowValue, isPassThrough]);

  // Invoices Sent Data (Confirmed & Pipeline lists)
  const invoicesSentData = useMemo(() => {
    if (activeCategory !== "cashInvoicesSent") return null;
    return CashDeepDiveEngine.getInvoicesSentCash(allJobs, targetDate);
  }, [activeCategory, allJobs, targetDate]);

  // Standard Cash List Data
  const listData = useMemo(() => {
    if (activeCategory === "cashInvoicesSent") return [];

    if (activeCategory === "cashConfInc" || activeCategory === "cashPipeInc" || activeCategory === "cashDirCosts") {
      const rawVat = Number(keyData?.taxMeta?.vatRate ?? keyData?.vatRate);
      const vatRate = Number.isFinite(rawVat) ? (rawVat > 1 ? rawVat / 100 : rawVat) : 0.2;
      return CashDeepDiveEngine.getJobCash(allJobs, targetDate, activeCategory, vatRate, isPassThrough);
    }

    if (activeCategory === "cashSalaries") {
      let results = [];
      if (keyData?.salaries?.deepDive && keyData?.salaries?.monthHeaders) {
        results = CashDeepDiveEngine.getSalariesCash(targetDate, keyData.salaries, keyData);
      }

      // If deepDive is empty or not yet loaded, fall back to the Cash sheet salaries outgoing row
      if (results.length === 0) {
        const rows = data?.includingPipeline || data?.excludingPipeline || [];
        const salRow = rows.find((r) => {
          const l = (r.label || "").toLowerCase();
          return l === "salaries" || l === "salaries outgoing" || l === "salary payments";
        });
        const val = getRowValue(salRow, selectedMonthIdx);
        if (Math.abs(val) > 0.01) {
          results.push({ name: "Net Payroll", amount: val });
        }
      }

      // Add Dividends as salary matching original WebApp.html:17158-17172
      const rows = data?.includingPipeline || data?.excludingPipeline || [];
      const divRow = rows.find((r) => {
        const l = (r.label || "").toLowerCase();
        return l === "dividends as salary" || l === "dividends as salary outgoing";
      });
      const divAdj = rows.find((r) => (r.label || "").toLowerCase() === "dividends as salary adjustment");
      const divVal = getRowValue(divRow, selectedMonthIdx) + getRowValue(divAdj, selectedMonthIdx);
      if (Math.abs(divVal) > 0.01) {
        results.push({
          name: "Dividends as salary",
          amount: divVal,
        });
      }

      if (isSenior && results.length > 0) {
        const totalSal = results.reduce((sum, item) => sum + item.amount, 0);
        return [{ name: "Salary payments", amount: totalSal }];
      }

      return results;
    }

    if (activeCategory === "cashContractors" && isNotesMode) {
      const rawVat = Number(keyData?.taxMeta?.vatRate ?? keyData?.vatRate);
      const vatRate = Number.isFinite(rawVat) ? (rawVat > 1 ? rawVat / 100 : rawVat) : 0.2;
      const outgTxns = CashDeepDiveEngine.getOutgoingsCash(targetDate, "cashContractors", keyData, vatRate);
      const jobCash = isPassThrough
        ? []
        : CashDeepDiveEngine.getJobCash(allJobs, targetDate, "cashDirCosts", vatRate, false);
      const mappedJobs = jobCash.map((j, jIdx) => {
        const jobCtx = j.jobLabel || (j.client ? `${j.client} – ${j.name || ""}` : (j.name || ""));
        const baseDesc = jobCtx && j.billDesc && j.billDesc !== jobCtx
          ? `${jobCtx} — ${j.billDesc}`
          : (jobCtx || j.billDesc || j.desc || "—");
        const pipeTag = j.jobStatus === "pipeline" ? ` (${j.likelihood || "50%"} pipeline)` : "";
        const jobDescSuffix = `${jobCtx && j.billDesc && j.billDesc !== jobCtx ? ` — ${j.billDesc}` : ""}${pipeTag}`;
        return {
          payDate: j.payDate,
          vendor: j.vendor || j.name || "—",
          contractorName: j.vendor || j.name || "—",
          contractorKey: `job_${String(j.jobKey || jobCtx || jIdx).toLowerCase()}_${String(j.vendor || j.name || "").toLowerCase()}`,
          isJobDirectCost: true,
          ...(j.jobTarget ? { jobTarget: j.jobTarget, jobLabel: jobCtx, jobDescSuffix } : {}),
          itemDesc: `${baseDesc}${pipeTag}`,
          amountNet: j.amountNet ?? j.amount,
          vatAmount: j.vatAmount ?? 0,
          amount: j.amount,
          recDate: j.recDate || "",
          status: j.status || "",
          isPartPayment: Boolean(j.isPartPayment),
        };
      });
      const toTs = (d) => {
        if (d instanceof Date && !isNaN(d.getTime())) return d.getTime();
        const parsed = CashDeepDiveEngine.parsePayDate(d);
        return parsed && !isNaN(parsed.getTime()) ? parsed.getTime() : 0;
      };
      return [...outgTxns, ...mappedJobs].sort((a, b) => {
        const aCos = /^making\s+up\s+cos\b/i.test(String(a.vendor || a.contractorName || "").trim());
        const bCos = /^making\s+up\s+cos\b/i.test(String(b.vendor || b.contractorName || "").trim());
        if (aCos !== bCos) return aCos ? 1 : -1;
        const ta = toTs(a.payDate);
        const tb = toTs(b.payDate);
        if (ta !== tb) return ta - tb;
        return String(a.vendor || a.contractorName || "").localeCompare(
          String(b.vendor || b.contractorName || ""),
          undefined,
          { sensitivity: "base" }
        );
      });
    }

    if (activeCategory === "cashOutgoings") {
      const rawVat = Number(keyData?.taxMeta?.vatRate ?? keyData?.vatRate);
      const tenantVatRate = Number.isFinite(rawVat) ? (rawVat > 1 ? rawVat / 100 : rawVat) : 0.2;
      return CashDeepDiveEngine.getOutgoingsCash(targetDate, "expCash", keyData, tenantVatRate);
    }

    if (activeCategory === "cashContractors") {
      const results = [];
      let makingUpCosItem = null;
      const isCon = true;
      const items = keyData?.outgoings?.contractors || [];
      const headers = keyData?.outgoings?.headers || {};
      const outgoingsMeta = keyData?.outgoingsMeta;

      const targetYear = targetDate.getFullYear();
      const targetMonth = targetDate.getMonth();

      // Find which year and column (0..11) corresponds to targetDate
      let foundY = -1;
      let foundC = -1;
      const sortedHeaderYears = Object.keys(headers)
        .map(Number)
        .filter((n) => Number.isInteger(n) && n >= 1)
        .sort((a, b) => a - b);
      for (const y of sortedHeaderYears.length > 0 ? sortedHeaderYears : [1, 2, 3]) {
        const yHeaders = headers[y] || [];
        for (let c = 0; c < yHeaders.length; c++) {
          const hd = DeepDiveEngine.parseHeaderDate(yHeaders[c]);
          if (hd && hd.getFullYear() === targetYear && hd.getMonth() === targetMonth) {
            foundY = y;
            foundC = c;
            break;
          }
        }
        if (foundY !== -1) break;
      }

      if (foundY !== -1) {
        items.forEach((item) => {
          if (!item.name || item.name.toLowerCase() === "hide") return;
          if (item.name.toLowerCase().includes("depreciation")) return;
          const payTiming = item.paymentTiming || "Curr";
          let yearToRead = foundY;
          let colToRead = foundC;

          if (String(payTiming).toLowerCase() === "next") {
            if (foundC === 0) {
              yearToRead = foundY - 1;
              colToRead = 11;
            } else {
              colToRead = foundC - 1;
            }
          }

          const rawVat = keyData?.taxMeta?.vatRate ?? keyData?.vatRate;
          const parsedVat = rawVat !== null && rawVat !== undefined && rawVat !== "" ? Number(rawVat) : NaN;
          const normVat = Number.isFinite(parsedVat) ? (parsedVat > 1 ? parsedVat / 100 : parsedVat) : 0.2;
          const effVatMult = 1 + normVat;
          if (yearToRead >= 1 && (item.allocations?.[yearToRead] || item.rawAllocations?.[yearToRead])) {
            const allocs = item.allocations?.[yearToRead] || item.rawAllocations?.[yearToRead] || [];
            const rawVal = allocs[colToRead];
            let amt = parseMoney(rawVal, thousandsSeparator);
            if (Math.abs(amt) > 0.01) {
              if (item.vat === "Yes") {
                amt *= effVatMult;
              }
              amt = -Math.abs(amt);
              results.push({
                name: item.name,
                amount: Math.round(amt),
              });
            }
          }
        });

        // Making up CoS amount for contractors matching WebApp.html:16921-16953
        if (isCon && outgoingsMeta) {
          const payTiming = outgoingsMeta.makingUpCosTiming || "Curr";
          const vatStatus = outgoingsMeta.makingUpCosVat || "";
          let yearToRead = foundY;
          let colToRead = foundC;

          if (String(payTiming).toLowerCase() === "next") {
            if (foundC === 0) {
              yearToRead = foundY - 1;
              colToRead = 11;
            } else {
              colToRead = foundC - 1;
            }
          }

          const targetArray = outgoingsMeta.makingUpCosBase;
          const yIdx = yearToRead - 1;
          if (targetArray && yIdx >= 0 && yIdx < targetArray.length) {
            const cosRow = targetArray[yIdx];
            if (cosRow && colToRead >= 0 && colToRead < cosRow.length) {
              let cosAmount = parseMoney(cosRow[colToRead], thousandsSeparator);
              if (Math.abs(cosAmount) > 0.01) {
                if (vatStatus === "Yes") {
                  const rawVat = keyData?.taxMeta?.vatRate ?? keyData?.vatRate;
                  const parsedVat = rawVat !== null && rawVat !== undefined && rawVat !== "" ? Number(rawVat) : NaN;
                  const normVat = Number.isFinite(parsedVat) ? (parsedVat > 1 ? parsedVat / 100 : parsedVat) : 0.2;
                  cosAmount *= 1 + normVat;
                }
                cosAmount = -Math.abs(cosAmount);
                makingUpCosItem = {
                  name: "Making up CoS amount",
                  amount: Math.round(cosAmount),
                };
              }
            }
          }
        }
      }

      if (!isPassThrough) {
        const rawVat = Number(keyData?.taxMeta?.vatRate ?? keyData?.vatRate);
        const vatRate = Number.isFinite(rawVat) ? (rawVat > 1 ? rawVat / 100 : rawVat) : 0.2;
        const jobCash = CashDeepDiveEngine.getJobCash(allJobs, targetDate, "cashDirCosts", vatRate, false);
        for (const j of jobCash) {
          const jobCtx = j.jobLabel || (j.client ? `${j.client} – ${j.name || ""}` : (j.name || ""));
          const subParts = [
            jobCtx,
            j.billDesc && j.billDesc !== jobCtx ? j.billDesc : "",
            j.payDate ? `Expected ${DeepDiveEngine.formatShortDate(j.payDate)}` : "",
            j.jobStatus === "pipeline" ? `${j.likelihood || "50%"} pipeline` : "",
            j.status || "",
          ].filter(Boolean);
          const subText = subParts.join(" • ");
          const subLabelTail = subParts.slice(1).join(" • ");
          results.push({
            name: j.vendor || j.name || "Contractor TBC",
            subLabel: subText,
            ...(j.jobTarget ? { jobTarget: j.jobTarget, jobLabel: jobCtx, subLabelTail } : {}),
            desc: subText,
            amount: Math.round((Number(j.amount) || 0) * 100) / 100,
          });
        }
        results.sort((a, b) =>
          String(a.name || "").localeCompare(String(b.name || ""), undefined, { sensitivity: "base" })
        );
      }

      if (makingUpCosItem) {
        results.push(makingUpCosItem);
      }

      return results;
    }

    if (activeCategory === "cashTaxes") {
      const results = [];
      const rows = data?.includingPipeline || data?.excludingPipeline || [];
      const corpRow = rows.find((r) => r.metricKey === "corp_tax" || (r.label || "").toLowerCase() === "corporation tax");
      const corpAdjRow = rows.find((r) => r.metricKey === "corp_tax_adjustment");
      const vatRow = rows.find((r) => r.metricKey === "vat" || (r.label || "").toLowerCase() === "vat");
      const vatAdjRow = rows.find((r) => r.metricKey === "vat_adjustment");

      const monthKeys = (data?.allMonths && data.allMonths.length > 0 ? data?.allMonthKeys : data?.rollingMonthKeys) || [];
      const selectedYm = monthKeys[selectedMonthIdx] || "";
      const monthTaxMeta = selectedYm && data?.taxBillMetaByMonth ? data.taxBillMetaByMonth[selectedYm] : null;

      const corpBaseVal = getRowValue(corpRow, selectedMonthIdx);
      if (monthTaxMeta?.corpTax?.isActual) {
        const corpCombined = corpBaseVal + getRowValue(corpAdjRow, selectedMonthIdx);
        if (Math.abs(corpCombined) > 0.01) {
          results.push({
            name: monthTaxMeta.corpTax.isSplit
              ? `Corporation tax (confirmed instalment — ${monthTaxMeta.corpTax.periodLabel})`
              : `Corporation tax (confirmed bill — ${monthTaxMeta.corpTax.periodLabel})`,
            amount: corpCombined,
          });
        }
      } else if (Math.abs(corpBaseVal) > 0.01) {
        results.push({
          name: "Corporation tax",
          amount: corpBaseVal,
        });
      }

      const vatBaseVal = getRowValue(vatRow, selectedMonthIdx);
      if (monthTaxMeta?.vat?.isActual) {
        const vatCombined = vatBaseVal + getRowValue(vatAdjRow, selectedMonthIdx);
        if (Math.abs(vatCombined) > 0.01) {
          results.push({
            name: monthTaxMeta.vat.isSplit
              ? `VAT (confirmed instalment — ${monthTaxMeta.vat.periodLabel})`
              : `VAT (confirmed bill — ${monthTaxMeta.vat.periodLabel})`,
            amount: vatCombined,
          });
        }
      } else if (Math.abs(vatBaseVal) > 0.01) {
        results.push({
          name: "VAT",
          amount: vatBaseVal,
        });
      }

      return results;
    }

    if (activeCategory === "cashOther") {
      const results = [];
      const rows = data?.includingPipeline || data?.excludingPipeline || [];
      const findRow = (label) => rows.find((r) => String(r.label || "").toLowerCase().includes(label.toLowerCase()));
      const nonOpInc = findRow("non-operating income");
      const nonOpExp = findRow("non-operating expenses");
      const otherMove = findRow("other cash movements");
      if (nonOpInc) {
        const val = getRowValue(nonOpInc, selectedMonthIdx);
        if (Math.abs(val) > 0.01) results.push({ client: "Other", name: "Non-operating income", desc: "", amount: val, status: "", type: "Income" });
      }
      if (nonOpExp) {
        const val = getRowValue(nonOpExp, selectedMonthIdx);
        if (Math.abs(val) > 0.01) results.push({ client: "Other", name: "Non-operating expenses", desc: "", amount: -Math.abs(val), status: "", type: "Expense" });
      }
      if (otherMove) {
        const val = getRowValue(otherMove, selectedMonthIdx);
        if (Math.abs(val) > 0.01) results.push({ client: "Other", name: "Other cash movements", desc: "", amount: val, status: "", type: "Movement" });
      }
      return results;
    }

    return [];
  }, [activeCategory, allJobs, targetDate, keyData, selectedMonthIdx, data, isSenior, isNotesMode, isPassThrough, getRowValue, thousandsSeparator]);

  // Sum of computed items
  const computedSum = useMemo(() => {
    if (activeCategory === "cashInvoicesSent" && invoicesSentData) {
      const confSum = (invoicesSentData.confirmed || []).reduce((acc, i) => acc + i.totalAmount, 0);
      const pipeSum = (invoicesSentData.pipeline || []).reduce((acc, i) => acc + i.totalAmount, 0);
      return confSum + pipeSum;
    }
    return listData.reduce((acc, i) => acc + (i.amount || 0), 0);
  }, [activeCategory, invoicesSentData, listData]);

  // Group Notes-mode contractor payments by canonical contractor so multi-payment months expand cleanly
  const groupedNotesContractors = useMemo(() => {
    if (activeCategory !== "cashContractors" || !isNotesMode || !Array.isArray(listData)) return [];
    const groupsMap = new Map();
    listData.forEach((item, idx) => {
      const vendorName = String(item.vendor || item.contractorName || "—").trim();
      const isCos = /^making\s+up\s+cos\b/i.test(vendorName);
      const groupKey = isCos
        ? "making_up_cos"
        : (item.contractorKey || (item.isJobDirectCost ? `job_${idx}` : `vendor_${vendorName.toLowerCase()}`));
      if (!groupsMap.has(groupKey)) {
        groupsMap.set(groupKey, {
          key: `cf_con_grp_${groupKey}`,
          groupKey,
          vendor: vendorName,
          isCos,
          items: [],
        });
      }
      groupsMap.get(groupKey).items.push(item);
    });

    const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
    const toTs = (d) => {
      if (d instanceof Date && !isNaN(d.getTime())) return d.getTime();
      const parsed = CashDeepDiveEngine.parsePayDate(d);
      return parsed && !isNaN(parsed.getTime()) ? parsed.getTime() : 0;
    };

    const groups = Array.from(groupsMap.values()).map((g) => {
      const sortedItems = [...g.items].sort((a, b) => toTs(a.payDate) - toTs(b.payDate));
      const amountNet = round2(sortedItems.reduce((s, it) => s + (Number(it.amountNet) || 0), 0));
      const vatAmount = round2(sortedItems.reduce((s, it) => s + (Number(it.vatAmount) || 0), 0));
      const amount = round2(sortedItems.reduce((s, it) => s + (Number(it.amount) || 0), 0));
      const formattedDates = sortedItems
        .map((it) => DeepDiveEngine.formatShortDate(it.payDate))
        .filter(Boolean);
      const uniqueDates = Array.from(new Set(formattedDates));
      const payDateSummary = uniqueDates.length === 1
        ? uniqueDates[0]
        : (formattedDates.length > 1 ? `${formattedDates[0]} – ${formattedDates[formattedDates.length - 1]}` : "—");
      return {
        ...g,
        items: sortedItems,
        amountNet,
        vatAmount,
        amount,
        payDateSummary,
        earliestTs: toTs(sortedItems[0]?.payDate),
      };
    });

    return groups.sort((a, b) => {
      if (a.isCos !== b.isCos) return a.isCos ? 1 : -1;
      if (a.earliestTs !== b.earliestTs) return a.earliestTs - b.earliestTs;
      return a.vendor.localeCompare(b.vendor, undefined, { sensitivity: "base" });
    });
  }, [activeCategory, isNotesMode, listData]);

  // Final Total to display: Use sheet target if available, otherwise computed sum
  const finalDisplayTotal = sheetTargetTotal !== null ? sheetTargetTotal : computedSum;
  const manualAdjustment = finalDisplayTotal - computedSum;

  const manualAdjustmentLabel = useMemo(() => {
    const inclRows = data?.includingPipeline || [];
    const exclRows = data?.excludingPipeline || [];

    // Map activeCategory to semantic metricKeys (checking adjustment row first, then base row)
    const categoryMetricMap = {
      cashConfInc: ["cash_incoming_adjustment", "confirmed_cash_incoming"],
      cashPipeInc: ["pipeline_cash_incoming"],
      cashSalaries: ["salaries_adjustment", "dividends_adjustment", "salaries_outgoing", "dividends_outgoing"],
      cashContractors: isPassThrough
        ? ["contractors_adjustment", "contractors_outgoing"]
        : ["contractors_adjustment", "direct_costs_adjustment", "contractors_outgoing", "direct_costs_outgoing"],
      cashDirCosts: ["direct_costs_adjustment", "direct_costs_outgoing"],
      cashOutgoings: ["other_expenses_adjustment", "other_expenses_outgoing"],
      cashTaxes: ["corp_tax_adjustment", "vat_adjustment", "corp_tax", "vat"],
      cashOther: ["non_op_income_adjustment", "non_op_expenses_adjustment", "other_cash_adjustments", "non_op_income", "non_op_expenses", "other_cash_movements"],
    };

    const targetKeys = categoryMetricMap[activeCategory];
    const uniqueNotes = [];
    const seen = new Set();
    const pushExtractedNotes = (cellNote) => {
      if (!cellNote) return;
      for (const m of String(cellNote).matchAll(/\[Note:\s*([^\]]+)\]/gi)) {
        const txt = sanitizeSpreadsheetTerms(m[1]?.trim() || "");
        if (txt && !seen.has(txt)) {
          seen.add(txt);
          uniqueNotes.push(txt);
        }
      }
    };
    if (targetKeys) {
      for (const mKey of targetKeys) {
        const inclR = inclRows.find((row) => row?.metricKey === mKey);
        const exclR = exclRows.find((row) => row?.metricKey === mKey);
        const noteText = getRowNote(inclR, selectedMonthIdx) || getRowNote(exclR, selectedMonthIdx);
        pushExtractedNotes(noteText);
      }
    }

    if (uniqueNotes.length > 0) {
      return `Manual adjustment (${uniqueNotes.join("; ")})`;
    }
    return "Manual adjustment";
  }, [data, activeCategory, selectedMonthIdx, isPassThrough]);

  const activeAdjustmentItems = useMemo(() => {
    const mk = data?.allMonthKeys?.[selectedMonthIdx] || data?.rollingMonthKeys?.[selectedMonthIdx] || "";
    const byCat = mk ? data?.adjustmentItemsByMonth?.[mk] : null;
    if (!byCat || typeof byCat !== "object") return [];
    const catKeyMap = {
      cashConfInc: ["cashConfInflow"],
      cashPipeInc: ["cashPipeInflow"],
      cashSalaries: isSenior ? [] : ["cashSalaries", "dividends"],
      cashContractors: isPassThrough ? ["cashContractors"] : ["cashContractors", "dirCosts"],
      cashDirCosts: ["dirCosts"],
      cashOutgoings: ["cashOutgoings"],
      cashTaxes: ["taxCash", "vatCash"],
      cashOther: ["nonOpIncCash", "nonOpExpCash", "otherMoveCash"],
    };
    const keys = catKeyMap[activeCategory] || [];
    const sectionRows = data?.includingPipeline || data?.excludingPipeline || [];
    const monthTaxMeta = mk && data?.taxBillMetaByMonth ? data.taxBillMetaByMonth[mk] : null;
    const useAllValues = Boolean(data?.allMonths && data.allMonths.length > 0);
    const enriched = resolveCashAdjustmentItems({
      monthBucket: byCat,
      catKeys: keys,
      sectionKey: "incl",
      sectionRows,
      monthTaxMeta,
      mIdx: selectedMonthIdx,
      thousandsSeparator,
      filterBySection: false,
      useAllValues,
    });
    return enriched.map((it) => ({
      ...it,
      rawAmount: it.amount,
      amount: it.resolvedDelta,
    }));
  }, [data, activeCategory, selectedMonthIdx, isPassThrough, isSenior, thousandsSeparator]);

  const isTableLayout = ["cashConfInc", "cashPipeInc", "cashDirCosts"].includes(activeCategory);

  // CSV Downloader
  const handleDownloadCSV = () => {
    let rows = [];
    const activeCatObj = cashCategories.find((c) => c.id === activeCategory);
    rows.push([`Cash breakdown: ${activeCatObj?.name || activeCategory} - ${periodLabel}`]);
    rows.push([]);

    if (activeCategory === "cashInvoicesSent") {
      rows.push(["Confirmed invoices"]);
      rows.push(["Date", "Client", "Job", "Type", "Ref", "Ex VAT", "VAT", "Total", "Status"]);
      (invoicesSentData?.confirmed || []).forEach((inv) => {
        rows.push([
          DeepDiveEngine.formatShortDate(inv.sendDate),
          formatClientNameDisplay(inv.client),
          inv.jobName,
          inv.type,
          inv.ref,
          inv.amountExVat,
          inv.vatAmount,
          inv.totalAmount,
          inv.status,
        ]);
      });
      rows.push([]);
      rows.push(["Pipeline invoices"]);
      rows.push(["Date", "Client", "Job", "Type", "Ref", "Ex VAT", "VAT", "Total", "Status"]);
      (invoicesSentData?.pipeline || []).forEach((inv) => {
        rows.push([
          DeepDiveEngine.formatShortDate(inv.sendDate),
          formatClientNameDisplay(inv.client),
          inv.jobName,
          inv.type,
          inv.ref,
          inv.amountExVat,
          inv.vatAmount,
          inv.totalAmount,
          inv.status,
        ]);
      });
    } else if (activeCategory === "cashOutgoings") {
      rows.push(["Category / Item", "Details", "Amount", "Reference", "Net", "VAT", "Gross", "Status"]);
      listData.forEach((item) => {
        rows.push([item.name || "", "", item.amount || 0, "", "", "", "", ""]);
        if (item.transactions && item.transactions.length > 0) {
          item.transactions.forEach((t) => {
            const dateStr = t.paidDate ? (t.date && t.date !== t.paidDate ? `${t.paidDate} (Inv: ${t.date})` : t.paidDate) : (t.date || "");
            rows.push([
              `  [Txn] ${dateStr}`,
              t.supplier || "",
              t.gross !== undefined ? -Math.abs(t.gross) : (t.amount || 0),
              t.ref || "",
              t.net !== undefined ? t.net : 0,
              t.vat !== undefined ? t.vat : 0,
              t.gross !== undefined ? t.gross : 0,
              t.isUnreconciled ? "Pending reconciliation" : "Reconciled",
            ]);
          });
        }
      });
      if (Math.abs(manualAdjustment) > 2 && !listData.some((i) => (i.name || "").toLowerCase().includes("adjustment"))) {
        rows.push([manualAdjustmentLabel, "", manualAdjustment, "", "", "", "", ""]);
      }
      rows.push([]);
      rows.push(["Total", "", finalDisplayTotal, "", "", "", "", ""]);
    } else if (activeCategory === "cashContractors" && isNotesMode) {
      rows.push(["Pay date", "Vendor", "Description", "Total excl VAT", "VAT included", "Total incl VAT", "Received date", "Status"]);
      listData.forEach((item) => {
        rows.push([
          DeepDiveEngine.formatShortDate(item.payDate),
          item.vendor || item.contractorName || "",
          item.itemDesc || "",
          item.amountNet || 0,
          item.vatAmount || 0,
          item.amount || 0,
          item.recDate ? DeepDiveEngine.formatShortDate(item.recDate) : "",
          item.status || "",
        ]);
      });
      const totNet = listData.reduce((s, i) => s + (i.amountNet || 0), 0);
      const totVat = listData.reduce((s, i) => s + (i.vatAmount || 0), 0);
      if (Math.abs(manualAdjustment) > 2) {
        rows.push(["", manualAdjustmentLabel, "", "", "", manualAdjustment, "", ""]);
      }
      rows.push(["", "", "Total", totNet, totVat, finalDisplayTotal, "", ""]);
    } else if (isTableLayout) {
      if (activeCategory === "cashDirCosts") {
        rows.push(["Date", "Vendor", "Client", "Job", "Type", "Description", "Amount", "Status"]);
        listData.forEach((item) => {
          rows.push([
            DeepDiveEngine.formatShortDate(item.payDate),
            item.vendor || item.name || "",
            formatClientNameDisplay(item.client),
            item.name || "",
            item.type,
            item.billDesc || "",
            item.amount,
            item.status,
          ]);
        });
        if (Math.abs(manualAdjustment) > 2) {
          rows.push(["", manualAdjustmentLabel, "", "", "", "", manualAdjustment, ""]);
        }
        rows.push(["", "", "", "", "", "Total", finalDisplayTotal, ""]);
      } else {
        rows.push(["Date", "Client", "Job Name / Description", "Type", "Invoice Ref", "Amount", "Status"]);
        listData.forEach((item) => {
          rows.push([
            DeepDiveEngine.formatShortDate(item.payDate),
            formatClientNameDisplay(item.client),
            item.name,
            item.type,
            item.desc,
            item.amount,
            item.status,
          ]);
        });
        if (Math.abs(manualAdjustment) > 2) {
          rows.push(["", manualAdjustmentLabel, "", "", "", manualAdjustment, ""]);
        }
        rows.push(["", "", "", "", "Total", finalDisplayTotal, ""]);
      }
    } else {
      rows.push(["Name", "Description", "Amount"]);
      listData.forEach((item) => {
        rows.push([item.client || item.name, item.desc, item.amount]);
      });
      if (Math.abs(manualAdjustment) > 2) {
        rows.push([manualAdjustmentLabel, "", manualAdjustment]);
      }
      rows.push(["Total", "", finalDisplayTotal]);
    }

    downloadCsv(`cash_breakdown_${activeCategory}_${periodLabel.replace(/\s+/g, "_")}.csv`, rows);
  };

  if (error && !data) {
    return <PortalErrorCard title="Unable to load cash breakdowns" error={error} onRetry={onRefresh} />;
  }

  if (!data || !keyData) {
    return <BreakdownViewSkeleton isCashflow={true} />;
  }

  const dropdownStyle = {
    fontFamily: "var(--font-pulse-sans)",
    border: "1.5px solid #0047AB",
    borderRadius: "8px",
    padding: "0.6rem 0.85rem",
    fontSize: "1.1rem",
    fontWeight: 600,
    color: "#0047AB",
    backgroundColor: "#f8fafc",
    cursor: "pointer",
    outline: "none",
    boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", width: "100%", fontFamily: "var(--font-pulse-sans)" }}>
      {/* Top Header Bar */}
      <div
        className="portal-page-header breakdown-header-bar"
        style={{
          display: "flex",
          flexDirection: "column",
          gap: "8px",
          padding: "0.25rem 0",
          marginBottom: "1.25rem",
        }}
      >
        <div
          className="portal-title-row"
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "8px 12px",
            width: "100%",
          }}
        >
          <h1 style={{ margin: 0, fontSize: "1.45rem", fontWeight: 700, color: "#0047AB" }}>
            Cash breakdowns
          </h1>

          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            {(() => {
              const noteKey = buildScreenNoteKey("cash");
              const noteSum = getEntitySummary(noteKey);
              return (
                <PulseNoteTrigger
                  variant="toolbar"
                  count={noteSum?.count || 0}
                  openNotifyCount={noteSum?.openNotifyCount || 0}
                  unreadReplyCount={noteSum?.unreadReplyCount || 0}
                  latestSnippet={noteSum?.latestSnippet || ""}
                  onClick={() =>
                    openNotes({
                      scopeType: "screen",
                      entityType: "cash",
                      entityKey: noteKey,
                      entityLabel: "Cashflow forecast",
                      drawerTitle: "Cashflow notes",
                      contextMeta: { subView: "cashBreakdown" },
                    })
                  }
                />
              );
            })()}
            {/* CSV Download Button */}
            <span className="portal-desktop-header-utility" style={{ display: "inline-flex" }}>
              <button
                type="button"
                onClick={handleDownloadCSV}
                title="Download CSV"
                style={{
                  background: "transparent",
                  border: "none",
                  cursor: "pointer",
                  padding: "4px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: "#0047AB",
                }}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="7 10 12 15 17 10" />
                  <line x1="12" y1="15" x2="12" y2="3" />
                </svg>
              </button>
            </span>
            <PortalHeaderMobileOverflow onDownloadCsv={handleDownloadCSV} />

            {/* Refresh Button */}
            <button
              type="button"
              className="refresh-btn no-click-spinner"
              onClick={onRefresh}
              disabled={isLoading}
              title="Refresh data"
              style={{
                background: "transparent",
                border: "none",
                cursor: "pointer",
                padding: "4px",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: "#0047AB",
              }}
            >
              <svg
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                style={{
                  animation: isLoading ? "spin 1s linear infinite" : "none",
                }}
              >
                <path d="M23 4v6h-6" />
                <path d="M1 20v-6h6" />
                <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
              </svg>
            </button>
          </div>
        </div>

        {/* Row 2: Category & Month Selectors */}
        <div
          className="portal-subbar-row breakdown-controls-row"
          style={{
            display: "flex",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "8px 10px",
            width: "100%",
          }}
        >
          {/* Category Dropdown */}
          <select
            className="breakdown-select"
            value={activeCategory}
            onChange={(e) => setActiveCategory(e.target.value)}
            style={dropdownStyle}
          >
            {cashCategories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>

          {/* Month Dropdown */}
          <select
            className="breakdown-select"
            value={selectedMonthIdx}
            onChange={(e) => {
              setHasUserSelectedMonth(true);
              setSelectedMonthIdx(parseInt(e.target.value, 10));
            }}
            style={dropdownStyle}
          >
            {availableMonths.map((m, idx) => (
              <option key={idx} value={idx}>
                {m}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Main Breakdown Content Container */}
      <div style={{ width: "100%", maxWidth: "100%", margin: "0" }}>

        {/* 1. Invoices Sent View (Matching original WebApp table layout) */}
        {activeCategory === "cashInvoicesSent" ? (
          <div>
            {(invoicesSentData?.confirmed?.length > 0 || invoicesSentData?.pipeline?.length > 0) ? (
              <>
                <div className="breakdown-scroll-wrapper cash-bd-desktop-table" style={{ width: "100%", maxWidth: "100%", marginTop: "1rem", marginBottom: "2rem", overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
                  <table style={{ width: "100%", minWidth: "640px", borderCollapse: "collapse", fontSize: "14px" }}>
                  {/* Confirmed Section */}
                  {invoicesSentData?.confirmed?.length > 0 && (
                    <>
                      <thead>
                        <tr>
                          <td colSpan={7} style={{ fontWeight: 700, color: "#0047AB", fontSize: "1.1rem", textAlign: "left", padding: "10px 10px 10px 0", borderBottom: "1px solid #e5e7eb" }}>
                            Confirmed
                          </td>
                          <td style={{ fontWeight: 700, color: "#0047AB", fontSize: "1.1rem", textAlign: "right", padding: "10px 10px", borderBottom: "1px solid #e5e7eb" }}>
                            {formatMoney(invoicesSentData.confirmed.reduce((sum, inv) => sum + inv.totalAmount, 0))}
                          </td>
                          <td style={{ borderBottom: "1px solid #e5e7eb" }}></td>
                        </tr>
                      </thead>
                      <tbody>
                        {invoicesSentData.confirmed.map((inv, idx) => (
                          <tr key={`conf-${idx}`} style={{ borderBottom: "1px solid #f1f5f9" }}>
                            <td style={{ padding: "12px 10px 12px 0", color: "#6b7280", whiteSpace: "nowrap" }}>
                              {DeepDiveEngine.formatShortDate(inv.sendDate)}
                            </td>
                            <td style={{ padding: "12px 10px", fontWeight: 600, color: "#111827" }}>{formatClientNameDisplay(inv.client)}</td>
                            <td style={{ padding: "12px 10px", color: "#475569" }}>
                              {inv.jobTarget && openJobModal ? (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openJobModal(inv.jobTarget);
                                  }}
                                  title="Open job details"
                                  style={cfJobLinkBtnStyle}
                                >
                                  {inv.jobName}
                                </button>
                              ) : (
                                inv.jobName
                              )}
                            </td>
                            <td style={{ padding: "12px 10px", color: "#6b7280" }}>{inv.type}</td>
                            <td style={{ padding: "12px 10px", color: "#6b7280" }}>{inv.ref || ""}</td>
                            <td style={{ padding: "12px 10px", textAlign: "right", color: "#111827", lineHeight: "1.2" }}>
                              <div>{formatMoney(inv.amountExVat)}</div>
                              <div style={{ fontSize: "0.78em", color: "#94a3b8", marginTop: "2px" }}>ex</div>
                            </td>
                            <td style={{ padding: "12px 10px", textAlign: "right", color: "#475569", lineHeight: "1.2" }}>
                              <div>{formatMoney(inv.vatAmount)}</div>
                              <div style={{ fontSize: "0.78em", color: "#94a3b8", marginTop: "2px" }}>VAT</div>
                            </td>
                            <td style={{ padding: "12px 10px", textAlign: "right", fontWeight: 700, color: "#0047AB" }}>
                              {formatMoney(inv.totalAmount)}
                            </td>
                            <td style={{ padding: "12px 0 12px 10px", textAlign: "right" }}>
                              {renderStatusBadge(inv.status)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </>
                  )}

                  {/* Pipeline Section */}
                  {invoicesSentData?.pipeline?.length > 0 && (
                    <>
                      <thead>
                        <tr>
                          <td colSpan={7} style={{ fontWeight: 700, color: "#0047AB", fontSize: "1.1rem", textAlign: "left", padding: "16px 10px 10px 0", borderBottom: "1px solid #e5e7eb" }}>
                            Pipeline
                          </td>
                          <td style={{ fontWeight: 700, color: "#0047AB", fontSize: "1.1rem", textAlign: "right", padding: "16px 10px 10px 10px", borderBottom: "1px solid #e5e7eb" }}>
                            {formatMoney(invoicesSentData.pipeline.reduce((sum, inv) => sum + inv.totalAmount, 0))}
                          </td>
                          <td style={{ borderBottom: "1px solid #e5e7eb" }}></td>
                        </tr>
                      </thead>
                      <tbody>
                        {invoicesSentData.pipeline.map((inv, idx) => (
                          <tr key={`pipe-${idx}`} style={{ borderBottom: "1px solid #f1f5f9" }}>
                            <td style={{ padding: "12px 10px 12px 0", color: "#6b7280", whiteSpace: "nowrap" }}>
                              {DeepDiveEngine.formatShortDate(inv.sendDate)}
                            </td>
                            <td style={{ padding: "12px 10px", fontWeight: 600, color: "#111827" }}>{formatClientNameDisplay(inv.client)}</td>
                            <td style={{ padding: "12px 10px", color: "#475569" }}>
                              {inv.jobTarget && openJobModal ? (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openJobModal(inv.jobTarget);
                                  }}
                                  title="Open job details"
                                  style={cfJobLinkBtnStyle}
                                >
                                  {inv.jobName}
                                </button>
                              ) : (
                                inv.jobName
                              )}
                            </td>
                            <td style={{ padding: "12px 10px", color: "#6b7280" }}>{inv.type}</td>
                            <td style={{ padding: "12px 10px", color: "#6b7280" }}>{inv.ref || ""}</td>
                            <td style={{ padding: "12px 10px", textAlign: "right", color: "#111827", lineHeight: "1.2" }}>
                              <div>{formatMoney(inv.amountExVat)}</div>
                              <div style={{ fontSize: "0.78em", color: "#94a3b8", marginTop: "2px" }}>ex</div>
                            </td>
                            <td style={{ padding: "12px 10px", textAlign: "right", color: "#475569", lineHeight: "1.2" }}>
                              <div>{formatMoney(inv.vatAmount)}</div>
                              <div style={{ fontSize: "0.78em", color: "#94a3b8", marginTop: "2px" }}>VAT</div>
                            </td>
                            <td style={{ padding: "12px 10px", textAlign: "right", fontWeight: 700, color: "#0047AB" }}>
                              {formatMoney(inv.totalAmount)}
                            </td>
                            <td style={{ padding: "12px 0 12px 10px", color: "#6b7280", textAlign: "right" }}></td>
                          </tr>
                        ))}
                      </tbody>
                    </>
                  )}
                </table>
                </div>

                <div className="cash-bd-mobile-list" style={{ marginTop: "0.5rem", marginBottom: "1.5rem", width: "100%" }}>
                  {invoicesSentData?.confirmed?.length > 0 && (
                    <div style={{ marginBottom: "14px" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", padding: "8px 0", borderBottom: "1.5px solid #cbd5e1", color: "#0047AB", fontWeight: 700, fontSize: "var(--pma-text-lg, 15px)" }}>
                        <span>Confirmed</span>
                        <span style={{ fontVariantNumeric: "tabular-nums" }}>
                          {formatMoney(invoicesSentData.confirmed.reduce((sum, inv) => sum + inv.totalAmount, 0))}
                        </span>
                      </div>
                      {invoicesSentData.confirmed.map((inv, idx) => (
                        <div key={`m-conf-${idx}`} style={{ padding: "11px 0", borderBottom: "1px solid #f1f5f9", display: "flex", flexDirection: "column", gap: "3px" }}>
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px" }}>
                            <span style={{ fontWeight: 700, color: "#111827", fontSize: "var(--pma-text-base, 13.5px)", lineHeight: 1.3, minWidth: 0 }}>{formatClientNameDisplay(inv.client)}</span>
                            <span style={{ fontWeight: 700, color: "#0047AB", fontSize: "var(--pma-text-base, 13.5px)", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", flexShrink: 0 }}>{formatMoney(inv.totalAmount)}</span>
                          </div>
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px", flexWrap: "wrap", fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569" }}>
                            <span style={{ minWidth: 0, flex: "1 1 160px" }}>
                              {inv.jobTarget && openJobModal ? (
                                <button type="button" onClick={(e) => { e.stopPropagation(); openJobModal(inv.jobTarget); }} style={cfJobLinkBtnStyle}>
                                  {inv.jobName}
                                </button>
                              ) : inv.jobName}
                            </span>
                            <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                              {formatMoney(inv.amountExVat)} ex · {formatMoney(inv.vatAmount)} VAT
                            </span>
                          </div>
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap", fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginTop: "1px" }}>
                            <span>
                              {[DeepDiveEngine.formatShortDate(inv.sendDate), inv.type, inv.ref].filter(Boolean).join(" · ")}
                            </span>
                            {inv.status ? renderStatusBadge(inv.status) : null}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {invoicesSentData?.pipeline?.length > 0 && (
                    <div>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", padding: "8px 0", borderBottom: "1.5px solid #cbd5e1", color: "#0047AB", fontWeight: 700, fontSize: "var(--pma-text-lg, 15px)" }}>
                        <span>Pipeline</span>
                        <span style={{ fontVariantNumeric: "tabular-nums" }}>
                          {formatMoney(invoicesSentData.pipeline.reduce((sum, inv) => sum + inv.totalAmount, 0))}
                        </span>
                      </div>
                      {invoicesSentData.pipeline.map((inv, idx) => (
                        <div key={`m-pipe-${idx}`} style={{ padding: "11px 0", borderBottom: "1px solid #f1f5f9", display: "flex", flexDirection: "column", gap: "3px" }}>
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px" }}>
                            <span style={{ fontWeight: 700, color: "#111827", fontSize: "var(--pma-text-base, 13.5px)", lineHeight: 1.3, minWidth: 0 }}>{formatClientNameDisplay(inv.client)}</span>
                            <span style={{ fontWeight: 700, color: "#0047AB", fontSize: "var(--pma-text-base, 13.5px)", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", flexShrink: 0 }}>{formatMoney(inv.totalAmount)}</span>
                          </div>
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px", flexWrap: "wrap", fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569" }}>
                            <span style={{ minWidth: 0, flex: "1 1 160px" }}>
                              {inv.jobTarget && openJobModal ? (
                                <button type="button" onClick={(e) => { e.stopPropagation(); openJobModal(inv.jobTarget); }} style={cfJobLinkBtnStyle}>
                                  {inv.jobName}
                                </button>
                              ) : inv.jobName}
                            </span>
                            <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                              {formatMoney(inv.amountExVat)} ex · {formatMoney(inv.vatAmount)} VAT
                            </span>
                          </div>
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap", fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginTop: "1px" }}>
                            <span>
                              {[DeepDiveEngine.formatShortDate(inv.sendDate), inv.type, inv.ref].filter(Boolean).join(" · ")}
                            </span>
                            {inv.status ? renderStatusBadge(inv.status) : null}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            ) : isLoading ? (
              <div style={{ padding: "3rem 0", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-md, 14px)" }}>
                <Spinner size={28} color="#0047AB" />
                <p style={{ marginTop: "0.75rem", color: "#64748b", fontWeight: 500, fontSize: "var(--pma-text-md, 14px)" }}>
                  Please wait - loading invoices...
                </p>
              </div>
            ) : (
              <div style={{ padding: "2.5rem 0", textAlign: "center", color: "#94a3b8", fontSize: "var(--pma-text-md, 14px)" }}>
                No invoices sent in this period.
              </div>
            )}
          </div>
        ) : (activeCategory === "cashContractors" && isNotesMode) ? (
          /* Detailed Contractor Payments Table (Notes Metadata Mode) */
          <>
          <div className="breakdown-scroll-wrapper cash-bd-desktop-table" style={{ width: "100%", maxWidth: "100%", overflowX: "auto", WebkitOverflowScrolling: "touch", paddingBottom: "10px" }}>
            <table style={{ width: "100%", minWidth: "860px", borderCollapse: "collapse", textAlign: "left", fontSize: "0.95em" }}>
              <thead>
                {/* Header Total Row */}
                <tr>
                  <td colSpan={3} style={{ fontWeight: 700, color: "#0047AB", fontSize: "1.1rem", textAlign: "left", padding: "10px 10px 10px 0", borderBottom: "1px solid #e5e7eb" }}>
                    Contractor payments ({groupedNotesContractors.length} {groupedNotesContractors.length === 1 ? "contractor" : "contractors"})
                  </td>
                  <td style={{ fontWeight: 600, color: "#111827", fontSize: "1rem", textAlign: "right", padding: "10px 10px", borderBottom: "1px solid #e5e7eb", whiteSpace: "nowrap" }}>
                    {formatMoney(listData.reduce((sum, item) => sum + (item.amountNet || 0), 0))}
                  </td>
                  <td style={{ fontWeight: 600, color: "#64748b", fontSize: "1rem", textAlign: "right", padding: "10px 10px", borderBottom: "1px solid #e5e7eb", whiteSpace: "nowrap" }}>
                    {formatMoney(listData.reduce((sum, item) => sum + (item.vatAmount || 0), 0))}
                  </td>
                  <td style={{ fontWeight: 700, color: "#0047AB", fontSize: "1.2rem", textAlign: "right", padding: "10px 10px", borderBottom: "1px solid #e5e7eb", whiteSpace: "nowrap" }}>
                    {formatMoney(finalDisplayTotal)}
                  </td>
                  <td colSpan={2} style={{ borderBottom: "1px solid #e5e7eb" }}></td>
                </tr>
                {/* Column Headers */}
                <tr style={{ borderBottom: "1px solid #cbd5e1" }}>
                  <th style={{ textAlign: "left", padding: "10px 10px 10px 0", color: "#64748b", fontWeight: 600, fontSize: "0.85rem", whiteSpace: "nowrap" }}>Pay date</th>
                  <th style={{ textAlign: "left", padding: "10px 10px", color: "#64748b", fontWeight: 600, fontSize: "0.85rem", whiteSpace: "nowrap" }}>Vendor</th>
                  <th style={{ textAlign: "left", padding: "10px 10px", color: "#64748b", fontWeight: 600, fontSize: "0.85rem" }}>Description</th>
                  <th style={{ textAlign: "right", padding: "10px 10px", color: "#64748b", fontWeight: 600, fontSize: "0.85rem", whiteSpace: "nowrap" }}>Total excl VAT</th>
                  <th style={{ textAlign: "right", padding: "10px 10px", color: "#64748b", fontWeight: 600, fontSize: "0.85rem", whiteSpace: "nowrap" }}>VAT included</th>
                  <th style={{ textAlign: "right", padding: "10px 10px", color: "#64748b", fontWeight: 600, fontSize: "0.85rem", whiteSpace: "nowrap" }}>Total incl VAT</th>
                  <th style={{ textAlign: "left", padding: "10px 10px", color: "#64748b", fontWeight: 600, fontSize: "0.85rem", whiteSpace: "nowrap" }}>Received date</th>
                  <th style={{ textAlign: "right", padding: "10px 0 10px 10px", color: "#64748b", fontWeight: 600, fontSize: "0.85rem", whiteSpace: "nowrap" }}>Status</th>
                </tr>
              </thead>
              <tbody>
                {isLoading ? (
                  <tr>
                    <td colSpan={8} style={{ padding: "3rem 0", textAlign: "center", color: "#64748b", fontSize: "14px" }}>
                      <Spinner size={28} color="#0047AB" />
                      <p style={{ marginTop: "0.75rem", color: "#64748b", fontWeight: 500, fontSize: "var(--pma-text-md, 14px)" }}>
                        Please wait - loading transactions...
                      </p>
                    </td>
                  </tr>
                ) : groupedNotesContractors.length === 0 ? (
                  <tr>
                    <td colSpan={8} style={{ padding: "2.5rem 0", textAlign: "center", color: "#94a3b8", fontSize: "14px" }}>
                      No contractor transactions in this period.
                    </td>
                  </tr>
                ) : (
                  groupedNotesContractors.map((group) => {
                    if (group.items.length === 1) {
                      const item = group.items[0];
                      return (
                        <tr key={group.key} style={{ borderBottom: "1px solid #f1f5f9" }}>
                          <td style={{ padding: "12px 10px 12px 0", color: "#6b7280", whiteSpace: "nowrap" }}>
                            {DeepDiveEngine.formatShortDate(item.payDate)}
                          </td>
                          <td style={{ padding: "12px 10px", fontWeight: 600, color: "#111827", whiteSpace: "nowrap" }}>
                            {item.vendor || item.contractorName || "—"}
                          </td>
                          <td style={{ padding: "12px 10px", color: "#475569", minWidth: "220px" }}>
                            {item.jobTarget && openJobModal ? (
                              <>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openJobModal(item.jobTarget);
                                  }}
                                  title="Open job details"
                                  style={cfJobLinkBtnStyle}
                                >
                                  {item.jobLabel || item.itemDesc || "—"}
                                </button>
                                {item.jobLabel && item.jobDescSuffix ? item.jobDescSuffix : ""}
                              </>
                            ) : (
                              item.itemDesc || "—"
                            )}
                          </td>
                          <td style={{ padding: "12px 10px", textAlign: "right", color: "#111827", whiteSpace: "nowrap" }}>
                            <div>{formatMoney(item.amountNet)}</div>
                            <div style={{ fontSize: "0.78em", color: "#94a3b8", marginTop: "2px" }}>ex</div>
                          </td>
                          <td style={{ padding: "12px 10px", textAlign: "right", color: "#475569", whiteSpace: "nowrap" }}>
                            <div>{formatMoney(item.vatAmount)}</div>
                            <div style={{ fontSize: "0.78em", color: "#94a3b8", marginTop: "2px" }}>VAT</div>
                          </td>
                          <td style={{ padding: "12px 10px", textAlign: "right", fontWeight: 700, color: "#0047AB", whiteSpace: "nowrap" }}>
                            {formatMoney(item.amount)}
                          </td>
                          <td style={{ padding: "12px 10px", color: "#6b7280", whiteSpace: "nowrap" }}>
                            {item.recDate ? DeepDiveEngine.formatShortDate(item.recDate) : "—"}
                          </td>
                          <td style={{ padding: "12px 0 12px 10px", textAlign: "right", whiteSpace: "nowrap" }}>
                            {renderStatusBadge(item.status, item.isPartPayment)}
                          </td>
                        </tr>
                      );
                    }

                    const isExpanded = Boolean(openAccordions[group.key]);
                    return (
                      <React.Fragment key={group.key}>
                        <tr
                          onClick={() => toggleAccordion(group.key)}
                          style={{
                            borderBottom: isExpanded ? "1px solid #e2e8f0" : "1px solid #f1f5f9",
                            cursor: "pointer",
                            background: isExpanded ? "#f8fafc" : "transparent",
                            transition: "background 0.15s ease",
                            userSelect: "none",
                          }}
                        >
                          <td style={{ padding: "12px 10px 12px 0", color: "#6b7280", whiteSpace: "nowrap" }}>
                            {group.payDateSummary}
                          </td>
                          <td style={{ padding: "12px 10px", fontWeight: 600, color: "#111827", whiteSpace: "nowrap" }}>
                            <div style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
                              <span
                                style={{
                                  fontSize: "var(--pma-text-2xs, 10px)",
                                  color: "#64748b",
                                  transition: "transform 0.15s ease",
                                  transform: isExpanded ? "rotate(0deg)" : "rotate(-90deg)",
                                  display: "inline-block",
                                }}
                              >
                                ▼
                              </span>
                              <span>{group.vendor}</span>
                              <span
                                style={{
                                  fontSize: "var(--pma-text-xs, 11px)",
                                  padding: "1px 7px",
                                  borderRadius: "10px",
                                  background: "#e2e8f0",
                                  color: "#475569",
                                  fontWeight: 500,
                                }}
                              >
                                {group.items.length} payments
                              </span>
                            </div>
                          </td>
                          <td style={{ padding: "12px 10px", color: "#64748b", fontSize: "0.9em", minWidth: "220px" }}>
                            {isExpanded ? "Multiple payments" : "Multiple payments — select to expand"}
                          </td>
                          <td style={{ padding: "12px 10px", textAlign: "right", color: "#111827", whiteSpace: "nowrap" }}>
                            <div>{formatMoney(group.amountNet)}</div>
                            <div style={{ fontSize: "0.78em", color: "#94a3b8", marginTop: "2px" }}>ex</div>
                          </td>
                          <td style={{ padding: "12px 10px", textAlign: "right", color: "#475569", whiteSpace: "nowrap" }}>
                            <div>{formatMoney(group.vatAmount)}</div>
                            <div style={{ fontSize: "0.78em", color: "#94a3b8", marginTop: "2px" }}>VAT</div>
                          </td>
                          <td style={{ padding: "12px 10px", textAlign: "right", fontWeight: 700, color: "#0047AB", whiteSpace: "nowrap" }}>
                            {formatMoney(group.amount)}
                          </td>
                          <td style={{ padding: "12px 10px", color: "#94a3b8", whiteSpace: "nowrap" }}>—</td>
                          <td style={{ padding: "12px 0 12px 10px", textAlign: "right", color: "#94a3b8", whiteSpace: "nowrap" }}>—</td>
                        </tr>
                        {isExpanded && group.items.map((tx, tIdx) => (
                          <tr
                            key={`${group.key}-tx-${tIdx}`}
                            style={{
                              borderBottom: tIdx === group.items.length - 1 ? "1px solid #cbd5e1" : "1px dashed #e2e8f0",
                              background: "#f8fafc",
                            }}
                          >
                            <td style={{ padding: "9px 10px 9px 14px", color: "#64748b", fontSize: "0.9em", whiteSpace: "nowrap" }}>
                              <span style={{ color: "#94a3b8", marginRight: "6px" }}>↳</span>
                              {DeepDiveEngine.formatShortDate(tx.payDate)}
                            </td>
                            <td style={{ padding: "9px 10px", color: "#475569", fontSize: "0.9em", whiteSpace: "nowrap" }}>
                              {tx.vendor || tx.contractorName || "—"}
                            </td>
                            <td style={{ padding: "9px 10px", color: "#475569", fontSize: "0.9em", minWidth: "220px" }}>
                              {tx.jobTarget && openJobModal ? (
                                <>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      openJobModal(tx.jobTarget);
                                    }}
                                    title="Open job details"
                                    style={cfJobLinkBtnStyle}
                                  >
                                    {tx.jobLabel || tx.itemDesc || "—"}
                                  </button>
                                  {tx.jobLabel && tx.jobDescSuffix ? tx.jobDescSuffix : ""}
                                </>
                              ) : (
                                tx.itemDesc || "—"
                              )}
                            </td>
                            <td style={{ padding: "9px 10px", textAlign: "right", color: "#334155", fontSize: "0.9em", whiteSpace: "nowrap" }}>
                              {formatMoney(tx.amountNet)}
                            </td>
                            <td style={{ padding: "9px 10px", textAlign: "right", color: "#64748b", fontSize: "0.9em", whiteSpace: "nowrap" }}>
                              {formatMoney(tx.vatAmount)}
                            </td>
                            <td style={{ padding: "9px 10px", textAlign: "right", fontWeight: 600, color: "#0047AB", fontSize: "0.92em", whiteSpace: "nowrap" }}>
                              {formatMoney(tx.amount)}
                            </td>
                            <td style={{ padding: "9px 10px", color: "#64748b", fontSize: "0.9em", whiteSpace: "nowrap" }}>
                              {tx.recDate ? DeepDiveEngine.formatShortDate(tx.recDate) : "—"}
                            </td>
                            <td style={{ padding: "9px 0 9px 10px", textAlign: "right", fontSize: "0.9em", whiteSpace: "nowrap" }}>
                              {renderStatusBadge(tx.status, tx.isPartPayment)}
                            </td>
                          </tr>
                        ))}
                      </React.Fragment>
                    );
                  })
                )}
                {/* Manual Adjustment Row(s) if applicable */}
                {activeAdjustmentItems.length > 0 ? (
                  activeAdjustmentItems.map((adj) => (
                    <tr key={adj.id} style={{ borderTop: "1px dashed #e2e8f0", background: "#fafafa", opacity: adj.supersededByRecon ? 0.68 : 1 }}>
                      <td colSpan={5} style={{ padding: "10px 10px 10px 0", color: "#475569" }}>
                        <span style={{ fontWeight: 600 }}>{adj.title}</span>
                        {(adj.sourceKind === "recon_override" || adj.sourceKind === "recon_carryover") && (
                          <span
                            style={{
                              marginLeft: "6px",
                              padding: "1px 6px",
                              borderRadius: "999px",
                              background: adj.sourceKind === "recon_override" ? "#dcfce7" : "#ede9fe",
                              color: adj.sourceKind === "recon_override" ? "#166534" : "#5b21b6",
                              fontSize: "var(--pma-text-2xs, 10px)",
                              fontWeight: 600,
                            }}
                          >
                            {adj.sourceKind === "recon_override" ? "Bank reconciled" : "Recon carry-over"}
                          </span>
                        )}
                        {adj.supersededByRecon && (
                          <span
                            style={{
                              marginLeft: "6px",
                              padding: "1px 6px",
                              borderRadius: "999px",
                              background: "#fef3c7",
                              color: "#92400e",
                              fontSize: "var(--pma-text-2xs, 10px)",
                              fontWeight: 600,
                            }}
                          >
                            Superseded by reconciliation
                          </span>
                        )}
                        {adj.clientNote ? <span style={{ color: "#64748b" }}> — {adj.clientNote}</span> : null}
                      </td>
                      <td
                        style={{
                          padding: "10px 10px",
                          textAlign: "right",
                          fontWeight: 700,
                          color: adj.supersededByRecon ? "#94a3b8" : "#0047AB",
                          textDecoration: adj.supersededByRecon ? "line-through" : "none",
                        }}
                      >
                        {formatMoney(adj.amount)}
                      </td>
                      <td colSpan={2}></td>
                    </tr>
                  ))
                ) : Math.abs(manualAdjustment) > 2 && (
                  <tr style={{ borderTop: "1px dashed #e2e8f0", background: "#fafafa" }}>
                    <td colSpan={5} style={{ padding: "12px 10px 12px 0", color: "#64748b" }}>
                      <em>{manualAdjustmentLabel}</em>
                    </td>
                    <td style={{ padding: "12px 10px", textAlign: "right", fontWeight: 700, color: "#0047AB" }}>
                      {formatMoney(manualAdjustment)}
                    </td>
                    <td colSpan={2}></td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <div className="cash-bd-mobile-list" style={{ width: "100%" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px", padding: "8px 0 10px", borderBottom: "1.5px solid #cbd5e1", marginBottom: "6px" }}>
              <span style={{ fontWeight: 700, color: "#0047AB", fontSize: "var(--pma-text-md, 14px)" }}>
                Contractor payments ({groupedNotesContractors.length} {groupedNotesContractors.length === 1 ? "contractor" : "contractors"})
              </span>
              <div style={{ textAlign: "right", flexShrink: 0 }}>
                <div style={{ fontWeight: 700, color: "#0047AB", fontSize: "1.1rem", fontVariantNumeric: "tabular-nums" }}>
                  {formatMoney(finalDisplayTotal)}
                </div>
                <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontVariantNumeric: "tabular-nums" }}>
                  {formatMoney(listData.reduce((sum, item) => sum + (item.amountNet || 0), 0))} ex · {formatMoney(listData.reduce((sum, item) => sum + (item.vatAmount || 0), 0))} VAT
                </div>
              </div>
            </div>
            {isLoading ? (
              <div style={{ padding: "2.5rem 0", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-md, 14px)" }}>
                <Spinner size={28} color="#0047AB" />
                <p style={{ marginTop: "0.75rem", color: "#64748b", fontWeight: 500, fontSize: "var(--pma-text-md, 14px)" }}>Please wait - loading transactions...</p>
              </div>
            ) : groupedNotesContractors.length === 0 ? (
              <div style={{ padding: "2rem 0", textAlign: "center", color: "#94a3b8", fontSize: "var(--pma-text-md, 14px)" }}>
                No contractor transactions in this period.
              </div>
            ) : (
              groupedNotesContractors.map((group) => {
                if (group.items.length === 1) {
                  const item = group.items[0];
                  return (
                    <div key={`m-${group.key}`} style={{ padding: "11px 0", borderBottom: "1px solid #f1f5f9", display: "flex", flexDirection: "column", gap: "3px" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px" }}>
                        <span style={{ fontWeight: 700, color: "#111827", fontSize: "var(--pma-text-base, 13.5px)", lineHeight: 1.3, minWidth: 0 }}>{item.vendor || item.contractorName || "—"}</span>
                        <span style={{ fontWeight: 700, color: "#0047AB", fontSize: "var(--pma-text-base, 13.5px)", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", flexShrink: 0 }}>{formatMoney(item.amount)}</span>
                      </div>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px", flexWrap: "wrap", fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569" }}>
                        <span style={{ minWidth: 0, flex: "1 1 160px" }}>
                          {item.jobTarget && openJobModal ? (
                            <>
                              <button type="button" onClick={(e) => { e.stopPropagation(); openJobModal(item.jobTarget); }} style={cfJobLinkBtnStyle}>
                                {item.jobLabel || item.itemDesc || "—"}
                              </button>
                              {item.jobLabel && item.jobDescSuffix ? item.jobDescSuffix : ""}
                            </>
                          ) : (item.itemDesc || "—")}
                        </span>
                        <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                          {formatMoney(item.amountNet)} ex · {formatMoney(item.vatAmount)} VAT
                        </span>
                      </div>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap", fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginTop: "1px" }}>
                        <span>
                          {`Pay: ${DeepDiveEngine.formatShortDate(item.payDate)}${item.recDate ? ` · Rec: ${DeepDiveEngine.formatShortDate(item.recDate)}` : ""}`}
                        </span>
                        {renderStatusBadge(item.status, item.isPartPayment)}
                      </div>
                    </div>
                  );
                }
                const isExpanded = Boolean(openAccordions[group.key]);
                return (
                  <div key={`m-${group.key}`} style={{ border: "1px solid #e2e8f0", borderRadius: "8px", marginBottom: "8px", overflow: "hidden", background: "#ffffff" }}>
                    <div
                      onClick={() => toggleAccordion(group.key)}
                      style={{ padding: "11px 12px", background: isExpanded ? "#f1f5f9" : "#f8fafc", cursor: "pointer", display: "flex", flexDirection: "column", gap: "3px" }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "7px", flexWrap: "wrap", minWidth: 0 }}>
                          <span style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b", transform: isExpanded ? "rotate(0deg)" : "rotate(-90deg)", transition: "transform 0.15s ease", display: "inline-block" }}>▼</span>
                          <span style={{ fontWeight: 700, color: "#111827", fontSize: "var(--pma-text-base, 13.5px)" }}>{group.vendor}</span>
                          <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", padding: "1px 6px", borderRadius: "999px", background: "#e2e8f0", color: "#475569", fontWeight: 600 }}>
                            {group.items.length} payments
                          </span>
                        </div>
                        <span style={{ fontWeight: 700, color: "#0047AB", fontSize: "var(--pma-text-base, 13.5px)", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", flexShrink: 0 }}>{formatMoney(group.amount)}</span>
                      </div>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", paddingLeft: "17px" }}>
                        <span>{group.payDateSummary}</span>
                        <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                          {formatMoney(group.amountNet)} ex · {formatMoney(group.vatAmount)} VAT
                        </span>
                      </div>
                    </div>
                    {isExpanded && (
                      <div style={{ borderTop: "1px solid #e2e8f0", background: "#ffffff" }}>
                        {group.items.map((tx, tIdx) => (
                          <div key={`m-${group.key}-tx-${tIdx}`} style={{ padding: "10px 12px 10px 22px", borderBottom: tIdx === group.items.length - 1 ? "none" : "1px solid #f1f5f9", display: "flex", flexDirection: "column", gap: "3px" }}>
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px" }}>
                              <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155", minWidth: 0, flex: "1 1 160px" }}>
                                {tx.jobTarget && openJobModal ? (
                                  <>
                                    <button type="button" onClick={(e) => { e.stopPropagation(); openJobModal(tx.jobTarget); }} style={cfJobLinkBtnStyle}>
                                      {tx.jobLabel || tx.itemDesc || "—"}
                                    </button>
                                    {tx.jobLabel && tx.jobDescSuffix ? tx.jobDescSuffix : ""}
                                  </>
                                ) : (tx.itemDesc || "—")}
                              </span>
                              <span style={{ fontWeight: 600, color: "#0047AB", fontSize: "var(--pma-text-base, 13px)", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", flexShrink: 0 }}>{formatMoney(tx.amount)}</span>
                            </div>
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap", fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                              <span>{`Pay: ${DeepDiveEngine.formatShortDate(tx.payDate)}${tx.recDate ? ` · Rec: ${DeepDiveEngine.formatShortDate(tx.recDate)}` : ""}`}</span>
                              <span style={{ fontVariantNumeric: "tabular-nums" }}>{formatMoney(tx.amountNet)} ex · {formatMoney(tx.vatAmount)} VAT</span>
                            </div>
                            {tx.status && tx.status !== "—" && (
                              <div style={{ marginTop: "1px" }}>{renderStatusBadge(tx.status, tx.isPartPayment)}</div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })
            )}
            {activeAdjustmentItems.length > 0 ? (
              activeAdjustmentItems.map((adj) => (
                <div key={`m-adj-${adj.id}`} style={{ border: "1px dashed #cbd5e1", borderRadius: "8px", background: "#f8fafc", opacity: adj.supersededByRecon ? 0.68 : 1, marginTop: "8px", padding: "10px 12px", display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px", fontSize: "var(--pma-text-sm, 12.5px)" }}>
                  <span style={{ color: "#475569", minWidth: 0 }}>
                    <strong>{adj.title}</strong>
                    {adj.clientNote ? <span style={{ color: "#64748b" }}> — {adj.clientNote}</span> : null}
                  </span>
                  <span style={{ fontWeight: 700, color: adj.supersededByRecon ? "#94a3b8" : "#0047AB", textDecoration: adj.supersededByRecon ? "line-through" : "none", whiteSpace: "nowrap" }}>
                    {formatMoney(adj.amount)}
                  </span>
                </div>
              ))
            ) : Math.abs(manualAdjustment) > 2 && (
              <div style={{ border: "1px dashed #cbd5e1", borderRadius: "8px", background: "#f8fafc", marginTop: "8px", padding: "10px 12px", display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px", fontSize: "var(--pma-text-sm, 12.5px)" }}>
                <span style={{ color: "#64748b", fontStyle: "italic" }}>{manualAdjustmentLabel}</span>
                <span style={{ fontWeight: 700, color: "#0047AB", whiteSpace: "nowrap" }}>{formatMoney(manualAdjustment)}</span>
              </div>
            )}
          </div>
          </>
        ) : isTableLayout ? (
          /* 2. Confirmed Cash / Pipeline Cash / Direct Cost Payments: Table matching original buildJobCashHtml */
          <>
          <div className="breakdown-scroll-wrapper cash-bd-desktop-table" style={{ width: "100%", maxWidth: "100%", overflowX: "auto", WebkitOverflowScrolling: "touch", paddingBottom: "10px" }}>
            <table style={{ width: "100%", minWidth: "600px", borderCollapse: "collapse", textAlign: "left", fontSize: "0.95em", whiteSpace: "nowrap" }}>
              <thead>
                <tr style={{ background: "#f8fafc", color: "#64748b", borderBottom: "2px solid #e2e8f0", fontSize: "var(--pma-text-xs, 12px)" }}>
                  <th style={{ padding: "10px 10px 10px 0", fontWeight: 600 }}>Pay date</th>
                  {activeCategory === "cashDirCosts" ? (
                    <>
                      <th style={{ padding: "10px 10px", fontWeight: 600 }}>Vendor</th>
                      <th style={{ padding: "10px 10px", fontWeight: 600 }}>Job</th>
                    </>
                  ) : (
                    <>
                      <th style={{ padding: "10px 10px", fontWeight: 600 }}>Client</th>
                      <th style={{ padding: "10px 10px", fontWeight: 600 }}>Job</th>
                    </>
                  )}
                  <th style={{ padding: "10px 10px", fontWeight: 600 }}>Type</th>
                  <th style={{ padding: "10px 10px", fontWeight: 600 }}>Description</th>
                  <th style={{ padding: "10px 10px", fontWeight: 700, textAlign: "right", color: "#0047AB" }}>
                    Amount ({formatMoney(finalDisplayTotal)})
                  </th>
                  <th style={{ padding: "10px 0 10px 10px", fontWeight: 600, textAlign: "right" }}>Status</th>
                </tr>
              </thead>
              <tbody>

                {isLoading ? (
                  <tr>
                    <td colSpan={7} style={{ padding: "3rem 0", textAlign: "center", color: "#64748b", fontSize: "14px" }}>
                      <Spinner size={28} color="#0047AB" />
                      <p style={{ marginTop: "0.75rem", color: "#64748b", fontWeight: 500, fontSize: "var(--pma-text-md, 14px)" }}>
                        Please wait - loading transactions...
                      </p>
                    </td>
                  </tr>
                ) : listData.length === 0 ? (
                  <tr>
                    <td colSpan={7} style={{ padding: "14px 10px 14px 0", color: "#94a3b8", textAlign: "center" }}>
                      No transactions in this period
                    </td>
                  </tr>
                ) : (
                  listData.map((item, idx) => (
                    <tr key={idx} style={{ borderBottom: "1px solid #f1f5f9" }}>
                      <td style={{ padding: "12px 10px 12px 0", color: "#6b7280" }}>
                        {DeepDiveEngine.formatShortDate(item.payDate)}
                      </td>
                      {activeCategory === "cashDirCosts" ? (
                        <>
                          <td style={{ padding: "12px 10px", fontWeight: 600, color: "#111827" }}>
                            {item.vendor || item.name || ""}
                          </td>
                          <td style={{ padding: "12px 10px", color: "#475569" }}>
                            {item.jobTarget && openJobModal ? (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openJobModal(item.jobTarget);
                                }}
                                title="Open job details"
                                style={cfJobLinkBtnStyle}
                              >
                                {item.jobLabel || (item.client ? `${item.client} – ${item.name || ""}` : (item.name || ""))}
                              </button>
                            ) : (
                              item.jobLabel || (item.client ? `${item.client} – ${item.name || ""}` : (item.name || ""))
                            )}
                          </td>
                          <td style={{ padding: "12px 10px", color: "#6b7280" }}>
                            {item.type || "—"}
                          </td>
                          <td style={{ padding: "12px 10px", color: "#6b7280" }}>
                            {item.billDesc || "—"}
                          </td>
                        </>
                      ) : (
                        <>
                          <td style={{ padding: "12px 10px", fontWeight: 600, color: "#111827" }}>
                            <div>{formatClientNameDisplay(item.client)}</div>
                            {(() => {
                              const st = matchCustomerPaymentStat(statsByCustomer, normalizeEditableClientName(item.client));
                              if (!st || st.sampleCount < 2) return null;
                              const assumed = Number(item.daysToPay);
                              const isSlow =
                                (st.avgSlippageDays !== null && st.avgSlippageDays >= 7) ||
                                (Number.isFinite(assumed) && st.medianDaysToPay - assumed >= 7);
                              if (!isSlow) return null;
                              return (
                                <span
                                  title={`Based on ${st.sampleCount} paid invoices (75th pct ${st.p75DaysToPay} days)`}
                                  style={{
                                    display: "inline-block",
                                    marginTop: "2px",
                                    fontSize: "var(--pma-text-2xs, 10px)",
                                    fontWeight: 600,
                                    color: "#92400e",
                                    background: "#fffbeb",
                                    border: "1px solid #fde68a",
                                    borderRadius: "9999px",
                                    padding: "1px 6px",
                                  }}
                                >
                                  Typically pays in {st.medianDaysToPay}d
                                </span>
                              );
                            })()}
                          </td>
                          <td style={{ padding: "12px 10px", color: "#475569" }}>
                            {item.jobTarget && openJobModal ? (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openJobModal(item.jobTarget);
                                }}
                                title="Open job details"
                                style={cfJobLinkBtnStyle}
                              >
                                {item.name || ""}
                              </button>
                            ) : (
                              item.name || ""
                            )}
                          </td>
                          <td style={{ padding: "12px 10px", color: "#6b7280" }}>
                            {item.type || "—"}
                          </td>
                          <td style={{ padding: "12px 10px", color: "#6b7280" }}>
                            {item.desc || ""}
                          </td>
                        </>
                      )}
                      <td style={{ padding: "12px 10px", textAlign: "right", fontWeight: 700, color: "#0047AB" }}>
                        {formatMoney(item.amount)}
                      </td>
                      <td style={{ padding: "12px 0 12px 10px", textAlign: "right" }}>
                        {renderStatusBadge(item.status, item.isPartPayment)}
                      </td>
                    </tr>
                  ))
                )}

                {/* Manual adjustment row(s) if applicable */}
                {activeAdjustmentItems.length > 0 ? (
                  activeAdjustmentItems.map((adj) => (
                    <tr key={`tbl-adj-${adj.id}`} style={{ borderTop: "1px dashed #e2e8f0", background: "#fafafa", opacity: adj.supersededByRecon ? 0.68 : 1 }}>
                      <td colSpan={5} style={{ padding: "10px 10px 10px 0", color: "#475569" }}>
                        <span style={{ fontWeight: 600 }}>{adj.title}</span>
                        {adj.clientNote ? <span style={{ color: "#64748b" }}> — {adj.clientNote}</span> : null}
                      </td>
                      <td style={{ padding: "10px 10px", textAlign: "right", fontWeight: 700, color: adj.supersededByRecon ? "#94a3b8" : "#0047AB", textDecoration: adj.supersededByRecon ? "line-through" : "none" }}>
                        {formatMoney(adj.amount)}
                      </td>
                      <td></td>
                    </tr>
                  ))
                ) : Math.abs(manualAdjustment) > 2 && (
                  <tr style={{ borderTop: "1px dashed #e2e8f0", background: "#fafafa" }}>
                    <td colSpan={5} style={{ padding: "12px 10px 12px 0", color: "#64748b" }}>
                      <em>{manualAdjustmentLabel}</em>
                    </td>
                    <td style={{ padding: "12px 10px", textAlign: "right", fontWeight: 700, color: "#0047AB" }}>
                      {formatMoney(manualAdjustment)}
                    </td>
                    <td></td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <div className="cash-bd-mobile-list" style={{ width: "100%" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", padding: "8px 0 10px", borderBottom: "1.5px solid #cbd5e1", marginBottom: "4px" }}>
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#64748b", textTransform: "uppercase", letterSpacing: "0.4px" }}>Total</span>
              <span style={{ fontSize: "1.2rem", fontWeight: 700, color: "#0047AB", fontVariantNumeric: "tabular-nums" }}>{formatMoney(finalDisplayTotal)}</span>
            </div>
            {isLoading ? (
              <div style={{ padding: "2.5rem 0", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-md, 14px)" }}>
                <Spinner size={28} color="#0047AB" />
                <p style={{ marginTop: "0.75rem", color: "#64748b", fontWeight: 500, fontSize: "var(--pma-text-md, 14px)" }}>Please wait - loading transactions...</p>
              </div>
            ) : listData.length === 0 ? (
              <div style={{ padding: "2rem 0", textAlign: "center", color: "#94a3b8", fontSize: "var(--pma-text-md, 14px)" }}>
                No transactions in this period
              </div>
            ) : (
              listData.map((item, idx) => {
                const primaryName = activeCategory === "cashDirCosts" ? (item.vendor || item.name || "") : formatClientNameDisplay(item.client);
                const jobDisplay = activeCategory === "cashDirCosts"
                  ? (item.jobLabel || (item.client ? `${item.client} – ${item.name || ""}` : (item.name || "")))
                  : (item.name || "");
                const detailDesc = activeCategory === "cashDirCosts" ? item.billDesc : item.desc;
                const slowStat = activeCategory !== "cashDirCosts" ? matchCustomerPaymentStat(statsByCustomer, normalizeEditableClientName(item.client)) : null;
                const isSlow = Boolean(
                  slowStat &&
                  slowStat.sampleCount >= 2 &&
                  ((slowStat.avgSlippageDays !== null && slowStat.avgSlippageDays >= 7) ||
                    (Number.isFinite(Number(item.daysToPay)) && slowStat.medianDaysToPay - Number(item.daysToPay) >= 7))
                );
                return (
                  <div key={`m-cf-${idx}`} style={{ padding: "11px 0", borderBottom: "1px solid #f1f5f9", display: "flex", flexDirection: "column", gap: "3px" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px" }}>
                      <span style={{ fontWeight: 700, color: "#111827", fontSize: "var(--pma-text-base, 13.5px)", lineHeight: 1.3, minWidth: 0 }}>{primaryName}</span>
                      <span style={{ fontWeight: 700, color: "#0047AB", fontSize: "var(--pma-text-base, 13.5px)", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", flexShrink: 0 }}>{formatMoney(item.amount)}</span>
                    </div>
                    {(jobDisplay || isSlow) && (
                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569" }}>
                        {jobDisplay && (
                          item.jobTarget && openJobModal ? (
                            <button type="button" onClick={(e) => { e.stopPropagation(); openJobModal(item.jobTarget); }} style={cfJobLinkBtnStyle}>
                              {jobDisplay}
                            </button>
                          ) : (
                            <span>{jobDisplay}</span>
                          )
                        )}
                        {isSlow && (
                          <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 600, color: "#92400e", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "9999px", padding: "1px 6px" }}>
                            Typically pays in {slowStat.medianDaysToPay}d
                          </span>
                        )}
                      </div>
                    )}
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap", fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginTop: "1px" }}>
                      <span style={{ minWidth: 0 }}>
                        {[DeepDiveEngine.formatShortDate(item.payDate), item.type && item.type !== "—" ? item.type : "", detailDesc].filter(Boolean).join(" · ")}
                      </span>
                      {item.status && item.status !== "—" ? renderStatusBadge(item.status, item.isPartPayment) : null}
                    </div>
                  </div>
                );
              })
            )}
            {activeAdjustmentItems.length > 0 ? (
              activeAdjustmentItems.map((adj) => (
                <div key={`m-tbl-adj-${adj.id}`} style={{ border: "1px dashed #cbd5e1", borderRadius: "8px", background: "#f8fafc", opacity: adj.supersededByRecon ? 0.68 : 1, marginTop: "8px", padding: "10px 12px", display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px", fontSize: "var(--pma-text-sm, 12.5px)" }}>
                  <span style={{ color: "#475569", minWidth: 0 }}>
                    <strong>{adj.title}</strong>
                    {adj.clientNote ? <span style={{ color: "#64748b" }}> — {adj.clientNote}</span> : null}
                  </span>
                  <span style={{ fontWeight: 700, color: adj.supersededByRecon ? "#94a3b8" : "#0047AB", textDecoration: adj.supersededByRecon ? "line-through" : "none", whiteSpace: "nowrap" }}>
                    {formatMoney(adj.amount)}
                  </span>
                </div>
              ))
            ) : Math.abs(manualAdjustment) > 2 && (
              <div style={{ border: "1px dashed #cbd5e1", borderRadius: "8px", background: "#f8fafc", marginTop: "8px", padding: "10px 12px", display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px", fontSize: "var(--pma-text-sm, 12.5px)" }}>
                <span style={{ color: "#64748b", fontStyle: "italic" }}>{manualAdjustmentLabel}</span>
                <span style={{ fontWeight: 700, color: "#0047AB", whiteSpace: "nowrap" }}>{formatMoney(manualAdjustment)}</span>
              </div>
            )}
          </div>
          </>
        ) : activeCategory === "cashOutgoings" ? (
          /* Outgoings Payments: Expandable category cards with full transaction tables matching PerformanceBreakdownView */
          <div style={{ maxWidth: "800px", width: "100%" }}>
            {/* Right-aligned Total Row */}
            <div
              style={{
                display: "flex",
                justifyContent: "flex-end",
                padding: "0 17px 10px 16px",
                borderBottom: "1px solid #f1f5f9",
                marginBottom: "12px",
              }}
            >
              <span style={{ fontSize: "1.25rem", fontWeight: 700, color: "#0047AB" }}>
                {formatMoney(finalDisplayTotal)}
              </span>
            </div>

            {isLoading ? (
              <div style={{ padding: "3rem 0", textAlign: "center", color: "#64748b" }}>
                <Spinner size={28} color="#0047AB" />
                <p style={{ marginTop: "0.75rem", color: "#64748b", fontWeight: 500, fontSize: "var(--pma-text-md, 14px)" }}>
                  Please wait - loading transactions...
                </p>
              </div>
            ) : listData.length === 0 ? (
              <div style={{ padding: "2.5rem 0", textAlign: "center", color: "#94a3b8", fontSize: "var(--pma-text-md, 14px)" }}>
                No other expenses recorded for this period.
              </div>
            ) : (
              listData.map((item, idx) => {
                const isAdjustment =
                  item.name === "Manual adjustment" ||
                  String(item.name || "").startsWith("Manual adjustment") ||
                  item.name === "Rounding adjustment";

                if (isAdjustment) {
                  return (
                    <div
                      key={idx}
                      style={{
                        border: "1px dashed #cbd5e1",
                        borderRadius: "8px",
                        background: "#f8fafc",
                        marginBottom: "8px",
                        padding: "10px 16px",
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        fontSize: "var(--pma-text-base, 13.3px)",
                      }}
                    >
                      <span style={{ color: "#64748b", fontStyle: "italic", fontSize: "var(--pma-text-sm, 12.3px)" }}>
                        {manualAdjustmentLabel || item.name}
                      </span>
                      <span style={{ fontWeight: 700, color: "#0047AB" }}>
                        {formatMoney(item.amount)}
                      </span>
                    </div>
                  );
                }

                const hasTxns = Array.isArray(item.transactions) && item.transactions.length > 0;
                const itemKey = `cf_cat_${idx}_${item.name}`;
                const isExpanded = Boolean(openAccordions[itemKey]);

                if (hasTxns) {
                  return (
                    <div
                      key={idx}
                      style={{
                        border: "1px solid #e2e8f0",
                        borderRadius: "8px",
                        background: "#ffffff",
                        marginBottom: "10px",
                        overflow: "hidden",
                        boxShadow: "0 1px 2px rgba(0, 0, 0, 0.03)",
                      }}
                    >
                      <div
                        onClick={() => toggleAccordion(itemKey)}
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          padding: "12px 16px",
                          background: isExpanded ? "#f1f5f9" : "#f8fafc",
                          cursor: "pointer",
                          fontWeight: 600,
                          color: "#0047AB",
                          fontSize: "var(--pma-text-md, 14px)",
                          userSelect: "none",
                          transition: "background 0.15s ease",
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                          <span
                            style={{
                              fontSize: "var(--pma-text-xs, 11px)",
                              transition: "transform 0.15s ease",
                              transform: isExpanded ? "rotate(0deg)" : "rotate(-90deg)",
                              display: "inline-block",
                            }}
                          >
                            ▼
                          </span>
                          <span style={{ color: "#0f172a", fontWeight: 700 }}>{item.name}</span>
                          <span
                            style={{
                              fontSize: "var(--pma-text-xs, 11px)",
                              padding: "2px 8px",
                              borderRadius: "10px",
                              background: "#e2e8f0",
                              color: "#475569",
                              fontWeight: 500,
                            }}
                          >
                            {item.transactions.length} txn{item.transactions.length === 1 ? "" : "s"}
                          </span>
                        </div>
                        <span style={{ fontWeight: 700, color: "#0047AB", whiteSpace: "nowrap" }}>
                          {formatMoney(item.amount)}
                        </span>
                      </div>

                      {isExpanded && (
                        <>
                        <div className="breakdown-scroll-wrapper cash-bd-desktop-table" style={{ borderTop: "1px solid #e2e8f0", background: "#ffffff", overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
                          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-sm, 12.5px)" }}>
                            <thead>
                              <tr style={{ background: "#f8fafc", color: "#64748b", borderBottom: "1px solid #e2e8f0", textAlign: "left" }}>
                                <th style={{ padding: "9px 16px", fontWeight: 600, width: "140px" }}>Date</th>
                                <th style={{ padding: "9px 16px", fontWeight: 600 }}>Supplier / description</th>
                                <th style={{ padding: "9px 16px", fontWeight: 600, width: "120px" }}>Reference</th>
                                <th style={{ padding: "9px 16px", fontWeight: 600, textAlign: "right", width: "95px" }}>Net</th>
                                <th style={{ padding: "9px 16px", fontWeight: 600, textAlign: "right", width: "80px" }}>VAT</th>
                                <th style={{ padding: "9px 16px", fontWeight: 600, textAlign: "right", width: "95px" }}>Gross</th>
                              </tr>
                            </thead>
                            <tbody>
                              {item.transactions.map((txn, tIdx) => {
                                const dateDisplay = txn.paidDate
                                  ? (txn.date && txn.date !== txn.paidDate ? `${txn.paidDate} (Inv: ${txn.date})` : txn.paidDate)
                                  : (txn.date || "—");

                                return (
                                  <tr
                                    key={tIdx}
                                    style={{
                                      borderBottom: tIdx === item.transactions.length - 1 ? "none" : "1px solid #f1f5f9",
                                      background: txn.isUnreconciled ? "#fffdf5" : "transparent",
                                      transition: "background 0.1s ease",
                                    }}
                                  >
                                    <td style={{ padding: "8px 16px", color: "#475569", whiteSpace: "nowrap", fontSize: "var(--pma-text-xs, 12px)" }}>
                                      {dateDisplay}
                                    </td>
                                    <td style={{ padding: "8px 16px", color: "#0f172a" }}>
                                      <div style={{ display: "flex", alignItems: "center", gap: "7px", flexWrap: "wrap" }}>
                                        <span style={{ fontWeight: 500 }}>{txn.supplier || "—"}</span>
                                        {txn.isUnreconciled && (
                                          <span
                                            style={{
                                              fontSize: "var(--pma-text-2xs, 10px)",
                                              padding: "1px 5px",
                                              borderRadius: "3px",
                                              background: "#fef3c7",
                                              color: "#92400e",
                                              border: "1px solid #fde68a",
                                              fontWeight: 600,
                                              lineHeight: "1.2",
                                            }}
                                            title="Unreconciled bank statement transaction"
                                          >
                                            Pending reconciliation
                                          </span>
                                        )}
                                      </div>
                                    </td>
                                    <td style={{ padding: "8px 16px", color: "#64748b", fontSize: "var(--pma-text-xs, 11.5px)", whiteSpace: "nowrap" }}>
                                      {txn.ref || "—"}
                                    </td>
                                    <td style={{ padding: "8px 16px", textAlign: "right", color: "#64748b", fontSize: "var(--pma-text-xs, 11.5px)", fontVariantNumeric: "tabular-nums" }}>
                                      {txn.net !== undefined ? formatMoney(txn.net) : "—"}
                                    </td>
                                    <td style={{ padding: "8px 16px", textAlign: "right", color: "#64748b", fontSize: "var(--pma-text-xs, 11.5px)", fontVariantNumeric: "tabular-nums" }}>
                                      {txn.vat ? formatMoney(txn.vat) : "—"}
                                    </td>
                                    <td style={{ padding: "8px 16px", textAlign: "right", fontWeight: 700, color: "#0047AB", fontVariantNumeric: "tabular-nums" }}>
                                      {formatMoney(txn.gross !== undefined ? txn.gross : txn.amount)}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                        <div className="cash-bd-mobile-list" style={{ borderTop: "1px solid #e2e8f0", background: "#ffffff" }}>
                          {item.transactions.map((txn, tIdx) => {
                            const dateDisplay = txn.paidDate
                              ? (txn.date && txn.date !== txn.paidDate ? `${txn.paidDate} (Inv: ${txn.date})` : txn.paidDate)
                              : (txn.date || "—");
                            return (
                              <div
                                key={`m-out-tx-${tIdx}`}
                                style={{
                                  padding: "10px 14px",
                                  borderBottom: tIdx === item.transactions.length - 1 ? "none" : "1px solid #f1f5f9",
                                  background: txn.isUnreconciled ? "#fffdf5" : "transparent",
                                  display: "flex",
                                  flexDirection: "column",
                                  gap: "3px",
                                }}
                              >
                                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px" }}>
                                  <span style={{ fontWeight: 600, color: "#0f172a", fontSize: "var(--pma-text-base, 13px)", lineHeight: 1.3, minWidth: 0, overflowWrap: "anywhere" }}>
                                    {txn.supplier || "—"}
                                  </span>
                                  <span style={{ fontWeight: 700, color: "#0047AB", fontSize: "var(--pma-text-base, 13px)", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", flexShrink: 0 }}>
                                    {formatMoney(txn.gross !== undefined ? txn.gross : txn.amount)}
                                  </span>
                                </div>
                                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: "8px", flexWrap: "wrap", fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                                  <span>{[dateDisplay, txn.ref && txn.ref !== "—" ? txn.ref : ""].filter(Boolean).join(" · ")}</span>
                                  {(txn.net !== undefined || txn.vat) && (
                                    <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                                      {[txn.net !== undefined ? `${formatMoney(txn.net)} ex` : "", txn.vat ? `${formatMoney(txn.vat)} VAT` : ""].filter(Boolean).join(" · ")}
                                    </span>
                                  )}
                                </div>
                                {txn.isUnreconciled && (
                                  <div style={{ marginTop: "2px" }}>
                                    <span style={{ display: "inline-block", fontSize: "var(--pma-text-2xs, 10px)", padding: "1px 6px", borderRadius: "999px", background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a", fontWeight: 600 }}>
                                      Pending reconciliation
                                    </span>
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                        </>
                      )}
                    </div>
                  );
                }

                // Card without transactions (forecast months / no txns)
                return (
                  <div
                    key={idx}
                    style={{
                      border: "1px solid #e2e8f0",
                      borderRadius: "8px",
                      background: "#ffffff",
                      marginBottom: "8px",
                      padding: "11px 16px",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      fontSize: "var(--pma-text-base, 13.5px)",
                      boxShadow: "0 1px 2px rgba(0, 0, 0, 0.02)",
                    }}
                  >
                    <span style={{ color: "#0f172a", fontWeight: 600 }}>{item.name}</span>
                    <span style={{ fontWeight: 700, color: "#0047AB" }}>{formatMoney(item.amount)}</span>
                  </div>
                );
              })
            )}

            {/* Itemized adjustments or legacy fallback row */}
            {activeAdjustmentItems.length > 0 ? (
              activeAdjustmentItems.map((adj) => (
                <div
                  key={adj.id}
                  style={{
                    border: "1px dashed #cbd5e1",
                    borderRadius: "8px",
                    background: "#f8fafc",
                    opacity: adj.supersededByRecon ? 0.68 : 1,
                    marginBottom: "8px",
                    padding: "10px 16px",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    fontSize: "var(--pma-text-base, 13.3px)",
                  }}
                >
                  <span style={{ color: "#475569", fontSize: "var(--pma-text-sm, 12.3px)" }}>
                    <strong>{adj.title}</strong>
                    {(adj.sourceKind === "recon_override" || adj.sourceKind === "recon_carryover") && (
                      <span
                        style={{
                          marginLeft: "6px",
                          padding: "1px 6px",
                          borderRadius: "999px",
                          background: adj.sourceKind === "recon_override" ? "#dcfce7" : "#ede9fe",
                          color: adj.sourceKind === "recon_override" ? "#166534" : "#5b21b6",
                          fontSize: "var(--pma-text-2xs, 10px)",
                          fontWeight: 600,
                        }}
                      >
                        {adj.sourceKind === "recon_override" ? "Bank reconciled" : "Recon carry-over"}
                      </span>
                    )}
                    {adj.supersededByRecon && (
                      <span
                        style={{
                          marginLeft: "6px",
                          padding: "1px 6px",
                          borderRadius: "999px",
                          background: "#fef3c7",
                          color: "#92400e",
                          fontSize: "var(--pma-text-2xs, 10px)",
                          fontWeight: 600,
                        }}
                      >
                        Superseded by reconciliation
                      </span>
                    )}
                    {adj.clientNote ? <span style={{ color: "#64748b" }}> — {adj.clientNote}</span> : null}
                  </span>
                  <span
                    style={{
                      fontWeight: 700,
                      color: adj.supersededByRecon ? "#94a3b8" : "#0047AB",
                      textDecoration: adj.supersededByRecon ? "line-through" : "none",
                    }}
                  >
                    {formatMoney(adj.amount)}
                  </span>
                </div>
              ))
            ) : Math.abs(manualAdjustment) > 2 && !listData.some(i => (i.name || "").toLowerCase().includes("adjustment")) && (
              <div
                style={{
                  border: "1px dashed #cbd5e1",
                  borderRadius: "8px",
                  background: "#f8fafc",
                  marginBottom: "8px",
                  padding: "10px 16px",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  fontSize: "var(--pma-text-base, 13.3px)",
                }}
              >
                <span style={{ color: "#64748b", fontStyle: "italic", fontSize: "var(--pma-text-sm, 12.3px)" }}>
                  {manualAdjustmentLabel}
                </span>
                <span style={{ fontWeight: 700, color: "#0047AB" }}>
                  {formatMoney(manualAdjustment)}
                </span>
              </div>
            )}
          </div>
        ) : (
          /* 3. Simple List (Salaries, Contractors, Outgoings, Taxes) matching original buildSimpleListHtml */
          <div className="breakdown-scroll-wrapper" style={{ width: "100%", maxWidth: "100%", overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
            <table className="cash-simple-list-table" style={{ width: "100%", minWidth: "320px", borderCollapse: "collapse", fontSize: "14px" }}>
              <thead>
                <tr>
                  <th style={{ padding: "10px 48px 10px 0", borderBottom: "1px solid #e5e7eb", textAlign: "left" }}></th>
                  <th style={{ padding: "10px 0", borderBottom: "1px solid #e5e7eb", textAlign: "right", fontSize: "1.2rem", fontWeight: 700, color: "#0047AB", whiteSpace: "nowrap" }}>
                    {formatMoney(finalDisplayTotal)}
                  </th>
                </tr>
              </thead>
              <tbody>
                {isLoading ? (
                  <tr>
                    <td colSpan={2} style={{ padding: "3rem 0", textAlign: "center", color: "#64748b", fontSize: "14px" }}>
                      <Spinner size={28} color="#0047AB" />
                      <p style={{ marginTop: "0.75rem", color: "#64748b", fontWeight: 500, fontSize: "var(--pma-text-md, 14px)" }}>
                        Please wait - loading transactions...
                      </p>
                    </td>
                  </tr>
                ) : listData.length === 0 && activeAdjustmentItems.length === 0 && Math.abs(manualAdjustment) <= 2 ? (
                  <tr>
                    <td colSpan={2} style={{ padding: "2.5rem 0", textAlign: "center", color: "#94a3b8", fontSize: "14px" }}>
                      No transactions in this period.
                    </td>
                  </tr>
                ) : (
                  listData.map((item, idx) => (
                    <tr key={idx} style={{ borderBottom: "1px solid #f1f5f9" }}>
                      <td style={{ padding: "12px 48px 12px 0", fontSize: "15px", fontWeight: 500, color: "#111827", textAlign: "left" }}>
                        <div>{item.name || item.client}</div>
                        {item.subLabel && (
                          <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b", fontWeight: 400, marginTop: "2px" }}>
                            {item.jobTarget && openJobModal ? (
                              <>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openJobModal(item.jobTarget);
                                  }}
                                  title="Open job details"
                                  style={cfJobLinkBtnStyle}
                                >
                                  {item.jobLabel || item.subLabel}
                                </button>
                                {item.jobLabel && item.subLabelTail ? ` • ${item.subLabelTail}` : ""}
                              </>
                            ) : (
                              item.subLabel
                            )}
                          </div>
                        )}
                      </td>
                      <td style={{ padding: "12px 0", fontSize: "15px", fontWeight: 700, color: "#0047AB", textAlign: "right", whiteSpace: "nowrap" }}>
                        {formatMoney(item.amount)}
                      </td>
                    </tr>
                  ))
                )}
                {activeAdjustmentItems.length > 0 ? (
                  activeAdjustmentItems.map((adj) => (
                    <tr key={`sl-adj-${adj.id}`} style={{ borderTop: "1px dashed #e2e8f0", background: "#fafafa", opacity: adj.supersededByRecon ? 0.68 : 1 }}>
                      <td style={{ padding: "12px 48px 12px 0", fontSize: "14px", color: "#475569", textAlign: "left" }}>
                        <strong>{adj.title}</strong>
                        {adj.clientNote ? <span style={{ color: "#64748b" }}> — {adj.clientNote}</span> : null}
                      </td>
                      <td style={{ padding: "12px 0", fontSize: "15px", fontWeight: 700, color: adj.supersededByRecon ? "#94a3b8" : "#0047AB", textDecoration: adj.supersededByRecon ? "line-through" : "none", textAlign: "right", whiteSpace: "nowrap" }}>
                        {formatMoney(adj.amount)}
                      </td>
                    </tr>
                  ))
                ) : Math.abs(manualAdjustment) > 2 && (
                  <tr style={{ borderTop: "1px dashed #e2e8f0", background: "#fafafa" }}>
                    <td style={{ padding: "12px 48px 12px 0", fontSize: "14px", color: "#64748b", fontStyle: "italic", textAlign: "left" }}>
                      {manualAdjustmentLabel}
                    </td>
                    <td style={{ padding: "12px 0", fontSize: "15px", fontWeight: 700, color: "#0047AB", textAlign: "right", whiteSpace: "nowrap" }}>
                      {formatMoney(manualAdjustment)}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <style jsx>{`
        .cash-bd-mobile-list {
          display: none;
        }
        @media (max-width: 768px) {
          .cash-bd-desktop-table {
            display: none !important;
          }
          .cash-bd-mobile-list {
            display: flex !important;
            flex-direction: column;
          }
        }
        @media (max-width: 640px) {
          .portal-title-row h1 {
            font-size: 1.25rem !important;
            line-height: 1.25 !important;
          }
          .breakdown-header-bar {
            gap: 0.5rem !important;
          }
          .breakdown-controls-row {
            display: grid !important;
            grid-template-columns: minmax(0, 1.55fr) minmax(0, 1fr);
            gap: 8px !important;
          }
          .breakdown-select {
            width: 100%;
            min-width: 0;
            max-width: 100%;
            box-sizing: border-box;
            padding: 0.45rem 0.6rem !important;
            font-size: 0.85rem !important;
          }
          .cash-simple-list-table th:first-child,
          .cash-simple-list-table td:first-child {
            padding-right: 16px !important;
          }
        }
      `}</style>
    </div>
  );
}

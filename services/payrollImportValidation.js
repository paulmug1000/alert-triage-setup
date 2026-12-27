/**
 * Shared normalization, extraction parsing, reconciliation, and anomaly detection
 * for PMA payroll document imports (both relational direct and legacy paths).
 */

const COLUMNS_SUMMARY_TO_CATEGORY = Object.freeze({
  salary: "grossPay",
  eeNic: "eeNic",
  erNic: "erNic",
  studLoan: "studLoan",
  erPension: "erPension",
  eePension: "eePension",
  paye: "paye",
});

const CATEGORY_LABELS = Object.freeze({
  grossPay: "Salary",
  eeNic: "Employee NICs",
  erNic: "Employer NICs",
  studLoan: "Student loan",
  eePension: "Employee pension",
  erPension: "Employer pension",
  paye: "PAYE",
});

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function fmtMoney(n) {
  const num = Number(n) || 0;
  const sign = num < 0 ? "-" : "";
  return `${sign}£${Math.abs(num).toLocaleString("en-GB", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function parsePayrollNumber(val) {
  if (val === null || val === undefined || val === "" || val === "-") return 0;
  if (typeof val === "number") return Number.isNaN(val) ? 0 : val;
  const clean = String(val).replace(/[£$, ]/g, "").trim();
  if (clean === "" || clean === "-") return 0;
  const parsed = parseFloat(clean);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function parseOptionalPayrollNumber(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  const trimmed = String(val).trim();
  if (!trimmed || trimmed === "-") return null;
  if (/^(null|n\/a|na|none)$/i.test(trimmed)) return null;
  const clean = trimmed.replace(/[£$, ]/g, "").trim();
  if (!clean || clean === "-") return null;
  const parsed = parseFloat(clean);
  return Number.isFinite(parsed) ? parsed : null;
}

export function normalizePayrollEmployee(emp) {
  if (!emp || typeof emp !== "object") return {};
  const grossPay = parsePayrollNumber(
    emp.grossPay ??
      emp.grossEarnings ??
      emp.gross_earnings ??
      emp.gross ??
      emp.totalEarnings ??
      emp.total_earnings ??
      emp.basicPay ??
      emp.salary
  );
  const eeNic = parsePayrollNumber(
    emp.eeNic ?? emp.eeNics ?? emp.ee_nic ?? emp.ee_nics ?? emp.employeeNic ?? emp.employee_nic ?? emp.nicEe
  );

  let erNic = 0;
  if (emp.erNic !== undefined && emp.erNic !== null) {
    erNic = parsePayrollNumber(emp.erNic);
  } else if (
    emp.erNicClass1 !== undefined ||
    emp.erNic_class1 !== undefined ||
    emp.er_nic_class_1 !== undefined ||
    emp["er nic - class 1"] !== undefined ||
    emp["er nic - class 1a"] !== undefined ||
    emp.erNicClass1a !== undefined ||
    emp.erNicClass1A !== undefined
  ) {
    const c1 = parsePayrollNumber(
      emp.erNicClass1 ?? emp.erNic_class1 ?? emp.er_nic_class_1 ?? emp["er nic - class 1"]
    );
    const c1a = parsePayrollNumber(
      emp.erNicClass1a ?? emp.erNicClass1A ?? emp.erNic_class1a ?? emp.er_nic_class_1a ?? emp["er nic - class 1a"]
    );
    erNic = c1 + c1a;
  } else {
    erNic = parsePayrollNumber(
      emp.erNics ?? emp.er_nic ?? emp.er_nics ?? emp.employerNic ?? emp.employer_nic ?? emp.nicEr
    );
  }

  const studLoan = parsePayrollNumber(
    emp.studLoan ?? emp.studentLoan ?? emp.studentLoans ?? emp.stud_loan ?? emp.student_loans ?? emp.postgradLoan
  );
  const eePension = parsePayrollNumber(
    emp.eePension ?? emp.ee_pension ?? emp.employeePension ?? emp.employee_pension ?? emp.pensionEe
  );
  const erPension = parsePayrollNumber(
    emp.erPension ?? emp.er_pension ?? emp.employerPension ?? emp.employer_pension ?? emp.pensionEr
  );
  const paye = parsePayrollNumber(emp.paye ?? emp.tax ?? emp.incomeTax ?? emp.income_tax);

  const takeHomePay = parseOptionalPayrollNumber(
    emp.takeHomePay ??
      emp.take_home_pay ??
      emp.netPay ??
      emp.net_pay ??
      emp.netSalary ??
      emp.net_salary ??
      emp.takeHome ??
      emp.take_home
  );
  const afterTaxDeductions = parseOptionalPayrollNumber(
    emp.afterTaxDeductions ??
      emp.after_tax_deductions ??
      emp.netDeductions ??
      emp.net_deductions ??
      emp.otherAfterTaxDeductions
  );
  const nonTaxableAdditions = parseOptionalPayrollNumber(
    emp.nonTaxableAdditions ??
      emp.non_taxable_additions ??
      emp.netAdditions ??
      emp.net_additions
  );

  return {
    ...emp,
    grossPay,
    eeNic,
    erNic,
    studLoan,
    eePension,
    erPension,
    paye,
    takeHomePay,
    afterTaxDeductions,
    nonTaxableAdditions,
  };
}

/**
 * Extract a JSON object from model output even if reasoning text with braces precedes a fenced block.
 */
export function extractJsonObjectFromModelText(rawText) {
  const text = String(rawText || "");
  if (!text.trim()) throw new Error("AI generated malformed JSON");

  const fencedMatches = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fencedMatches.length - 1; i >= 0; i--) {
    const candidate = String(fencedMatches[i]?.[1] || "").trim();
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch (_) {
      const firstBrace = candidate.indexOf("{");
      const lastBrace = candidate.lastIndexOf("}");
      if (firstBrace !== -1 && lastBrace > firstBrace) {
        try {
          const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
        } catch (_inner) { }
      }
    }
  }

  const cleanText = text.replace(/```json/gi, "").replace(/```/g, "").trim();
  const firstBrace = cleanText.indexOf("{");
  const lastBrace = cleanText.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(cleanText.slice(firstBrace, lastBrace + 1));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch (_) { }

    // Walk backward from lastBrace balancing braces outside string literals
    // in case prose reasoning before the JSON contains an unmatched `{` or `}`.
    let depth = 0;
    let inString = false;
    let backslashRun = 0;
    for (let i = lastBrace; i >= 0; i--) {
      const ch = cleanText[i];
      if (inString) {
        if (ch === '"' && cleanText[i - 1] !== "\\") {
          inString = false;
        } else if (ch === '"') {
          let bs = 0;
          for (let j = i - 1; j >= 0 && cleanText[j] === "\\"; j--) bs++;
          if (bs % 2 === 0) inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
        backslashRun = 0;
        continue;
      }
      void backslashRun;
      if (ch === "}") {
        depth++;
      } else if (ch === "{") {
        depth--;
        if (depth === 0) {
          try {
            const parsed = JSON.parse(cleanText.slice(i, lastBrace + 1));
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
          } catch (_sliceErr) { }
        }
      }
    }
  }

  throw new Error("AI generated malformed JSON");
}

export function computePreviousYearMonthKey(ymKey) {
  const m = String(ymKey || "").trim().match(/^(\d{4})-(\d{2})$/);
  if (!m) return null;
  let year = Number(m[1]);
  let month = Number(m[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) return null;
  month -= 1;
  if (month === 0) {
    month = 12;
    year -= 1;
  }
  return `${year}-${String(month).padStart(2, "0")}`;
}

function checkNetPayFormula({ grossPay, paye, eeNic, studLoan, eePension, takeHomePay, nonTaxableAdditions }) {
  const calculatedNetPay = round2(
    (Number(grossPay) || 0) -
      (Number(paye) || 0) -
      (Number(eeNic) || 0) -
      (Number(studLoan) || 0) -
      (Number(eePension) || 0)
  );
  if (takeHomePay === null || takeHomePay === undefined) {
    return {
      calculatedNetPay,
      takeHomePay: null,
      netPayDiff: null,
      netPayReconciled: null,
      explainedByNonTaxableAdditions: false,
    };
  }
  const netPayDiff = round2(calculatedNetPay - takeHomePay);
  const absDiff = Math.abs(netPayDiff);
  const hasAdditions = nonTaxableAdditions !== null && nonTaxableAdditions !== undefined && Math.abs(nonTaxableAdditions) > 0.005;
  const explainedByNonTaxableAdditions =
    absDiff > 0 &&
    hasAdditions &&
    Math.abs(round2(calculatedNetPay + Number(nonTaxableAdditions) - takeHomePay)) <= 1.0;

  return {
    calculatedNetPay,
    takeHomePay: round2(takeHomePay),
    netPayDiff,
    netPayReconciled: absDiff <= 1.0 || explainedByNonTaxableAdditions,
    explainedByNonTaxableAdditions,
  };
}

/**
 * Lightweight pre-write check run right after AI extraction to detect net-pay or
 * document-totals discrepancies so image/PDF imports can run one verification pass.
 */
export function evaluatePayrollPreWriteChecks(extractedData, { tolerance = 1.0 } = {}) {
  const issues = [];
  const summaryLines = [];
  const rawEmployees = Array.isArray(extractedData?.employees) ? extractedData.employees : [];

  const extractedSums = {
    grossPay: 0,
    eeNic: 0,
    erNic: 0,
    studLoan: 0,
    eePension: 0,
    erPension: 0,
    paye: 0,
  };

  let employeeNetPayMismatchCount = 0;

  for (const rawEmp of rawEmployees) {
    const emp = normalizePayrollEmployee(rawEmp);
    extractedSums.grossPay += emp.grossPay;
    extractedSums.eeNic += emp.eeNic;
    extractedSums.erNic += emp.erNic;
    extractedSums.studLoan += emp.studLoan;
    extractedSums.eePension += emp.eePension;
    extractedSums.erPension += emp.erPension;
    extractedSums.paye += emp.paye;

    if (emp.takeHomePay !== null && emp.takeHomePay !== undefined) {
      const check = checkNetPayFormula(emp);
      if (Math.abs(check.netPayDiff) > tolerance && !check.explainedByNonTaxableAdditions) {
        employeeNetPayMismatchCount++;
        const name = emp.mappedName && emp.mappedName !== "NEW_STARTER"
          ? emp.mappedName
          : (emp.originalName || "Employee");
        const sign = check.netPayDiff > 0 ? "+" : "";
        issues.push({
          code: "net_pay_mismatch",
          severity: "blocking",
          employeeName: name,
          calculatedNetPay: check.calculatedNetPay,
          takeHomePay: check.takeHomePay,
          diff: check.netPayDiff,
        });
        summaryLines.push(
          `${name}: Gross ${emp.grossPay.toFixed(2)} - PAYE ${emp.paye.toFixed(2)} - Ee NIC ${emp.eeNic.toFixed(2)} - Student Loan ${emp.studLoan.toFixed(2)} - Ee Pension ${emp.eePension.toFixed(2)} = ${check.calculatedNetPay.toFixed(2)} vs Take-home pay ${check.takeHomePay.toFixed(2)} (diff ${sign}${check.netPayDiff.toFixed(2)}; Er Pension ${emp.erPension.toFixed(2)})`
        );
      }
    }
  }

  if (extractedData?.totalsSource === "document" && extractedData?.totals) {
    const docTotals = normalizePayrollEmployee(extractedData.totals);
    const categories = ["grossPay", "eeNic", "erNic", "studLoan", "eePension", "erPension", "paye"];
    for (const cat of categories) {
      const docVal = round2(docTotals[cat]);
      const sumVal = round2(extractedSums[cat]);
      const diff = round2(sumVal - docVal);
      if (Math.abs(diff) > tolerance) {
        issues.push({
          code: "document_totals_mismatch",
          severity: "blocking",
          category: cat,
          documentTotal: docVal,
          extractedTotal: sumVal,
          diff,
        });
        summaryLines.push(
          `Totals ${CATEGORY_LABELS[cat] || cat}: sum of extracted employees ${sumVal.toFixed(2)} vs document total ${docVal.toFixed(2)} (diff ${diff > 0 ? "+" : ""}${diff.toFixed(2)})`
        );
      }
    }

    if (docTotals.takeHomePay !== null && docTotals.takeHomePay !== undefined && employeeNetPayMismatchCount === 0) {
      const totCheck = checkNetPayFormula(docTotals);
      if (Math.abs(totCheck.netPayDiff) > tolerance && !totCheck.explainedByNonTaxableAdditions) {
        issues.push({
          code: "net_pay_mismatch",
          severity: "blocking",
          employeeName: "Document totals",
          calculatedNetPay: totCheck.calculatedNetPay,
          takeHomePay: totCheck.takeHomePay,
          diff: totCheck.netPayDiff,
        });
        summaryLines.push(
          `Totals net pay: calculated ${totCheck.calculatedNetPay.toFixed(2)} vs document Take-home pay ${totCheck.takeHomePay.toFixed(2)} (diff ${totCheck.netPayDiff > 0 ? "+" : ""}${totCheck.netPayDiff.toFixed(2)})`
        );
      }
    }
  }

  const blockingCount = issues.filter((i) => i.severity === "blocking").length;
  return { issues, blockingCount, summaryLines };
}

function lookupPriorEmployeeData(priorMonthByEmployee, emp) {
  if (!priorMonthByEmployee) return null;
  if (priorMonthByEmployee instanceof Map) {
    if (emp.employeeUuid && priorMonthByEmployee.has(emp.employeeUuid)) {
      return priorMonthByEmployee.get(emp.employeeUuid);
    }
    const lower = String(emp.name || emp.mappedName || "").trim().toLowerCase();
    if (lower && priorMonthByEmployee.has(lower)) {
      return priorMonthByEmployee.get(lower);
    }
    return null;
  }
  if (typeof priorMonthByEmployee === "object") {
    if (emp.employeeUuid && Object.prototype.hasOwnProperty.call(priorMonthByEmployee, emp.employeeUuid)) {
      return priorMonthByEmployee[emp.employeeUuid];
    }
    const lower = String(emp.name || emp.mappedName || "").trim().toLowerCase();
    if (lower && Object.prototype.hasOwnProperty.call(priorMonthByEmployee, lower)) {
      return priorMonthByEmployee[lower];
    }
  }
  return null;
}

/**
 * Post-write reconciliation and anomaly detection shared by relational and legacy writers.
 */
export function buildPayrollValidationReport({
  extractedData,
  importedEmployees = [],
  columnsSummary = [],
  totalsCheck = [],
  totalsSource = "calculated",
  priorMonthByEmployee = null,
  imageMeta = null,
  isAdmin = true,
  tolerance = 1.0,
}) {
  void isAdmin;
  const rawEmployees = Array.isArray(extractedData?.employees) ? extractedData.employees : [];
  const normalizedRawEmployees = rawEmployees.map(normalizePayrollEmployee);

  // Sum all extracted employees (including unmatched/new starters) to distinguish
  // extraction errors from unmapped-employee differences in document totals.
  const allExtractedSums = {
    grossPay: 0,
    eeNic: 0,
    erNic: 0,
    studLoan: 0,
    eePension: 0,
    erPension: 0,
    paye: 0,
  };
  const rawEmpByName = new Map();
  for (const rEmp of normalizedRawEmployees) {
    allExtractedSums.grossPay += rEmp.grossPay;
    allExtractedSums.eeNic += rEmp.eeNic;
    allExtractedSums.erNic += rEmp.erNic;
    allExtractedSums.studLoan += rEmp.studLoan;
    allExtractedSums.eePension += rEmp.eePension;
    allExtractedSums.erPension += rEmp.erPension;
    allExtractedSums.paye += rEmp.paye;
    const k1 = String(rEmp.mappedName || "").trim().toLowerCase();
    const k2 = String(rEmp.originalName || "").trim().toLowerCase();
    if (k1 && !rawEmpByName.has(k1)) rawEmpByName.set(k1, rEmp);
    if (k2 && !rawEmpByName.has(k2)) rawEmpByName.set(k2, rEmp);
  }

  const isDocTotals = totalsSource === "document";
  const totalsCheckByCat = new Map((totalsCheck || []).map((tc) => [tc.category, tc]));

  const enrichedColumnsSummary = (columnsSummary || []).map((col) => {
    const cat = COLUMNS_SUMMARY_TO_CATEGORY[col.key];
    const tc = cat ? totalsCheckByCat.get(cat) : null;
    if (!isDocTotals || !tc) return { ...col };
    const documentTotal = round2(tc.documentTotal);
    const documentDiff = round2((Number(col.importedTotal) || 0) - documentTotal);
    const documentReconciled = Math.abs(documentDiff) <= tolerance;
    return {
      ...col,
      documentTotal,
      documentDiff,
      documentReconciled,
    };
  });

  const validationWarnings = [];
  const netPayChecks = [];
  const employeesWithNetPayMismatch = new Set();
  const employeesWithContinuityDrop = new Set();

  const enrichedImportedEmployees = (importedEmployees || []).map((impEmp, idx) => {
    const fallbackRaw =
      normalizedRawEmployees[idx] ||
      rawEmpByName.get(String(impEmp.name || "").trim().toLowerCase()) ||
      {};
    const takeHomePay =
      impEmp.takeHomePay !== undefined ? parseOptionalPayrollNumber(impEmp.takeHomePay) : (fallbackRaw.takeHomePay ?? null);
    const afterTaxDeductions =
      impEmp.afterTaxDeductions !== undefined
        ? parseOptionalPayrollNumber(impEmp.afterTaxDeductions)
        : (fallbackRaw.afterTaxDeductions ?? null);
    const nonTaxableAdditions =
      impEmp.nonTaxableAdditions !== undefined
        ? parseOptionalPayrollNumber(impEmp.nonTaxableAdditions)
        : (fallbackRaw.nonTaxableAdditions ?? null);

    const netCheck = checkNetPayFormula({
      grossPay: impEmp.salary,
      paye: impEmp.paye,
      eeNic: impEmp.eeNic,
      studLoan: impEmp.studLoan,
      eePension: impEmp.eePension,
      takeHomePay,
      nonTaxableAdditions,
    });

    if (takeHomePay !== null) {
      netPayChecks.push({
        employeeName: impEmp.name,
        status: impEmp.status,
        calculatedNetPay: netCheck.calculatedNetPay,
        takeHomePay: netCheck.takeHomePay,
        diff: netCheck.netPayDiff,
        reconciled: netCheck.netPayReconciled,
      });

      const absDiff = Math.abs(netCheck.netPayDiff);
      if (absDiff > tolerance && netCheck.explainedByNonTaxableAdditions) {
        validationWarnings.push({
          code: "non_taxable_additions_present",
          severity: "advisory",
          employeeName: impEmp.name,
          message: `${impEmp.name}: document take-home pay (${fmtMoney(netCheck.takeHomePay)}) includes ${fmtMoney(nonTaxableAdditions)} in non-taxable additions compared with ${fmtMoney(netCheck.calculatedNetPay)} calculated net pay.`,
        });
      } else if (absDiff > tolerance) {
        employeesWithNetPayMismatch.add(String(impEmp.name || "").trim().toLowerCase());
        let message;
        if ((Number(impEmp.eePension) || 0) === 0 && (Number(impEmp.erPension) || 0) > 0.01) {
          message = `${impEmp.name}: calculated net pay (${fmtMoney(netCheck.calculatedNetPay)}) differs from document take-home pay (${fmtMoney(netCheck.takeHomePay)}) by ${fmtMoney(absDiff)}. Employer pension is ${fmtMoney(impEmp.erPension)} while employee pension imported as £0.00 — check whether employee pension was missed.`;
        } else if (afterTaxDeductions !== null && afterTaxDeductions > 0.01) {
          message = `${impEmp.name}: calculated net pay (${fmtMoney(netCheck.calculatedNetPay)}) differs from document take-home pay (${fmtMoney(netCheck.takeHomePay)}) by ${fmtMoney(absDiff)}. Document shows ${fmtMoney(afterTaxDeductions)} in after-tax deductions — verify whether this is employee pension or another post-tax deduction.`;
        } else {
          message = `${impEmp.name}: calculated net pay (${fmtMoney(netCheck.calculatedNetPay)}) differs from document take-home pay (${fmtMoney(netCheck.takeHomePay)}) by ${fmtMoney(absDiff)}. Verify the imported deductions against the source payroll report.`;
        }
        validationWarnings.push({
          code: "net_pay_mismatch",
          severity: "blocking",
          employeeName: impEmp.name,
          calculatedNetPay: netCheck.calculatedNetPay,
          takeHomePay: netCheck.takeHomePay,
          diff: netCheck.netPayDiff,
          message,
        });
      }
    }

    // Prior-month pension continuity check for matched written employees
    if (impEmp.written) {
      const prev = lookupPriorEmployeeData(priorMonthByEmployee, impEmp);
      const prevEePension = Number(prev?.eePension) || 0;
      const eePen = Number(impEmp.eePension) || 0;
      const erPen = Number(impEmp.erPension) || 0;
      const empLower = String(impEmp.name || "").trim().toLowerCase();

      if (prevEePension > 0.01 && eePen === 0 && erPen > 0.01) {
        employeesWithContinuityDrop.add(empLower);
        validationWarnings.push({
          code: "pension_continuity_drop",
          severity: "blocking",
          employeeName: impEmp.name,
          previousEePension: round2(prevEePension),
          erPension: round2(erPen),
          message: `${impEmp.name}: employee pension dropped from ${fmtMoney(prevEePension)} last month to £0.00 while employer pension is ${fmtMoney(erPen)}. Verify whether employee pension was missed or the scheme changed to salary sacrifice.`,
        });
      } else if (erPen > 0.01 && eePen === 0 && !employeesWithNetPayMismatch.has(empLower)) {
        validationWarnings.push({
          code: "er_without_ee_pension",
          severity: "advisory",
          employeeName: impEmp.name,
          erPension: round2(erPen),
          message: `${impEmp.name}: employer pension is ${fmtMoney(erPen)} with £0.00 employee pension. This is expected for salary sacrifice or employer-only schemes; otherwise please verify.`,
        });
      }

      const prevGross = Number(prev?.grossPay ?? prev?.salary) || 0;
      const curGross = Number(impEmp.salary) || 0;
      if (prevGross >= 500 && curGross > 0 && (curGross >= prevGross * 3 || curGross <= prevGross * 0.25)) {
        validationWarnings.push({
          code: "gross_pay_continuity_spike",
          severity: "advisory",
          employeeName: impEmp.name,
          previousGrossPay: round2(prevGross),
          importedGrossPay: round2(curGross),
          message: `${impEmp.name}: gross pay changed sharply from ${fmtMoney(prevGross)} last month to ${fmtMoney(curGross)}. Please verify there was no decimal shift or misread amount.`,
        });
      }
    }

    return {
      ...impEmp,
      calculatedNetPay: netCheck.calculatedNetPay,
      takeHomePay: netCheck.takeHomePay,
      netPayDiff: netCheck.netPayDiff,
      netPayReconciled: netCheck.netPayReconciled,
      afterTaxDeductions: afterTaxDeductions !== null ? round2(afterTaxDeductions) : null,
      nonTaxableAdditions: nonTaxableAdditions !== null ? round2(nonTaxableAdditions) : null,
    };
  });

  // Document totals net-pay fallback check when no individual row already raised one
  if (isDocTotals && extractedData?.totals) {
    const docTotals = normalizePayrollEmployee(extractedData.totals);
    if (docTotals.takeHomePay !== null && employeesWithNetPayMismatch.size === 0) {
      const totNetCheck = checkNetPayFormula(docTotals);
      if (Math.abs(totNetCheck.netPayDiff) > tolerance && !totNetCheck.explainedByNonTaxableAdditions) {
        validationWarnings.push({
          code: "net_pay_mismatch",
          severity: "blocking",
          employeeName: "Document totals",
          calculatedNetPay: totNetCheck.calculatedNetPay,
          takeHomePay: totNetCheck.takeHomePay,
          diff: totNetCheck.netPayDiff,
          message: `Document totals: calculated net pay (${fmtMoney(totNetCheck.calculatedNetPay)}) differs from document take-home pay (${fmtMoney(totNetCheck.takeHomePay)}) by ${fmtMoney(Math.abs(totNetCheck.netPayDiff))}. Verify all extracted deductions before completing.`,
        });
      }
    }

    const unmappedCount = (importedEmployees || []).filter((e) => !e.written).length;
    for (const tc of totalsCheck || []) {
      if (!tc.reconciled) {
        const label = CATEGORY_LABELS[tc.category] || tc.category;
        const rawSum = round2(allExtractedSums[tc.category]);
        const extractionMatchesDoc = Math.abs(rawSum - (Number(tc.documentTotal) || 0)) <= tolerance;
        const message =
          unmappedCount > 0 && extractionMatchesDoc
            ? `${label}: imported total (${fmtMoney(tc.writtenTotal)}) differs from document total (${fmtMoney(tc.documentTotal)}) by ${fmtMoney(tc.diff)} because ${unmappedCount} employee${unmappedCount !== 1 ? "s were" : " was"} not matched.`
            : `${label}: imported total (${fmtMoney(tc.writtenTotal)}) differs from document total (${fmtMoney(tc.documentTotal)}) by ${fmtMoney(tc.diff)}. Verify the extracted figures against the payroll report.`;
        validationWarnings.push({
          code: "document_totals_mismatch",
          severity: "blocking",
          category: tc.category,
          message,
        });
      }
    }
  }

  // Prior-month missing employee continuity check (advisory only)
  if (priorMonthByEmployee) {
    const presentIds = new Set();
    const presentNames = new Set();
    for (const imp of importedEmployees || []) {
      if (imp?.employeeUuid) presentIds.add(String(imp.employeeUuid));
      const n = String(imp?.name || imp?.mappedName || "").trim().toLowerCase();
      if (n) presentNames.add(n);
    }
    for (const raw of normalizedRawEmployees) {
      const n1 = String(raw?.mappedName || "").trim().toLowerCase();
      const n2 = String(raw?.originalName || "").trim().toLowerCase();
      if (n1) presentNames.add(n1);
      if (n2) presentNames.add(n2);
    }

    const priorEntries =
      priorMonthByEmployee instanceof Map
        ? [...priorMonthByEmployee.entries()]
        : typeof priorMonthByEmployee === "object"
          ? Object.entries(priorMonthByEmployee)
          : [];
    const seenMissingKeys = new Set();
    for (const [key, val] of priorEntries) {
      if (!val || typeof val !== "object") continue;
      if (val.endDate || val.isLeaver) continue;
      const prevGross = Number(val.grossPay ?? val.salary) || 0;
      if (!(prevGross > 0.01)) continue;
      const keyStr = String(key || "").trim();
      const keyLower = keyStr.toLowerCase();
      const valName = String(val.name || val.employeeName || keyStr).trim();
      const valNameLower = valName.toLowerCase();
      if (
        presentIds.has(keyStr) ||
        (val.employeeUuid && presentIds.has(String(val.employeeUuid))) ||
        presentNames.has(keyLower) ||
        (valNameLower && presentNames.has(valNameLower))
      ) {
        continue;
      }
      const dedupeKey = valNameLower || keyLower;
      if (!dedupeKey || seenMissingKeys.has(dedupeKey)) continue;
      seenMissingKeys.add(dedupeKey);
      validationWarnings.push({
        code: "missing_prior_employee",
        severity: "advisory",
        employeeName: valName,
        previousGrossPay: round2(prevGross),
        message: `${valName}: paid ${fmtMoney(prevGross)} last month but not included in this payroll upload. Confirm whether they have left or were omitted.`,
      });
    }
  }

  for (const col of enrichedColumnsSummary) {
    if (!col.reconciled) {
      validationWarnings.push({
        code: "pulse_totals_mismatch",
        severity: "blocking",
        category: col.key,
        message: `${col.label}: imported total (${fmtMoney(col.importedTotal)}) differs from saved Pulse total (${fmtMoney(col.sheetTotal)}) by ${fmtMoney(col.diff)}.`,
      });
    }
  }

  const colCount = Array.isArray(extractedData?.detectedColumns) ? extractedData.detectedColumns.length : 0;
  const imgW = Number(imageMeta?.width) || 0;
  const imgH = Number(imageMeta?.height) || 0;
  const isWideLowRes = imgW > 0 && imgH > 0 && imgW / imgH > 2.2 && imgW < 1500;
  if (imageMeta?.type === "image" && (isWideLowRes || colCount >= 14)) {
    validationWarnings.push({
      code: "wide_image_upload_tip",
      severity: "advisory",
      message:
        "Wide image payroll report detected. For best accuracy on wide reports, upload the original CSV, Excel, or PDF export when available, and spot-check right-hand columns such as employee pension.",
    });
  }

  const blockingValidationCount = validationWarnings.filter((w) => w.severity === "blocking").length;
  const advisoryValidationCount = validationWarnings.filter((w) => w.severity !== "blocking").length;
  const hasBlockingValidationWarnings = blockingValidationCount > 0;
  const allMatch =
    !hasBlockingValidationWarnings &&
    (totalsCheck || []).every((c) => c.reconciled) &&
    enrichedColumnsSummary.every((c) => c.reconciled);

  return {
    columnsSummary: enrichedColumnsSummary,
    importedEmployees: enrichedImportedEmployees,
    netPayChecks,
    validationWarnings,
    hasBlockingValidationWarnings,
    blockingValidationCount,
    advisoryValidationCount,
    allMatch,
  };
}

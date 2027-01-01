/**
 * Lightweight currency formatting helpers extracted verbatim from
 * `services/deepDiveHelper.js` so initial route bundles (`HomeView.jsx`, etc.)
 * do not eagerly pull the ~500 KB scenario/payroll/budget deep-dive engine.
 */

export function getCurrencySymbol(customSymbol) {
  if (customSymbol && typeof customSymbol === "string" && customSymbol.trim()) return customSymbol.trim();
  if (typeof window !== "undefined") {
    return window.currencySymbol || (function () {
      try { return localStorage.getItem("pulse_currency_symbol"); } catch { } return null;
    })() || "£";
  }
  return "£";
}

export function getThousandsSeparator(customSeparator) {
  if (customSeparator && typeof customSeparator === "string" && customSeparator.trim()) return customSeparator.trim();
  if (typeof window !== "undefined") {
    return window.thousandsSeparator || (function () {
      try { return localStorage.getItem("pulse_thousands_separator"); } catch { } return null;
    })() || ",";
  }
  return ",";
}

export function parseMoney(val, customThousandsSep) {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  if (!val && val !== 0) return 0;
  const rawStr = String(val).trim();
  if (rawStr.startsWith("=")) return 0;
  if (!rawStr || rawStr === "—" || rawStr === "–" || rawStr === "-") return 0;

  if (/^[+-]?\d+(?:\.\d+)?e[+-]?\d+$/i.test(rawStr)) {
    const sci = Number(rawStr);
    return Number.isFinite(sci) ? sci : 0;
  }

  const strippedSignStr = rawStr.replace(/[£$€\s]/g, "");
  const isNeg =
    /^[-−]|[-−]$/.test(strippedSignStr) ||
    (rawStr.startsWith("(") && rawStr.endsWith(")"));
  let str = rawStr.replace(/[^0-9.,]/g, "");
  if (!str) return 0;

  const thousandsSep = customThousandsSep || getThousandsSeparator();
  const lastComma = str.lastIndexOf(",");
  const lastDot = str.lastIndexOf(".");

  let result = 0;

  if (lastComma !== -1 && lastDot !== -1) {
    if (lastDot > lastComma) {
      const wholePart = str.substring(0, lastDot).replace(/,/g, "");
      const decPart = str.substring(lastDot + 1);
      result = parseFloat(wholePart + "." + decPart) || 0;
    } else {
      const wholePart = str.substring(0, lastComma).replace(/\./g, "");
      const decPart = str.substring(lastComma + 1);
      result = parseFloat(wholePart + "." + decPart) || 0;
    }
  } else if (lastDot !== -1) {
    const dotCount = (str.match(/\./g) || []).length;
    if (dotCount > 1) {
      result = parseFloat(str.replace(/\./g, "")) || 0;
    } else {
      const charsAfter = str.length - 1 - lastDot;
      if (thousandsSep === "." && charsAfter === 3) {
        result = parseFloat(str.replace(/\./g, "")) || 0;
      } else {
        result = parseFloat(str) || 0;
      }
    }
  } else if (lastComma !== -1) {
    const commaCount = (str.match(/,/g) || []).length;
    if (commaCount > 1) {
      result = parseFloat(str.replace(/,/g, "")) || 0;
    } else {
      const charsAfter = str.length - 1 - lastComma;
      if (thousandsSep === "." || charsAfter === 1 || charsAfter === 2) {
        const wholePart = str.substring(0, lastComma);
        const decPart = str.substring(lastComma + 1);
        result = parseFloat(wholePart + "." + decPart) || 0;
      } else {
        result = parseFloat(str.replace(/,/g, "")) || 0;
      }
    }
  } else {
    result = parseFloat(str) || 0;
  }

  return isNeg ? -Math.abs(result) : result;
}

export function formatMoney(val, decimals = 0, customSymbol, customSeparator) {
  const sym = getCurrencySymbol(customSymbol);
  const sep = getThousandsSeparator(customSeparator);
  if (val === null || val === undefined || val === "" || val === "—") return `${sym}0`;
  const num = typeof val === "number" ? val : parseMoney(val, sep);
  if (!Number.isFinite(num)) return `${sym}0`;

  const sign = num < 0 ? "-" : "";
  const absNum = Math.abs(num);
  const decimalSep = sep === "." ? "," : ".";
  const parts = (decimals > 0 ? absNum.toFixed(decimals) : Math.round(absNum).toString()).split(".");
  parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, sep);
  return `${sign}${sym}${parts.join(decimalSep)}`;
}

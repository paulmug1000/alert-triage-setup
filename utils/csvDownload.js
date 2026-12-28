/**
 * Pure CSV sanitization & browser download helpers extracted from `utils/helpers.js`
 * so initial Portal views (`MonthView.jsx`) do not pull the full helpers barrel.
 */

/**
 * Escapes leading spreadsheet formula prefixes inside CSV cell values.
 */
export function sanitizeCsvCell(raw) {
  const str = String(raw);
  const trimmed = str.trimStart();
  if (!trimmed) return str;
  const first = trimmed[0];
  if (first === "=" || first === "+" || first === "@" || first === "\t" || first === "\r") {
    return `'${str}`;
  }
  if (first === "-" && !/^-[£$€]?[\d,]+(?:\.\d+)?%?$/.test(trimmed)) {
    return `'${str}`;
  }
  return str;
}

/**
 * Triggers an authenticated browser download of tabular CSV data.
 * Accepts either a pre-formatted CSV string or a 2D array of rows.
 */
export function downloadCsv(filename, content) {
  let csvText = "";
  if (Array.isArray(content)) {
    csvText = content
      .map((row) =>
        (row || [])
          .map((val) => {
            if (val === null || val === undefined) return '""';
            const str = sanitizeCsvCell(val);
            return `"${str.replace(/"/g, '""')}"`;
          })
          .join(",")
      )
      .join("\r\n");
  } else {
    csvText = String(content || "");
  }

  // Prepend UTF-8 BOM so Excel / Windows correctly identifies UTF-8 and displays currency symbols like £ without Â
  const blob = new Blob(["\uFEFF" + csvText], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.setAttribute("href", url);
  link.setAttribute("download", filename.endsWith(".csv") ? filename : `${filename}.csv`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

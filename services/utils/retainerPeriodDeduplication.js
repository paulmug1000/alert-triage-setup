/**
 * Pure helper guaranteeing unique non-empty `(job_id, period_ym)` pairs across
 * `pulse_retainer_periods` upsert payloads (`uq_pulse_retainer_periods_job_ym`).
 */

function addMonthsToYm_(ym, monthsToAdd) {
  const m = String(ym || "").trim().match(/^(\d{4})-(\d{2})$/);
  if (!m) return "";
  const total = Number(m[1]) * 12 + (Number(m[2]) - 1) + (Number(monthsToAdd) || 0);
  const yr = Math.floor(total / 12);
  const mo = ((total % 12) + 12) % 12;
  return `${yr}-${String(mo + 1).padStart(2, "0")}`;
}

export function deduplicateDesiredRetainerPeriodsByYm(desiredPeriods = []) {
  if (!Array.isArray(desiredPeriods) || desiredPeriods.length === 0) return [];
  const usedByJob = new Map();
  const sorted = [...desiredPeriods].sort((a, b) => {
    const ja = String(a?.job_id || "");
    const jb = String(b?.job_id || "");
    if (ja !== jb) return ja.localeCompare(jb);
    return (Number(a?.period_index) || 0) - (Number(b?.period_index) || 0);
  });
  const ymByRow = new Map();
  for (const p of sorted) {
    if (!p || !p.job_id) continue;
    let used = usedByJob.get(p.job_id);
    if (!used) {
      used = new Set();
      usedByJob.set(p.job_id, used);
    }
    let ym = String(p.period_ym ?? "").trim();
    if (!ym) {
      ymByRow.set(p, "");
      continue;
    }
    if (used.has(ym)) {
      let cand = /^\d{4}-\d{2}$/.test(ym) ? addMonthsToYm_(ym, 1) : "";
      for (let step = 0; step < 240 && cand && used.has(cand); step++) {
        cand = addMonthsToYm_(cand, 1);
      }
      ym = cand && !used.has(cand) ? cand : "";
    }
    if (ym) used.add(ym);
    ymByRow.set(p, ym);
  }
  return desiredPeriods.map((p) => {
    if (!p || !ymByRow.has(p)) return p;
    const nextYm = ymByRow.get(p);
    return nextYm === p.period_ym ? p : { ...p, period_ym: nextYm };
  });
}

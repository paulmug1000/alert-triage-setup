import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");

test("Cat159.1: WeeklyCashflowView fits 13-week chart within mobile portrait viewport without horizontal chart scroll", () => {
  const src = fs.readFileSync(path.join(ROOT, "components/cash/WeeklyCashflowView.jsx"), "utf8");

  assert.ok(!src.includes('minWidth: "600px"'), "must remove fixed 600px minWidth from 13-week chart container");
  assert.ok(src.includes("chartContainerRef"), "must measure live chart container width with ref");
  assert.ok(src.includes("ResizeObserver"), "must react to viewport/container width changes via ResizeObserver");
  assert.ok(src.includes("const isMobileChart = effectiveW < 520"), "must detect mobile portrait chart widths");
  assert.ok(src.includes("const labelStep = isMobileChart ? 3 : isTabletChart ? 2 : 1"), "must thin X-axis date labels on narrow viewports");
  assert.ok(src.includes("showLabel && ("), "must conditionally render thinned X-axis labels while keeping all data points");
  assert.ok(src.includes("formatPulseDateDmy(w.startYmd)"), "must retain canonical d-Mmm-yy formatting");
  assert.ok(src.includes('repeat(auto-fit, minmax(150px, 1fr))'), "WeeklyKpiStrip must collapse cleanly on mobile portrait without overflowing");
  assert.ok(!src.includes("cashflow-kpi-strip"), "must not reference .cashflow-kpi-strip outside Cat96.9 allowlist");
  assert.ok(src.includes("minWidth: 0"), "flex/grid wrappers must allow shrinking inside mobile portrait viewport");
  assert.ok(src.includes('left: isMobileChart ? "50%" : clampedLeft'), "mobile tap tooltip must center safely within viewport");
  assert.ok(src.includes('maxWidth: "calc(100% - 8px)"'), "mobile tap tooltip must clamp within chart width");
  assert.ok(src.includes('maxWidth: "calc(100vw - 32px)"'), "reserve tooltips must clamp within viewport width");
  assert.ok(!src.includes("padLeftOrDefault"), "unused helper should be removed cleanly");
});

test("Cat159.2: WeeklyCashflowView preserves zero emojis and zero spreadsheet jargon", () => {
  const src = fs.readFileSync(path.join(ROOT, "components/cash/WeeklyCashflowView.jsx"), "utf8");
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(src), "zero decorative emojis allowed");
  assert.ok(!/google\s*sheets|importrange/i.test(src), "zero spreadsheet terms allowed");
});

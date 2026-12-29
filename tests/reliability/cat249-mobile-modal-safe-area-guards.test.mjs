import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { SYSTEM_VERSION } from "../../config/version.js";
import {
  SAFE_AREA_MODAL_PADDING,
  getSafeAreaOverlayPadding,
} from "../../hooks/useMobileVisualViewport.js";
import { styles } from "../../utils/styles.js";

const appRoot = fs.existsSync(path.join(process.cwd(), "components"))
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");

function walkJsFiles(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (["node_modules", ".next", ".git", "archive", "scratch"].includes(ent.name)) continue;
      out.push(...walkJsFiles(full));
    } else if (/\.(js|jsx)$/.test(ent.name)) {
      out.push(full);
    }
  }
  return out;
}

const readRel = (rel) => fs.readFileSync(path.join(appRoot, rel), "utf8");

test("Cat249.1: SYSTEM_VERSION bumped to >= 3.174", () => {
  assert.match(SYSTEM_VERSION, /^\d+\.\d{3}$/);
  assert.ok(
    Number.parseFloat(SYSTEM_VERSION) >= 3.174,
    `Expected SYSTEM_VERSION >= 3.174, got ${SYSTEM_VERSION}`
  );
});

test("Cat249.2: getSafeAreaOverlayPadding and SAFE_AREA_MODAL_PADDING clear all safe-area edges", () => {
  assert.equal(
    SAFE_AREA_MODAL_PADDING,
    "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))"
  );

  // Desktop (null viewport) uses desktopPad with full safe-area insets
  assert.equal(getSafeAreaOverlayPadding(null, 8, 16), SAFE_AREA_MODAL_PADDING);

  // Mobile portrait without keyboard keeps bottom safe-area inset
  assert.equal(
    getSafeAreaOverlayPadding(
      { height: 844, width: 390, offsetTop: 0, isLandscape: false, isKeyboardOpen: false },
      8,
      16
    ),
    "calc(8px + env(safe-area-inset-top, 0px)) calc(8px + env(safe-area-inset-right, 0px)) calc(8px + env(safe-area-inset-bottom, 0px)) calc(8px + env(safe-area-inset-left, 0px))"
  );

  // Mobile portrait WITH keyboard open drops bottom safe-area inset (avoids double gap above keyboard)
  assert.equal(
    getSafeAreaOverlayPadding(
      { height: 500, width: 390, offsetTop: 0, isLandscape: false, isKeyboardOpen: true },
      6,
      16
    ),
    "calc(6px + env(safe-area-inset-top, 0px)) calc(6px + env(safe-area-inset-right, 0px)) 6px calc(6px + env(safe-area-inset-left, 0px))"
  );

  // String padding values like "1rem"
  assert.equal(
    getSafeAreaOverlayPadding(null, 6, "1rem"),
    "calc(1rem + env(safe-area-inset-top, 0px)) calc(1rem + env(safe-area-inset-right, 0px)) calc(1rem + env(safe-area-inset-bottom, 0px)) calc(1rem + env(safe-area-inset-left, 0px))"
  );

  // Mobile landscape keeps left/right/top safe-area insets
  assert.equal(
    getSafeAreaOverlayPadding(
      { height: 390, width: 844, offsetTop: 0, isLandscape: true, isKeyboardOpen: false },
      6,
      16
    ),
    "calc(6px + env(safe-area-inset-top, 0px)) calc(6px + env(safe-area-inset-right, 0px)) calc(6px + env(safe-area-inset-bottom, 0px)) calc(6px + env(safe-area-inset-left, 0px))"
  );
});

test("Cat249.3: useMobileVisualViewport clamps offsetTop, detects keyboard, runs in layout effect, and handles orientationchange", () => {
  const hookSrc = readRel("hooks/useMobileVisualViewport.js");
  assert.ok(hookSrc.includes("useIsomorphicLayoutEffect"), "Hook must use useIsomorphicLayoutEffect");
  assert.ok(hookSrc.includes("Math.max(0, Math.round(vv ? vv.offsetTop : 0))"), "Hook must clamp negative iOS rubber-band offsetTop");
  assert.ok(hookSrc.includes("isKeyboardOpen"), "Hook must expose isKeyboardOpen");
  assert.ok(hookSrc.includes("orientationchange"), "Hook must listen to orientationchange");
  assert.ok(hookSrc.includes("isShortLandscape") && hookSrc.includes("window.innerHeight <= 540") && hookSrc.includes("isLandscape: nextIsLandscape"));
});

test("Cat249.4: Shared styles.modalOverlay clears safe-area insets and sits above top seam guard (zIndex 1002)", () => {
  assert.ok(String(styles.modalOverlay.padding || "").includes("env(safe-area-inset-top, 0px)"));
  assert.ok(String(styles.modalOverlay.padding || "").includes("env(safe-area-inset-bottom, 0px)"));
  assert.equal(styles.modalOverlay.boxSizing, "border-box");
  assert.ok(Number(styles.modalOverlay.zIndex) > 1002, `Expected modalOverlay zIndex > 1002, got ${styles.modalOverlay.zIndex}`);
});

test("Cat249.5: All useMobileVisualViewport modals guard top safe-area inset and avoid inset:0 or !important clobbers", () => {
  const mvvExcludes = new Set([
    "components/ToastHost.jsx",
    "components/budget/BudgetAssumptionsBar.jsx",
    "components/inbox/MonthlyContractorCostsGrid.jsx",
    "components/portal/PortalJobsView.jsx",
  ]);
  const drawerFiles = new Set([
    "components/portal/PortalShell.jsx",
    "components/portal/DeepDivePopover.jsx",
    "components/portal/LeadSourceAnalysisView.jsx",
    "components/portal/PipelineTrendsSection.jsx",
    "components/portal/PortalMobileDrawer.jsx",
    "components/portal/PulseNotesDrawer.jsx",
    "components/portal/PulseCompareDrawer.jsx",
    "components/cash/CashAdjustmentsDrawer.jsx",
    "components/cash/CashForecastAccuracyDrawer.jsx",
    "components/cash/recon/ReconManageRulesDrawer.jsx",
    "components/cash/recon/ReconTimingShiftDrawer.jsx",
    "components/help/HelpDrawer.jsx",
    "components/mobile/MobileNativeRuntime.jsx",
  ]);

  const files = walkJsFiles(path.join(appRoot, "components"));
  const missingSafe = [];
  const insetAfter = [];
  const lowZ = [];

  for (const full of files) {
    const rel = path.relative(appRoot, full).replace(/\\/g, "/");
    const src = fs.readFileSync(full, "utf8");
    const lines = src.split(/\r?\n/);

    if (src.includes("useMobileVisualViewport") && !mvvExcludes.has(rel)) {
      if (!src.includes("getSafeAreaOverlayPadding") && !src.includes("env(safe-area-inset-top, 0px)")) {
        missingSafe.push(rel);
      }
    }

    if (drawerFiles.has(rel)) continue;

    for (let i = 0; i < lines.length; i++) {
      if (!/position:\s*['"]fixed['"]/.test(lines[i])) continue;
      const win = lines.slice(Math.max(0, i - 3), Math.min(lines.length, i + 20)).join("\n");
      const isBackdrop =
        (/inset:\s*0/.test(win) || (/top:/.test(win) && /left:\s*0/.test(win) && /right:\s*0/.test(win) && (/bottom:/.test(win) || /height:/.test(win)))) &&
        (/rgba\(/.test(win) || /backdrop/.test(win) || /role=["']dialog["']/.test(win) || /aria-modal/.test(win));
      if (!isBackdrop) continue;

      let end = i;
      for (let j = i; j < Math.min(lines.length, i + 22); j++) {
        if (lines[j].includes("}}")) {
          end = j;
          break;
        }
      }
      const styleBlock = lines.slice(i, end + 1).join("\n");
      if (/mobileViewport[\s\S]*?\binset:\s*0/.test(styleBlock)) {
        insetAfter.push(`${rel}:${i + 1}`);
      }
      const zMatch = styleBlock.match(/\bzIndex:\s*(\d+)/);
      if (zMatch && Number(zMatch[1]) <= 1002) {
        lowZ.push(`${rel}:${i + 1} (z=${zMatch[1]})`);
      }
    }
  }

  assert.deepEqual(missingSafe, [], `MVV modals missing safe-area-inset-top: ${missingSafe.join(", ")}`);
  assert.deepEqual(insetAfter, [], `Overlays with inset: 0 overriding mobileViewport: ${insetAfter.join(", ")}`);
  assert.deepEqual(lowZ, [], `Modal overlays below top seam guard (zIndex <= 1002): ${lowZ.join(", ")}`);

  // No bare !important padding overrides clobbering safe-area insets on modal backdrops
  const placeSrc = readRel("components/PlaceInvoiceModal.jsx");
  assert.equal(/\.pma-place-modal-backdrop\s*\{[^}]*padding:\s*6px\s*!important/.test(placeSrc), false);
  for (const jobRel of [
    "components/portal/PortalJobEditModal.jsx",
    "components/portal/jobs/PortalJobsSurfaceSection.jsx",
  ]) {
    const jobSrc = readRel(jobRel);
    assert.equal(/\.portal-job-modal-overlay\s*\{[^}]*padding:\s*0\.5rem\s*!important/.test(jobSrc), false, `${jobRel} must not override overlay safe-area padding`);
  }
});

test("Cat249.6: Slide-over drawers and bottom sheets include top safe-area inset guards", () => {
  const drawers = [
    "components/portal/PortalShell.jsx",
    "components/portal/PulseNotesDrawer.jsx",
    "components/portal/PulseCompareDrawer.jsx",
    "components/portal/PortalMobileDrawer.jsx",
    "components/portal/DeepDivePopover.jsx",
    "components/portal/LeadSourceAnalysisView.jsx",
    "components/portal/PipelineTrendsSection.jsx",
    "components/cash/CashAdjustmentModal.jsx",
    "components/cash/CashAdjustmentsDrawer.jsx",
    "components/cash/CashForecastAccuracyDrawer.jsx",
    "components/cash/recon/ReconManageRulesDrawer.jsx",
    "components/cash/recon/ReconTimingShiftDrawer.jsx",
    "components/help/HelpDrawer.jsx",
  ];
  for (const rel of drawers) {
    const src = readRel(rel);
    assert.ok(src.includes("env(safe-area-inset-top, 0px)"), `${rel} must guard top safe-area inset`);
  }

  const forecastDrawerSrc = readRel("components/cash/CashForecastAccuracyDrawer.jsx");
  assert.ok(forecastDrawerSrc.includes("zIndex: 1015"), "CashForecastAccuracyDrawer must render above top seam guard (zIndex 1002)");

  const invModalSrc = readRel("components/portal/PortalInvoiceDetailModal.jsx");
  assert.ok(invModalSrc.includes("getSafeAreaOverlayPadding(mobileViewport, 8, 16)"));
  assert.ok(invModalSrc.includes('flex: mobileViewport ? "1 1 auto" : "0 1 auto"'));
  assert.ok(invModalSrc.includes('WebkitOverflowScrolling: "touch"'));
});

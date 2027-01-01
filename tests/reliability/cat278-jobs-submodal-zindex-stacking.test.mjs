import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(process.cwd());
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("Cat278.1: Jobs sub-modals do not use low hardcoded zIndex values (1450 / 2500)", () => {
  for (const rel of [
    "components/CrmOverrideUnlockModal.jsx",
    "components/RetainerChangeSendDatesModal.jsx",
    "components/jobs/JobsRoleExtensions.jsx",
  ]) {
    const src = read(rel);
    assert.doesNotMatch(src, /zIndex:\s*1450\b/, `${rel} must not use hardcoded zIndex: 1450`);
    assert.doesNotMatch(src, /zIndex:\s*2500\b/, `${rel} must not use hardcoded zIndex: 2500`);
  }
});

test("Cat278.2: Every Jobs sub-modal enforces a dynamic overlayZIndex floor >= 10050 (>= 10060 for JobCommissionsModal)", () => {
  const specs = [
    { rel: "components/CrmOverrideUnlockModal.jsx", floor: 10050 },
    { rel: "components/RetainerChangeSendDatesModal.jsx", floor: 10050 },
    { rel: "components/ExternalSheetLinkModal.jsx", floor: 10050 },
    { rel: "components/FormulaOverrideConfirmModal.jsx", floor: 10050 },
    { rel: "components/portal/jobs/ClosedMonthDateChangeModal.jsx", floor: 10050 },
    { rel: "components/AssignAccountingItemsModal.jsx", floor: 10050 },
    { rel: "components/InvoicesNewJobModal.jsx", floor: 10050 },
    { rel: "components/JobCommissionsModal.jsx", floor: 10060 },
  ];

  for (const { rel, floor } of specs) {
    const src = read(rel);
    assert.match(src, new RegExp(`zIndex\\s*=\\s*${floor}\\b`), `${rel} must default zIndex to ${floor}`);
    assert.match(
      src,
      new RegExp(`const overlayZIndex = Math\\.max\\(${floor},\\s*Number\\(zIndex\\)\\s*\\|\\|\\s*${floor}\\);`),
      `${rel} must clamp overlayZIndex >= ${floor}`
    );
    assert.match(src, /zIndex:\s*overlayZIndex\b/, `${rel} overlay must apply zIndex: overlayZIndex`);
  }
});

test("Cat278.3: JobsRoleExtensions portals MarkPipelineAlreadyConfirmedButton and forwards subModalZIndex", () => {
  const extSrc = read("components/jobs/JobsRoleExtensions.jsx");
  assert.match(extSrc, /import\s*\{\s*createPortal\s*\}\s*from\s*"react-dom"/);
  assert.match(extSrc, /const overlayZIndex = Math\.max\(10050,\s*Number\(zIndex\)\s*\|\|\s*10050\);/);
  assert.match(extSrc, /createPortal\(confirmOverlay,\s*document\.body\)/);
  assert.match(extSrc, /subModalZIndex\s*=\s*10050/);
  assert.match(extSrc, /const resolvedSubModalZIndex = Math\.max\(10050,\s*Number\(subModalZIndex\)\s*\|\|\s*10050\);/);

  const zMatches = extSrc.match(/zIndex=\{resolvedSubModalZIndex\}/g) || [];
  assert.equal(
    zMatches.length,
    3,
    "RoleModalExtensionsHost must pass zIndex={resolvedSubModalZIndex} to CrmOverrideUnlockModal, ExternalSheetLinkModal, and FormulaOverrideConfirmModal"
  );
});

test("Cat278.4: PortalJobEditModal derives subModalZIndex strictly above modalZIndex and below detail modals (10100)", () => {
  const editSrc = read("components/portal/PortalJobEditModal.jsx");
  assert.match(
    editSrc,
    /const resolvedModalZIndex = Number\.isFinite\(Number\(modalZIndex\)\) && Number\(modalZIndex\) > 0 \? Number\(modalZIndex\) : 9999;/
  );
  assert.match(
    editSrc,
    /const subModalZIndex = Math\.max\(10050,\s*resolvedModalZIndex \+ 10\);/
  );

  const extractJsxOpeningTag = (source, startIdx) => {
    let i = startIdx;
    let braceDepth = 0;
    let quote = null;
    while (i < source.length) {
      const ch = source[i];
      if (quote) {
        if (ch === "\\") { i += 2; continue; }
        if (ch === quote) quote = null;
      } else {
        if (ch === '"' || ch === "'" || ch === "`") quote = ch;
        else if (ch === "{") braceDepth++;
        else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
        else if (braceDepth === 0 && ch === "/" && source[i + 1] === ">") {
          return source.slice(startIdx, i + 2);
        } else if (braceDepth === 0 && ch === ">") {
          return source.slice(startIdx, i + 1);
        }
      }
      i++;
    }
    return source.slice(startIdx);
  };

  for (const snippet of [
    "<MarkPipelineAlreadyConfirmedButton",
    "<InvoicesNewJobModal",
    "<AssignAccountingItemsModal",
    "<JobCommissionsModal",
    "<RetainerChangeSendDatesModal",
    "<RoleModalExtensionsHost",
    "<ClosedMonthDateChangeModal",
  ]) {
    const idx = editSrc.indexOf(snippet);
    assert.ok(idx >= 0, `PortalJobEditModal must render ${snippet}`);
    const block = extractJsxOpeningTag(editSrc, idx);
    if (snippet === "<RoleModalExtensionsHost") {
      assert.match(block, /subModalZIndex=\{subModalZIndex\}/, `${snippet} must receive subModalZIndex`);
    } else if (snippet === "<JobCommissionsModal") {
      assert.match(
        block,
        /zIndex=\{Math\.max\(10060,\s*subModalZIndex\)\}/,
        `${snippet} must receive zIndex={Math.max(10060, subModalZIndex)}`
      );
    } else {
      assert.match(block, /zIndex=\{subModalZIndex\}/, `${snippet} must receive zIndex={subModalZIndex}`);
    }
  }

  // Arithmetic stacking verification across all PortalJobsView / PmaJobModalHost callers
  for (const modalZIndex of [9999, 10055, 10070]) {
    const resolved = Number.isFinite(Number(modalZIndex)) && Number(modalZIndex) > 0 ? Number(modalZIndex) : 9999;
    const sub = Math.max(10050, resolved + 10);
    const comm = Math.max(10060, sub);
    assert.ok(sub > modalZIndex, `subModalZIndex (${sub}) must exceed modalZIndex (${modalZIndex})`);
    assert.ok(sub < 10100, `subModalZIndex (${sub}) must stay below InvoiceDetailsModal/ExpenseDetailsModal (10100)`);
    assert.ok(comm > modalZIndex && comm < 10100, `JobCommissionsModal zIndex (${comm}) must sit between ${modalZIndex} and 10100`);
  }
});

test("Cat278.5: PulseNotesDrawer portals above detail modals and detail sub-modals inherit elevated zIndex", () => {
  const notesSrc = read("components/portal/PulseNotesDrawer.jsx");
  assert.match(notesSrc, /import\s*\{\s*createPortal\s*\}\s*from\s*"react-dom"/);
  assert.match(notesSrc, /zIndex:\s*10120\b/);
  assert.match(notesSrc, /createPortal\(drawerContent,\s*document\.body\)/);
  assert.ok(notesSrc.includes("env(safe-area-inset-top, 0px)"));

  const invDetailSrc = read("components/portal/PortalInvoiceDetailModal.jsx");
  const newJobIdx = invDetailSrc.indexOf("<InvoicesNewJobModal");
  assert.ok(newJobIdx >= 0, "PortalInvoiceDetailModal must render InvoicesNewJobModal");
  const newJobBlock = invDetailSrc.slice(newJobIdx, invDetailSrc.indexOf("/>", newJobIdx) + 2);
  assert.match(newJobBlock, /zIndex=\{Math\.max\(10060,\s*\(Number\(zIndex\)\s*\|\|\s*10050\)\s*\+\s*10\)\}/);

  const dcDetailSrc = read("components/portal/PortalDirectCostDetailModal.jsx");
  const addContractorIdx = dcDetailSrc.indexOf("<AddContractorModal");
  assert.ok(addContractorIdx >= 0, "PortalDirectCostDetailModal must render AddContractorModal");
  const addContractorBlock = dcDetailSrc.slice(addContractorIdx, dcDetailSrc.indexOf("/>", addContractorIdx) + 2);
  assert.match(addContractorBlock, /zIndex=\{Math\.max\(10065,\s*\(Number\(zIndex\)\s*\|\|\s*10050\)\s*\+\s*10\)\}/);
});

test("Cat278.6: Floating trays stay below modals and Recon/Workbench/Tooltip layers have explicit ordering", () => {
  const compareBarSrc = read("components/portal/PulseCompareBar.jsx");
  assert.match(compareBarSrc, /zIndex:\s*1003\b/);

  const quickSumSrc = read("components/PmaQuickSumBar.jsx");
  assert.match(quickSumSrc, /zIndex:\s*1003\b/);

  const reconSrc = read("components/cashflow/CashflowReconSurfaceSection.jsx");
  const reconZ = (marker) => {
    const idx = reconSrc.indexOf(marker);
    assert.ok(idx >= 0, `Missing marker ${marker} in CashflowReconSurfaceSection.jsx`);
    const m = reconSrc.slice(idx, idx + 1200).match(/zIndex:\s*(\d+)/);
    assert.ok(m, `Missing zIndex near ${marker}`);
    return Number(m[1]);
  };
  assert.equal(reconZ("{/* Edit Adjustment Modal */}"), 1010);
  assert.equal(reconZ("{/* Overwrite Confirmation Modal for Recon Formula */}"), 1015);
  assert.equal(reconZ("{/* Match Actuals Confirmation Modal */}"), 1015);
  assert.equal(reconZ("{/* Note Edit Modal */}"), 1015);
  assert.equal(reconZ("const activeNextOffsetVal ="), 1020);

  const wbSrc = read("components/cashflow/CashflowWorkbenchSurfaceSection.jsx");
  const customIdx = wbSrc.indexOf("{/* Custom PMA Dialog Modal */}");
  assert.ok(customIdx >= 0);
  const customZ = Number(wbSrc.slice(customIdx, customIdx + 450).match(/zIndex:\s*(\d+)/)?.[1]);
  assert.equal(customZ, 10010);

  const helpTipSrc = read("components/HelpTooltip.jsx");
  assert.match(helpTipSrc, /zIndex:\s*10130\b/);

  const adminTipSrc = read("components/AdminSettingNoteTooltip.jsx");
  assert.match(adminTipSrc, /zIndex:\s*10130\b/);
});

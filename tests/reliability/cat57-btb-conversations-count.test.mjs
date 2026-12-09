import "./helpers/offline-harness.mjs";
import test from "node:test";
import assert from "node:assert/strict";

const { countBeyondTheBlueprintConversationsFromGrid } = await import(
  "../../services/masterSyncEngine.js"
);

function makeHeaderRow() {
  const row = Array(26).fill("");
  row[1] = "Client";
  row[2] = "Referrer";
  row[3] = "BD Leads";
  row[4] = "Delivery Lead";
  row[5] = "Nature of the Work";
  row[6] = "Project type";
  row[11] = "Deal value";
  row[12] = "Probability";
  row[13] = "Est. Value";
  row[15] = "INVOICE STATUS";
  return row;
}

function makeSectionRow(label, sideCounts = {}) {
  const row = Array(26).fill("");
  row[1] = label;
  for (const [colIdx, val] of Object.entries(sideCounts)) {
    row[Number(colIdx)] = val;
  }
  return row;
}

function makeDealRow(clientName, { status = "UPDATE", nature = "Advisory", value = "10000" } = {}) {
  const row = Array(26).fill("");
  if (status) row[0] = status;
  row[1] = clientName;
  if (nature) row[5] = nature;
  if (value) row[11] = value;
  return row;
}

function makeSparseRow(clientName) {
  const row = Array(26).fill("");
  row[1] = clientName;
  return row;
}

test("Beyond the Blueprint sheet structure counts only Proposal sent, Active Dialogue, and Interest Expressed (28, excluding SPECULATIVE and STEP BACKS)", () => {
  const grid = [
    ["Current pipeline", "", "", "", "", "", "", "", "", "", "", "", "8.6875"],
    [],
    makeHeaderRow(),
    makeSectionRow("DELIVERED"),
    ...Array.from({ length: 23 }, (_, i) => makeDealRow(`Delivered Client ${i + 1}`, { status: "" })),
    [],
    makeSectionRow("IN DELIVERY"),
    ...Array.from({ length: 10 }, (_, i) => makeDealRow(`Delivery Client ${i + 1}`, { status: "" })),
    [],
    makeSectionRow("WON"),
    makeDealRow("Axa Global Talent"),
    makeDealRow("Hedosophia", { status: "NEW" }),
    [],
    // Live sheet has side-table summary counts in cols 18..22 on this header row
    makeSectionRow("PROPOSAL SENT/SUBJECT TO FINAL AGREEMENT", { 18: "12", 19: "4", 20: "2", 21: "8", 22: "2" }),
    ...Array.from({ length: 6 }, (_, i) => makeDealRow(`Proposal Client ${i + 1}`)),
    [],
    makeSectionRow("ACTIVE DIALOGUE"),
    ...Array.from({ length: 7 }, (_, i) => makeDealRow(`Active Client ${i + 1}`)),
    [],
    makeSectionRow("INTEREST EXPRESSED"),
    ...Array.from({ length: 15 }, (_, i) => makeDealRow(`Interest Client ${i + 1}`, { status: "FOLLOWED UP" })),
    [],
    makeSectionRow("SPECULATIVE"),
    makeSparseRow("Castol (to confirm - Marc Lim)"),
    makeDealRow("Just - Universe (newco)", { status: "" }),
    [],
    makeSectionRow("STEP BACKS"),
    makeSparseRow("Accenture"),
    makeSparseRow("Google"),
    makeSparseRow("BT"),
  ];

  assert.equal(countBeyondTheBlueprintConversationsFromGrid(grid), 28);
});

test("Counts all four requested target section names explicitly in mixed case", () => {
  const grid = [
    [],
    [],
    makeHeaderRow(),
    makeSectionRow("Won"),
    makeDealRow("Already Won Co"),
    [],
    makeSectionRow("Proposal sent"),
    makeDealRow("Prop 1"),
    makeDealRow("Prop 2"),
    [],
    makeSectionRow("Requested Proposal"),
    makeDealRow("Req 1"),
    [],
    makeSectionRow("In Active Dialogue"),
    makeDealRow("Act 1"),
    makeDealRow("Act 2"),
    makeDealRow("Act 3"),
    [],
    makeSectionRow("Interest Expressed"),
    makeDealRow("Int 1"),
    [],
    makeSectionRow("Lost"),
    makeDealRow("Lost 1"),
  ];

  assert.equal(countBeyondTheBlueprintConversationsFromGrid(grid), 7);
});

test("Excludes brand-new previously unseen sections added after a blank row at the bottom", () => {
  const grid = [
    [],
    [],
    makeHeaderRow(),
    makeSectionRow("Interest Expressed"),
    makeDealRow("Int 1"),
    makeDealRow("Int 2"),
    [],
    makeSectionRow("EARLY EXPLORATION"),
    makeDealRow("New Section Deal 1"),
    makeSparseRow("New Section Sparse Deal 2"),
    [],
    makeSectionRow("Long-Term Nurture"),
    makeDealRow("Nurture Deal 1"),
    [],
    makeSectionRow("Q4 Ideas"),
    makeSparseRow("Idea 1"),
  ];

  assert.equal(countBeyondTheBlueprintConversationsFromGrid(grid), 2);
});

test("Stops counting on known non-target sections even without a preceding blank row and avoids substring false-positives", () => {
  const grid = [
    [],
    [],
    makeHeaderRow(),
    makeSectionRow("In Active Dialogue"),
    makeDealRow("Dialogue Deal 1"),
    makeSectionRow("INACTIVE DIALOGUE"),
    makeDealRow("Should Not Count 1"),
    makeSectionRow("Requested Proposal"),
    makeDealRow("Req Deal 1"),
    makeSectionRow("SPECULATIVE"),
    makeDealRow("Spec Deal 1"),
    makeSectionRow("Proposal sent"),
    makeDealRow("Prop Deal 1"),
    makeSectionRow("STEP BACKS"),
    makeSparseRow("Step Back Co"),
    makeSectionRow("Interest Expressed"),
    makeDealRow("Int Deal 1"),
    makeSectionRow("LOST"),
    makeDealRow("Lost Deal 1"),
    makeSectionRow("ON HOLD"),
    makeDealRow("On Hold Deal 1"),
  ];

  assert.equal(countBeyondTheBlueprintConversationsFromGrid(grid), 4);
});

test("Deal rows whose Client name contains section keywords are still counted when deal columns are populated", () => {
  const grid = [
    [],
    [],
    makeHeaderRow(),
    makeSectionRow("In Active Dialogue"),
    makeDealRow("Wonga"),
    makeDealRow("Two Nations"),
    makeDealRow("Lost Boys"),
    makeDealRow("Delivered Media"),
    [],
    makeSectionRow("Step Backs"),
    makeDealRow("Accenture"),
  ];

  assert.equal(countBeyondTheBlueprintConversationsFromGrid(grid), 4);
});

test("Sparse deal rows (only Col B populated, including short acronyms) inside a target section are counted", () => {
  const grid = [
    [],
    [],
    makeHeaderRow(),
    makeSectionRow("Proposal sent"),
    makeSparseRow("BT"),
    makeSparseRow("IBM"),
    makeDealRow("Regular Deal"),
    [],
    makeSectionRow("Requested Proposal"),
    makeSparseRow("Acme Corp"),
  ];

  assert.equal(countBeyondTheBlueprintConversationsFromGrid(grid), 4);
});

test("Accidental blank row mid-section followed by a normal deal row stays inside the target section", () => {
  const grid = [
    [],
    [],
    makeHeaderRow(),
    makeSectionRow("Interest Expressed"),
    makeDealRow("Deal Before Blank"),
    [],
    makeDealRow("Deal After Blank"),
    makeDealRow("Second Deal After Blank"),
    [],
    makeSectionRow("Future Pipeline"),
    makeDealRow("Excluded Future Deal"),
  ];

  assert.equal(countBeyondTheBlueprintConversationsFromGrid(grid), 3);
});

test("Empty, null, or header-only grids return 0", () => {
  assert.equal(countBeyondTheBlueprintConversationsFromGrid(null), 0);
  assert.equal(countBeyondTheBlueprintConversationsFromGrid(undefined), 0);
  assert.equal(countBeyondTheBlueprintConversationsFromGrid([]), 0);
  assert.equal(countBeyondTheBlueprintConversationsFromGrid([[], [], makeHeaderRow()]), 0);
});

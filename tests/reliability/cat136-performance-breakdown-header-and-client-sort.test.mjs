import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const appRoot = fs.existsSync(path.join(process.cwd(), "services"))
  ? process.cwd()
  : path.join(process.cwd(), "pulse-management-system");
const readRel = (rel) => fs.readFileSync(path.join(appRoot, rel), "utf8");

const { sortPerformanceBreakdownItems } = await import("../../services/deepDiveHelper.js");

test("Cat136.1: sortPerformanceBreakdownItems sorts confRev/pipeRev jobs by client name first, then job name, with adjustments last", () => {
  const input = [
    { name: "Alpha Project", client: "Zebra Ltd", amount: 5000 },
    { name: "Rounding adjustment", amount: 12 },
    { name: "Zulu Retainer", client: "acme Co", amount: 3000 },
    { name: "Alpha Strategy", client: "Acme Co", amount: 4000 },
    { name: "Scenario adjustment", amount: -100 },
    { name: "Beta Build", client: "   ", amount: 1500 },
  ];

  const sorted = sortPerformanceBreakdownItems(input, "name_asc");
  assert.deepEqual(
    sorted.map((item) => `${item.client?.trim() ? `${item.client.trim()} — ` : ""}${item.name}`),
    [
      "Acme Co — Alpha Strategy",
      "acme Co — Zulu Retainer",
      "Beta Build",
      "Zebra Ltd — Alpha Project",
      "Rounding adjustment",
      "Scenario adjustment",
    ]
  );
});

test("Cat136.2: sortPerformanceBreakdownItems amount_desc sorts highest amount first, breaks ties by client then job name, and keeps adjustments last", () => {
  const input = [
    { name: "Zebra Project", client: "Beta Ltd", amount: 2500 },
    { name: "Alpha Project", client: "Alpha Ltd", amount: 2500 },
    { name: "Rounding adjustment", amount: 99999 },
    { name: "Top Job", client: "Zed Corp", amount: 10000 },
    { name: "Beta Retainer", client: "Alpha Ltd", amount: 2500 },
  ];

  const sorted = sortPerformanceBreakdownItems(input, "amount_desc");
  assert.deepEqual(
    sorted.map((item) => `${item.client || ""}::${item.name}::${item.amount}`),
    [
      "Zed Corp::Top Job::10000",
      "Alpha Ltd::Alpha Project::2500",
      "Alpha Ltd::Beta Retainer::2500",
      "Beta Ltd::Zebra Project::2500",
      "::Rounding adjustment::99999",
    ]
  );
});

test("Cat136.3: sortPerformanceBreakdownItems preserves vendor-first sort for direct costs and category-name sort for expenses", () => {
  const directCostItems = [
    { name: "Zed Freelance", vendor: "Zed Freelance", client: "Acme Ltd", jobLabel: "Acme Ltd – Build", isDirectCost: true, amount: 800 },
    { name: "Apex Studio", vendor: "Apex Studio", client: "Zebra Ltd", jobLabel: "Zebra Ltd – Design", isDirectCost: true, amount: 600 },
    { name: "Apex Studio", vendor: "Apex Studio", client: "Beta Ltd", jobLabel: "Beta Ltd – Audit", isDirectCost: true, amount: 700 },
  ];
  const sortedDc = sortPerformanceBreakdownItems(directCostItems, "name_asc");
  assert.deepEqual(
    sortedDc.map((item) => `${item.vendor} (${item.jobLabel})`),
    [
      "Apex Studio (Beta Ltd – Audit)",
      "Apex Studio (Zebra Ltd – Design)",
      "Zed Freelance (Acme Ltd – Build)",
    ]
  );

  const expenseItems = [
    { name: "Travel", detail: "", amount: 400 },
    { name: "Manual scenario adjustment", amount: 50 },
    { name: "Advertising & marketing", detail: "", amount: 1200 },
    { name: "Office rent", detail: "", amount: 3000 },
  ];
  const sortedExp = sortPerformanceBreakdownItems(expenseItems, "name_asc");
  assert.deepEqual(
    sortedExp.map((item) => item.name),
    [
      "Advertising & marketing",
      "Office rent",
      "Travel",
      "Manual scenario adjustment",
    ]
  );
});

test("Cat136.4: PerformanceBreakdownView removes 'Item / category' label, retains sort toggle, and wires sortPerformanceBreakdownItems", () => {
  const src = readRel("components/portal/PerformanceBreakdownView.jsx");
  assert.equal(src.includes("Item / category"), false, "PerformanceBreakdownView must not render 'Item / category'");
  assert.ok(src.includes("Sorted: Name (A–Z)"), "PerformanceBreakdownView must keep Name (A–Z) sort toggle label");
  assert.ok(src.includes("Sorted: Amount (high to low)"), "PerformanceBreakdownView must keep Amount (high to low) sort toggle label");
  assert.ok(src.includes("sortPerformanceBreakdownItems"), "PerformanceBreakdownView must use sortPerformanceBreakdownItems");
});

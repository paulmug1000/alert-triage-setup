import { readModuleFamilySource } from "./helpers/readSplitSource.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const APP_ROOT = fs.existsSync(path.join(ROOT, "pages"))
  ? ROOT
  : path.join(ROOT, "pulse-management-system");

const readRel = (rel) => readModuleFamilySource(APP_ROOT, rel);

test("Cat178.1: PortalShell and SetupHoldingGate render View as client user menu items in sentence case with amber shading and zero emojis", () => {
  const portalShell = readRel("components/portal/PortalShell.jsx");
  const holdingGate = readRel("components/portal/SetupHoldingGate.jsx");
  const companyChooser = readRel("components/portal/CompanyChooser.jsx");

  for (const [name, src] of [
    ["PortalShell.jsx", portalShell],
    ["SetupHoldingGate.jsx", holdingGate],
  ]) {
    assert.ok(
      src.includes("canViewAsClientUser = false"),
      `${name} must accept canViewAsClientUser prop`
    );
    assert.ok(
      src.includes("isViewingAsClientUser = false"),
      `${name} must accept isViewingAsClientUser prop`
    );
    assert.ok(
      src.includes("onSetViewAsClientUser = null"),
      `${name} must accept onSetViewAsClientUser prop`
    );
    assert.ok(
      src.includes("<span>View as client user</span>"),
      `${name} must render sentence-case "View as client user"`
    );
    assert.ok(
      src.includes('<span>Exit &quot;view as client user&quot; mode</span>'),
      `${name} must render sentence-case 'Exit "view as client user" mode'`
    );
    assert.ok(
      src.includes("Viewing as client user"),
      `${name} must show active status badge`
    );
    assert.ok(
      src.includes('isViewingAsClientUser ? "#f59e0b"'),
      `${name} must shade the profile menu icon amber when active`
    );
    assert.ok(
      !/View as Client User|Exit "View as Client User" Mode/.test(src),
      `${name} must not use Title Case for view-as-client-user copy`
    );
  }

  assert.ok(
    !/[\u{1F300}-\u{1FAFF}]/u.test(portalShell),
    "PortalShell.jsx must not contain decorative emojis"
  );
  assert.ok(
    companyChooser.includes("isViewingAsClientUser = false") &&
      companyChooser.includes('isViewingAsClientUser ? "#f59e0b" : "#0047AB"'),
    "CompanyChooser.jsx must shade the profile avatar amber when viewing as client user"
  );
});

test("Cat178.2: pages/portal/index.jsx gates view-as-client-user to non-read-only Admin/ClientManager and propagates portalUser", () => {
  const portalIdx = readRel("pages/portal/index.jsx");

  assert.ok(
    portalIdx.includes(
      'const realIsAdminOrManager = Boolean(\n    !isReadOnly && (user?.isAdmin || user?.role === "Admin" || user?.role === "ClientManager")\n  );'
    ),
    "realIsAdminOrManager must strictly require non-read-only Admin or ClientManager"
  );
  assert.ok(
    portalIdx.includes('role: "ClientUser"') &&
      portalIdx.includes("isAdmin: false") &&
      portalIdx.includes("isClientUser: true") &&
      portalIdx.includes("isSenior: false"),
    "portalUser must downgrade role to ClientUser when activeViewAsClientUser is true"
  );
  assert.ok(
    portalIdx.includes('getScopedStorageKey("pulse_portal_view_as_client_user", user?.email)'),
    "view-as-client-user state must be persisted per tab in sessionStorage scoped by email"
  );
  assert.ok(
    portalIdx.includes("if (payload && !hasCommissions && activeView === \"commissions\")"),
    "pages/portal/index.jsx must guard commissions view when hidden from client users"
  );
  assert.ok(
    portalIdx.includes("canViewAsClientUser={realIsAdminOrManager}") &&
      portalIdx.includes("isViewingAsClientUser={activeViewAsClientUser}") &&
      portalIdx.includes("onSetViewAsClientUser={handleSetViewAsClientUser}"),
    "pages/portal/index.jsx must pass view-as-client-user props to PortalShell and SetupHoldingGate"
  );
  assert.ok(
    portalIdx.includes("isAdmin={effectiveIsSysAdmin}") &&
      portalIdx.includes("isSysAdmin={effectiveIsSysAdmin}"),
    "pages/portal/index.jsx must pass effectiveIsSysAdmin to portal views"
  );
  // Real user remains used for localStorage client cache authorization
  assert.ok(
    portalIdx.includes("if (user?.isAdmin) return true;"),
    "localStorage client cache authorization must still check real authenticated user"
  );
});

test("Cat178.3: ScenariosView filters private scenarios when !canManagePrivacy and shared modals respect passed user prop", () => {
  const scenariosSrc = readRel("components/portal/ScenariosView.jsx");
  const categoriesModalSrc = readRel("components/ContractorCategoriesModal.jsx");
  const vendorModalSrc = readRel("components/OutgoingsEditVendorModal.jsx");
  const outgoingsSrc = readRel("components/portal/PortalOutgoingsView.jsx");

  assert.ok(
    scenariosSrc.includes("const visibleSavedScenarios = useMemo(") &&
      scenariosSrc.includes("savedScenarios={visibleSavedScenarios}"),
    "ScenariosView must filter private scenarios out when !canManagePrivacy"
  );
  assert.ok(
    categoriesModalSrc.includes("user: userProp = null") &&
      categoriesModalSrc.includes("const user = userProp || auth?.user || null;"),
    "ContractorCategoriesModal must respect passed user prop override"
  );
  assert.ok(
    vendorModalSrc.includes("user: userProp = null") &&
      vendorModalSrc.includes("const user = userProp || auth?.user || null;"),
    "OutgoingsEditVendorModal must respect passed user prop override"
  );
  assert.ok(
    outgoingsSrc.includes("user={user}"),
    "PortalOutgoingsView must pass user prop to shared modals"
  );
});

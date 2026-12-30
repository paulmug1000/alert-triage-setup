import React, { useState, useEffect, useCallback } from "react";
import Head from "next/head";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/router";
import { isNativeCapacitorApp, getCapacitorPlugin, callCapacitorMethod } from "../../utils/capacitorBridge";

function GoogleIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.3 0 6.08-1.09 8.11-2.96l-3.88-3.05c-1.1.74-2.51 1.18-4.23 1.18-3.26 0-6.02-2.2-7-5.16H1.01v3.14C3.05 21.2 7.24 24 12 24z"
      />
      <path
        fill="#FBBC05"
        d="M5 14.01c-.25-.74-.39-1.54-.39-2.36 0-.82.14-1.62.39-2.36V6.15H1.01C.37 7.43 0 8.88 0 10.65s.37 3.22 1.01 4.5l3.99-1.14z"
      />
      <path
        fill="#EA4335"
        d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.24 0 3.05 2.8 1.01 6.86L5 10c.98-2.96 3.74-5.25 7-5.25z"
      />
    </svg>
  );
}

function MicrosoftIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 21 21" aria-hidden="true">
      <rect x="1" y="1" width="9" height="9" fill="#f25022" />
      <rect x="11" y="1" width="9" height="9" fill="#7fba00" />
      <rect x="1" y="11" width="9" height="9" fill="#00a4ef" />
      <rect x="11" y="11" width="9" height="9" fill="#ffb900" />
    </svg>
  );
}

function friendlyAuthError(code) {
  const c = String(code || "").trim().toLowerCase();
  if (!c) return "";
  if (c === "access_denied" || c === "oauth_denied") {
    return "Sign-in was cancelled. Please try again whenever you are ready.";
  }
  if (c === "unverified_email" || c === "unverified_email_domain") {
    return "Your account email address could not be verified by the provider. Please try a verified work account.";
  }
  if (c === "account_disabled" || c === "suspended") {
    return "This account is currently suspended. Please contact support.";
  }
  if (c === "rate_limited") {
    return "Too many sign-in attempts. Please wait a few minutes and try again.";
  }
  return "We could not complete sign-in. Please try again.";
}

export default function SelfServeSignupPage({
  initialMode = "anonymous",
  initialEmail = "",
  initialName = "",
  initialProvider = "",
  isAdmin = false,
  isSandboxTester = false,
  existingClients = [],
  authError = "",
}) {
  const router = useRouter();
  const [mode, setMode] = useState(initialMode);
  const [companyName, setCompanyName] = useState("");
  const [enableSandbox, setEnableSandbox] = useState(Boolean(isSandboxTester));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(() => friendlyAuthError(authError));

  // Admin sandbox harness state
  const [sandboxBusy, setSandboxBusy] = useState("");
  const [showTestWorkspaces, setShowTestWorkspaces] = useState(false);
  const [testWorkspaces, setTestWorkspaces] = useState([]);
  const [confirmDeleteId, setConfirmDeleteId] = useState("");
  const [sandboxNotice, setSandboxNotice] = useState("");

  useEffect(() => {
    setMode(initialMode);
  }, [initialMode]);

  useEffect(() => {
    setError(friendlyAuthError(authError));
  }, [authError]);

  useEffect(() => {
    setEnableSandbox(Boolean(isSandboxTester));
  }, [isSandboxTester]);

  const handleOAuthStart = async (url) => {
    if (isNativeCapacitorApp()) {
      const Browser = getCapacitorPlugin("Browser");
      if (Browser && typeof Browser.open === "function") {
        try {
          await callCapacitorMethod(Browser, "open", {
            url: window.location.href,
            toolbarColor: "#0047AB",
          });
          return;
        } catch {
          setError("We could not open the sign-in window. Please try again.");
          return;
        }
      }
    }
    window.location.assign(url);
  };

  const loadTestWorkspaces = useCallback(async () => {
    if (!isAdmin) return;
    setSandboxBusy("list");
    setError("");
    try {
      const res = await fetch("/api/onboarding/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "list_test_workspaces" }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Could not load test workspaces.");
      }
      setTestWorkspaces(Array.isArray(data.workspaces) ? data.workspaces : []);
    } catch (err) {
      setError(err?.message || "Could not load test workspaces.");
    } finally {
      setSandboxBusy("");
    }
  }, [isAdmin]);

  const handleLaunchTestPersona = async () => {
    setSandboxBusy("persona");
    setError("");
    setSandboxNotice("");
    try {
      const res = await fetch("/api/onboarding/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "launch_test_persona" }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Could not start sandbox test persona.");
      }
      window.location.assign(data.redirectTo || "/signup?step=workspace");
    } catch (err) {
      setError(err?.message || "Could not start sandbox test persona.");
      setSandboxBusy("");
    }
  };

  const handleDeleteTestWorkspace = async (clientId) => {
    setSandboxBusy(`del:${clientId}`);
    setError("");
    setSandboxNotice("");
    try {
      const res = await fetch("/api/onboarding/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reset_test_workspace", clientId }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Could not delete test workspace.");
      }
      setConfirmDeleteId("");
      setSandboxNotice("Test workspace deleted.");
      await loadTestWorkspaces();
    } catch (err) {
      setError(err?.message || "Could not delete test workspace.");
    } finally {
      setSandboxBusy("");
    }
  };

  const handleSwitchAccount = async () => {
    setError("");
    const clearClientCaches = () => {
      try {
        if (typeof window === "undefined") return;
        for (const store of [window.localStorage, window.sessionStorage]) {
          if (!store) continue;
          for (let i = store.length - 1; i >= 0; i--) {
            const key = store.key(i);
            if (
              key &&
              (key.startsWith("pulse_cached_") ||
                key.startsWith("pulse_portal_") ||
                key.startsWith("pulse_activity_") ||
                key === "pma_managed_client" ||
                key === "pma_user" ||
                key === "pma_token")
            ) {
              store.removeItem(key);
            }
          }
        }
        window.sessionStorage?.clear();
      } catch { }
    };
    try {
      if (mode === "ticket") {
        await fetch("/api/onboarding/signup-session", { method: "DELETE" });
        clearClientCaches();
        window.location.assign("/signup");
        return;
      }
      await fetch("/api/auth/logout", { method: "POST" });
      clearClientCaches();
      window.location.assign("/signup");
    } catch {
      clearClientCaches();
      window.location.assign("/signup");
    }
  };

  const handleCreateWorkspace = async (e) => {
    e.preventDefault();
    const trimmed = companyName.trim();
    if (trimmed.length < 2) {
      setError("Please enter your company name.");
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      const res = await fetch("/api/onboarding/create-workspace", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          companyName: trimmed,
          isSandboxTest: Boolean((isAdmin || isSandboxTester) && enableSandbox),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Could not create your workspace.");
      }
      window.location.assign(data.redirectTo || `/pulse/onboarding?client=${encodeURIComponent(data.clientName)}`);
    } catch (err) {
      setError(err?.message || "Could not create your workspace.");
      setSubmitting(false);
    }
  };

  const isAuthenticated = mode === "ticket" || mode === "session";
  const showAdminBar = Boolean(isAdmin || isSandboxTester);

  return (
    <>
      <Head>
        <title>Create your Pulse account</title>
        <meta name="robots" content="noindex, nofollow" />
      </Head>

      <div
        style={{
          minHeight: "100vh",
          background: "linear-gradient(180deg, #f8fafc 0%, #eef2f7 100%)",
          display: "flex",
          flexDirection: "column",
          fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif",
          color: "#0f172a",
        }}
      >
        <header
          style={{
            background: "#0047AB",
            color: "#ffffff",
            padding: "calc(14px + env(safe-area-inset-top, 0px)) calc(24px + env(safe-area-inset-right, 0px)) 14px calc(24px + env(safe-area-inset-left, 0px))",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            boxShadow: "0 1px 4px rgba(0, 0, 0, 0.12)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <Image
              src="/pulselogo-transparent.png"
              alt="Pulse"
              width={112}
              height={28}
              priority
              unoptimized
              style={{ height: "28px", width: "auto", display: "block" }}
            />
            <span
              style={{
                fontSize: "11px",
                fontWeight: 600,
                background: "rgba(255, 255, 255, 0.16)",
                border: "1px solid rgba(255, 255, 255, 0.25)",
                borderRadius: "999px",
                padding: "2px 9px",
                letterSpacing: "0.02em",
              }}
            >
              Early access setup
            </span>
          </div>
          <Link
            href="/pulse"
            style={{
              color: "#ffffff",
              textDecoration: "none",
              fontSize: "13px",
              fontWeight: 500,
              opacity: 0.92,
            }}
          >
            Sign in
          </Link>
        </header>

        <main
          style={{
            flex: 1,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            padding: "32px 16px 48px",
            gap: "16px",
          }}
        >
          <div
            style={{
              width: "100%",
              maxWidth: "460px",
              background: "#ffffff",
              border: "1px solid #e2e8f0",
              borderRadius: "14px",
              padding: "32px 28px",
              boxShadow: "0 10px 30px rgba(15, 23, 42, 0.06)",
            }}
          >
            {isSandboxTester && (
              <div
                style={{
                  marginBottom: "16px",
                  padding: "8px 12px",
                  borderRadius: "8px",
                  background: "#fef3c7",
                  border: "1px solid #fde68a",
                  color: "#92400e",
                  fontSize: "12px",
                  fontWeight: 600,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "8px",
                }}
              >
                <span>Active isolated test persona</span>
                <button
                  type="button"
                  onClick={handleSwitchAccount}
                  style={{
                    background: "transparent",
                    border: "none",
                    color: "#92400e",
                    fontSize: "12px",
                    fontWeight: 700,
                    textDecoration: "underline",
                    cursor: "pointer",
                    padding: 0,
                  }}
                >
                  Exit
                </button>
              </div>
            )}

            {!isAuthenticated ? (
              <>
                <h1
                  style={{
                    margin: "0 0 8px 0",
                    fontSize: "23px",
                    fontWeight: 700,
                    color: "#0f172a",
                    letterSpacing: "-0.02em",
                  }}
                >
                  Create your Pulse account
                </h1>
                <p
                  style={{
                    margin: "0 0 22px 0",
                    fontSize: "13.5px",
                    lineHeight: 1.55,
                    color: "#475569",
                  }}
                >
                  Connect your UK accounting software and CRM in around 3 minutes to get your live agency forecast.
                </p>

                {error && (
                  <div
                    role="alert"
                    style={{
                      marginBottom: "16px",
                      padding: "10px 12px",
                      borderRadius: "8px",
                      background: "#fef2f2",
                      border: "1px solid #fecaca",
                      color: "#b91c1c",
                      fontSize: "12.5px",
                      lineHeight: 1.45,
                    }}
                  >
                    {error}
                  </div>
                )}

                <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                  <button
                    type="button"
                    onClick={() => handleOAuthStart("/api/auth/oauth/microsoft?intent=signup&next=%2Fsignup")}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: "10px",
                      padding: "11px 16px",
                      borderRadius: "8px",
                      background: "#ffffff",
                      border: "1px solid #cbd5e1",
                      color: "#0f172a",
                      fontSize: "13.5px",
                      fontWeight: 600,
                      cursor: "pointer",
                      width: "100%",
                      transition: "background 0.15s, border-color 0.15s",
                    }}
                  >
                    <MicrosoftIcon />
                    <span>Continue with Microsoft</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => handleOAuthStart("/api/auth/oauth/google?intent=signup&next=%2Fsignup")}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: "10px",
                      padding: "11px 16px",
                      borderRadius: "8px",
                      background: "#ffffff",
                      border: "1px solid #cbd5e1",
                      color: "#0f172a",
                      fontSize: "13.5px",
                      fontWeight: 600,
                      cursor: "pointer",
                      width: "100%",
                      transition: "background 0.15s, border-color 0.15s",
                    }}
                  >
                    <GoogleIcon />
                    <span>Continue with Google</span>
                  </button>
                </div>

                <div
                  style={{
                    marginTop: "20px",
                    paddingTop: "16px",
                    borderTop: "1px solid #f1f5f9",
                    display: "flex",
                    flexDirection: "column",
                    gap: "6px",
                    fontSize: "12px",
                    color: "#64748b",
                    lineHeight: 1.5,
                  }}
                >
                  <div>Supports UK businesses reporting in GBP using Xero, QuickBooks Online, FreeAgent, or Sage Accounting.</div>
                  <div>
                    Already have an account?{" "}
                    <Link href="/pulse" style={{ color: "#0047AB", fontWeight: 600, textDecoration: "none" }}>
                      Sign in
                    </Link>
                  </div>
                </div>
              </>
            ) : (
              <>
                <h1
                  style={{
                    margin: "0 0 8px 0",
                    fontSize: "22px",
                    fontWeight: 700,
                    color: "#0f172a",
                    letterSpacing: "-0.02em",
                  }}
                >
                  Name your workspace
                </h1>
                <p
                  style={{
                    margin: "0 0 18px 0",
                    fontSize: "13.5px",
                    lineHeight: 1.5,
                    color: "#475569",
                  }}
                >
                  We will set up your private forecast workspace, then guide you through connecting your accounting software.
                </p>

                <div
                  style={{
                    marginBottom: "18px",
                    padding: "9px 12px",
                    borderRadius: "8px",
                    background: "#f8fafc",
                    border: "1px solid #e2e8f0",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "8px",
                    fontSize: "12.5px",
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600, color: "#0f172a", overflow: "hidden", textOverflow: "ellipsis" }}>
                      {initialName || initialEmail}
                    </div>
                    <div style={{ color: "#64748b", fontSize: "12px", overflow: "hidden", textOverflow: "ellipsis" }}>
                      {initialEmail}
                      {initialProvider ? ` · ${initialProvider}` : ""}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={handleSwitchAccount}
                    style={{
                      background: "transparent",
                      border: "none",
                      color: "#0047AB",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                    }}
                  >
                    Switch account
                  </button>
                </div>

                {error && (
                  <div
                    role="alert"
                    style={{
                      marginBottom: "14px",
                      padding: "10px 12px",
                      borderRadius: "8px",
                      background: "#fef2f2",
                      border: "1px solid #fecaca",
                      color: "#b91c1c",
                      fontSize: "12.5px",
                    }}
                  >
                    {error}
                  </div>
                )}

                <form onSubmit={handleCreateWorkspace} style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
                  <div>
                    <label
                      htmlFor="pulse-company-name"
                      style={{
                        display: "block",
                        fontSize: "12.5px",
                        fontWeight: 600,
                        color: "#1e293b",
                        marginBottom: "6px",
                      }}
                    >
                      Company name
                    </label>
                    <input
                      id="pulse-company-name"
                      type="text"
                      value={companyName}
                      onChange={(e) => setCompanyName(e.target.value)}
                      placeholder="e.g. Northstar Digital Ltd"
                      autoFocus
                      maxLength={100}
                      required
                      style={{
                        width: "100%",
                        boxSizing: "border-box",
                        padding: "10px 12px",
                        fontSize: "13px",
                        color: "#0f172a",
                        background: "#ffffff",
                        border: "1px solid #cbd5e1",
                        borderRadius: "8px",
                        outline: "none",
                      }}
                    />
                  </div>

                  {showAdminBar && (
                    <label
                      style={{
                        display: "flex",
                        alignItems: "flex-start",
                        gap: "8px",
                        padding: "10px 12px",
                        borderRadius: "8px",
                        background: "#eff6ff",
                        border: "1px solid #bfdbfe",
                        cursor: "pointer",
                        fontSize: "12.5px",
                        color: "#1e3a8a",
                        lineHeight: 1.4,
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={enableSandbox}
                        onChange={(e) => setEnableSandbox(e.target.checked)}
                        style={{ marginTop: "2px" }}
                      />
                      <span>
                        <strong>Enable sandbox simulator</strong> for this test workspace so you can simulate accounting and CRM connections without real credentials.
                      </span>
                    </label>
                  )}

                  <button
                    type="submit"
                    disabled={submitting}
                    style={{
                      width: "100%",
                      padding: "11px 16px",
                      borderRadius: "8px",
                      border: "none",
                      background: submitting ? "#93c5fd" : "#0047AB",
                      color: "#ffffff",
                      fontSize: "13.5px",
                      fontWeight: 600,
                      cursor: submitting ? "not-allowed" : "pointer",
                    }}
                  >
                    {submitting ? "Creating workspace..." : "Create workspace and continue"}
                  </button>
                </form>

                {Array.isArray(existingClients) && existingClients.length > 0 && (
                  <div style={{ marginTop: "20px", paddingTop: "16px", borderTop: "1px solid #f1f5f9" }}>
                    <div style={{ fontSize: "12px", fontWeight: 600, color: "#64748b", marginBottom: "8px" }}>
                      Or open an existing workspace
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                      {existingClients.slice(0, 6).map((ws) => (
                        <button
                          key={ws.clientId || ws.clientName}
                          type="button"
                          onClick={() =>
                            router.push(
                              ws.inSetup
                                ? `/pulse/onboarding?client=${encodeURIComponent(ws.clientName)}`
                                : `/pulse?client=${encodeURIComponent(ws.clientName)}`
                            )
                          }
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            padding: "8px 10px",
                            borderRadius: "8px",
                            background: "#f8fafc",
                            border: "1px solid #e2e8f0",
                            color: "#0f172a",
                            fontSize: "12.5px",
                            fontWeight: 500,
                            cursor: "pointer",
                            textAlign: "left",
                          }}
                        >
                          <span>{ws.clientName}</span>
                          <span style={{ fontSize: "11.5px", color: "#0047AB", fontWeight: 600 }}>
                            {ws.inSetup ? "Resume setup" : "Open"}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>

          {showAdminBar && (
            <div
              style={{
                width: "100%",
                maxWidth: "460px",
                background: "#ffffff",
                border: "1px solid #cbd5e1",
                borderRadius: "12px",
                padding: "16px 18px",
                boxShadow: "0 4px 12px rgba(15, 23, 42, 0.04)",
              }}
            >
              <div style={{ fontSize: "12px", fontWeight: 700, color: "#0f172a", marginBottom: "4px" }}>
                Admin test harness
              </div>
              <p style={{ margin: "0 0 12px 0", fontSize: "12px", color: "#64748b", lineHeight: 1.45 }}>
                Test the full non-admin founder journey safely without real accounting or CRM logins.
              </p>

              {sandboxNotice && (
                <div
                  style={{
                    marginBottom: "10px",
                    padding: "7px 10px",
                    borderRadius: "6px",
                    background: "#ecfdf5",
                    border: "1px solid #a7f3d0",
                    color: "#065f46",
                    fontSize: "12px",
                  }}
                >
                  {sandboxNotice}
                </div>
              )}

              <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                {isAdmin && (
                  <button
                    type="button"
                    disabled={Boolean(sandboxBusy)}
                    onClick={handleLaunchTestPersona}
                    style={{
                      padding: "7px 12px",
                      borderRadius: "7px",
                      border: "1px solid #0047AB",
                      background: "#0047AB",
                      color: "#ffffff",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: sandboxBusy ? "not-allowed" : "pointer",
                    }}
                  >
                    {sandboxBusy === "persona" ? "Launching..." : "Start isolated non-admin test persona"}
                  </button>
                )}

                {isAdmin && (
                  <button
                    type="button"
                    disabled={Boolean(sandboxBusy)}
                    onClick={() => {
                      const next = !showTestWorkspaces;
                      setShowTestWorkspaces(next);
                      if (next) loadTestWorkspaces();
                    }}
                    style={{
                      padding: "7px 12px",
                      borderRadius: "7px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: "#1e293b",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    {showTestWorkspaces ? "Hide test workspaces" : "Manage test workspaces"}
                  </button>
                )}
              </div>

              {isAdmin && showTestWorkspaces && (
                <div style={{ marginTop: "12px", borderTop: "1px solid #e2e8f0", paddingTop: "10px" }}>
                  {sandboxBusy === "list" ? (
                    <div style={{ fontSize: "12px", color: "#64748b" }}>Loading workspaces...</div>
                  ) : testWorkspaces.length === 0 ? (
                    <div style={{ fontSize: "12px", color: "#64748b" }}>No self-serve workspaces found.</div>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                      {testWorkspaces.map((ws) => (
                        <div
                          key={ws.id}
                          style={{
                            padding: "8px 10px",
                            borderRadius: "8px",
                            background: "#f8fafc",
                            border: "1px solid #e2e8f0",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: "8px",
                            flexWrap: "wrap",
                          }}
                        >
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: "12.5px", fontWeight: 600, color: "#0f172a" }}>
                              {ws.clientName}
                            </div>
                            <div style={{ fontSize: "11px", color: "#64748b" }}>
                              {ws.isSandboxTest ? "Sandbox" : "Live self-serve"} · {ws.pulseLive ? "Live" : "In setup"}
                            </div>
                          </div>
                          <div style={{ display: "flex", gap: "6px", alignItems: "center" }}>
                            <Link
                              href={`/pulse/onboarding?client=${encodeURIComponent(ws.clientName)}`}
                              style={{
                                fontSize: "11.5px",
                                fontWeight: 600,
                                color: "#0047AB",
                                textDecoration: "none",
                                padding: "4px 8px",
                                borderRadius: "6px",
                                border: "1px solid #bfdbfe",
                                background: "#eff6ff",
                              }}
                            >
                              Wizard
                            </Link>
                            <Link
                              href={`/pulse?client=${encodeURIComponent(ws.clientName)}`}
                              style={{
                                fontSize: "11.5px",
                                fontWeight: 600,
                                color: "#1e293b",
                                textDecoration: "none",
                                padding: "4px 8px",
                                borderRadius: "6px",
                                border: "1px solid #cbd5e1",
                                background: "#ffffff",
                              }}
                            >
                              Pulse
                            </Link>
                            {confirmDeleteId === ws.id ? (
                              <button
                                type="button"
                                disabled={Boolean(sandboxBusy)}
                                onClick={() => handleDeleteTestWorkspace(ws.id)}
                                style={{
                                  fontSize: "11.5px",
                                  fontWeight: 600,
                                  color: "#ffffff",
                                  background: "#b91c1c",
                                  border: "1px solid #b91c1c",
                                  borderRadius: "6px",
                                  padding: "4px 8px",
                                  cursor: "pointer",
                                }}
                              >
                                {sandboxBusy === `del:${ws.id}` ? "Deleting..." : "Confirm"}
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(ws.id)}
                                style={{
                                  fontSize: "11.5px",
                                  fontWeight: 600,
                                  color: "#b91c1c",
                                  background: "#fef2f2",
                                  border: "1px solid #fecaca",
                                  borderRadius: "6px",
                                  padding: "4px 8px",
                                  cursor: "pointer",
                                }}
                              >
                                Delete
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </main>
      </div>
    </>
  );
}

export async function getServerSideProps(context) {
  context.res.setHeader("X-Robots-Tag", "noindex, nofollow");
  context.res.setHeader("Cache-Control", "private, no-store");

  const [{ getSsrLiveSessionUser }, { resolveLiveSignupTicket }, { getSupabaseAdmin, isSupabaseConfigured }] =
    await Promise.all([
      import("../../services/ssrSession"),
      import("../../services/authService"),
      import("../../services/supabaseClient"),
    ]);

  const sessionUser = await getSsrLiveSessionUser(context.req, context.res).catch(() => null);
  const ticket = await resolveLiveSignupTicket(context.req).catch(() => null);
  const authError = typeof context.query?.auth_error === "string" ? context.query.auth_error : "";

  if (ticket && (!sessionUser || ticket.isSandboxTester)) {
    return {
      props: {
        initialMode: "ticket",
        initialEmail: ticket.email || "",
        initialName: ticket.name || "",
        initialProvider: ticket.provider || "",
        isAdmin: false,
        isSandboxTester: Boolean(ticket.isSandboxTester),
        existingClients: [],
        authError,
      },
    };
  }

  if (sessionUser) {
    const isAdmin = Boolean(sessionUser.isAdmin && !sessionUser.isReadOnly);
    const isSandboxTester = String(sessionUser.email || "").toLowerCase().endsWith("@sandbox.pulsedashboard.local");
    let existingClients = [];
    if (isSupabaseConfigured()) {
      try {
        const sb = getSupabaseAdmin();
        if (sb) {
          const { data: memberships } = await sb
            .from("client_workspace_memberships")
            .select("client_id, membership_role")
            .eq("user_email", String(sessionUser.email || "").toLowerCase())
            .limit(20);
          const ids = (memberships || []).map((m) => m.client_id).filter(Boolean);
          if (ids.length > 0) {
            const { data: clRows } = await sb
              .from("clients")
              .select("id, client_name, status, metadata")
              .in("id", ids)
              .limit(20);
            const assignedList = Array.isArray(sessionUser.assignedClients)
              ? sessionUser.assignedClients.map((n) => String(n || "").trim().toLowerCase())
              : [];
            existingClients = (clRows || [])
              .filter((c) => {
                const st = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
                if (["inactive", "archived", "suspended"].includes(st)) return false;
                if (sessionUser.isAdmin) return true;
                return assignedList.includes(String(c?.client_name || "").trim().toLowerCase());
              })
              .map((c) => ({
                clientId: c.id,
                clientName: c.client_name,
                inSetup: c.metadata?.setupMode === true && c.metadata?.pulseLive !== true,
              }));
          }
        }
      } catch {
        existingClients = [];
      }
    }

    return {
      props: {
        initialMode: "session",
        initialEmail: sessionUser.email || "",
        initialName: sessionUser.name || "",
        initialProvider: sessionUser.authProvider || "",
        isAdmin,
        isSandboxTester,
        existingClients,
        authError,
      },
    };
  }

  return {
    props: {
      initialMode: "anonymous",
      initialEmail: "",
      initialName: "",
      initialProvider: "",
      isAdmin: false,
      isSandboxTester: false,
      existingClients: [],
      authError,
    },
  };
}

import React, { useState, useEffect, useCallback, useRef } from "react";
import Head from "next/head";
import Link from "next/link";
import { useRouter } from "next/router";
import OnboardingWizardShell from "../../components/onboarding/OnboardingWizardShell";
import OnboardingAccountingStep from "../../components/onboarding/OnboardingAccountingStep";
import OnboardingCrmStep from "../../components/onboarding/OnboardingCrmStep";
import {
  isNativeCapacitorApp,
  closeNativeBrowser,
  cleanupMobileSessionOnLogout,
} from "../../utils/capacitorBridge";

export default function PulseOnboardingPage({
  initialUserEmail = "",
  initialClientName = "",
  initialClientId = "",
  initialError = "",
  initialIsReadOnly = false,
}) {
  const router = useRouter();
  const [state, setState] = useState(null);
  const [loading, setLoading] = useState(!initialError);
  const [error, setError] = useState(initialError || "");
  const [activeStep, setActiveStep] = useState(2); // 2 = accounting, 3 = crm
  const [oauthReturnEvent, setOauthReturnEvent] = useState(null);
  const initialStepEvaluatedRef = useRef(false);
  const loadSeqRef = useRef(0);

  const clientQueryParam = typeof router.query?.client === "string" ? router.query.client : initialClientName;
  const requestedStep = typeof router.query?.step === "string" ? router.query.step.toLowerCase() : "";
  const isCrmReturnTool = Boolean(
    oauthReturnEvent?.tool &&
    ["hubspot", "pipedrive", "monday", "capsule", "close", "clickup", "googlesheet", "excel", "attio", "zoho", "notion", "airtable", "asana"].includes(oauthReturnEvent.tool)
  );

  const loadState = useCallback(async () => {
    if (initialError && !clientQueryParam && !initialClientId) {
      setLoading(false);
      return;
    }
    const useInitialId = Boolean(
      initialClientId &&
      (!clientQueryParam || clientQueryParam.trim().toLowerCase() === initialClientName.trim().toLowerCase())
    );
    const qs = useInitialId
      ? `clientId=${encodeURIComponent(initialClientId)}`
      : clientQueryParam
        ? `clientName=${encodeURIComponent(clientQueryParam)}`
        : "";
    if (!qs) {
      setError("No workspace selected.");
      setLoading(false);
      return;
    }
    const seq = ++loadSeqRef.current;
    try {
      const res = await fetch(`/api/onboarding/state?${qs}`);
      const data = await res.json();
      if (seq !== loadSeqRef.current) return;
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Could not load onboarding workspace.");
      }
      setState(data.state);
      setError("");
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setError(err?.message || "Could not load onboarding workspace.");
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [initialError, initialClientId, initialClientName, clientQueryParam]);

  useEffect(() => {
    loadState();
  }, [loadState]);

  // Capture OAuth return params & explicit ?step=crm|accounting
  useEffect(() => {
    if (!router.isReady || typeof window === "undefined") return;
    const p = new URLSearchParams(window.location.search);
    const stepParam = (p.get("step") || "").toLowerCase();
    if (stepParam === "crm") {
      setActiveStep(3);
    } else if (stepParam === "accounting") {
      setActiveStep(2);
    }
    const tool = p.get("tool") || p.get("integration") || "";
    const status = p.get("status") || "";
    if (tool && status) {
      closeNativeBrowser().catch(() => {});
      setOauthReturnEvent({
        tool: tool.toLowerCase(),
        status: status.toLowerCase(),
        modal: p.get("modal") || "",
        account: p.get("account") || p.get("portal") || p.get("tenant") || "",
        url: p.get("url") || "",
        message: p.get("message") || p.get("error_description") || p.get("error") || "",
      });
      const crmSet = new Set(["hubspot", "pipedrive", "monday", "capsule", "close", "clickup", "googlesheet", "excel", "attio", "zoho", "notion", "airtable", "asana"]);
      if (crmSet.has(tool.toLowerCase())) {
        setActiveStep(3);
      } else {
        setActiveStep(2);
      }
      [
        "tool", "integration", "status", "message", "error", "error_description",
        "account", "portal", "tenant", "org", "modal", "url",
        "code", "state", "realmId", "session_state", "business_id",
      ].forEach((k) => p.delete(k));
      const nextQs = p.toString();
      window.history.replaceState({}, "", `${window.location.pathname}${nextQs ? `?${nextQs}` : ""}`);
      loadState();
    }
  }, [router.isReady, router.asPath, loadState]);

  // Automatically land on step 3 once on initial load when accounting is already complete
  useEffect(() => {
    if (!state || initialStepEvaluatedRef.current) return;
    initialStepEvaluatedRef.current = true;
    if (requestedStep === "accounting") return;
    if (state?.runs?.accounting_backfill?.status === "completed" && !oauthReturnEvent) {
      setActiveStep((prev) => (prev === 2 ? 3 : prev));
    }
  }, [state, oauthReturnEvent, requestedStep]);

  const handleLogout = async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } catch { }
    try {
      await cleanupMobileSessionOnLogout();
    } catch { }
    try {
      if (typeof window !== "undefined") {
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
      }
    } catch { }
    window.location.assign(isNativeCapacitorApp() ? "/pulse" : "/signup");
  };

  return (
    <>
      <Head>
        <title>{state?.clientName ? `Set up ${state.clientName} | Pulse` : "Set up your workspace | Pulse"}</title>
        <meta name="robots" content="noindex, nofollow" />
      </Head>

      <OnboardingWizardShell
        clientName={state?.clientName || (!error ? clientQueryParam : "")}
        userEmail={initialUserEmail}
        isSandboxTest={Boolean(state?.isSandboxTest)}
        activeStep={activeStep}
        onSelectStep={state?.pulseLive ? null : setActiveStep}
        onLogout={handleLogout}
      >
        {loading ? (
          <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "14px", padding: "36px 24px", textAlign: "center", fontSize: "13.5px", color: "#64748b" }}>
            Loading your workspace setup...
          </div>
        ) : error && !state ? (
          <div style={{ background: "#ffffff", border: "1px solid #fecaca", borderRadius: "14px", padding: "28px 24px" }}>
            <h1 style={{ margin: "0 0 8px 0", fontSize: "19px", fontWeight: 700, color: "#991b1b" }}>
              Unable to open onboarding
            </h1>
            <p style={{ margin: "0 0 16px 0", fontSize: "13px", color: "#475569" }}>{error}</p>
            <Link href="/signup" style={{ color: "#0047AB", fontSize: "13px", fontWeight: 600, textDecoration: "none" }}>
              Return to account setup
            </Link>
          </div>
        ) : state?.pulseLive && (requestedStep === "crm" || isCrmReturnTool) ? (
          <>
            {initialIsReadOnly && (
              <div style={{ background: "#fefce8", border: "1px solid #fde047", borderRadius: "10px", padding: "10px 14px", marginBottom: "14px", fontSize: "12.5px", color: "#854d0e" }}>
                You are in read-only mode. Sign in with your workspace account to connect or edit integrations.
              </div>
            )}
            <fieldset disabled={initialIsReadOnly} style={{ border: "none", margin: 0, padding: 0, minWidth: 0 }}>
              <OnboardingCrmStep
                state={state}
                isAlreadyLive={true}
                oauthReturnEvent={oauthReturnEvent}
                onStateChanged={loadState}
                onBackToAccounting={() => window.location.assign(`/pulse?client=${encodeURIComponent(state.clientName)}`)}
              />
            </fieldset>
          </>
        ) : state?.pulseLive ? (
          <div style={{ background: "#ffffff", border: "1px solid #a7f3d0", borderRadius: "14px", padding: "28px 24px", textAlign: "center" }}>
            <h1 style={{ margin: "0 0 8px 0", fontSize: "21px", fontWeight: 700, color: "#065f46" }}>
              {state.clientName} is live
            </h1>
            <p style={{ margin: "0 0 18px 0", fontSize: "13.5px", color: "#475569" }}>
              Your forecast is ready. You can fine-tune revenue rules, contractors, and team delivery percentages inside Pulse anytime.
            </p>
            <Link
              href={`/pulse?client=${encodeURIComponent(state.clientName)}`}
              style={{
                display: "inline-block",
                padding: "11px 22px",
                borderRadius: "8px",
                background: "#0047AB",
                color: "#ffffff",
                fontSize: "13.5px",
                fontWeight: 600,
                textDecoration: "none",
              }}
            >
              Open Pulse dashboard
            </Link>
          </div>
        ) : activeStep === 3 ? (
          <>
            {initialIsReadOnly && (
              <div style={{ background: "#fefce8", border: "1px solid #fde047", borderRadius: "10px", padding: "10px 14px", marginBottom: "14px", fontSize: "12.5px", color: "#854d0e" }}>
                You are in read-only mode. Sign in with your workspace account to connect or edit onboarding steps.
              </div>
            )}
            <fieldset disabled={initialIsReadOnly} style={{ border: "none", margin: 0, padding: 0, minWidth: 0 }}>
              <OnboardingCrmStep
                state={state}
                oauthReturnEvent={oauthReturnEvent}
                onStateChanged={loadState}
                onBackToAccounting={() => setActiveStep(2)}
              />
            </fieldset>
          </>
        ) : (
          <>
            {initialIsReadOnly && (
              <div style={{ background: "#fefce8", border: "1px solid #fde047", borderRadius: "10px", padding: "10px 14px", marginBottom: "14px", fontSize: "12.5px", color: "#854d0e" }}>
                You are in read-only mode. Sign in with your workspace account to connect or edit onboarding steps.
              </div>
            )}
            <fieldset disabled={initialIsReadOnly} style={{ border: "none", margin: 0, padding: 0, minWidth: 0 }}>
              <OnboardingAccountingStep
                state={state}
                oauthReturnEvent={oauthReturnEvent}
                onStateChanged={loadState}
                onContinueToCrm={() => setActiveStep(3)}
              />
            </fieldset>
          </>
        )}
      </OnboardingWizardShell>
    </>
  );
}

export async function getServerSideProps(context) {
  context.res.setHeader("X-Robots-Tag", "noindex, nofollow");
  context.res.setHeader("Cache-Control", "private, no-store");

  const [
    { getSsrLiveSessionUser },
    { findInProgressSelfServeWorkspaceForUser, canUserManageSelfServeOnboarding },
    { resolveClientRecordByName },
  ] = await Promise.all([
    import("../../services/ssrSession"),
    import("../../services/workspaceMembershipService"),
    import("../../services/userPermissions"),
  ]);

  const sessionUser = await getSsrLiveSessionUser(context.req, context.res).catch(() => null);
  if (!sessionUser) {
    return {
      redirect: {
        destination: "/signup",
        permanent: false,
      },
    };
  }

  let initialClientName = typeof context.query?.client === "string" ? context.query.client.trim() : "";
  let initialClientId = "";
  let initialError = "";
  if (!initialClientName) {
    const pendingWs = await findInProgressSelfServeWorkspaceForUser(sessionUser.email, sessionUser).catch(() => null);
    if (pendingWs) {
      initialClientName = pendingWs.client_name;
      initialClientId = pendingWs.id;
    }
  } else {
    const rec = await resolveClientRecordByName(initialClientName).catch(() => null);
    if (!rec?.clientId) {
      initialClientName = "";
      initialError = "This workspace could not be found or you do not have access to it.";
    } else {
      const access = await canUserManageSelfServeOnboarding(sessionUser, rec.clientId, {
        allowReadOnly: true,
      }).catch(() => ({ allowed: false, clientRow: null }));
      if (!access?.allowed) {
        initialClientName = "";
        initialError = "You do not have access to this workspace.";
      } else {
        initialClientName = access.clientRow?.client_name || initialClientName;
        initialClientId = access.clientRow?.id || rec.clientId;
      }
    }
  }

  if (!initialClientName && !initialError) {
    return {
      redirect: {
        destination: "/signup",
        permanent: false,
      },
    };
  }

  return {
    props: {
      initialUserEmail: sessionUser.email || "",
      initialClientName,
      initialClientId,
      initialError,
      initialIsReadOnly: Boolean(sessionUser.isReadOnly),
    },
  };
}

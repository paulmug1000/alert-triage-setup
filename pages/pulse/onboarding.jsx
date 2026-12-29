import React, { useState, useEffect, useCallback } from "react";
import Head from "next/head";
import Link from "next/link";
import { useRouter } from "next/router";
import OnboardingWizardShell from "../../components/onboarding/OnboardingWizardShell";
import OnboardingAccountingStep from "../../components/onboarding/OnboardingAccountingStep";
import OnboardingCrmStep from "../../components/onboarding/OnboardingCrmStep";

export default function PulseOnboardingPage({
  initialUserEmail = "",
  initialClientName = "",
  initialClientId = "",
}) {
  const router = useRouter();
  const [state, setState] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [activeStep, setActiveStep] = useState(2); // 2 = accounting, 3 = crm
  const [oauthReturnEvent, setOauthReturnEvent] = useState(null);

  const clientQueryParam = typeof router.query?.client === "string" ? router.query.client : initialClientName;
  const requestedStep = typeof router.query?.step === "string" ? router.query.step.toLowerCase() : "";
  const isCrmReturnTool = Boolean(
    oauthReturnEvent?.tool &&
    ["hubspot", "pipedrive", "monday", "capsule", "close", "clickup", "googlesheet", "excel", "attio", "zoho", "notion", "airtable", "asana"].includes(oauthReturnEvent.tool)
  );

  const loadState = useCallback(async () => {
    const qs = initialClientId
      ? `clientId=${encodeURIComponent(initialClientId)}`
      : clientQueryParam
        ? `clientName=${encodeURIComponent(clientQueryParam)}`
        : "";
    if (!qs) {
      setError("No workspace selected.");
      setLoading(false);
      return;
    }
    try {
      const res = await fetch(`/api/onboarding/state?${qs}`);
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Could not load onboarding workspace.");
      }
      setState(data.state);
      setError("");
    } catch (err) {
      setError(err?.message || "Could not load onboarding workspace.");
    } finally {
      setLoading(false);
    }
  }, [initialClientId, clientQueryParam]);

  useEffect(() => {
    loadState();
  }, [loadState]);

  // Capture OAuth return params & explicit ?step=crm|accounting once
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
      ["tool", "integration", "status", "message", "error", "error_description", "account", "portal", "tenant", "org", "modal", "url"].forEach((k) =>
        p.delete(k)
      );
      const nextQs = p.toString();
      window.history.replaceState({}, "", `${window.location.pathname}${nextQs ? `?${nextQs}` : ""}`);
    }
  }, [router.isReady]);

  // Automatically land on step 3 once accounting is complete (unless explicitly visiting ?step=accounting or returning from accounting OAuth)
  useEffect(() => {
    if (!state) return;
    if (requestedStep === "accounting") return;
    if (state?.runs?.accounting_backfill?.status === "completed" && !oauthReturnEvent) {
      setActiveStep((prev) => (prev === 2 ? 3 : prev));
    }
  }, [state, oauthReturnEvent, requestedStep]);

  const handleLogout = async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } catch { }
    window.location.assign("/signup");
  };

  return (
    <>
      <Head>
        <title>{state?.clientName ? `Set up ${state.clientName} | Pulse` : "Set up your workspace | Pulse"}</title>
        <meta name="robots" content="noindex, nofollow" />
        <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover" />
      </Head>

      <OnboardingWizardShell
        clientName={state?.clientName || clientQueryParam}
        userEmail={initialUserEmail}
        isSandboxTest={Boolean(state?.isSandboxTest)}
        activeStep={activeStep}
        onSelectStep={setActiveStep}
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
          <OnboardingCrmStep
            state={state}
            isAlreadyLive={true}
            oauthReturnEvent={oauthReturnEvent}
            onStateChanged={loadState}
            onBackToAccounting={() => window.location.assign(`/pulse?client=${encodeURIComponent(state.clientName)}`)}
          />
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
          <OnboardingCrmStep
            state={state}
            oauthReturnEvent={oauthReturnEvent}
            onStateChanged={loadState}
            onBackToAccounting={() => setActiveStep(2)}
          />
        ) : (
          <OnboardingAccountingStep
            state={state}
            oauthReturnEvent={oauthReturnEvent}
            onStateChanged={loadState}
            onContinueToCrm={() => setActiveStep(3)}
          />
        )}
      </OnboardingWizardShell>
    </>
  );
}

export async function getServerSideProps(context) {
  context.res.setHeader("X-Robots-Tag", "noindex, nofollow");
  context.res.setHeader("Cache-Control", "private, no-store");

  const [{ getSsrLiveSessionUser }, { findInProgressSelfServeWorkspaceForUser }] = await Promise.all([
    import("../../services/ssrSession"),
    import("../../services/workspaceMembershipService"),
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
  if (!initialClientName) {
    const pendingWs = await findInProgressSelfServeWorkspaceForUser(sessionUser.email).catch(() => null);
    if (pendingWs) {
      initialClientName = pendingWs.client_name;
      initialClientId = pendingWs.id;
    }
  }

  if (!initialClientName) {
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
    },
  };
}

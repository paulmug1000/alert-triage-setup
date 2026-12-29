import React from "react";
import Image from "next/image";

function CheckIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

export default function OnboardingWizardShell({
  clientName = "",
  userEmail = "",
  isSandboxTest = false,
  activeStep = 2, // 2 = accounting, 3 = crm
  onSelectStep = null,
  onLogout = null,
  children,
}) {
  const steps = [
    { id: 1, label: "Workspace created", clickable: false },
    { id: 2, label: "Connect accounting", clickable: Boolean(onSelectStep) },
    { id: 3, label: "Connect CRM & launch", clickable: Boolean(onSelectStep) },
  ];

  return (
    <div
      style={{
        minHeight: "100vh",
        background: "linear-gradient(180deg, #f8fafc 0%, #eef2f7 100%)",
        fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif",
        color: "#0f172a",
        display: "flex",
        flexDirection: "column",
      }}
    >
      <header
        style={{
          background: "#0047AB",
          color: "#ffffff",
          padding: "calc(12px + env(safe-area-inset-top, 0px)) calc(20px + env(safe-area-inset-right, 0px)) 12px calc(20px + env(safe-area-inset-left, 0px))",
          boxShadow: "0 1px 4px rgba(0, 0, 0, 0.12)",
        }}
      >
        <div
          style={{
            maxWidth: "880px",
            margin: "0 auto",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "10px", minWidth: 0 }}>
            <Image
              src="/pulselogo-transparent.png"
              alt="Pulse"
              width={104}
              height={26}
              priority
              unoptimized
              style={{ height: "26px", width: "auto", flexShrink: 0 }}
            />
            {clientName && (
              <span
                style={{
                  fontSize: "13px",
                  fontWeight: 600,
                  color: "#ffffff",
                  background: "rgba(255, 255, 255, 0.14)",
                  border: "1px solid rgba(255, 255, 255, 0.24)",
                  borderRadius: "999px",
                  padding: "3px 11px",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  maxWidth: "240px",
                }}
              >
                {clientName}
              </span>
            )}
            {isSandboxTest && (
              <span
                style={{
                  fontSize: "11px",
                  fontWeight: 700,
                  color: "#78350f",
                  background: "#fef3c7",
                  border: "1px solid #fde68a",
                  borderRadius: "999px",
                  padding: "2px 9px",
                  whiteSpace: "nowrap",
                }}
              >
                Sandbox simulator
              </span>
            )}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "12px", fontSize: "12.5px" }}>
            {userEmail && (
              <span style={{ opacity: 0.88, maxWidth: "210px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {userEmail}
              </span>
            )}
            {onLogout && (
              <button
                type="button"
                onClick={onLogout}
                style={{
                  background: "rgba(255, 255, 255, 0.14)",
                  border: "1px solid rgba(255, 255, 255, 0.28)",
                  color: "#ffffff",
                  borderRadius: "6px",
                  padding: "4px 10px",
                  fontSize: "12px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Sign out
              </button>
            )}
          </div>
        </div>
      </header>

      <div
        style={{
          background: "#ffffff",
          borderBottom: "1px solid #e2e8f0",
          padding: "12px calc(16px + env(safe-area-inset-right, 0px)) 12px calc(16px + env(safe-area-inset-left, 0px))",
        }}
      >
        <div
          style={{
            maxWidth: "780px",
            margin: "0 auto",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "8px",
            flexWrap: "wrap",
          }}
        >
          {steps.map((step, idx) => {
            const isDone = step.id < activeStep;
            const isCurrent = step.id === activeStep;
            const canClick = step.clickable && step.id >= 2 && step.id !== activeStep;
            return (
              <React.Fragment key={step.id}>
                <button
                  type="button"
                  disabled={!canClick}
                  onClick={() => canClick && onSelectStep?.(step.id)}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "8px",
                    background: "transparent",
                    border: "none",
                    padding: "4px 6px",
                    cursor: canClick ? "pointer" : "default",
                    color: isCurrent ? "#0047AB" : isDone ? "#047857" : "#64748b",
                    fontSize: "12.5px",
                    fontWeight: isCurrent ? 700 : 600,
                  }}
                >
                  <span
                    style={{
                      width: "22px",
                      height: "22px",
                      borderRadius: "999px",
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      fontSize: "11.5px",
                      fontWeight: 700,
                      background: isDone ? "#10b981" : isCurrent ? "#0047AB" : "#e2e8f0",
                      color: isDone || isCurrent ? "#ffffff" : "#475569",
                      flexShrink: 0,
                    }}
                  >
                    {isDone ? <CheckIcon /> : step.id}
                  </span>
                  <span>{step.label}</span>
                </button>
                {idx < steps.length - 1 && (
                  <div
                    aria-hidden="true"
                    style={{
                      flex: "1 1 24px",
                      height: "2px",
                      background: isDone ? "#10b981" : "#e2e8f0",
                      minWidth: "16px",
                      maxWidth: "90px",
                    }}
                  />
                )}
              </React.Fragment>
            );
          })}
        </div>
      </div>

      <main
        style={{
          flex: 1,
          width: "100%",
          maxWidth: "780px",
          margin: "0 auto",
          padding: "24px calc(16px + env(safe-area-inset-right, 0px)) calc(56px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))",
          boxSizing: "border-box",
        }}
      >
        {children}
      </main>
    </div>
  );
}

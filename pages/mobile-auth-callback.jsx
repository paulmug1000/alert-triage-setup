import React, { useEffect, useState } from "react";
import Head from "next/head";

function buildAppCallbackUrl() {
  if (typeof window === "undefined") return "pulsedashboard://auth-callback";
  const params = new URLSearchParams(window.location.search);
  const allowed = new URLSearchParams();
  for (const key of ["ticket", "auth_error", "email", "provider"]) {
    const val = params.get(key);
    if (val) allowed.set(key, val);
  }
  const qs = allowed.toString();
  return `pulsedashboard://auth-callback${qs ? `?${qs}` : ""}`;
}

export default function MobileAuthCallbackPage() {
  const [callbackUrl, setCallbackUrl] = useState("pulsedashboard://auth-callback");
  const [hasError, setHasError] = useState(false);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setHasError(params.has("auth_error"));
    const target = buildAppCallbackUrl();
    setCallbackUrl(target);
    const timer = setTimeout(() => {
      window.location.href = target;
    }, 120);
    return () => clearTimeout(timer);
  }, []);

  return (
    <>
      <Head>
        <title>Returning to Pulse</title>
      </Head>
      <div
        style={{
          minHeight: "100vh",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          background: "#0047AB",
          color: "#ffffff",
          padding: "2rem 1.5rem",
          textAlign: "center",
          boxSizing: "border-box",
        }}
      >
        <div
          style={{
            maxWidth: "360px",
            width: "100%",
            background: "rgba(255, 255, 255, 0.12)",
            border: "1px solid rgba(255, 255, 255, 0.25)",
            borderRadius: "16px",
            padding: "2rem 1.5rem",
          }}
        >
          <div
            style={{
              fontSize: "1.4rem",
              fontWeight: 700,
              letterSpacing: "1px",
              marginBottom: "1rem",
            }}
          >
            PULSE
          </div>
          <h1 style={{ fontSize: "1.25rem", fontWeight: 600, margin: "0 0 0.5rem 0" }}>
            {hasError ? "Sign-in could not be completed" : "Returning to Pulse..."}
          </h1>
          <p style={{ fontSize: "0.95rem", lineHeight: 1.5, margin: "0 0 1.5rem 0", opacity: 0.9 }}>
            {hasError
              ? "Return to the Pulse app to see details and try again."
              : "If the app does not open automatically, tap the button below."}
          </p>
          <a
            href={callbackUrl}
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              width: "100%",
              padding: "0.85rem 1rem",
              borderRadius: "8px",
              background: "#ffffff",
              color: "#0047AB",
              fontSize: "0.95rem",
              fontWeight: 700,
              textDecoration: "none",
              boxSizing: "border-box",
            }}
          >
            Return to Pulse
          </a>
        </div>
      </div>
    </>
  );
}

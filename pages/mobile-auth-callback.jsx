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
  const [showFallback, setShowFallback] = useState(false);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const errored = params.has("auth_error");
    setHasError(errored);
    const target = buildAppCallbackUrl();
    setCallbackUrl(target);
    if (errored) {
      setShowFallback(true);
    }
    window.location.replace(target);
    if (errored) return undefined;
    const timer = setTimeout(() => {
      setShowFallback(true);
    }, 1200);
    return () => clearTimeout(timer);
  }, []);

  return (
    <>
      <Head>
        <title>Returning to Pulse</title>
        <link rel="preload" as="image" href="/pulselogo-transparent.png" />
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
            opacity: showFallback ? 1 : 0,
            transition: "opacity 180ms ease",
            pointerEvents: showFallback ? "auto" : "none",
          }}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/pulselogo-transparent.png"
            alt="Pulse"
            width={1024}
            height={410}
            loading="eager"
            decoding="sync"
            style={{
              display: "block",
              margin: "0 auto 1.25rem auto",
              maxHeight: "48px",
              maxWidth: "160px",
              width: "auto",
              height: "auto",
            }}
          />
          <h1 style={{ fontSize: "1.2rem", fontWeight: 600, margin: "0 0 0.5rem 0" }}>
            {hasError ? "Sign-in could not be completed" : "Returning to Pulse"}
          </h1>
          <p style={{ fontSize: "0.95rem", lineHeight: 1.5, margin: "0 0 1.5rem 0", opacity: 0.9 }}>
            {hasError
              ? "Return to the Pulse app to see details and try again."
              : "If Pulse does not open automatically, tap the button below."}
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

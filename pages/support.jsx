import React from "react";
import Head from "next/head";
import Link from "next/link";
import { getSystemCopyright } from "../config/version";

export default function SupportPage() {
  return (
    <>
      <Head>
        <title>Pulse support</title>
        <meta
          name="description"
          content="Support and contact information for the Pulse agency finance dashboard and mobile app."
        />
      </Head>

      <div
        style={{
          minHeight: "100vh",
          background: "#f8fafc",
          color: "#0f172a",
          display: "flex",
          flexDirection: "column",
        }}
      >
        {/* Header */}
        <header
          style={{
            background: "#0047AB",
            padding: "calc(1.25rem + env(safe-area-inset-top, 0px)) 1.5rem 1.25rem",
            boxShadow: "0 2px 8px rgba(0, 0, 0, 0.14)",
          }}
        >
          <div
            style={{
              maxWidth: "820px",
              margin: "0 auto",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "1rem",
            }}
          >
            <a
              href="https://pulsedashboard.co.uk"
              style={{ display: "inline-flex", alignItems: "center", textDecoration: "none" }}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src="/pulselogo-transparent.png"
                alt="Pulse"
                style={{ height: "38px", width: "auto", display: "block" }}
              />
            </a>
            <Link
              href="/pulse"
              style={{
                color: "#ffffff",
                fontSize: "0.9rem",
                fontWeight: 600,
                textDecoration: "none",
                border: "1px solid rgba(255, 255, 255, 0.35)",
                borderRadius: "8px",
                padding: "0.45rem 0.9rem",
                whiteSpace: "nowrap",
              }}
            >
              Sign in to Pulse
            </Link>
          </div>
        </header>

        {/* Main Content */}
        <main
          style={{
            flex: 1,
            width: "100%",
            maxWidth: "820px",
            margin: "0 auto",
            padding: "2.25rem 1.25rem 3rem",
          }}
        >
          <div
            style={{
              background: "#ffffff",
              border: "1px solid #e2e8f0",
              borderRadius: "14px",
              padding: "2rem 1.75rem",
              boxShadow: "0 4px 16px rgba(15, 23, 42, 0.05)",
            }}
          >
            <h1
              style={{
                fontSize: "1.75rem",
                fontWeight: 700,
                color: "#0047AB",
                margin: "0 0 0.5rem 0",
                letterSpacing: "-0.3px",
              }}
            >
              Pulse support
            </h1>
            <p style={{ fontSize: "0.98rem", lineHeight: 1.6, color: "#475569", margin: "0 0 1.75rem 0" }}>
              Need help with the Pulse web app or mobile app on iPhone and Android? Our team is here to help.
            </p>

            {/* Contact Support Box */}
            <section
              aria-labelledby="contact-support-heading"
              style={{
                background: "#f0f6ff",
                border: "1px solid #bfdbfe",
                borderRadius: "10px",
                padding: "1.25rem 1.25rem",
                marginBottom: "2rem",
              }}
            >
              <h2
                id="contact-support-heading"
                style={{ fontSize: "1.05rem", fontWeight: 700, color: "#0047AB", margin: "0 0 0.4rem 0" }}
              >
                Contact support
              </h2>
              <p style={{ fontSize: "0.94rem", lineHeight: 1.55, color: "#334155", margin: "0 0 1rem 0" }}>
                Email our team with your name, agency name, and a short summary of your question. We typically reply within one business day (Monday to Friday, UK business hours).
              </p>
              <a
                href="mailto:support@pulsedashboard.co.uk?subject=Pulse%20app%20support"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  background: "#0047AB",
                  color: "#ffffff",
                  borderRadius: "8px",
                  padding: "0.65rem 1.15rem",
                  fontSize: "0.92rem",
                  fontWeight: 600,
                  textDecoration: "none",
                }}
              >
                Email support@pulsedashboard.co.uk
              </a>
            </section>

            {/* Common Questions */}
            <section aria-labelledby="common-questions-heading">
              <h2
                id="common-questions-heading"
                style={{
                  fontSize: "1.15rem",
                  fontWeight: 700,
                  color: "#0f172a",
                  margin: "0 0 1rem 0",
                }}
              >
                Common questions
              </h2>

              <div style={{ display: "flex", flexDirection: "column", gap: "1rem" }}>
                <div style={faqCardStyle}>
                  <h3 style={faqHeadingStyle}>Signing in</h3>
                  <p style={faqBodyStyle}>
                    You can sign in via a Google or Microsoft account linked to an email address registered with Pulse, or with your email address, password, and two-factor authenticator code. If you see an unauthorised message, check you are using the email address registered with your Pulse account.
                  </p>
                </div>

                <div style={faqCardStyle}>
                  <h3 style={faqHeadingStyle}>Account access and permissions</h3>
                  <p style={faqBodyStyle}>
                    Pulse accounts are provisioned and managed by your account administrator. If you need access to a new workspace, updated permissions, or a replacement invite, contact your account administrator or email{" "}
                    <a href="mailto:support@pulsedashboard.co.uk" style={linkStyle}>
                      support@pulsedashboard.co.uk
                    </a>
                    .
                  </p>
                </div>

                <div style={faqCardStyle}>
                  <h3 style={faqHeadingStyle}>Biometric lock and push notifications</h3>
                  <p style={faqBodyStyle}>
                    On the iPhone and Android apps, open your profile menu in the top-right corner to turn biometric unlock (Face ID, Touch ID, or device biometrics) and push notifications on or off at any time.
                  </p>
                </div>

                <div style={faqCardStyle}>
                  <h3 style={faqHeadingStyle}>Account removal and data requests</h3>
                  <p style={faqBodyStyle}>
                    To deactivate an account, revoke mobile device access, or ask a question about your data, contact your account administrator or email{" "}
                    <a href="mailto:support@pulsedashboard.co.uk" style={linkStyle}>
                      support@pulsedashboard.co.uk
                    </a>
                    . You can also review our{" "}
                    <a href="https://pulsedashboard.co.uk" style={linkStyle} target="_blank" rel="noreferrer">
                      main website and privacy policy
                    </a>
                    .
                  </p>
                </div>
              </div>
            </section>
          </div>
        </main>

        {/* Footer */}
        <footer
          style={{
            borderTop: "1px solid #e2e8f0",
            background: "#ffffff",
            padding: "1.25rem 1.5rem calc(1.25rem + env(safe-area-inset-bottom, 0px))",
            textAlign: "center",
            fontSize: "0.85rem",
            color: "#64748b",
          }}
        >
          <div>{getSystemCopyright()}</div>
          <div style={{ marginTop: "0.35rem" }}>
            <a href="https://pulsedashboard.co.uk" style={linkStyle} target="_blank" rel="noreferrer">
              pulsedashboard.co.uk
            </a>
          </div>
        </footer>
      </div>
    </>
  );
}

const faqCardStyle = {
  border: "1px solid #e2e8f0",
  borderRadius: "10px",
  padding: "1rem 1.15rem",
  background: "#ffffff",
};

const faqHeadingStyle = {
  fontSize: "0.98rem",
  fontWeight: 700,
  color: "#0f172a",
  margin: "0 0 0.35rem 0",
};

const faqBodyStyle = {
  fontSize: "0.92rem",
  lineHeight: 1.55,
  color: "#475569",
  margin: 0,
};

const linkStyle = {
  color: "#0047AB",
  textDecoration: "underline",
  textUnderlineOffset: "2px",
};

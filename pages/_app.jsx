import React, { useEffect, useState } from "react";
import Head from "next/head";
import { useRouter } from "next/router";
import { Kumbh_Sans } from "next/font/google";
import ErrorBoundary, { reportClientRuntimeError } from "../components/ErrorBoundary";
import ModalEscapeHost from "../components/ModalEscapeHost";
import ToastHost from "../components/ToastHost";
import MobileNativeRuntime from "../components/mobile/MobileNativeRuntime";
import { AppGlobalsProvider } from "../hooks/useAppGlobals";

const kumbhSans = Kumbh_Sans({
  subsets: ["latin"],
  display: "swap",
  variable: "--font-kumbh-sans",
});

const DEFAULT_VIEWPORT = "width=device-width, initial-scale=1, viewport-fit=cover";
const IPHONE_NO_ZOOM_VIEWPORT = "width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover";

export default function App({ Component, pageProps }) {
  const router = useRouter();
  const [viewportContent, setViewportContent] = useState(DEFAULT_VIEWPORT);

  // Prevent automatic focus-zoom on iPhone WebKit without inflating input/select font sizes.
  // Safari/WebKit on iPhone still allows manual pinch-to-zoom; Android, iPad, and desktop keep the default.
  useEffect(() => {
    if (typeof navigator === "undefined") return;
    if (/iPhone|iPod/i.test(String(navigator.userAgent || ""))) {
      setViewportContent(IPHONE_NO_ZOOM_VIEWPORT);
    }
  }, []);

  // Eagerly preload and pin brand logos in memory so PMA <-> Pulse transitions paint instantaneously
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleWindowError = (event) => {
      const err = event?.error;
      reportClientRuntimeError({
        message: err?.message || event?.message || "Unhandled window error",
        stack: err?.stack || "",
        componentStackTop: event?.filename ? `${String(event.filename).split("/").pop()}:${event?.lineno || 0}` : "",
        source: "window.error",
      });
    };
    const handleUnhandledRejection = (event) => {
      const reason = event?.reason;
      const msg = reason?.message || (typeof reason === "string" ? reason : "Unhandled promise rejection");
      reportClientRuntimeError({
        message: msg,
        stack: reason?.stack || "",
        source: "unhandledrejection",
      });
    };
    window.addEventListener("error", handleWindowError);
    window.addEventListener("unhandledrejection", handleUnhandledRejection);
    return () => {
      window.removeEventListener("error", handleWindowError);
      window.removeEventListener("unhandledrejection", handleUnhandledRejection);
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (Array.isArray(window.__PULSE_PRELOADED_LOGOS__) && window.__PULSE_PRELOADED_LOGOS__.length > 0) {
      return;
    }
    const logoPaths = ["/pulselogo-transparent.png", "/pulselogo-pma.png"];
    window.__PULSE_PRELOADED_LOGOS__ = logoPaths.map((src) => {
      const img = new window.Image();
      img.decoding = "async";
      if ("fetchPriority" in img) {
        img.fetchPriority = "high";
      }
      img.src = src;
      if (typeof img.decode === "function") {
        img.decode().catch(() => { });
      }
      return img;
    });
  }, []);

  return (
    <>
      <Head>
        <meta key="viewport" name="viewport" content={viewportContent} />
      </Head>
      <style jsx global>{`
        :root {
          --font-kumbh-sans: ${kumbhSans.style.fontFamily};
          --font-pulse-sans: ${kumbhSans.style.fontFamily}, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
          --pma-text-2xs: 10px;
          --pma-text-xs: 11px;
          --pma-text-sm: 12px;
          --pma-text-input: 13px;
          --pma-text-base: 13px;
          --pma-text-md: 14px;
          --pma-text-lg: 16px;
          --pma-text-xl: 18px;
          --pma-text-title: 20px;
        }
        @media (max-width: 768px) {
          :root {
            --pma-text-2xs: 11px;
            --pma-text-xs: 12px;
            --pma-text-sm: 13px;
            --pma-text-input: 13.5px;
            --pma-text-base: 14px;
            --pma-text-md: 15px;
            --pma-text-lg: 17px;
            --pma-text-xl: 19px;
            --pma-text-title: 20px;
          }
        }
        @media (orientation: landscape) and (max-height: 520px) and (min-width: 560px) {
          :root {
            --pma-text-2xs: 10px;
            --pma-text-xs: 11px;
            --pma-text-sm: 12px;
            --pma-text-input: 13px;
            --pma-text-base: 13px;
            --pma-text-md: 14px;
            --pma-text-lg: 16px;
            --pma-text-xl: 18px;
            --pma-text-title: 20px;
          }
        }
        *, *::before, *::after {
          box-sizing: border-box;
        }
        html {
          overflow-y: auto;
          overflow-x: clip;
        }
        @media (hover: hover) and (pointer: fine) {
          html {
            overflow-y: scroll;
            scrollbar-gutter: stable;
          }
        }
        html, body, button, input, select, textarea {
          font-family: var(--font-pulse-sans);
        }
        html, body {
          margin: 0;
          padding: 0;
          background-color: #ffffff;
          -webkit-font-smoothing: antialiased;
        }
        body {
          overflow-x: clip;
        }
        button {
          transition: transform 0.1s ease, filter 0.15s ease;
        }
        button:active:not(:disabled) {
          transform: scale(0.97);
          filter: brightness(0.92);
        }
        .pulse-btn-clicked {
          filter: brightness(0.95);
        }
        header button,
        nav button,
        .pma-topbar button,
        .pma-navbar button,
        .pulse-nav-item,
        .portal-header-bar-inner button,
        .portal-nav-dropdown button,
        .nav-more-dropdown button,
        .pma-pulse-dropdown button,
        .pma-profile-dropdown button,
        .portal-mobile-menu button,
        .client-views-tabs button,
        .client-views-tab,
        .edit-client-card-btn,
        .triage-client-card,
        .refresh-btn {
          transform: none !important;
          filter: none !important;
        }
        .portal-scroll-x {
          overflow-x: auto;
          -webkit-overflow-scrolling: touch;
          scrollbar-width: thin;
        }
        @media (min-width: 769px) {
          .pulse-outside-table-scroll.is-scroll-enabled {
            scrollbar-gutter: stable;
            scrollbar-width: thin;
            scrollbar-color: #cbd5e1 transparent;
          }
          .pulse-outside-table-scroll.is-scroll-enabled::-webkit-scrollbar {
            width: 10px;
            height: 10px;
          }
          .pulse-outside-table-scroll.is-scroll-enabled::-webkit-scrollbar-track {
            background: transparent;
          }
          .pulse-outside-table-scroll.is-scroll-enabled::-webkit-scrollbar-thumb {
            background-color: #cbd5e1;
            border-radius: 999px;
            border: 2px solid transparent;
            background-clip: content-box;
          }
          .pulse-outside-table-scroll.is-scroll-enabled::-webkit-scrollbar-thumb:hover {
            background-color: #94a3b8;
          }
        }
        @media (max-width: 768px) {
          .pulse-outside-table-scroll {
            width: 100% !important;
            margin-right: 0 !important;
            overflow-y: visible !important;
            max-height: none !important;
          }
        }
        @media (max-width: 768px), (orientation: landscape) and (max-height: 520px) and (max-width: 1024px) {
          .portal-kpi-grid,
          .cashflow-kpi-strip {
            display: none !important;
          }
        }
        @keyframes triage-spin {
          0% {
            transform: rotate(0deg);
          }
          100% {
            transform: rotate(360deg);
          }
        }
        @keyframes pulse-spin {
          0% {
            transform: rotate(0deg);
          }
          100% {
            transform: rotate(360deg);
          }
        }
        @keyframes spin {
          0% {
            transform: rotate(0deg);
          }
          100% {
            transform: rotate(360deg);
          }
        }
        @keyframes pulse-calm-breathe {
          0%, 100% {
            opacity: 1;
          }
          50% {
            opacity: 0.35;
          }
        }
        .pulse-skeleton {
          position: relative;
          background-color: #e2e8f0 !important;
          animation: pulse-calm-breathe 1.8s ease-in-out infinite !important;
          animation-delay: var(--pulse-skeleton-delay, 0s) !important;
        }
        .pulse-skeleton.pulse-skeleton-blue {
          background-color: #dbeafe !important;
        }
        .pulse-skeleton.pulse-skeleton-dark {
          background-color: rgba(255, 255, 255, 0.35) !important;
        }
        @keyframes pulse-toast-enter {
          0% {
            opacity: 0;
            transform: translateY(10px) scale(0.98);
          }
          100% {
            opacity: 1;
            transform: translateY(0) scale(1);
          }
        }
        .pulse-toast-item {
          animation: pulse-toast-enter 0.18s cubic-bezier(0.16, 1, 0.3, 1);
        }
        @keyframes pma-alert-badge-pop {
          0% {
            opacity: 0;
            transform: translateY(-4px) scale(0.92);
          }
          100% {
            opacity: 1;
            transform: translateY(0) scale(1);
          }
        }
        @keyframes pma-alert-updated-pulse {
          0% {
            box-shadow: 0 0 0 0 rgba(245, 158, 11, 0.35);
            background-color: #fffbeb;
            border-color: #f59e0b;
          }
          45% {
            box-shadow: 0 0 0 5px rgba(245, 158, 11, 0);
            background-color: #fffbeb;
            border-color: #f59e0b;
          }
          100% {
            box-shadow: 0 0 0 0 rgba(245, 158, 11, 0);
          }
        }
        .pma-alert-exit-badge {
          animation: pma-alert-badge-pop 160ms cubic-bezier(0.16, 1, 0.3, 1);
        }
        .pma-alert-updated-pulse {
          animation: pma-alert-updated-pulse 1000ms ease-out;
        }
        @media (prefers-reduced-motion: reduce) {
          .pulse-toast-host {
            transition: none !important;
          }
          .pulse-toast-item {
            animation: none !important;
          }
          .pma-alert-exit-wrapper,
          .pma-triage-detail-card {
            transition: opacity 150ms ease, grid-template-rows 150ms ease !important;
            transform: none !important;
          }
          .pma-alert-exit-card {
            transition: background-color 150ms ease, border-color 150ms ease, box-shadow 150ms ease !important;
          }
          .pma-alert-exit-badge,
          .pma-alert-updated-pulse {
            animation: none !important;
          }
        }
      `}</style>
      <div className={`${kumbhSans.className} ${kumbhSans.variable}`} style={{ fontFamily: "var(--font-pulse-sans)" }}>
        <AppGlobalsProvider>
          <ErrorBoundary resetKey={router?.asPath || ""} fallbackTitle="Something went wrong">
            <Component {...pageProps} />
          </ErrorBoundary>
          <ModalEscapeHost />
          <ToastHost />
          <ErrorBoundary silent resetKey={router?.asPath || ""}>
            <MobileNativeRuntime />
          </ErrorBoundary>
        </AppGlobalsProvider>
      </div>
    </>
  );
}

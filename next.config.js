/** @type {import('next').NextConfig} */
const nextConfig = {
  distDir: process.env.NEXT_DIST_DIR || ".next",
  reactStrictMode: true,
  images: { unoptimized: true },
  cacheMaxMemorySize: 52 * 1024 * 1024,
  devIndicators: false,
  serverExternalPackages: ["@resvg/resvg-js"],
  outputFileTracingIncludes: {
    "/api/triage": [
      "./assets/fonts/**/*",
      "./services/mgmtRepTemplateStyles.json",
      "./services/mgmtRepTemplateLabels.json",
    ],
    "/api/cron": [
      "./assets/fonts/**/*",
      "./services/mgmtRepTemplateStyles.json",
      "./services/mgmtRepTemplateLabels.json",
    ],
    "/api/pma/master-engine": [
      "./assets/fonts/**/*",
      "./services/mgmtRepTemplateStyles.json",
      "./services/mgmtRepTemplateLabels.json",
    ],
    "/api/pma/eom-cross-check": [
      "./assets/fonts/**/*",
      "./services/mgmtRepTemplateStyles.json",
      "./services/mgmtRepTemplateLabels.json",
    ],
  },
  async headers() {
    const isProd = process.env.NODE_ENV === "production";
    const scriptSrc = isProd
      ? "script-src 'self' 'unsafe-inline' https://accounts.google.com https://apis.google.com https://www.gstatic.com https://login.microsoftonline.com"
      : "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://accounts.google.com https://apis.google.com https://www.gstatic.com https://login.microsoftonline.com";
    const cspHeader = [
      "default-src 'self'",
      scriptSrc,
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://www.gstatic.com",
      "font-src 'self' data: https://fonts.gstatic.com",
      "img-src 'self' data: blob: https://*.pulsedashboard.co.uk https://pulsedashboard.co.uk https://*.google.com https://*.gstatic.com https://*.googleusercontent.com https://*.supabase.co",
      "connect-src 'self' https://app.pulsedashboard.co.uk https://pulsedashboard.co.uk https://pma.pulsedashboard.co.uk https://accounts.google.com https://apis.google.com https://www.googleapis.com https://content.googleapis.com https://docs.google.com https://login.microsoftonline.com",
      "frame-src 'self' https://accounts.google.com https://docs.google.com https://drive.google.com https://content.googleapis.com https://login.microsoftonline.com",
      "frame-ancestors 'self'",
      "worker-src 'self' blob:",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join("; ");

    return [
      {
        source: "/:path*",
        headers: [
          { key: "Content-Security-Policy", value: cspHeader },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
      {
        source: "/pulselogo-transparent.png",
        headers: [
          { key: "Cache-Control", value: "public, max-age=604800, stale-while-revalidate=2592000" },
        ],
      },
      {
        source: "/pulselogo-pma.png",
        headers: [
          { key: "Cache-Control", value: "public, max-age=604800, stale-while-revalidate=2592000" },
        ],
      },
      {
        source: "/pulselogo.png",
        headers: [
          { key: "Cache-Control", value: "public, max-age=604800, stale-while-revalidate=2592000" },
        ],
      },
      {
        source: "/pulsefavicon.png",
        headers: [
          { key: "Cache-Control", value: "public, max-age=604800, stale-while-revalidate=2592000" },
        ],
      },
    ];
  },
  async redirects() {
    return [
      {
        source: "/",
        destination: "/pma",
        permanent: false,
      },
      {
        source: "/portal",
        destination: "/pulse",
        permanent: false,
      },
      {
        source: "/alerts",
        destination: "/pma/alerts",
        permanent: false,
      },
      {
        source: "/triage",
        destination: "/pma",
        permanent: false,
      },
    ];
  },
  async rewrites() {
    return [
      {
        source: "/.well-known/apple-app-site-association",
        destination: "/api/well-known/apple-app-site-association",
      },
      {
        source: "/.well-known/assetlinks.json",
        destination: "/api/well-known/assetlinks",
      },
      {
        source: "/pma/alerts",
        destination: "/PMA/alerts",
      },
      {
        source: "/pma",
        destination: "/PMA",
      },
    ];
  },
};

export default nextConfig;
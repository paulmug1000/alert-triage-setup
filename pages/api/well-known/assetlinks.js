/**
 * Android App Links Digital Asset Links document
 * Rewritten from /.well-known/assetlinks.json
 */
export default function handler(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const packageName = String(process.env.ANDROID_APP_PACKAGE_NAME || "uk.co.pulsedashboard.app").trim();
  const fingerprints = String(process.env.ANDROID_SHA256_CERT_FINGERPRINTS || "")
    .split(",")
    .map((fp) => fp.trim())
    .filter(Boolean);

  const payload =
    fingerprints.length > 0
      ? [
          {
            relation: ["delegate_permission/common.handle_all_urls"],
            target: {
              namespace: "android_app",
              package_name: packageName,
              sha256_cert_fingerprints: fingerprints,
            },
          },
        ]
      : [];

  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=3600");
  return res.status(200).json(payload);
}

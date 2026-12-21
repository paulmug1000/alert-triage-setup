/**
 * Apple Universal Links association document
 * Rewritten from /.well-known/apple-app-site-association
 */
export default function handler(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const teamId = String(process.env.APPLE_TEAM_ID || "").trim();
  const bundleId = String(process.env.MOBILE_IOS_BUNDLE_ID || "uk.co.pulsedashboard.app").trim();
  const appId = teamId ? `${teamId}.${bundleId}` : bundleId;

  const payload = {
    applinks: {
      apps: [],
      details: [
        {
          appIDs: teamId ? [appId] : [],
          paths: [
            "/pma",
            "/pma/*",
            "/pulse",
            "/pulse/*",
            "/mobile-auth-callback",
            "/mobile-auth-callback/*",
          ],
        },
      ],
    },
    webcredentials: {
      apps: teamId ? [appId] : [],
    },
  };

  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=3600");
  return res.status(200).json(payload);
}

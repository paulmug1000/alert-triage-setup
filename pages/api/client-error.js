import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../services/authService";
import { recordUiCrashEvent } from "../../services/apiErrorTelemetryService";
import { assertTrustedOrigin } from "../../utils/helpers";
import { SYSTEM_VERSION } from "../../config/version";

const CHUNK_ERR_RE = /ChunkLoadError|Loading chunk \d+ failed|Failed to fetch dynamically imported module/i;
const BENIGN_BROWSER_NOISE_RE = /ResizeObserver loop (?:completed with undelivered notifications|limit exceeded)/i;

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }

  if (!assertTrustedOrigin(req, res)) {
    return;
  }

  const clientIp = getTrustedClientIp(req);
  let sessionUser = null;
  try {
    sessionUser = await resolveLiveSessionUser(req, res);
  } catch {
    sessionUser = null;
  }

  if (!sessionUser) {
    const anonRl = await checkRateLimit("ui_client_crash_anon", clientIp, 5, 60);
    if (!anonRl.allowed) {
      return res.status(429).json({ success: false, error: "Too many error reports" });
    }
    return res.status(202).json({ success: true, ignored: "unauthenticated" });
  }

  const rl = await checkRateLimit("ui_client_crash", `${clientIp}:${sessionUser.email || ""}`, 15, 60);
  if (!rl.allowed) {
    return res.status(429).json({ success: false, error: "Too many error reports" });
  }

  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const rawMessage = String(body.message || "UI render error").trim().slice(0, 200);
  if (CHUNK_ERR_RE.test(rawMessage) || BENIGN_BROWSER_NOISE_RE.test(rawMessage)) {
    return res.status(200).json({ success: true, ignored: "filtered_noise" });
  }

  const rawRoute = String(body.route || "/").trim().slice(0, 160);
  const rawComponent = String(body.componentStackTop || "").trim().slice(0, 120);
  const rawStack = String(body.stack || "").trim().slice(0, 600);
  const role = String(sessionUser.role || (sessionUser.isAdmin ? "Admin" : "User")).trim().slice(0, 32) || "User";

  await recordUiCrashEvent({
    route: rawRoute,
    error: rawMessage,
    component: rawComponent,
    stack: rawStack,
    role,
    release: SYSTEM_VERSION,
  });

  return res.status(200).json({ success: true });
}

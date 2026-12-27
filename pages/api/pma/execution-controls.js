/**
 * ============================================================================
 * GLOBAL EXECUTION CONTROLS API: /api/pma/execution-controls
 * ============================================================================
 * GET:  Returns the current global Automations & Alert sweeps toggle states.
 * POST: Updates `automationsEnabled` and/or `alertSweepsEnabled` in
 *       `public.system_config` and returns updated controls + systemHealth.
 *
 * Strictly Admin-only (`AGENTS.md` Rule 15).
 * ============================================================================
 */

import { waitUntil } from "@vercel/functions";
import { installSheetIdBoundary } from "../../../services/sheetTokenService.js";
import { resolveLiveSessionUser, checkRateLimit, getTrustedClientIp } from "../../../services/authService.js";
import { isReadOnlySession, getCanonicalAcSheetId } from "../../../services/userPermissions.js";
import { assertTrustedOrigin } from "../../../utils/helpers.js";
import {
  getGlobalExecutionControls,
  updateGlobalExecutionControls,
} from "../../../services/globalExecutionControlsService.js";
import {
  invalidateSystemHealthCache,
  getSystemHealthSummary,
} from "../../../services/systemHealthWatchdog.js";
import { logPmaActivity } from "../../../services/pmaLogger.js";

function buildControlsUpdateSummary_(controls, body = {}) {
  const parts = [];
  if (typeof body.automationsEnabled === "boolean") {
    parts.push(`Automations switched ${controls.automationsEnabled ? "on" : "off"}`);
  }
  if (typeof body.alertSweepsEnabled === "boolean") {
    parts.push(`Alert sweeps switched ${controls.alertSweepsEnabled ? "on" : "off"}`);
  }
  return parts.join("; ") || "Updated global execution controls";
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "private, no-store");

  const sessionUser = await resolveLiveSessionUser(req, res);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Active session required." });
  }

  installSheetIdBoundary(req, res, sessionUser);
  if (!sessionUser.isAdmin || isReadOnlySession(sessionUser)) {
    return res.status(403).json({
      success: false,
      error: "Forbidden: System administrator privileges required.",
    });
  }

  const rl = await checkRateLimit(
    "pma-execution-controls",
    sessionUser.email || getTrustedClientIp(req),
    60,
    60
  );
  if (!rl.allowed) {
    return res.status(429).json({
      success: false,
      error: "Too many requests. Please slow down.",
    });
  }

  if (req.method === "GET") {
    try {
      const controls = await getGlobalExecutionControls({ bypassCache: true });
      return res.status(200).json({ success: true, controls });
    } catch (err) {
      console.error("GET /api/pma/execution-controls error:", err);
      return res.status(500).json({
        success: false,
        error: err.message || "Failed to load global execution controls.",
      });
    }
  }

  if (req.method === "POST") {
    if (!assertTrustedOrigin(req, res)) return;

    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    const hasAuto = Object.prototype.hasOwnProperty.call(body, "automationsEnabled");
    const hasSweeps = Object.prototype.hasOwnProperty.call(body, "alertSweepsEnabled");

    if (!hasAuto && !hasSweeps) {
      return res.status(400).json({
        success: false,
        error: "At least one of automationsEnabled or alertSweepsEnabled is required.",
      });
    }
    if (hasAuto && typeof body.automationsEnabled !== "boolean") {
      return res.status(400).json({
        success: false,
        error: "automationsEnabled must be a boolean.",
      });
    }
    if (hasSweeps && typeof body.alertSweepsEnabled !== "boolean") {
      return res.status(400).json({
        success: false,
        error: "alertSweepsEnabled must be a boolean.",
      });
    }

    try {
      const actor = sessionUser.email || "Admin";
      const controls = await updateGlobalExecutionControls({
        automationsEnabled: hasAuto ? body.automationsEnabled : undefined,
        alertSweepsEnabled: hasSweeps ? body.alertSweepsEnabled : undefined,
        updatedBy: actor,
      });

      invalidateSystemHealthCache();
      const systemHealth = await getSystemHealthSummary({ bypassCache: true }).catch(() => null);

      const logP = logPmaActivity({
        automationCommanderSheetId: getCanonicalAcSheetId(),
        clientName: "Global",
        category: "SYSTEM",
        action: "GLOBAL_EXECUTION_CONTROLS_UPDATED",
        summary: buildControlsUpdateSummary_(controls, body),
        details: controls,
        userEmail: actor,
      }).catch(() => { });
      if (process.env.VERCEL && typeof waitUntil === "function") {
        try { waitUntil(logP); } catch {}
      } else {
        await logP;
      }

      return res.status(200).json({
        success: true,
        controls,
        ...(systemHealth ? { systemHealth } : {}),
      });
    } catch (err) {
      console.error("POST /api/pma/execution-controls error:", err);
      return res.status(500).json({
        success: false,
        error: err.message || "Failed to update global execution controls.",
      });
    }
  }

  res.setHeader("Allow", "GET, POST");
  return res.status(405).json({ success: false, error: "Method not allowed." });
}

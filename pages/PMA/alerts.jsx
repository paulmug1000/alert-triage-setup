import TriageSystem from "../triage";
import { getSsrLiveSessionUser, canSsrUserAccessPma, getSsrInitialPmaData } from "../../services/ssrSession";
import { pickInitialPmaQuery } from "../../utils/pmaPageTitle";
import { sanitizeAuthReturnTo } from "../../utils/portalUrlState";

export default function PMAAlertsPage({
  initialUser = null,
  initialClients = [],
  initialIntegrations = null,
  initialExecutionControls = null,
  initialAlertSummary = null,
  initialQuery = null,
}) {
  return (
    <TriageSystem
      initialNav="alerts"
      onBack={() => {}}
      initialUser={initialUser}
      initialClients={initialClients}
      initialIntegrations={initialIntegrations}
      initialExecutionControls={initialExecutionControls}
      initialAlertSummary={initialAlertSummary}
      initialQuery={initialQuery}
    />
  );
}

export async function getServerSideProps(context) {
  // Redirect direct uppercase /PMA/alerts requests to canonical /pma/alerts without looping rewrites (Rule 10)
  try {
    const metaSym = Reflect.ownKeys(context.req || {}).find(
      (k) => typeof k === "symbol" && /Next(?:Internal)?RequestMeta/.test(String(k))
    );
    const initURL = metaSym ? context.req[metaSym]?.initURL : "";
    if (initURL) {
      const parsed = new URL(String(initURL), "http://localhost");
      if (/^\/PMA(?=[/?#]|$)/.test(parsed.pathname)) {
        return {
          redirect: {
            destination: `${parsed.pathname.replace(/^\/PMA/, "/pma")}${parsed.search}`,
            permanent: false,
          },
        };
      }
    }
  } catch { }
  const rawTab = Array.isArray(context.query?.tab) ? context.query.tab[0] : context.query?.tab;
  if (rawTab === "overdue" || rawTab === "stale") {
    const rawClient = Array.isArray(context.query?.client) ? context.query.client[0] : context.query?.client;
    const cleanClient = typeof rawClient === "string" ? rawClient.trim() : "";
    return {
      redirect: {
        destination: cleanClient ? `/pma?manage=${encodeURIComponent(cleanClient)}` : "/pma",
        permanent: false,
      },
    };
  }
  const sessionUser = await getSsrLiveSessionUser(context.req, context.res);
  const rawResetToken = Array.isArray(context.query?.reset_token)
    ? context.query.reset_token[0]
    : context.query?.reset_token;
  const initialResetToken = typeof rawResetToken === "string" ? rawResetToken.trim() : "";
  if (!sessionUser) {
    const loginParams = new URLSearchParams();
    for (const k of ["reset_token", "auth_error", "email", "provider"]) {
      const raw = Array.isArray(context.query?.[k]) ? context.query[k][0] : context.query?.[k];
      if (typeof raw === "string" && raw.trim()) {
        loginParams.set(k, raw.trim());
      }
    }
    const rawResolved = String(context.resolvedUrl || "/pma/alerts").replace(/^\/PMA(?=[/?#]|$)/, "/pma");
    const safeNext = sanitizeAuthReturnTo(rawResolved, { allowPma: true });
    if (safeNext && safeNext.startsWith("/pma") && !initialResetToken) {
      loginParams.set("next", safeNext);
    }
    const qs = loginParams.toString();
    return {
      redirect: {
        destination: qs ? `/pulse?${qs}` : "/pulse",
        permanent: false,
      },
    };
  }
  if (!canSsrUserAccessPma(sessionUser)) {
    const dest = initialResetToken
      ? `/pulse?reset_token=${encodeURIComponent(initialResetToken)}`
      : "/pulse";
    return {
      redirect: {
        destination: dest,
        permanent: false,
      },
    };
  }
  const {
    initialClients,
    initialIntegrations,
    initialExecutionControls = null,
    initialAlertSummary = null,
  } = await getSsrInitialPmaData(sessionUser);
  return {
    props: {
      initialUser: sessionUser || null,
      initialClients: initialClients || [],
      initialIntegrations: initialIntegrations || null,
      initialExecutionControls: initialExecutionControls || null,
      initialAlertSummary: initialAlertSummary || null,
      initialQuery: pickInitialPmaQuery(context.query),
    },
  };
}

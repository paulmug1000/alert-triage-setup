import Head from "next/head";
import TriageSystem from "../triage";
import { getSsrLiveSessionUser, canSsrUserAccessPma, getSsrInitialPmaData } from "../../services/ssrSession";
import { pickInitialPmaQuery } from "../../utils/pmaPageTitle";
import { sanitizeAuthReturnTo } from "../../utils/portalUrlState";

export default function PMAPage({
  initialUser = null,
  initialClients = [],
  initialIntegrations = null,
  initialExecutionControls = null,
  initialAlertSummary = null,
  initialQuery = null,
  initialResetToken = "",
}) {
  return (
    <>
      <Head>
        <meta name="description" content="Pulse - the agency finance dashboard" />
        <meta property="og:type" content="website" />
        <meta property="og:site_name" content="Pulse" />
        <meta property="og:title" content="Pulse" />
        <meta property="og:description" content="The agency finance dashboard" />
        <meta name="twitter:card" content="summary" />
        <meta name="twitter:title" content="Pulse" />
        <meta name="twitter:description" content="The agency finance dashboard" />
      </Head>
      <TriageSystem
        onBack={() => { }}
        initialNav={undefined}
        initialUser={initialUser}
        initialClients={initialClients}
        initialIntegrations={initialIntegrations}
        initialExecutionControls={initialExecutionControls}
        initialAlertSummary={initialAlertSummary}
        initialQuery={initialQuery}
        initialResetToken={initialResetToken}
      />
    </>
  );
}

export async function getServerSideProps(context) {
  // Redirect direct uppercase /PMA requests to canonical /pma without looping /pma -> /PMA rewrites (Rule 10)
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
  const rawNav = Array.isArray(context.query?.nav) ? context.query.nav[0] : context.query?.nav;
  const rawTab = Array.isArray(context.query?.tab) ? context.query.tab[0] : context.query?.tab;
  if (rawNav === "alerts" && (rawTab === "overdue" || rawTab === "stale")) {
    const rawClient = Array.isArray(context.query?.client) ? context.query.client[0] : context.query?.client;
    const cleanClient = typeof rawClient === "string" ? rawClient.trim() : "";
    return {
      redirect: {
        destination: cleanClient ? `/pma?manage=${encodeURIComponent(cleanClient)}` : "/pma",
        permanent: false,
      },
    };
  }
  const rawResetToken = Array.isArray(context.query?.reset_token)
    ? context.query.reset_token[0]
    : context.query?.reset_token;
  const initialResetToken = typeof rawResetToken === "string" ? rawResetToken.trim() : "";
  const sessionUser = await getSsrLiveSessionUser(context.req, context.res);
  if (!sessionUser) {
    const loginParams = new URLSearchParams();
    for (const k of ["reset_token", "auth_error", "email", "provider"]) {
      const raw = Array.isArray(context.query?.[k]) ? context.query[k][0] : context.query?.[k];
      if (typeof raw === "string" && raw.trim()) {
        loginParams.set(k, raw.trim());
      }
    }
    const rawResolved = String(context.resolvedUrl || "/pma").replace(/^\/PMA(?=[/?#]|$)/, "/pma");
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
      initialResetToken,
    },
  };
}

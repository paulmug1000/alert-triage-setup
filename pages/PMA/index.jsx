import Head from "next/head";
import TriageSystem from "../triage";
import { getSsrLiveSessionUser, canSsrUserAccessPma, getSsrInitialPmaData } from "../../services/ssrSession";
import { pickInitialPmaQuery } from "../../utils/pmaPageTitle";

export default function PMAPage({
  initialUser = null,
  initialClients = [],
  initialIntegrations = null,
  initialExecutionControls = null,
  initialQuery = null,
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
        initialQuery={initialQuery}
      />
    </>
  );
}

export async function getServerSideProps(context) {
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
  const sessionUser = await getSsrLiveSessionUser(context.req, context.res);
  if (sessionUser && !canSsrUserAccessPma(sessionUser)) {
    return {
      redirect: {
        destination: "/pulse",
        permanent: false,
      },
    };
  }
  const {
    initialClients,
    initialIntegrations,
    initialExecutionControls = null,
  } = await getSsrInitialPmaData(sessionUser);
  return {
    props: {
      initialUser: sessionUser || null,
      initialClients: initialClients || [],
      initialIntegrations: initialIntegrations || null,
      initialExecutionControls: initialExecutionControls || null,
      initialQuery: pickInitialPmaQuery(context.query),
    },
  };
}

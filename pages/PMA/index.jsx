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

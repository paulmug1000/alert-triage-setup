import Head from "next/head";
import TriageSystem from "../triage";
import { getSsrLiveSessionUser, canSsrUserAccessPma, getSsrInitialPmaData } from "../../services/ssrSession";

export default function PMAAlertsPage({
  initialUser = null,
  initialClients = [],
  initialIntegrations = null,
  initialExecutionControls = null,
}) {
  return (
    <>
      <Head>
        <title>Alerts - Pulse Management Area</title>
      </Head>
      <TriageSystem
        initialNav="alerts"
        onBack={() => {}}
        initialUser={initialUser}
        initialClients={initialClients}
        initialIntegrations={initialIntegrations}
        initialExecutionControls={initialExecutionControls}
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
    },
  };
}

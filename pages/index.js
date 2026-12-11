import { useEffect } from "react";
import { useRouter } from "next/router";
import Head from "next/head";

export default function Index() {
  const router = useRouter();

  useEffect(() => {
    const qs = typeof window !== "undefined" ? (window.location.search || "") : "";
    router.replace(`/pma${qs}`);
  }, [router]);

  return (
    <>
      <Head>
        <title>PMA - Pulse Management Area</title>
        <meta name="description" content="Pulse - the agency finance dashboard" />
        <meta property="og:type" content="website" />
        <meta property="og:site_name" content="Pulse" />
        <meta property="og:title" content="Pulse" />
        <meta property="og:description" content="The agency finance dashboard" />
        <meta name="twitter:card" content="summary" />
        <meta name="twitter:title" content="Pulse" />
        <meta name="twitter:description" content="The agency finance dashboard" />
      </Head>
    </>
  );
}

import { getSsrLiveSessionUser, canSsrUserAccessPma } from "../services/ssrSession";

export async function getServerSideProps(context) {
  const user = await getSsrLiveSessionUser(context.req, context.res);
  if (user && !canSsrUserAccessPma(user)) {
    return {
      redirect: {
        destination: "/pulse",
        permanent: false,
      },
    };
  }

  const resolvedUrl = String(context?.resolvedUrl || "");
  const qIdx = resolvedUrl.indexOf("?");
  const qs = qIdx >= 0 ? resolvedUrl.slice(qIdx) : "";
  return {
    redirect: {
      destination: `/pma${qs}`,
      permanent: false,
    },
  };
}
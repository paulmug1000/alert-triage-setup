import { useEffect } from "react";
import { useRouter } from "next/router";
import Head from "next/head";

export default function AlertsPage() {
  const router = useRouter();

  useEffect(() => {
    const qs = typeof window !== "undefined" ? (window.location.search || "") : "";
    router.replace(`/pma/alerts${qs}`);
  }, [router]);

  return (
    <>
      <Head>
        <title>PMA - Alerts</title>
      </Head>
    </>
  );
}

export async function getServerSideProps(context) {
  const resolvedUrl = String(context?.resolvedUrl || "");
  const qIdx = resolvedUrl.indexOf("?");
  const qs = qIdx >= 0 ? resolvedUrl.slice(qIdx) : "";
  return {
    redirect: {
      destination: `/pma/alerts${qs}`,
      permanent: false,
    },
  };
}

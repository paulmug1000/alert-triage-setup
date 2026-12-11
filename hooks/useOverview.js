import { useState } from "react";

export function useOverview() {
  const [overviewData, setOverviewData] = useState([]);
  const [overviewLoading, setOverviewLoading] = useState(false);

  const loadOverview = async () => {
    setOverviewLoading(false);
    setOverviewData([]);
  };

  return {
    overviewData, setOverviewData,
    overviewLoading, setOverviewLoading,
    loadOverview
  };
}
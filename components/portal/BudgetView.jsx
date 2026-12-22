import React from "react";
import BudgetViewBase from "../BudgetView";

export default function BudgetView({
  clientId = "",
  clientName = "",
  data = null,
  allFYData = null,
  keyData = null,
  currencySymbol = "",
  thousandsSeparator = "",
  user = null,
  isReadOnly = false,
  isLoading = false,
  error = null,
  onRefresh = null,
  onMutated = null,
  onVisibilityChanged = null,
  isSenior = false,
  showExpansionBreakdowns = true,
  showKpis = true,
  syncUrl = true,
}) {
  return (
    <BudgetViewBase
      surface="portal"
      portalClientId={clientId}
      portalClientName={clientName}
      data={data}
      allFYData={allFYData}
      keyData={keyData}
      portalCurrencySymbol={currencySymbol}
      portalThousandsSeparator={thousandsSeparator}
      portalUser={user}
      portalIsReadOnly={isReadOnly}
      isSenior={isSenior}
      isLoading={isLoading}
      error={error}
      onRefresh={onRefresh}
      onMutated={onMutated}
      onVisibilityChanged={onVisibilityChanged}
      showExpansionBreakdowns={showExpansionBreakdowns}
      showKpis={showKpis}
      syncUrl={syncUrl}
    />
  );
}

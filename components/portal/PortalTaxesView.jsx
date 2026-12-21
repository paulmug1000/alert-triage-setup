import React from "react";
import VATView from "../VATView";

export default function PortalTaxesView({
  clientId = "",
  clientName = "",
  currencySymbol = "£",
  thousandsSeparator = ",",
  user = null,
  isReadOnly = false,
  isSeniorRestricted = false,
  showKpis = true,
  syncUrl = true,
  externalReloadTick = 0,
}) {
  return (
    <VATView
      surface="portal"
      portalClientId={clientId}
      portalClientName={clientName}
      portalCurrencySymbol={currencySymbol}
      portalThousandsSeparator={thousandsSeparator}
      portalUser={user}
      portalIsReadOnly={isReadOnly}
      portalIsSeniorRestricted={isSeniorRestricted}
      showKpis={showKpis}
      syncUrl={syncUrl}
      externalReloadTick={externalReloadTick}
    />
  );
}

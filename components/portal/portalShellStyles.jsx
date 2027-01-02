import React from "react";

export const dropdownMenuStyle = {
  position: "absolute",
  top: "calc(100% + 4px)",
  left: 0,
  background: "#ffffff",
  border: "1px solid #e2e8f0",
  borderRadius: "8px",
  boxShadow: "0 10px 25px -5px rgba(0, 0, 0, 0.15)",
  display: "flex",
  flexDirection: "column",
  minWidth: "190px",
  zIndex: 1100,
  overflow: "hidden"
};

export const dropdownItemStyle = (isActive) => ({
  textAlign: "left",
  padding: "0.65rem 1rem",
  border: "none",
  background: isActive ? "#0047AB" : "transparent",
  color: isActive ? "#ffffff" : "#0047AB",
  fontSize: "var(--pma-text-md, 14px)",
  fontWeight: isActive ? 700 : 500,
  cursor: "pointer",
  transition: "background 0.15s ease",
  fontFamily: "inherit",
  whiteSpace: "nowrap",
  textDecoration: "none",
  display: "block",
  boxSizing: "border-box"
});

export const mobileNavItemStyle = (isActive) => ({
  background: isActive ? "#ffffff" : "rgba(255, 255, 255, 0.12)",
  color: isActive ? "#0047AB" : "#ffffff",
  border: "1px solid transparent",
  padding: "0.75rem 1rem",
  borderRadius: "6px",
  fontSize: "16px",
  fontWeight: 700,
  textAlign: "left",
  cursor: "pointer",
  textDecoration: "none",
  display: "block",
  boxSizing: "border-box"
});

export const mobileSectionButtonStyle = (isActive, isExpanded) => ({
  background: isExpanded
    ? isActive
      ? "rgba(255, 255, 255, 0.22)"
      : "rgba(255, 255, 255, 0.2)"
    : isActive
      ? "#ffffff"
      : "rgba(255, 255, 255, 0.12)",
  color: isActive && !isExpanded ? "#0047AB" : "#ffffff",
  border: isExpanded
    ? isActive
      ? "1px solid rgba(255, 255, 255, 0.45)"
      : "1px solid rgba(255, 255, 255, 0.28)"
    : "1px solid transparent",
  padding: "0.75rem 1rem",
  borderRadius: "6px",
  fontSize: "16px",
  fontWeight: 700,
  textAlign: "left",
  cursor: "pointer",
  width: "100%",
  fontFamily: "inherit",
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "0.5rem",
  boxSizing: "border-box",
  transition: "background 0.15s ease, border-color 0.15s ease, color 0.15s ease"
});

export const mobileSubListStyle = {
  display: "flex",
  flexDirection: "column",
  gap: "0.25rem",
  marginTop: "0.3rem",
  marginLeft: "0.5rem",
  paddingLeft: "0.65rem",
  borderLeft: "2px solid rgba(255, 255, 255, 0.24)"
};

export const renderMobileChevron = (isExpanded) => (
  <svg
    width="16"
    height="16"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    style={{
      flexShrink: 0,
      opacity: 0.85,
      transform: isExpanded ? "rotate(180deg)" : "rotate(0deg)",
      transition: "transform 0.18s ease"
    }}
  >
    <polyline points="6 9 12 15 18 9" />
  </svg>
);

export const mobileSubItemStyle = (isActive) => ({
  background: isActive ? "#ffffff" : "transparent",
  color: isActive ? "#0047AB" : "#ffffff",
  border: "none",
  padding: "0.6rem 1rem",
  borderRadius: "6px",
  fontSize: "15px",
  fontWeight: isActive ? 700 : 500,
  textAlign: "left",
  cursor: "pointer",
  textDecoration: "none",
  display: "block",
  boxSizing: "border-box"
});

export const nativeTabBtnStyle = (isActive) => ({
  flex: 1,
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  gap: "3px",
  padding: "8px 4px",
  background: "none",
  border: "none",
  color: isActive ? "#0047AB" : "#64748b",
  fontSize: "var(--pma-text-2xs, 10.5px)",
  fontWeight: isActive ? 700 : 500,
  fontFamily: "inherit",
  cursor: "pointer",
  minHeight: "54px",
});

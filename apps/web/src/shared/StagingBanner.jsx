import React from "react";
import { STAGING_BANNER_TEXT, stagingBannerVisible } from "./stagingBanner.js";

// Outside App (see main.jsx) so it shows on every route. Pinned to the top and pushes the page down by its own height.
export default function StagingBanner() {
  const visible = stagingBannerVisible({ flag: import.meta.env.VITE_STAGING_BANNER, hostname: typeof window === "undefined" ? "" : window.location.hostname });
  React.useEffect(() => {
    if (!visible) return undefined;
    document.documentElement.style.setProperty("--loohar-staging-banner-height", "28px");
    document.body.style.paddingTop = "28px";
    return () => { document.body.style.paddingTop = ""; document.documentElement.style.removeProperty("--loohar-staging-banner-height"); };
  }, [visible]);
  if (!visible) return null;
  return (
    <div role="status" aria-label="Staging environment" data-testid="staging-banner"
      style={{ position: "fixed", top: 0, left: 0, right: 0, height: 28, zIndex: 2147483000, display: "flex", alignItems: "center", justifyContent: "center", background: "#b91c1c", color: "#fff", fontSize: 12, fontWeight: 700, letterSpacing: "0.06em", pointerEvents: "none" }}>
      {STAGING_BANNER_TEXT}
    </div>
  );
}

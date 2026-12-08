// Content-Security-Policy violation reports (report-only rollout). Reports come from visitors' browsers, so everything is treated as hostile:
// size-limited, reduced to a few short fields, and never stored with query strings, fragments, paths of blocked resources or any page content.
const DIRECTIVE = /^[a-z-]{3,40}$/;
const DISPOSITIONS = new Set(["report", "enforce"]);

function originOnly(value) {
  const text = String(value || "").slice(0, 2048);
  if (["inline", "eval", "data", "blob", "self", "wasm-eval", "trusted-types-sink"].includes(text)) return text;
  try { const url = new URL(text); return /^https?:$|^wss?:$/.test(url.protocol) ? url.origin : url.protocol.replace(":", ""); } catch { return "unparsed"; }
}
function pathOnly(value) {
  try { return new URL(String(value || "").slice(0, 2048)).pathname.slice(0, 120); } catch { return "unparsed"; }
}
function normalize(entry) {
  const r = entry && typeof entry === "object" ? (entry["csp-report"] || entry.body || entry) : null;
  if (!r || typeof r !== "object") return null;
  const directive = String(r["effective-directive"] || r.effectiveDirective || r["violated-directive"] || r.violatedDirective || "").split(" ")[0].toLowerCase();
  if (!DIRECTIVE.test(directive)) return null;
  const disposition = String(r.disposition || "report").toLowerCase();
  return {
    directive,
    blocked: originOnly(r["blocked-uri"] || r.blockedURL || r.blockedUri),
    page: pathOnly(r["document-uri"] || r.documentURL || r.documentUri),
    disposition: DISPOSITIONS.has(disposition) ? disposition : "report"
  };
}

// Returns at most 10 sanitized violations from either report format (legacy report-uri object or Reporting API array).
export function summarizeCspReports(body) {
  const list = Array.isArray(body) ? body : [body];
  return list.slice(0, 10).map(normalize).filter(Boolean);
}

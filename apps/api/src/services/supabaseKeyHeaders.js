// Supabase has two kinds of server key. The older service_role key is a signed token and is sent in
// both headers. The newer secret key (sb_secret_...) is not a token: it goes in the apikey header
// only, and sending it as a Bearer token is refused with "Invalid Compact JWS".
export function supabaseKeyHeaders(key) {
  const value = String(key || "").trim();
  if (value.startsWith("sb_secret_")) return { apikey: value };
  return { apikey: value, Authorization: `Bearer ${value}` };
}

// A publishable key is meant for browsers and cannot do server work.
export function isPublishableSupabaseKey(key) {
  return String(key || "").trim().startsWith("sb_publishable_");
}

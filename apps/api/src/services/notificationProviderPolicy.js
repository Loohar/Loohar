import { currentEnvironmentName } from "./searchIndexPolicy.js";

// Hosted staging must never reach a real customer by e-mail or SMS, whatever the provider settings say.
// Only an explicitly non-production environment is forced to the "console" provider (messages are logged, not sent).
// An environment that sets no name is left alone, so a misconfigured production service never silently stops sending.
export const NON_PRODUCTION_ENVIRONMENTS = Object.freeze(["staging", "stage", "preview", "sandbox"]);

export function effectiveNotificationProvider(configured, env = process.env) {
  const wanted = String(configured || "console").trim().toLowerCase() || "console";
  return NON_PRODUCTION_ENVIRONMENTS.includes(currentEnvironmentName(env)) ? "console" : wanted;
}

// Signing-key provider for device commands. The service never handles key bytes directly: it asks a provider to sign and
// to verify, so a managed secrets service or KMS can hold the key and expose only sign/verify.
//
//   interface KeyProvider {
//     name: string
//     currentKeyId(): string
//     sign(payload: string): Promise<{ keyId: string, signature: string }>
//     verify(payload: string, keyId: string, signature: string): Promise<boolean>
//   }
//
// EnvKeyProvider reads a key from the environment and is for local development only: it refuses to run when
// NODE_ENV is "production" or the deployment environment is a hosted staging/preview one. KmsKeyProvider is a stub that
// documents the intended mapping and refuses to run until an owner-approved KMS is wired in.
import { createHmac, timingSafeEqual } from "node:crypto";

function unavailable(message) { const e = new Error(message); e.status = 503; e.code = "COMMAND_SIGNING_UNAVAILABLE"; return e; }

const HOSTED = ["staging", "stage", "preview", "sandbox", "production", "prod"];

export class EnvKeyProvider {
  constructor(env = process.env) { this.env = env; this.name = "env"; }
  assertAllowed() {
    const appEnv = String(this.env.APP_ENV || this.env.DEPLOY_ENV || "").toLowerCase();
    if (this.env.NODE_ENV === "production" || HOSTED.includes(appEnv)) throw unavailable("The environment key provider is for local development only. Configure a managed key service.");
    const key = this.env.DEVICE_COMMAND_SIGNING_KEY;
    if (!key || key.length < 32) throw unavailable("Remote commands are not configured.");
    return key;
  }
  currentKeyId() { return this.env.DEVICE_COMMAND_SIGNING_KEY_ID || "dev-1"; }
  async sign(payload) {
    const key = this.assertAllowed();
    return { keyId: this.currentKeyId(), signature: createHmac("sha256", key).update(payload).digest("hex") };
  }
  async verify(payload, keyId, signature) {
    try {
      const key = this.assertAllowed();
      if (keyId !== this.currentKeyId()) return false;
      const expected = createHmac("sha256", key).update(payload).digest();
      const given = Buffer.from(String(signature || ""), "hex");
      return expected.length === given.length && timingSafeEqual(expected, given);
    } catch { return false; }
  }
}

// Options (none purchased or configured here): AWS KMS (GenerateMac/VerifyMac with an HMAC key, or Sign with an ECC key),
// Google Cloud KMS (MacSign/MacVerify), Azure Key Vault (HMAC/sign keys), HashiCorp Vault transit (hmac/sign). Key ids map to
// KMS key versions so rotation keeps old commands verifiable until they expire.
export class KmsKeyProvider {
  constructor() { this.name = "kms"; }
  currentKeyId() { throw unavailable("No KMS provider is configured."); }
  async sign() { throw unavailable("No KMS provider is configured."); }
  async verify() { return false; }
}

export function deviceCommandKeyProvider(env = process.env) {
  return String(env.DEVICE_COMMAND_KEY_PROVIDER || "env").toLowerCase() === "kms" ? new KmsKeyProvider() : new EnvKeyProvider(env);
}

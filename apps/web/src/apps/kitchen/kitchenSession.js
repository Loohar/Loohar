// When an open kitchen screen must give up its orders: only when the server says this sign-in is no longer
// good. A dropped connection, a timeout or a server error is not a sign-out.
const ENDED_ACCESS_CODES = new Set([
  "AUTH_USER_INACTIVE", "AUTH_ACCOUNT_EXPIRED", "AUTH_TENANT_FORBIDDEN",
  "AUTH_PASSWORD_CHANGE_REQUIRED", "AUTH_MFA_ENROLLMENT_REQUIRED"
]);

export function kitchenSessionEnded(error) {
  const status = Number(error?.status || 0);
  return status === 401 || (status === 403 && ENDED_ACCESS_CODES.has(error?.code));
}

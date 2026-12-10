// PosDevice.revokedAt is the last time a device's access was cut: it is set by every revocation, moved
// forward by every reactivation, and never cleared. Anything signed for a device before that moment is dead.
export function deviceRevocationEpoch(device) {
  return device?.revokedAt ? new Date(device.revokedAt).getTime() : 0;
}

// Tokens carry the epoch of the device they were signed for and must match it exactly. Tokens signed before
// epochs existed carry none, so for those the signing time must be after the last cut. A device that was
// never revoked accepts them, which keeps working registers signed in across the deployment.
export function issuedSinceLastRevocation(claims, device) {
  const epoch = deviceRevocationEpoch(device);
  if (claims.deviceEpoch !== undefined) return claims.deviceEpoch === epoch;
  return !epoch || Number(claims.iat) * 1000 > epoch;
}

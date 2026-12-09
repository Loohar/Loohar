# Rolling back a release that has register PIN sign-in

## Why an older server cannot accept a PIN session
PIN access tokens are signed with a key derived for this purpose only. A server without PIN support cannot verify them and answers 401, even if every step below is skipped. PIN sessions are never given a refresh token. The register token has no session ID, so it is not a sign-in. The older server has no PIN sign-in route.

## Sequence
1. Set `POS_PIN_SIGNIN_ENABLED=false` on the API and wait for the restart. New PIN sign-ins get 503; existing PIN sessions get 401.
2. `DATABASE_URL=<that environment> node scripts/end-pos-pin-sessions.mjs`. It must report `Still open: 0`. This stops old sessions resuming when PIN sign-in is turned on again.
3. Redeploy the previous API and web build. Leave the database schema and all rows.
4. Check the API version, that a password sign-in works, and that `POST /api/device/staff-session` answers 404.
5. Record who did it, when, both commits and the output of step 2.

If steps 1 or 2 cannot run, step 3 is still safe against PIN token reuse. Run step 2 before enabling PIN sign-in again.

## Rehearsal
`scripts/rehearse-pos-pin-rollback.mjs` runs a real older build against a disposable local database. Run on 2026-12-08 against `4c4f0fe`: all checks passed. The same script against `a2450e9` failed at the first older-server check (200), which confirms the flaw this replaces.

Not covered: a rehearsal against production code `e554a2f`, hosted rollback, and card dispute entries being displayed by an older build.

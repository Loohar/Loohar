# Development state (2026-12-03)

## Branches and commits
| Branch | Commit | State |
|---|---|---|
| main / production web+API | f34e71f | live |
| loohar-hardening-1 | e554a2f | CI green, certified on staging (28/28); awaiting production approval |
| loohar-admin-recovery | cee135e (staging API on 5dae33d) | Super Admin and device fleet; staging only |
| control/autonomous | local only | release docs; never pushed |

## Staging
- API deployed at 5dae33d. Migrations through 20261207090000_device_fleet applied. Production has none of them.
- Temporary administrator accounts expired 2026-12-05; cleanup SQL at Release/STAGING_SUPER_ADMINS_CLEANUP.sql.

## Decisions
- Production releases only from small, separately certified branches; Super Admin work stays off production until approved.
- Account expiry is independent of the 15-minute access token and the 14-day refresh token.
- Hosted staging is a separate Vercel project with explicit deploys (see HOSTED_STAGING_PLAN.md).

## Next
Hardening release approval; hosted staging approvals; device dashboards and remote commands; financial corrections; mobile records (blocked on App Store Connect and Play Console).

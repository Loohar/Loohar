# Business continuity and disaster recovery

Status 2026-12-03. Evidence is what the owner observed or tests recorded; nothing below has been restored in a drill.

## Backups (production database, Supabase project mgqeamdtcqhhcqqnyinb)
- Daily physical backups on; eight visible; latest 2026-12-03 04:09:29 UTC (owner-confirmed from the dashboard).
- Point-in-time recovery: NOT enabled. Recovery granularity is one day. Outstanding improvement; enabling it is a paid add-on and needs owner approval.
- Storage objects (menu images, logos) are NOT included. No separate backup exists. Outstanding improvement: scheduled export of the storage buckets to a second location.
- Restore to a new project is available (beta). A restore exercise has never been run. Required: restore the latest backup to a new project, run the schema and row-count checks, record the elapsed time, then delete the restored project. Owner action in the Supabase dashboard; needs approval if it incurs cost.
## Application rollback
- API: Render manual deploy of the previous commit (current rollback target ff0e1c6). Release 2026-12-03 migrations are additive; the old code ignores the new tables, columns and enum value.
- Web: Vercel instant rollback to the previous production deployment.
- Database: do not restore over live data. For data loss, restore to a new project, compare, and reapply selected rows after owner approval.
## Incident response
1. Detect: /health, uptime workflow every 10 minutes opening a GitHub incident issue, owner reports. No error-reporting service and no alert routing to contact@loohar.com exist yet (backlog item).
2. Contain: disable affected feature or restaurant, rotate secrets if exposure is suspected.
3. Recover: roll back the application; follow the database rules above.
4. Record: release register entry with timeline, cause, fix and prevention.
## Open items
PITR, storage backups, restore drill, error monitoring, alert routing, status page, tested contact path for contact@loohar.com.

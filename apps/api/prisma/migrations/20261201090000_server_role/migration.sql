-- Adds the table-service role. Additive: no existing row changes.
-- Rollback note: code from before this migration cannot read a user or staff row whose role is
-- SERVER. Reassign any such rows to another role before rolling the application back. The enum value
-- itself can stay.
ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'SERVER' AFTER 'CASHIER';

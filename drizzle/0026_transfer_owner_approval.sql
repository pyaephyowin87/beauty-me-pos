ALTER TABLE stock_transfers ADD COLUMN approved_by TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE stock_transfers ADD COLUMN approved_at INTEGER;
--> statement-breakpoint
ALTER TABLE stock_transfers ADD COLUMN rejected_by TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE stock_transfers ADD COLUMN rejected_at INTEGER;
--> statement-breakpoint
ALTER TABLE stock_transfers ADD COLUMN reject_reason TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
CREATE TABLE stock_transfer_approval_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  transfer_id INTEGER NOT NULL REFERENCES stock_transfers(id),
  action TEXT NOT NULL,
  actor_name TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

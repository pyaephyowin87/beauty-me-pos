ALTER TABLE sales ADD COLUMN shipping_status TEXT NOT NULL DEFAULT 'ordered';
--> statement-breakpoint
ALTER TABLE sales ADD COLUMN created_by TEXT NOT NULL DEFAULT '';

ALTER TABLE leave_requests ADD COLUMN submitted_by text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE leave_requests ADD COLUMN submitted_by_id integer;

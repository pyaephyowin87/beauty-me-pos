ALTER TABLE staff_users ADD COLUMN is_permanent integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE staff_users ADD COLUMN leave_start_date text;
--> statement-breakpoint
CREATE TABLE leave_requests (
  id integer PRIMARY KEY AUTOINCREMENT,
  user_id integer NOT NULL REFERENCES staff_users(id),
  type text NOT NULL DEFAULT 'annual',
  start_date text NOT NULL,
  end_date text NOT NULL,
  days real NOT NULL DEFAULT 0,
  is_half_day integer NOT NULL DEFAULT 0,
  reason text NOT NULL DEFAULT '',
  clinic_fee integer NOT NULL DEFAULT 0,
  attachment_blob_key text,
  attachment_name text NOT NULL DEFAULT '',
  attachment_mime text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending',
  paid_days real NOT NULL DEFAULT 0,
  unpaid_days real NOT NULL DEFAULT 0,
  decided_by text NOT NULL DEFAULT '',
  decided_by_id integer,
  decided_at integer,
  reject_reason text NOT NULL DEFAULT '',
  created_at integer NOT NULL,
  updated_at integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX leave_requests_user_idx ON leave_requests (user_id, start_date);
--> statement-breakpoint
CREATE INDEX leave_requests_status_idx ON leave_requests (status, start_date);
--> statement-breakpoint
ALTER TABLE payslips ADD COLUMN leave_paid_days real NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE payslips ADD COLUMN leave_unpaid_days real NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE payslips ADD COLUMN clinic_reimbursement integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE payslips ADD COLUMN annual_leave_payout_days real NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE payslips ADD COLUMN annual_leave_payout_amount integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE payslips ADD COLUMN annual_leave_payout_applied integer NOT NULL DEFAULT 0;

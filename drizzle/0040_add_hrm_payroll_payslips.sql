ALTER TABLE staff_users ADD COLUMN ot_level text NOT NULL DEFAULT 'junior';
--> statement-breakpoint
ALTER TABLE staff_users ADD COLUMN transportation_allowance integer NOT NULL DEFAULT 30000;
--> statement-breakpoint
ALTER TABLE staff_users ADD COLUMN attendance_allowance integer NOT NULL DEFAULT 30000;
--> statement-breakpoint
CREATE TABLE payslips (
  id integer PRIMARY KEY AUTOINCREMENT,
  user_id integer NOT NULL REFERENCES staff_users(id),
  period text NOT NULL,
  basic integer NOT NULL DEFAULT 0,
  transportation_allowance integer NOT NULL DEFAULT 30000,
  attendance_allowance integer NOT NULL DEFAULT 30000,
  ot_level text NOT NULL DEFAULT 'junior',
  late_rate_per_min integer NOT NULL DEFAULT 50,
  early_out_rate_per_min integer NOT NULL DEFAULT 50,
  work_days_per_month integer NOT NULL DEFAULT 26,
  transportation_min_percent integer NOT NULL DEFAULT 80,
  time_ot_rate_per_hour integer NOT NULL DEFAULT 2000,
  day_ot_rate_per_hour integer NOT NULL DEFAULT 3000,
  present_days real NOT NULL DEFAULT 0,
  unpaid_leave_days real NOT NULL DEFAULT 0,
  paid_leave_days real NOT NULL DEFAULT 0,
  late_minutes integer NOT NULL DEFAULT 0,
  early_out_minutes integer NOT NULL DEFAULT 0,
  time_ot_minutes integer NOT NULL DEFAULT 0,
  day_ot_minutes integer NOT NULL DEFAULT 0,
  target_bonus integer NOT NULL DEFAULT 0,
  extra_earnings_json text NOT NULL DEFAULT '[]',
  extra_deductions_json text NOT NULL DEFAULT '[]',
  fines_json text NOT NULL DEFAULT '[]',
  adjustment integer NOT NULL DEFAULT 0,
  note text NOT NULL DEFAULT '',
  transportation_paid integer NOT NULL DEFAULT 0,
  attendance_paid integer NOT NULL DEFAULT 0,
  time_ot_paid_minutes integer NOT NULL DEFAULT 0,
  day_ot_paid_minutes integer NOT NULL DEFAULT 0,
  time_ot_amount integer NOT NULL DEFAULT 0,
  day_ot_amount integer NOT NULL DEFAULT 0,
  late_deduction integer NOT NULL DEFAULT 0,
  early_out_deduction integer NOT NULL DEFAULT 0,
  unpaid_leave_deduction integer NOT NULL DEFAULT 0,
  fine_total integer NOT NULL DEFAULT 0,
  total_earnings integer NOT NULL DEFAULT 0,
  total_deductions integer NOT NULL DEFAULT 0,
  net_pay integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'draft',
  paid_at integer,
  paid_method text NOT NULL DEFAULT '',
  paid_by text NOT NULL DEFAULT '',
  expense_id integer REFERENCES expenses(id),
  created_by text NOT NULL DEFAULT '',
  updated_by text NOT NULL DEFAULT '',
  created_at integer NOT NULL,
  updated_at integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX payslips_user_period_idx ON payslips (user_id, period);

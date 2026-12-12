ALTER TABLE payslips ADD COLUMN attendance_sheet_blob_key text;
--> statement-breakpoint
ALTER TABLE payslips ADD COLUMN attendance_sheet_name text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE payslips ADD COLUMN attendance_sheet_mime text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE payslips ADD COLUMN attendance_sheet_by text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE payslips ADD COLUMN attendance_sheet_at integer;

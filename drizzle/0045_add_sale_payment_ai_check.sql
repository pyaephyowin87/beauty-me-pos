ALTER TABLE sale_payments ADD COLUMN statement_image_blob_key text;
--> statement-breakpoint
ALTER TABLE sale_payments ADD COLUMN ai_check_status text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE sale_payments ADD COLUMN ai_check_result text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE sale_payments ADD COLUMN ai_override_by text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE sale_payments ADD COLUMN ai_screenshot_hash text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE sale_payments ADD COLUMN ai_statement_hash text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE sale_payments ADD COLUMN ai_fingerprint text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE sale_payments ADD COLUMN ai_statement_fingerprint text NOT NULL DEFAULT '';

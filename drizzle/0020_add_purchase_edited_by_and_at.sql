ALTER TABLE `purchases` ADD COLUMN `edited_by` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `purchases` ADD COLUMN `edited_at` integer;

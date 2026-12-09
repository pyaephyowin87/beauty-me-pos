ALTER TABLE `sales` ADD COLUMN `source_channel` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `sales` ADD COLUMN `source_page` text DEFAULT '' NOT NULL;

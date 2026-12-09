ALTER TABLE `sales` ADD COLUMN `discount_type` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `sales` ADD COLUMN `discount_value` real DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `sale_items` ADD COLUMN `line_discount_type` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `sale_items` ADD COLUMN `line_discount_value` real DEFAULT 0 NOT NULL;

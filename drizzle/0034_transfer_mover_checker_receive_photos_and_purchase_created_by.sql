ALTER TABLE `purchases` ADD `created_by` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `stock_transfers` ADD `created_by_user_id` integer;--> statement-breakpoint
ALTER TABLE `stock_transfers` ADD `mover_user_id` integer;--> statement-breakpoint
ALTER TABLE `stock_transfers` ADD `mover_name` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `stock_transfers` ADD `checker_user_id` integer;--> statement-breakpoint
ALTER TABLE `stock_transfers` ADD `checker_name` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `stock_transfers` ADD `received_by_user_id` integer;--> statement-breakpoint
ALTER TABLE `stock_transfers` ADD `receive_sheet_image_blob_key` text;--> statement-breakpoint
ALTER TABLE `stock_transfers` ADD `receive_goods_image_blob_key` text;--> statement-breakpoint
ALTER TABLE `stock_transfers` ADD `receive_goods_image_blob_key_2` text;--> statement-breakpoint
ALTER TABLE `stock_transfers` ADD `receive_goods_image_blob_key_3` text;

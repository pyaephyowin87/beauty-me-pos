ALTER TABLE `stock_transfers` ADD COLUMN `sent_by` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `stock_transfers` ADD COLUMN `sent_at` integer;
--> statement-breakpoint
ALTER TABLE `stock_transfers` ADD COLUMN `received_by` text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE `stock_transfers` ADD COLUMN `received_at` integer;
--> statement-breakpoint
ALTER TABLE `stock_transfer_item_batches` ADD COLUMN `received_qty` integer;
--> statement-breakpoint
ALTER TABLE `stock_adjustments` ADD COLUMN `transfer_id` integer REFERENCES `stock_transfers`(`id`);

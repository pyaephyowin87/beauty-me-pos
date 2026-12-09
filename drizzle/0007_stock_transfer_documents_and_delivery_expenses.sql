CREATE TABLE `stock_transfers_new` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `reference_no` text DEFAULT '' NOT NULL,
  `status` text DEFAULT 'completed' NOT NULL,
  `from_location` text NOT NULL,
  `to_location` text NOT NULL,
  `shipping_charges` integer DEFAULT 0 NOT NULL,
  `shipping_paid_by` text DEFAULT 'company' NOT NULL,
  `note` text DEFAULT '' NOT NULL,
  `created_by` text DEFAULT '' NOT NULL,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `stock_transfers_new` (`id`, `reference_no`, `status`, `from_location`, `to_location`, `shipping_charges`, `shipping_paid_by`, `note`, `created_by`, `created_at`)
SELECT `id`, '', 'completed', `from_location`, `to_location`, 0, 'company', '', '', `created_at` FROM `stock_transfers`;
--> statement-breakpoint
CREATE TABLE `stock_transfer_items` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `transfer_id` integer NOT NULL REFERENCES `stock_transfers_new`(`id`),
  `option_id` integer NOT NULL REFERENCES `product_options`(`id`),
  `qty` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `stock_transfer_items` (`transfer_id`, `option_id`, `qty`)
SELECT `id`, `option_id`, `qty` FROM `stock_transfers`;
--> statement-breakpoint
CREATE TABLE `stock_transfer_item_batches` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `item_id` integer NOT NULL REFERENCES `stock_transfer_items`(`id`),
  `batch_id` integer NOT NULL REFERENCES `batches`(`id`),
  `qty` integer NOT NULL,
  `cost_price` integer DEFAULT 0 NOT NULL,
  `expiry_date` text,
  `dest_batch_id` integer REFERENCES `batches`(`id`)
);
--> statement-breakpoint
CREATE TABLE `expenses` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `category` text DEFAULT 'delivery' NOT NULL,
  `amount` integer NOT NULL,
  `note` text DEFAULT '' NOT NULL,
  `transfer_id` integer REFERENCES `stock_transfers_new`(`id`),
  `created_at` integer NOT NULL
);
--> statement-breakpoint
DROP TABLE `stock_transfers`;
--> statement-breakpoint
ALTER TABLE `stock_transfers_new` RENAME TO `stock_transfers`;

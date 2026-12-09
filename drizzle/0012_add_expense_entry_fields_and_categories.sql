ALTER TABLE `expenses` ADD COLUMN `method` text DEFAULT 'cash' NOT NULL;
--> statement-breakpoint
ALTER TABLE `expenses` ADD COLUMN `expense_date` text;
--> statement-breakpoint
ALTER TABLE `expenses` ADD COLUMN `recurring` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `expenses` ADD COLUMN `next_repeat_date` text;
--> statement-breakpoint
ALTER TABLE `expenses` ADD COLUMN `recurring_source_id` integer;
--> statement-breakpoint
CREATE TABLE `expense_categories` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `name` text NOT NULL,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `expense_categories_name_unique` ON `expense_categories` (`name`);

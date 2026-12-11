ALTER TABLE `sale_activities` ADD `requested_by_user_id` integer;--> statement-breakpoint
ALTER TABLE `sale_activities` ADD `requested_by_name` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `sale_activities` ADD `edit_reason` text DEFAULT '' NOT NULL;

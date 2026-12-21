ALTER TABLE `user` ADD `has_pushed` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `account_user_idx` ON `account` (`userId`);--> statement-breakpoint
CREATE INDEX `api_token_created_idx` ON `api_token` (`created_at`);--> statement-breakpoint
CREATE INDEX `permission_grant_pattern_idx` ON `permission_grant` (`pattern`);--> statement-breakpoint
CREATE INDEX `session_user_idx` ON `session` (`userId`);--> statement-breakpoint
CREATE INDEX `verification_identifier_idx` ON `verification` (`identifier`);
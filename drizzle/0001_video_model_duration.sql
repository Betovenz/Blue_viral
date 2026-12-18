ALTER TABLE `projects` ADD `video_model` text DEFAULT 'veo_3_1_r2v_lite';--> statement-breakpoint
ALTER TABLE `projects` ADD `scene_duration_sec` integer DEFAULT 8;--> statement-breakpoint
UPDATE `projects` SET `video_model` = 'abra_r2v_10s', `scene_duration_sec` = 10 WHERE `id` = 'prj_career_story_001';--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_scenes` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`scene_number` integer NOT NULL,
	`title` text NOT NULL,
	`narrative` text DEFAULT '' NOT NULL,
	`visual_prompt` text DEFAULT '' NOT NULL,
	`duration_seconds` integer DEFAULT 8 NOT NULL,
	`character_ids_json` text DEFAULT '[]' NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "scenes_number_check" CHECK("__new_scenes"."scene_number" >= 1),
	CONSTRAINT "scenes_duration_check" CHECK("__new_scenes"."duration_seconds" in (8, 10)),
	CONSTRAINT "scenes_status_check" CHECK("__new_scenes"."status" in ('draft', 'queued', 'processing', 'completed', 'failed'))
);--> statement-breakpoint
INSERT INTO `__new_scenes` SELECT * FROM `scenes`;--> statement-breakpoint
DROP TABLE `scenes`;--> statement-breakpoint
ALTER TABLE `__new_scenes` RENAME TO `scenes`;--> statement-breakpoint
CREATE INDEX `scenes_project_id_idx` ON `scenes` (`project_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `scenes_project_number_unique` ON `scenes` (`project_id`,`scene_number`);--> statement-breakpoint
PRAGMA foreign_keys=ON;

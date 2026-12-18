PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_projects` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`career` text NOT NULL,
	`summary` text DEFAULT '' NOT NULL,
	`video_model` text DEFAULT 'veo_3_1_r2v_lite',
	`scene_duration_sec` integer DEFAULT 8,
	`scene_count` integer DEFAULT 1 NOT NULL,
	`cinematic_mood` text DEFAULT 'ดราม่า' NOT NULL,
	`custom_mood` text DEFAULT '' NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	CONSTRAINT "projects_video_model_check" CHECK("__new_projects"."video_model" is null or "__new_projects"."video_model" in ('abra_r2v_4s', 'abra_r2v_6s', 'abra_r2v_8s', 'abra_r2v_10s', 'veo_3_1_r2v_lite')),
	CONSTRAINT "projects_scene_duration_check" CHECK(("__new_projects"."video_model" is null and "__new_projects"."scene_duration_sec" is null) or ("__new_projects"."video_model" = 'abra_r2v_4s' and "__new_projects"."scene_duration_sec" = 4) or ("__new_projects"."video_model" = 'abra_r2v_6s' and "__new_projects"."scene_duration_sec" = 6) or ("__new_projects"."video_model" = 'abra_r2v_8s' and "__new_projects"."scene_duration_sec" = 8) or ("__new_projects"."video_model" = 'abra_r2v_10s' and "__new_projects"."scene_duration_sec" = 10) or ("__new_projects"."video_model" = 'veo_3_1_r2v_lite' and "__new_projects"."scene_duration_sec" = 8)),
	CONSTRAINT "projects_scene_count_check" CHECK("__new_projects"."scene_count" between 1 and 10),
	CONSTRAINT "projects_status_check" CHECK("__new_projects"."status" in ('draft', 'queued', 'processing', 'stopped', 'completed', 'failed'))
);
--> statement-breakpoint
INSERT INTO `__new_projects`("id", "title", "career", "summary", "video_model", "scene_duration_sec", "scene_count", "cinematic_mood", "custom_mood", "status", "created_at", "updated_at") SELECT "id", "title", "career", "summary", "video_model", "scene_duration_sec", "scene_count", "cinematic_mood", "custom_mood", "status", "created_at", "updated_at" FROM `projects`;--> statement-breakpoint
DROP TABLE `projects`;--> statement-breakpoint
ALTER TABLE `__new_projects` RENAME TO `projects`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `projects_updated_at_idx` ON `projects` (`updated_at`);--> statement-breakpoint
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
	CONSTRAINT "scenes_duration_check" CHECK("__new_scenes"."duration_seconds" in (4, 6, 8, 10)),
	CONSTRAINT "scenes_status_check" CHECK("__new_scenes"."status" in ('draft', 'queued', 'processing', 'completed', 'failed'))
);
--> statement-breakpoint
INSERT INTO `__new_scenes`("id", "project_id", "scene_number", "title", "narrative", "visual_prompt", "duration_seconds", "character_ids_json", "status", "created_at", "updated_at") SELECT "id", "project_id", "scene_number", "title", "narrative", "visual_prompt", "duration_seconds", "character_ids_json", "status", "created_at", "updated_at" FROM `scenes`;--> statement-breakpoint
DROP TABLE `scenes`;--> statement-breakpoint
ALTER TABLE `__new_scenes` RENAME TO `scenes`;--> statement-breakpoint
CREATE UNIQUE INDEX `scenes_project_number_unique` ON `scenes` (`project_id`,`scene_number`);
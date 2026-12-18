UPDATE `projects`
SET `video_model` = 'abra_r2v_10s', `scene_duration_sec` = 10
WHERE `video_model` = 'abra_t2v_10s';
--> statement-breakpoint
UPDATE `drafts`
SET `content_json` = json_set(
	`content_json`,
	'$.videoModel', 'abra_r2v_10s',
	'$.sceneDurationSec', 10,
	'$.durationSeconds', 10
)
WHERE json_valid(`content_json`)
	AND json_extract(`content_json`, '$.videoModel') = 'abra_t2v_10s';
--> statement-breakpoint
UPDATE `queue_items`
SET `snapshot_json` = json_set(
	`snapshot_json`,
	'$.videoModel', CASE WHEN json_extract(`snapshot_json`, '$.videoModel') = 'abra_t2v_10s' THEN 'abra_r2v_10s' ELSE json_extract(`snapshot_json`, '$.videoModel') END,
	'$.project.videoModel', CASE WHEN json_extract(`snapshot_json`, '$.project.videoModel') = 'abra_t2v_10s' THEN 'abra_r2v_10s' ELSE json_extract(`snapshot_json`, '$.project.videoModel') END,
	'$.runtime.videoModel', CASE WHEN json_extract(`snapshot_json`, '$.runtime.videoModel') = 'abra_t2v_10s' THEN 'abra_r2v_10s' ELSE json_extract(`snapshot_json`, '$.runtime.videoModel') END,
	'$.sceneDurationSec', CASE WHEN json_extract(`snapshot_json`, '$.videoModel') = 'abra_t2v_10s' THEN 10 ELSE json_extract(`snapshot_json`, '$.sceneDurationSec') END,
	'$.project.sceneDurationSec', CASE WHEN json_extract(`snapshot_json`, '$.project.videoModel') = 'abra_t2v_10s' THEN 10 ELSE json_extract(`snapshot_json`, '$.project.sceneDurationSec') END,
	'$.runtime.durationSeconds', CASE WHEN json_extract(`snapshot_json`, '$.runtime.videoModel') = 'abra_t2v_10s' THEN 10 ELSE json_extract(`snapshot_json`, '$.runtime.durationSeconds') END
)
WHERE json_valid(`snapshot_json`)
	AND (
		json_extract(`snapshot_json`, '$.videoModel') = 'abra_t2v_10s'
		OR json_extract(`snapshot_json`, '$.project.videoModel') = 'abra_t2v_10s'
		OR json_extract(`snapshot_json`, '$.runtime.videoModel') = 'abra_t2v_10s'
	);
--> statement-breakpoint
UPDATE `queue_items`
SET `snapshot_json` = json_set(
	`snapshot_json`,
	'$.draft.contentJson',
	json_set(
		json_extract(`snapshot_json`, '$.draft.contentJson'),
		'$.videoModel', 'abra_r2v_10s',
		'$.sceneDurationSec', 10,
		'$.durationSeconds', 10
	)
)
WHERE json_valid(`snapshot_json`)
	AND json_type(`snapshot_json`, '$.draft.contentJson') = 'text'
	AND json_valid(json_extract(`snapshot_json`, '$.draft.contentJson'))
	AND json_extract(json_extract(`snapshot_json`, '$.draft.contentJson'), '$.videoModel') = 'abra_t2v_10s';
--> statement-breakpoint
UPDATE `results`
SET `metadata_json` = json_set(`metadata_json`, '$.videoModel', 'abra_r2v_10s')
WHERE json_valid(`metadata_json`)
	AND json_extract(`metadata_json`, '$.videoModel') = 'abra_t2v_10s';
--> statement-breakpoint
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
	CONSTRAINT "projects_video_model_check" CHECK("__new_projects"."video_model" is null or "__new_projects"."video_model" in ('abra_r2v_10s', 'veo_3_1_r2v_lite')),
	CONSTRAINT "projects_scene_duration_check" CHECK(("__new_projects"."video_model" is null and "__new_projects"."scene_duration_sec" is null) or ("__new_projects"."video_model" = 'abra_r2v_10s' and "__new_projects"."scene_duration_sec" = 10) or ("__new_projects"."video_model" = 'veo_3_1_r2v_lite' and "__new_projects"."scene_duration_sec" = 8)),
	CONSTRAINT "projects_scene_count_check" CHECK("__new_projects"."scene_count" between 1 and 10),
	CONSTRAINT "projects_status_check" CHECK("__new_projects"."status" in ('draft', 'queued', 'processing', 'stopped', 'completed', 'failed'))
);
--> statement-breakpoint
INSERT INTO `__new_projects`("id", "title", "career", "summary", "video_model", "scene_duration_sec", "scene_count", "cinematic_mood", "custom_mood", "status", "created_at", "updated_at") SELECT "id", "title", "career", "summary", "video_model", "scene_duration_sec", "scene_count", "cinematic_mood", "custom_mood", "status", "created_at", "updated_at" FROM `projects`;--> statement-breakpoint
DROP TABLE `projects`;--> statement-breakpoint
ALTER TABLE `__new_projects` RENAME TO `projects`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `projects_updated_at_idx` ON `projects` (`updated_at`);

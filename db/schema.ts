import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const projects = sqliteTable(
  "projects",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    career: text("career").notNull(),
    summary: text("summary").notNull().default(""),
    videoModel: text("video_model").default("veo_3_1_r2v_lite"),
    sceneDurationSec: integer("scene_duration_sec").default(8),
    sceneCount: integer("scene_count").notNull().default(1),
    cinematicMood: text("cinematic_mood").notNull().default("ดราม่า"),
    customMood: text("custom_mood").notNull().default(""),
    status: text("status").notNull().default("draft"),
    createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text("updated_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    index("projects_updated_at_idx").on(table.updatedAt),
    check(
      "projects_video_model_check",
      sql`${table.videoModel} is null or ${table.videoModel} in ('abra_r2v_4s', 'abra_r2v_6s', 'abra_r2v_8s', 'abra_r2v_10s', 'veo_3_1_r2v_lite_low_priority', 'veo_3_1_r2v_lite')`,
    ),
    check(
      "projects_scene_duration_check",
      sql`(${table.videoModel} is null and ${table.sceneDurationSec} is null) or (${table.videoModel} = 'abra_r2v_4s' and ${table.sceneDurationSec} = 4) or (${table.videoModel} = 'abra_r2v_6s' and ${table.sceneDurationSec} = 6) or (${table.videoModel} = 'abra_r2v_8s' and ${table.sceneDurationSec} = 8) or (${table.videoModel} = 'abra_r2v_10s' and ${table.sceneDurationSec} = 10) or (${table.videoModel} = 'veo_3_1_r2v_lite_low_priority' and ${table.sceneDurationSec} = 8) or (${table.videoModel} = 'veo_3_1_r2v_lite' and ${table.sceneDurationSec} = 8)`,
    ),
    check("projects_scene_count_check", sql`${table.sceneCount} between 1 and 10`),
    check(
      "projects_status_check",
      sql`${table.status} in ('draft', 'queued', 'processing', 'stopped', 'completed', 'failed')`,
    ),
  ],
);

export const appPreferences = sqliteTable(
  "app_preferences",
  {
    key: text("key").primaryKey(),
    valueJson: text("value_json").notNull(),
    updatedAt: text("updated_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  },
);

export const drafts = sqliteTable(
  "drafts",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    storyTitle: text("story_title").notNull().default(""),
    premise: text("premise").notNull().default(""),
    contentJson: text("content_json").notNull().default("{}"),
    revision: integer("revision").notNull().default(1),
    createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text("updated_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    uniqueIndex("drafts_project_id_unique").on(table.projectId),
    check("drafts_revision_check", sql`${table.revision} >= 1`),
  ],
);

export const characters = sqliteTable(
  "characters",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    name: text("name").notNull(),
    role: text("role").notNull().default(""),
    description: text("description").notNull().default(""),
    appearancePrompt: text("appearance_prompt").notNull().default(""),
    voiceNotes: text("voice_notes").notNull().default(""),
    referenceAssetUrl: text("reference_asset_url"),
    createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text("updated_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    index("characters_project_id_idx").on(table.projectId),
    index("characters_name_idx").on(table.name),
  ],
);

export const scenes = sqliteTable(
  "scenes",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    sceneNumber: integer("scene_number").notNull(),
    title: text("title").notNull(),
    narrative: text("narrative").notNull().default(""),
    visualPrompt: text("visual_prompt").notNull().default(""),
    durationSeconds: integer("duration_seconds").notNull().default(8),
    characterIdsJson: text("character_ids_json").notNull().default("[]"),
    status: text("status").notNull().default("draft"),
    createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text("updated_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    uniqueIndex("scenes_project_number_unique").on(
      table.projectId,
      table.sceneNumber,
    ),
    check("scenes_number_check", sql`${table.sceneNumber} >= 1`),
    check("scenes_duration_check", sql`${table.durationSeconds} in (4, 6, 8, 10)`),
    check(
      "scenes_status_check",
      sql`${table.status} in ('draft', 'queued', 'processing', 'completed', 'failed')`,
    ),
  ],
);

export const queueItems = sqliteTable(
  "queue_items",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    provider: text("provider").notNull(),
    status: text("status").notNull().default("queued"),
    snapshotJson: text("snapshot_json").notNull(),
    errorMessage: text("error_message"),
    enqueuedAt: text("enqueued_at").notNull().default(sql`CURRENT_TIMESTAMP`),
    startedAt: text("started_at"),
    stoppedAt: text("stopped_at"),
    completedAt: text("completed_at"),
    updatedAt: text("updated_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    index("queue_items_order_idx").on(table.status, table.position),
    index("queue_items_project_id_idx").on(table.projectId),
    check("queue_items_position_check", sql`${table.position} >= 1`),
    check(
      "queue_items_provider_check",
      sql`${table.provider} in ('google-flow', 'grok')`,
    ),
    check(
      "queue_items_status_check",
      sql`${table.status} in ('queued', 'processing', 'stopped', 'completed', 'failed')`,
    ),
  ],
);

export const results = sqliteTable(
  "results",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    sceneId: text("scene_id").references(() => scenes.id, {
      onDelete: "set null",
    }),
    queueItemId: text("queue_item_id").references(() => queueItems.id, {
      onDelete: "set null",
    }),
    provider: text("provider").notNull(),
    status: text("status").notNull().default("pending"),
    outputUrl: text("output_url"),
    durationSeconds: integer("duration_seconds"),
    metadataJson: text("metadata_json").notNull().default("{}"),
    errorMessage: text("error_message"),
    createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text("updated_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    index("results_project_id_idx").on(table.projectId),
    index("results_queue_item_id_idx").on(table.queueItemId),
    check(
      "results_provider_check",
      sql`${table.provider} in ('google-flow', 'grok')`,
    ),
    check(
      "results_status_check",
      sql`${table.status} in ('pending', 'processing', 'completed', 'failed')`,
    ),
  ],
);

export const generationLogs = sqliteTable(
  "generation_logs",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    queueItemId: text("queue_item_id")
      .notNull()
      .references(() => queueItems.id, { onDelete: "cascade" }),
    sceneId: text("scene_id").references(() => scenes.id, {
      onDelete: "set null",
    }),
    eventType: text("event_type").notNull(),
    level: text("level").notNull().default("info"),
    step: text("step"),
    message: text("message").notNull(),
    errorMessage: text("error_message"),
    detailJson: text("detail_json").notNull().default("{}"),
    createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    index("generation_logs_project_created_idx").on(
      table.projectId,
      table.createdAt,
    ),
    index("generation_logs_queue_item_id_idx").on(table.queueItemId),
    check(
      "generation_logs_event_type_check",
      sql`${table.eventType} in (
        'character.started', 'character.accepted', 'character.completed',
        'character.reference.started', 'character.reference.completed',
        'flow.project.created',
        'scene.image.started', 'scene.image.accepted', 'scene.image.completed',
        'scene.video.started', 'scene.video.accepted', 'scene.video.completed', 'scene.video.skipped',
        'queue.finalizing', 'queue.merge.completed', 'queue.completed', 'queue.failed', 'queue.stopped'
      )`,
    ),
    check("generation_logs_level_check", sql`${table.level} in ('info', 'error')`),
  ],
);

export const savedInputs = sqliteTable(
  "saved_inputs",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    kind: text("kind").notNull(),
    label: text("label").notNull(),
    valueJson: text("value_json").notNull(),
    createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
    updatedAt: text("updated_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  (table) => [
    index("saved_inputs_kind_label_idx").on(table.kind, table.label),
    index("saved_inputs_project_id_idx").on(table.projectId),
  ],
);

export type Project = typeof projects.$inferSelect;
export type NewProject = typeof projects.$inferInsert;
export type Draft = typeof drafts.$inferSelect;
export type Character = typeof characters.$inferSelect;
export type Scene = typeof scenes.$inferSelect;
export type QueueItem = typeof queueItems.$inferSelect;
export type Result = typeof results.$inferSelect;
export type SavedInput = typeof savedInputs.$inferSelect;
export type GenerationLog = typeof generationLogs.$inferSelect;
export type AppPreference = typeof appPreferences.$inferSelect;

import {
  DEFAULT_SCHEDULED_TASK_IDLE_DELAY_SECONDS,
  ScheduledTask,
  ScheduledTaskError,
  ScheduledTaskId,
  scheduledTaskThreadMode,
  type ScheduledTaskThreadMode,
  type ScheduledTaskUpsertInput,
} from "@coop-code/contracts";
import * as NodeSqliteClient from "@coop-code/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { nextScheduledRunAt } from "./Schedule.ts";

export const WEBHOOK_ROUTE_PREFIX = "/api/hooks";

export interface WebhookOrigin {
  readonly relayHookBaseUrl: string | null;
}

export interface ScheduledTaskRow {
  readonly task_id: string;
  readonly title: string;
  readonly prompt: string;
  readonly enabled: number;
  readonly schedule_json: string;
  readonly project_id: string;
  readonly thread_id: string | null;
  readonly thread_mode: string;
  readonly workspace_strategy_json: string;
  readonly model_selection_json: string;
  readonly runtime_mode: string;
  readonly interaction_mode: string;
  readonly created_by: string;
  readonly creation_source: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly next_run_at: string | null;
  readonly last_run_at: string | null;
  readonly last_run_status: string;
  readonly last_run_error: string | null;
  readonly run_count: number;
  readonly webhook_token: string | null;
  readonly webhook_secret: string | null;
  readonly preset_id?: string | null;
  readonly local_event_kind?: string | null;
  readonly silent_on_pass?: number;
  readonly idle_delay_seconds?: number;
}

export interface WebhookDeliveryRow {
  readonly delivery_id: string;
  readonly task_id: string;
  readonly received_at: string;
  readonly method: string;
  readonly query: string;
  readonly headers_json: string;
  readonly body: string;
  readonly body_bytes: number;
  readonly body_truncated: number;
  readonly outcome: string;
  readonly signature_verified: number;
  readonly missing_fields_json: string;
  readonly rendered_prompt: string | null;
  readonly pending_window: number;
  readonly error: string | null;
}

const decodeTask = Schema.decodeUnknownEffect(ScheduledTask);
export const decodeTaskId = Schema.decodeUnknownOption(ScheduledTaskId);
const decodeScheduleJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.schedule),
);
const decodeWorkspaceStrategyJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.workspaceStrategy),
);
const decodeModelSelectionJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.modelSelection),
);
const HeadersJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const MissingFieldsJson = Schema.fromJsonString(Schema.Array(Schema.String));
export const decodeHeadersJson = Schema.decodeUnknownOption(HeadersJson);
export const decodeMissingFieldsJson = Schema.decodeUnknownOption(MissingFieldsJson);
export const encodeHeadersJson = Schema.encodeSync(HeadersJson);
export const encodeMissingFieldsJson = Schema.encodeSync(MissingFieldsJson);

export function resolveThreadMode(
  input: Pick<ScheduledTaskUpsertInput, "threadId" | "threadMode">,
  existing: Pick<ScheduledTask, "threadId" | "threadMode"> | null,
): ScheduledTaskThreadMode {
  if (input.threadMode !== undefined) return input.threadMode;
  const stored = existing === null ? "new_thread" : scheduledTaskThreadMode(existing);
  return stored === "new_thread" && input.threadId != null ? "continue" : stored;
}

export function taskError(message: string, input?: { taskId?: ScheduledTaskId; cause?: unknown }) {
  return new ScheduledTaskError({
    message,
    ...(input?.taskId === undefined ? {} : { taskId: input.taskId }),
    ...(input?.cause === undefined ? {} : { cause: input.cause }),
  });
}

export function iso(value: DateTime.DateTime): string {
  return DateTime.formatIso(DateTime.toUtc(value));
}

export function nextRunAt(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  from: DateTime.DateTime,
): string | null {
  if (!task.enabled) return null;
  // Decoded intervals can overflow DateTime; unrepresentable occurrences have no next run.
  try {
    const next = nextScheduledRunAt(task.schedule, from);
    return next !== null && Number.isFinite(DateTime.toEpochMillis(next)) ? iso(next) : null;
  } catch {
    return null;
  }
}

export function nextRunAfterRun(
  task: Pick<ScheduledTask, "enabled" | "schedule" | "lastRunAt">,
  now: DateTime.DateTime,
): string | null {
  const startedAt =
    task.schedule.type === "once" && task.lastRunAt !== null
      ? DateTime.make(task.lastRunAt)
      : Option.none();
  return nextRunAt(
    task,
    Option.getOrElse(startedAt, () => now),
  );
}

export function requireFutureOnce(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  now: DateTime.DateTime,
  taskId: ScheduledTaskId,
) {
  return task.enabled && task.schedule.type === "once" && nextRunAt(task, now) === null
    ? taskError("The run time has passed. Pick a time in the future.", { taskId })
    : Effect.void;
}

function webhookEndpoint(
  row: Pick<ScheduledTaskRow, "task_id" | "webhook_token" | "webhook_secret">,
  origin: WebhookOrigin | null,
): ScheduledTask["webhook"] {
  if (row.webhook_token === null) return undefined;
  const base = origin?.relayHookBaseUrl ?? null;
  return {
    path: `${WEBHOOK_ROUTE_PREFIX}/${encodeURIComponent(row.task_id)}/${row.webhook_token}`,
    url: base === null ? null : `${base}/${encodeURIComponent(row.task_id)}/${row.webhook_token}`,
    hasSecret: row.webhook_secret !== null,
  };
}

// Runs per task row; list and lookup operations already own the span.
export const decodeRow = Effect.fnUntraced(
  function* (row: ScheduledTaskRow, origin: WebhookOrigin | null = null) {
    const schedule = yield* decodeScheduleJson(row.schedule_json);
    const webhook = schedule.type === "webhook" ? webhookEndpoint(row, origin) : undefined;
    const workspaceStrategy = yield* decodeWorkspaceStrategyJson(row.workspace_strategy_json);
    const modelSelection = yield* decodeModelSelectionJson(row.model_selection_json);
    const presetId = row.preset_id ?? null;
    const localEventKind =
      schedule.type === "local_event" ? schedule.event : (row.local_event_kind ?? null);
    // Raw SQL inserts without preset_id inherit the migration's DEFAULT 1; keep them non-silent.
    const silentOnPass =
      presetId === null && localEventKind === null ? false : row.silent_on_pass === 1;
    const idleDelaySeconds = row.idle_delay_seconds ?? DEFAULT_SCHEDULED_TASK_IDLE_DELAY_SECONDS;
    return yield* decodeTask({
      id: row.task_id,
      title: row.title,
      prompt: row.prompt,
      enabled: row.enabled === 1,
      schedule,
      projectId: row.project_id,
      threadId: row.thread_id,
      threadMode: row.thread_mode,
      workspaceStrategy,
      modelSelection,
      runtimeMode: row.runtime_mode,
      interactionMode: row.interaction_mode,
      createdBy: row.created_by,
      creationSource: row.creation_source,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      nextRunAt: row.next_run_at,
      lastRunAt: row.last_run_at,
      lastRunStatus: row.last_run_status,
      lastRunError: row.last_run_error,
      runCount: row.run_count,
      presetId,
      localEventKind,
      silentOnPass,
      idleDelaySeconds,
      ...(webhook === undefined ? {} : { webhook }),
    });
  },
  (effect, row, _origin?) =>
    effect.pipe(
      Effect.mapError((cause) => {
        const taskId = decodeTaskId(row.task_id);
        return taskError("Could not decode schedule task row.", {
          ...(Option.isSome(taskId) ? { taskId: taskId.value } : {}),
          cause,
        });
      }),
    ),
);

export const selectAllScheduledTaskRows = (sql: SqlClient.SqlClient) =>
  sql<ScheduledTaskRow>`
    SELECT
      task_id, title, prompt, enabled, schedule_json, project_id, thread_id, thread_mode,
      workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
      created_by, creation_source, created_at, updated_at, next_run_at, last_run_at,
      last_run_status, last_run_error, run_count, webhook_token, webhook_secret,
      preset_id, local_event_kind, silent_on_pass, idle_delay_seconds
    FROM scheduled_tasks
    ORDER BY created_at DESC, task_id ASC
  `.pipe(NodeSqliteClient.readOnly);

export const selectScheduledTaskRowsById = (sql: SqlClient.SqlClient, id: ScheduledTaskId) =>
  sql<ScheduledTaskRow>`
    SELECT
      task_id, title, prompt, enabled, schedule_json, project_id, thread_id, thread_mode,
      workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
      created_by, creation_source, created_at, updated_at, next_run_at, last_run_at,
      last_run_status, last_run_error, run_count, webhook_token, webhook_secret,
      preset_id, local_event_kind, silent_on_pass, idle_delay_seconds
    FROM scheduled_tasks
    WHERE task_id = ${id}
  `.pipe(NodeSqliteClient.readOnly);

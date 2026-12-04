import type { Store } from '../storage/database.js';
import { type Actor, repository } from '../app/auth.js';
import { authorize } from '../identity/authorization.js';
import { repositoryConcurrency } from '../app/settings.js';
import { eventTaskActive } from '../tasks/event-adapters.js';
import { fail, fields, HttpError, type Json } from '../core/security.js';
import {
  CARETAKING_DIMENSIONS,
  CARETAKING_DIMENSION_KEYS,
  CARETAKING_GOAL_KINDS,
  CARETAKING_GOAL_STATUSES,
  CARETAKING_LINK_OBJECT_TYPES,
  CARETAKING_LINK_SOURCES,
  type CaretakingDimensionKey,
  type CaretakingEvidence,
  type CaretakingGoalAssessment,
  type CaretakingGoalKind,
  type CaretakingGoalLinkRow,
  type CaretakingGoalRow,
  type CaretakingGoalStatus,
  type CaretakingLinkObjectType,
  type CaretakingLinkSource,
  type CaretakingRunRow,
  type CaretakingRunSnapshot,
} from './types.js';
import { isFindingSnoozeActive } from './scoring.js';
import {
  createCaretakingGoal,
  deleteCaretakingGoal,
  getCaretakingGoal,
  getCaretakingRun,
  getCaretakingSettings,
  getLatestSucceededRun,
  listCaretakingFindingStates,
  listCaretakingGoals,
  listCaretakingRuns,
  listGoalLinks,
  listGoalSnapshots,
  mapRunRow,
  mutateCaretakingGoalLink,
  normalizeCaretakingObjectRef,
  readGoalDefinitionPayload,
  readRunPayload,
  saveCaretakingSettings,
  updateCaretakingFindingState,
  updateCaretakingGoalDefinition,
  updateCaretakingGoalStatus,
} from './storage.js';
import { triggerCaretakingEvaluation } from './dispatch.js';

const goalKindSet = new Set<string>(CARETAKING_GOAL_KINDS);
const goalStatusSet = new Set<string>(CARETAKING_GOAL_STATUSES);
const linkObjectTypeSet = new Set<string>(CARETAKING_LINK_OBJECT_TYPES);
const linkSourceSet = new Set<string>(CARETAKING_LINK_SOURCES);
const dimKeySet = new Set<string>(CARETAKING_DIMENSION_KEYS);
const activeTaskStatuses = "('running','preparing','implementing','validating','publishing','result_ready')";

function canCapability(user: Actor, repositoryId: string, capability: string): boolean {
  try {
    if (user.context) authorize(user.context, capability, { project_id: repositoryId });
    return true;
  } catch {
    return false;
  }
}

export function resolveBoundCaretakingSchedule(store: Store, repositoryId: string, explicitScheduleId: string | null) {
  if (!store.hasTable('schedules')) return null;
  let row = explicitScheduleId
    ? store.get("SELECT id,state,spec,next_at,last_success,revision FROM schedules WHERE id=? AND project_id=? AND state<>'deleted'", explicitScheduleId, repositoryId)
    : null;
  if (!row) {
    const candidates = store.all(
      "SELECT id,state,spec,next_at,last_success,revision FROM schedules WHERE project_id=? AND state<>'deleted' ORDER BY state='active' DESC, updated_at DESC",
      repositoryId,
    );
    row = candidates.find(item => {
      try {
        const spec = JSON.parse(String(item.spec ?? '{}'));
        return spec?.workflow === 'manager.check' && spec?.parameters?.mode === 'overview_caretaking';
      } catch {
        return false;
      }
    }) ?? null;
  }
  if (!row) return null;
  let spec: Record<string, any> = {};
  try { spec = JSON.parse(String(row.spec ?? '{}')); } catch { spec = {}; }
  return {
    id: String(row.id),
    name: String(spec.name || ''),
    state: String(row.state),
    timezone: typeof spec.timezone === 'string' ? spec.timezone : null,
    cron: typeof spec.cron === 'string' ? spec.cron : null,
    interval_ms: typeof spec.interval_ms === 'number' ? spec.interval_ms : null,
    next_at: typeof row.next_at === 'number' ? row.next_at : null,
    last_success_at: typeof row.last_success === 'number' ? row.last_success : null,
    revision: Number(row.revision ?? 1),
  };
}

export function buildLiveCapacitySummary(store: Store, repositoryId: string) {
  const counts = store.get(
    `SELECT
       SUM(CASE WHEN status IN ${activeTaskStatuses} THEN 1 ELSE 0 END) AS running,
       SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued
     FROM tasks WHERE repository_id=?`,
    repositoryId,
  );
  return {
    running: Number(counts?.running ?? 0),
    queued: Number(counts?.queued ?? 0),
    slots: repositoryConcurrency(store, repositoryId),
  };
}

/** Pure read-only SQLite lookup: returns an active caretaking run only while its backing task is still active. */
function resolveActiveCaretakingRun(store: Store, repositoryId: string): CaretakingRunRow | null {
  const rows = store.all(
    `SELECT r.*, t.status AS task_status
       FROM project_caretaking_runs r
       JOIN tasks t ON t.id = r.task_id AND t.repository_id = r.repository_id
      WHERE r.repository_id=? AND r.status IN ('queued','running')
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT 10`,
    repositoryId,
  );
  for (const row of rows) {
    if (eventTaskActive({ status: row.task_status })) return mapRunRow(row);
  }
  return null;
}

/** Pure SQLite index read (zero disk JSON IO) for 5-second overview status polling. */
export function buildOverviewStatus(store: Store, repositoryId: string): Json {
  const settings = getCaretakingSettings(store, repositoryId);
  const activeRun = resolveActiveCaretakingRun(store, repositoryId);
  const latestSucceeded = getLatestSucceededRun(store, repositoryId);
  return {
    repository_id: repositoryId,
    active_run: activeRun
      ? {
          id: activeRun.id,
          task_id: activeRun.task_id,
          status: activeRun.status,
          trigger_source: activeRun.trigger_source,
          created_at: activeRun.created_at,
        }
      : null,
    latest_run_id: latestSucceeded?.id ?? null,
    latest_evaluated_at: latestSucceeded?.finished_at ?? latestSucceeded?.created_at ?? null,
    goals_revision: settings.goals_revision,
    settings_revision: settings.revision,
    live: buildLiveCapacitySummary(store, repositoryId),
  } as unknown as Json;
}

function enrichGoalSummary(
  goal: CaretakingGoalRow,
  links: CaretakingGoalLinkRow[],
  assessment: CaretakingGoalAssessment | null,
) {
  const openIssue = links.find(l => l.object_type === 'issue' && (l.object_state === 'open' || l.object_state === null)) ?? null;
  return {
    ...goal,
    links,
    open_issue_link: openIssue,
    completed_items: assessment?.completed_items ?? [],
    remaining_gaps: assessment?.remaining_gaps ?? [],
  };
}

/** Full overview payload assembled from SQLite indexes + at most one latest succeeded run snapshot. */
export function buildRepositoryOverview(store: Store, repositoryId: string): Json {
  const repo = store.get('SELECT id, full_name FROM repositories WHERE id=?', repositoryId);
  if (!repo) return fail(404, 'repository_not_found');
  const fullName = String(repo.full_name);

  const settings = getCaretakingSettings(store, repositoryId);
  const activeRun = resolveActiveCaretakingRun(store, repositoryId);
  const latestRunRow = getLatestSucceededRun(store, repositoryId);

  let latestSnapshot: CaretakingRunSnapshot | null = null;
  let latestPayloadCorrupt = false;
  if (latestRunRow?.payload_path && latestRunRow.payload_sha256) {
    try {
      latestSnapshot = readRunPayload(store, latestRunRow.payload_path, latestRunRow.payload_sha256);
    } catch (error) {
      if (error instanceof HttpError && error.code === 'caretaking_payload_corrupt') {
        latestPayloadCorrupt = true;
      } else {
        throw error;
      }
    }
  }

  // Last 12 succeeded runs strictly from SQLite index (zero historical disk reads).
  const trendPage = listCaretakingRuns(store, repositoryId, { limit: 12, status: 'succeeded' });
  const trend = [...trendPage.runs].reverse().map(r => ({
    run_id: r.id,
    evaluated_at: r.finished_at ?? r.created_at,
    head_sha: r.head_sha,
    overall_score: r.overall_score,
    dim_scores: r.dim_scores ?? {},
    findings_open_count: r.findings_open_count,
  }));

  const nowMs = Date.now();
  const findingRows = listCaretakingFindingStates(store, repositoryId);
  const findingStateByFp = new Map(findingRows.map(f => [f.fingerprint, f]));

  const findings = (latestSnapshot?.findings ?? []).map(f => {
    const stateRow = findingStateByFp.get(f.fingerprint);
    const state = stateRow?.state ?? 'open';
    const snoozeActive = stateRow ? isFindingSnoozeActive(stateRow, nowMs) : false;
    return {
      ...f,
      state,
      snoozed_until: stateRow?.snoozed_until ?? null,
      snooze_active: snoozeActive,
      dismiss_reason: stateRow?.dismiss_reason ?? null,
      goal_id: stateRow?.goal_id ?? null,
      updated_at: stateRow?.updated_at ?? null,
    };
  });

  const assessmentByGoal = new Map(
    (latestSnapshot?.goal_assessments ?? []).map(a => [a.goal_id, a]),
  );
  const goalRows = listCaretakingGoals(store, repositoryId);
  const allLinks = listGoalLinks(store, repositoryId);
  const linksByGoal = new Map<string, CaretakingGoalLinkRow[]>();
  for (const link of allLinks) {
    const bucket = linksByGoal.get(link.goal_id) ?? [];
    bucket.push(link);
    linksByGoal.set(link.goal_id, bucket);
  }
  const goals = goalRows.map(g => enrichGoalSummary(g, linksByGoal.get(g.id) ?? [], assessmentByGoal.get(g.id) ?? null));

  const goalCounts = { active: 0, paused: 0, achieved: 0, archived: 0 };
  for (const g of goalRows) goalCounts[g.status] = (goalCounts[g.status] ?? 0) + 1;

  return {
    repository_id: repositoryId,
    repository_full_name: fullName,
    dimensions_catalog: CARETAKING_DIMENSIONS,
    settings,
    bound_schedule: resolveBoundCaretakingSchedule(store, repositoryId, settings.schedule_id),
    active_run: activeRun,
    latest_run: latestRunRow
      ? {
          ...latestRunRow,
          payload_corrupt: latestPayloadCorrupt,
          snapshot: latestSnapshot
            ? {
                ...latestSnapshot,
                findings,
              }
            : null,
        }
      : null,
    trend,
    goals,
    goal_counts: goalCounts,
    finding_states: findingRows.map(f => ({ ...f, snooze_active: isFindingSnoozeActive(f, nowMs) })),
    live: buildLiveCapacitySummary(store, repositoryId),
  } as unknown as Json;
}

export function buildGoalDetailView(store: Store, repositoryId: string, goalId: string): Json {
  const goal = getCaretakingGoal(store, repositoryId, goalId);
  if (!goal) return fail(404, 'caretaking_goal_not_found');
  const definition = readGoalDefinitionPayload(store, goal.payload_path, goal.payload_sha256);
  const links = listGoalLinks(store, repositoryId, goalId);
  const snapshots = listGoalSnapshots(store, goalId, 24);
  let latestAssessment: CaretakingGoalAssessment | null = null;
  if (goal.last_evaluated_run_id) {
    const run = getCaretakingRun(store, repositoryId, goal.last_evaluated_run_id);
    if (run?.payload_path && run.payload_sha256) {
      try {
        const snap = readRunPayload(store, run.payload_path, run.payload_sha256);
        latestAssessment = snap.goal_assessments.find(a => a.goal_id === goalId) ?? null;
      } catch {
        latestAssessment = null;
      }
    }
  }
  const openIssue = links.find(l => l.object_type === 'issue' && (l.object_state === 'open' || l.object_state === null)) ?? null;
  return {
    goal,
    definition,
    links,
    open_issue_link: openIssue,
    snapshots,
    latest_assessment: latestAssessment,
  } as unknown as Json;
}

export function normalizeObjectRefInput(rawRef: unknown, rawNumber: unknown, objectType: CaretakingLinkObjectType): string {
  return normalizeCaretakingObjectRef(objectType, rawRef, rawNumber);
}

export function validateScheduleBinding(store: Store, repositoryId: string, scheduleId: string | null): void {
  if (scheduleId === null) return;
  if (!store.hasTable('schedules')) return fail(400, 'caretaking_schedule_invalid');
  const row = store.get(
    "SELECT id,spec FROM schedules WHERE id=? AND project_id=? AND state<>'deleted'",
    scheduleId,
    repositoryId,
  );
  if (!row) return fail(400, 'caretaking_schedule_invalid');
  try {
    const spec = JSON.parse(String(row.spec ?? '{}'));
    if (spec?.workflow !== 'manager.check' || spec?.parameters?.mode !== 'overview_caretaking') {
      return fail(400, 'caretaking_schedule_invalid');
    }
  } catch {
    return fail(400, 'caretaking_schedule_invalid');
  }
}

function safeDecodeParam(raw: string, code: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return fail(400, code);
  }
}

function parseSourceEvidence(raw: unknown): CaretakingEvidence[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 30) return fail(400, 'caretaking_goal_invalid', 'source_evidence');
  const out: CaretakingEvidence[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return fail(400, 'caretaking_goal_invalid', 'source_evidence');
    }
    const kind = String((item as any).kind ?? '').trim();
    const ref = typeof (item as any).ref === 'string' ? (item as any).ref.trim().slice(0, 500) : '';
    const note = typeof (item as any).note === 'string' ? (item as any).note.trim().slice(0, 1000) : '';
    if (!kind || !ref || !note) return fail(400, 'caretaking_goal_invalid', 'source_evidence');
    out.push({ kind: kind as CaretakingEvidence['kind'], ref, note });
  }
  return out;
}

function parsePinnedLinksInput(raw: unknown): { object_type: CaretakingLinkObjectType; object_ref: string; relation_note?: string | null }[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 50) return fail(400, 'caretaking_goal_link_invalid', 'pinned_links');
  return raw.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return fail(400, 'caretaking_goal_link_invalid', 'pinned_links');
    }
    const objectType = String((item as any).object_type ?? '') as CaretakingLinkObjectType;
    if (!linkObjectTypeSet.has(objectType)) return fail(400, 'caretaking_goal_link_invalid', 'object_type');
    const objectRef = normalizeObjectRefInput((item as any).object_ref, (item as any).object_number, objectType);
    const note = typeof (item as any).relation_note === 'string' ? (item as any).relation_note : undefined;
    return { object_type: objectType, object_ref: objectRef, ...(note !== undefined ? { relation_note: note } : {}) };
  });
}

function parseDimensionKeyInput(raw: unknown): CaretakingDimensionKey | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  if (typeof raw !== 'string' || !dimKeySet.has(raw)) return fail(400, 'caretaking_goal_invalid', 'dimension_key');
  return raw as CaretakingDimensionKey;
}

export function overviewApi(
  store: Store,
  user: Actor,
  method: string,
  url: URL,
  input: Json,
): Json | undefined {
  const path = url.pathname;
  const baseMatch = /^\/api\/repositories\/([^/]+)\/overview(?:\/(.*))?$/.exec(path);
  if (!baseMatch) return undefined;

  const repoId = baseMatch[1]!;
  const sub = baseMatch[2] ?? '';
  repository(store, user, repoId);
  const actorId = `user:${user.id}`;

  // 1. GET /api/repositories/:id/overview
  if (sub === '' && method === 'GET') {
    const view = buildRepositoryOverview(store, repoId);
    return {
      ...view,
      permissions: {
        can_write_tasks: canCapability(user, repoId, 'tasks.write'),
        can_configure: canCapability(user, repoId, 'config.write'),
      },
    } as unknown as Json;
  }

  // 2. GET /api/repositories/:id/overview/status (zero disk JSON IO lightweight poll)
  if (sub === 'status' && method === 'GET') {
    return buildOverviewStatus(store, repoId);
  }

  // 3. GET /api/repositories/:id/overview/runs
  if (sub === 'runs' && method === 'GET') {
    const rawLimit = Number(url.searchParams.get('limit') ?? 20);
    const rawOffset = Number(url.searchParams.get('offset') ?? 0);
    const limit = Number.isSafeInteger(rawLimit) && rawLimit >= 1 ? Math.min(100, rawLimit) : 20;
    const offset = Number.isSafeInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
    const statusParam = url.searchParams.get('status') ?? undefined;
    const allowedRunStatus = new Set(['queued', 'running', 'succeeded', 'skipped', 'failed']);
    const status = statusParam && allowedRunStatus.has(statusParam) ? statusParam as any : undefined;
    const page = listCaretakingRuns(store, repoId, { limit, offset, status });
    return {
      runs: page.runs,
      total: page.total,
      next_offset: page.has_more ? offset + limit : null,
    } as unknown as Json;
  }

  // 4. GET /api/repositories/:id/overview/runs/:runId
  const runDetailMatch = /^runs\/([^/]+)$/.exec(sub);
  if (runDetailMatch && method === 'GET') {
    const runId = safeDecodeParam(runDetailMatch[1]!, 'caretaking_run_not_found');
    const run = getCaretakingRun(store, repoId, runId);
    if (!run) return fail(404, 'caretaking_run_not_found');
    const snapshot = run.payload_path && run.payload_sha256
      ? readRunPayload(store, run.payload_path, run.payload_sha256)
      : null;
    return { run, snapshot } as unknown as Json;
  }

  // 5. POST /api/repositories/:id/overview/evaluate
  if (sub === 'evaluate' && method === 'POST') {
    fields(input, ['reason', 'instruction']);
    const policy = store.get('SELECT enabled FROM policies WHERE repository_id=?', repoId);
    if (!policy?.enabled) return fail(409, 'project_disabled');
    const reason = typeof input.reason === 'string' ? input.reason : undefined;
    const instruction = typeof input.instruction === 'string' ? input.instruction : undefined;
    const result = triggerCaretakingEvaluation(store, repoId, {
      source: 'manual',
      actorId,
      reason,
      instruction,
    });
    return result as unknown as Json;
  }

  // 6. PUT /api/repositories/:id/overview/settings
  if (sub === 'settings' && method === 'PUT') {
    fields(input, ['enabled', 'target_scores', 'schedule_id', 'expected_revision']);
    const scheduleId = input.schedule_id === undefined
      ? undefined
      : (input.schedule_id === null || input.schedule_id === '' ? null : String(input.schedule_id));
    if (scheduleId !== undefined) validateScheduleBinding(store, repoId, scheduleId);
    if (
      input.expected_revision !== undefined &&
      (typeof input.expected_revision !== 'number' || !Number.isSafeInteger(input.expected_revision) || input.expected_revision < 0)
    ) {
      return fail(400, 'caretaking_settings_invalid', 'expected_revision');
    }
    const expectedRevision = input.expected_revision as number | undefined;
    const settings = saveCaretakingSettings(store, repoId, actorId, {
      ...(typeof input.enabled === 'boolean' ? { enabled: input.enabled } : {}),
      ...(input.target_scores !== undefined ? { target_scores: input.target_scores as any } : {}),
      ...(scheduleId !== undefined ? { schedule_id: scheduleId } : {}),
      ...(expectedRevision !== undefined ? { expected_revision: expectedRevision } : {}),
    });
    return {
      settings,
      bound_schedule: resolveBoundCaretakingSchedule(store, repoId, settings.schedule_id),
    } as unknown as Json;
  }

  // 7. GET / POST /api/repositories/:id/overview/goals
  if (sub === 'goals') {
    if (method === 'GET') {
      const statusParam = url.searchParams.get('status') ?? undefined;
      const kindParam = url.searchParams.get('kind') ?? undefined;
      if (statusParam && !goalStatusSet.has(statusParam)) return fail(400, 'caretaking_goal_invalid', 'status');
      if (kindParam && !goalKindSet.has(kindParam)) return fail(400, 'caretaking_goal_invalid', 'kind');
      const goalRows = listCaretakingGoals(store, repoId, {
        status: statusParam as CaretakingGoalStatus | undefined,
        kind: kindParam as CaretakingGoalKind | undefined,
      });
      const allLinks = listGoalLinks(store, repoId);
      const linksByGoal = new Map<string, CaretakingGoalLinkRow[]>();
      for (const l of allLinks) {
        const list = linksByGoal.get(l.goal_id) ?? [];
        list.push(l);
        linksByGoal.set(l.goal_id, list);
      }
      const settings = getCaretakingSettings(store, repoId);
      return {
        goals: goalRows.map(g => enrichGoalSummary(g, linksByGoal.get(g.id) ?? [], null)),
        goals_revision: settings.goals_revision,
      } as unknown as Json;
    }
    if (method === 'POST') {
      fields(input, [
        'kind',
        'title',
        'description',
        'criteria',
        'target_date',
        'dimension_key',
        'finding_fingerprint',
        'source_run_id',
        'source_evidence',
        'pinned_links',
      ]);
      const kind = (typeof input.kind === 'string' ? input.kind : 'milestone') as CaretakingGoalKind;
      const created = createCaretakingGoal(store, repoId, actorId, {
        kind,
        title: typeof input.title === 'string' ? input.title : '',
        description: typeof input.description === 'string' ? input.description : undefined,
        criteria: Array.isArray(input.criteria) ? input.criteria.map(String) : undefined,
        target_date: input.target_date === null || input.target_date === undefined ? (input.target_date as null | undefined) : String(input.target_date),
        dimension_key: parseDimensionKeyInput(input.dimension_key),
        finding_fingerprint: input.finding_fingerprint === null || input.finding_fingerprint === undefined ? null : String(input.finding_fingerprint),
        source_run_id: input.source_run_id === null || input.source_run_id === undefined ? null : String(input.source_run_id),
        source_evidence: parseSourceEvidence(input.source_evidence),
        pinned_links: parsePinnedLinksInput(input.pinned_links),
      });
      return {
        ...created,
        links: listGoalLinks(store, repoId, created.goal.id),
      } as unknown as Json;
    }
    return fail(405, 'method_not_allowed');
  }

  // 8. POST /api/repositories/:id/overview/goals/:goalId/links
  const goalLinksMatch = /^goals\/([^/]+)\/links$/.exec(sub);
  if (goalLinksMatch && method === 'POST') {
    const goalId = safeDecodeParam(goalLinksMatch[1]!, 'caretaking_goal_invalid');
    fields(input, ['action', 'object_type', 'object_ref', 'object_number', 'source', 'object_state', 'object_title', 'relation_note', 'expected_revision']);
    const action = String(input.action ?? 'link');
    if (!['pin', 'link', 'exclude', 'remove'].includes(action)) {
      return fail(400, 'caretaking_goal_link_invalid', 'action');
    }
    const objectType = String(input.object_type ?? '') as CaretakingLinkObjectType;
    if (!linkObjectTypeSet.has(objectType)) return fail(400, 'caretaking_goal_link_invalid', 'object_type');
    const objectRef = normalizeObjectRefInput(input.object_ref, input.object_number, objectType);
    const source = input.source !== undefined ? String(input.source) as CaretakingLinkSource : 'manual';
    if (!linkSourceSet.has(source)) return fail(400, 'caretaking_goal_link_invalid', 'source');
    const expectedRevision = input.expected_revision === undefined ? undefined : Number(input.expected_revision);
    if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)) {
      return fail(400, 'caretaking_goal_invalid', 'expected_revision');
    }
    const mutated = mutateCaretakingGoalLink(store, repoId, goalId, actorId, {
      action: action as 'pin' | 'link' | 'exclude' | 'remove',
      object_type: objectType,
      object_ref: objectRef,
      source,
      object_state: typeof input.object_state === 'string' ? input.object_state : null,
      object_title: typeof input.object_title === 'string' ? input.object_title : null,
      relation_note: typeof input.relation_note === 'string' ? input.relation_note : null,
      expected_revision: expectedRevision,
    });
    return mutated as unknown as Json;
  }

  // 9. GET / PATCH / DELETE /api/repositories/:id/overview/goals/:goalId
  const goalMatch = /^goals\/([^/]+)$/.exec(sub);
  if (goalMatch) {
    const goalId = safeDecodeParam(goalMatch[1]!, 'caretaking_goal_invalid');
    if (method === 'GET') {
      return buildGoalDetailView(store, repoId, goalId);
    }
    if (method === 'PATCH') {
      fields(input, ['title', 'description', 'criteria', 'target_date', 'dimension_key', 'status', 'expected_revision']);
      const hasDefFields = ['title', 'description', 'criteria', 'target_date', 'dimension_key'].some(k => input[k] !== undefined);
      const hasStatus = input.status !== undefined;
      if (!hasDefFields && !hasStatus) return fail(400, 'caretaking_goal_invalid');
      if (hasStatus && (typeof input.status !== 'string' || !goalStatusSet.has(input.status))) {
        return fail(400, 'caretaking_goal_status_invalid');
      }
      const expectedRevision = input.expected_revision === undefined ? undefined : Number(input.expected_revision);
      if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)) {
        return fail(400, 'caretaking_goal_invalid', 'expected_revision');
      }

      let goalRow: CaretakingGoalRow;
      let definition: any = null;
      if (hasDefFields) {
        const updatedDef = updateCaretakingGoalDefinition(store, repoId, goalId, actorId, {
          ...(input.title !== undefined ? { title: String(input.title) } : {}),
          ...(input.description !== undefined ? { description: String(input.description) } : {}),
          ...(input.criteria !== undefined ? { criteria: Array.isArray(input.criteria) ? input.criteria.map(String) : fail(400, 'caretaking_goal_invalid', 'criteria') } : {}),
          ...(input.target_date !== undefined ? { target_date: input.target_date === null ? null : String(input.target_date) } : {}),
          ...(input.dimension_key !== undefined ? { dimension_key: parseDimensionKeyInput(input.dimension_key) } : {}),
          expected_revision: expectedRevision,
        });
        goalRow = updatedDef.goal;
        definition = updatedDef.definition;
      } else {
        const existing = getCaretakingGoal(store, repoId, goalId);
        if (!existing) return fail(404, 'caretaking_goal_not_found');
        if (expectedRevision !== undefined && expectedRevision !== existing.revision) {
          return fail(409, 'caretaking_goal_revision_conflict');
        }
        goalRow = existing;
      }

      if (hasStatus) {
        goalRow = updateCaretakingGoalStatus(store, repoId, goalId, actorId, String(input.status) as CaretakingGoalStatus);
      }
      if (!definition) {
        definition = readGoalDefinitionPayload(store, goalRow.payload_path, goalRow.payload_sha256);
      }
      return {
        goal: goalRow,
        definition,
        links: listGoalLinks(store, repoId, goalId),
      } as unknown as Json;
    }
    if (method === 'DELETE') {
      fields(input, []);
      return deleteCaretakingGoal(store, repoId, goalId, actorId) as unknown as Json;
    }
    return fail(405, 'method_not_allowed');
  }

  // 10. PATCH /api/repositories/:id/overview/findings/:fingerprint
  const findingMatch = /^findings\/(.+)$/.exec(sub);
  if (findingMatch && method === 'PATCH') {
    let fingerprint = '';
    try {
      fingerprint = decodeURIComponent(findingMatch[1]!);
    } catch {
      return fail(400, 'caretaking_finding_invalid', 'fingerprint');
    }
    fields(input, ['state', 'snoozed_until', 'dismiss_reason', 'primary_ref', 'dimension_key']);
    const finding = updateCaretakingFindingState(store, repoId, fingerprint, actorId, {
      state: String(input.state ?? '') as 'open' | 'dismissed' | 'snoozed',
      snoozed_until: input.snoozed_until === null || input.snoozed_until === undefined ? null : String(input.snoozed_until),
      dismiss_reason: input.dismiss_reason === null || input.dismiss_reason === undefined ? null : String(input.dismiss_reason),
      primary_ref: typeof input.primary_ref === 'string' ? input.primary_ref : undefined,
      dimension_key: parseDimensionKeyInput(input.dimension_key) ?? undefined,
    });
    return {
      finding: {
        ...finding,
        snooze_active: isFindingSnoozeActive(finding),
      },
    } as unknown as Json;
  }

  return fail(404, 'not_found');
}

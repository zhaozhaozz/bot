import type { Store } from '../storage/database.js';
import { authorize, type ActorContext } from '../identity/authorization.js';
import { fail, type Json } from '../core/security.js';
import {
  CARETAKING_DIMENSION_KEYS,
  CARETAKING_GOAL_KINDS,
  CARETAKING_GOAL_STATUSES,
  CARETAKING_LINK_OBJECT_TYPES,
  CARETAKING_LINK_SOURCES,
  type CaretakingDimensionKey,
  type CaretakingEvidence,
  type CaretakingGoalKind,
  type CaretakingGoalStatus,
  type CaretakingLinkObjectType,
  type CaretakingLinkSource,
} from './types.js';
import { isFindingSnoozeActive } from './scoring.js';
import {
  createCaretakingGoal,
  getCaretakingGoal,
  getCaretakingRun,
  getCaretakingSettings,
  getLatestSucceededRun,
  listCaretakingGoals,
  listGoalLinks,
  mutateCaretakingGoalLink,
  readRunPayload,
  updateCaretakingFindingState,
  updateCaretakingGoalDefinition,
  updateCaretakingGoalStatus,
} from './storage.js';
import { triggerCaretakingEvaluation } from './dispatch.js';
import {
  buildGoalDetailView,
  buildRepositoryOverview,
  normalizeObjectRefInput,
} from './api.js';

export const CARETAKING_MANAGEMENT_QUERIES = [
  'get_repo_overview',
  'list_repo_goals',
  'get_repo_goal',
  'get_caretaking_run',
] as const;

export const CARETAKING_MANAGEMENT_COMMANDS = [
  'overview.goal_save',
  'overview.goal_link',
  'overview.goal_status',
  'overview.finding_state',
  'overview.evaluate_now',
] as const;

export const CARETAKING_MANAGEMENT_QUERY_SET = new Set<string>(CARETAKING_MANAGEMENT_QUERIES);
export const CARETAKING_MANAGEMENT_COMMAND_SET = new Set<string>(CARETAKING_MANAGEMENT_COMMANDS);
/** Local control-plane overview metadata mutations that do not need live GitHub installation credentials. */
export const CARETAKING_METADATA_COMMAND_SET = new Set<string>([
  'overview.goal_save',
  'overview.goal_link',
  'overview.goal_status',
  'overview.finding_state',
]);

export function overviewConsolePath(projectId: string): string {
  return `#/projects/${projectId}/overview`;
}

const goalKindSet = new Set<string>(CARETAKING_GOAL_KINDS);
const goalStatusSet = new Set<string>(CARETAKING_GOAL_STATUSES);
const linkObjectTypeSet = new Set<string>(CARETAKING_LINK_OBJECT_TYPES);
const linkSourceSet = new Set<string>(CARETAKING_LINK_SOURCES);
const dimKeySet = new Set<string>(CARETAKING_DIMENSION_KEYS);

export function runCaretakingManagementQuery(
  store: Store,
  actor: ActorContext,
  operation: string,
  projectId: string,
  args: Record<string, any>,
  projectRevision: string,
): Json {
  authorize(actor, 'tasks.read', { project_id: projectId });
  const repo = store.get('SELECT id, full_name FROM repositories WHERE id=?', projectId);
  if (!repo) return fail(404, 'repository_not_found');
  const consolePath = overviewConsolePath(projectId);

  if (operation === 'get_repo_overview') {
    const overview = buildRepositoryOverview(store, projectId);
    return {
      ...overview,
      project_id: projectId,
      project_name: String(repo.full_name),
      revision: projectRevision,
      console_path: consolePath,
    } as unknown as Json;
  }

  if (operation === 'list_repo_goals') {
    const status = typeof args.status === 'string' && args.status ? args.status : undefined;
    const kind = typeof args.kind === 'string' && args.kind ? args.kind : undefined;
    if (status && !goalStatusSet.has(status)) return fail(400, 'invalid_management_arguments', 'status');
    if (kind && !goalKindSet.has(kind)) return fail(400, 'invalid_management_arguments', 'kind');
    const goalRows = listCaretakingGoals(store, projectId, {
      status: status as CaretakingGoalStatus | undefined,
      kind: kind as CaretakingGoalKind | undefined,
    });
    const allLinks = listGoalLinks(store, projectId);
    const linksByGoal = new Map<string, typeof allLinks>();
    for (const l of allLinks) {
      const list = linksByGoal.get(l.goal_id) ?? [];
      list.push(l);
      linksByGoal.set(l.goal_id, list);
    }
    const settings = getCaretakingSettings(store, projectId);
    return {
      project_id: projectId,
      project_name: String(repo.full_name),
      revision: projectRevision,
      goals_revision: settings.goals_revision,
      goals: goalRows.map(g => {
        const links = linksByGoal.get(g.id) ?? [];
        const openIssue = links.find(l => l.object_type === 'issue' && (l.object_state === 'open' || l.object_state === null)) ?? null;
        return { ...g, links, open_issue_link: openIssue };
      }),
      console_path: consolePath,
    } as unknown as Json;
  }

  if (operation === 'get_repo_goal') {
    const goalId = typeof args.goal_id === 'string' && args.goal_id.trim()
      ? args.goal_id.trim()
      : (typeof args.id === 'string' && args.id.trim() ? args.id.trim() : '');
    if (!goalId) return fail(400, 'invalid_management_arguments', 'goal_id');
    const detail = buildGoalDetailView(store, projectId, goalId);
    return {
      project_id: projectId,
      project_name: String(repo.full_name),
      revision: projectRevision,
      ...detail,
      console_path: consolePath,
    } as unknown as Json;
  }

  if (operation === 'get_caretaking_run') {
    const requestedRunId = typeof args.run_id === 'string' && args.run_id.trim()
      ? args.run_id.trim()
      : (typeof args.id === 'string' && args.id.trim() ? args.id.trim() : '');
    const run = requestedRunId
      ? getCaretakingRun(store, projectId, requestedRunId)
      : getLatestSucceededRun(store, projectId);
    if (!run) {
      if (requestedRunId) return fail(404, 'caretaking_run_not_found');
      return {
        project_id: projectId,
        project_name: String(repo.full_name),
        revision: projectRevision,
        run: null,
        snapshot: null,
        console_path: consolePath,
      } as unknown as Json;
    }
    const snapshot = run.payload_path && run.payload_sha256
      ? readRunPayload(store, run.payload_path, run.payload_sha256)
      : null;
    return {
      project_id: projectId,
      project_name: String(repo.full_name),
      revision: projectRevision,
      run,
      snapshot,
      console_path: consolePath,
    } as unknown as Json;
  }

  return fail(400, 'unknown_management_query');
}

export function executeCaretakingManagementCommand(
  store: Store,
  actor: ActorContext,
  operation: string,
  projectId: string,
  args: Json,
): Json {
  authorize(actor, 'tasks.write', { project_id: projectId });
  const repo = store.get('SELECT id, full_name FROM repositories WHERE id=?', projectId);
  if (!repo) return fail(404, 'repository_not_found');
  const actorId = actor.principal_id;
  const consolePath = overviewConsolePath(projectId);

  if (operation === 'overview.goal_save') {
    const goalId = typeof args.goal_id === 'string' && args.goal_id.trim() ? args.goal_id.trim() : null;
    const dimRaw = args.dimension_key;
    const dimKey = dimRaw === undefined
      ? undefined
      : (dimRaw === null || dimRaw === '' ? null : (dimKeySet.has(String(dimRaw)) ? String(dimRaw) as CaretakingDimensionKey : fail(400, 'caretaking_goal_invalid', 'dimension_key')));

    if (goalId) {
      for (const createOnlyKey of ['kind', 'finding_fingerprint', 'source_run_id', 'source_evidence', 'pinned_links'] as const) {
        if (args[createOnlyKey] !== undefined) {
          return fail(400, 'invalid_management_arguments', createOnlyKey);
        }
      }
      const existing = getCaretakingGoal(store, projectId, goalId);
      if (!existing) return fail(404, 'caretaking_goal_not_found');
      const expectedGoalRev = args.expected_goal_revision !== undefined ? Number(args.expected_goal_revision) : undefined;
      const updated = updateCaretakingGoalDefinition(store, projectId, goalId, actorId, {
        ...(args.title !== undefined ? { title: String(args.title) } : {}),
        ...(args.description !== undefined ? { description: String(args.description) } : {}),
        ...(Array.isArray(args.criteria) ? { criteria: args.criteria.map(String) } : {}),
        ...(args.target_date !== undefined ? { target_date: args.target_date === null ? null : String(args.target_date) } : {}),
        ...(dimKey !== undefined ? { dimension_key: dimKey } : {}),
        ...(expectedGoalRev !== undefined ? { expected_revision: expectedGoalRev } : {}),
      });
      return {
        saved: true,
        created: false,
        project_id: projectId,
        goal: updated.goal,
        definition: updated.definition,
        links: listGoalLinks(store, projectId, goalId),
        console_path: consolePath,
      } as unknown as Json;
    }

    const kind = (typeof args.kind === 'string' && goalKindSet.has(args.kind) ? args.kind : 'milestone') as CaretakingGoalKind;
    const pinnedLinks = Array.isArray(args.pinned_links)
      ? args.pinned_links.map((item: any) => {
          const objectType = String(item?.object_type ?? '') as CaretakingLinkObjectType;
          if (!linkObjectTypeSet.has(objectType)) return fail(400, 'caretaking_goal_link_invalid', 'object_type');
          const objectRef = normalizeObjectRefInput(item?.object_ref, item?.object_number, objectType);
          return {
            object_type: objectType,
            object_ref: objectRef,
            ...(typeof item?.relation_note === 'string' ? { relation_note: item.relation_note } : {}),
          };
        })
      : undefined;
    const sourceEvidence = Array.isArray(args.source_evidence)
      ? (args.source_evidence as unknown as CaretakingEvidence[])
      : undefined;

    const created = createCaretakingGoal(store, projectId, actorId, {
      kind,
      title: typeof args.title === 'string' ? args.title : '',
      description: typeof args.description === 'string' ? args.description : undefined,
      criteria: Array.isArray(args.criteria) ? args.criteria.map(String) : undefined,
      target_date: args.target_date === null || args.target_date === undefined ? (args.target_date as null | undefined) : String(args.target_date),
      dimension_key: dimKey,
      finding_fingerprint: typeof args.finding_fingerprint === 'string' ? args.finding_fingerprint : null,
      source_run_id: typeof args.source_run_id === 'string' ? args.source_run_id : null,
      source_evidence: sourceEvidence,
      pinned_links: pinnedLinks,
    });
    return {
      saved: true,
      created: created.created,
      project_id: projectId,
      goal: created.goal,
      definition: created.definition,
      links: listGoalLinks(store, projectId, created.goal.id),
      console_path: consolePath,
    } as unknown as Json;
  }

  if (operation === 'overview.goal_link') {
    const goalId = typeof args.goal_id === 'string' ? args.goal_id.trim() : '';
    if (!goalId) return fail(400, 'invalid_management_arguments', 'goal_id');
    const action = typeof args.action === 'string' ? args.action : 'link';
    if (!['link', 'pin', 'exclude', 'remove'].includes(action)) {
      return fail(400, 'caretaking_goal_link_invalid', 'action');
    }
    const objectType = String(args.object_type ?? '') as CaretakingLinkObjectType;
    if (!linkObjectTypeSet.has(objectType)) return fail(400, 'caretaking_goal_link_invalid', 'object_type');
    const objectRef = normalizeObjectRefInput(args.object_ref, args.object_number, objectType);
    const source = (typeof args.source === 'string' && linkSourceSet.has(args.source)
      ? args.source
      : 'agent_created') as CaretakingLinkSource;

    const mutated = mutateCaretakingGoalLink(store, projectId, goalId, actorId, {
      action: action as 'link' | 'pin' | 'exclude' | 'remove',
      object_type: objectType,
      object_ref: objectRef,
      source,
      object_state: typeof args.object_state === 'string' ? args.object_state : null,
      object_title: typeof args.object_title === 'string' ? args.object_title : null,
      relation_note: typeof args.relation_note === 'string' ? args.relation_note : null,
    });
    return {
      linked: action === 'link' || action === 'pin',
      action,
      project_id: projectId,
      goal: mutated.goal,
      links: mutated.links,
      console_path: consolePath,
    } as unknown as Json;
  }

  if (operation === 'overview.goal_status') {
    const goalId = typeof args.goal_id === 'string' ? args.goal_id.trim() : '';
    const status = typeof args.status === 'string' ? args.status : '';
    if (!goalId) return fail(400, 'invalid_management_arguments', 'goal_id');
    if (!goalStatusSet.has(status)) return fail(400, 'caretaking_goal_status_invalid');
    const goal = updateCaretakingGoalStatus(store, projectId, goalId, actorId, status as CaretakingGoalStatus);
    return {
      updated: true,
      project_id: projectId,
      goal,
      console_path: consolePath,
    } as unknown as Json;
  }

  if (operation === 'overview.finding_state') {
    const fingerprint = typeof args.fingerprint === 'string' ? args.fingerprint.trim() : '';
    const state = typeof args.state === 'string' ? args.state : '';
    if (!fingerprint) return fail(400, 'invalid_management_arguments', 'fingerprint');
    if (!['open', 'dismissed', 'snoozed'].includes(state)) return fail(400, 'caretaking_finding_state_invalid');
    const dimRaw = args.dimension_key;
    const dimKey = typeof dimRaw === 'string' && dimKeySet.has(dimRaw) ? (dimRaw as CaretakingDimensionKey) : undefined;
    const finding = updateCaretakingFindingState(store, projectId, fingerprint, actorId, {
      state: state as 'open' | 'dismissed' | 'snoozed',
      snoozed_until: typeof args.snoozed_until === 'string' ? args.snoozed_until : null,
      dismiss_reason: typeof args.dismiss_reason === 'string' ? args.dismiss_reason : null,
      primary_ref: typeof args.primary_ref === 'string' ? args.primary_ref : undefined,
      dimension_key: dimKey,
    });
    return {
      updated: true,
      project_id: projectId,
      finding: { ...finding, snooze_active: isFindingSnoozeActive(finding) },
      console_path: consolePath,
    } as unknown as Json;
  }

  if (operation === 'overview.evaluate_now') {
    const reason = typeof args.reason === 'string' ? args.reason : undefined;
    const instruction = typeof args.instruction === 'string' ? args.instruction : undefined;
    const result = triggerCaretakingEvaluation(store, projectId, {
      source: 'assistant',
      actorId,
      reason,
      instruction,
    });
    return {
      project_id: projectId,
      ...result,
      console_path: consolePath,
    } as unknown as Json;
  }

  return fail(400, 'unknown_management_command');
}

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Row, Store } from '../storage/database.js';
import type { GitHub } from '../github/client.js';
import { stop, TaskError, type Redactor } from '../agent/common.js';
import { randomId } from '../core/security.js';
import { defaultManagerPrompt, effectiveManagerPrompt } from '../dispatch/settings.js';
import { registerEventWork } from '../tasks/event-adapters.js';
import {
  CARETAKING_DIMENSIONS,
  CARETAKING_RUN_SCHEMA,
  type CaretakingCiSignals,
  type CaretakingDimensionKey,
  type CaretakingFindingSnapshot,
  type CaretakingGoalDefinitionFile,
  type CaretakingObjectiveSignals,
  type CaretakingRunSnapshot,
  type CaretakingTriggerSource,
} from './types.js';
import {
  buildEvaluatedDimensions,
  computeOverallScore,
  excludedLinksForGoal,
  isFindingSnoozeActive,
  validateCaretakingSubmission,
  type CaretakingValidationContext,
} from './scoring.js';
import {
  commitCaretakingRunSucceeded,
  ensureRunForTask,
  getCaretakingSettings,
  getLatestSucceededRun,
  listCaretakingFindingStates,
  listCaretakingGoals,
  listGoalLinks,
  markCaretakingRunEnded,
  readGoalDefinitionPayload,
  readRunPayload,
} from './storage.js';
import { CARETAKING_ADAPTER_ID } from './dispatch.js';

const caretakingEvaluateBuiltin = readFileSync(
  resolve(import.meta.dirname, '../../docs/prompts/caretaking-evaluate.md'),
  'utf8',
);

const THIRTY_DAYS_MS = 30 * 24 * 3600_000;
const MAX_TARGETED_LINK_REFRESHES = 25;

interface KnownGithubObject {
  object_type: 'issue' | 'pr';
  object_number: number;
  state: 'open' | 'closed' | 'merged';
  title: string;
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

async function safeGet<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  try {
    const value = await fn();
    return value ?? fallback;
  } catch (error) {
    // Never swallow GitHub rate-limit (`retry_wait`), permission (`waiting_permission`), or cancellation (`cancelled`)
    // TaskErrors; only genuine missing resources (404 with allow404=true -> null) or unexpected non-TaskError noise fall back.
    if (error instanceof TaskError) throw error;
    return fallback;
  }
}

function buildWorkPrompt(store: Store, repositoryId: string, instruction?: string): string {
  const sections: string[] = [caretakingEvaluateBuiltin.trimEnd()];
  const managerPrompt = effectiveManagerPrompt(store, repositoryId);
  if (managerPrompt.trim() && managerPrompt.trim() !== defaultManagerPrompt.trim()) {
    sections.push(`## Project Manager Prompt (Context Only)\n\n${managerPrompt.trim()}`);
  }
  if (instruction && instruction.trim()) {
    sections.push(`## Scheduled Check Focus\n\n${instruction.trim()}`);
  }
  return sections.join('\n\n');
}

function validationContextFromInput(input: any): CaretakingValidationContext {
  const meta = input?.caretaking ?? {};
  return {
    hasPreviousRun: Boolean(meta.previous_run_id),
    activeGoalIds: Array.isArray(meta.active_goal_ids) ? meta.active_goal_ids.map(String) : [],
    goalExcludedLinks: meta.goal_excluded_links && typeof meta.goal_excluded_links === 'object' ? meta.goal_excluded_links : {},
    knownFindings: Array.isArray(meta.known_findings) ? meta.known_findings : [],
  };
}

function assertProjectActive(store: Store, task: Row): void {
  const repositoryId = String(task.repository_id);
  const policy = store.get('SELECT enabled FROM policies WHERE repository_id=?', repositoryId);
  if (!policy?.enabled) {
    markCaretakingRunEnded(store, String(task.id), 'skipped', 'repository_policy_disabled');
    stop('repository_policy_disabled', 'cancelled', `仓库 ${repositoryId} 已停用，停止仓库概览评估。`);
  }
  const settings = getCaretakingSettings(store, repositoryId);
  if (!settings.enabled) {
    markCaretakingRunEnded(store, String(task.id), 'skipped', 'caretaking_disabled');
    stop('caretaking_disabled', 'cancelled', `仓库 ${repositoryId} 已关闭日常看护评估，跳过本次评估。`);
  }
}

registerEventWork(CARETAKING_ADAPTER_ID, {
  async prepare(store: Store, github: GitHub, task: Row, input: any, redactor: Redactor) {
    assertProjectActive(store, task);
    const repositoryId = String(task.repository_id);
    const triggerSource: CaretakingTriggerSource =
      input?.trigger_source === 'schedule' || input?.trigger_source === 'assistant' ? input.trigger_source : 'manual';
    const createdBy = typeof input?.created_by === 'string' && input.created_by ? input.created_by : null;

    // 1. Resolve trusted base branch and its current HEAD SHA (strictly never an unmerged PR branch).
    const policy = store.get('SELECT base_branch FROM policies WHERE repository_id=?', repositoryId);
    const configuredBase = String(policy?.base_branch || '').trim();
    let baseBranch = configuredBase || github.defaultBranch;
    let ref = await github.ref(baseBranch);
    if (!ref?.object?.sha && configuredBase && configuredBase !== github.defaultBranch) {
      baseBranch = github.defaultBranch;
      ref = await github.ref(baseBranch);
    }
    const headSha = String(ref?.object?.sha || '');
    if (!headSha || !/^[a-f0-9]{40}$/.test(headSha)) {
      stop('repository_has_no_commit', 'waiting_configuration', `可信基准分支 ${baseBranch} 没有可读取的提交，无法执行仓库概览评估。`);
    }

    const runRow = ensureRunForTask(store, repositoryId, String(task.id), {
      triggerSource,
      createdBy,
      status: 'running',
      baseBranch,
      headSha,
    });

    // 2. Load previous succeeded snapshot (fail-soft if a historical file is missing/corrupt).
    const previousRunRow = getLatestSucceededRun(store, repositoryId);
    let previousSnapshot: CaretakingRunSnapshot | null = null;
    if (previousRunRow?.payload_path && previousRunRow.payload_sha256) {
      try {
        previousSnapshot = readRunPayload(store, previousRunRow.payload_path, previousRunRow.payload_sha256);
      } catch {
        previousSnapshot = null;
      }
    }

    // 3. Bounded GitHub read-only signal collection.
    const nowMs = Date.now();
    const thirtyDaysAgoIso = new Date(nowMs - THIRTY_DAYS_MS).toISOString();

    const [recentCommitsRaw, recentIssuesAllRaw, openIssuesRaw, recentPullsRaw, actionsRunsRaw, recentReleasesRaw] = await Promise.all([
      safeGet<any[]>(() => github.request('GET', github.path(`/commits?sha=${encodeURIComponent(headSha)}&per_page=50`), undefined, true), []),
      safeGet<any[]>(() => github.request('GET', github.path('/issues?state=all&sort=updated&direction=desc&per_page=100'), undefined, true), []),
      safeGet<any[]>(() => github.request('GET', github.path('/issues?state=open&sort=updated&direction=asc&per_page=100'), undefined, true), []),
      safeGet<any[]>(() => github.request('GET', github.path('/pulls?state=all&sort=updated&direction=desc&per_page=50'), undefined, true), []),
      safeGet<any>(() => github.request('GET', github.path(`/actions/runs?branch=${encodeURIComponent(baseBranch)}&per_page=50`), undefined, true), null),
      safeGet<any[]>(() => github.request('GET', github.path('/releases?per_page=5'), undefined, true), []),
    ]);

    const commitsList = Array.isArray(recentCommitsRaw) ? recentCommitsRaw : [];
    let commitsSinceLast: number | null = null;
    if (previousRunRow?.head_sha) {
      const idx = commitsList.findIndex(c => String(c?.sha || '') === previousRunRow.head_sha);
      commitsSinceLast = idx >= 0 ? idx : commitsList.length;
    }

    const recentIssuesAll = Array.isArray(recentIssuesAllRaw) ? recentIssuesAllRaw : [];
    const pureRecentIssues = recentIssuesAll.filter(item => item && !item.pull_request);
    const openIssuesOnly = (Array.isArray(openIssuesRaw) ? openIssuesRaw : []).filter(item => item && !item.pull_request);
    const staleIssues30d = openIssuesOnly.filter(item => {
      const updated = Date.parse(String(item.updated_at || item.created_at || ''));
      return Number.isFinite(updated) && updated < nowMs - THIRTY_DAYS_MS;
    }).length;

    const pullsList = Array.isArray(recentPullsRaw) ? recentPullsRaw : [];
    const openPrsCount = pullsList.filter(pr => pr && pr.state === 'open').length;

    const workflowRunsAll = Array.isArray(actionsRunsRaw?.workflow_runs) ? actionsRunsRaw.workflow_runs : [];
    const workflowRuns30d = workflowRunsAll.filter((run: any) => {
      const ts = Date.parse(String(run?.created_at || ''));
      return !Number.isFinite(ts) || ts >= nowMs - THIRTY_DAYS_MS;
    });
    let ci30d: CaretakingCiSignals | null = null;
    if (workflowRuns30d.length > 0) {
      const concluded = workflowRuns30d.filter((r: any) => r.status === 'completed' && typeof r.conclusion === 'string' && r.conclusion);
      const successes = concluded.filter((r: any) => r.conclusion === 'success').length;
      const durations = concluded
        .map((r: any) => {
          const s = Date.parse(String(r.run_started_at || r.created_at || ''));
          const e = Date.parse(String(r.updated_at || ''));
          return Number.isFinite(s) && Number.isFinite(e) && e >= s ? Math.round((e - s) / 1000) : null;
        })
        .filter((d: number | null): d is number => d !== null);
      ci30d = {
        total_runs: workflowRuns30d.length,
        concluded_runs: concluded.length,
        success_rate: concluded.length > 0 ? Number((successes / concluded.length).toFixed(3)) : null,
        median_duration_sec: median(durations),
      };
    }

    // Build lookup map of known GitHub Issues/PRs for link state refreshing and enrichment.
    const knownObjects = new Map<string, KnownGithubObject>();
    for (const issue of [...pureRecentIssues, ...openIssuesOnly]) {
      const num = Number(issue?.number);
      if (!Number.isSafeInteger(num) || num < 1) continue;
      knownObjects.set(`issue:${num}`, {
        object_type: 'issue',
        object_number: num,
        state: issue.state === 'closed' ? 'closed' : 'open',
        title: String(issue.title || '').slice(0, 300),
      });
    }
    for (const pr of pullsList) {
      const num = Number(pr?.number);
      if (!Number.isSafeInteger(num) || num < 1) continue;
      knownObjects.set(`pr:${num}`, {
        object_type: 'pr',
        object_number: num,
        state: pr.merged_at ? 'merged' : pr.state === 'closed' ? 'closed' : 'open',
        title: String(pr.title || '').slice(0, 300),
      });
    }

    // 4. Load active goals and refresh live GitHub state of existing links.
    const activeGoalRows = listCaretakingGoals(store, repositoryId, { status: 'active' });
    const allLinks = listGoalLinks(store, repositoryId);
    const linksByGoal = new Map<string, typeof allLinks>();
    for (const link of allLinks) {
      const list = linksByGoal.get(link.goal_id) ?? [];
      list.push(link);
      linksByGoal.set(link.goal_id, list);
    }

    // Targeted refresh for linked Issues/PRs on active goals not covered by the top 100 recent lists.
    let targetedFetches = 0;
    const nowIso = new Date(nowMs).toISOString();
    for (const goalRow of activeGoalRows) {
      for (const link of linksByGoal.get(goalRow.id) ?? []) {
        if (link.object_type !== 'issue' && link.object_type !== 'pr') continue;
        const num = Number(link.object_ref);
        if (!Number.isSafeInteger(num) || num < 1) continue;
        const key = `${link.object_type}:${num}`;
        let info = knownObjects.get(key);
        if (!info && targetedFetches < MAX_TARGETED_LINK_REFRESHES) {
          targetedFetches++;
          const fetched = await safeGet<any>(
            () => github.request('GET', github.path(`/${link.object_type === 'pr' ? 'pulls' : 'issues'}/${num}`), undefined, true),
            null,
          );
          if (fetched && Number(fetched.number) === num) {
            info = {
              object_type: link.object_type,
              object_number: num,
              state: link.object_type === 'pr' && fetched.merged_at ? 'merged' : fetched.state === 'closed' ? 'closed' : 'open',
              title: String(fetched.title || '').slice(0, 300),
            };
            knownObjects.set(key, info);
          }
        }
        if (info && (info.state !== link.object_state || info.title !== link.object_title)) {
          store.run(
            'UPDATE project_caretaking_goal_links SET object_state=?,object_title=?,updated_at=? WHERE goal_id=? AND object_type=? AND object_ref=?',
            info.state,
            info.title,
            nowIso,
            link.goal_id,
            link.object_type,
            link.object_ref,
          );
          link.object_state = info.state;
          link.object_title = info.title;
        }
      }
    }

    const activeGoalsContext: Record<string, unknown>[] = [];
    const activeGoalIds: string[] = [];
    const goalExcludedLinks: Record<string, { object_type: string; object_ref: string }[]> = {};
    for (const row of activeGoalRows) {
      let def: CaretakingGoalDefinitionFile | null = null;
      try {
        def = readGoalDefinitionPayload(store, row.payload_path, row.payload_sha256);
      } catch {
        def = null;
      }
      activeGoalIds.push(row.id);
      const excluded = excludedLinksForGoal(def);
      goalExcludedLinks[row.id] = excluded;
      activeGoalsContext.push({
        id: row.id,
        kind: row.kind,
        dimension_key: row.dimension_key,
        title: def?.title ?? row.title,
        description: def?.description ?? '',
        criteria: def?.criteria ?? [],
        target_date: def?.target_date ?? row.target_date,
        previous_progress_pct: row.progress_pct,
        previous_health_state: row.health_state,
        previous_summary: row.latest_summary,
        finding_fingerprint: row.finding_fingerprint,
        source_evidence: def?.source_evidence ?? [],
        pinned_links: def?.pinned_links ?? [],
        excluded_links: def?.excluded_links ?? [],
        current_links: (linksByGoal.get(row.id) ?? []).map(l => ({
          object_type: l.object_type,
          object_ref: l.object_ref,
          source: l.source,
          state: l.object_state,
          title: l.object_title,
          relation_note: l.relation_note,
        })),
      });
    }

    // 5. Known findings state table & project caretaking settings.
    const settings = getCaretakingSettings(store, repositoryId);
    const knownFindingRows = listCaretakingFindingStates(store, repositoryId);
    const knownFindingsContext = knownFindingRows.map(row => ({
      fingerprint: row.fingerprint,
      dimension_key: row.dimension_key,
      primary_ref: row.primary_ref,
      state: row.state,
      snoozed_until: row.snoozed_until,
      snooze_active: isFindingSnoozeActive(row, nowMs),
      dismiss_reason: row.dismiss_reason,
      goal_id: row.goal_id,
      last_run_id: row.last_run_id,
    }));

    const objectiveSignals: CaretakingObjectiveSignals = {
      commits_since_last: commitsSinceLast,
      hotspots_30d: [],
      ci_30d: ci30d,
      open_issues: openIssuesOnly.length,
      open_prs: openPrsCount,
      stale_issues_30d: staleIssues30d,
    };

    const previousScores: Partial<Record<CaretakingDimensionKey, number | null>> | null = previousSnapshot
      ? Object.fromEntries(previousSnapshot.dimensions.map(d => [d.key, d.score]))
      : previousRunRow?.dim_scores ?? null;

    const contextPayload = redactor.clean({
      repository: {
        id: repositoryId,
        full_name: github.fullName,
        default_branch: github.defaultBranch,
      },
      run_id: runRow.id,
      trigger_source: triggerSource,
      base_branch: baseBranch,
      head_sha: headSha,
      evaluated_window_since: thirtyDaysAgoIso,
      dimensions_catalog: CARETAKING_DIMENSIONS.map(d => ({
        key: d.key,
        name: d.name,
        target_score: settings.target_scores[d.key],
      })),
      target_scores: settings.target_scores,
      objective_signals: objectiveSignals,
      previous_run: previousSnapshot
        ? {
            run_id: previousSnapshot.run_id,
            evaluated_at: previousSnapshot.evaluated_at,
            head_sha: previousSnapshot.head_sha,
            overall_score: previousSnapshot.overall_score,
            overall_summary: previousSnapshot.overall_summary,
            dimensions: previousSnapshot.dimensions.map(d => ({
              key: d.key,
              score: d.score,
              level: d.level,
              summary: d.summary,
            })),
            findings: previousSnapshot.findings.map(f => ({
              fingerprint: f.fingerprint,
              dimension: f.dimension,
              primary_ref: f.primary_ref,
              severity: f.severity,
              title: f.title,
            })),
          }
        : null,
      active_goals: activeGoalsContext,
      known_findings: knownFindingsContext,
      github_signals: {
        recent_commits: commitsList.slice(0, 25).map((c: any) => ({
          sha: String(c?.sha || '').slice(0, 12),
          message: String(c?.commit?.message || '').split('\n')[0]?.slice(0, 180) || '',
          date: c?.commit?.author?.date ?? c?.commit?.committer?.date ?? null,
          author: c?.author?.login ?? c?.commit?.author?.name ?? null,
        })),
        recent_issues: pureRecentIssues.slice(0, 60).map((item: any) => ({
          number: Number(item.number),
          title: String(item.title || '').slice(0, 240),
          state: String(item.state || 'open'),
          labels: Array.isArray(item.labels) ? item.labels.map((l: any) => String(l?.name || l)).slice(0, 10) : [],
          updated_at: item.updated_at ?? null,
          created_at: item.created_at ?? null,
          author: item.user?.login ?? null,
        })),
        recent_pull_requests: pullsList.slice(0, 50).map((pr: any) => ({
          number: Number(pr.number),
          title: String(pr.title || '').slice(0, 240),
          state: pr.merged_at ? 'merged' : String(pr.state || 'open'),
          draft: Boolean(pr.draft),
          head_ref: pr.head?.ref ?? null,
          base_ref: pr.base?.ref ?? null,
          labels: Array.isArray(pr.labels) ? pr.labels.map((l: any) => String(l?.name || l)).slice(0, 10) : [],
          updated_at: pr.updated_at ?? null,
          merged_at: pr.merged_at ?? null,
          author: pr.user?.login ?? null,
        })),
        recent_actions_runs: workflowRuns30d.slice(0, 25).map((r: any) => ({
          id: Number(r.id),
          name: String(r.name || ''),
          event: String(r.event || ''),
          status: String(r.status || ''),
          conclusion: r.conclusion ?? null,
          head_sha: String(r.head_sha || '').slice(0, 12),
          created_at: r.created_at ?? null,
          updated_at: r.updated_at ?? null,
          url: r.html_url ?? null,
        })),
        recent_releases: (Array.isArray(recentReleasesRaw) ? recentReleasesRaw : []).slice(0, 5).map((rel: any) => ({
          tag_name: String(rel?.tag_name || ''),
          name: String(rel?.name || ''),
          draft: Boolean(rel?.draft),
          prerelease: Boolean(rel?.prerelease),
          published_at: rel?.published_at ?? null,
        })),
      },
    });

    // Save compact validation & assembly metadata on task input (never store full raw GitHub lists on task.input).
    input.caretaking = {
      run_id: runRow.id,
      repository_full_name: github.fullName,
      trigger_source: triggerSource,
      base_branch: baseBranch,
      head_sha: headSha,
      previous_run_id: previousRunRow?.id ?? null,
      previous_scores: previousScores,
      target_scores: settings.target_scores,
      objective_signals: objectiveSignals,
      active_goal_ids: activeGoalIds,
      goal_excluded_links: goalExcludedLinks,
      known_findings: knownFindingRows.map(row => ({
        fingerprint: row.fingerprint,
        primary_ref: row.primary_ref,
        dimension_key: row.dimension_key,
        state: row.state,
        snoozed_until: row.snoozed_until,
      })),
      known_objects: Object.fromEntries(knownObjects),
    };

    const workPrompt = buildWorkPrompt(store, repositoryId, typeof input?.instruction === 'string' ? input.instruction : undefined);

    return {
      sha: headSha,
      files: {
        'caretaking_context.json': JSON.stringify(contextPayload, null, 2),
      },
      contextFiles: [
        {
          path: '../context/caretaking_context.json',
          content: 'Authoritative read-only context for this caretaking run: repository metadata, 30-day objective signals, recent GitHub Issues/PRs/Actions/commits, previous evaluation snapshot, active goals (with pinned/excluded links), and known finding states.',
        },
      ],
      context: {
        work_name: '仓库概览评估',
        work_prompt: workPrompt,
        base_branch: baseBranch,
        head_sha: headSha,
        previous_run_id: previousRunRow?.id ?? null,
        active_goals_count: activeGoalIds.length,
        target_scores: settings.target_scores,
      },
    };
  },

  validate(store: Store, task: Row) {
    assertProjectActive(store, task);
  },

  describeRun(_store: Store, _task: Row, input: any) {
    return {
      roleLabel: 'repository overview and caretaking evaluation',
      modeInstructions:
        'Follow the evaluation rules in event_work.work_prompt and inspect ../context/caretaking_context.json plus the read-only trusted base-branch checkout. Run fast bounded read-only checks (e.g. 30-day git hotspots, docs/config/test structure) — never modify repository files, never write to GitHub, and never run heavy full test suites or E2E. Evaluate all 6 fixed dimensions with strong evidence, reuse known finding fingerprints, assess every active goal while honoring excluded_links, and finish directly with finish_caretaking_evaluation (or delegate focused read-only inspection to a worker role first).',
      workPayload: {
        base_branch: input?.context?.base_branch ?? input?.caretaking?.base_branch ?? null,
        head_sha: input?.context?.head_sha ?? input?.caretaking?.head_sha ?? null,
        previous_run_id: input?.context?.previous_run_id ?? input?.caretaking?.previous_run_id ?? null,
        active_goals_count: input?.context?.active_goals_count ?? (Array.isArray(input?.caretaking?.active_goal_ids) ? input.caretaking.active_goal_ids.length : 0),
        target_scores: input?.context?.target_scores ?? input?.caretaking?.target_scores ?? null,
      },
      repairErrorCodes: ['caretaking_submission_invalid', 'agent_output_invalid'],
      // No artificial 24-turn limit; rely on Pi compaction, /results/ paging, guard(), and explicit role budgets if configured.
      turnLimit: null,
    };
  },

  checkResult(_store: Store, _task: Row, input: any, result: any) {
    validateCaretakingSubmission(result, validationContextFromInput(input));
  },

  finish(store: Store, task: Row, input: any, result: any) {
    assertProjectActive(store, task);
    const repositoryId = String(task.repository_id);
    const ctx = validationContextFromInput(input);
    const validated = validateCaretakingSubmission(result, ctx);
    const meta = input?.caretaking ?? {};

    const runRow = ensureRunForTask(store, repositoryId, String(task.id), {
      triggerSource: meta.trigger_source ?? 'manual',
      baseBranch: meta.base_branch ?? null,
      headSha: meta.head_sha ?? String(task.head_sha ?? ''),
      status: 'running',
    });

    const evaluatedDimensions = buildEvaluatedDimensions(validated.dimensions, {
      targetScores: meta.target_scores,
      previousScores: meta.previous_scores,
    });
    const overallScore = computeOverallScore(evaluatedDimensions);
    const evaluatedAt = new Date().toISOString();

    const knownObjects: Record<string, KnownGithubObject> =
      meta.known_objects && typeof meta.known_objects === 'object' ? meta.known_objects : {};

    const enrichedGoalAssessments = validated.goal_assessments.map(assessment => ({
      ...assessment,
      detected_links: assessment.detected_links.map(link => {
        const known = knownObjects[`${link.object_type}:${link.object_number}`];
        return {
          ...link,
          ...(link.state ? {} : known?.state ? { state: known.state } : {}),
          ...(link.title ? {} : known?.title ? { title: known.title } : {}),
        };
      }),
    }));

    const findings: CaretakingFindingSnapshot[] = validated.findings.map(f => ({
      id: `fd_${randomId()}`,
      ...f,
      escalated: Boolean(f.escalated),
    }));

    const objectiveSignals: CaretakingObjectiveSignals = {
      commits_since_last: meta.objective_signals?.commits_since_last ?? null,
      hotspots_30d: validated.hotspots_30d ?? meta.objective_signals?.hotspots_30d ?? [],
      ci_30d: meta.objective_signals?.ci_30d ?? null,
      open_issues: meta.objective_signals?.open_issues ?? null,
      open_prs: meta.objective_signals?.open_prs ?? null,
      stale_issues_30d: meta.objective_signals?.stale_issues_30d ?? null,
    };

    const repoRow = store.get('SELECT full_name FROM repositories WHERE id=?', repositoryId);
    const snapshot: CaretakingRunSnapshot = {
      schema: CARETAKING_RUN_SCHEMA,
      run_id: runRow.id,
      repository_id: repositoryId,
      repository_full_name: String(meta.repository_full_name || repoRow?.full_name || repositoryId),
      task_id: String(task.id),
      trigger_source: (meta.trigger_source ?? runRow.trigger_source ?? 'manual') as CaretakingTriggerSource,
      base_branch: String(meta.base_branch || runRow.base_branch || 'main'),
      head_sha: String(meta.head_sha || runRow.head_sha || task.head_sha || ''),
      previous_run_id: meta.previous_run_id ?? null,
      evaluated_at: evaluatedAt,
      overall_score: overallScore,
      overall_summary: validated.overall_summary,
      objective_signals: objectiveSignals,
      dimensions: evaluatedDimensions,
      findings,
      goal_assessments: enrichedGoalAssessments,
    };

    const committed = commitCaretakingRunSucceeded(store, repositoryId, runRow.id, snapshot, {
      goalExcludedLinks: ctx.goalExcludedLinks,
    });

    return {
      run_id: committed.run.id,
      overall_score: committed.run.overall_score,
      dim_scores: committed.run.dim_scores,
      findings_open_count: committed.run.findings_open_count,
      goals_assessed: enrichedGoalAssessments.length,
      summary: committed.snapshot.overall_summary,
      evaluated_at: committed.snapshot.evaluated_at,
    };
  },

  ended(store: Store, task: Row, code: string, detail?: string) {
    const reason = detail ? `${code}: ${detail}` : code;
    const status = code === 'caretaking_disabled' || code === 'repository_policy_disabled' ? 'skipped' : 'failed';
    markCaretakingRunEnded(store, String(task.id), status, reason);
  },
});

import { assertRequestPullRequest, isRequestedTask } from '../tasks/pull-request.js';
import { checkpoint } from '../tasks/checkpoint.js';
import { resumeParentTasks } from '../tasks/children.js';
import { hasActiveEventSubscriptions, nextEventSubscriptionTimeout, onSubscriptionWake, resumeExpiredEventSubscriptions } from '../tasks/event-subscriptions.js';
import { taskReadScopes } from '../tasks/management.js';
import { claimQueuedTask, preemptedCode } from '../tasks/priority.js';
import { resumeCoordinatedTasks, coordinationApi } from '../tasks/coordination.js';
import { taskConfiguration, executionRuleFiles, taskPermissions } from '../tasks/configuration.js';
import { TaskCommands } from '../tasks/commands.js';
import { authorize, resolvePrincipalActor } from '../identity/authorization.js';
import { assessRetryReport } from '../roles/retries.js';
import { ObsoleteSweep } from '../tasks/obsolete.js';
import { recordRetryFailure, resolveExecutionRetries } from '../tasks/retries.js';
import { roleConfig, roleExecutionModel } from '../roles/run.js';
import { pinRepositorySkillEntries, type PinnedRepositorySkills } from '../roles/skill-defaults.js';
import { mergeApi } from '../roles/merge.js';
import { roleApi, roleProbeApi } from '../roles/api.js';
import { interruptRuns, traceEvent, beginRun, endRun } from '../tasks/trace.js';
import { observation } from '../tasks/evidence.js';
import { runRequest } from '../tasks/request.js';
import { runEventTeam } from '../tasks/event-run.js';
import { assertManagedExecution } from '../tasks/management.js';
import { TaskRecords } from '../tasks/service.js';
import { evaluateDelivery, shouldRunQa, skipQa } from '../tasks/acceptance.js';
import { type Store, type Row } from '../storage/database.js';
import { insertTaskLog, logContent, storedInput, taskInput } from '../storage/payloads.js';
import { diskFull, floorBytes, taskUsageBytes } from '../storage/disk.js';
import { type Manager } from '../projects/service.js';
import { randomId, fail, HttpError, type Json } from '../core/security.js';
import { type Actor, scope } from '../app/auth.js';
import { GitHub } from '../github/client.js';
import { repositoryExecutionDenied } from '../installations/archive.js';
import { assigneesOf } from '../review/queue.js';
import { issueClaims } from '../review/claims.js';
import { dueProgress, settleProgress } from '../review/progress.js';
import { developmentApproved, developmentStopped, ownedPullRequest, developmentLabelForTask, queueDevelopment, type DevelopmentOffer, type GoAhead } from '../review/development.js';
import { BotPrWakeScanner, carryUnconsumedTaskUpdates } from '../review/bot-pr-wake.js';
import { emitReviewOverlapEvents } from '../review/pr-overlap.js';
import { actionsDevelopmentAllowed, actionsSourceIssue } from '../actions/safety.js';
import { currentOperation, FinalizeFailed, VolumeFull, Workspace } from './workspace.js';
import { workspaceContext } from './workspace-tools.js';
import { roleBackendWorkspace } from '../roles/workspace.js';
import { recoverWithManager } from '../roles/manager-recovery.js';
import { automaticState, failureCause, isAttemptFailure } from './failures.js';
import { clip, Redactor, sha, operationId, stop, TaskError } from './common.js';
import { RuleService, resolveRules, ruleErrors, skillIndex, skillFilePath, computerRequest, projectLabels } from '../rules/service.js';
import { repositoryConcurrency } from '../app/settings.js';
import { continueFinishedReview, resumeFinishedReviews } from '../review/continuation.js';
import { type GitCache } from './git-cache.js';
import { covers, projectCeiling, stopAboveCeiling, taskRequiredCeiling } from '../projects/ceiling.js';
import { resumePermissionWaits } from '../tasks/grants.js';
import { eventAdapterId, eventWork } from '../tasks/event-adapters.js';
import { Dispatcher } from '../dispatch/worker.js';
import { managerDecision } from '../dispatch/manager.js';
import { releaseWorktrees } from '../projects/worktrees.js';
import { maintenancePaused, safeShutdown, type WorkItem } from '../maintenance/safe-shutdown.js';
// The modules that own active domain event work register it when loaded.
import '../releases/observe.js';
import '../releases/notes.js';
import '../caretaking/index.js';

export { actionableFinding } from '../review/development.js';

const terminal = ['succeeded', 'pr_opened', 'completed', 'cancelled', 'superseded'];
// The policy a task resolves its rules with, read after the rule fetch: a project's pending .bot/ import (#935) runs in
// that fetch and writes the imported texts into the project's policy and the snapshots of its unfinished tasks.
const rulePolicy = (store: Store, task: Row) => taskConfiguration(store, task, ['rule_overrides'])?.policy ?? store.get('SELECT * FROM policies WHERE repository_id=?', task.repository_id)!;
const automaticRetry = new Set(['retry_wait', 'waiting_configuration', 'waiting_environment', 'waiting_pr_head']);
const retryCycleMs = 8 * 60 * 60 * 1000;
// How often tick() checkpoints running task clocks into task_metrics; a restart loses at most this much per running task.
const metricsCheckpointMs = 30_000;
const engineKinds = "kind IN ('release.observe','release.notes','task.request','task.development')";
// A task stopped here waits for the installation projection, not for a person: the installation was suspended or
// uninstalled, the repository left it, or its scope was being re-verified (scope_pending, set by every scope-changing
// webhook and by the first sync after an upgrade). The GitHub client stops on the same check before each request.
const installationWait = 'github_installation_access_revoked';
// Each engine tick lets such tasks go once the projection allows their repository again, whether the sync finished
// before or after a restart; while access stays denied they keep waiting. A released task is queued like any other, so
// its next checkpoint still applies the project's policy (a project an administrator disabled ends it there).
export function resumeInstallationWaits(store: Store, active: (id: string) => boolean) {
  const denied = new Map<string, boolean>();
  for (const task of store.all(`SELECT id,repository_id FROM tasks WHERE ${engineKinds} AND status='waiting_permission' AND error_code=?`, installationWait)) {
    const repo = String(task.repository_id);
    if (active(task.id)) continue;
    if (!denied.has(repo)) denied.set(repo, repositoryExecutionDenied(store, repo));
    if (denied.get(repo)) continue;
    store.transaction(() => {
      const now = new Date().toISOString();
      if (!store.run("UPDATE tasks SET status='queued',error_code=NULL,next_run_at=0,updated_at=? WHERE id=? AND status='waiting_permission' AND error_code=?", now, task.id, installationWait).changes) return;
      store.run('INSERT INTO task_logs(id,task_id,content,created_at) VALUES(?,?,?,?)', randomId(), task.id, JSON.stringify({
        type: 'queued',
        repository_id: repo,
        code: installationWait,
        detail: '安装同步已确认仓库可以执行，任务自动恢复排队。',
      }), now);
      traceEvent(store, task.id, 'installation_resumed', { code: installationWait, reason: 'Installation projection allows the repository again' }, null, 'framework');
    });
  }
}
const computerSummary = (c: any) => c ? {
  cpus: c.cpus,
  memory_mb: c.memory_mb,
  network: c.network_policy,
  toolchain: c.build?.toolchain || null,
  extra_packages: c.packages || [],
  environment_variables: Object.keys(c.env || {}),
  setup: c.setup ? { state: c.setup.state, exit_code: c.setup.exit_code } : null,
  project_tools: c.applied_tools_revision ? { mount: '/opt/project-tools', bin_in_path_suffix: '/opt/project-tools/bin', read_only: true, revision: c.applied_tools_revision, pending_revision: c.tools_pending ? c.tools_revision : null } : null,
} : null;

// A repository's tasks share its one project computer: up to its concurrency (project value, else the global default) run
// at once, each in its own workspace and under its own claim; the rest stay queued.
export class TaskEngine {
  // Running work by task id, and the task ids running on each repository's computer.
  readonly active = new Map<string, Promise<void>>();
  private readonly running = new Map<string, Set<string>>();
  // Repositories whose last running task is clearing the computer; nothing starts there until it is done.
  private readonly clearing = new Set<string>();
  // Running tasks that have reached their release: they need the computer no longer, so they never keep another task's
  // release from being the last one. They leave this set when they leave `running`.
  private readonly finishing = new Set<string>();
  // The parallel runner calls last granted by the manager, per repository.
  private readonly granted = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private closing = false;
  private unpause: (() => void)[] = [];
  private readonly merging = new Map<string, Promise<unknown>>();
  // When tick() last moved running clocks into task_metrics.runtime_ms.
  private metricsCheckpointAt = 0;
  readonly rules: RuleService;
  // #713: moves tasks nobody needs to act on out of 待处理; main.ts runs it in the background, run() for its own work.
  readonly obsolete: ObsoleteSweep;
  readonly botPrWake: BotPrWakeScanner;
  // Decides the Manager events in the background; a decided event's new tasks start on the next tick.
  readonly dispatcher: Dispatcher;
  constructor(readonly store: Store, readonly manager: Manager, readonly githubUrl?: string, readonly gitCache?: GitCache, readonly evaluate = evaluateDelivery) {
    this.rules = new RuleService(store, manager, githubUrl);
    this.obsolete = new ObsoleteSweep(store);
    this.botPrWake = new BotPrWakeScanner(store, githubUrl);
    this.dispatcher = new Dispatcher(store, (s, context) => managerDecision(s, context, githubUrl, manager), () => queueMicrotask(() => this.tick()));
    // Safe shutdown (#1463): while paused nothing new starts here; the work still running is what the pause waits for.
    this.unpause = [safeShutdown.provide('engine', () => this.pausingWork()), safeShutdown.onResume(() => queueMicrotask(() => this.tick()))];
  }
  // The running tasks of one repository, for callers that must wait until they have stopped.
  working(repositoryId: string): Promise<void>[] {
    return [...this.running.get(repositoryId) || []].map(id => this.active.get(id)).filter((work): work is Promise<void> => !!work);
  }
  start() {
    // A previous process may have stopped between checkpoints; never charge server downtime as task runtime.
    this.store.run('UPDATE task_metrics SET active_since=NULL,complete=0 WHERE active_since IS NOT NULL');
    this.store.run('DELETE FROM task_claims');
    interruptRuns(this.store);
    this.store.run(`UPDATE tasks SET status='queued',claim_token=NULL WHERE ${engineKinds} AND status IN ('running','preparing','implementing','validating','publishing','result_ready')`);
    resumeFinishedReviews(this.store);
    const paused = Number(this.store.get(`SELECT count(*) n FROM tasks WHERE ${engineKinds} AND status='queued' AND error_code=?`, maintenancePaused)?.n ?? 0);
    if (paused) console.log(`[engine] ${paused} task(s) paused for maintenance continue now (#1463)`);
    onSubscriptionWake(() => this.tick());
    this.timer = setInterval(() => this.tick(), 1000);
    this.tick();
    this.dispatcher.start();
  }
  tick() {
    // Safe shutdown (#1463): no task, merge continuation or progress sweep starts while the control plane is paused.
    if (this.closing || safeShutdown.pausing) return;
    resumeParentTasks(this.store, id => this.active.has(id));
    resumeCoordinatedTasks(this.store, id => this.active.has(id));
    resumeExpiredEventSubscriptions(this.store, id => this.active.has(id));
    resumeInstallationWaits(this.store, id => this.active.has(id));
    // Deliveries waiting for a write (#1540) go on once it is held again: no retry needed.
    resumePermissionWaits(this.store, id => this.active.has(id));
    for (const request of this.store.all("SELECT m.* FROM task_merge_requests m JOIN tasks t ON t.id=m.task_id WHERE m.state IN ('waiting','queued','cancelling') AND m.next_run_at<=? AND (m.state='cancelling' OR t.status IN ('pr_opened','completed'))", Date.now())) {
      if (this.active.has(request.task_id) || this.merging.has(request.task_id)) continue;
      this.store.run('UPDATE task_merge_requests SET next_run_at=? WHERE task_id=?', Date.now() + 15000, request.task_id);
      const work = this.continueMerge(request).finally(() => this.merging.delete(request.task_id));
      this.merging.set(request.task_id, work);
    }
    // Recoverable parked tasks return facts to the Manager for replanning.
    for (const parked of this.store.all(`SELECT * FROM tasks WHERE ${engineKinds} AND status='needs_replan' AND error_code NOT IN ('development_not_approved','actions_development_not_approved')`)) {
      if (this.active.has(parked.id)) continue;
      const input = taskInput(this.store, parked.input);
      this.store.run("UPDATE tasks SET status='queued',phase='prepare',input=?,next_run_at=0 WHERE id=? AND status='needs_replan'", storedInput(this.store, { ...input, manager_feedback: { code: parked.error_code, detail: 'Legacy parked task: review original records before deciding how to continue. Existing candidates and effects are retained.' } }, parked.repository_id), parked.id);
      traceEvent(this.store, parked.id, 'manager_recovery_queued', { previous_status: 'needs_replan', code: parked.error_code }, null, 'framework');
    }
    this.sweepProgress();
    // Readers add the running interval since active_since themselves (withTaskMetrics, the statistics), so this checkpoint
    // only bounds what a restart loses: start() drops running intervals. Committing it every tick cost about 0.5 s a time
    // under IO pressure (#1401); it runs every 30 s, and writes only while some task's clock runs.
    const checkpointAt = Date.now();
    if (checkpointAt - this.metricsCheckpointAt >= metricsCheckpointMs) {
      this.metricsCheckpointAt = checkpointAt;
      if (this.store.get('SELECT 1 FROM task_metrics WHERE active_since IS NOT NULL LIMIT 1')) {
        this.store.run('UPDATE task_metrics SET runtime_ms=runtime_ms+max(0,?-active_since),active_since=? WHERE active_since IS NOT NULL', checkpointAt, checkpointAt);
      }
    }
    const tasks = this.store.all(`SELECT * FROM tasks WHERE ${engineKinds} AND
      status IN ('queued','retry_wait','waiting_configuration','waiting_environment','waiting_pr_head') AND next_run_at<=? ORDER BY priority,queue_seq,id`, Date.now());
    const limits = new Map<string, number>();
    for (const listed of tasks) {
      const repo = String(listed.repository_id);
      if (this.clearing.has(repo)) continue;
      // A computer refresh stops admission for this project, not for other projects.
      if (!limits.has(repo)) limits.set(repo, this.store.get("SELECT 1 FROM environment_operations WHERE repository_id=? AND action='refresh' AND state='pending'", repo) ? 0 : repositoryConcurrency(this.store, repo));
      const running = this.running.get(repo) || new Set<string>();
      const limit = limits.get(repo)!;
      // A full project still lets strictly higher priority work in: the scheduler moves one running lower priority task
      // back to its own queue ticket and the new task starts in the same tick (#476). A computer being rebuilt admits
      // nothing, so its limit of 0 is not something to preempt into. The two tasks overlap only until the victim reaches
      // its next guard, which is why the runner is told to allow that extra call (share()).
      if (running.size >= limit && !limit) continue;
      const task = claimQueuedTask(this.store, repo, engineKinds, limit, Date.now(), [...this.active.keys()], running.size >= limit);
      if (!task) continue;
      const token = task.claim_token;
      running.add(task.id);
      this.running.set(repo, running);
      const work = this.store.withoutAuthorizationGuard(() => this.run(task.id, token).finally(() => {
        this.store.run('DELETE FROM task_claims WHERE task_id=? AND token=?', task.id, token);
        this.active.delete(task.id);
        this.finishing.delete(task.id);
        running.delete(task.id);
        if (!running.size && this.running.get(repo) === running) this.running.delete(repo);
        // #770: updates that joined a review while it published (or just after) start its next round once its run has let go.
        if (isRequestedTask(task)) {
          try { if (continueFinishedReview(this.store, task.id)) queueMicrotask(() => this.tick()); }
          catch (error) { console.error(`[engine] task ${task.id} next round: ${(error as Error)?.message}`); }
        }
      }));
      this.active.set(task.id, work);
    }
  }
  private async continueMerge(request: Row) {
    try {
      const user = JSON.parse(request.actor) as Actor;
      if (user.context) {
        const project = String(this.store.get('SELECT repository_id FROM tasks WHERE id=?', request.task_id)?.repository_id);
        const tenant = user.context.tenant_id ?? this.store.get('SELECT tenant_id FROM identity_projects WHERE project_id=?', project)?.tenant_id ?? '';
        const context = resolvePrincipalActor(this.store, user.context.principal_id, tenant, project);
        authorize(context, 'tasks.write', { project_id: project });
        user.context = context;
      }
      await mergeApi(this.store, user, request.state === 'cancelling' ? 'DELETE' : 'POST', new URL('http://local/api/tasks/' + request.task_id + '/merge'), request.state === 'cancelling' ? {} : { expected_sha: request.expected_sha, merge_method: request.method }, this.githubUrl);
    } catch (error) {
      const code = (error as any).code ?? 'merge_runtime_failure';
      const waiting = ['merge_checks_not_green', 'merge_checks_unavailable', 'merge_base_advanced', 'merge_base_unavailable', 'github_response_unknown', 'github_rate_limited', 'github_http_429', 'github_http_500', 'github_http_502', 'github_http_503', 'github_http_504'].includes(code);
      // A queued poll can finish after another caller already integrated/cancelled this intent.
      // Its old failure must not overwrite the new state or strand the replacement candidate.
      const live = this.store.get('SELECT * FROM task_merge_requests WHERE task_id=?', request.task_id);
      if (!live || live.state !== request.state || live.expected_sha !== request.expected_sha) return;
      const previous = live.error;
      this.store.run('UPDATE task_merge_requests SET error=?,state=?,updated_at=? WHERE task_id=?', code, waiting ? request.state : 'blocked', new Date().toISOString(), request.task_id);
      if (previous !== code) traceEvent(this.store, request.task_id, 'merge_wait', { code, automatic: waiting, action: waiting ? 'retry scheduled' : 'operator attention required' }, null, 'framework');
    }
  }
  // The manager lets as many runner calls share a computer as tasks may run on it, and never fewer than run there now,
  // so lowering the setting lets running tasks finish instead of starving them.
  private async share(repositoryId: string) {
    const tasks = Math.max(repositoryConcurrency(this.store, repositoryId), this.running.get(repositoryId)?.size || 1);
    if (this.granted.get(repositoryId) === tasks) return;
    await this.manager.call('PUT', `/v1/projects/${repositoryId}/parallel`, { tasks }).then(() => this.granted.set(repositoryId, tasks), () => {});
  }
  // A task that is not the last one on its computer ends only its own processes; the last one clears the computer and
  // holds back new work on it until that is done. Tasks finishing together each count the others as finishing, so the
  // last of them to get here still clears the computer.
  private async release(workspace: Workspace | undefined, task: Row) {
    if (!workspace) return;
    const repo = String(task.repository_id), running = this.running.get(repo);
    const idle = ![...running || []].some(other => other !== task.id && !this.finishing.has(other));
    if (running?.has(task.id)) this.finishing.add(task.id);
    if (idle) this.clearing.add(repo);
    try { await workspace.release(idle); } finally { if (idle) this.clearing.delete(repo); }
  }
  // The engine's work a safe shutdown still waits for: running tasks (with what they are doing), merges and the sweep.
  private pausingWork(): WorkItem[] {
    const tasks = [...this.active.keys()].map(id => {
      // The role working now is the one with a running run; a task row keeps no such column.
      const task = this.store.get('SELECT kind,object_number,phase FROM tasks WHERE id=?', id), command = currentOperation(id)?.request;
      const role = this.store.get("SELECT role FROM task_runs WHERE task_id=? AND status='running' AND role IS NOT NULL ORDER BY rowid DESC LIMIT 1", id)?.role;
      return { kind: 'task', id, label: `${task?.kind ?? 'task'}${task?.object_number != null ? ' #' + task.object_number : ''}`,
        detail: [task?.phase, role, command?.type === 'workspace_command' || command?.type === 'command' ? 'running ' + String(command.command ?? '').slice(0, 80) : null].filter(Boolean).join(', ') };
    });
    return [...tasks, ...[...this.merging.keys()].map(id => ({ kind: 'merge', id })), ...(this.progressSweep ? [{ kind: 'issue_progress', id: 'sweep' }] : [])];
  }
  async close() {
    this.closing = true;
    for (const off of this.unpause.splice(0)) off();
    onSubscriptionWake(null);
    if (this.timer) clearInterval(this.timer);
    await this.botPrWake.close();
    await this.dispatcher.close();
    await Promise.allSettled([...this.active.values(), ...this.merging.values()]);
    await this.progressSweep;
  }
  // Issues whose development is not shown as it is (#1047): a write to retry, or a development that ended or paused outside a
  // run (a person cancelled it, the Issue was closed). A running development settles its Issue itself. One sweep at a time,
  // with one GitHub client per project.
  private progressSweep: Promise<void> | undefined;
  private sweepProgress() {
    if (this.progressSweep || this.closing) return;
    const due = dueProgress(this.store).filter(row => !this.active.has(row.task_id));
    if (!due.length) return;
    this.progressSweep = (async () => {
      for (const repositoryId of new Set(due.map(row => row.repository_id))) {
        let connected: Promise<GitHub> | undefined;
        const client = () => connected ??= (async () => {
          const repo = this.store.get('SELECT * FROM repositories WHERE id=?', repositoryId);
          if (!repo) throw new Error('repository_missing');
          const github = new GitHub(this.store, repo!, new Redactor(), async () => {}, this.githubUrl);
          github.purpose = 'task';
          await github.connect(false, undefined, { issues: 'write', metadata: 'read' });
          return github;
        })();
        for (const row of due.filter(row => row.repository_id === repositoryId)) {
          if (this.closing) return;
          await settleProgress(this.store, row.task_id, client);
        }
      }
    })().catch(error => console.error(`[engine] issue progress sweep: ${(error as Error)?.message}`)).finally(() => { this.progressSweep = undefined; });
  }
  async run(id: string, token: string) {
    const task = this.store.get('SELECT * FROM tasks WHERE id=?', id)!;
    const records = new TaskRecords(this.store);
    const redactor = new Redactor();
    const adapterId = eventAdapterId(task), event = adapterId ? eventWork(adapterId) : undefined, requestMode = isRequestedTask(task) && !event;
    const log = (value: any) => {
      const clean = redactor.clean(value);
      if (value.type === 'tool') clean.attempt = task.attempt;
      // A waiting retry can re-enter a phase. Keep one start per attempt (or policy operation).
      if (value.type === 'phase') {
        clean.phase_key = operationId(`${task.attempt}:${value.phase}:${value.operation_id || ''}`);
        if (this.store.get("SELECT id FROM task_logs WHERE task_id=? AND json_valid(content) AND json_extract(content,'$.phase_key')=?", id, clean.phase_key)) return;
      }
      let content = JSON.stringify(clean);
      // Never slice serialized JSON: that used to hide the entire reason in the console.
      if (content.length > 70000) {
        content = JSON.stringify({
          type: clean.type,
          state: clean.state,
          code: clean.code,
          step: clean.step,
          detail_sha: clean.detail_sha,
          phase: clean.phase,
          phase_key: clean.phase_key,
          sha: clean.sha,
          files: clean.files,
          bytes: clean.bytes,
          skipped: clean.skipped,
          directory_fallback: clean.directory_fallback,
          source: clean.source,
          cache: clean.cache,
          detail: clip(clean.detail, 6000),
          output: clip(content, 6000),
          truncated: true,
        });
      }
      if (value.type === 'snapshot') {
        const last = this.store.get("SELECT content,content_ref FROM task_logs WHERE task_id=? AND json_valid(content) AND json_extract(content,'$.type')='snapshot' ORDER BY rowid DESC LIMIT 1", id);
        try { if (last && logContent(this.store, last) === content) return; } catch {}
      }
      insertTaskLog(this.store, task, content);
    };
    const guard = async () => {
      try { assertManagedExecution(this.store, task); } catch (error) {
        if (error instanceof HttpError) stop(error.code, error.code === 'channel_employee_revalidation_required' ? 'retry_wait' : 'waiting_permission');
        throw error;
      }
      // Only this task's own claim counts; other tasks on the same computer hold their own.
      const current = this.store.get('SELECT * FROM tasks WHERE id=?', id), claim = this.store.get('SELECT token FROM task_claims WHERE task_id=?', id);
      // #476: the scheduler gave this task's slot to strictly higher priority work. It waits in the queue at its own
      // ticket, keeping its attempt, workspace and configuration, and continues when a slot frees; this is not a cancel.
      if (current?.status === 'queued' && current.error_code === preemptedCode && claim?.token !== token) {
        stop(preemptedCode, 'queued', '有更高优先级的任务需要使用这个仓库的执行槽位，任务已回到原排队位置；保留本轮进度，不消耗尝试次数，槽位空出后自动继续。');
      }
      if (current?.claim_token !== token || claim?.token !== token || ['cancelled', 'superseded'].includes(current.status)) {
        stop('task_claim_revoked', 'cancelled', `任务 ${id} 的执行权已撤销或状态已变为 ${current?.status || '不存在'}。`);
      }
      if (requestMode) {
        const execution = this.store.get('SELECT * FROM task_authorizations WHERE task_id=?', id);
        if (execution && this.store.get('SELECT source_kind FROM task_origins WHERE task_id=?', id)?.source_kind !== 'role') {
          try { authorize(resolvePrincipalActor(this.store, execution.principal_id, execution.tenant_id, task.repository_id), execution.capability); }
          catch { stop('task_actor_permission_revoked', 'waiting_permission', '发起人的当前任务管理权限已失效。'); }
        }
      }
      const policy = this.store.get('SELECT * FROM policies WHERE repository_id=?', task.repository_id);
      if (repositoryExecutionDenied(this.store, task.repository_id)) {
        stop(installationWait, 'waiting_permission', '安装已失效或正在核实范围，任务等待安装同步。');
      }
      const actionsIssue = actionsSourceIssue(this.store, task as { repository_id: string; kind: string; object_number: number; input?: string });
      const isDevTask = task.kind === 'task.development' || (task.kind === 'task.request' && (() => { try { return taskInput(this.store, task.input)?.intent === 'development'; } catch { return false; } })());
      if (actionsIssue !== null && (!policy?.actions_failures_enabled || (isDevTask && !actionsDevelopmentAllowed(this.store, task.repository_id, actionsIssue)))) {
        stop('actions_development_disabled', 'cancelled');
      }
      if (!policy?.actions_failures_enabled && requestMode && taskInput(this.store, current!.input).actions_failure) {
        stop('actions_failures_disabled', 'cancelled');
      }
      if (!policy?.enabled) stop('repository_policy_disabled', 'cancelled', `仓库 ${task.repository_id} 已停用。`);
      // A capability ceiling lowered below what this task needs (#850) stops it before its next tool call, with its work kept;
      // raising the ceiling again lets it be retried. It is never cancelled for this.
      stopAboveCeiling(this.store, task.repository_id, taskRequiredCeiling(task), 'capability_ceiling_lowered', policy);
      if (task.kind === 'task.development') assertRequestPullRequest(this.store, task);
      // An event that moved on (a release no longer waiting) ends its task at once.
      if (event) event.validate(this.store, current!, taskInput(this.store, current!.input));
      if (task.generation) {
        const environment = await this.manager.call('GET', '/v1/projects/' + task.repository_id);
        const preparingContinuousRound = task.kind === 'task.request' && task.phase === 'prepare' && Number((() => { try { return taskInput(this.store, task.input).round || 1; } catch { return 1; } })()) > 1;
        if (!environment || (!preparingContinuousRound && environment.generation !== task.generation)) {
          stop('environment_generation_changed', 'waiting_environment', `项目电脑 generation 已变化：任务为 ${task.generation}，当前为 ${environment?.generation ?? '不存在'}。`);
        }
        if (!['ready', 'busy'].includes(environment.state)) {
          stop('environment_not_ready', 'waiting_environment', `项目电脑尚未就绪，当前状态=${environment.state}。`);
        }
      }
    };
    const update = (values: Record<string, unknown>) => records.atomic(() => {
      // A revoked claim may record only its own cancellation; the SQL claim_token fence still protects a new owner.
      if (!(values.status === 'cancelled' && values.error_code === 'task_claim_revoked')) records.assertClaim(id, token);
      if (['succeeded', 'pr_opened', 'completed'].includes(String(values.status))) {
        const record = records.get(id);
        const accepted = record.pending || record.acceptance;
        if (!record.candidate || accepted?.candidate_id !== record.candidate.id || accepted?.revision !== record.revision || !['pass', 'pass_with_issues'].includes(accepted?.outcome)) {
          stop('acceptance_required', 'retry_wait', '交付必须先通过独立验收。');
        }
        if (record.pending) records.decide(id, record.candidate!.id, record.revision, record.pending, String(values.status), true, token);
        records.history(id, 'delivery', { status: values.status, result: values.result ? JSON.parse(String(values.result)) : null, candidate_id: record.candidate!.id });
      }
      if (values.status && (terminal.includes(String(values.status)) || values.status === 'needs_replan')) {
        Object.assign(values, { retry_cycle_started_at: null, retry_error_code: null, retry_count: 0 });
      }
      Object.assign(task, values);
      const keys = Object.keys(values);
      this.store.run(`UPDATE tasks SET ${keys.map(k => k + '=?').join(',')},updated_at=? WHERE id=? AND claim_token=?`, ...keys.map(k => values[k] as any), new Date().toISOString(), id, token);
    });
    let workspace: Workspace | undefined;
    let attemptRun: Row | null = null;
    try {
      await guard();
      if (!requestMode && !event) {
        stop('legacy_work_retired', 'cancelled', `旧单 Agent 任务类型 ${task.kind} 已退役，请改用统一的 Manager 团队任务（task.request）。`);
      }
      const config = roleExecutionModel(this.store, task, roleConfig(this.store, task).controller.role);
      redactor.add(config.key);
      await this.share(task.repository_id);
      attemptRun = beginRun(this.store, task, 'attempt', {
        phase: task.phase,
        kind: task.kind,
        model: { id: config.id, name: config.model, version: config.version },
        policy: this.store.get('SELECT * FROM policies WHERE repository_id=?', task.repository_id),
      });
      task.trace_run_id = attemptRun?.id;
      // #713: older tasks of this same work that wait for a person are obsolete once a newer one runs.
      if (task.object_number != null) this.obsolete.run({ repository_id: String(task.repository_id), kind: String(task.kind), object_number: Number(task.object_number) });
      const repo = this.store.get('SELECT * FROM repositories WHERE id=?', task.repository_id)!;
      await recoverWithManager(
        this.store,
        task,
        guard,
        redactor,
        async () => (requestMode
          ? { request: taskInput(this.store, task.input).request, contract: records.get(id).contract }
          : { event_adapter: adapterId, contract: records.get(id).contract }),
        async (instance, resolved) => {
          if (!['pi', 'codex', 'claude_code'].includes(resolved.snapshot.harness.id)) return;
          const environment = await this.manager.call('GET', '/v1/projects/' + task.repository_id);
          if (!environment || !['ready', 'busy'].includes(environment.state)) stop('environment_not_ready', 'waiting_environment', 'Manager backend is waiting for the configured project computer.');
          return roleBackendWorkspace(new Workspace(this.store, this.manager, { ...task, generation: environment.generation }, redactor, guard, log))(instance, resolved);
        },
        async () => {
          const reader = new GitHub(this.store, repo, redactor, guard, this.githubUrl);
          const scopes = taskReadScopes(this.store, task);
          if (!scopes.includes('contents')) stop('github_read_token_not_allowed', 'waiting_permission');
          await reader.connect(false, undefined, { contents: 'read', ...(scopes.includes('pull_requests') ? { pull_requests: 'read' } : {}) }, false);
          return reader;
        },
      );
      // A task waiting for its computer retries every few seconds, so it checks the computer before it asks GitHub for
      // anything: four such tasks once used up their installation's hourly GitHub quota while their computer was down.
      let environment: any = null;
      if (task.phase === 'prepare') {
        environment = await this.manager.call('GET', '/v1/projects/' + task.repository_id);
        if (!environment) {
          environment = await this.manager.call('PUT', '/v1/projects/' + task.repository_id);
          this.granted.delete(task.repository_id);
          await this.share(task.repository_id);
        }
        if (!['ready', 'busy'].includes(environment.state)) stop('environment_not_ready', 'waiting_environment', `准备工作区时项目电脑尚未就绪，当前状态=${environment.state}。`);
        // A task does not start writing its workspaces, mirror and trajectories while less than its floor is left on the data
        // disk (#671), which in the Compose deployment also holds the project computers' volumes.
        const disk = this.store.disk?.check(), used = taskUsageBytes(this.store, task.repository_id), floor = disk ? floorBytes(disk.total_bytes, used) : 0, gib = (bytes: number) => (bytes / 2 ** 30).toFixed(1) + ' GiB';
        if (disk && disk.free_bytes < floor) {
          stop('disk_full', 'waiting_environment', `数据盘只剩 ${gib(disk.free_bytes)}，低于任务开始所需的 ${gib(floor)}${used ? `（本项目最近单个任务在项目电脑上最多占用 ${gib(used)}）` : ''}，任务等有空间后再准备工作区。`);
        }
      }
      if (requestMode) {
        await runRequest(this.store, this.manager, task, redactor, guard, log, this.githubUrl, this.gitCache, {
          rules: this.rules,
          evaluate: this.evaluate,
          releaseWorkspace: ws => this.release(ws, task),
          onReviewPublished: async (gh, publishedTask, publishedInput, publishedResult) => {
            const number = Number(publishedInput?.target?.number ?? publishedTask.object_number ?? 0);
            if (publishedInput?.target?.type === 'pr') {
              if (Array.isArray(publishedResult?.overlapping_work) && publishedResult.overlapping_work.length) {
                emitReviewOverlapEvents(this.store, publishedTask, publishedInput, publishedResult.overlapping_work);
              }
              return;
            }
            if (publishedInput?.target?.type !== 'issue' || !Number.isSafeInteger(number) || number < 1) return;
            const policy = this.store.get('SELECT * FROM policies WHERE repository_id=?', publishedTask.repository_id);
            if (!covers(projectCeiling(this.store, publishedTask.repository_id, policy), 'develop')) return;
            const issueTask = { ...publishedTask, kind: 'review.issue', object_number: number };
            let approved: DevelopmentOffer | null = await this.developmentApproved(gh, issueTask).catch(() => null);
            const issue = await gh.object('review.issue', number).catch(() => null);
            if (!approved && issue) approved = { label: null, labeled_by: null, assignees: assigneesOf(issue) };
            if (approved) { approved = { ...approved, claims: await issueClaims(gh, this.store, issue ?? { number }, { comments: true }) }; }
            this.queueDevelopment(gh, publishedTask, publishedInput, publishedResult, approved);
          },
        });
        return;
      }

      // Active domain event adapters (`release.observe`, `release.notes`, `caretaking.evaluate`) execute on the unified Manager team runtime.
      const writes = taskPermissions(this.store, task).writes, eventState: Record<string, any> = {};
      const github = new GitHub(this.store, repo, redactor, guard, this.githubUrl);
      github.purpose = 'task';
      const requestedScopes: Record<string, string> = adapterId === 'caretaking.evaluate'
        ? { contents: 'read', actions: 'read', checks: 'read', statuses: 'read', issues: 'read', pull_requests: 'read', metadata: 'read' }
        : { contents: 'read', actions: 'read', checks: 'read', statuses: 'read', issues: 'write', pull_requests: 'read' };
      await github.connect(false, undefined, requestedScopes);
      let input = taskInput(this.store, task.input), result = task.result ? JSON.parse(task.result) : null;
      const validate = async () => {
        await guard();
        event!.validate(this.store, task, input);
      };
      workspace = new Workspace(this.store, this.manager, task, redactor, guard, log);
      await assessRetryReport(this.store, task, workspace, github, guard, redactor);
      let validatedPhase: 'model' | undefined;
      const acceptReport = async (value: any) => {
        const evidence = [
          ...this.store.all("SELECT id,content,content_ref FROM task_logs WHERE task_id=? AND json_valid(content) AND json_extract(content,'$.type')='tool' AND json_extract(content,'$.name') IN ('run_command','read_file') AND json_extract(content,'$.attempt')=? ORDER BY rowid", id, task.attempt).map(row => {
            const content = logContent(this.store, row);
            return observation('task_log:' + row.id, sha(content), content);
          }),
          ...this.store.all("SELECT id,data FROM task_history WHERE task_id=? AND type IN ('memory_read','memory_search') AND run_id IN(SELECT id FROM task_runs WHERE task_id=? AND kind='execution' AND attempt=?) ORDER BY id", id, id, task.attempt).map(row => observation('task_history:' + row.id, sha(row.data), row.data)),
          ...this.store.all("SELECT id,data FROM task_history WHERE task_id=? AND type='role_result' AND json_extract(data,'$.role') NOT IN ('manager','qa') ORDER BY id", id).map(row => observation('task_history:' + row.id, sha(row.data), row.data)),
        ];
        const inputNow = taskInput(this.store, task.input);
        const before = records.get(id);
        const contract = inputNow.contract || {
          goal: `${task.kind}: ${task.summary}`,
          scope: [task.kind],
          criteria: ['Deliver the requested result, supported by verifiable evidence; do not invent observations.'],
          endpoint: 'report',
          source: { kind: task.kind, object_number: task.object_number, delivery_id: task.source_delivery_id },
          completeness: 'derived_from_source',
        };
        if (before.contract.completeness === 'unspecified' || before.contract.completeness === 'legacy_unknown') records.contract(id, contract);
        const version = sha(JSON.stringify(value));
        const artifacts = [{ kind: 'report', reference: `task:${id}:candidate`, version, content: redactor.clean(value) }];
        const candidate = records.submit(id, artifacts, evidence, redactor.clean({ summary: value.summary ?? value.advice ?? task.summary }), token);
        const savedDecision = records.get(id);
        const existing = savedDecision.pending || savedDecision.acceptance;
        if (existing && existing.candidate_id === candidate.id && ['pass', 'pass_with_issues'].includes(existing.outcome)) return;
        const access = taskPermissions(this.store, task);
        const verdict = this.evaluate === evaluateDelivery && !shouldRunQa(this.store, task, candidate)
          ? skipQa(this.store, task, candidate)
          : await this.evaluate(this.store, task, workspace!, redactor, guard, access.workspace.shell);
        await validate();
        if (['pass', 'pass_with_issues'].includes(verdict.outcome)) {
          records.stage(id, candidate.id, candidate.revision, verdict, token);
          return;
        }
        records.decide(id, candidate.id, candidate.revision, verdict, 'running', false, token);
        if (verdict.outcome === 'needs_human') traceEvent(this.store, id, 'qa_help_suggestion', { reason: verdict.reason, gaps: verdict.gaps }, task.trace_run_id, 'role:qa');
        await this.release(workspace, task);
        update({ phase: 'prepare', workspace_id: null, generation: null, messages: null, result: null, model_started: 0, publication_started: 0, attempt: task.attempt + 1 });
        stop(`acceptance_${verdict.outcome}`, 'queued', verdict.reason + ' ' + (verdict.gaps?.join('; ') ?? ''));
      };

      if (task.phase === 'prepare') {
        update({ generation: environment.generation, workspace_id: task.workspace_id || randomId() });
        await validate();
        const target = await event!.prepare(this.store, github, task, input, redactor);
        const eventPolicy = taskConfiguration(this.store, task, [])?.policy ?? this.store.get('SELECT * FROM policies WHERE repository_id=?', task.repository_id);
        const configuredEventBase = String(eventPolicy?.base_branch || '').trim();
        let eventRuleBranch = configuredEventBase || github.defaultBranch;
        let ruleSha = (await github.ref(eventRuleBranch))?.object?.sha;
        if (!ruleSha && configuredEventBase && configuredEventBase !== github.defaultBranch) {
          eventRuleBranch = github.defaultBranch;
          ruleSha = (await github.ref(eventRuleBranch))?.object?.sha;
        }
        if (!ruleSha) stop('repository_has_no_commit', 'waiting_configuration', `可信基准分支 ${configuredEventBase || github.defaultBranch} 没有可读取的提交，请先初始化仓库或检查基准分支配置。`);
        const mirror = this.gitCache && github.cloneUrl
          ? await this.gitCache.open(task.repository_id, { url: github.cloneUrl, token: github.token, commits: [target.sha, ruleSha], refs: [`refs/heads/${eventRuleBranch}`] })
          : undefined;
        let effectiveRules: ReturnType<typeof resolveRules>;
        let pinnedEventSkills: PinnedRepositorySkills | null = null;
        let eventTrustedAgentsMd: string | null = null;
        let eventTrustedClaudeMd: string | null = null;
        const eventCheckoutTrusted = Boolean(target.sha === ruleSha && !target.context?.pull_request);
        try {
          const ruleFiles = await this.rules.fetch(github, ruleSha, mirror, task.repository_id);
          this.rules.cache(task.repository_id, ruleSha, ruleFiles);
          const fixedEventRuleFiles = executionRuleFiles(this.store, task, ruleFiles, ruleSha);
          effectiveRules = resolveRules(rulePolicy(this.store, task), fixedEventRuleFiles, this.rules.consoleComputer(task.repository_id, environment.computer), projectLabels(this.store, task.repository_id));
          pinnedEventSkills = pinRepositorySkillEntries(this.store, task.repository_id, ruleSha, fixedEventRuleFiles);
          if (typeof fixedEventRuleFiles['AGENTS.md'] === 'string' && fixedEventRuleFiles['AGENTS.md'].trim()) eventTrustedAgentsMd = fixedEventRuleFiles['AGENTS.md'];
          if (typeof fixedEventRuleFiles['CLAUDE.md'] === 'string' && fixedEventRuleFiles['CLAUDE.md'].trim()) eventTrustedClaudeMd = fixedEventRuleFiles['CLAUDE.md'];
        } catch (error) {
          if (error instanceof HttpError && ruleErrors.has(error.code)) {
            const detail = (error as HttpError & { detail?: string }).detail;
            stop(error.code, 'waiting_configuration', `加载仓库 skill 失败（${error.code}）${detail ? '：' + detail : ''}，请检查 .agents/skills/。`);
          }
          throw error;
        }
        let snapshot: any = mirror ? await workspace.plan(github, target.sha, mirror, [], 'read') : null;
        if (!snapshot) {
          if (mirror?.has(target.sha)) update({ workspace_id: randomId() });
          snapshot = await workspace.prepare(github, target.sha, mirror);
        }
        const computer = computerRequest(effectiveRules.computer, environment.computer);
        if (computer) {
          this.rules.rememberComputer(task.repository_id, environment.computer);
          environment = await this.manager.call('POST', `/v1/projects/${task.repository_id}/configure`, { operation_id: randomId(), generation: environment.generation, request: redactor.clean(computer) }, 35 * 60000);
          environment = await this.manager.call('GET', '/v1/projects/' + task.repository_id);
        }
        const skills = skillIndex(effectiveRules.files);
        await workspace.context({ ...target.files, ...Object.fromEntries(effectiveRules.files.filter((f: any) => skillFilePath(f.path)).map((f: any) => ['skills/' + f.path.slice('.agents/skills/'.length), f.effective])) });
        input = {
          ...input,
          snapshot_sha: target.sha,
          workspace_base_head_sha: snapshot.local_sha || target.sha,
          snapshot_tree: snapshot.tree_sha,
          source_tree: snapshot.source_tree_sha,
          snapshot_files: snapshot.files,
          skipped_files: snapshot.skipped_files,
          coverage: snapshot.coverage,
          checkout_trusted: eventCheckoutTrusted,
          trusted_agents_md: eventTrustedAgentsMd,
          trusted_claude_md: eventTrustedClaudeMd,
          repository_skill_bundle: pinnedEventSkills,
          context: {
            mode: 'event',
            repository: github.fullName,
            reviewed_sha: target.sha,
            context_files: target.contextFiles,
            skills: skills.map(({ name, description, path, support_files }) => ({ name, description, path, ...(support_files ? { support_files } : {}) })),
            ...(snapshot.worktree === null ? { workspace: workspaceContext({ head_sha: target.sha, mode: 'read' }) } : {}),
            effective_rules: effectiveRules,
            computer: computerSummary(environment.computer),
            ...managerContext(input),
            ...target.context,
          },
        };
        update({ input: storedInput(this.store, redactor.clean(input), task.repository_id), head_sha: target.sha, phase: 'model' });
        await validate();
        validatedPhase = 'model';
        log({ type: 'prepared', sha: target.sha });
      }

      const initial = records.get(id);
      if (['unspecified', 'legacy_unknown'].includes(initial.contract.completeness || '')) {
        const goal = input.context?.work_prompt || input.context?.workflow_prompt || `${task.kind}: ${task.summary}`;
        records.contract(id, input.contract || {
          goal,
          scope: [task.kind],
          criteria: ['Deliver the requested result, inspect relevant artifacts, and support conclusions with verifiable evidence.'],
          endpoint: 'report',
          source: { kind: task.kind, object_number: task.object_number, delivery_id: task.source_delivery_id },
          completeness: 'derived_from_source',
        });
      }

      if (task.phase === 'model') {
        if (validatedPhase !== 'model') await validate();
        validatedPhase = undefined;
        log({ type: 'phase', phase: 'model', mode: adapterId, detail: `Agent 开始执行：${input.context?.work_name || adapterId}…` });
        input.context = { ...input.context, acceptance_feedback: records.get(id).acceptance };
        result = await runEventTeam({
          store: this.store,
          task,
          repo,
          workspace,
          redactor,
          guard,
          log,
          githubUrl: this.githubUrl,
          adapterId: adapterId!,
          event: event!,
          input,
          writes,
          eventState,
        });
        await acceptReport(result);
        const kept = await event!.finish(this.store, task, input, result, eventState);
        update({ result: JSON.stringify(redactor.clean(kept)), phase: 'done', status: 'succeeded', error_code: null });
      }
      await this.release(workspace, task);
      log({ type: 'completed', status: task.status });
    } catch (error) {
      // An unexpected error keeps its message and where it was thrown (the top stack frames), in the task log and in the
      // control plane's log; both pass through the task's redactor.
      if (!(error instanceof TaskError)) {
        const message = redactor.text(String((error as Error)?.message || 'runtime failure')).slice(0, 2000);
        const where = redactor.text(String((error as Error)?.stack || '')).split('\n').slice(1, 6).map(line => line.trim()).join('\n').slice(0, 2000);
        log({ type: 'runtime_fault', message, ...(where ? { where } : {}) });
        console.error(`[engine] task ${id} runtime fault in ${task.phase}: ${message}${where ? '\n  ' + where.replace(/\n/g, '\n  ') : ''}`);
      }
      await this.release(workspace, task);
      // A write that failed because the disk is full waits for space (#671) instead of counting as a runtime fault.
      const failure = error instanceof TaskError
        ? error
        : diskFull(error)
          ? new TaskError('disk_full', 'waiting_environment', `任务在 ${task.phase} 阶段写入失败：数据盘空间不足（${redactor.text(String((error as Error)?.message || '')).replace(/\s+/g, ' ').slice(0, 200)}）。`)
          : new TaskError('task_runtime_failure', String((error as Error)?.message).includes('manager') ? 'waiting_environment' : 'failed', `任务在 ${task.phase} 阶段发生运行异常：${redactor.text(String((error as Error)?.message || '未知错误')).replace(/\s+/g, ' ').slice(0, 300)}`);
      const current = this.store.get('SELECT * FROM tasks WHERE id=?', id);
      // Safe shutdown (#1463): the run stopped at a safe point, its session and workspace kept. The task waits queued with its
      // phase, workspace, generation, attempt and retry counters unchanged; it is no fault and no failed attempt. The paused
      // process claims nothing, so the next process (or this one, once the pause is lifted) continues it.
      if (failure.code === maintenancePaused && current?.claim_token === token && !['cancelled', 'superseded'].includes(current.status)) {
        update({ status: 'queued', error_code: maintenancePaused, next_run_at: 0 });
        log({ type: 'paused', code: maintenancePaused, phase: task.phase, workspace_id: task.workspace_id ?? null });
        traceEvent(this.store, id, 'maintenance_paused', { phase: task.phase, attempt: task.attempt, workspace_id: task.workspace_id ?? null }, attemptRun?.id, 'framework');
        safeShutdown.noted({ kind: 'task', id, label: `${task.kind}${task.object_number != null ? ' #' + task.object_number : ''}`, detail: String(task.phase ?? '') });
        return;
      }
      const limited = failure.code === 'github_rate_limited';
      if ((failure.state === 'needs_replan' || failure.code === 'manager_execution_stopped' || ['stage_budget_exhausted', 'role_budget_exhausted'].includes(failure.code)) && !['development_not_approved', 'actions_development_not_approved'].includes(failure.code)) {
        const saved = taskInput(this.store, current?.input);
        update({ input: storedInput(this.store, { ...saved, manager_feedback: { code: failure.code, detail: redactor.text(String(failure.detail || '')), at: new Date().toISOString() } }, task.repository_id) });
      }
      const headMoved = failure.code === 'pull_request_head_changed' && failure.state === 'needs_replan' && current?.claim_token === token;
      if (headMoved && workspace && task.phase === 'model' && task.workspace_id) {
        try { await checkpoint(this.store, task, workspace); } catch (saved) { records.history(id, 'checkpoint_fault', { phase: 'head_change', code: (saved as any).code || 'snapshot_failed' }); }
      }
      if (current?.claim_token === token && (headMoved || (['branch_head_changed', 'branch_disappeared', 'publication_receipt_mismatch'].includes(failure.code) && failure.state === 'needs_replan'))) {
        const row = this.store.get('SELECT data FROM development_candidates WHERE task_id=?', id);
        const candidate = row ? JSON.parse(row.data) : null;
        const saved = taskInput(this.store, this.store.get('SELECT input FROM tasks WHERE id=?', id)?.input);
        const recovery = candidate?.local_sha
          ? { source_workspace_id: candidate.source_workspace_id ?? task.workspace_id, base_sha: candidate.base_sha, revision: records.get(id).revision, sha: candidate.local_sha, tree_sha: candidate.tree_sha, created_at: new Date().toISOString() }
          : saved.recovery;
        const discovery = { discovery: { tool: 'read_publication_context', arguments: {} } };
        update({
          input: storedInput(this.store, { ...saved, recovery, manager_feedback: { code: failure.code, detail: redactor.text(String(failure.detail || '')), ...discovery } }, task.repository_id),
          phase: 'prepare',
          workspace_id: null,
          generation: null,
          messages: null,
          result: null,
          model_started: 0,
          publication_started: 0,
          attempt: task.attempt + 1,
        });
        traceEvent(this.store, id, 'manager_recovery_queued', { code: failure.code, previous_status: current?.status, ...discovery }, attemptRun?.id, 'framework');
      }
      const managerFault = this.store.get('SELECT role,status FROM task_runs WHERE task_id=? AND attempt=? AND role IS NOT NULL ORDER BY rowid DESC LIMIT 1', id, task.attempt);
      const permanentModelRejection = /^model_http_4\d\d$/.test(failure.code) && failureCause(failure.code, failure.state) === 'model';
      const transientInfraOrModel = ['model_unavailable', 'execution_interrupted', 'model_response_invalid', 'environment_not_ready', 'environment_generation_changed'].includes(failure.code)
        || /^model_http_(408|429|5\d\d)$/.test(failure.code)
        || /^github_http_5\d\d$/.test(failure.code);
      const managerRetry = !permanentModelRejection && !transientInfraOrModel && (failure.state === 'needs_replan' || failure.code === 'manager_execution_stopped' || (managerFault?.role === roleConfig(this.store, task).controller.role && managerFault?.status === 'fault'));
      const subscriptionAlreadyWoken = failure.code === 'event_subscription_pending' && !hasActiveEventSubscriptions(this.store, id);
      const state = subscriptionAlreadyWoken ? 'queued' : managerRetry && failure.state === 'failed' ? 'retry_wait' : automaticState(failure.code, failure.state);
      const retrying = automaticRetry.has(state), counted = isAttemptFailure(failure.code, state), now = Date.now();
      const previousCode = current?.retry_error_code || current?.error_code;
      const retries = headMoved ? 0 : counted ? (previousCode === failure.code ? Number(current?.retry_count || 0) : 0) + 1 : retrying ? Number(current?.retry_count || 0) : 0;
      const cycle = managerRetry || headMoved ? null : retrying ? (current?.retry_cycle_started_at ?? (counted && retries >= 5 ? now : null)) : null;
      const waits = current?.error_code === failure.code ? Number(current?.wait_count || 0) + 1 : 0;
      const grow = (base: number, cap: number) => Math.min(base * 2 ** waits, cap);
      const delay = subscriptionAlreadyWoken
        ? 0
        : state === 'waiting_event'
          ? Math.max(1000, (nextEventSubscriptionTimeout(this.store, id) ?? (now + 60000)) - now)
          : failure.code === 'manager_deferred'
            ? Math.max(5000, failure.retryAfterMs ?? 30000)
            : limited
              ? (failure.retryAfterMs ?? grow(60000, 15 * 60000)) + Math.floor(Math.random() * 5000)
              : counted && cycle != null
                ? cycle + (Math.floor(Math.max(0, now - cycle) / retryCycleMs) + 1) * retryCycleMs - now
                : state === 'waiting_configuration'
                  ? grow(30000, 30 * 60000)
                  : state === 'retry_wait'
                    ? Math.min(5000 * 3 ** (retries - 1), 300000)
                    : grow(5000, 5 * 60000);
      // The module of event work hears that its task ended without a result (a waiting or retried task has not ended).
      if (event && current?.claim_token === token && ['failed', 'cancelled', 'superseded', 'needs_replan'].includes(state)) {
        event.ended?.(this.store, task, failure.code, redactor.text(String(failure.detail || '')));
      }
      if (current?.claim_token === token && !['cancelled', 'superseded'].includes(current.status)) {
        update({
          status: state,
          error_code: subscriptionAlreadyWoken ? null : failure.code,
          retry_count: retries,
          wait_count: subscriptionAlreadyWoken ? 0 : waits,
          retry_error_code: headMoved ? null : counted ? failure.code : retrying ? current?.retry_error_code ?? null : null,
          retry_cycle_started_at: cycle,
          rate_limit_bucket: limited ? failure.bucket ?? null : null,
          next_run_at: now + delay,
          ...(subscriptionAlreadyWoken ? { attempt: task.attempt + 1 } : {}),
        });
        if (state === 'failed') carryUnconsumedTaskUpdates(this.store, String(task.id), task.head_sha ? String(task.head_sha) : null);
      }
      if (failure.code === 'development_not_approved' && state === 'waiting_permission' && current?.claim_token === token && !['cancelled', 'superseded'].includes(current.status)) {
        developmentStopped(this.store, { ...task, input: this.store.get('SELECT input FROM tasks WHERE id=?', id)?.input ?? task.input }, redactor.text(String(failure.detail || '')));
      }
      if (counted && current?.claim_token === token && !['cancelled', 'superseded'].includes(current.status)) {
        recordRetryFailure(this.store, task, { group: 'execution:' + failure.code, occurrence: attemptRun!.id, code: failure.code, detail: redactor.text(String(failure.detail || '')) }, failure instanceof FinalizeFailed ? failure.operation : undefined);
      }
      if (
        current?.claim_token === token
        && !['cancelled', 'superseded'].includes(current.status)
        && !['cancelled', 'superseded'].includes(state)
        && state !== 'waiting_coordination'
        && state !== 'needs_help'
        && failure.code !== 'role_capacity'
        && ((!requestMode && task.phase === 'model') || ((['execution_interrupted', 'tool_operation_conflict', 'operation_result_expired', 'disk_full'].includes(failure.code) || failure instanceof VolumeFull) && task.phase !== 'publish'))
      ) {
        log({ type: 'restart_attempt', preserved_workspace: task.workspace_id });
        update({ phase: 'prepare', workspace_id: null, generation: null, messages: null, result: null, model_started: 0, publication_started: 0, attempt: task.attempt + 1 });
      }
      const previous = this.store.get("SELECT content FROM task_logs WHERE task_id=? AND json_valid(content) AND json_extract(content,'$.type')='fault' ORDER BY rowid DESC LIMIT 1", id);
      const last = previous ? JSON.parse(previous.content) : null, detail = redactor.clean(failure.detail);
      if (current?.error_code !== failure.code || last?.code !== failure.code || last?.state !== state || last?.retry_cycle_started_at !== (cycle ?? undefined) || (last?.detail_sha || sha(last?.detail || '')) !== sha(detail || '')) {
        log({ type: 'fault', state, code: failure.code, ...(cycle != null ? { retry_cycle_started_at: cycle } : {}), ...(detail ? { detail, detail_sha: sha(detail) } : {}) });
      }
    } finally {
      const current = this.store.get('SELECT status,error_code FROM tasks WHERE id=?', id);
      if (['completed', 'succeeded', 'pr_opened'].includes(current?.status)) resolveExecutionRetries(this.store, id);
      // Settle Issue progress (developing & needs_human labels + status comment) after catch writes the final/waiting status.
      if (current && !['queued', 'running', 'preparing', 'implementing', 'validating', 'publishing'].includes(String(current.status)) && this.store.get('SELECT 1 FROM issue_development_progress WHERE task_id=?', id)) {
        const progressRepo = this.store.get('SELECT * FROM repositories WHERE id=?', task.repository_id);
        if (progressRepo) {
          await settleProgress(this.store, id, async () => {
            const gh = new GitHub(this.store, progressRepo, new Redactor(), async () => {}, this.githubUrl);
            gh.purpose = 'task';
            await gh.connect(false, undefined, { issues: 'write', metadata: 'read' });
            return gh;
          }).catch(() => false);
        }
      }
      // A task that ended lets go of its worktree (#769); one that waits or retries keeps it until it prepares again.
      if (['completed', 'succeeded', 'pr_opened', 'failed', 'cancelled', 'superseded'].includes(current?.status)) releaseWorktrees(this.store, id, 'task_ended');
      endRun(this.store, attemptRun, ['completed', 'succeeded', 'pr_opened'].includes(current?.status) ? 'succeeded' : 'stopped', current?.error_code);
    }
  }
  // The command a running task is executing right now, with its output so far, read from the project computer.
  async live(user: Actor, id: string, url: URL): Promise<Json> {
    const filter = scope(user, 'repository_id'), task = this.store.get(`SELECT * FROM tasks WHERE id=? AND ${filter.sql}`, id, ...filter.args);
    if (!task) return fail(404, 'task_not_found');
    const tool = task.status === 'running' ? currentOperation(task.id) : null;
    const request = tool?.request ?? null;
    const offset = Number(url.searchParams.get('offset')) || 0;
    if (!Number.isSafeInteger(offset) || offset < 0) fail(400, 'invalid_offset');
    if (!tool || !['workspace_command', 'command'].includes(request?.type)) {
      if (task.status !== 'running' || task.phase !== 'model' || !task.workspace_id || !task.generation) return { running: false };
      const live = await this.manager.call('POST', `/v1/projects/${task.repository_id}/execute`, { operation_id: randomId(), generation: task.generation, request: { type: 'workspace_agent_live', workspace_id: task.workspace_id, offset } }).catch(() => null);
      return live?.ok ? live.result : { running: false };
    }
    const output = await this.manager.call('GET', `/v1/projects/${task.repository_id}/output/${tool.id}?offset=${offset}`).catch(() => null);
    return {
      running: true,
      operation_id: tool.id,
      command: request.command,
      timeout_ms: request.timeout_ms,
      keep_background: !!request.keep_background,
      output: output?.data ?? '',
      offset: output?.offset ?? offset,
      state: output?.state ?? 'unavailable',
    };
  }
  // Preserve the engine's entrypoints while the review module owns development admission and follow-up.
  owned(github: GitHub, task: Row, pr: any): Row { return ownedPullRequest(this.store, github, task, pr); }
  label(task: Row) { return developmentLabelForTask(this.store, task); }
  async developmentApproved(github: GitHub, task: Row): Promise<GoAhead | null> { return developmentApproved(this, github, task); }
  queueDevelopment(github: GitHub, task: Row, input: any, result: any, approved: DevelopmentOffer | null = null) { return queueDevelopment(this, github, task, input, result, approved); }
  async api(user: Actor, method: string, url: URL, input: Json): Promise<Json | undefined> {
    const coordination = coordinationApi(this.store, user, method, url, input);
    if (coordination !== undefined) return coordination;
    const merge = await mergeApi(this.store, user, method, url, input, this.githubUrl);
    if (merge !== undefined) return merge;
    const probed = await roleProbeApi(this.store, user, method, url, input);
    if (probed !== undefined) return probed;
    let cliConfig: import('../harness/subscription.js').CliConfigSnapshot | null | undefined;
    const roleGet = method === 'GET' ? /^\/api\/repositories\/([^/]+)\/roles$/.exec(url.pathname) : null;
    if (roleGet && this.manager) {
      cliConfig = await this.manager.call('GET', `/v1/projects/${roleGet[1]}/cli-config`, undefined, 2000).catch(() => null);
    }
    const roles = roleApi(this.store, user, method, url, input, cliConfig);
    if (roles !== undefined) return roles;
    const live = /^\/api\/tasks\/([^/]+)\/live$/.exec(url.pathname);
    if (live && method === 'GET') return this.live(user, live[1]!, url);
    return new TaskCommands(this.store, { active: id => this.active.has(id), tick: () => this.tick() }).api(user, method, url, input);
  }
}

// Why the Manager created this task, and its brief: shown as an explanation, never as scope or authority.
const managerContext = (input: any) => input?.manager ? { manager: { reason: String(input.manager.reason || ''), brief: input.manager.brief ?? null } } : {};

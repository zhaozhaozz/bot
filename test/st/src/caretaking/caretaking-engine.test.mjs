import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../../../dist/storage/database.js';
import { Redactor, TaskError } from '../../../../dist/agent/common.js';
import { GitHub } from '../../../../dist/github/client.js';
import { eventWork } from '../../../../dist/tasks/event-adapters.js';
import { runEventTeam } from '../../../../dist/tasks/event-run.js';
import { shouldRunQa } from '../../../../dist/tasks/acceptance.js';
import { taskPermissions } from '../../../../dist/tasks/configuration.js';
import { roleRuns } from '../../../../dist/roles/run.js';
import { roleApi } from '../../../../dist/roles/api.js';
import { registerScheduledChecks, scheduledCheck, scheduledCheckDecision } from '../../../../dist/dispatch/schedule.js';
import { applyDecision, dispatchContext } from '../../../../dist/dispatch/store.js';
import { ScheduleService } from '../../../../dist/schedules/service.js';
import { ManagementService } from '../../../../dist/management/service.js';
import {
  CARETAKING_ADAPTER_ID,
  CARETAKING_DIMENSION_KEYS,
  createCaretakingGoal,
  getActiveCaretakingRun,
  getCaretakingGoal,
  getCaretakingRun,
  listCaretakingFindingStates,
  listGoalLinks,
  mutateCaretakingGoalLink,
  readRunPayload,
  saveCaretakingSettings,
  triggerCaretakingEvaluation,
  updateCaretakingFindingState,
} from '../../../../dist/caretaking/index.js';
import { scriptedRoles } from '../../../fixtures/scripted-roles.mjs';
import '../../../fixtures/scripted-driver.mjs';
import { replyChatCompletion } from '../../../fixtures/openai-sse.mjs';

const callTool = (name, args, id = 'c1') => ({
  role: 'assistant',
  content: '',
  tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
});

function fullValidSubmission(goalId, extra = {}) {
  return {
    overall_summary: '仓库工程基础稳健，测试分层清晰，热点模块需补充边界覆盖。',
    dimensions: CARETAKING_DIMENSION_KEYS.map((key, idx) => ({
      key,
      score: key === 'ci_delivery' ? 84 : 74 + idx * 2,
      summary: `${key} 维度检查完成，结构清晰。`,
      delta_reason: '首次评估建立基线。',
      evidence: [{ kind: 'file', ref: `docs/${key}.md`, note: '核验仓库文件与配置' }],
    })),
    findings: [
      {
        fingerprint: 'testing:hotspot-low-coverage:src/tasks/request.ts',
        primary_ref: 'src/tasks/request.ts',
        dimension: 'testing',
        severity: 'high',
        title: '高频热点缺少边界测试',
        detail: '近 30 天修改多次，异常收敛分支缺少隔离单测。',
        suggestion: '补充异常路径隔离单测。',
        evidence: [{ kind: 'git_metric', ref: 'src/tasks/request.ts', note: '30天高频修改' }],
      },
      {
        fingerprint: 'docs:dismissed-item:docs/legacy.md',
        primary_ref: 'docs/legacy.md',
        dimension: 'docs',
        severity: 'low',
        title: '历史文档未更新',
        detail: '已标记忽略',
        suggestion: '忽略即可',
        evidence: [{ kind: 'file', ref: 'docs/legacy.md', note: '历史说明' }],
        escalated: false,
      },
    ],
    goal_assessments: goalId
      ? [
          {
            goal_id: goalId,
            progress_pct: 65,
            health_state: 'on_track',
            summary: '核心后端能力已落地，剩余控制台前端视图与文档。',
            completed_items: ['后端存储与调度已实现（PR #202）'],
            remaining_gaps: ['控制台概览前端尚未合入'],
            detected_links: [
              { object_type: 'issue', object_number: 1564, state: 'open', relation: '主追踪 Issue' },
              { object_type: 'pr', object_number: 202, state: 'merged', relation: '完成后端核心落地' },
            ],
          },
        ]
      : [],
    hotspots_30d: [{ path: 'src/tasks/request.ts', commits: 12, lines: 1850 }],
    ...extra,
  };
}

async function fakeGitHubServer(t, baseSha) {
  const calls = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    calls.push(`${req.method} ${url.pathname}${url.search}`);
    const send = (val, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(val));
    };
    if (url.pathname === '/user') return send({ id: 9001, login: 'fixture-bot' });
    if (url.pathname === '/repositories/101') {
      return send({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main', clone_url: 'https://github.com/fixture/project-101.git' });
    }
    if (url.pathname === '/repos/fixture/project-101/git/ref/heads/main') {
      return send({ object: { sha: baseSha } });
    }
    if (url.pathname === '/repos/fixture/project-101/commits') {
      return send([
        { sha: baseSha, commit: { message: 'feat: latest base commit', author: { date: '2026-12-04T00:00:00Z', name: 'dev' } }, author: { login: 'dev' } },
      ]);
    }
    if (url.pathname === '/repos/fixture/project-101/issues') {
      if (url.searchParams.get('state') === 'open') {
        return send([
          { number: 1564, title: 'Repository overview & caretaking', state: 'open', labels: [{ name: 'enhancement' }], updated_at: '2026-12-04T00:00:00Z', created_at: '2026-12-01T00:00:00Z', user: { login: 'owner' } },
          { number: 1001, title: 'Old stale issue', state: 'open', labels: [], updated_at: '2026-09-01T00:00:00Z', created_at: '2026-08-01T00:00:00Z', user: { login: 'someone' } },
        ]);
      }
      return send([
        { number: 1564, title: 'Repository overview & caretaking', state: 'open', labels: [{ name: 'enhancement' }], updated_at: '2026-12-04T00:00:00Z', created_at: '2026-12-01T00:00:00Z', user: { login: 'owner' } },
        { number: 202, title: 'PR 1 caretaking engine', state: 'closed', pull_request: {}, updated_at: '2026-12-03T00:00:00Z', user: { login: 'dev' } },
      ]);
    }
    if (url.pathname === '/repos/fixture/project-101/pulls') {
      return send([
        { number: 202, title: 'PR 1 caretaking engine', state: 'closed', merged_at: '2026-12-03T12:00:00Z', draft: false, head: { ref: 'feat/pr1' }, base: { ref: 'main' }, labels: [], updated_at: '2026-12-03T12:00:00Z', user: { login: 'dev' } },
        { number: 205, title: 'Open follow-up PR', state: 'open', merged_at: null, draft: false, head: { ref: 'feat/pr2' }, base: { ref: 'main' }, labels: [], updated_at: '2026-12-04T00:00:00Z', user: { login: 'dev' } },
      ]);
    }
    if (url.pathname === '/repos/fixture/project-101/pulls/150') {
      return send({ number: 150, title: 'Older pinned PR', state: 'closed', merged_at: '2026-11-10T00:00:00Z' });
    }
    if (url.pathname === '/repos/fixture/project-101/actions/runs') {
      return send({
        workflow_runs: [
          { id: 1, name: 'CI', event: 'push', status: 'completed', conclusion: 'success', head_sha: baseSha, created_at: '2026-12-03T00:00:00Z', run_started_at: '2026-12-03T00:00:00Z', updated_at: '2026-12-03T00:03:00Z', html_url: 'https://github.com/fixture/project-101/actions/runs/1' },
          { id: 2, name: 'CI', event: 'push', status: 'completed', conclusion: 'success', head_sha: baseSha, created_at: '2026-12-02T00:00:00Z', run_started_at: '2026-12-02T00:00:00Z', updated_at: '2026-12-02T00:05:00Z', html_url: 'https://github.com/fixture/project-101/actions/runs/2' },
        ],
      });
    }
    if (url.pathname === '/repos/fixture/project-101/releases') {
      return send([{ tag_name: 'v1.2.0', name: 'v1.2.0', draft: false, prerelease: false, published_at: '2026-11-30T00:00:00Z' }]);
    }
    send({ message: 'Not Found' }, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { url: `http://127.0.0.1:${server.address().port}`, calls };
}

test('manager.check(mode=overview_caretaking) and manual trigger flow through recordEvent -> rule decision -> enqueueEventTask with deduplication and no new schedule workflow (#1027)', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-caretaking-sched-'));
  const store = new Store(join(dir, 'control.sqlite'), Buffer.alloc(32, 3));
  t.after(async () => {
    await store.closeAsync();
    rmSync(dir, { recursive: true, force: true });
  });

  store.run("INSERT INTO accounts VALUES('a','Fixture','bot_account',NULL,'{}','2026-01-01T00:00:00Z')");
  store.run("INSERT INTO repositories VALUES('101','fixture/project-101','10','a')");
  store.run("INSERT INTO policies(repository_id,enabled) VALUES('101',1)");
  const service = { id: 'svc_project_101' };

  const management = new ManagementService(store);
  const schedules = new ScheduleService(store, management, null);
  registerScheduledChecks(schedules);

  // Strict #1027 check: manager.check remains the ONLY registered project schedule workflow.
  assert.deepEqual([...schedules.handlers.keys()], [scheduledCheck]);

  const handler = schedules.handlers.get(scheduledCheck);
  const trigger = {
    schedule_id: 'sched_1',
    occurrence_id: 'occ_1',
    run_id: 'srun_1',
    project_id: '101',
    tenant_id: 't1',
    logical_at: Date.parse('2026-12-04T02:00:00.000Z'),
    parameters: { mode: 'overview_caretaking', instruction: '重点看近期重构目录。' },
  };
  const outcome = handler.dispatch(trigger, { principal_id: service.id }, () => {});
  assert.equal(outcome.state, 'succeeded');

  const schedEvent = store.get("SELECT * FROM dispatch_events WHERE type='schedule.due' ORDER BY created_at DESC LIMIT 1");
  assert.ok(schedEvent, 'schedule.due event recorded locally');
  const ctx = dispatchContext(store, schedEvent);
  const decision = scheduledCheckDecision(ctx);
  assert.ok(decision);
  assert.equal(decision.decision, 'create');
  assert.equal(decision.model, 'rule');
  assert.deepEqual(decision.option_ids, ['caretaking']);

  const applied = applyDecision(store, schedEvent, decision);
  assert.equal(applied.created.length, 1);
  const taskId = applied.created[0];
  const task = store.get('SELECT * FROM tasks WHERE id=?', taskId);
  assert.equal(task.kind, 'task.request');
  assert.deepEqual(taskPermissions(store, task).writes, []);
  assert.equal(shouldRunQa(store, task), false, 'read-only caretaking task skips QA');

  const activeRun = getActiveCaretakingRun(store, '101');
  assert.ok(activeRun);
  assert.equal(activeRun.task_id, taskId);
  assert.equal(activeRun.status, 'queued');
  assert.equal(activeRun.trigger_source, 'schedule');

  // A second scheduled tick while the first run is active reuses the existing task & run (no duplicate).
  handler.dispatch({ ...trigger, occurrence_id: 'occ_2', run_id: 'srun_2' }, { principal_id: service.id }, () => {});
  const schedEvent2 = store.get("SELECT * FROM dispatch_events WHERE event_key='101:schedule.due:occ_2'");
  const applied2 = applyDecision(store, schedEvent2, scheduledCheckDecision(dispatchContext(store, schedEvent2)));
  assert.equal(applied2.created[0], taskId, 'second tick deduplicates onto active task');
  assert.equal(store.get('SELECT count(*) n FROM project_caretaking_runs WHERE repository_id=?', '101').n, 1);

  // Manual trigger while active returns already_running cleanly without creating a second event or task.
  const manualWhileActive = triggerCaretakingEvaluation(store, '101', { source: 'manual', actorId: 'user:1' });
  assert.equal(manualWhileActive.triggered, false);
  assert.equal(manualWhileActive.already_running, true);
  assert.equal(manualWhileActive.task_id, taskId);

  // Once the first task ends, manual trigger records caretaking.manual decided by rule and reuses single dispatch thread.
  store.run("UPDATE tasks SET status='succeeded' WHERE id=?", taskId);
  store.run("UPDATE project_caretaking_runs SET status='succeeded' WHERE id=?", activeRun.id);
  const manual = triggerCaretakingEvaluation(store, '101', { source: 'manual', actorId: 'user:1', reason: '发布前检查' });
  assert.equal(manual.triggered, true);
  assert.ok(manual.event_key);
  const manualEvent = store.get('SELECT * FROM dispatch_events WHERE event_key=?', manual.event_key);
  const manualCtx = dispatchContext(store, manualEvent);
  assert.equal(manualCtx.thread.thread_key, '101:caretaking', 'manual caretaking events share one repo-scoped thread');
  const manualDecision = scheduledCheckDecision(manualCtx);
  assert.equal(manualDecision.model, 'rule');
  assert.equal(manualDecision.decision, 'create');
  const manualApplied = applyDecision(store, manualEvent, manualDecision);
  assert.equal(manualApplied.created.length, 1);
  assert.equal(getActiveCaretakingRun(store, '101').trigger_source, 'manual');
});

test('caretaking.evaluate prepare -> runEventTeam (unbounded turns past old 24 cap + repairInvalid) -> finish -> ended lifecycle', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-caretaking-e2e-'));
  const store = new Store(join(dir, 'control.sqlite'), Buffer.alloc(32, 9));
  t.after(async () => {
    await store.closeAsync();
    rmSync(dir, { recursive: true, force: true });
  });

  const baseSha = 'f'.repeat(40);
  const gh = await fakeGitHubServer(t, baseSha);

  let modelTurn = 0;
  let seenFirstPrompt = null;
  let seenFirstTools = null;
  const modelServer = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    modelTurn++;
    if (modelTurn === 1) {
      seenFirstPrompt = JSON.parse(body.messages[1].content);
      seenFirstTools = (body.tools || []).map(t => t.function.name);
    }
    let msg;
    if (modelTurn <= 25) {
      // Exceeds the old hardcoded 24-turn limit by executing 25 read-only file inspections before finishing!
      msg = callTool('read_file', { path: '../context/caretaking_context.json' }, `c_read_${modelTurn}`);
    } else if (modelTurn === 26) {
      // Intentionally violate excluded_links guardrail to prove in-session repair works!
      msg = callTool('finish_caretaking_evaluation', fullValidSubmission(goal.id, {
        goal_assessments: [
          {
            goal_id: goal.id,
            progress_pct: 65,
            health_state: 'on_track',
            summary: '首次提交误挂排除链接',
            completed_items: ['PR #202'],
            remaining_gaps: ['前端'],
            detected_links: [{ object_type: 'pr', object_number: 888, relation: '排除项' }],
          },
        ],
      }), 'c_bad');
    } else {
      msg = callTool('finish_caretaking_evaluation', fullValidSubmission(goal.id), 'c_ok');
    }
    replyChatCompletion(res, msg, { stream: Boolean(body.stream), usage: { prompt_tokens: 120, completion_tokens: 80 } });
  });
  modelServer.listen(0, '127.0.0.1');
  await once(modelServer, 'listening');
  t.after(() => new Promise(resolve => { modelServer.close(resolve); modelServer.closeAllConnections(); }));

  store.run(
    "INSERT INTO accounts VALUES('a','Fixture','bot_account',NULL,?,'2026-01-01T00:00:00Z')",
    store.secrets.seal({ token: 'ghp_fixture_token_1234567890' }, 'account:a'),
  );
  store.run("INSERT INTO repositories VALUES('101','fixture/project-101','10','a')");
  store.run(
    "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m1','101',?,'fixture-model',?,'2026-01-01T00:00:00Z')",
    `http://127.0.0.1:${modelServer.address().port}/v1`,
    store.secrets.seal({ value: 'fixture-model-key-1234567890' }, 'model:m1'),
  );
  store.run("INSERT INTO policies(repository_id,model_id,enabled) VALUES('101','m1',1)");
  scriptedRoles(store, '101');

  // Seed active goal with an older pinned PR `pr#150` (canonicalized -> 150, needs targeted live refresh -> merged) and an excluded `#888`
  const { goal } = createCaretakingGoal(store, '101', 'user:1', {
    kind: 'milestone',
    title: '交付仓库概览一期',
    criteria: ['实现后端存储与调度', '实现前端总览'],
    pinned_links: [{ object_type: 'pr', object_ref: 'pr#150', relation_note: '早期基础 PR' }],
  });
  mutateCaretakingGoalLink(store, '101', goal.id, 'user:1', {
    action: 'exclude',
    object_type: 'pr',
    object_ref: '#888',
  });
  updateCaretakingFindingState(store, '101', 'docs:dismissed-item:docs/legacy.md', 'user:1', {
    state: 'dismissed',
    dismiss_reason: '已知旧文档',
    primary_ref: 'docs/legacy.md',
    dimension_key: 'docs',
  });

  const redactor = new Redactor();
  const repo = store.get("SELECT * FROM repositories WHERE id='101'");
  const github = new GitHub(store, repo, redactor, async () => {}, gh.url);
  await github.connect(false, undefined, { contents: 'read', actions: 'read', issues: 'read', pull_requests: 'read', metadata: 'read' });

  store.run(
    `INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,created_at,updated_at)
     VALUES('t_care','101','task.request','running','仓库概览评估',?,1,'2026-12-04T00:00:00Z','2026-12-04T00:00:00Z')`,
    JSON.stringify({ generic: true, event_adapter: CARETAKING_ADAPTER_ID, trigger_source: 'manual', created_by: 'user:1' }),
  );
  const task = store.get("SELECT * FROM tasks WHERE id='t_care'");
  const adapter = eventWork(CARETAKING_ADAPTER_ID);
  assert.ok(adapter, 'caretaking.evaluate adapter must be registered');

  // 1. prepare() collects bounded GitHub facts and refreshes pinned PR #150 state -> merged
  const input = { trigger_source: 'manual', created_by: 'user:1' };
  const target = await adapter.prepare(store, github, task, input, redactor);
  assert.equal(target.sha, baseSha);
  assert.ok(target.files['caretaking_context.json']);
  const ctxJson = JSON.parse(target.files['caretaking_context.json']);
  assert.equal(ctxJson.objective_signals.open_issues, 2);
  assert.equal(ctxJson.objective_signals.stale_issues_30d, 1);
  assert.equal(ctxJson.objective_signals.open_prs, 1);
  assert.equal(ctxJson.objective_signals.ci_30d.total_runs, 2);
  assert.equal(ctxJson.objective_signals.ci_30d.success_rate, 1);
  assert.equal(ctxJson.objective_signals.ci_30d.median_duration_sec, 240);
  const refreshedLink = listGoalLinks(store, '101', goal.id).find(l => l.object_ref === '150');
  assert.equal(refreshedLink.object_state, 'merged', 'prepare() must refresh linked PR live state');

  // Verify unbounded harnessTurnLimit through roleRuns.prepare directly
  const preparedUnbounded = await roleRuns.prepare({
    store,
    task,
    redactor,
    guard: async () => {},
    system: 'Caretaking test',
    prompt: '{}',
    tools: [],
    validate: v => v,
    maxTurns: undefined,
    harnessTurnLimit: undefined,
  }, 'manager');
  assert.equal(preparedUnbounded.wrapped.harnessTurnLimit, undefined, 'unbounded role must leave harnessTurnLimit undefined');
  assert.equal(preparedUnbounded.wrapped.maxTurns, undefined, 'unbounded role must leave maxTurns undefined');

  // 2. runEventTeam runs 27 turns (exceeding the old hardcoded 24-turn cap) and repairs invalid submission in-session
  const workspace = {
    task,
    call: async () => ({ content: target.files['caretaking_context.json'] }),
    plannedWorktree: () => null,
    artifact: async () => ({ tree_sha: baseSha, local_sha: baseSha, files: [] }),
    extractArtifact: async () => ({ ok: true }),
    writeMediaChunk: async () => ({ ok: true }),
    truncateMedia: async () => {},
  };
  const modelResult = await runEventTeam({
    store,
    task,
    repo,
    workspace,
    redactor,
    guard: async () => {},
    log: () => {},
    githubUrl: gh.url,
    adapterId: CARETAKING_ADAPTER_ID,
    event: adapter,
    input: { ...input, snapshot_sha: baseSha, context: { ...target.context, context_files: target.contextFiles } },
    writes: [],
    eventState: {},
  });
  assert.equal(modelTurn, 27, '25 reads + 1 repaired invalid submission + 1 valid finish (exceeds old 24-turn cap)');
  assert.equal(seenFirstPrompt.event_work.adapter, CARETAKING_ADAPTER_ID);
  assert.equal(seenFirstPrompt.event_work.base_branch, 'main');
  assert.equal(seenFirstPrompt.event_work.active_goals_count, 1);
  assert.ok(!seenFirstTools.includes('github_read_token'), 'bot_account repo must not advertise github_read_token (which requires github_app)');

  // 3. Explicit role budget max_turns STILL applies when configured by admin
  const admin = { id: 'admin', role: 'super_admin', repositories: [] };
  roleApi(store, admin, 'PUT', new URL('http://local/api/repositories/101/roles'), {
    expected_revision: 0,
    enabled: true,
    roles: [{ role_id: 'manager', budget_policy_ref: { id: 'bounded', max_turns: 9 } }],
  });
  store.run(
    `INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,created_at,updated_at)
     VALUES('t_bounded','101','task.request','running','bounded budget test','{}',1,'2026-12-04T00:30:00Z','2026-12-04T00:30:00Z')`,
  );
  const boundedTask = store.get("SELECT * FROM tasks WHERE id='t_bounded'");
  const preparedBounded = await roleRuns.prepare({
    store,
    task: boundedTask,
    redactor,
    guard: async () => {},
    system: 'Caretaking bounded test',
    prompt: '{}',
    tools: [],
    validate: v => v,
    maxTurns: undefined,
    harnessTurnLimit: undefined,
  }, 'manager');
  assert.equal(preparedBounded.wrapped.harnessTurnLimit, 9, 'explicit role budget max_turns must still override unbounded default');
  assert.equal(preparedBounded.wrapped.maxTurns, 9);

  // 4. finish() writes immutable gzipped snapshot & updates SQLite indexes
  const finished = await adapter.finish(store, task, input, modelResult, {});
  assert.ok(finished.run_id);
  const runRow = getCaretakingRun(store, '101', finished.run_id);
  assert.equal(runRow.status, 'succeeded');
  assert.equal(runRow.findings_open_count, 1, 'dismissed finding stays suppressed, 1 open finding counted');
  assert.equal(typeof runRow.overall_score, 'number');

  const snapshot = readRunPayload(store, runRow.payload_path, runRow.payload_sha256);
  assert.equal(snapshot.dimensions.length, 6);
  assert.equal(snapshot.objective_signals.hotspots_30d[0].path, 'src/tasks/request.ts');

  const updatedGoal = getCaretakingGoal(store, '101', goal.id);
  assert.equal(updatedGoal.progress_pct, 65);
  assert.equal(updatedGoal.health_state, 'on_track');
  assert.equal(updatedGoal.last_evaluated_run_id, runRow.id);

  const findingStates = Object.fromEntries(listCaretakingFindingStates(store, '101').map(f => [f.fingerprint, f]));
  assert.equal(findingStates['docs:dismissed-item:docs/legacy.md'].state, 'dismissed');
  assert.equal(findingStates['testing:hotspot-low-coverage:src/tasks/request.ts'].state, 'open');

  // 5. ended() marks an in-flight failed task's run row as failed cleanly
  store.run(
    `INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,created_at,updated_at)
     VALUES('t_fail','101','task.request','running','failed run','{}',1,'2026-12-04T01:00:00Z','2026-12-04T01:00:00Z')`,
  );
  const failTask = store.get("SELECT * FROM tasks WHERE id='t_fail'");
  await adapter.prepare(store, github, failTask, { trigger_source: 'manual' }, redactor);
  const activeFailRun = getActiveCaretakingRun(store, '101');
  assert.equal(activeFailRun.status, 'running');
  adapter.ended(store, failTask, 'model_unavailable', 'upstream timeout');
  const failedRun = getCaretakingRun(store, '101', activeFailRun.id);
  assert.equal(failedRun.status, 'failed');
  assert.match(failedRun.skip_reason, /model_unavailable/);
});

test('F2 & F4: prepare preserves GitHub rate-limit TaskError without clearing open findings, and honors caretaking settings.enabled=false', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-caretaking-f2f4-'));
  const store = new Store(join(dir, 'control.sqlite'), Buffer.alloc(32, 9));
  t.after(async () => {
    await store.closeAsync();
    rmSync(dir, { recursive: true, force: true });
  });

  const baseSha = 'b'.repeat(40);
  const ghServer = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/user') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 99, login: 'bot-user' }));
      return;
    }
    if (url.pathname === '/repositories/101' || url.pathname === '/repos/fixture/project-101') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 101, full_name: 'fixture/project-101', default_branch: 'main', owner: { id: 10, login: 'fixture' } }));
      return;
    }
    if (url.pathname === '/repos/fixture/project-101/git/ref/heads/main') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ref: 'refs/heads/main', object: { sha: baseSha } }));
      return;
    }
    // Rate-limit all signal endpoints (F2 regression)
    res.writeHead(403, {
      'content-type': 'application/json',
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 120),
    });
    res.end(JSON.stringify({ message: 'API rate limit exceeded' }));
  });
  ghServer.listen(0, '127.0.0.1');
  await once(ghServer, 'listening');
  t.after(() => new Promise(resolve => { ghServer.close(resolve); ghServer.closeAllConnections(); }));
  const ghUrl = `http://127.0.0.1:${ghServer.address().port}`;

  store.run(
    "INSERT INTO accounts VALUES('a','Fixture','bot_account',NULL,?,'2026-01-01T00:00:00Z')",
    store.secrets.seal({ token: 'ghp_fixture_token_1234567890' }, 'account:a'),
  );
  store.run("INSERT INTO repositories VALUES('101','fixture/project-101','10','a')");
  store.run("INSERT INTO policies(repository_id,enabled) VALUES('101',1)");

  // Seed an open finding before the rate-limited prepare attempt
  updateCaretakingFindingState(store, '101', 'testing:keep-open:src/app.ts', 'user:1', {
    state: 'open',
    primary_ref: 'src/app.ts',
    dimension_key: 'testing',
  });

  const redactor = new Redactor();
  const repo = store.get("SELECT * FROM repositories WHERE id='101'");
  const github = new GitHub(store, repo, redactor, async () => {}, ghUrl);
  await github.connect(false);

  store.run(
    `INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,created_at,updated_at)
     VALUES('t_rl','101','task.request','running','rate limit test','{}',1,'2026-12-04T00:00:00Z','2026-12-04T00:00:00Z')`,
  );
  const rlTask = store.get("SELECT * FROM tasks WHERE id='t_rl'");
  const adapter = eventWork(CARETAKING_ADAPTER_ID);

  await assert.rejects(
    () => adapter.prepare(store, github, rlTask, { trigger_source: 'manual' }, redactor),
    err => err instanceof TaskError && err.code === 'github_rate_limited' && err.state === 'retry_wait',
    'F2: rate-limit TaskError must propagate as retry_wait instead of degrading into an empty-signal run',
  );
  const openAfter = listCaretakingFindingStates(store, '101').find(f => f.fingerprint === 'testing:keep-open:src/app.ts');
  assert.equal(openAfter.state, 'open', 'open finding must remain untouched after rate-limit failure');
  adapter.ended(store, rlTask, 'github_rate_limited', 'rate limit');

  // F4: disabling project_caretaking_settings.enabled must block manual triggers, cancel scheduled dispatches, and skip queued runs.
  saveCaretakingSettings(store, '101', 'user:1', { enabled: false });
  assert.throws(
    () => triggerCaretakingEvaluation(store, '101', { source: 'manual', actorId: 'user:1' }),
    err => err.status === 409 && err.code === 'caretaking_disabled',
  );

  const management = new ManagementService(store, null);
  const schedules = new ScheduleService(store, management, null);
  registerScheduledChecks(schedules);
  const handler = schedules.handlers.get(scheduledCheck);
  const schedOut = handler.dispatch(
    {
      schedule_id: 'sch_disabled',
      occurrence_id: 'occ_disabled',
      run_id: 'srun_disabled',
      project_id: '101',
      tenant_id: 'github.com:10',
      workflow: scheduledCheck,
      parameters: { mode: 'overview_caretaking' },
      logical_at: Date.parse('2026-12-04T02:00:00Z'),
      source: 'schedule',
      authorization_revision: 1,
      config: {},
    },
    { principal_id: 'svc_1' },
    () => {},
  );
  assert.equal(schedOut.state, 'cancelled');
  assert.equal(store.get('SELECT count(*) n FROM dispatch_events').n, 0, 'disabled caretaking must not enqueue schedule.due events');

  store.run(
    `INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,created_at,updated_at)
     VALUES('t_skip','101','task.request','queued','queued before disable','{}',1,'2026-12-04T00:01:00Z','2026-12-04T00:01:00Z')`,
  );
  store.run(
    `INSERT INTO project_caretaking_runs(id,repository_id,task_id,trigger_source,status,created_at)
     VALUES('cr_skip','101','t_skip','manual','queued','2026-12-04T00:01:00Z')`,
  );
  const skipTask = store.get("SELECT * FROM tasks WHERE id='t_skip'");
  await assert.rejects(
    () => adapter.prepare(store, github, skipTask, { trigger_source: 'manual' }, redactor),
    err => err instanceof TaskError && err.code === 'caretaking_disabled' && err.state === 'cancelled',
  );
  const skippedRun = getCaretakingRun(store, '101', 'cr_skip');
  assert.equal(skippedRun.status, 'skipped');
  assert.equal(skippedRun.skip_reason, 'caretaking_disabled');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../../../../dist/storage/database.js';
import { ManagementService } from '../../../../dist/management/service.js';
import { ScheduleService } from '../../../../dist/schedules/service.js';
import { registerScheduledChecks } from '../../../../dist/dispatch/schedule.js';
import { RuleService } from '../../../../dist/rules/service.js';
import { TaskCommands } from '../../../../dist/tasks/commands.js';
import { resolvePrincipalActor } from '../../../../dist/identity/authorization.js';
import { harness, setup, account, repository, fixtureClient, testPassword } from '../../../fixtures/helpers.mjs';

async function loginAs(h, username, password) {
  const client = fixtureClient(h);
  const res = await client('/api/auth/login', 'POST', { username, password });
  assert.equal(res.status, 200);
  return client;
}
import {
  CARETAKING_DIMENSIONS,
  CARETAKING_MANAGEMENT_COMMANDS,
  CARETAKING_MANAGEMENT_QUERIES,
  CARETAKING_RUN_SCHEMA,
  commitCaretakingRunSucceeded,
  ensureRunForTask,
} from '../../../../dist/caretaking/index.js';

function seedSucceededRun(store, repoId, taskId, runExtra = {}, goals = []) {
  store.run(
    `INSERT OR IGNORE INTO tasks(id,repository_id,kind,status,summary,input,attempt,created_at,updated_at)
     VALUES(?,?,'task.request','succeeded','仓库概览评估','{}',1,'2026-12-04T02:00:00Z','2026-12-04T02:05:00Z')`,
    taskId,
    repoId,
  );
  const runRow = ensureRunForTask(store, repoId, taskId, {
    triggerSource: 'schedule',
    status: 'running',
    baseBranch: 'main',
    headSha: 'a'.repeat(40),
  });
  const snap = {
    schema: CARETAKING_RUN_SCHEMA,
    run_id: runRow.id,
    repository_id: repoId,
    repository_full_name: `fixture/project-${repoId}`,
    task_id: taskId,
    trigger_source: 'schedule',
    base_branch: 'main',
    head_sha: 'a'.repeat(40),
    previous_run_id: null,
    evaluated_at: runExtra.evaluated_at ?? '2026-12-04T02:05:00.000Z',
    overall_score: runExtra.overall_score ?? 81,
    overall_summary: '仓库工程健康整体良好，热点文件测试覆盖有提升空间。',
    objective_signals: {
      commits_since_last: 5,
      hotspots_30d: [{ path: 'src/tasks/request.ts', commits: 14, lines: 3060 }],
      ci_30d: { total_runs: 20, concluded_runs: 20, success_rate: 0.95, median_duration_sec: 210 },
      open_issues: 18,
      open_prs: 4,
      stale_issues_30d: 2,
    },
    dimensions: CARETAKING_DIMENSIONS.map((d, i) => ({
      key: d.key,
      name: d.name,
      score: d.key === 'ci_delivery' ? null : 76 + i * 2,
      level: d.key === 'ci_delivery' ? null : (76 + i * 2 <= 80 ? 4 : 5),
      target_score: 80,
      previous_score: null,
      delta: null,
      delta_reason: '首次建立基线。',
      summary: `${d.name} 核验完成。`,
      evidence: d.key === 'ci_delivery' ? [] : [{ kind: 'file', ref: `docs/${d.key}.md`, note: '已核验文件' }],
    })),
    findings: [
      {
        id: 'fd_hotspot_1',
        fingerprint: 'testing:hotspot-low-coverage:src/tasks/request.ts',
        primary_ref: 'src/tasks/request.ts',
        dimension: 'testing',
        severity: 'high',
        title: '高频热点缺少边界单测',
        detail: '近 30 天改动 14 次，异常路径测试较少。',
        suggestion: '补充续接与异常收敛单测。',
        evidence: [{ kind: 'git_metric', ref: 'src/tasks/request.ts', note: '30天 14 次提交' }],
        escalated: false,
      },
    ],
    goal_assessments: goals.map(g => ({
      goal_id: g.id,
      progress_pct: 60,
      health_state: 'on_track',
      summary: '后端已完成，前端推进中。',
      completed_items: ['后端存储落盘'],
      remaining_gaps: ['前端雷达视图待补齐'],
      detected_links: [{ object_type: 'pr', object_number: 1567, state: 'merged', title: 'PR 1 caretaking engine', relation: '引擎实现' }],
    })),
  };
  return commitCaretakingRunSucceeded(store, repoId, runRow.id, snap);
}

test('Overview REST API enforces RBAC, supports full CRUD, keeps /overview/status pure SQLite, and validates settings/optimistic locks', async t => {
  const h = await harness();
  t.after(() => h.stop());
  const { admin, password } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '101');
  await repository(admin, acc.id, '202');

  // Create 3 non-super users on repo 101: project_admin (config.write), collaborator (tasks.write only), viewer (tasks.read only)
  const adminPw = testPassword();
  const collabPw = testPassword();
  const viewerPw = testPassword();
  const uProjAdmin = (await admin('/api/users', 'POST', { username: 'ov-admin', password: adminPw, repository_ids: ['101'] })).value.user;
  const uCollab = (await admin('/api/users', 'POST', { username: 'ov-collab', password: collabPw, repository_ids: ['101'] })).value.user;
  const uViewer = (await admin('/api/users', 'POST', { username: 'ov-viewer', password: viewerPw, repository_ids: ['101'] })).value.user;

  const pCollab = h.store.get('SELECT id FROM principals WHERE user_id=?', uCollab.id).id;
  const pViewer = h.store.get('SELECT id FROM principals WHERE user_id=?', uViewer.id).id;
  h.store.run("UPDATE scoped_grants SET role='collaborator',capabilities=? WHERE principal_id=?", JSON.stringify(['tasks.read', 'tasks.write']), pCollab);
  h.store.run("UPDATE scoped_grants SET role='viewer',capabilities=? WHERE principal_id=?", JSON.stringify(['tasks.read']), pViewer);
  assert.ok(uProjAdmin.id);

  const projAdmin = await loginAs(h, 'ov-admin', adminPw);
  const collab = await loginAs(h, 'ov-collab', collabPw);
  const viewer = await loginAs(h, 'ov-viewer', viewerPw);

  // 1. Unauthenticated -> 401
  const unauthRes = await fetch(h.admin + '/api/repositories/101/overview');
  assert.equal(unauthRes.status, 401);
  const unauthStatus = await fetch(h.admin + '/api/repositories/101/overview/status');
  assert.equal(unauthStatus.status, 401);

  // 2. Cross-project isolation -> 403
  assert.equal((await projAdmin('/api/repositories/202/overview')).status, 403);
  assert.equal((await projAdmin('/api/repositories/202/overview/status')).status, 403);
  assert.equal((await projAdmin('/api/repositories/202/overview/goals', 'POST', { kind: 'milestone', title: 'cross' })).status, 403);

  // 3. Empty initial overview & status readable by viewer (fresh repository starts at settings.revision === 0)
  const emptyOv = await viewer('/api/repositories/101/overview');
  assert.equal(emptyOv.status, 200);
  assert.equal(emptyOv.value.latest_run, null);
  assert.deepEqual(emptyOv.value.trend, []);
  assert.equal(emptyOv.value.settings.revision, 0);
  assert.equal(emptyOv.value.permissions.can_write_tasks, false);
  assert.equal(emptyOv.value.permissions.can_configure, false);

  // 3b. First-time settings save on a brand-new repository accepts expected_revision: 0 (0 -> 1), rejects non-number, and 409s stale 0
  const nullRevSave = await projAdmin('/api/repositories/101/overview/settings', 'PUT', {
    target_scores: { docs: 86 },
    expected_revision: null,
  });
  assert.equal(nullRevSave.status, 400);
  const firstSettingsSave = await projAdmin('/api/repositories/101/overview/settings', 'PUT', {
    target_scores: { docs: 86 },
    expected_revision: 0,
  });
  assert.equal(firstSettingsSave.status, 200);
  assert.equal(firstSettingsSave.value.settings.revision, 1);
  assert.equal(firstSettingsSave.value.settings.target_scores.docs, 86);
  const staleZeroSave = await projAdmin('/api/repositories/101/overview/settings', 'PUT', {
    target_scores: { docs: 87 },
    expected_revision: 0,
  });
  assert.equal(staleZeroSave.status, 409);

  // 4. Viewer blocked from all mutations (403)
  assert.equal((await viewer('/api/repositories/101/overview/goals', 'POST', { kind: 'milestone', title: 'blocked' })).status, 403);
  assert.equal((await viewer('/api/repositories/101/overview/evaluate', 'POST', {})).status, 403);
  assert.equal((await viewer('/api/repositories/101/overview/settings', 'PUT', { target_scores: { docs: 85 } })).status, 403);

  // 5. Collaborator can CRUD goals, links, findings & evaluate, but gets 403 on PUT /settings (config.write)
  assert.equal((await collab('/api/repositories/101/overview/settings', 'PUT', { target_scores: { docs: 85 } })).status, 403);

  const createdMilestone = await collab('/api/repositories/101/overview/goals', 'POST', {
    kind: 'milestone',
    title: '交付仓库概览一期',
    description: '默认进入仓库概览，融合 6 维雷达与目标追踪。',
    criteria: ['后端落盘与调度', 'REST API 与管理助手', '前端 SVG 雷达'],
    target_date: '2026-12-31',
    pinned_links: [{ object_type: 'issue', object_number: 1564, relation_note: '主追踪 Issue' }],
  });
  assert.equal(createdMilestone.status, 201);
  assert.equal(createdMilestone.value.created, true);
  const goalId = createdMilestone.value.goal.id;
  assert.equal(createdMilestone.value.goal.revision, 1);
  assert.equal(createdMilestone.value.links.length, 1);
  assert.equal(createdMilestone.value.links[0].object_ref, '1564');

  // Seed 2 succeeded runs (so trend has 2 entries and latest snapshot covers the goal + 1 finding)
  seedSucceededRun(h.store, '101', 't_run_1', { evaluated_at: '2026-12-03T02:00:00.000Z', overall_score: 77 }, [createdMilestone.value.goal]);
  const run2 = seedSucceededRun(h.store, '101', 't_run_2', { evaluated_at: '2026-12-04T02:00:00.000Z', overall_score: 81 }, [createdMilestone.value.goal]);

  // GET /overview aggregates latest run, 2-point chronological trend, goals with open_issue_link & gaps
  const fullOv = await collab('/api/repositories/101/overview');
  assert.equal(fullOv.status, 200);
  assert.equal(fullOv.value.permissions.can_write_tasks, true);
  assert.equal(fullOv.value.permissions.can_configure, false);
  assert.equal(fullOv.value.trend.length, 2);
  assert.equal(fullOv.value.trend[0].overall_score, 77);
  assert.equal(fullOv.value.trend[1].overall_score, 81);
  assert.equal(fullOv.value.latest_run.snapshot.dimensions.length, 6);
  const ciDim = fullOv.value.latest_run.snapshot.dimensions.find(d => d.key === 'ci_delivery');
  assert.equal(ciDim.score, null);
  assert.equal(ciDim.level, null);
  const ovGoal = fullOv.value.goals.find(g => g.id === goalId);
  assert.equal(ovGoal.progress_pct, 60);
  assert.deepEqual(ovGoal.remaining_gaps, ['前端雷达视图待补齐']);
  assert.equal(ovGoal.open_issue_link.object_ref, '1564');

  // GET /overview/runs & /overview/runs/:runId
  const runsRes = await viewer('/api/repositories/101/overview/runs?limit=1');
  assert.equal(runsRes.status, 200);
  assert.equal(runsRes.value.runs.length, 1);
  assert.equal(runsRes.value.total, 2);
  assert.equal(runsRes.value.next_offset, 1);
  const singleRunRes = await viewer(`/api/repositories/101/overview/runs/${encodeURIComponent(run2.run.id)}`);
  assert.equal(singleRunRes.status, 200);
  assert.equal(singleRunRes.value.snapshot.overall_score, 81);

  // GET /overview/goals/:goalId returns full definition, links, snapshots, and latest_assessment
  const goalDetailRes = await viewer(`/api/repositories/101/overview/goals/${encodeURIComponent(goalId)}`);
  assert.equal(goalDetailRes.status, 200);
  assert.equal(goalDetailRes.value.definition.revision, 1);
  assert.equal(goalDetailRes.value.snapshots.length, 2);
  assert.equal(goalDetailRes.value.latest_assessment.progress_pct, 60);

  // PATCH status-only keeps revision=1 (does NOT rewrite JSON file)
  const pausedRes = await collab(`/api/repositories/101/overview/goals/${encodeURIComponent(goalId)}`, 'PATCH', {
    status: 'paused',
    expected_revision: 1,
  });
  assert.equal(pausedRes.status, 200);
  assert.equal(pausedRes.value.goal.status, 'paused');
  assert.equal(pausedRes.value.goal.revision, 1);
  assert.match(pausedRes.value.goal.payload_path, /\/r1\.json$/);

  // PATCH definition edit bumps revision -> r2.json and stale expected_revision -> 409
  const editedRes = await collab(`/api/repositories/101/overview/goals/${encodeURIComponent(goalId)}`, 'PATCH', {
    title: '交付仓库概览一期（含管理助手闭环）',
    status: 'active',
    expected_revision: 1,
  });
  assert.equal(editedRes.status, 200);
  assert.equal(editedRes.value.goal.revision, 2);
  assert.equal(editedRes.value.goal.status, 'active');
  assert.match(editedRes.value.goal.payload_path, /\/r2\.json$/);
  const stalePatch = await collab(`/api/repositories/101/overview/goals/${encodeURIComponent(goalId)}`, 'PATCH', {
    title: 'conflict',
    expected_revision: 1,
  });
  assert.equal(stalePatch.status, 409);

  // POST /overview/goals/:goalId/links (exclude PR #1567 and link Issue #1600)
  const exRes = await collab(`/api/repositories/101/overview/goals/${encodeURIComponent(goalId)}/links`, 'POST', {
    action: 'exclude',
    object_type: 'pr',
    object_number: 1567,
  });
  assert.equal(exRes.status, 201);
  assert.ok(!exRes.value.links.some(l => l.object_type === 'pr' && l.object_ref === '1567'));
  assert.ok(exRes.value.definition.excluded_links.some(l => l.object_type === 'pr' && String(l.object_ref) === '1567'));

  // PATCH /overview/findings/:fingerprint (URL-encoded ':' and '/')
  const fp = 'testing:hotspot-low-coverage:src/tasks/request.ts';
  const dismissRes = await collab(`/api/repositories/101/overview/findings/${encodeURIComponent(fp)}`, 'PATCH', {
    state: 'dismissed',
    dismiss_reason: '本季度暂不拆分',
  });
  assert.equal(dismissRes.status, 200);
  assert.equal(dismissRes.value.finding.state, 'dismissed');

  const snoozeRes = await collab(`/api/repositories/101/overview/findings/${encodeURIComponent(fp)}`, 'PATCH', {
    state: 'snoozed',
    snoozed_until: '2027-01-01T00:00:00.000Z',
  });
  assert.equal(snoozeRes.status, 200);
  assert.equal(snoozeRes.value.finding.snooze_active, true);

  // Adopt finding as internal improvement goal (idempotent by finding_fingerprint), then DELETE reopens finding
  const adopt1 = await collab('/api/repositories/101/overview/goals', 'POST', {
    kind: 'improvement',
    dimension_key: 'testing',
    title: '补充热点边界单测',
    finding_fingerprint: fp,
    source_run_id: run2.run.id,
  });
  assert.equal(adopt1.status, 201);
  assert.equal(adopt1.value.created, true);
  const adopt2 = await collab('/api/repositories/101/overview/goals', 'POST', {
    kind: 'improvement',
    dimension_key: 'testing',
    title: '重复采纳应幂等',
    finding_fingerprint: fp,
  });
  assert.equal(adopt2.status, 201);
  assert.equal(adopt2.value.created, false);
  assert.equal(adopt2.value.goal.id, adopt1.value.goal.id);

  const delRes = await collab(`/api/repositories/101/overview/goals/${encodeURIComponent(adopt1.value.goal.id)}`, 'DELETE', {});
  assert.equal(delRes.status, 200);
  assert.equal(delRes.value.deleted, true);

  // PUT /overview/settings (config.write): schedule binding validation + optimistic lock
  const badSched = await projAdmin('/api/repositories/101/overview/settings', 'PUT', {
    schedule_id: 'nonexistent_sched',
  });
  assert.equal(badSched.status, 400);

  // Seed a valid manager.check schedule on repo 101
  const nowMs = Date.now();
  h.store.run(
    `INSERT INTO schedules(id,tenant_id,project_id,creator_id,owner_id,maintainer_id,actor_id,kind,approver_id,authorization_revision,grant_snapshot,spec,revision,state,reason,next_at,last_success,created_at,updated_at)
     VALUES('sch_ov_1','github.com:10','101','u_1','u_1','u_1','svc_1','project',NULL,1,'{}',?,1,'active',NULL,?,NULL,?,?)`,
    JSON.stringify({ name: '每日仓库概览看护', workflow: 'manager.check', parameters: { mode: 'overview_caretaking' }, timezone: 'Asia/Shanghai', cron: '0 2 * * *' }),
    nowMs + 3600_000,
    nowMs,
    nowMs,
  );
  const currentSettings = (await projAdmin('/api/repositories/101/overview')).value.settings;
  const savedSettings = await projAdmin('/api/repositories/101/overview/settings', 'PUT', {
    target_scores: { docs: 90, testing: 85 },
    schedule_id: 'sch_ov_1',
    expected_revision: currentSettings.revision,
  });
  assert.equal(savedSettings.status, 200);
  assert.equal(savedSettings.value.settings.target_scores.docs, 90);
  assert.equal(savedSettings.value.settings.target_scores.testing, 85);
  assert.equal(savedSettings.value.bound_schedule.id, 'sch_ov_1');
  const conflictSettings = await projAdmin('/api/repositories/101/overview/settings', 'PUT', {
    target_scores: { docs: 88 },
    expected_revision: currentSettings.revision,
  });
  assert.equal(conflictSettings.status, 409);

  // Stale active_run whose backing task already terminated must NOT be reported by /overview or /overview/status
  h.store.run(
    `INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,created_at,updated_at)
     VALUES('t_stale_done','101','task.request','completed','已完成任务','{}',1,'2026-12-04T03:00:00Z','2026-12-04T03:05:00Z')`,
  );
  ensureRunForTask(h.store, '101', 't_stale_done', { triggerSource: 'manual', status: 'queued' });
  const statusIgnoringStale = await viewer('/api/repositories/101/overview/status');
  assert.equal(statusIgnoringStale.status, 200);
  assert.equal(statusIgnoringStale.value.active_run, null);
  const ovIgnoringStale = await viewer('/api/repositories/101/overview');
  assert.equal(ovIgnoringStale.status, 200);
  assert.equal(ovIgnoringStale.value.active_run, null);

  // POST /overview/evaluate triggers caretaking.manual event cleanly
  const evalRes = await collab('/api/repositories/101/overview/evaluate', 'POST', { reason: '手动评估验证' });
  assert.equal(evalRes.status, 201);
  assert.equal(evalRes.value.triggered, true);
  assert.ok(evalRes.value.event_key);

  // Pure SQLite guarantee for GET /overview/status: delete latest run's gzip file on disk ->
  // /overview/status STILL returns 200 (zero disk JSON reads!), while /overview/runs/:runId fails closed with 409!
  const run2Abs = join(h.store.caretakingDir, run2.run.payload_path);
  assert.equal(existsSync(run2Abs), true);
  unlinkSync(run2Abs);
  const statusAfterUnlink = await viewer('/api/repositories/101/overview/status');
  assert.equal(statusAfterUnlink.status, 200);
  assert.equal(statusAfterUnlink.value.latest_run_id, run2.run.id);
  assert.equal(typeof statusAfterUnlink.value.goals_revision, 'number');
  assert.equal(typeof statusAfterUnlink.value.live.slots, 'number');

  const corruptRunRes = await viewer(`/api/repositories/101/overview/runs/${encodeURIComponent(run2.run.id)}`);
  assert.equal(corruptRunRes.status, 409);
  assert.equal(corruptRunRes.value.error, 'caretaking_payload_corrupt');
});

test('ManagementService exposes 4 read queries & 5 write commands, enforces RBAC, and supports Issue-created-but-backlink-failed recovery', async t => {
  const store = new Store(':memory:', randomBytes(32));
  t.after(() => store.close());

  store.run("INSERT INTO accounts VALUES('acc-1','fixture','github_app','1',?,'now')", store.secrets.seal({ private_key: 'pem-stub' }, 'account:acc-1'));
  store.run("INSERT INTO repositories VALUES('101','acme/caretaking','10','acc-1')");
  store.run("INSERT INTO repositories VALUES('202','acme/other','10','acc-1')");
  store.run("INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,private,installed,hidden,synced_at) VALUES('acc-1','101','acme/caretaking','10',0,1,0,'now')");
  store.run("INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,private,installed,hidden,synced_at) VALUES('acc-1','202','acme/other','10',0,1,0,'now')");
  store.run("INSERT INTO policies(repository_id,enabled) VALUES('101',1)");
  store.run("INSERT INTO policies(repository_id,enabled) VALUES('202',1)");
  store.run("INSERT INTO tenants(id,github_host,github_account_id,display_name) VALUES('github.com:10','github.com','10','acme')");
  store.run("INSERT INTO identity_projects(project_id,tenant_id) VALUES('101','github.com:10')");
  store.run("INSERT INTO identity_projects(project_id,tenant_id) VALUES('202','github.com:10')");

  store.run("INSERT INTO users(id,username,password_hash,role,active) VALUES('u-super','super','h','super_admin',1)");
  store.run("INSERT INTO users(id,username,password_hash,role,active) VALUES('u-collab','collab','h','project_admin',1)");
  store.run("INSERT INTO users(id,username,password_hash,role,active) VALUES('u-viewer','viewer','h','project_admin',1)");

  const now = Date.now();
  store.run(
    "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at) VALUES('g-collab','u-collab','github.com:10','101','project','collaborator',?,'console','u-super','direct','test',?)",
    JSON.stringify(['tasks.read', 'tasks.write']),
    now,
  );
  store.run(
    "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at) VALUES('g-viewer','u-viewer','github.com:10','101','project','viewer',?,'console','u-super','direct','test',?)",
    JSON.stringify(['tasks.read']),
    now,
  );

  const rules = new RuleService(store);
  const tasks = new TaskCommands(store);
  const mgmt = new ManagementService(store, rules, tasks);

  const collabActor = resolvePrincipalActor(store, 'u-collab', 'github.com:10', '101', 'web');
  const viewerActor = resolvePrincipalActor(store, 'u-viewer', 'github.com:10', '101', 'web');

  // Capabilities list exposes all 4 queries and 5 commands
  const caps = await mgmt.query(collabActor, { operation: 'get_capabilities', target: {}, arguments: {} });
  for (const q of CARETAKING_MANAGEMENT_QUERIES) assert.ok(caps.queries.includes(q), `missing query ${q}`);
  for (const c of CARETAKING_MANAGEMENT_COMMANDS) assert.ok(caps.commands.some(item => item.operation === c), `missing command ${c}`);

  // Cross-project query rejected (403)
  await assert.rejects(
    () => mgmt.query(collabActor, { operation: 'get_repo_overview', target: { project_id: '202' }, arguments: {} }),
    err => err.status === 403,
  );

  // 1. Read overview & get initial revision
  const ov0 = await mgmt.query(collabActor, { operation: 'get_repo_overview', target: { project_id: '101' }, arguments: {} });
  assert.equal(ov0.project_id, '101');
  assert.equal(ov0.console_path, '#/projects/101/overview');
  assert.ok(ov0.revision);

  // Viewer can read, but cannot execute any of the 5 write commands
  const viewerOv = await mgmt.query(viewerActor, { operation: 'get_repo_overview', target: { project_id: '101' }, arguments: {} });
  assert.equal(viewerOv.project_id, '101');
  await assert.rejects(
    () => mgmt.submit(viewerActor, {
      operation: 'overview.goal_save',
      target: { project_id: '101' },
      arguments: { kind: 'milestone', title: 'forbidden' },
      expected_revision: viewerOv.revision,
      idempotency_key: 'k-viewer-deny',
      source_conversation: 'conv-1',
      source_message: 'msg-1',
    }),
    err => err.status === 403,
  );

  // 2. Create a goal via overview.goal_save
  const saveReceipt = await mgmt.submit(collabActor, {
    operation: 'overview.goal_save',
    target: { project_id: '101' },
    arguments: {
      kind: 'milestone',
      title: '补齐核心模块回归测试',
      description: '降低热点文件回归风险',
      criteria: ['核心边界覆盖 >= 90%'],
      target_date: '2026-12-20',
    },
    expected_revision: ov0.revision,
    idempotency_key: 'k-goal-create-1',
    source_conversation: 'conv-1',
    source_message: 'msg-1',
  });
  assert.equal(saveReceipt.state, 'succeeded');
  assert.equal(saveReceipt.result.created, true);
  const goalId = saveReceipt.result.goal.id;

  // Idempotent replay with same idempotency_key returns same receipt without creating second goal
  const saveReplay = await mgmt.submit(collabActor, {
    operation: 'overview.goal_save',
    target: { project_id: '101' },
    arguments: {
      kind: 'milestone',
      title: '补齐核心模块回归测试',
      description: '降低热点文件回归风险',
      criteria: ['核心边界覆盖 >= 90%'],
      target_date: '2026-12-20',
    },
    expected_revision: ov0.revision,
    idempotency_key: 'k-goal-create-1',
    source_conversation: 'conv-1',
    source_message: 'msg-1',
  });
  assert.equal(saveReplay.id, saveReceipt.id);

  // 2b. Updating an existing goal via overview.goal_save rejects create-only fields (fail closed rather than silent no-op)
  const beforeReject = await mgmt.query(collabActor, { operation: 'get_repo_goal', target: { project_id: '101' }, arguments: { goal_id: goalId } });
  const revAfterCreate = beforeReject.revision;
  for (const [badField, badArgs] of [
    ['kind', { goal_id: goalId, title: '改标题', kind: 'improvement' }],
    ['pinned_links', { goal_id: goalId, title: '改标题', pinned_links: [{ object_type: 'issue', object_number: 1601 }] }],
    ['finding_fingerprint', { goal_id: goalId, title: '改标题', finding_fingerprint: 'docs:foo:bar' }],
  ]) {
    const rejected = await mgmt.submit(collabActor, {
      operation: 'overview.goal_save',
      target: { project_id: '101' },
      arguments: badArgs,
      expected_revision: revAfterCreate,
      idempotency_key: `k-reject-create-only-${badField}`,
      source_conversation: 'conv-1',
      source_message: `msg-reject-${badField}`,
    });
    assert.equal(rejected.state, 'failed');
    assert.equal(rejected.result.error, 'invalid_management_arguments');
    assert.equal(rejected.result.http_status, 400);
    assert.equal(rejected.result.field, badField);
  }
  const afterReject = await mgmt.query(collabActor, { operation: 'get_repo_goal', target: { project_id: '101' }, arguments: { goal_id: goalId } });
  assert.equal(afterReject.goal.revision, beforeReject.goal.revision);
  assert.equal(afterReject.goal.title, '补齐核心模块回归测试');

  // Seed a succeeded caretaking run so get_caretaking_run and finding_state have real data
  const seeded = seedSucceededRun(store, '101', 't_mgmt_run_1', {}, [saveReceipt.result.goal]);

  const listGoals = await mgmt.query(collabActor, { operation: 'list_repo_goals', target: { project_id: '101' }, arguments: { status: 'active' } });
  assert.equal(listGoals.goals.length, 1);
  assert.equal(listGoals.goals[0].id, goalId);

  const runReadDefault = await mgmt.query(collabActor, { operation: 'get_caretaking_run', target: { project_id: '101' }, arguments: {} });
  assert.equal(runReadDefault.run.id, seeded.run.id);
  assert.equal(runReadDefault.snapshot.dimensions.length, 6);

  // 3. Simulate "Issue #1600 created on GitHub, backlink failed on stale revision -> recover via overview.goal_link"
  const goalBefore = await mgmt.query(collabActor, { operation: 'get_repo_goal', target: { project_id: '101' }, arguments: { goal_id: goalId } });
  const staleRev = goalBefore.revision;

  // Concurrent mutation advances project revision (e.g. human updates a finding state)
  const findingReceipt = await mgmt.submit(collabActor, {
    operation: 'overview.finding_state',
    target: { project_id: '101' },
    arguments: {
      fingerprint: 'testing:hotspot-low-coverage:src/tasks/request.ts',
      state: 'dismissed',
      dismiss_reason: '已有目标跟进',
    },
    expected_revision: staleRev,
    idempotency_key: 'k-finding-1',
    source_conversation: 'conv-2',
    source_message: 'msg-2',
  });
  assert.equal(findingReceipt.state, 'succeeded');

  // Assistant tries overview.goal_link with staleRev -> 409 management_revision_conflict carrying current_revision
  let freshRev = null;
  await assert.rejects(
    () => mgmt.submit(collabActor, {
      operation: 'overview.goal_link',
      target: { project_id: '101' },
      arguments: {
        goal_id: goalId,
        object_type: 'issue',
        object_number: 1600,
        source: 'agent_created',
        object_state: 'open',
        object_title: 'Add boundary tests for hotspot request orchestrator',
        relation_note: '由管理助手根据目标创建',
      },
      expected_revision: staleRev,
      idempotency_key: 'k-link-1600-try1',
      source_conversation: 'conv-1',
      source_message: 'msg-3',
    }),
    err => {
      assert.equal(err.status, 409);
      assert.equal(err.code, 'management_revision_conflict');
      freshRev = err.detail?.current_revision;
      assert.ok(freshRev && freshRev !== staleRev);
      return true;
    },
  );

  // Assistant retries overview.goal_link once with freshRev -> succeeds!
  const linkReceipt = await mgmt.submit(collabActor, {
    operation: 'overview.goal_link',
    target: { project_id: '101' },
    arguments: {
      goal_id: goalId,
      object_type: 'issue',
      object_number: 1600,
      source: 'agent_created',
      object_state: 'open',
      object_title: 'Add boundary tests for hotspot request orchestrator',
      relation_note: '由管理助手根据目标创建',
    },
    expected_revision: freshRev,
    idempotency_key: 'k-link-1600-try2',
    source_conversation: 'conv-1',
    source_message: 'msg-3',
  });
  assert.equal(linkReceipt.state, 'succeeded');
  assert.equal(linkReceipt.result.linked, true);
  assert.ok(linkReceipt.result.links.some(l => l.object_type === 'issue' && l.object_ref === '1600' && l.source === 'agent_created'));

  // Re-linking the same Issue #1600 in a subsequent recovery turn is strictly idempotent (zero duplicate links)
  const afterLink = await mgmt.query(collabActor, { operation: 'get_repo_goal', target: { project_id: '101' }, arguments: { goal_id: goalId } });
  const linkAgain = await mgmt.submit(collabActor, {
    operation: 'overview.goal_link',
    target: { project_id: '101' },
    arguments: {
      goal_id: goalId,
      object_type: 'issue',
      object_number: 1600,
      source: 'agent_created',
      object_state: 'open',
    },
    expected_revision: afterLink.revision,
    idempotency_key: 'k-link-1600-recover',
    source_conversation: 'conv-1',
    source_message: 'msg-4',
  });
  assert.equal(linkAgain.state, 'succeeded');
  assert.equal(linkAgain.result.links.filter(l => l.object_type === 'issue' && l.object_ref === '1600').length, 1);

  // 4. overview.goal_status updates status without bumping goal definition revision
  const goalRevBeforeStatus = linkAgain.result.goal.revision;
  const revForStatus = (await mgmt.query(collabActor, { operation: 'get_repo_goal', target: { project_id: '101' }, arguments: { goal_id: goalId } })).revision;
  const statusReceipt = await mgmt.submit(collabActor, {
    operation: 'overview.goal_status',
    target: { project_id: '101' },
    arguments: { goal_id: goalId, status: 'achieved' },
    expected_revision: revForStatus,
    idempotency_key: 'k-status-achieved',
    source_conversation: 'conv-1',
    source_message: 'msg-5',
  });
  assert.equal(statusReceipt.state, 'succeeded');
  assert.equal(statusReceipt.result.goal.status, 'achieved');
  assert.equal(statusReceipt.result.goal.revision, goalRevBeforeStatus, 'status-only mutation must not rewrite goal definition file');

  // 5. overview.evaluate_now triggers evaluation through unified dispatch
  const revForEval = (await mgmt.query(collabActor, { operation: 'get_repo_overview', target: { project_id: '101' }, arguments: {} })).revision;
  const evalReceipt = await mgmt.submit(collabActor, {
    operation: 'overview.evaluate_now',
    target: { project_id: '101' },
    arguments: { reason: '管理助手发起复评' },
    expected_revision: revForEval,
    idempotency_key: 'k-eval-now-1',
    source_conversation: 'conv-1',
    source_message: 'msg-6',
  });
  assert.equal(evalReceipt.state, 'succeeded');
  assert.equal(evalReceipt.result.triggered, true);
  assert.ok(evalReceipt.result.event_key);
});

test('F1: ScheduleService validates and registers manager.check with mode=overview_caretaking and rejects unknown modes', async t => {
  const store = new Store(':memory:', randomBytes(32));
  t.after(() => store.close());

  const now = Date.parse('2026-12-04T00:00:00Z');
  store.run("INSERT INTO accounts VALUES('acc-1','fixture','github_app','1',?,'now')", store.secrets.seal({ private_key: 'pem-stub' }, 'account:acc-1'));
  store.run("INSERT INTO repositories VALUES('101','acme/caretaking','10','acc-1')");
  store.run("INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,private,installed,hidden,synced_at) VALUES('acc-1','101','acme/caretaking','10',0,1,0,'now')");
  store.run("INSERT INTO policies(repository_id,enabled) VALUES('101',1)");
  store.run("INSERT INTO tenants(id,github_host,github_account_id,display_name) VALUES('github.com:10','github.com','10','acme')");
  store.run("INSERT INTO identity_projects(project_id,tenant_id) VALUES('101','github.com:10')");
  store.run("INSERT INTO users(id,username,password_hash,role,active) VALUES('u-admin','admin','h','project_admin',1)");
  store.run(
    "INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at) VALUES('g-admin','u-admin','github.com:10','101','project','project_admin',?,'console','u-admin','direct','test',?)",
    JSON.stringify(['tasks.read', 'tasks.write', 'config.write', 'schedules.manage']),
    now,
  );

  const mgmt = new ManagementService(store, new RuleService(store), new TaskCommands(store));
  const schedules = new ScheduleService(store, mgmt, null, () => now);
  registerScheduledChecks(schedules);
  const adminActor = resolvePrincipalActor(store, 'u-admin', 'github.com:10', '101', 'console');
  const basePlan = {
    name: '每日仓库概览看护',
    kind: 'project',
    actor_id: 'auto',
    owner_id: 'self',
    maintainer_id: 'self',
    workflow: 'manager.check',
    timezone: 'Asia/Shanghai',
    cron: '0 2 * * *',
    start_at: now,
    enabled: true,
    misfire: 'skip',
    grace_ms: 60000,
    limits: { concurrency: 1, runtime_ms: 60000, runs: 100, model_calls: 0, cost_micros: 0, retries: 1, manual_retries: 1, notifications_per_minute: 10 },
  };

  // Unknown mode rejected with 400 invalid_schedule_parameters
  await assert.rejects(
    () => mgmt.query(adminActor, {
      operation: 'preview_schedule',
      target: { project_id: '101' },
      arguments: { plan: { ...basePlan, parameters: { mode: 'bogus_mode' } } },
    }),
    err => err.status === 400 && err.code === 'invalid_schedule_parameters',
  );

  // Explicit mode='default' is accepted cleanly alongside absent mode
  const defaultPreview = await mgmt.query(adminActor, {
    operation: 'preview_schedule',
    target: { project_id: '101' },
    arguments: { plan: { ...basePlan, parameters: { mode: 'default', file_issues: false } } },
  });
  assert.equal(defaultPreview.plan.parameters.mode, 'default');
  assert.ok(Array.isArray(defaultPreview.future) && defaultPreview.future.length > 0);

  // Valid mode='overview_caretaking' registers cleanly through real ScheduleService
  const rev = mgmt.revision({ project_id: '101' });
  const reg = await mgmt.submit(adminActor, {
    operation: 'schedule.register',
    target: { project_id: '101' },
    arguments: { plan: { ...basePlan, parameters: { mode: 'overview_caretaking', instruction: '关注测试与安全维度' } } },
    expected_revision: rev,
    idempotency_key: 'k-sched-ov-1',
    source_conversation: 'conv-sched',
    source_message: 'msg-sched-1',
  });
  assert.equal(reg.state, 'succeeded');
  assert.equal(reg.result.schedule.spec.workflow, 'manager.check');
  assert.equal(reg.result.schedule.spec.parameters.mode, 'overview_caretaking');

  // Verify overview resolution picks up this registered schedule automatically
  const ov = await mgmt.query(adminActor, { operation: 'get_repo_overview', target: { project_id: '101' }, arguments: {} });
  assert.equal(ov.bound_schedule.id, reg.result.schedule.id);
});

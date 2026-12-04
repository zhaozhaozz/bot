import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../../../dist/storage/database.js';
import { StorageReport } from '../../../../dist/app/storage.js';
import { deleteProjectRecords } from '../../../../dist/projects/removal.js';
import {
  CARETAKING_DIMENSION_KEYS,
  CARETAKING_RUN_SCHEMA,
  buildEvaluatedDimensions,
  commitCaretakingRunSucceeded,
  computeOverallScore,
  createCaretakingGoal,
  deleteCaretakingGoal,
  ensureRunForTask,
  excludedLinksForGoal,
  getCaretakingGoal,
  getCaretakingRun,
  getCaretakingSettings,
  listCaretakingFindingStates,
  listCaretakingGoals,
  listGoalLinks,
  listGoalSnapshots,
  mutateCaretakingGoalLink,
  normalizeCaretakingObjectRef,
  pruneCaretakingRuns,
  readGoalDefinitionPayload,
  readRunPayload,
  saveCaretakingSettings,
  scoreToLevel,
  sweepOrphanCaretakingFiles,
  updateCaretakingFindingState,
  updateCaretakingGoalDefinition,
  updateCaretakingGoalStatus,
  validateCaretakingSubmission,
  writeRunPayload,
} from '../../../../dist/caretaking/index.js';

function createStoreFixture(t, { memory = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bot-caretaking-ut-'));
  const dbPath = memory ? ':memory:' : join(dir, 'control.sqlite');
  const store = new Store(dbPath, Buffer.alloc(32, 7));
  t.after(async () => {
    await store.closeAsync();
    rmSync(dir, { recursive: true, force: true });
  });
  store.run("INSERT INTO accounts VALUES('a','Fixture','bot_account',NULL,'{}','2026-01-01T00:00:00Z')");
  store.run("INSERT INTO repositories VALUES('101','fixture/repo','10','a')");
  store.run("INSERT INTO policies(repository_id,enabled) VALUES('101',1)");
  return { store, dir };
}

function sampleDimensions(overrides = {}) {
  return CARETAKING_DIMENSION_KEYS.map((key, idx) => ({
    key,
    score: 70 + idx * 3,
    summary: `${key} 维度状态良好`,
    delta_reason: '无实质变化，保持原分。',
    evidence: [{ kind: 'file', ref: `src/${key}.ts`, note: '核验代码结构正常' }],
    ...(overrides[key] || {}),
  }));
}

function sampleSubmission(overrides = {}) {
  return {
    overall_summary: '整体健康状况良好，存在局部热点测试缺口。',
    dimensions: sampleDimensions(),
    findings: [
      {
        fingerprint: 'testing:hotspot-low-coverage:src/tasks/request.ts',
        primary_ref: './src/tasks/request.ts/',
        dimension: 'testing',
        severity: 'high',
        title: '高频热点缺少边界测试',
        detail: '近 30 天修改 12 次，缺少异常路径单测。',
        suggestion: '补充状态机回退边界单测。',
        evidence: [{ kind: 'git_metric', ref: 'src/tasks/request.ts', note: '30天改动12次' }],
      },
    ],
    goal_assessments: [],
    ...overrides,
  };
}

test('deterministic scoring: scoreToLevel boundaries, null-aware weighted overall_score, and derived deltas', () => {
  assert.equal(scoreToLevel(null), null);
  assert.equal(scoreToLevel(0), 1);
  assert.equal(scoreToLevel(20), 1);
  assert.equal(scoreToLevel(21), 2);
  assert.equal(scoreToLevel(40), 2);
  assert.equal(scoreToLevel(41), 3);
  assert.equal(scoreToLevel(60), 3);
  assert.equal(scoreToLevel(61), 4);
  assert.equal(scoreToLevel(80), 4);
  assert.equal(scoreToLevel(81), 5);
  assert.equal(scoreToLevel(100), 5);
  assert.throws(() => scoreToLevel(-1), RangeError);
  assert.throws(() => scoreToLevel(101), RangeError);
  assert.throws(() => scoreToLevel(75.5), RangeError);

  // Null dimension must be excluded from average instead of counting as 0.
  const dims = buildEvaluatedDimensions(
    sampleDimensions({
      docs: { score: 80 },
      dx: { score: 82 },
      architecture: { score: 78 },
      testing: { score: 60 },
      ci_delivery: { score: null, evidence: [], summary: '仓库未配置 GitHub Actions，无法评估 CI 健康度。' },
      security_hygiene: { score: 90 },
    }),
    {
      targetScores: { docs: 85, testing: 75 },
      previousScores: { docs: 76, dx: 82, architecture: null, testing: 65, ci_delivery: null, security_hygiene: 88 },
    },
  );
  const byKey = Object.fromEntries(dims.map(d => [d.key, d]));
  assert.equal(byKey.docs.level, 4);
  assert.equal(byKey.docs.target_score, 85);
  assert.equal(byKey.docs.previous_score, 76);
  assert.equal(byKey.docs.delta, 4);
  assert.equal(byKey.dx.level, 5);
  assert.equal(byKey.dx.delta, 0);
  assert.equal(byKey.architecture.delta, null);
  assert.equal(byKey.testing.delta, -5);
  assert.equal(byKey.ci_delivery.score, null);
  assert.equal(byKey.ci_delivery.level, null);
  assert.equal(byKey.ci_delivery.delta, null);

  // (80 + 82 + 78 + 60 + 90) / 5 = 390 / 5 = 78
  assert.equal(computeOverallScore(dims), 78);

  // All null dimensions -> overall_score is null
  const allNull = CARETAKING_DIMENSION_KEYS.map(key => ({ key, score: null }));
  assert.equal(computeOverallScore(allNull), null);
});

test('validateCaretakingSubmission enforces 6-dim completeness, evidence, excluded_links, fingerprint stability, and escalation guardrails', () => {
  const baseCtx = {
    hasPreviousRun: false,
    activeGoalIds: ['gl_1'],
    goalExcludedLinks: { gl_1: [{ object_type: 'pr', object_ref: '99' }] },
    knownFindings: [
      {
        fingerprint: 'testing:hotspot-low-coverage:src/tasks/request.ts',
        primary_ref: 'src/tasks/request.ts',
        dimension_key: 'testing',
        state: 'dismissed',
        snoozed_until: null,
      },
      {
        fingerprint: 'docs:missing-guide:docs/README.md',
        primary_ref: 'docs/README.md',
        dimension_key: 'docs',
        state: 'adopted',
        snoozed_until: null,
      },
    ],
  };

  // Valid baseline with active goal coverage and reused fingerprint
  const valid = validateCaretakingSubmission(
    sampleSubmission({
      goal_assessments: [
        {
          goal_id: 'gl_1',
          progress_pct: 55,
          health_state: 'on_track',
          summary: '核心存储已落地。',
          completed_items: ['SQLite 索引建表'],
          remaining_gaps: ['待补 UI 视图'],
          detected_links: [{ object_type: 'issue', object_number: 1564, state: 'open', relation: '主追踪 Issue' }],
        },
      ],
    }),
    baseCtx,
  );
  assert.equal(valid.findings[0].primary_ref, 'src/tasks/request.ts');

  // Missing dimension rejected
  assert.throws(
    () => validateCaretakingSubmission(sampleSubmission({ dimensions: sampleDimensions().slice(0, 5), goal_assessments: valid.goal_assessments }), baseCtx),
    err => err.code === 'caretaking_submission_invalid' && /missing required key/i.test(err.detail),
  );

  // Non-null score without evidence rejected; null score without evidence accepted
  assert.throws(
    () => validateCaretakingSubmission(sampleSubmission({ dimensions: sampleDimensions({ docs: { score: 80, evidence: [] } }), goal_assessments: valid.goal_assessments }), baseCtx),
    err => err.code === 'caretaking_submission_invalid' && /evidence/i.test(err.detail),
  );
  const nullDimOk = validateCaretakingSubmission(
    sampleSubmission({
      dimensions: sampleDimensions({ ci_delivery: { score: null, evidence: [], summary: '未配置 CI，暂无法评估。' } }),
      goal_assessments: valid.goal_assessments,
    }),
    baseCtx,
  );
  assert.equal(nullDimOk.dimensions.find(d => d.key === 'ci_delivery').score, null);

  // Previous run requires delta_reason on every dimension
  assert.throws(
    () => validateCaretakingSubmission(
      sampleSubmission({ dimensions: sampleDimensions({ dx: { delta_reason: '' } }), goal_assessments: valid.goal_assessments }),
      { ...baseCtx, hasPreviousRun: true },
    ),
    err => err.code === 'caretaking_submission_invalid' && /delta_reason/i.test(err.detail),
  );

  // Missing active goal rejected
  assert.throws(
    () => validateCaretakingSubmission(sampleSubmission({ goal_assessments: [] }), baseCtx),
    err => err.code === 'caretaking_submission_invalid' && /missing required active goal/i.test(err.detail),
  );

  // Excluded link re-attached -> rejected!
  assert.throws(
    () => validateCaretakingSubmission(
      sampleSubmission({
        goal_assessments: [
          {
            ...valid.goal_assessments[0],
            detected_links: [{ object_type: 'pr', object_number: 99, relation: '误关联 PR' }],
          },
        ],
      }),
      baseCtx,
    ),
    err => err.code === 'caretaking_submission_invalid' && /excluded link pr:99/i.test(err.detail),
  );

  // Fingerprint drift guardrail: same (dimension, primary_ref) as dismissed/adopted finding with renamed fingerprint -> rejected!
  assert.throws(
    () => validateCaretakingSubmission(
      sampleSubmission({
        goal_assessments: valid.goal_assessments,
        findings: [
          {
            ...sampleSubmission().findings[0],
            fingerprint: 'testing:renamed-fingerprint:src/tasks/request.ts',
            primary_ref: 'src/tasks/request.ts',
          },
        ],
      }),
      baseCtx,
    ),
    err => err.code === 'caretaking_submission_invalid' && /overlaps existing testing finding/i.test(err.detail),
  );

  // Distinct primary_ref anchor on same dimension -> accepted
  const distinctOk = validateCaretakingSubmission(
    sampleSubmission({
      goal_assessments: valid.goal_assessments,
      findings: [
        {
          ...sampleSubmission().findings[0],
          fingerprint: 'testing:new-issue:src/tasks/request.ts#retry-branch',
          primary_ref: 'src/tasks/request.ts#retry-branch',
        },
      ],
    }),
    baseCtx,
  );
  assert.equal(distinctOk.findings[0].fingerprint, 'testing:new-issue:src/tasks/request.ts#retry-branch');

  // Escalated=true without escalation_reason -> rejected
  assert.throws(
    () => validateCaretakingSubmission(
      sampleSubmission({
        goal_assessments: valid.goal_assessments,
        findings: [{ ...sampleSubmission().findings[0], escalated: true, escalation_reason: '' }],
      }),
      baseCtx,
    ),
    err => err.code === 'caretaking_submission_invalid' && /escalation_reason/i.test(err.detail),
  );
});

test('immutable versioned JSON storage: redaction, sha256 fail-closed, symlink refusal, optimistic locks, and active/paused unique fingerprint index', t => {
  const { store } = createStoreFixture(t);
  const secretValue = 'super-secret-model-key-1234567890';
  store.run(
    "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m1','101','https://api.example.com/v1','gpt-test',?,'2026-01-01T00:00:00Z')",
    store.secrets.seal({ value: secretValue }, 'model:m1'),
  );

  // 1. Settings optimistic locking
  const defaultSettings = getCaretakingSettings(store, '101');
  assert.equal(defaultSettings.revision, 0);
  assert.equal(defaultSettings.target_scores.docs, 80);
  const savedSettings = saveCaretakingSettings(store, '101', 'user:1', {
    target_scores: { docs: 90, testing: 85 },
    expected_revision: 0,
  });
  assert.equal(savedSettings.revision, 1);
  assert.equal(savedSettings.target_scores.docs, 90);
  assert.throws(
    () => saveCaretakingSettings(store, '101', 'user:1', { target_scores: { docs: 70 }, expected_revision: 0 }),
    err => err.code === 'caretaking_settings_revision_conflict',
  );

  // 2. Run immutable JSON write + redaction + tamper/symlink fail-closed
  const runSnapshot = {
    schema: CARETAKING_RUN_SCHEMA,
    run_id: 'cr_run00001',
    repository_id: '101',
    repository_full_name: 'fixture/repo',
    task_id: 'task_1',
    trigger_source: 'manual',
    base_branch: 'main',
    head_sha: 'a'.repeat(40),
    previous_run_id: null,
    evaluated_at: '2026-12-04T01:00:00.000Z',
    overall_score: 79,
    overall_summary: `包含敏感凭据 ${secretValue} 与 sk-1234567890abcdef123456 的报告`,
    objective_signals: { commits_since_last: null, hotspots_30d: [], ci_30d: null, open_issues: 2, open_prs: 1, stale_issues_30d: 0 },
    dimensions: buildEvaluatedDimensions(sampleDimensions()),
    findings: [],
    goal_assessments: [],
  };
  const written = writeRunPayload(store, '101', 'cr_run00001', runSnapshot);
  assert.equal(written.sanitized.overall_summary.includes(secretValue), false);
  assert.equal(written.sanitized.overall_summary.includes('sk-1234567890abcdef123456'), false);
  const loaded = readRunPayload(store, written.relpath, written.sha256);
  assert.equal(loaded.run_id, 'cr_run00001');

  // Refuses overwriting an already written immutable run snapshot
  assert.throws(
    () => writeRunPayload(store, '101', 'cr_run00001', runSnapshot),
    err => err.code === 'caretaking_payload_exists',
  );

  // Tampering fails closed with 409 caretaking_payload_corrupt
  writeFileSync(written.path, Buffer.from('tampered-bytes'));
  assert.throws(
    () => readRunPayload(store, written.relpath, written.sha256),
    err => err.status === 409 && err.code === 'caretaking_payload_corrupt',
  );

  // Symlink target fails closed via O_NOFOLLOW
  const outsideFile = join(store.caretakingDir, 'outside.json.gz');
  writeFileSync(outsideFile, Buffer.from('outside'));
  const symlinkRel = '101/runs/cr_symlink1.json.gz';
  symlinkSync(outsideFile, join(store.caretakingDir, symlinkRel));
  assert.throws(
    () => readRunPayload(store, symlinkRel, 'b'.repeat(64)),
    err => err.status === 409 && err.code === 'caretaking_payload_corrupt',
  );

  // 3. Goal versioned immutable write (r1.json -> r2.json, old removed after commit, status update never touches file)
  const created = createCaretakingGoal(store, '101', 'user:1', {
    kind: 'improvement',
    title: '补充热点单测',
    description: `围绕 ${secretValue} 校验脱敏`,
    criteria: ['覆盖边界路径'],
    dimension_key: 'testing',
    finding_fingerprint: 'testing:hotspot:src/tasks/request.ts',
    source_run_id: 'cr_run00001',
    source_evidence: [{ kind: 'file', ref: 'src/tasks/request.ts', note: '热点' }],
  });
  assert.equal(created.created, true);
  assert.equal(created.goal.revision, 1);
  assert.equal(created.goal.payload_path, `101/goals/${created.goal.id}/r1.json`);
  assert.equal(created.definition.description.includes(secretValue), false);
  const r1Path = join(store.caretakingDir, created.goal.payload_path);
  assert.equal(existsSync(r1Path), true);

  // Idempotent adoption while active
  const again = createCaretakingGoal(store, '101', 'user:1', {
    kind: 'improvement',
    title: '重复采纳同一不足项',
    finding_fingerprint: 'testing:hotspot:src/tasks/request.ts',
  });
  assert.equal(again.created, false);
  assert.equal(again.goal.id, created.goal.id);

  // Pause goal: status change updates SQLite ONLY (does NOT rewrite JSON file or bump revision)
  const paused = updateCaretakingGoalStatus(store, '101', created.goal.id, 'user:1', 'paused', 1);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.revision, 1);
  assert.equal(paused.payload_path, created.goal.payload_path);

  // While paused, unique fingerprint index still protects the fingerprint (idempotent return, no duplicate row!)
  const whilePaused = createCaretakingGoal(store, '101', 'user:1', {
    kind: 'improvement',
    title: '暂停期间再次采纳',
    finding_fingerprint: 'testing:hotspot:src/tasks/request.ts',
  });
  assert.equal(whilePaused.created, false);
  assert.equal(whilePaused.goal.id, created.goal.id);

  // Resume back to active succeeds with zero unique conflict
  const resumed = updateCaretakingGoalStatus(store, '101', created.goal.id, 'user:1', 'active', 1);
  assert.equal(resumed.status, 'active');

  // Update definition writes r2.json, switches pointer, removes r1.json after commit
  const updated = updateCaretakingGoalDefinition(store, '101', created.goal.id, 'user:1', {
    title: '补充核心热点边界单测（更新）',
    criteria: ['覆盖边界路径', '单测稳定通过'],
    expected_revision: 1,
  });
  assert.equal(updated.goal.revision, 2);
  assert.equal(updated.goal.payload_path, `101/goals/${created.goal.id}/r2.json`);
  assert.equal(existsSync(r1Path), false, 'superseded r1.json is removed after commit');
  assert.equal(existsSync(join(store.caretakingDir, updated.goal.payload_path)), true);
  assert.equal(readGoalDefinitionPayload(store, updated.goal.payload_path, updated.goal.payload_sha256).title, '补充核心热点边界单测（更新）');

  // Stale expected_revision fails with 409 without creating leftover r3.json
  assert.throws(
    () => updateCaretakingGoalDefinition(store, '101', created.goal.id, 'user:1', { title: 'stale', expected_revision: 1 }),
    err => err.code === 'caretaking_goal_revision_conflict',
  );
  assert.equal(existsSync(join(store.caretakingDir, `101/goals/${created.goal.id}/r3.json`)), false);
});

test('commitCaretakingRunSucceeded syncs links/findings, retention preserves protected runs, StorageReport measures caretaking, and deleteProjectRecords cleans up', async t => {
  const { store } = createStoreFixture(t);

  // Create a milestone goal with one manual link and one excluded link
  const goalRes = createCaretakingGoal(store, '101', 'user:1', {
    kind: 'milestone',
    title: '完成仓库概览 MVP',
    criteria: ['落地引擎与存储', '完成控制台展示'],
    pinned_links: [{ object_type: 'issue', object_ref: '1564', relation_note: '追踪主 Issue' }],
  });
  mutateCaretakingGoalLink(store, '101', goalRes.goal.id, 'user:1', {
    action: 'exclude',
    object_type: 'pr',
    object_ref: '999',
  });

  // Pre-seed a dismissed finding and an active snoozed finding
  updateCaretakingFindingState(store, '101', 'docs:known-dismissed:docs/old.md', 'user:1', {
    state: 'dismissed',
    dismiss_reason: '计划整体迁移，暂不修旧文档',
    primary_ref: 'docs/old.md',
    dimension_key: 'docs',
  });
  updateCaretakingFindingState(store, '101', 'dx:known-snoozed:Makefile', 'user:1', {
    state: 'snoozed',
    snoozed_until: '2099-01-01T00:00:00.000Z',
    primary_ref: 'Makefile',
    dimension_key: 'dx',
  });

  // Run 1: commits snapshot with dismissed (not escalated), snoozed (escalated!), and new open finding
  const run1Row = ensureRunForTask(store, '101', 'task_r1', { triggerSource: 'manual', status: 'running', baseBranch: 'main', headSha: '1'.repeat(40) });
  store.run("UPDATE project_caretaking_runs SET created_at='2026-01-01T00:00:00.000Z' WHERE id=?", run1Row.id);
  const run1Snap = {
    schema: CARETAKING_RUN_SCHEMA,
    run_id: run1Row.id,
    repository_id: '101',
    repository_full_name: 'fixture/repo',
    task_id: 'task_r1',
    trigger_source: 'manual',
    base_branch: 'main',
    head_sha: '1'.repeat(40),
    previous_run_id: null,
    evaluated_at: '2026-01-01T00:00:00.000Z',
    overall_score: 76,
    overall_summary: '第一次评估摘要',
    objective_signals: { commits_since_last: null, hotspots_30d: [], ci_30d: null, open_issues: 5, open_prs: 2, stale_issues_30d: 1 },
    dimensions: buildEvaluatedDimensions(sampleDimensions()),
    findings: [
      {
        id: 'fd_1',
        fingerprint: 'docs:known-dismissed:docs/old.md',
        primary_ref: 'docs/old.md',
        dimension: 'docs',
        severity: 'low',
        title: '旧文档过期',
        detail: '未更新',
        suggestion: '更新',
        evidence: [{ kind: 'file', ref: 'docs/old.md', note: '旧文件' }],
        escalated: false,
      },
      {
        id: 'fd_2',
        fingerprint: 'dx:known-snoozed:Makefile',
        primary_ref: 'Makefile',
        dimension: 'dx',
        severity: 'high',
        title: 'Makefile 目标损坏加剧',
        detail: '构建入口已无法执行',
        suggestion: '修复构建入口',
        evidence: [{ kind: 'file', ref: 'Makefile', note: '失效目标' }],
        escalated: true,
        escalation_reason: '影响所有新开发者本地启动',
      },
      {
        id: 'fd_3',
        fingerprint: 'testing:open-gap:src/a.ts',
        primary_ref: 'src/a.ts',
        dimension: 'testing',
        severity: 'medium',
        title: '缺单测',
        detail: '核心逻辑缺覆盖',
        suggestion: '补单测',
        evidence: [{ kind: 'file', ref: 'src/a.ts', note: '无对应 test' }],
        escalated: false,
      },
    ],
    goal_assessments: [
      {
        goal_id: goalRes.goal.id,
        progress_pct: 40,
        health_state: 'on_track',
        summary: '已完成存储与核心设计',
        completed_items: ['设计稿定稿'],
        remaining_gaps: ['待完成前端视图'],
        detected_links: [
          { object_type: 'pr', object_number: 1570, state: 'open', title: 'PR 1', relation: '实现引擎与存储' },
          { object_type: 'pr', object_number: 999, state: 'open', title: 'Excluded', relation: '应被过滤' },
        ],
      },
    ],
  };

  const committed1 = commitCaretakingRunSucceeded(store, '101', run1Row.id, run1Snap, {
    goalExcludedLinks: { [goalRes.goal.id]: [{ object_type: 'pr', object_ref: '999' }] },
  });
  // dismissed stays suppressed, escalated snoozed reopens, open-gap is open => 2 open findings
  assert.equal(committed1.run.findings_open_count, 2);

  const statesAfter1 = Object.fromEntries(listCaretakingFindingStates(store, '101').map(r => [r.fingerprint, r]));
  assert.equal(statesAfter1['docs:known-dismissed:docs/old.md'].state, 'dismissed');
  assert.equal(statesAfter1['dx:known-snoozed:Makefile'].state, 'open');
  assert.equal(statesAfter1['testing:open-gap:src/a.ts'].state, 'open');

  // Verify links: manual #1564 preserved, agent_detected #1570 added, excluded #999 NOT added
  const links1 = listGoalLinks(store, '101', goalRes.goal.id);
  assert.deepEqual(
    links1.map(l => `${l.object_type}:${l.object_ref}:${l.source}`).sort(),
    ['issue:1564:manual', 'pr:1570:agent_detected'],
  );
  assert.equal(listGoalSnapshots(store, goalRes.goal.id).length, 1);

  // Adopt testing:open-gap referencing run1 as source_run_id (makes run1 protected from pruning!)
  const adoptedGoal = createCaretakingGoal(store, '101', 'user:1', {
    kind: 'improvement',
    title: '补齐 src/a.ts 单测',
    dimension_key: 'testing',
    finding_fingerprint: 'testing:open-gap:src/a.ts',
    source_run_id: run1Row.id,
  });
  assert.equal(adoptedGoal.created, true);

  // Run 2 & Run 3 to test pruning & resolved finding transition
  const run2Row = ensureRunForTask(store, '101', 'task_r2', { triggerSource: 'schedule', status: 'running', baseBranch: 'main', headSha: '2'.repeat(40) });
  store.run("UPDATE project_caretaking_runs SET created_at='2026-01-02T00:00:00.000Z' WHERE id=?", run2Row.id);
  commitCaretakingRunSucceeded(store, '101', run2Row.id, {
    ...run1Snap,
    run_id: run2Row.id,
    task_id: 'task_r2',
    head_sha: '2'.repeat(40),
    evaluated_at: '2026-01-02T00:00:00.000Z',
    findings: [],
    goal_assessments: [],
  });
  // Previously open dx:known-snoozed:Makefile is no longer reported -> becomes resolved; adopted stays adopted!
  const statesAfter2 = Object.fromEntries(listCaretakingFindingStates(store, '101').map(r => [r.fingerprint, r]));
  assert.equal(statesAfter2['dx:known-snoozed:Makefile'].state, 'resolved');
  assert.equal(statesAfter2['testing:open-gap:src/a.ts'].state, 'adopted');

  const run3Row = ensureRunForTask(store, '101', 'task_r3', { triggerSource: 'schedule', status: 'running', baseBranch: 'main', headSha: '3'.repeat(40) });
  store.run("UPDATE project_caretaking_runs SET created_at='2026-01-03T00:00:00.000Z' WHERE id=?", run3Row.id);
  commitCaretakingRunSucceeded(store, '101', run3Row.id, {
    ...run1Snap,
    run_id: run3Row.id,
    task_id: 'task_r3',
    head_sha: '3'.repeat(40),
    evaluated_at: '2026-01-03T00:00:00.000Z',
    findings: [],
    goal_assessments: [],
  });

  // Prune with keepLatest=1 & beforeIso far in future: run3 (latest succeeded) and run1 (active goal source_run_id) MUST survive; run2 is pruned!
  const pruned = pruneCaretakingRuns(store, { keepLatest: 1, beforeIso: '2026-06-01T00:00:00.000Z' });
  assert.equal(pruned.count, 1);
  assert.ok(getCaretakingRun(store, '101', run1Row.id), 'active goal source_run_id must be preserved');
  assert.equal(getCaretakingRun(store, '101', run2Row.id), null, 'unprotected old run2 is pruned');
  assert.ok(getCaretakingRun(store, '101', run3Row.id), 'latest succeeded run3 must be preserved');

  // Orphan sweep removes stale unreferenced files and leaves referenced ones intact
  const orphanRunPath = join(store.caretakingDir, '101', 'runs', 'cr_orphan0001.json.gz');
  const orphanTmpPath = join(store.caretakingDir, '101', 'goals', goalRes.goal.id, 'r99.json.abcdef012345.tmp');
  writeFileSync(orphanRunPath, Buffer.from('orphan'));
  writeFileSync(orphanTmpPath, Buffer.from('tmp'));
  const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
  utimesSync(orphanRunPath, twoHoursAgo, twoHoursAgo);
  utimesSync(orphanTmpPath, twoHoursAgo, twoHoursAgo);
  const swept = sweepOrphanCaretakingFiles(store, Date.now(), 3600_000);
  assert.equal(swept.count, 2);
  assert.equal(existsSync(orphanRunPath), false);
  assert.equal(existsSync(orphanTmpPath), false);
  assert.equal(existsSync(join(store.caretakingDir, getCaretakingGoal(store, '101', goalRes.goal.id).payload_path)), true);

  // StorageReport measures caretaking directory bytes
  const report = new StorageReport(store);
  await report.refresh();
  const view = report.view({ id: 'admin', role: 'super_admin', repositories: [] });
  assert.ok(typeof view.host.known.caretaking === 'number' && view.host.known.caretaking > 0, 'StorageReport must account for caretakingDir bytes');

  // deleteGoal removes goal directory and reopens linked finding
  deleteCaretakingGoal(store, '101', adoptedGoal.goal.id, 'user:1');
  assert.equal(listCaretakingGoals(store, '101').length, 1);
  assert.equal(existsSync(join(store.caretakingDir, '101', 'goals', adoptedGoal.goal.id)), false);

  // deleteProjectRecords({ files: false }) inside savepoint leaves files intact; { files: true } cleans all 6 tables + disk dir
  store.db.exec('SAVEPOINT dry_del');
  try {
    deleteProjectRecords(store, '101', { files: false });
    assert.equal(store.get("SELECT count(*) n FROM project_caretaking_runs WHERE repository_id='101'").n, 0);
    assert.equal(store.get("SELECT count(*) n FROM project_caretaking_goals WHERE repository_id='101'").n, 0);
  } finally {
    store.db.exec('ROLLBACK TO dry_del; RELEASE dry_del');
  }
  assert.equal(existsSync(join(store.caretakingDir, '101')), true);

  deleteProjectRecords(store, '101', { files: true });
  for (const table of [
    'project_caretaking_settings',
    'project_caretaking_runs',
    'project_caretaking_goals',
    'project_caretaking_goal_snapshots',
    'project_caretaking_goal_links',
    'project_caretaking_findings',
  ]) {
    assert.equal(store.get(`SELECT count(*) n FROM ${table}`).n, 0, `${table} must be emptied on project deletion`);
  }
  assert.equal(existsSync(join(store.caretakingDir, '101')), false, 'project caretaking directory must be deleted');
  void readFileSync;
});

test('F3: canonical object_ref normalization handles #N, pr#N, issue#N, and GitHub URLs across pin/exclude/validation', t => {
  assert.equal(normalizeCaretakingObjectRef('pr', '1562'), '1562');
  assert.equal(normalizeCaretakingObjectRef('pr', '#1562'), '1562');
  assert.equal(normalizeCaretakingObjectRef('pr', 'pr#1562'), '1562');
  assert.equal(normalizeCaretakingObjectRef('pr', 'https://github.com/agent-CI-Infra/bot/pull/1562/files'), '1562');
  assert.equal(normalizeCaretakingObjectRef('issue', '#42'), '42');
  assert.equal(normalizeCaretakingObjectRef('issue', 'issue#42'), '42');
  assert.equal(normalizeCaretakingObjectRef('issue', 'https://github.com/agent-CI-Infra/bot/issues/42#issuecomment-1'), '42');
  assert.throws(() => normalizeCaretakingObjectRef('issue', 'pr#1562'), err => err.status === 400 && err.code === 'caretaking_goal_link_invalid');
  assert.throws(() => normalizeCaretakingObjectRef('pr', 'issue#42'), err => err.status === 400 && err.code === 'caretaking_goal_link_invalid');
  assert.throws(() => normalizeCaretakingObjectRef('pr', 'not-a-number'), err => err.status === 400 && err.code === 'caretaking_goal_link_invalid');

  const { store } = createStoreFixture(t);
  const { goal } = createCaretakingGoal(store, '101', 'user:1', {
    kind: 'milestone',
    title: '规范化目标链接回归测试',
    pinned_links: [{ object_type: 'issue', object_ref: 'https://github.com/acme/repo/issues/1564' }],
  });
  const initialLinks = listGoalLinks(store, '101', goal.id);
  assert.equal(initialLinks.length, 1);
  assert.equal(initialLinks[0].object_ref, '1564');

  // Seed an agent_detected link for PR 1562, then exclude using `#1562` -> must delete the SQLite row and block validation leaks.
  store.run(
    `INSERT INTO project_caretaking_goal_links(goal_id,repository_id,object_type,object_ref,source,object_state,object_title,relation_note,updated_at)
     VALUES(?,'101','pr','1562','agent_detected','open','unrelated pr','误挂','2026-12-04T00:00:00Z')`,
    goal.id,
  );
  const excluded = mutateCaretakingGoalLink(store, '101', goal.id, 'user:1', {
    action: 'exclude',
    object_type: 'pr',
    object_ref: '#1562',
  });
  assert.equal(excluded.links.some(l => l.object_type === 'pr' && l.object_ref === '1562'), false, '#1562 exclude must remove bare 1562 agent_detected row');
  assert.equal(excluded.definition.excluded_links[0].object_ref, '1562');
  assert.equal(excluded.definition.excluded_links[0].object_number, 1562);

  // Guardrail must reject detected_links pr:1562 using excludedLinksForGoal()
  assert.throws(
    () => validateCaretakingSubmission(
      sampleSubmission({
        goal_assessments: [
          {
            goal_id: goal.id,
            progress_pct: 40,
            health_state: 'on_track',
            summary: '测试排除项守卫',
            completed_items: ['初始化'],
            remaining_gaps: ['待收口'],
            detected_links: [{ object_type: 'pr', object_number: 1562, relation: '误挂排除项' }],
          },
        ],
      }),
      {
        hasPreviousRun: false,
        activeGoalIds: [goal.id],
        goalExcludedLinks: { [goal.id]: excludedLinksForGoal(excluded.definition) },
        knownFindings: [],
      },
    ),
    err => err.code === 'caretaking_submission_invalid' && /excluded link pr:1562/i.test(err.detail),
  );
});

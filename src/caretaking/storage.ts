import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fdatasyncSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Row, Store } from '../storage/database.js';
import { fail, HttpError, randomId } from '../core/security.js';
import { configuredRedactor, publicContent, redactEgress } from '../core/redaction.js';
import { Redactor } from '../../runner/credential-redaction.mjs';
import { assertSecretFree } from '../roles/protocol.js';
import {
  CARETAKING_DIMENSION_KEYS,
  CARETAKING_FINDING_STATES,
  CARETAKING_GOAL_DEF_SCHEMA,
  CARETAKING_GOAL_KINDS,
  CARETAKING_GOAL_STATUSES,
  CARETAKING_LINK_OBJECT_TYPES,
  CARETAKING_LINK_SOURCES,
  CARETAKING_RUN_SCHEMA,
  type CaretakingDimensionKey,
  type CaretakingEvidence,
  type CaretakingFindingState,
  type CaretakingFindingStateRow,
  type CaretakingGoalDefinitionFile,
  type CaretakingGoalExcludedLink,
  type CaretakingGoalKind,
  type CaretakingGoalLinkRow,
  type CaretakingGoalPinnedLink,
  type CaretakingGoalRow,
  type CaretakingGoalSnapshotRow,
  type CaretakingGoalStatus,
  type CaretakingHealthState,
  type CaretakingLinkObjectType,
  type CaretakingLinkSource,
  type CaretakingRunRow,
  type CaretakingRunSnapshot,
  type CaretakingRunStatus,
  type CaretakingSettingsRow,
  type CaretakingTriggerSource,
} from './types.js';
import {
  canonicalizeCaretakingObjectRef,
  defaultTargetScores,
  isFindingSuppressed,
  normalizePrimaryRef,
  normalizeTargetScores,
} from './scoring.js';

const MAX_RUN_DECOMPRESSED_BYTES = 4 * 1024 * 1024;
const MAX_GOAL_DEF_BYTES = 512 * 1024;
const DEFAULT_KEEP_RUNS = 60;

const safeRepoIdPattern = /^[a-zA-Z0-9._-]{1,120}$/;
const safeEntityIdPattern = /^[a-zA-Z0-9_-]{4,120}$/;
const sha256Pattern = /^[a-f0-9]{64}$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;

const dimensionKeySet = new Set<string>(CARETAKING_DIMENSION_KEYS);
const goalKindSet = new Set<string>(CARETAKING_GOAL_KINDS);
const goalStatusSet = new Set<string>(CARETAKING_GOAL_STATUSES);
const linkObjectTypeSet = new Set<string>(CARETAKING_LINK_OBJECT_TYPES);
const linkSourceSet = new Set<string>(CARETAKING_LINK_SOURCES);
const findingStateSet = new Set<string>(CARETAKING_FINDING_STATES);

const extraSecretPatterns: [RegExp, string][] = [
  [/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi, '[REDACTED]'],
  [/\bBearer\s+[\w.\/-]{8,}/gi, 'Bearer [REDACTED]'],
  [/\b(?:sk-[\w-]{12,}|rrt_[\w.-]{20,})/gi, '[REDACTED]'],
  [/\b(https?:\/\/)[^\s\/@]+:[^\s\/@]+@/gi, '$1[REDACTED]@'],
];

function scrubExtraPatterns(text: string): string {
  let out = text;
  for (const [pattern, replacement] of extraSecretPatterns) out = out.replace(pattern, replacement);
  return out;
}

function mapAllStrings(value: unknown, fn: (text: string) => string): unknown {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map(item => mapAllStrings(item, fn));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapAllStrings(v, fn)]));
  }
  return value;
}

function buildCaretakingRedactor(store: Store, extraSecrets: Iterable<string> = []): Redactor {
  const redactor = new Redactor();
  for (const value of configuredRedactor(store).values) redactor.add(value);
  for (const value of extraSecrets) redactor.add(value);
  return redactor;
}

/** Deeply redacts credentials from caretaking JSON payloads and verifies secret-free (fail-closed). */
export function sanitizeCaretakingPayload<T>(store: Store, payload: T, extraSecrets: Iterable<string> = []): T {
  const redactor = buildCaretakingRedactor(store, extraSecrets);
  const egressCleaned = redactEgress(payload);
  const tokenCleaned = publicContent(egressCleaned, redactor);
  const deepCleaned = mapAllStrings(tokenCleaned, scrubExtraPatterns) as T;
  assertSecretFree(deepCleaned, 'caretaking_payload', redactor.values);
  return deepCleaned;
}

/** Initializes the 6 lightweight SQLite index tables for repository overview & caretaking. */
export function caretakingStorage(store: Store): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS project_caretaking_settings (
      repository_id TEXT PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
      enabled INTEGER NOT NULL DEFAULT 1,
      target_scores_json TEXT NOT NULL DEFAULT '{}',
      schedule_id TEXT,
      goals_revision INTEGER NOT NULL DEFAULT 1,
      revision INTEGER NOT NULL DEFAULT 1,
      updated_by TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS project_caretaking_runs (
      id TEXT PRIMARY KEY,
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      task_id TEXT,
      trigger_source TEXT NOT NULL,
      status TEXT NOT NULL,
      skip_reason TEXT,
      base_branch TEXT,
      head_sha TEXT,
      overall_score INTEGER,
      dim_scores_json TEXT,
      findings_open_count INTEGER NOT NULL DEFAULT 0,
      payload_path TEXT,
      payload_sha256 TEXT,
      payload_bytes INTEGER NOT NULL DEFAULT 0,
      created_by TEXT,
      created_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS caretaking_runs_repo_time
      ON project_caretaking_runs(repository_id, created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS caretaking_runs_task
      ON project_caretaking_runs(task_id) WHERE task_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS project_caretaking_goals (
      id TEXT PRIMARY KEY,
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      dimension_key TEXT,
      status TEXT NOT NULL,
      title TEXT NOT NULL,
      target_date TEXT,
      progress_pct INTEGER,
      health_state TEXT,
      latest_summary TEXT,
      finding_fingerprint TEXT,
      source_run_id TEXT,
      last_evaluated_run_id TEXT,
      payload_path TEXT NOT NULL,
      payload_sha256 TEXT NOT NULL,
      payload_bytes INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 1,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS caretaking_goals_repo_status
      ON project_caretaking_goals(repository_id, status, updated_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS caretaking_goals_repo_fingerprint
      ON project_caretaking_goals(repository_id, finding_fingerprint)
      WHERE finding_fingerprint IS NOT NULL AND status IN ('active', 'paused');

    CREATE TABLE IF NOT EXISTS project_caretaking_goal_snapshots (
      goal_id TEXT NOT NULL REFERENCES project_caretaking_goals(id) ON DELETE CASCADE,
      run_id TEXT NOT NULL REFERENCES project_caretaking_runs(id) ON DELETE CASCADE,
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      progress_pct INTEGER,
      health_state TEXT,
      evaluated_at TEXT NOT NULL,
      PRIMARY KEY (goal_id, run_id)
    );
    CREATE INDEX IF NOT EXISTS caretaking_goal_snapshots_goal_time
      ON project_caretaking_goal_snapshots(goal_id, evaluated_at DESC);

    CREATE TABLE IF NOT EXISTS project_caretaking_goal_links (
      goal_id TEXT NOT NULL REFERENCES project_caretaking_goals(id) ON DELETE CASCADE,
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      object_type TEXT NOT NULL,
      object_ref TEXT NOT NULL,
      source TEXT NOT NULL,
      object_state TEXT,
      object_title TEXT,
      relation_note TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (goal_id, object_type, object_ref)
    );
    CREATE INDEX IF NOT EXISTS caretaking_goal_links_repo_obj
      ON project_caretaking_goal_links(repository_id, object_type, object_ref);

    CREATE TABLE IF NOT EXISTS project_caretaking_findings (
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      fingerprint TEXT NOT NULL,
      primary_ref TEXT NOT NULL,
      dimension_key TEXT NOT NULL,
      state TEXT NOT NULL,
      snoozed_until TEXT,
      dismiss_reason TEXT,
      goal_id TEXT REFERENCES project_caretaking_goals(id) ON DELETE SET NULL,
      first_run_id TEXT,
      last_run_id TEXT,
      updated_by TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (repository_id, fingerprint)
    );
    CREATE INDEX IF NOT EXISTS caretaking_findings_repo_ref
      ON project_caretaking_findings(repository_id, dimension_key, primary_ref);
  `);
}

function assertSafeRepoId(repositoryId: string): string {
  if (!safeRepoIdPattern.test(repositoryId) || repositoryId === '.' || repositoryId === '..') {
    return fail(400, 'caretaking_repository_id_invalid');
  }
  return repositoryId;
}

function assertSafeEntityId(id: string, code: string): string {
  if (!safeEntityIdPattern.test(id)) return fail(400, code);
  return id;
}

function resolveUnderRoot(rootDir: string, relpath: string, errorCode = 'caretaking_path_invalid'): string {
  const root = resolve(rootDir);
  const target = resolve(root, relpath);
  if (!target.startsWith(root + sep)) return fail(400, errorCode);
  return target;
}

export function caretakingRunRelpath(repositoryId: string, runId: string): string {
  assertSafeRepoId(repositoryId);
  assertSafeEntityId(runId, 'caretaking_run_id_invalid');
  return `${repositoryId}/runs/${runId}.json.gz`;
}

export function caretakingGoalRelpath(repositoryId: string, goalId: string, revision: number): string {
  assertSafeRepoId(repositoryId);
  assertSafeEntityId(goalId, 'caretaking_goal_id_invalid');
  if (!Number.isSafeInteger(revision) || revision < 1) return fail(400, 'caretaking_goal_revision_invalid');
  return `${repositoryId}/goals/${goalId}/r${revision}.json`;
}

function writeAll(fd: number, data: Buffer): void {
  for (let offset = 0; offset < data.length;) {
    offset += writeSync(fd, data, offset, data.length - offset);
  }
}

/**
 * Atomically writes an immutable payload file once:
 * 0o600 temp file -> writeAll -> fdatasyncSync -> close -> atomic renameSync (refuses overwriting existing target).
 */
function writeImmutableFile(target: string, data: Buffer): { bytes: number; sha256: string } {
  const sha256 = createHash('sha256').update(data).digest('hex');
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  if (existsSync(target)) return fail(409, 'caretaking_payload_exists');
  const temporary = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    writeAll(fd, data);
    fdatasyncSync(fd);
  } catch (error) {
    closeSync(fd);
    rmSync(temporary, { force: true });
    throw error;
  }
  closeSync(fd);
  try {
    if (existsSync(target)) {
      rmSync(temporary, { force: true });
      return fail(409, 'caretaking_payload_exists');
    }
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  return { bytes: data.length, sha256 };
}

/**
 * Reads a file with O_RDONLY | O_NOFOLLOW + fstatSync().isFile() + bounded size + sha256 verification.
 * Preserves transient filesystem errors (e.g. EMFILE/ENFILE/ENOMEM) instead of misreporting corruption.
 */
function readVerifiedFile(target: string, expectedSha256: string, maxRawBytes: number): Buffer {
  if (!sha256Pattern.test(expectedSha256)) return fail(409, 'caretaking_payload_corrupt');
  let fd: number;
  try {
    fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') {
      return fail(409, 'caretaking_payload_corrupt');
    }
    throw error;
  }
  let raw: Buffer;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxRawBytes) return fail(409, 'caretaking_payload_corrupt');
    raw = readFileSync(fd);
  } finally {
    closeSync(fd);
  }
  const actualSha = createHash('sha256').update(raw).digest('hex');
  if (!timingSafeEqual(Buffer.from(actualSha, 'hex'), Buffer.from(expectedSha256, 'hex'))) {
    return fail(409, 'caretaking_payload_corrupt');
  }
  return raw;
}

function removeFileBestEffort(target: string, pruneEmptyDirsUntil?: string): { removed: boolean; bytes: number } {
  let bytes = 0;
  let removed = false;
  try {
    const st = lstatSync(target);
    if (st.isFile()) bytes = st.size;
    rmSync(target, { force: true });
    removed = true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
  }
  if (pruneEmptyDirsUntil) {
    const stopRoot = resolve(pruneEmptyDirsUntil);
    let dir = dirname(target);
    while (dir.startsWith(stopRoot + sep)) {
      try {
        rmdirSync(dir);
      } catch {
        break;
      }
      dir = dirname(dir);
    }
  }
  return { removed, bytes };
}

/** Sanitizes and writes an immutable gzipped evaluation snapshot (`<repo>/runs/<run_id>.json.gz`). */
export function writeRunPayload(
  store: Store,
  repositoryId: string,
  runId: string,
  snapshot: CaretakingRunSnapshot,
  extraSecrets: Iterable<string> = [],
): { relpath: string; bytes: number; sha256: string; path: string; sanitized: CaretakingRunSnapshot } {
  const relpath = caretakingRunRelpath(repositoryId, runId);
  const target = resolveUnderRoot(store.caretakingDir, relpath);
  const sanitized = sanitizeCaretakingPayload(store, snapshot, extraSecrets);
  const gzipped = gzipSync(Buffer.from(JSON.stringify(sanitized), 'utf8'));
  const written = writeImmutableFile(target, gzipped);
  return { relpath, bytes: written.bytes, sha256: written.sha256, path: target, sanitized };
}

/** Reads and verifies an immutable gzipped evaluation snapshot (fail-closed 409 on tamper/corrupt/symlink). */
export function readRunPayload(
  store: Store,
  payloadRelpath: string,
  expectedSha256: string,
): CaretakingRunSnapshot {
  const target = resolveUnderRoot(store.caretakingDir, payloadRelpath);
  const raw = readVerifiedFile(target, expectedSha256, MAX_RUN_DECOMPRESSED_BYTES);
  try {
    const decompressed = gunzipSync(raw, { maxOutputLength: MAX_RUN_DECOMPRESSED_BYTES });
    const parsed = JSON.parse(decompressed.toString('utf8')) as Partial<CaretakingRunSnapshot>;
    if (
      !parsed
      || typeof parsed !== 'object'
      || Array.isArray(parsed)
      || parsed.schema !== CARETAKING_RUN_SCHEMA
      || !Array.isArray(parsed.dimensions)
      || !Array.isArray(parsed.findings)
      || !Array.isArray(parsed.goal_assessments)
    ) {
      return fail(409, 'caretaking_payload_corrupt');
    }
    return parsed as CaretakingRunSnapshot;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    return fail(409, 'caretaking_payload_corrupt');
  }
}

/** Sanitizes and writes a new immutable versioned goal definition file (`<repo>/goals/<goal_id>/r<rev>.json`). */
export function writeGoalDefinitionPayload(
  store: Store,
  repositoryId: string,
  goalId: string,
  revision: number,
  definition: CaretakingGoalDefinitionFile,
  extraSecrets: Iterable<string> = [],
): { relpath: string; bytes: number; sha256: string; path: string; sanitized: CaretakingGoalDefinitionFile } {
  const relpath = caretakingGoalRelpath(repositoryId, goalId, revision);
  const target = resolveUnderRoot(store.caretakingDir, relpath);
  const sanitized = sanitizeCaretakingPayload(store, definition, extraSecrets);
  const serialized = Buffer.from(JSON.stringify(sanitized, null, 2) + '\n', 'utf8');
  if (serialized.length > MAX_GOAL_DEF_BYTES) {
    return fail(400, 'caretaking_goal_payload_too_large');
  }
  const written = writeImmutableFile(target, serialized);
  return { relpath, bytes: written.bytes, sha256: written.sha256, path: target, sanitized };
}

/** Reads and verifies an immutable versioned goal definition file (fail-closed 409 on tamper/corrupt/symlink). */
export function readGoalDefinitionPayload(
  store: Store,
  payloadRelpath: string,
  expectedSha256: string,
): CaretakingGoalDefinitionFile {
  const target = resolveUnderRoot(store.caretakingDir, payloadRelpath);
  const raw = readVerifiedFile(target, expectedSha256, MAX_GOAL_DEF_BYTES);
  try {
    const parsed = JSON.parse(raw.toString('utf8')) as Partial<CaretakingGoalDefinitionFile>;
    if (
      !parsed
      || typeof parsed !== 'object'
      || Array.isArray(parsed)
      || parsed.schema !== CARETAKING_GOAL_DEF_SCHEMA
      || typeof parsed.id !== 'string'
      || typeof parsed.title !== 'string'
      || !Array.isArray(parsed.criteria)
      || !Array.isArray(parsed.pinned_links)
      || !Array.isArray(parsed.excluded_links)
    ) {
      return fail(409, 'caretaking_payload_corrupt');
    }
    return parsed as CaretakingGoalDefinitionFile;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    return fail(409, 'caretaking_payload_corrupt');
  }
}

// --------------------------------------------------------------------------- Row mappers

function mapSettingsRow(repositoryId: string, row: Row | undefined): CaretakingSettingsRow {
  if (!row) {
    return {
      repository_id: repositoryId,
      enabled: true,
      target_scores: defaultTargetScores(),
      schedule_id: null,
      goals_revision: 1,
      revision: 0,
      updated_by: null,
      updated_at: null,
    };
  }
  let parsedTargets: unknown = {};
  try { parsedTargets = JSON.parse(String(row.target_scores_json || '{}')); } catch { parsedTargets = {}; }
  return {
    repository_id: String(row.repository_id),
    enabled: Boolean(row.enabled),
    target_scores: normalizeTargetScores(parsedTargets),
    schedule_id: row.schedule_id == null ? null : String(row.schedule_id),
    goals_revision: Number(row.goals_revision ?? 1),
    revision: Number(row.revision ?? 1),
    updated_by: row.updated_by == null ? null : String(row.updated_by),
    updated_at: row.updated_at == null ? null : String(row.updated_at),
  };
}

export function mapRunRow(row: Row): CaretakingRunRow {
  let dimScores: Partial<Record<CaretakingDimensionKey, number | null>> | null = null;
  if (typeof row.dim_scores_json === 'string' && row.dim_scores_json) {
    try { dimScores = JSON.parse(row.dim_scores_json); } catch { dimScores = null; }
  }
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    task_id: row.task_id == null ? null : String(row.task_id),
    trigger_source: String(row.trigger_source) as CaretakingTriggerSource,
    status: String(row.status) as CaretakingRunStatus,
    skip_reason: row.skip_reason == null ? null : String(row.skip_reason),
    base_branch: row.base_branch == null ? null : String(row.base_branch),
    head_sha: row.head_sha == null ? null : String(row.head_sha),
    overall_score: row.overall_score == null ? null : Number(row.overall_score),
    dim_scores: dimScores,
    findings_open_count: Number(row.findings_open_count ?? 0),
    payload_path: row.payload_path == null ? null : String(row.payload_path),
    payload_sha256: row.payload_sha256 == null ? null : String(row.payload_sha256),
    payload_bytes: Number(row.payload_bytes ?? 0),
    created_by: row.created_by == null ? null : String(row.created_by),
    created_at: String(row.created_at),
    finished_at: row.finished_at == null ? null : String(row.finished_at),
  };
}

export function mapGoalRow(row: Row): CaretakingGoalRow {
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    kind: String(row.kind) as CaretakingGoalKind,
    dimension_key: row.dimension_key == null ? null : String(row.dimension_key) as CaretakingDimensionKey,
    status: String(row.status) as CaretakingGoalStatus,
    title: String(row.title),
    target_date: row.target_date == null ? null : String(row.target_date),
    progress_pct: row.progress_pct == null ? null : Number(row.progress_pct),
    health_state: row.health_state == null ? null : String(row.health_state) as CaretakingHealthState,
    latest_summary: row.latest_summary == null ? null : String(row.latest_summary),
    finding_fingerprint: row.finding_fingerprint == null ? null : String(row.finding_fingerprint),
    source_run_id: row.source_run_id == null ? null : String(row.source_run_id),
    last_evaluated_run_id: row.last_evaluated_run_id == null ? null : String(row.last_evaluated_run_id),
    payload_path: String(row.payload_path),
    payload_sha256: String(row.payload_sha256),
    payload_bytes: Number(row.payload_bytes ?? 0),
    revision: Number(row.revision ?? 1),
    created_by: row.created_by == null ? null : String(row.created_by),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function mapGoalSnapshotRow(row: Row): CaretakingGoalSnapshotRow {
  return {
    goal_id: String(row.goal_id),
    run_id: String(row.run_id),
    repository_id: String(row.repository_id),
    progress_pct: row.progress_pct == null ? null : Number(row.progress_pct),
    health_state: row.health_state == null ? null : String(row.health_state) as CaretakingHealthState,
    evaluated_at: String(row.evaluated_at),
  };
}

export function mapGoalLinkRow(row: Row): CaretakingGoalLinkRow {
  return {
    goal_id: String(row.goal_id),
    repository_id: String(row.repository_id),
    object_type: String(row.object_type) as CaretakingLinkObjectType,
    object_ref: String(row.object_ref),
    source: String(row.source) as CaretakingLinkSource,
    object_state: row.object_state == null ? null : String(row.object_state),
    object_title: row.object_title == null ? null : String(row.object_title),
    relation_note: row.relation_note == null ? null : String(row.relation_note),
    updated_at: String(row.updated_at),
  };
}

export function mapFindingStateRow(row: Row): CaretakingFindingStateRow {
  return {
    repository_id: String(row.repository_id),
    fingerprint: String(row.fingerprint),
    primary_ref: String(row.primary_ref),
    dimension_key: String(row.dimension_key) as CaretakingDimensionKey,
    state: String(row.state) as CaretakingFindingState,
    snoozed_until: row.snoozed_until == null ? null : String(row.snoozed_until),
    dismiss_reason: row.dismiss_reason == null ? null : String(row.dismiss_reason),
    goal_id: row.goal_id == null ? null : String(row.goal_id),
    first_run_id: row.first_run_id == null ? null : String(row.first_run_id),
    last_run_id: row.last_run_id == null ? null : String(row.last_run_id),
    updated_by: row.updated_by == null ? null : String(row.updated_by),
    updated_at: String(row.updated_at),
  };
}

// --------------------------------------------------------------------------- Settings

export function getCaretakingSettings(store: Store, repositoryId: string): CaretakingSettingsRow {
  const row = store.get('SELECT * FROM project_caretaking_settings WHERE repository_id=?', repositoryId);
  return mapSettingsRow(repositoryId, row);
}

export function bumpGoalsRevision(store: Store, repositoryId: string, actorId: string | null = null): number {
  const now = new Date().toISOString();
  const existing = store.get('SELECT goals_revision FROM project_caretaking_settings WHERE repository_id=?', repositoryId);
  if (!existing) {
    store.run(
      `INSERT INTO project_caretaking_settings(repository_id,enabled,target_scores_json,schedule_id,goals_revision,revision,updated_by,updated_at)
       VALUES(?,1,?,NULL,2,1,?,?)`,
      repositoryId,
      JSON.stringify(defaultTargetScores()),
      actorId,
      now,
    );
    return 2;
  }
  store.run(
    'UPDATE project_caretaking_settings SET goals_revision=goals_revision+1,updated_at=? WHERE repository_id=?',
    now,
    repositoryId,
  );
  return Number(store.get('SELECT goals_revision FROM project_caretaking_settings WHERE repository_id=?', repositoryId)?.goals_revision ?? 2);
}

export function saveCaretakingSettings(
  store: Store,
  repositoryId: string,
  actorId: string,
  input: {
    enabled?: boolean;
    target_scores?: Partial<Record<CaretakingDimensionKey, number>>;
    schedule_id?: string | null;
    expected_revision?: number;
  },
): CaretakingSettingsRow {
  const now = new Date().toISOString();
  return store.transaction(() => {
    const existingRow = store.get('SELECT * FROM project_caretaking_settings WHERE repository_id=?', repositoryId);
    const current = mapSettingsRow(repositoryId, existingRow);
    if (input.expected_revision !== undefined && input.expected_revision !== current.revision) {
      return fail(409, 'caretaking_settings_revision_conflict');
    }
    const nextEnabled = typeof input.enabled === 'boolean' ? input.enabled : current.enabled;
    const nextTargets = { ...current.target_scores };
    if (input.target_scores !== undefined) {
      if (!input.target_scores || typeof input.target_scores !== 'object' || Array.isArray(input.target_scores)) {
        return fail(400, 'caretaking_settings_invalid', 'target_scores');
      }
      for (const [key, val] of Object.entries(input.target_scores)) {
        if (!dimensionKeySet.has(key)) return fail(400, 'caretaking_settings_invalid', key);
        if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 0 || val > 100) {
          return fail(400, 'caretaking_settings_invalid', key);
        }
        nextTargets[key as CaretakingDimensionKey] = val;
      }
    }
    const nextScheduleId = input.schedule_id !== undefined
      ? (input.schedule_id === null || input.schedule_id === '' ? null : String(input.schedule_id))
      : current.schedule_id;
    const nextRevision = current.revision + 1;
    if (!existingRow) {
      store.run(
        `INSERT INTO project_caretaking_settings(repository_id,enabled,target_scores_json,schedule_id,goals_revision,revision,updated_by,updated_at)
         VALUES(?,?,?,?,1,?,?,?)`,
        repositoryId,
        nextEnabled ? 1 : 0,
        JSON.stringify(nextTargets),
        nextScheduleId,
        nextRevision,
        actorId,
        now,
      );
    } else {
      const updated = store.run(
        `UPDATE project_caretaking_settings
         SET enabled=?,target_scores_json=?,schedule_id=?,revision=?,updated_by=?,updated_at=?
         WHERE repository_id=? AND revision=?`,
        nextEnabled ? 1 : 0,
        JSON.stringify(nextTargets),
        nextScheduleId,
        nextRevision,
        actorId,
        now,
        repositoryId,
        current.revision,
      );
      if (!updated.changes) return fail(409, 'caretaking_settings_revision_conflict');
    }
    store.audit(actorId, 'caretaking.settings.updated', repositoryId, repositoryId);
    return getCaretakingSettings(store, repositoryId);
  });
}

// --------------------------------------------------------------------------- Runs

export function getActiveCaretakingRun(store: Store, repositoryId: string): CaretakingRunRow | null {
  const row = store.get(
    `SELECT * FROM project_caretaking_runs
     WHERE repository_id=? AND status IN ('queued','running')
     ORDER BY created_at DESC, id DESC LIMIT 1`,
    repositoryId,
  );
  return row ? mapRunRow(row) : null;
}

export function getCaretakingRunByTask(store: Store, taskId: string): CaretakingRunRow | null {
  const row = store.get('SELECT * FROM project_caretaking_runs WHERE task_id=? ORDER BY created_at DESC, id DESC LIMIT 1', taskId);
  return row ? mapRunRow(row) : null;
}

export function getCaretakingRun(store: Store, repositoryId: string, runId: string): CaretakingRunRow | null {
  if (!safeEntityIdPattern.test(runId)) return null;
  const row = store.get('SELECT * FROM project_caretaking_runs WHERE id=? AND repository_id=?', runId, repositoryId);
  return row ? mapRunRow(row) : null;
}

export function getLatestSucceededRun(store: Store, repositoryId: string): CaretakingRunRow | null {
  const row = store.get(
    `SELECT * FROM project_caretaking_runs
     WHERE repository_id=? AND status='succeeded'
     ORDER BY created_at DESC, id DESC LIMIT 1`,
    repositoryId,
  );
  return row ? mapRunRow(row) : null;
}

export function listCaretakingRuns(
  store: Store,
  repositoryId: string,
  options: { limit?: number; offset?: number; status?: CaretakingRunStatus } = {},
): { runs: CaretakingRunRow[]; total: number; offset: number; limit: number; has_more: boolean } {
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 20)));
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const where = ['repository_id=?'];
  const args: (string | number)[] = [repositoryId];
  if (options.status) {
    where.push('status=?');
    args.push(options.status);
  }
  const clause = where.join(' AND ');
  const total = Number(store.get(`SELECT count(*) AS n FROM project_caretaking_runs WHERE ${clause}`, ...args)?.n ?? 0);
  const rows = store.all(
    `SELECT * FROM project_caretaking_runs WHERE ${clause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    ...args,
    limit,
    offset,
  );
  const runs = rows.map(mapRunRow);
  return { runs, total, offset, limit, has_more: offset + runs.length < total };
}

export function ensureRunForTask(
  store: Store,
  repositoryId: string,
  taskId: string,
  options: {
    triggerSource?: CaretakingTriggerSource;
    createdBy?: string | null;
    status?: 'queued' | 'running';
    baseBranch?: string | null;
    headSha?: string | null;
  } = {},
): CaretakingRunRow {
  const existing = getCaretakingRunByTask(store, taskId);
  const now = new Date().toISOString();
  if (existing) {
    if (options.status || options.baseBranch !== undefined || options.headSha !== undefined) {
      store.run(
        `UPDATE project_caretaking_runs
         SET status=COALESCE(?,status), base_branch=COALESCE(?,base_branch), head_sha=COALESCE(?,head_sha)
         WHERE id=?`,
        options.status ?? null,
        options.baseBranch ?? null,
        options.headSha ?? null,
        existing.id,
      );
      return getCaretakingRun(store, repositoryId, existing.id)!;
    }
    return existing;
  }
  const id = `cr_${randomId()}`;
  store.run(
    `INSERT INTO project_caretaking_runs(
      id,repository_id,task_id,trigger_source,status,base_branch,head_sha,created_by,created_at
    ) VALUES(?,?,?,?,?,?,?,?,?)`,
    id,
    repositoryId,
    taskId,
    options.triggerSource ?? 'manual',
    options.status ?? 'queued',
    options.baseBranch ?? null,
    options.headSha ?? null,
    options.createdBy ?? null,
    now,
  );
  return getCaretakingRun(store, repositoryId, id)!;
}

export function markCaretakingRunEnded(
  store: Store,
  taskId: string,
  status: 'failed' | 'skipped',
  reason: string | null = null,
): void {
  const row = getCaretakingRunByTask(store, taskId);
  if (!row || !['queued', 'running'].includes(row.status)) return;
  const now = new Date().toISOString();
  store.run(
    'UPDATE project_caretaking_runs SET status=?,skip_reason=?,finished_at=? WHERE id=?',
    status,
    reason ? reason.slice(0, 500) : null,
    now,
    row.id,
  );
}

/**
 * Atomically writes the immutable gzipped snapshot JSON to disk, then commits the run index, goal progress snapshots,
 * agent-detected goal links (respecting manual/agent_created/excluded links), and finding states in one SQLite transaction.
 */
export function commitCaretakingRunSucceeded(
  store: Store,
  repositoryId: string,
  runId: string,
  snapshot: CaretakingRunSnapshot,
  options: {
    extraSecrets?: Iterable<string>;
    goalExcludedLinks?: Record<string, readonly { object_type: string; object_ref: string }[]>;
    nowMs?: number;
  } = {},
): { run: CaretakingRunRow; snapshot: CaretakingRunSnapshot } {
  const written = writeRunPayload(store, repositoryId, runId, snapshot, options.extraSecrets ?? []);
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = snapshot.evaluated_at || new Date(nowMs).toISOString();
  const dimScores: Record<string, number | null> = {};
  for (const dim of written.sanitized.dimensions) dimScores[dim.key] = dim.score;

  try {
    const run = store.transaction(() => {
      const existingFindings = new Map<string, CaretakingFindingStateRow>();
      for (const row of store.all('SELECT * FROM project_caretaking_findings WHERE repository_id=?', repositoryId)) {
        const mapped = mapFindingStateRow(row);
        existingFindings.set(mapped.fingerprint, mapped);
      }

      const reportedFingerprints = new Set<string>();
      let openFindingsCount = 0;

      for (const finding of written.sanitized.findings) {
        reportedFingerprints.add(finding.fingerprint);
        const existing = existingFindings.get(finding.fingerprint);
        const normalizedRef = normalizePrimaryRef(finding.primary_ref);
        let nextState: CaretakingFindingState = 'open';
        let nextSnoozedUntil: string | null = null;
        let nextDismissReason: string | null = null;
        let nextGoalId: string | null = null;

        if (existing) {
          nextGoalId = existing.goal_id;
          if (existing.state === 'adopted') {
            nextState = 'adopted';
          } else if (isFindingSuppressed(existing, nowMs)) {
            if (finding.escalated) {
              nextState = 'open';
              nextSnoozedUntil = null;
              nextDismissReason = null;
            } else {
              nextState = existing.state;
              nextSnoozedUntil = existing.snoozed_until;
              nextDismissReason = existing.dismiss_reason;
            }
          } else {
            nextState = 'open';
            nextSnoozedUntil = null;
            nextDismissReason = null;
          }
          store.run(
            `UPDATE project_caretaking_findings
             SET primary_ref=?,dimension_key=?,state=?,snoozed_until=?,dismiss_reason=?,goal_id=?,last_run_id=?,updated_at=?
             WHERE repository_id=? AND fingerprint=?`,
            normalizedRef,
            finding.dimension,
            nextState,
            nextSnoozedUntil,
            nextDismissReason,
            nextGoalId,
            runId,
            nowIso,
            repositoryId,
            finding.fingerprint,
          );
        } else {
          store.run(
            `INSERT INTO project_caretaking_findings(
              repository_id,fingerprint,primary_ref,dimension_key,state,snoozed_until,dismiss_reason,goal_id,first_run_id,last_run_id,updated_by,updated_at
            ) VALUES(?,?,?,?,'open',NULL,NULL,NULL,?,?,'system',?)`,
            repositoryId,
            finding.fingerprint,
            normalizedRef,
            finding.dimension,
            runId,
            runId,
            nowIso,
          );
        }
        if (nextState === 'open') openFindingsCount++;
      }

      // Previously open findings no longer reported in this run are marked resolved.
      for (const existing of existingFindings.values()) {
        if (existing.state === 'open' && !reportedFingerprints.has(existing.fingerprint)) {
          store.run(
            `UPDATE project_caretaking_findings SET state='resolved',updated_at=? WHERE repository_id=? AND fingerprint=?`,
            nowIso,
            repositoryId,
            existing.fingerprint,
          );
        }
      }

      store.run(
        `UPDATE project_caretaking_runs
         SET status='succeeded',skip_reason=NULL,base_branch=?,head_sha=?,overall_score=?,dim_scores_json=?,
             findings_open_count=?,payload_path=?,payload_sha256=?,payload_bytes=?,finished_at=?
         WHERE id=? AND repository_id=?`,
        written.sanitized.base_branch,
        written.sanitized.head_sha,
        written.sanitized.overall_score,
        JSON.stringify(dimScores),
        openFindingsCount,
        written.relpath,
        written.sha256,
        written.bytes,
        nowIso,
        runId,
        repositoryId,
      );

      for (const assessment of written.sanitized.goal_assessments) {
        const goalRow = store.get(
          'SELECT id FROM project_caretaking_goals WHERE id=? AND repository_id=?',
          assessment.goal_id,
          repositoryId,
        );
        if (!goalRow) continue;

        store.run(
          `UPDATE project_caretaking_goals
           SET progress_pct=?,health_state=?,latest_summary=?,last_evaluated_run_id=?
           WHERE id=? AND repository_id=?`,
          assessment.progress_pct,
          assessment.health_state,
          assessment.summary.slice(0, 240),
          runId,
          assessment.goal_id,
          repositoryId,
        );
        store.run(
          `INSERT INTO project_caretaking_goal_snapshots(goal_id,run_id,repository_id,progress_pct,health_state,evaluated_at)
           VALUES(?,?,?,?,?,?)
           ON CONFLICT(goal_id,run_id) DO UPDATE SET
             progress_pct=excluded.progress_pct,health_state=excluded.health_state,evaluated_at=excluded.evaluated_at`,
          assessment.goal_id,
          runId,
          repositoryId,
          assessment.progress_pct,
          assessment.health_state,
          nowIso,
        );

        // Sync agent_detected links while preserving manual/agent_created links and strictly honoring excluded_links.
        const excludedSet = new Set(
          (options.goalExcludedLinks?.[assessment.goal_id] ?? []).map(link => {
            const canonical = canonicalizeCaretakingObjectRef(link.object_type, link.object_ref) ?? String(link.object_ref);
            return `${link.object_type}:${canonical}`;
          }),
        );
        const keepRefs = new Set<string>();
        for (const link of assessment.detected_links) {
          const objectRef = String(link.object_number);
          const pairKey = `${link.object_type}:${objectRef}`;
          if (excludedSet.has(pairKey)) continue;
          keepRefs.add(pairKey);
          const existingLink = store.get(
            'SELECT source FROM project_caretaking_goal_links WHERE goal_id=? AND object_type=? AND object_ref=?',
            assessment.goal_id,
            link.object_type,
            objectRef,
          );
          if (existingLink && existingLink.source !== 'agent_detected') {
            // Preserve manual / agent_created provenance; only refresh state/title when supplied.
            store.run(
              `UPDATE project_caretaking_goal_links
               SET object_state=COALESCE(?,object_state), object_title=COALESCE(?,object_title), updated_at=?
               WHERE goal_id=? AND object_type=? AND object_ref=?`,
              link.state ?? null,
              link.title ?? null,
              nowIso,
              assessment.goal_id,
              link.object_type,
              objectRef,
            );
          } else {
            store.run(
              `INSERT INTO project_caretaking_goal_links(
                goal_id,repository_id,object_type,object_ref,source,object_state,object_title,relation_note,updated_at
              ) VALUES(?,?,?,?,'agent_detected',?,?,?,?)
              ON CONFLICT(goal_id,object_type,object_ref) DO UPDATE SET
                object_state=COALESCE(excluded.object_state, project_caretaking_goal_links.object_state),
                object_title=COALESCE(excluded.object_title, project_caretaking_goal_links.object_title),
                relation_note=excluded.relation_note,
                updated_at=excluded.updated_at`,
              assessment.goal_id,
              repositoryId,
              link.object_type,
              objectRef,
              link.state ?? null,
              link.title ?? null,
              link.relation.slice(0, 500),
              nowIso,
            );
          }
        }
        // Remove stale agent_detected links no longer detected in this run.
        const currentDetected = store.all(
          `SELECT object_type,object_ref FROM project_caretaking_goal_links
           WHERE goal_id=? AND source='agent_detected'`,
          assessment.goal_id,
        );
        for (const row of currentDetected) {
          const pairKey = `${String(row.object_type)}:${String(row.object_ref)}`;
          if (!keepRefs.has(pairKey)) {
            store.run(
              `DELETE FROM project_caretaking_goal_links
               WHERE goal_id=? AND object_type=? AND object_ref=? AND source='agent_detected'`,
              assessment.goal_id,
              row.object_type,
              row.object_ref,
            );
          }
        }
      }

      return getCaretakingRun(store, repositoryId, runId)!;
    });
    return { run, snapshot: written.sanitized };
  } catch (error) {
    try { removeFileBestEffort(written.path, store.caretakingDir); } catch { /* leave for orphan sweep */ }
    throw error;
  }
}

// --------------------------------------------------------------------------- Goals CRUD (immutable versioned JSON)

function validateTargetDate(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || !datePattern.test(value.trim())) {
    return fail(400, 'caretaking_goal_invalid', 'target_date must be YYYY-MM-DD');
  }
  return value.trim();
}

function normalizeCriteria(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return fail(400, 'caretaking_goal_invalid', 'criteria');
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') return fail(400, 'caretaking_goal_invalid', 'criteria');
    const trimmed = item.trim();
    if (trimmed) out.push(trimmed.slice(0, 500));
  }
  return out;
}

export interface CreateGoalInput {
  kind: CaretakingGoalKind;
  title: string;
  description?: string;
  criteria?: string[];
  target_date?: string | null;
  dimension_key?: CaretakingDimensionKey | null;
  finding_fingerprint?: string | null;
  source_run_id?: string | null;
  source_evidence?: CaretakingEvidence[];
  pinned_links?: { object_type: CaretakingLinkObjectType; object_ref: string; relation_note?: string | null }[];
}

export function createCaretakingGoal(
  store: Store,
  repositoryId: string,
  actorId: string,
  input: CreateGoalInput,
): { goal: CaretakingGoalRow; definition: CaretakingGoalDefinitionFile; created: boolean } {
  assertSafeRepoId(repositoryId);
  if (!goalKindSet.has(input.kind)) return fail(400, 'caretaking_goal_invalid', 'kind');
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (!title || title.length > 240) return fail(400, 'caretaking_goal_invalid', 'title');
  const description = typeof input.description === 'string' ? input.description.trim().slice(0, 8000) : '';
  const criteria = normalizeCriteria(input.criteria);
  const targetDate = validateTargetDate(input.target_date);
  const dimensionKey = input.dimension_key ?? null;
  if (dimensionKey !== null && !dimensionKeySet.has(dimensionKey)) {
    return fail(400, 'caretaking_goal_invalid', 'dimension_key');
  }
  const fingerprint = typeof input.finding_fingerprint === 'string' && input.finding_fingerprint.trim()
    ? input.finding_fingerprint.trim().slice(0, 180)
    : null;
  const sourceRunId = typeof input.source_run_id === 'string' && input.source_run_id.trim()
    ? input.source_run_id.trim().slice(0, 120)
    : null;

  // Idempotent adoption: if an active or paused goal already owns this finding_fingerprint, return it directly.
  if (fingerprint) {
    const existingRow = store.get(
      `SELECT * FROM project_caretaking_goals
       WHERE repository_id=? AND finding_fingerprint=? AND status IN ('active','paused')`,
      repositoryId,
      fingerprint,
    );
    if (existingRow) {
      const goal = mapGoalRow(existingRow);
      const definition = readGoalDefinitionPayload(store, goal.payload_path, goal.payload_sha256);
      return { goal, definition, created: false };
    }
  }

  const now = new Date().toISOString();
  const id = `gl_${randomId()}`;
  const pinnedLinks: CaretakingGoalPinnedLink[] = [];
  if (Array.isArray(input.pinned_links)) {
    const seenPinned = new Set<string>();
    for (const link of input.pinned_links) {
      if (!linkObjectTypeSet.has(link.object_type)) return fail(400, 'caretaking_goal_link_invalid', 'object_type');
      const ref = normalizeCaretakingObjectRef(link.object_type, link.object_ref);
      const pairKey = `${link.object_type}:${ref}`;
      if (seenPinned.has(pairKey)) continue;
      seenPinned.add(pairKey);
      const num = /^\d+$/.test(ref) ? Number(ref) : undefined;
      pinnedLinks.push({
        object_type: link.object_type,
        ...(num !== undefined ? { object_number: num } : {}),
        object_ref: ref,
        added_by: actorId,
        added_at: now,
        ...(link.relation_note ? { relation_note: String(link.relation_note).trim().slice(0, 500) } : {}),
      });
    }
  }

  const definition: CaretakingGoalDefinitionFile = {
    schema: CARETAKING_GOAL_DEF_SCHEMA,
    id,
    repository_id: repositoryId,
    revision: 1,
    kind: input.kind,
    dimension_key: dimensionKey,
    title,
    description,
    criteria,
    target_date: targetDate,
    finding_fingerprint: fingerprint,
    source_run_id: sourceRunId,
    source_evidence: Array.isArray(input.source_evidence) ? input.source_evidence : [],
    pinned_links: pinnedLinks,
    excluded_links: [],
    created_by: actorId,
    created_at: now,
    updated_by: actorId,
    updated_at: now,
  };

  // Write-once immutable file BEFORE committing SQLite pointer.
  const written = writeGoalDefinitionPayload(store, repositoryId, id, 1, definition);
  try {
    const result = store.transaction(() => {
      if (fingerprint) {
        const raced = store.get(
          `SELECT * FROM project_caretaking_goals
           WHERE repository_id=? AND finding_fingerprint=? AND status IN ('active','paused')`,
          repositoryId,
          fingerprint,
        );
        if (raced) {
          store.afterCommit(() => {
            try { removeFileBestEffort(written.path, store.caretakingDir); } catch { /* ignore */ }
          });
          const goal = mapGoalRow(raced);
          return { goal, definition: readGoalDefinitionPayload(store, goal.payload_path, goal.payload_sha256), created: false };
        }
      }
      store.run(
        `INSERT INTO project_caretaking_goals(
          id,repository_id,kind,dimension_key,status,title,target_date,progress_pct,health_state,latest_summary,
          finding_fingerprint,source_run_id,last_evaluated_run_id,payload_path,payload_sha256,payload_bytes,revision,
          created_by,created_at,updated_at
        ) VALUES(?,?,?,?,'active',?,?,NULL,NULL,NULL,?,?,NULL,?,?,?,1,?,?,?)`,
        id,
        repositoryId,
        input.kind,
        dimensionKey,
        title,
        targetDate,
        fingerprint,
        sourceRunId,
        written.relpath,
        written.sha256,
        written.bytes,
        actorId,
        now,
        now,
      );
      for (const link of pinnedLinks) {
        store.run(
          `INSERT INTO project_caretaking_goal_links(
            goal_id,repository_id,object_type,object_ref,source,object_state,object_title,relation_note,updated_at
          ) VALUES(?,?,?,?,'manual',NULL,NULL,?,?)`,
          id,
          repositoryId,
          link.object_type,
          link.object_ref,
          link.relation_note ?? null,
          now,
        );
      }
      if (fingerprint) {
        const finding = store.get(
          'SELECT 1 FROM project_caretaking_findings WHERE repository_id=? AND fingerprint=?',
          repositoryId,
          fingerprint,
        );
        if (finding) {
          store.run(
            `UPDATE project_caretaking_findings
             SET state='adopted',goal_id=?,snoozed_until=NULL,dismiss_reason=NULL,updated_by=?,updated_at=?
             WHERE repository_id=? AND fingerprint=?`,
            id,
            actorId,
            now,
            repositoryId,
            fingerprint,
          );
        } else if (dimensionKey) {
          const primaryRef = normalizePrimaryRef(
            written.sanitized.source_evidence[0]?.ref || `repo:${dimensionKey}`,
          );
          store.run(
            `INSERT INTO project_caretaking_findings(
              repository_id,fingerprint,primary_ref,dimension_key,state,snoozed_until,dismiss_reason,goal_id,first_run_id,last_run_id,updated_by,updated_at
            ) VALUES(?,?,?,?,'adopted',NULL,NULL,?,?,?,?,?)`,
            repositoryId,
            fingerprint,
            primaryRef,
            dimensionKey,
            id,
            sourceRunId,
            sourceRunId,
            actorId,
            now,
          );
        }
      }
      bumpGoalsRevision(store, repositoryId, actorId);
      store.audit(actorId, 'caretaking.goal.created', id, repositoryId);
      const createdRow = store.get('SELECT * FROM project_caretaking_goals WHERE id=?', id)!;
      return { goal: mapGoalRow(createdRow), definition: written.sanitized, created: true };
    });
    return result;
  } catch (error) {
    try { removeFileBestEffort(written.path, store.caretakingDir); } catch { /* orphan sweep cleans it */ }
    throw error;
  }
}

export function getCaretakingGoal(store: Store, repositoryId: string, goalId: string): CaretakingGoalRow | null {
  if (!safeEntityIdPattern.test(goalId)) return null;
  const row = store.get('SELECT * FROM project_caretaking_goals WHERE id=? AND repository_id=?', goalId, repositoryId);
  return row ? mapGoalRow(row) : null;
}

export function listCaretakingGoals(
  store: Store,
  repositoryId: string,
  filter: { status?: CaretakingGoalStatus | 'all'; kind?: CaretakingGoalKind } = {},
): CaretakingGoalRow[] {
  const where = ['repository_id=?'];
  const args: string[] = [repositoryId];
  if (filter.status && filter.status !== 'all') {
    where.push('status=?');
    args.push(filter.status);
  }
  if (filter.kind) {
    where.push('kind=?');
    args.push(filter.kind);
  }
  return store.all(
    `SELECT * FROM project_caretaking_goals WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC`,
    ...args,
  ).map(mapGoalRow);
}

export function listGoalLinks(store: Store, repositoryId: string, goalId?: string): CaretakingGoalLinkRow[] {
  if (goalId) {
    return store.all(
      'SELECT * FROM project_caretaking_goal_links WHERE repository_id=? AND goal_id=? ORDER BY updated_at DESC, object_type, object_ref',
      repositoryId,
      goalId,
    ).map(mapGoalLinkRow);
  }
  return store.all(
    'SELECT * FROM project_caretaking_goal_links WHERE repository_id=? ORDER BY updated_at DESC, goal_id, object_type, object_ref',
    repositoryId,
  ).map(mapGoalLinkRow);
}

export function listGoalSnapshots(store: Store, goalId: string, limit = 24): CaretakingGoalSnapshotRow[] {
  return store.all(
    'SELECT * FROM project_caretaking_goal_snapshots WHERE goal_id=? ORDER BY evaluated_at DESC LIMIT ?',
    goalId,
    Math.max(1, Math.min(100, limit)),
  ).map(mapGoalSnapshotRow);
}

export interface UpdateGoalDefinitionPatch {
  title?: string;
  description?: string;
  criteria?: string[];
  target_date?: string | null;
  dimension_key?: CaretakingDimensionKey | null;
  pinned_links?: CaretakingGoalPinnedLink[];
  excluded_links?: CaretakingGoalExcludedLink[];
  expected_revision?: number;
}

/**
 * Updates a goal definition by writing a brand-new immutable `r<rev+1>.json` file FIRST, then atomically switching
 * the SQLite pointer under optimistic locking (`WHERE revision=?`), and removing the old file only after commit.
 */
export function updateCaretakingGoalDefinition(
  store: Store,
  repositoryId: string,
  goalId: string,
  actorId: string,
  patch: UpdateGoalDefinitionPatch,
): { goal: CaretakingGoalRow; definition: CaretakingGoalDefinitionFile } {
  const existing = getCaretakingGoal(store, repositoryId, goalId);
  if (!existing) return fail(404, 'caretaking_goal_not_found');
  if (patch.expected_revision !== undefined && patch.expected_revision !== existing.revision) {
    return fail(409, 'caretaking_goal_revision_conflict');
  }
  const currentDef = readGoalDefinitionPayload(store, existing.payload_path, existing.payload_sha256);

  const nextTitle = patch.title !== undefined ? String(patch.title).trim() : currentDef.title;
  if (!nextTitle || nextTitle.length > 240) return fail(400, 'caretaking_goal_invalid', 'title');
  const nextDescription = patch.description !== undefined ? String(patch.description).trim().slice(0, 8000) : currentDef.description;
  const nextCriteria = patch.criteria !== undefined ? normalizeCriteria(patch.criteria) : currentDef.criteria;
  const nextTargetDate = patch.target_date !== undefined ? validateTargetDate(patch.target_date) : currentDef.target_date;
  const nextDimKey = patch.dimension_key !== undefined ? patch.dimension_key : currentDef.dimension_key;
  if (nextDimKey !== null && !dimensionKeySet.has(nextDimKey)) {
    return fail(400, 'caretaking_goal_invalid', 'dimension_key');
  }

  const nextRevision = existing.revision + 1;
  const now = new Date().toISOString();
  const nextDef: CaretakingGoalDefinitionFile = {
    ...currentDef,
    revision: nextRevision,
    title: nextTitle,
    description: nextDescription,
    criteria: nextCriteria,
    target_date: nextTargetDate,
    dimension_key: nextDimKey,
    pinned_links: patch.pinned_links ?? currentDef.pinned_links,
    excluded_links: patch.excluded_links ?? currentDef.excluded_links,
    updated_by: actorId,
    updated_at: now,
  };

  const written = writeGoalDefinitionPayload(store, repositoryId, goalId, nextRevision, nextDef);
  const oldPath = resolveUnderRoot(store.caretakingDir, existing.payload_path);

  try {
    const goal = store.transaction(() => {
      const updated = store.run(
        `UPDATE project_caretaking_goals
         SET title=?,target_date=?,dimension_key=?,payload_path=?,payload_sha256=?,payload_bytes=?,revision=?,updated_at=?
         WHERE id=? AND repository_id=? AND revision=?`,
        nextTitle,
        nextTargetDate,
        nextDimKey,
        written.relpath,
        written.sha256,
        written.bytes,
        nextRevision,
        now,
        goalId,
        repositoryId,
        existing.revision,
      );
      if (!updated.changes) return fail(409, 'caretaking_goal_revision_conflict');
      bumpGoalsRevision(store, repositoryId, actorId);
      store.audit(actorId, 'caretaking.goal.updated', goalId, repositoryId);
      store.afterCommit(() => {
        try { removeFileBestEffort(oldPath); } catch (error) {
          console.error(`[caretaking] removing superseded goal definition ${existing.payload_path} failed:`, error);
        }
      });
      return getCaretakingGoal(store, repositoryId, goalId)!;
    });
    return { goal, definition: written.sanitized };
  } catch (error) {
    try { removeFileBestEffort(written.path); } catch { /* orphan sweep cleans it */ }
    throw error;
  }
}

/** Updates ONLY SQLite status (active | paused | achieved | archived) without rewriting the immutable JSON file. */
export function updateCaretakingGoalStatus(
  store: Store,
  repositoryId: string,
  goalId: string,
  actorId: string,
  status: CaretakingGoalStatus,
  expectedRevision?: number,
): CaretakingGoalRow {
  if (!goalStatusSet.has(status)) return fail(400, 'caretaking_goal_status_invalid');
  const now = new Date().toISOString();
  try {
    return store.transaction(() => {
      const existing = getCaretakingGoal(store, repositoryId, goalId);
      if (!existing) return fail(404, 'caretaking_goal_not_found');
      if (expectedRevision !== undefined && expectedRevision !== existing.revision) {
        return fail(409, 'caretaking_goal_revision_conflict');
      }
      store.run(
        'UPDATE project_caretaking_goals SET status=?,updated_at=? WHERE id=? AND repository_id=?',
        status,
        now,
        goalId,
        repositoryId,
      );
      if (existing.finding_fingerprint) {
        if (status === 'achieved') {
          store.run(
            `UPDATE project_caretaking_findings SET state='resolved',updated_by=?,updated_at=?
             WHERE repository_id=? AND fingerprint=? AND goal_id=?`,
            actorId,
            now,
            repositoryId,
            existing.finding_fingerprint,
            goalId,
          );
        } else if (status === 'active' || status === 'paused') {
          store.run(
            `UPDATE project_caretaking_findings SET state='adopted',goal_id=?,updated_by=?,updated_at=?
             WHERE repository_id=? AND fingerprint=?`,
            goalId,
            actorId,
            now,
            repositoryId,
            existing.finding_fingerprint,
          );
        }
      }
      bumpGoalsRevision(store, repositoryId, actorId);
      store.audit(actorId, 'caretaking.goal.status_changed', `${goalId}:${status}`, repositoryId);
      return getCaretakingGoal(store, repositoryId, goalId)!;
    });
  } catch (error) {
    if (String((error as Error)?.message || '').includes('UNIQUE constraint failed')) {
      return fail(409, 'caretaking_finding_goal_conflict');
    }
    throw error;
  }
}

/** Pins/links or excludes an external object (Issue / PR / Task) on a goal, persisting into versioned JSON & SQLite index. */
export function normalizeCaretakingObjectRef(
  objectType: CaretakingLinkObjectType,
  rawRef: unknown,
  rawNumber?: unknown,
): string {
  if (!linkObjectTypeSet.has(objectType)) return fail(400, 'caretaking_goal_link_invalid', 'object_type');
  const canonical = canonicalizeCaretakingObjectRef(objectType, rawRef, rawNumber);
  if (!canonical) {
    return fail(400, 'caretaking_goal_link_invalid', rawNumber !== undefined && rawNumber !== null ? 'object_number' : 'object_ref');
  }
  return canonical;
}

export function mutateCaretakingGoalLink(
  store: Store,
  repositoryId: string,
  goalId: string,
  actorId: string,
  input: {
    action: 'pin' | 'link' | 'exclude' | 'remove';
    object_type: CaretakingLinkObjectType;
    object_ref: string;
    source?: CaretakingLinkSource;
    object_state?: string | null;
    object_title?: string | null;
    relation_note?: string | null;
    expected_revision?: number;
  },
): { goal: CaretakingGoalRow; definition: CaretakingGoalDefinitionFile; links: CaretakingGoalLinkRow[] } {
  if (!linkObjectTypeSet.has(input.object_type)) return fail(400, 'caretaking_goal_link_invalid', 'object_type');
  const ref = normalizeCaretakingObjectRef(input.object_type, input.object_ref);
  const source: CaretakingLinkSource = input.source && linkSourceSet.has(input.source) ? input.source : 'manual';

  const existing = getCaretakingGoal(store, repositoryId, goalId);
  if (!existing) return fail(404, 'caretaking_goal_not_found');
  if (input.expected_revision !== undefined && input.expected_revision !== existing.revision) {
    return fail(409, 'caretaking_goal_revision_conflict');
  }
  const currentDef = readGoalDefinitionPayload(store, existing.payload_path, existing.payload_sha256);
  const now = new Date().toISOString();
  const num = /^\d+$/.test(ref) ? Number(ref) : undefined;
  const sameLink = (item: { object_type: string; object_ref?: string; object_number?: number }) => {
    if (item.object_type !== input.object_type) return false;
    const itemCanonical = canonicalizeCaretakingObjectRef(item.object_type, item.object_ref, item.object_number)
      ?? String(item.object_ref ?? item.object_number ?? '');
    return itemCanonical === ref;
  };

  let pinned = currentDef.pinned_links.filter(item => !sameLink(item));
  let excluded = currentDef.excluded_links.filter(item => !sameLink(item));

  if (input.action === 'pin' || input.action === 'link') {
    pinned = [
      ...pinned,
      {
        object_type: input.object_type,
        ...(num !== undefined ? { object_number: num } : {}),
        object_ref: ref,
        added_by: actorId,
        added_at: now,
        ...(input.relation_note ? { relation_note: String(input.relation_note).trim().slice(0, 500) } : {}),
      },
    ];
  } else if (input.action === 'exclude') {
    excluded = [
      ...excluded,
      {
        object_type: input.object_type,
        ...(num !== undefined ? { object_number: num } : {}),
        object_ref: ref,
        excluded_by: actorId,
        excluded_at: now,
      },
    ];
  }

  const nextRevision = existing.revision + 1;
  const nextDef: CaretakingGoalDefinitionFile = {
    ...currentDef,
    revision: nextRevision,
    pinned_links: pinned,
    excluded_links: excluded,
    updated_by: actorId,
    updated_at: now,
  };

  const written = writeGoalDefinitionPayload(store, repositoryId, goalId, nextRevision, nextDef);
  const oldPath = resolveUnderRoot(store.caretakingDir, existing.payload_path);
  try {
    const goal = store.transaction(() => {
      const updated = store.run(
        `UPDATE project_caretaking_goals
         SET payload_path=?,payload_sha256=?,payload_bytes=?,revision=?,updated_at=?
         WHERE id=? AND repository_id=? AND revision=?`,
        written.relpath,
        written.sha256,
        written.bytes,
        nextRevision,
        now,
        goalId,
        repositoryId,
        existing.revision,
      );
      if (!updated.changes) return fail(409, 'caretaking_goal_revision_conflict');

      if (input.action === 'pin' || input.action === 'link') {
        store.run(
          `INSERT INTO project_caretaking_goal_links(
            goal_id,repository_id,object_type,object_ref,source,object_state,object_title,relation_note,updated_at
          ) VALUES(?,?,?,?,?,?,?,?,?)
          ON CONFLICT(goal_id,object_type,object_ref) DO UPDATE SET
            source=excluded.source,
            object_state=COALESCE(excluded.object_state, project_caretaking_goal_links.object_state),
            object_title=COALESCE(excluded.object_title, project_caretaking_goal_links.object_title),
            relation_note=COALESCE(excluded.relation_note, project_caretaking_goal_links.relation_note),
            updated_at=excluded.updated_at`,
          goalId,
          repositoryId,
          input.object_type,
          ref,
          source,
          input.object_state ?? null,
          input.object_title ?? null,
          input.relation_note ? String(input.relation_note).trim().slice(0, 500) : null,
          now,
        );
      } else {
        store.run(
          'DELETE FROM project_caretaking_goal_links WHERE goal_id=? AND object_type=? AND object_ref=?',
          goalId,
          input.object_type,
          ref,
        );
      }

      bumpGoalsRevision(store, repositoryId, actorId);
      store.audit(actorId, `caretaking.goal.link_${input.action}`, `${goalId}:${input.object_type}:${ref}`, repositoryId);
      store.afterCommit(() => {
        try { removeFileBestEffort(oldPath); } catch { /* orphan sweep cleans it */ }
      });
      return getCaretakingGoal(store, repositoryId, goalId)!;
    });
    return { goal, definition: written.sanitized, links: listGoalLinks(store, repositoryId, goalId) };
  } catch (error) {
    try { removeFileBestEffort(written.path); } catch { /* orphan sweep cleans it */ }
    throw error;
  }
}

export function deleteCaretakingGoal(
  store: Store,
  repositoryId: string,
  goalId: string,
  actorId: string,
): { deleted: true; id: string } {
  const existing = getCaretakingGoal(store, repositoryId, goalId);
  if (!existing) return fail(404, 'caretaking_goal_not_found');
  const goalDir = resolveUnderRoot(store.caretakingDir, `${repositoryId}/goals/${goalId}`);
  const now = new Date().toISOString();
  store.transaction(() => {
    const current = getCaretakingGoal(store, repositoryId, goalId);
    if (!current) return fail(404, 'caretaking_goal_not_found');
    if (current.finding_fingerprint) {
      store.run(
        `UPDATE project_caretaking_findings
         SET state='open',goal_id=NULL,updated_by=?,updated_at=?
         WHERE repository_id=? AND fingerprint=? AND goal_id=?`,
        actorId,
        now,
        repositoryId,
        current.finding_fingerprint,
        goalId,
      );
    }
    store.run('DELETE FROM project_caretaking_goals WHERE id=? AND repository_id=?', goalId, repositoryId);
    bumpGoalsRevision(store, repositoryId, actorId);
    store.audit(actorId, 'caretaking.goal.deleted', goalId, repositoryId);
    store.afterCommit(() => {
      try { rmSync(goalDir, { recursive: true, force: true }); } catch (error) {
        console.error(`[caretaking] removing deleted goal directory ${goalId} failed:`, error);
      }
    });
  });
  return { deleted: true, id: goalId };
}

// --------------------------------------------------------------------------- Findings state table

export function listCaretakingFindingStates(store: Store, repositoryId: string): CaretakingFindingStateRow[] {
  return store.all(
    'SELECT * FROM project_caretaking_findings WHERE repository_id=? ORDER BY updated_at DESC, fingerprint ASC',
    repositoryId,
  ).map(mapFindingStateRow);
}

export function updateCaretakingFindingState(
  store: Store,
  repositoryId: string,
  fingerprint: string,
  actorId: string,
  patch: {
    state: 'open' | 'dismissed' | 'snoozed';
    snoozed_until?: string | null;
    dismiss_reason?: string | null;
    primary_ref?: string;
    dimension_key?: CaretakingDimensionKey;
  },
): CaretakingFindingStateRow {
  const cleanFp = fingerprint.trim();
  if (!cleanFp || cleanFp.length > 180) return fail(400, 'caretaking_finding_invalid', 'fingerprint');
  if (!['open', 'dismissed', 'snoozed'].includes(patch.state) || !findingStateSet.has(patch.state)) {
    return fail(400, 'caretaking_finding_state_invalid');
  }
  let snoozedUntil: string | null = null;
  if (patch.state === 'snoozed') {
    const rawUntil = patch.snoozed_until;
    if (typeof rawUntil !== 'string' || !Number.isFinite(Date.parse(rawUntil))) {
      return fail(400, 'caretaking_finding_snoozed_until_invalid');
    }
    snoozedUntil = new Date(Date.parse(rawUntil)).toISOString();
  }
  const dismissReason = patch.state === 'dismissed' && typeof patch.dismiss_reason === 'string' && patch.dismiss_reason.trim()
    ? patch.dismiss_reason.trim().slice(0, 1000)
    : null;
  const now = new Date().toISOString();

  return store.transaction(() => {
    const existing = store.get(
      'SELECT * FROM project_caretaking_findings WHERE repository_id=? AND fingerprint=?',
      repositoryId,
      cleanFp,
    );
    if (!existing) {
      if (!patch.dimension_key || !dimensionKeySet.has(patch.dimension_key) || !patch.primary_ref?.trim()) {
        return fail(404, 'caretaking_finding_not_found');
      }
      store.run(
        `INSERT INTO project_caretaking_findings(
          repository_id,fingerprint,primary_ref,dimension_key,state,snoozed_until,dismiss_reason,goal_id,first_run_id,last_run_id,updated_by,updated_at
        ) VALUES(?,?,?,?,?,?,?,NULL,NULL,NULL,?,?)`,
        repositoryId,
        cleanFp,
        normalizePrimaryRef(patch.primary_ref),
        patch.dimension_key,
        patch.state,
        snoozedUntil,
        dismissReason,
        actorId,
        now,
      );
    } else {
      store.run(
        `UPDATE project_caretaking_findings
         SET state=?,snoozed_until=?,dismiss_reason=?,updated_by=?,updated_at=?
         WHERE repository_id=? AND fingerprint=?`,
        patch.state,
        snoozedUntil,
        dismissReason,
        actorId,
        now,
        repositoryId,
        cleanFp,
      );
    }
    bumpGoalsRevision(store, repositoryId, actorId);
    store.audit(actorId, `caretaking.finding.${patch.state}`, cleanFp, repositoryId);
    const updated = store.get(
      'SELECT * FROM project_caretaking_findings WHERE repository_id=? AND fingerprint=?',
      repositoryId,
      cleanFp,
    )!;
    return mapFindingStateRow(updated);
  });
}

// --------------------------------------------------------------------------- Retention, orphan sweep & project deletion

/**
 * Prunes historical caretaking runs beyond `keepLatest` (default 60) or older than `beforeIso`,
 * always preserving in-flight runs, the latest succeeded run per repository, and any run referenced
 * by `source_run_id` of an active or paused goal.
 */
export function pruneCaretakingRuns(
  store: Store,
  options: { keepLatest?: number; beforeIso?: string | null; batchSize?: number } = {},
): { count: number; bytes: number; failed: number } {
  const result = { count: 0, bytes: 0, failed: 0 };
  if (!store.hasTable('project_caretaking_runs')) return result;
  const keepLatest = Math.max(1, Math.floor(options.keepLatest ?? DEFAULT_KEEP_RUNS));
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? 200));
  const beforeIso = options.beforeIso ?? null;

  const repoRows = store.all('SELECT DISTINCT repository_id FROM project_caretaking_runs');
  for (const repoRow of repoRows) {
    const repoId = String(repoRow.repository_id);
    const protectedIds = new Set<string>();
    const latestSucceeded = store.get(
      `SELECT id FROM project_caretaking_runs WHERE repository_id=? AND status='succeeded' ORDER BY created_at DESC, id DESC LIMIT 1`,
      repoId,
    );
    if (latestSucceeded?.id) protectedIds.add(String(latestSucceeded.id));

    for (const ref of store.all(
      `SELECT DISTINCT source_run_id FROM project_caretaking_goals
       WHERE repository_id=? AND source_run_id IS NOT NULL AND status IN ('active','paused')`,
      repoId,
    )) {
      if (ref.source_run_id) protectedIds.add(String(ref.source_run_id));
    }

    const allTerminal = store.all(
      `SELECT id, created_at, payload_path FROM project_caretaking_runs
       WHERE repository_id=? AND status IN ('succeeded','skipped','failed')
       ORDER BY created_at DESC, id DESC`,
      repoId,
    );

    const toPrune: { id: string; payload_path: string | null }[] = [];
    for (let i = 0; i < allTerminal.length; i++) {
      const row = allTerminal[i]!;
      const id = String(row.id);
      if (protectedIds.has(id)) continue;
      const beyondCount = i >= keepLatest;
      const expiredByAge = beforeIso !== null && String(row.created_at) < beforeIso;
      if (beyondCount || expiredByAge) {
        toPrune.push({ id, payload_path: row.payload_path == null ? null : String(row.payload_path) });
        if (toPrune.length >= batchSize) break;
      }
    }

    for (const item of toPrune) {
      try {
        let removedBytes = 0;
        store.transaction(() => {
          store.run('DELETE FROM project_caretaking_runs WHERE id=? AND repository_id=?', item.id, repoId);
          if (item.payload_path) {
            const target = resolveUnderRoot(store.caretakingDir, item.payload_path);
            store.afterCommit(() => {
              try {
                const removed = removeFileBestEffort(target, store.caretakingDir);
                removedBytes = removed.bytes;
              } catch (error) {
                result.failed++;
                console.error(`[caretaking] removing pruned run payload ${item.id} failed:`, error);
              }
            });
          }
        });
        result.count++;
        result.bytes += removedBytes;
      } catch (error) {
        result.failed++;
        console.error(`[caretaking] pruning run ${item.id} failed:`, error);
      }
    }
  }
  return result;
}

/**
 * Sweeps unreferenced `runs/*.json.gz`, superseded/orphan `goals/<id>/r*.json`, and stale `.tmp` files
 * older than `graceMs` (default 1 hour). Never deletes anything referenced by SQLite or younger than `graceMs`.
 */
export function sweepOrphanCaretakingFiles(
  store: Store,
  now = Date.now(),
  graceMs = 3600_000,
): { count: number; bytes: number; failed: number } {
  const result = { count: 0, bytes: 0, failed: 0 };
  const root = resolve(store.caretakingDir);
  if (!existsSync(root)) return result;

  let repoDirs;
  try {
    repoDirs = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    result.failed++;
    console.error('[caretaking] orphan sweep failed reading root:', error);
    return result;
  }

  const cutoff = now - graceMs;
  const liveRunPaths = new Set(
    store.hasTable('project_caretaking_runs')
      ? store.all('SELECT payload_path FROM project_caretaking_runs WHERE payload_path IS NOT NULL').map(r => String(r.payload_path))
      : [],
  );
  const liveGoalPaths = new Set(
    store.hasTable('project_caretaking_goals')
      ? store.all('SELECT payload_path FROM project_caretaking_goals').map(r => String(r.payload_path))
      : [],
  );

  const sweepFile = (fullPath: string, relPath: string, liveSet: Set<string>, isTmp: boolean) => {
    let st;
    try {
      st = lstatSync(fullPath);
    } catch (error) {
      result.failed++;
      console.error('[caretaking] orphan sweep stat failed:', error);
      return;
    }
    if (!st.isFile() || st.mtimeMs >= cutoff) return;
    if (!isTmp && liveSet.has(relPath)) return;
    try {
      rmSync(fullPath, { force: true });
      result.count++;
      result.bytes += st.size;
    } catch (error) {
      result.failed++;
      console.error('[caretaking] orphan sweep remove failed:', error);
    }
  };

  for (const repoEntry of repoDirs) {
    if (!repoEntry.isDirectory() || !safeRepoIdPattern.test(repoEntry.name)) continue;
    const repoId = repoEntry.name;
    const repoPath = join(root, repoId);

    // 1. runs/
    const runsDir = join(repoPath, 'runs');
    if (existsSync(runsDir)) {
      try {
        for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
          const isGz = /^[a-zA-Z0-9_-]{4,120}\.json\.gz$/.test(entry.name);
          const isTmp = /^[a-zA-Z0-9_-]{4,120}\.json\.gz\.[a-f0-9]{12}\.tmp$/.test(entry.name);
          if (!isGz && !isTmp) continue;
          sweepFile(join(runsDir, entry.name), `${repoId}/runs/${entry.name}`, liveRunPaths, isTmp);
        }
        try { rmdirSync(runsDir); } catch { /* non-empty */ }
      } catch (error) {
        result.failed++;
        console.error(`[caretaking] orphan sweep failed reading ${repoId}/runs:`, error);
      }
    }

    // 2. goals/<goal_id>/
    const goalsDir = join(repoPath, 'goals');
    if (existsSync(goalsDir)) {
      try {
        for (const goalEntry of readdirSync(goalsDir, { withFileTypes: true })) {
          if (!goalEntry.isDirectory() || !safeEntityIdPattern.test(goalEntry.name)) continue;
          const goalPath = join(goalsDir, goalEntry.name);
          try {
            for (const entry of readdirSync(goalPath, { withFileTypes: true })) {
              const isRev = /^r\d+\.json$/.test(entry.name);
              const isTmp = /^r\d+\.json\.[a-f0-9]{12}\.tmp$/.test(entry.name);
              if (!isRev && !isTmp) continue;
              sweepFile(join(goalPath, entry.name), `${repoId}/goals/${goalEntry.name}/${entry.name}`, liveGoalPaths, isTmp);
            }
            try { rmdirSync(goalPath); } catch { /* non-empty */ }
          } catch (error) {
            result.failed++;
            console.error(`[caretaking] orphan sweep failed reading ${repoId}/goals/${goalEntry.name}:`, error);
          }
        }
        try { rmdirSync(goalsDir); } catch { /* non-empty */ }
      } catch (error) {
        result.failed++;
        console.error(`[caretaking] orphan sweep failed reading ${repoId}/goals:`, error);
      }
    }

    try { rmdirSync(repoPath); } catch { /* non-empty */ }
  }

  return result;
}

/** Removes all caretaking files belonging to a deleted repository (`<caretakingDir>/<repository_id>/`). */
export function removeProjectCaretakingFiles(store: Store, repositoryId: string): void {
  if (!safeRepoIdPattern.test(repositoryId)) return;
  const repoDir = resolveUnderRoot(store.caretakingDir, repositoryId);
  try {
    rmSync(repoDir, { recursive: true, force: true });
  } catch (error) {
    console.error(`[caretaking] removing project ${repositoryId} caretaking files failed:`, error);
  }
}

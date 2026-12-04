export const CARETAKING_RUN_SCHEMA = 'launchpad.caretaking-run/1' as const;
export const CARETAKING_GOAL_DEF_SCHEMA = 'launchpad.caretaking-goal-def/1' as const;

export const CARETAKING_DIMENSION_KEYS = [
  'docs',
  'dx',
  'architecture',
  'testing',
  'ci_delivery',
  'security_hygiene',
] as const;
export type CaretakingDimensionKey = typeof CARETAKING_DIMENSION_KEYS[number];

export interface CaretakingDimensionMeta {
  key: CaretakingDimensionKey;
  name: string;
  default_target_score: number;
  weight: number;
}

export const DEFAULT_CARETAKING_TARGET_SCORE = 80;

export const CARETAKING_DIMENSIONS: readonly CaretakingDimensionMeta[] = [
  { key: 'docs', name: '文档清晰度', default_target_score: DEFAULT_CARETAKING_TARGET_SCORE, weight: 1 },
  { key: 'dx', name: '开发友好度', default_target_score: DEFAULT_CARETAKING_TARGET_SCORE, weight: 1 },
  { key: 'architecture', name: '架构清晰度', default_target_score: DEFAULT_CARETAKING_TARGET_SCORE, weight: 1 },
  { key: 'testing', name: '测试完备度', default_target_score: DEFAULT_CARETAKING_TARGET_SCORE, weight: 1 },
  { key: 'ci_delivery', name: 'CI 与交付健康', default_target_score: DEFAULT_CARETAKING_TARGET_SCORE, weight: 1 },
  { key: 'security_hygiene', name: '安全与仓库卫生', default_target_score: DEFAULT_CARETAKING_TARGET_SCORE, weight: 1 },
] as const;

export const CARETAKING_DIMENSION_MAP: Record<CaretakingDimensionKey, CaretakingDimensionMeta> = Object.fromEntries(
  CARETAKING_DIMENSIONS.map(d => [d.key, d]),
) as Record<CaretakingDimensionKey, CaretakingDimensionMeta>;

export const CARETAKING_EVIDENCE_KINDS = [
  'file',
  'git_metric',
  'github_issue',
  'github_pr',
  'actions_run',
  'command',
  'doc_link',
  'config',
] as const;
export type CaretakingEvidenceKind = typeof CARETAKING_EVIDENCE_KINDS[number];

export const CARETAKING_SEVERITIES = ['low', 'medium', 'high'] as const;
export type CaretakingSeverity = typeof CARETAKING_SEVERITIES[number];

export const CARETAKING_TRIGGER_SOURCES = ['manual', 'schedule', 'assistant'] as const;
export type CaretakingTriggerSource = typeof CARETAKING_TRIGGER_SOURCES[number];

export const CARETAKING_RUN_STATUSES = ['queued', 'running', 'succeeded', 'skipped', 'failed'] as const;
export type CaretakingRunStatus = typeof CARETAKING_RUN_STATUSES[number];

export const CARETAKING_GOAL_KINDS = ['milestone', 'improvement'] as const;
export type CaretakingGoalKind = typeof CARETAKING_GOAL_KINDS[number];

export const CARETAKING_GOAL_STATUSES = ['active', 'paused', 'achieved', 'archived'] as const;
export type CaretakingGoalStatus = typeof CARETAKING_GOAL_STATUSES[number];

export const CARETAKING_HEALTH_STATES = ['on_track', 'at_risk', 'blocked', 'achieved'] as const;
export type CaretakingHealthState = typeof CARETAKING_HEALTH_STATES[number];

export const CARETAKING_LINK_OBJECT_TYPES = ['issue', 'pr', 'task'] as const;
export type CaretakingLinkObjectType = typeof CARETAKING_LINK_OBJECT_TYPES[number];

export const CARETAKING_LINK_SOURCES = ['manual', 'agent_detected', 'agent_created'] as const;
export type CaretakingLinkSource = typeof CARETAKING_LINK_SOURCES[number];

export const CARETAKING_FINDING_STATES = ['open', 'adopted', 'dismissed', 'snoozed', 'resolved'] as const;
export type CaretakingFindingState = typeof CARETAKING_FINDING_STATES[number];

export interface CaretakingEvidence {
  kind: CaretakingEvidenceKind;
  ref: string;
  note: string;
}

export interface CaretakingHotspot {
  path: string;
  commits: number;
  lines?: number;
}

export interface CaretakingCiSignals {
  total_runs: number;
  concluded_runs: number;
  success_rate: number | null;
  median_duration_sec: number | null;
}

export interface CaretakingObjectiveSignals {
  commits_since_last: number | null;
  hotspots_30d: CaretakingHotspot[];
  ci_30d: CaretakingCiSignals | null;
  open_issues: number | null;
  open_prs: number | null;
  stale_issues_30d: number | null;
}

export interface CaretakingDimensionSubmission {
  key: CaretakingDimensionKey;
  score: number | null;
  summary: string;
  delta_reason?: string | null;
  evidence: CaretakingEvidence[];
}

export interface CaretakingDimensionResult {
  key: CaretakingDimensionKey;
  name: string;
  score: number | null;
  level: 1 | 2 | 3 | 4 | 5 | null;
  target_score: number;
  previous_score: number | null;
  delta: number | null;
  delta_reason: string | null;
  summary: string;
  evidence: CaretakingEvidence[];
}

export interface CaretakingFindingSubmission {
  fingerprint: string;
  primary_ref: string;
  dimension: CaretakingDimensionKey;
  severity: CaretakingSeverity;
  title: string;
  detail: string;
  suggestion: string;
  evidence: CaretakingEvidence[];
  escalated?: boolean;
  escalation_reason?: string | null;
}

export interface CaretakingFindingSnapshot extends CaretakingFindingSubmission {
  id: string;
  escalated: boolean;
  escalation_reason?: string | null;
}

export interface CaretakingDetectedLink {
  object_type: 'issue' | 'pr';
  object_number: number;
  state?: 'open' | 'closed' | 'merged';
  title?: string;
  relation: string;
}

export interface CaretakingGoalAssessment {
  goal_id: string;
  progress_pct: number | null;
  health_state: CaretakingHealthState;
  summary: string;
  completed_items: string[];
  remaining_gaps: string[];
  detected_links: CaretakingDetectedLink[];
}

export interface CaretakingEvaluationSubmission {
  overall_summary: string;
  dimensions: CaretakingDimensionSubmission[];
  findings: CaretakingFindingSubmission[];
  goal_assessments: CaretakingGoalAssessment[];
  hotspots_30d?: CaretakingHotspot[];
}

export interface CaretakingRunSnapshot {
  schema: typeof CARETAKING_RUN_SCHEMA;
  run_id: string;
  repository_id: string;
  repository_full_name: string;
  task_id: string | null;
  trigger_source: CaretakingTriggerSource;
  base_branch: string;
  head_sha: string;
  previous_run_id: string | null;
  evaluated_at: string;
  overall_score: number | null;
  overall_summary: string;
  objective_signals: CaretakingObjectiveSignals;
  dimensions: CaretakingDimensionResult[];
  findings: CaretakingFindingSnapshot[];
  goal_assessments: CaretakingGoalAssessment[];
}

export interface CaretakingGoalPinnedLink {
  object_type: CaretakingLinkObjectType;
  object_number?: number;
  object_ref: string;
  added_by: string | null;
  added_at: string;
  relation_note?: string | null;
}

export interface CaretakingGoalExcludedLink {
  object_type: CaretakingLinkObjectType;
  object_number?: number;
  object_ref: string;
  excluded_by: string | null;
  excluded_at: string;
}

export interface CaretakingGoalDefinitionFile {
  schema: typeof CARETAKING_GOAL_DEF_SCHEMA;
  id: string;
  repository_id: string;
  revision: number;
  kind: CaretakingGoalKind;
  dimension_key: CaretakingDimensionKey | null;
  title: string;
  description: string;
  criteria: string[];
  target_date: string | null;
  finding_fingerprint: string | null;
  source_run_id: string | null;
  source_evidence: CaretakingEvidence[];
  pinned_links: CaretakingGoalPinnedLink[];
  excluded_links: CaretakingGoalExcludedLink[];
  created_by: string | null;
  created_at: string;
  updated_by: string | null;
  updated_at: string;
}

export interface CaretakingSettingsRow {
  repository_id: string;
  enabled: boolean;
  target_scores: Record<CaretakingDimensionKey, number>;
  schedule_id: string | null;
  goals_revision: number;
  revision: number;
  updated_by: string | null;
  updated_at: string | null;
}

export interface CaretakingRunRow {
  id: string;
  repository_id: string;
  task_id: string | null;
  trigger_source: CaretakingTriggerSource;
  status: CaretakingRunStatus;
  skip_reason: string | null;
  base_branch: string | null;
  head_sha: string | null;
  overall_score: number | null;
  dim_scores: Partial<Record<CaretakingDimensionKey, number | null>> | null;
  findings_open_count: number;
  payload_path: string | null;
  payload_sha256: string | null;
  payload_bytes: number;
  created_by: string | null;
  created_at: string;
  finished_at: string | null;
}

export interface CaretakingGoalRow {
  id: string;
  repository_id: string;
  kind: CaretakingGoalKind;
  dimension_key: CaretakingDimensionKey | null;
  status: CaretakingGoalStatus;
  title: string;
  target_date: string | null;
  progress_pct: number | null;
  health_state: CaretakingHealthState | null;
  latest_summary: string | null;
  finding_fingerprint: string | null;
  source_run_id: string | null;
  last_evaluated_run_id: string | null;
  payload_path: string;
  payload_sha256: string;
  payload_bytes: number;
  revision: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface CaretakingGoalSnapshotRow {
  goal_id: string;
  run_id: string;
  repository_id: string;
  progress_pct: number | null;
  health_state: CaretakingHealthState | null;
  evaluated_at: string;
}

export interface CaretakingGoalLinkRow {
  goal_id: string;
  repository_id: string;
  object_type: CaretakingLinkObjectType;
  object_ref: string;
  source: CaretakingLinkSource;
  object_state: string | null;
  object_title: string | null;
  relation_note: string | null;
  updated_at: string;
}

export interface CaretakingFindingStateRow {
  repository_id: string;
  fingerprint: string;
  primary_ref: string;
  dimension_key: CaretakingDimensionKey;
  state: CaretakingFindingState;
  snoozed_until: string | null;
  dismiss_reason: string | null;
  goal_id: string | null;
  first_run_id: string | null;
  last_run_id: string | null;
  updated_by: string | null;
  updated_at: string;
}

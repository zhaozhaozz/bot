import { stop } from '../agent/common.js';
import {
  CARETAKING_DIMENSIONS,
  CARETAKING_DIMENSION_KEYS,
  CARETAKING_DIMENSION_MAP,
  CARETAKING_EVIDENCE_KINDS,
  CARETAKING_HEALTH_STATES,
  CARETAKING_SEVERITIES,
  DEFAULT_CARETAKING_TARGET_SCORE,
  type CaretakingDetectedLink,
  type CaretakingDimensionKey,
  type CaretakingDimensionResult,
  type CaretakingDimensionSubmission,
  type CaretakingEvaluationSubmission,
  type CaretakingEvidence,
  type CaretakingEvidenceKind,
  type CaretakingFindingStateRow,
  type CaretakingFindingSubmission,
  type CaretakingGoalAssessment,
  type CaretakingGoalExcludedLink,
  type CaretakingHealthState,
  type CaretakingHotspot,
  type CaretakingSeverity,
} from './types.js';

const dimensionKeySet = new Set<string>(CARETAKING_DIMENSION_KEYS);
const evidenceKindSet = new Set<string>(CARETAKING_EVIDENCE_KINDS);
const severitySet = new Set<string>(CARETAKING_SEVERITIES);
const healthStateSet = new Set<string>(CARETAKING_HEALTH_STATES);

/** Deterministically maps a 0-100 integer score to maturity level L1-L5 (or null when score is null). */
export function scoreToLevel(score: number | null): 1 | 2 | 3 | 4 | 5 | null {
  if (score === null) return null;
  if (!Number.isSafeInteger(score) || score < 0 || score > 100) {
    throw new RangeError(`Invalid caretaking score: ${score}`);
  }
  if (score <= 20) return 1;
  if (score <= 40) return 2;
  if (score <= 60) return 3;
  if (score <= 80) return 4;
  return 5;
}

/** Deterministically computes the weighted average over non-null dimension scores, rounded to an integer. */
export function computeOverallScore(
  dimensions: readonly { key: CaretakingDimensionKey; score: number | null }[],
  weights?: Partial<Record<CaretakingDimensionKey, number>>,
): number | null {
  let weightedSum = 0;
  let totalWeight = 0;
  for (const dim of dimensions) {
    if (dim.score === null) continue;
    const rawWeight = weights?.[dim.key] ?? CARETAKING_DIMENSION_MAP[dim.key]?.weight ?? 1;
    const weight = Number.isFinite(rawWeight) && rawWeight > 0 ? rawWeight : 0;
    if (weight <= 0) continue;
    weightedSum += dim.score * weight;
    totalWeight += weight;
  }
  if (totalWeight <= 0) return null;
  return Math.round(weightedSum / totalWeight);
}

/** Normalizes a repository or domain anchor path for consistent cross-run finding matching. */
export function normalizePrimaryRef(value: string): string {
  const trimmed = value.trim().replace(/\\/g, '/');
  if (trimmed.startsWith('repo:')) return trimmed;
  return trimmed.replace(/^\.\//, '').replace(/\/+$/, '');
}

export function defaultTargetScores(): Record<CaretakingDimensionKey, number> {
  return Object.fromEntries(
    CARETAKING_DIMENSIONS.map(d => [d.key, d.default_target_score]),
  ) as Record<CaretakingDimensionKey, number>;
}

export function normalizeTargetScores(raw: unknown): Record<CaretakingDimensionKey, number> {
  const defaults = defaultTargetScores();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults;
  const input = raw as Record<string, unknown>;
  for (const key of CARETAKING_DIMENSION_KEYS) {
    const v = input[key];
    if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 100) {
      defaults[key] = v;
    }
  }
  return defaults;
}

/** Deterministically constructs evaluated dimensions with control-plane derived level, target_score, previous_score, and delta. */
export function buildEvaluatedDimensions(
  submissions: readonly CaretakingDimensionSubmission[],
  options: {
    targetScores?: Partial<Record<CaretakingDimensionKey, number>>;
    previousScores?: Partial<Record<CaretakingDimensionKey, number | null>> | null;
  } = {},
): CaretakingDimensionResult[] {
  const byKey = new Map(submissions.map(d => [d.key, d]));
  const targets = normalizeTargetScores(options.targetScores);
  return CARETAKING_DIMENSIONS.map(meta => {
    const item = byKey.get(meta.key);
    const score = item ? item.score : null;
    const previousRaw = options.previousScores?.[meta.key];
    const previousScore = typeof previousRaw === 'number' && Number.isSafeInteger(previousRaw) ? previousRaw : null;
    const delta = score !== null && previousScore !== null ? score - previousScore : null;
    return {
      key: meta.key,
      name: meta.name,
      score,
      level: scoreToLevel(score),
      target_score: targets[meta.key] ?? DEFAULT_CARETAKING_TARGET_SCORE,
      previous_score: previousScore,
      delta,
      delta_reason: item?.delta_reason?.trim() ? item.delta_reason.trim() : null,
      summary: item?.summary.trim() ?? '',
      evidence: item?.evidence ?? [],
    };
  });
}

export interface CaretakingValidationContext {
  hasPreviousRun: boolean;
  activeGoalIds: readonly string[];
  goalExcludedLinks: Record<string, readonly { object_type: string; object_ref: string }[]>;
  knownFindings: readonly Pick<CaretakingFindingStateRow, 'fingerprint' | 'primary_ref' | 'dimension_key' | 'state' | 'snoozed_until'>[];
  nowMs?: number;
}

function invalid(detail: string): never {
  return stop('caretaking_submission_invalid', 'retry_wait', detail);
}

function parseEvidenceList(raw: unknown, ownerLabel: string, requireAtLeastOne: boolean): CaretakingEvidence[] {
  if (!Array.isArray(raw)) invalid(`${ownerLabel}.evidence must be an array.`);
  if (requireAtLeastOne && raw.length === 0) invalid(`${ownerLabel}.evidence must contain at least one verified evidence item.`);
  const out: CaretakingEvidence[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      invalid(`${ownerLabel}.evidence[${i}] must be an object with kind, ref, and note.`);
    }
    const kind = String((item as any).kind ?? '').trim();
    const ref = typeof (item as any).ref === 'string' ? (item as any).ref.trim() : '';
    const note = typeof (item as any).note === 'string' ? (item as any).note.trim() : '';
    if (!evidenceKindSet.has(kind)) {
      invalid(`${ownerLabel}.evidence[${i}].kind "${kind}" is invalid; allowed: ${CARETAKING_EVIDENCE_KINDS.join(', ')}.`);
    }
    if (!ref || ref.length > 500) invalid(`${ownerLabel}.evidence[${i}].ref must be a non-empty string (<= 500 chars).`);
    if (!note || note.length > 1000) invalid(`${ownerLabel}.evidence[${i}].note must be a non-empty string (<= 1000 chars).`);
    out.push({ kind: kind as CaretakingEvidenceKind, ref, note });
  }
  return out;
}

export function isFindingSnoozeActive(row: Pick<CaretakingFindingStateRow, 'state' | 'snoozed_until'>, nowMs = Date.now()): boolean {
  if (row.state !== 'snoozed') return false;
  if (!row.snoozed_until) return false;
  const until = Date.parse(row.snoozed_until);
  return Number.isFinite(until) && until > nowMs;
}

export function isFindingSuppressed(row: Pick<CaretakingFindingStateRow, 'state' | 'snoozed_until'>, nowMs = Date.now()): boolean {
  return row.state === 'dismissed' || isFindingSnoozeActive(row, nowMs);
}

/**
 * Validates and normalizes the model's `finish_caretaking_evaluation` submission against all schema, evidence,
 * active-goal coverage, excluded-link, and cross-run fingerprint stability guardrails.
 */
export function validateCaretakingSubmission(
  raw: unknown,
  ctx: CaretakingValidationContext,
): CaretakingEvaluationSubmission {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    invalid('Evaluation submission must be a JSON object.');
  }
  const input = raw as Record<string, unknown>;
  const overallSummary = typeof input.overall_summary === 'string' ? input.overall_summary.trim() : '';
  if (!overallSummary || overallSummary.length > 4000) {
    invalid('overall_summary must be a non-empty string (<= 4000 chars).');
  }

  // 1. Validate all 6 fixed dimensions
  if (!Array.isArray(input.dimensions)) invalid('dimensions must be an array covering all 6 default dimensions.');
  const seenDims = new Set<string>();
  const dimensions: CaretakingDimensionSubmission[] = [];
  for (let i = 0; i < input.dimensions.length; i++) {
    const item = input.dimensions[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      invalid(`dimensions[${i}] must be an object.`);
    }
    const key = String((item as any).key ?? '').trim();
    if (!dimensionKeySet.has(key)) {
      invalid(`dimensions[${i}].key "${key}" is unknown; expected one of ${CARETAKING_DIMENSION_KEYS.join(', ')}.`);
    }
    if (seenDims.has(key)) invalid(`dimensions contains duplicate key "${key}".`);
    seenDims.add(key);

    const rawScore = (item as any).score;
    let score: number | null;
    if (rawScore === null) {
      score = null;
    } else if (typeof rawScore === 'number' && Number.isSafeInteger(rawScore) && rawScore >= 0 && rawScore <= 100) {
      score = rawScore;
    } else {
      invalid(`dimensions[${key}].score must be an integer 0-100 or null.`);
    }

    const summary = typeof (item as any).summary === 'string' ? (item as any).summary.trim() : '';
    if (!summary || summary.length > 2000) {
      invalid(`dimensions[${key}].summary must be a non-empty string (<= 2000 chars).`);
    }

    const deltaReasonRaw = (item as any).delta_reason;
    const deltaReason = typeof deltaReasonRaw === 'string' ? deltaReasonRaw.trim() : '';
    if (ctx.hasPreviousRun && !deltaReason) {
      invalid(`dimensions[${key}].delta_reason is required when a previous evaluation exists (explain why the score changed or stayed stable).`);
    }

    const evidence = parseEvidenceList((item as any).evidence, `dimensions[${key}]`, score !== null);
    dimensions.push({
      key: key as CaretakingDimensionKey,
      score,
      summary,
      delta_reason: deltaReason || null,
      evidence,
    });
  }
  const missingDims = CARETAKING_DIMENSION_KEYS.filter(k => !seenDims.has(k));
  if (missingDims.length) {
    invalid(`dimensions is missing required key(s): ${missingDims.join(', ')}.`);
  }

  // 2. Validate findings + fingerprint stability guardrail against adopted/dismissed/snoozed findings
  if (!Array.isArray(input.findings)) invalid('findings must be an array.');
  const nowMs = ctx.nowMs ?? Date.now();
  const protectedByDimRef = new Map<string, Pick<CaretakingFindingStateRow, 'fingerprint' | 'primary_ref' | 'dimension_key' | 'state' | 'snoozed_until'>[]>();
  const knownByFingerprint = new Map<string, Pick<CaretakingFindingStateRow, 'fingerprint' | 'primary_ref' | 'dimension_key' | 'state' | 'snoozed_until'>>();
  for (const row of ctx.knownFindings) {
    knownByFingerprint.set(row.fingerprint, row);
    const activeProtected = row.state === 'adopted' || row.state === 'dismissed' || isFindingSnoozeActive(row, nowMs);
    if (activeProtected) {
      const refKey = `${row.dimension_key}::${normalizePrimaryRef(row.primary_ref)}`;
      const list = protectedByDimRef.get(refKey) ?? [];
      list.push(row);
      protectedByDimRef.set(refKey, list);
    }
  }

  const seenFingerprints = new Set<string>();
  const findings: CaretakingFindingSubmission[] = [];
  for (let i = 0; i < input.findings.length; i++) {
    const item = input.findings[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      invalid(`findings[${i}] must be an object.`);
    }
    const fingerprint = typeof (item as any).fingerprint === 'string' ? (item as any).fingerprint.trim() : '';
    if (!fingerprint || fingerprint.length > 180 || /\s/.test(fingerprint)) {
      invalid(`findings[${i}].fingerprint must be a non-empty token without whitespace (<= 180 chars).`);
    }
    if (seenFingerprints.has(fingerprint)) {
      invalid(`findings contains duplicate fingerprint "${fingerprint}".`);
    }
    seenFingerprints.add(fingerprint);

    const rawPrimaryRef = typeof (item as any).primary_ref === 'string' ? (item as any).primary_ref : '';
    const primaryRef = normalizePrimaryRef(rawPrimaryRef);
    if (!primaryRef || primaryRef.length > 240) {
      invalid(`findings[${i}].primary_ref must be a non-empty normalized anchor (<= 240 chars).`);
    }

    const dimension = String((item as any).dimension ?? '').trim();
    if (!dimensionKeySet.has(dimension)) {
      invalid(`findings[${i}].dimension "${dimension}" is invalid.`);
    }

    const severity = String((item as any).severity ?? '').trim();
    if (!severitySet.has(severity)) {
      invalid(`findings[${i}].severity "${severity}" must be low, medium, or high.`);
    }

    const title = typeof (item as any).title === 'string' ? (item as any).title.trim() : '';
    const detail = typeof (item as any).detail === 'string' ? (item as any).detail.trim() : '';
    const suggestion = typeof (item as any).suggestion === 'string' ? (item as any).suggestion.trim() : '';
    if (!title || title.length > 240) invalid(`findings[${i}].title must be a non-empty string (<= 240 chars).`);
    if (!detail || detail.length > 4000) invalid(`findings[${i}].detail must be a non-empty string (<= 4000 chars).`);
    if (!suggestion || suggestion.length > 2000) invalid(`findings[${i}].suggestion must be a non-empty string (<= 2000 chars).`);

    const evidence = parseEvidenceList((item as any).evidence, `findings[${i}]`, true);

    const escalated = Boolean((item as any).escalated);
    const escalationReasonRaw = (item as any).escalation_reason;
    const escalationReason = typeof escalationReasonRaw === 'string' ? escalationReasonRaw.trim() : '';
    if (escalated && !escalationReason) {
      invalid(`findings[${i}] ("${fingerprint}") sets escalated=true without a non-empty escalation_reason.`);
    }

    // Fingerprint reuse guardrail: if an existing adopted/dismissed/active-snoozed finding has the same
    // (dimension, primary_ref) and this submission did NOT reuse its exact fingerprint (and isn't already a known fingerprint),
    // reject and instruct the model to reuse the original fingerprint or disambiguate primary_ref.
    const dimRefKey = `${dimension}::${primaryRef}`;
    const overlapping = protectedByDimRef.get(dimRefKey);
    if (overlapping?.length && !knownByFingerprint.has(fingerprint)) {
      const existingSummary = overlapping.map(r => `${r.fingerprint} (${r.state})`).join(', ');
      invalid(
        `findings[${i}] ("${fingerprint}") overlaps existing ${dimension} finding(s) on primary_ref "${primaryRef}": [${existingSummary}]. `
        + `Reuse the exact original fingerprint if it is the same issue (setting escalated=true + escalation_reason only if materially worsened), `
        + `or use a more specific primary_ref anchor if it is a genuinely distinct issue.`,
      );
    }

    findings.push({
      fingerprint,
      primary_ref: primaryRef,
      dimension: dimension as CaretakingDimensionKey,
      severity: severity as CaretakingSeverity,
      title,
      detail,
      suggestion,
      evidence,
      escalated,
      ...(escalationReason ? { escalation_reason: escalationReason } : {}),
    });
  }

  // 3. Validate goal_assessments against all active goals & excluded_links
  if (!Array.isArray(input.goal_assessments)) invalid('goal_assessments must be an array.');
  const activeGoalSet = new Set(ctx.activeGoalIds);
  const seenGoals = new Set<string>();
  const goalAssessments: CaretakingGoalAssessment[] = [];

  for (let i = 0; i < input.goal_assessments.length; i++) {
    const item = input.goal_assessments[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      invalid(`goal_assessments[${i}] must be an object.`);
    }
    const goalId = typeof (item as any).goal_id === 'string' ? (item as any).goal_id.trim() : '';
    if (!goalId || !activeGoalSet.has(goalId)) {
      invalid(`goal_assessments[${i}].goal_id "${goalId}" is not an active goal of this run.`);
    }
    if (seenGoals.has(goalId)) {
      invalid(`goal_assessments contains duplicate goal_id "${goalId}".`);
    }
    seenGoals.add(goalId);

    const rawPct = (item as any).progress_pct;
    let progressPct: number | null;
    if (rawPct === null) {
      progressPct = null;
    } else if (typeof rawPct === 'number' && Number.isSafeInteger(rawPct) && rawPct >= 0 && rawPct <= 100) {
      progressPct = rawPct;
    } else {
      invalid(`goal_assessments[${goalId}].progress_pct must be an integer 0-100 or null.`);
    }

    const healthState = String((item as any).health_state ?? '').trim();
    if (!healthStateSet.has(healthState)) {
      invalid(`goal_assessments[${goalId}].health_state "${healthState}" must be one of ${CARETAKING_HEALTH_STATES.join(', ')}.`);
    }

    const summary = typeof (item as any).summary === 'string' ? (item as any).summary.trim() : '';
    if (!summary || summary.length > 2000) {
      invalid(`goal_assessments[${goalId}].summary must be a non-empty string (<= 2000 chars).`);
    }

    const parseStrings = (val: unknown, field: string): string[] => {
      if (!Array.isArray(val)) invalid(`goal_assessments[${goalId}].${field} must be an array of strings.`);
      return val.map((entry, idx) => {
        if (typeof entry !== 'string' || !entry.trim()) invalid(`goal_assessments[${goalId}].${field}[${idx}] must be a non-empty string.`);
        return entry.trim().slice(0, 500);
      });
    };

    const completedItems = parseStrings((item as any).completed_items, 'completed_items');
    const remainingGaps = parseStrings((item as any).remaining_gaps, 'remaining_gaps');

    if (!Array.isArray((item as any).detected_links)) {
      invalid(`goal_assessments[${goalId}].detected_links must be an array.`);
    }
    const excludedSet = new Set(
      (ctx.goalExcludedLinks[goalId] ?? []).map(link => {
        const canonical = canonicalizeCaretakingObjectRef(link.object_type, link.object_ref) ?? String(link.object_ref);
        return `${link.object_type}:${canonical}`;
      }),
    );
    const seenLinks = new Set<string>();
    const detectedLinks: CaretakingDetectedLink[] = [];
    for (let j = 0; j < (item as any).detected_links.length; j++) {
      const link = (item as any).detected_links[j];
      if (!link || typeof link !== 'object' || Array.isArray(link)) {
        invalid(`goal_assessments[${goalId}].detected_links[${j}] must be an object.`);
      }
      const objectType = String(link.object_type ?? '').trim();
      if (objectType !== 'issue' && objectType !== 'pr') {
        invalid(`goal_assessments[${goalId}].detected_links[${j}].object_type must be "issue" or "pr".`);
      }
      const objectNumber = Number(link.object_number);
      if (!Number.isSafeInteger(objectNumber) || objectNumber < 1) {
        invalid(`goal_assessments[${goalId}].detected_links[${j}].object_number must be a positive integer.`);
      }
      const key = `${objectType}:${objectNumber}`;
      if (excludedSet.has(key)) {
        invalid(`goal_assessments[${goalId}].detected_links[${j}] includes excluded link ${key}; never re-attach manually excluded Issues or PRs.`);
      }
      if (seenLinks.has(key)) continue;
      seenLinks.add(key);

      const relation = typeof link.relation === 'string' ? link.relation.trim() : '';
      if (!relation || relation.length > 500) {
        invalid(`goal_assessments[${goalId}].detected_links[${j}].relation must be a non-empty string.`);
      }
      const state = link.state !== undefined && link.state !== null ? String(link.state).trim() : undefined;
      if (state !== undefined && !['open', 'closed', 'merged'].includes(state)) {
        invalid(`goal_assessments[${goalId}].detected_links[${j}].state must be open, closed, or merged.`);
      }
      const title = typeof link.title === 'string' && link.title.trim() ? link.title.trim().slice(0, 300) : undefined;
      detectedLinks.push({
        object_type: objectType,
        object_number: objectNumber,
        ...(state ? { state: state as 'open' | 'closed' | 'merged' } : {}),
        ...(title ? { title } : {}),
        relation,
      });
    }

    goalAssessments.push({
      goal_id: goalId,
      progress_pct: progressPct,
      health_state: healthState as CaretakingHealthState,
      summary,
      completed_items: completedItems,
      remaining_gaps: remainingGaps,
      detected_links: detectedLinks,
    });
  }

  const missingGoals = ctx.activeGoalIds.filter(id => !seenGoals.has(id));
  if (missingGoals.length) {
    invalid(`goal_assessments is missing required active goal(s): ${missingGoals.join(', ')}.`);
  }

  // 4. Optional hotspots_30d
  let hotspots30d: CaretakingHotspot[] | undefined;
  if (input.hotspots_30d !== undefined) {
    if (!Array.isArray(input.hotspots_30d)) invalid('hotspots_30d must be an array when provided.');
    hotspots30d = [];
    for (let i = 0; i < Math.min(input.hotspots_30d.length, 30); i++) {
      const h = input.hotspots_30d[i];
      if (!h || typeof h !== 'object' || Array.isArray(h)) invalid(`hotspots_30d[${i}] must be an object.`);
      const path = typeof (h as any).path === 'string' ? normalizePrimaryRef((h as any).path) : '';
      const commits = Number((h as any).commits);
      const lines = (h as any).lines !== undefined ? Number((h as any).lines) : undefined;
      if (!path || path.length > 300) invalid(`hotspots_30d[${i}].path must be a non-empty string.`);
      if (!Number.isSafeInteger(commits) || commits < 1) invalid(`hotspots_30d[${i}].commits must be a positive integer.`);
      if (lines !== undefined && (!Number.isSafeInteger(lines) || lines < 0)) invalid(`hotspots_30d[${i}].lines must be a non-negative integer.`);
      hotspots30d.push({ path, commits, ...(lines !== undefined ? { lines } : {}) });
    }
  }

  return {
    overall_summary: overallSummary,
    dimensions,
    findings,
    goal_assessments: goalAssessments,
    ...(hotspots30d ? { hotspots_30d: hotspots30d } : {}),
  };
}

/**
 * Canonicalizes a goal link reference so `#1562`, `pr#1562`, `issue#1562`, GitHub Issue/PR URLs, and bare decimal
 * strings all collapse to the exact same decimal string for `issue`/`pr` links. Returns `null` when invalid.
 */
export function canonicalizeCaretakingObjectRef(
  objectType: string,
  rawRef: unknown,
  rawNumber?: unknown,
): string | null {
  if (rawNumber !== undefined && rawNumber !== null) {
    const n = Number(rawNumber);
    return Number.isSafeInteger(n) && n >= 1 ? String(n) : null;
  }
  const trimmed = typeof rawRef === 'string' ? rawRef.trim() : typeof rawRef === 'number' ? String(rawRef).trim() : '';
  if (!trimmed) return null;
  if (objectType === 'issue') {
    const shortMatch = /^(?:(?:issues?)(?:#|\/)|#)?([1-9]\d*)$/i.exec(trimmed);
    if (shortMatch) return shortMatch[1]!;
    const urlMatch = /^https?:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/issues\/([1-9]\d*)(?:[/?#].*)?$/i.exec(trimmed);
    if (urlMatch) return urlMatch[1]!;
    return null;
  }
  if (objectType === 'pr') {
    const shortMatch = /^(?:(?:prs?|pulls?)(?:#|\/)|#)?([1-9]\d*)$/i.exec(trimmed);
    if (shortMatch) return shortMatch[1]!;
    const urlMatch = /^https?:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/([1-9]\d*)(?:[/?#].*)?$/i.exec(trimmed);
    if (urlMatch) return urlMatch[1]!;
    return null;
  }
  return trimmed.length <= 120 ? trimmed : null;
}

/** Validates an explicit goal excluded_links entry comparison helper. */
export function excludedLinksForGoal(def: { excluded_links?: readonly CaretakingGoalExcludedLink[] } | null): { object_type: string; object_ref: string }[] {
  if (!def || !Array.isArray(def.excluded_links)) return [];
  return def.excluded_links.map(link => {
    const objectType = String(link.object_type);
    const canonical = canonicalizeCaretakingObjectRef(objectType, link.object_ref, link.object_number)
      ?? String(link.object_ref ?? link.object_number ?? '');
    return {
      object_type: objectType,
      object_ref: canonical,
    };
  });
}

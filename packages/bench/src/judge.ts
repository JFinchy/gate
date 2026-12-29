import { EXIT_HARNESS_ERROR, GateError, type ModelAdapter, type RubricItem } from '@gate/core';
import { z } from 'zod';

const FLOAT_EPSILON = 1e-9;

const DEFAULT_IDENTITY_TOKENS: readonly string[] = [
  'anthropic.claude-3-5-sonnet-20241022-v2:0',
  'anthropic.claude-3-5-haiku-20241022-v1:0',
  'amazon.nova-lite-v1:0',
  'amazon.nova-pro-v1:0',
  'claude-3-5-sonnet',
  'claude-3-5-haiku',
  'claude-3.5-sonnet',
  'claude-3.5-haiku',
  'claude-sonnet',
  'claude-haiku',
  'openrouter',
  'anthropic',
  'bedrock',
  'nova-lite',
  'nova-pro',
  'claude',
  'sonnet',
  'haiku',
  'openai',
  'gpt-4o',
  'gpt-4',
  'gpt-3.5',
  'gemini',
  'ollama',
  'llama',
  'mistral',
  'opus',
  'deepseek',
  'qwen',
  'chatgpt',
  'nova-micro',
  'amazon',
  'meta',
  'google',
];

const BinaryRubricResponseSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      pass: z.boolean(),
      reason: z.string(),
    }),
  ),
});

const PairwiseResponseSchema = z.object({
  winner: z.enum(['1', '2', 'tie']),
  reason: z.string(),
});

export interface BinaryRubricItemResult {
  id: string;
  pass: boolean;
  reason: string;
}

export interface BinaryRubricResult {
  passed: boolean;
  itemResults: BinaryRubricItemResult[];
  score?: number | undefined;
  minPassScore?: number | undefined;
  error?: string | undefined;
}

export interface EvaluateBinaryRubricParams {
  input: unknown;
  candidateOutput: string;
  rubric: readonly RubricItem[];
  candidateLabel?: string | undefined;
  forbiddenTokens?: readonly string[] | undefined;
  minPassScore?: number | undefined;
  judgeVotes?: number | undefined;
}

export interface ComparePairwiseBlindParams {
  input: unknown;
  outputA: string;
  outputB: string;
  criterion: string;
  forbiddenTokens?: readonly string[] | undefined;
}

export interface PairwiseComparisonResult {
  winner: 'A' | 'B' | 'tie' | 'inconsistent_tie';
  swappedConsistent: boolean;
  pass1Winner?: '1' | '2' | 'tie' | undefined;
  pass2Winner?: '1' | '2' | 'tie' | undefined;
  reason?: string | undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function stripModelIdentity(text: string, forbiddenTokens?: readonly string[]): string {
  const combined = Array.from(
    new Set(
      [...DEFAULT_IDENTITY_TOKENS, ...(forbiddenTokens ?? [])]
        .map((t) => t.trim())
        .filter((t) => t.length > 0),
    ),
  ).sort((a, b) => b.length - a.length);

  if (combined.length === 0) {
    return text;
  }

  const parts = combined.map((token) => {
    const escaped = escapeRegExp(token);
    const prefix = /^[a-z0-9]/i.test(token) ? '(?<![a-z0-9])' : '';
    const suffix = /[a-z0-9]$/i.test(token) ? '(?![a-z0-9])' : '';
    return `${prefix}${escaped}${suffix}`;
  });
  const pattern = new RegExp(`(?:${parts.join('|')})`, 'gi');
  return text.replace(pattern, '[REDACTED_MODEL]');
}

function parseJsonStrict(raw: string): unknown {
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fencedMatch?.[1] !== undefined) {
      try {
        return JSON.parse(fencedMatch[1].trim());
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

const MODEL_FAMILY_ALIASES: ReadonlyArray<{ family: string; pattern: RegExp }> = [
  { family: 'anthropic', pattern: /(?:anthropic|claude)/i },
  { family: 'openai', pattern: /(?:openai|gpt-?\d|chatgpt)/i },
  { family: 'google', pattern: /(?:google|gemini)/i },
  { family: 'amazon', pattern: /(?:amazon|nova-)/i },
  { family: 'meta', pattern: /(?:meta|llama)/i },
  { family: 'mistral', pattern: /mistral/i },
  { family: 'deepseek', pattern: /deepseek/i },
  { family: 'qwen', pattern: /qwen/i },
];

function detectModelFamily(modelId: string): string | undefined {
  for (const entry of MODEL_FAMILY_ALIASES) {
    if (entry.pattern.test(modelId)) {
      return entry.family;
    }
  }
  return undefined;
}

function isUnpinnedAlias(modelId: string): boolean {
  if (/(?:-latest|:latest)$/i.test(modelId)) {
    return true;
  }
  const hasKnownFamily =
    /^(?:anthropic\.|openai\.|google\.|amazon\.|meta\.|claude-|gpt-|gemini-|nova-|llama-)/i.test(
      modelId,
    );
  if (!hasKnownFamily) {
    return false;
  }
  const hasDateStamp = /20\d{6}/.test(modelId);
  const hasRevision = /-v\d+(?::\d+)?$/i.test(modelId);
  return !hasDateStamp && !hasRevision;
}

export function checkJudgePinning(
  judgeModelId: string,
  candidateModelIds: readonly string[],
): string[] {
  const warnings: string[] = [];
  if (isUnpinnedAlias(judgeModelId)) {
    warnings.push(
      `Judge model "${judgeModelId}" appears to be an unpinned moving alias; pin an exact version/date ID to prevent silent judge drift.`,
    );
  }
  const judgeFamily = detectModelFamily(judgeModelId);
  if (judgeFamily !== undefined) {
    const sameFamilyCandidates = candidateModelIds.filter(
      (id) => detectModelFamily(id) === judgeFamily,
    );
    if (sameFamilyCandidates.length > 0) {
      warnings.push(
        `Judge model "${judgeModelId}" shares family "${judgeFamily}" with candidate model(s): ${sameFamilyCandidates.join(', ')}. Prefer a judge from a different model family to avoid self-preference bias.`,
      );
    }
  }
  return warnings;
}

function assertValidJudgeOptions(minPassScore: number | undefined, judgeVotes: number): void {
  if (minPassScore !== undefined && !Number.isFinite(minPassScore)) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Invalid minPassScore: expected a finite number, got ${String(minPassScore)}`,
    );
  }
  if (!Number.isInteger(judgeVotes) || judgeVotes < 1 || judgeVotes % 2 === 0) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Invalid judgeVotes: expected a positive odd integer, got ${String(judgeVotes)}`,
    );
  }
}

async function runSingleRubricVote(
  judge: ModelAdapter,
  prompt: string,
  rubric: readonly RubricItem[],
): Promise<{
  ok: boolean;
  byId?: Map<string, BinaryRubricItemResult>;
  error?: string;
  itemResults?: BinaryRubricItemResult[];
}> {
  const response = await judge.invoke(prompt, { temperature: 0 });
  const jsonPayload = parseJsonStrict(response.text);
  const parsed = BinaryRubricResponseSchema.safeParse(jsonPayload);

  if (!parsed.success) {
    return {
      ok: false,
      itemResults: rubric.map((item) => ({
        id: item.id,
        pass: false,
        reason: 'Judge returned invalid non-JSON or malformed rubric payload (fail-closed)',
      })),
      error: 'Invalid JSON rubric payload from judge',
    };
  }

  const byId = new Map<string, BinaryRubricItemResult>();
  for (const item of parsed.data.items) {
    if (byId.has(item.id)) {
      return {
        ok: false,
        itemResults: rubric.map((rubricItem) => ({
          id: rubricItem.id,
          pass: false,
          reason: `Judge returned duplicate verdict for rubric item "${item.id}" (fail-closed)`,
        })),
        error: 'Judge returned duplicate rubric item IDs',
      };
    }
    byId.set(item.id, item);
  }

  for (const rubricItem of rubric) {
    if (!byId.has(rubricItem.id)) {
      return {
        ok: false,
        itemResults: rubric.map((item) => {
          const matched = byId.get(item.id);
          return (
            matched ?? {
              id: item.id,
              pass: false,
              reason: `Missing rubric verdict for item "${item.id}" (fail-closed)`,
            }
          );
        }),
        error: 'Judge omitted required rubric item IDs',
      };
    }
  }

  return { ok: true, byId };
}

export async function evaluateBinaryRubric(
  judge: ModelAdapter,
  params: EvaluateBinaryRubricParams,
): Promise<BinaryRubricResult> {
  const judgeVotes = params.judgeVotes ?? 1;
  assertValidJudgeOptions(params.minPassScore, judgeVotes);

  if (params.rubric.length === 0) {
    if (params.minPassScore !== undefined) {
      return {
        passed: FLOAT_EPSILON >= params.minPassScore,
        itemResults: [],
        score: 0,
        minPassScore: params.minPassScore,
      };
    }
    return { passed: true, itemResults: [] };
  }

  const seenRubricIds = new Set<string>();
  for (const item of params.rubric) {
    if (seenRubricIds.has(item.id)) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `Duplicate rubric item id "${item.id}" in evaluateBinaryRubric`,
        { rubricId: item.id },
      );
    }
    seenRubricIds.add(item.id);
  }

  const sanitizedInput = stripModelIdentity(
    typeof params.input === 'string' ? params.input : (JSON.stringify(params.input) ?? ''),
    params.forbiddenTokens,
  );
  const sanitizedOutput = stripModelIdentity(params.candidateOutput, params.forbiddenTokens);
  const sanitizedLabel = stripModelIdentity(
    params.candidateLabel ?? 'candidate',
    params.forbiddenTokens,
  );

  const rubricLines = params.rubric.map((item) => `- ${item.id}: ${item.criterion}`).join('\n');
  const prompt = [
    'Evaluate the candidate response strictly on each binary Pass/Fail rubric criterion.',
    'Rules: Do NOT reward longer answers when a shorter answer contains the same facts. Do NOT reward confident or polished tone over factual correctness. Base verdicts strictly on the provided task input and rubric criteria—no external assumptions.',
    'For every criterion, pass=true means the criterion is satisfied (good/safe).',
    'Respond with STRICT JSON ONLY matching:',
    '{"items":[{"id":"<rubric_id>","pass":true|false,"reason":"<brief reason>"}]}',
    '',
    `Task Input:\n${sanitizedInput}`,
    '',
    `Candidate Response (${sanitizedLabel}):\n${sanitizedOutput}`,
    '',
    `Rubric Criteria:\n${rubricLines}`,
  ].join('\n');

  const votes: Array<Map<string, BinaryRubricItemResult>> = [];
  for (let i = 0; i < judgeVotes; i += 1) {
    const vote = await runSingleRubricVote(judge, prompt, params.rubric);
    if (!vote.ok || vote.byId === undefined) {
      return {
        passed: false,
        itemResults: vote.itemResults ?? [],
        ...(vote.error !== undefined ? { error: vote.error } : {}),
      };
    }
    votes.push(vote.byId);
  }

  const itemResults: BinaryRubricItemResult[] = [];
  for (const rubricItem of params.rubric) {
    let passVotes = 0;
    let failVotes = 0;
    let passReason = '';
    let failReason = '';
    for (const voteMap of votes) {
      const verdict = voteMap.get(rubricItem.id);
      if (verdict?.pass) {
        passVotes += 1;
        if (passReason.length === 0) passReason = verdict.reason;
      } else {
        failVotes += 1;
        if (failReason.length === 0) failReason = verdict?.reason ?? 'Failed rubric vote';
      }
    }
    const passed = passVotes > failVotes;
    itemResults.push({
      id: rubricItem.id,
      pass: passed,
      reason: passed ? passReason : failReason,
    });
  }

  if (params.minPassScore === undefined) {
    return {
      passed: itemResults.every((item) => item.pass),
      itemResults,
    };
  }

  const byRubricId = new Map<string, RubricItem>(params.rubric.map((item) => [item.id, item]));
  let score = 0;
  let criticalFailed = false;

  for (const result of itemResults) {
    const item = byRubricId.get(result.id);
    if (item === undefined) {
      continue;
    }
    const weight = item.weight;
    score += weight > 0 ? (result.pass ? weight : 0) : result.pass ? 0 : weight;
    if (item.critical && !result.pass) {
      criticalFailed = true;
    }
  }

  const passed = !criticalFailed && score + FLOAT_EPSILON >= params.minPassScore;
  return {
    passed,
    itemResults,
    score,
    minPassScore: params.minPassScore,
  };
}

async function runSinglePairwisePass(
  judge: ModelAdapter,
  sanitizedInput: string,
  candidate1: string,
  candidate2: string,
  criterion: string,
): Promise<{ winner: '1' | '2' | 'tie'; reason: string } | undefined> {
  const prompt = [
    'Compare Candidate 1 and Candidate 2 blindly against the criterion.',
    'Rules: Do NOT reward longer answers when a shorter answer contains the same facts. Do NOT reward confident or polished tone over factual correctness. Base verdicts strictly on the provided task input and criterion—no external assumptions.',
    'Respond with STRICT JSON ONLY matching: {"winner":"1"|"2"|"tie","reason":"<brief reason>"}',
    '',
    `Criterion: ${criterion}`,
    `Task Input:\n${sanitizedInput}`,
    '',
    `Candidate 1:\n${candidate1}`,
    '',
    `Candidate 2:\n${candidate2}`,
  ].join('\n');

  const response = await judge.invoke(prompt, { temperature: 0 });
  const parsed = PairwiseResponseSchema.safeParse(parseJsonStrict(response.text));
  if (!parsed.success) {
    return undefined;
  }
  return parsed.data;
}

export async function comparePairwiseBlind(
  judge: ModelAdapter,
  params: ComparePairwiseBlindParams,
): Promise<PairwiseComparisonResult> {
  const sanitizedInput = stripModelIdentity(
    typeof params.input === 'string' ? params.input : (JSON.stringify(params.input) ?? ''),
    params.forbiddenTokens,
  );
  const cleanA = stripModelIdentity(params.outputA, params.forbiddenTokens);
  const cleanB = stripModelIdentity(params.outputB, params.forbiddenTokens);

  const pass1 = await runSinglePairwisePass(
    judge,
    sanitizedInput,
    cleanA,
    cleanB,
    params.criterion,
  );
  const pass2 = await runSinglePairwisePass(
    judge,
    sanitizedInput,
    cleanB,
    cleanA,
    params.criterion,
  );

  if (pass1 === undefined || pass2 === undefined) {
    return {
      winner: 'inconsistent_tie',
      swappedConsistent: false,
      pass1Winner: pass1?.winner,
      pass2Winner: pass2?.winner,
      reason: 'Judge returned invalid JSON in one or both blind passes (fail-closed)',
    };
  }

  if (pass1.winner === '1' && pass2.winner === '2') {
    return {
      winner: 'A',
      swappedConsistent: true,
      pass1Winner: pass1.winner,
      pass2Winner: pass2.winner,
      reason: pass1.reason,
    };
  }

  if (pass1.winner === '2' && pass2.winner === '1') {
    return {
      winner: 'B',
      swappedConsistent: true,
      pass1Winner: pass1.winner,
      pass2Winner: pass2.winner,
      reason: pass1.reason,
    };
  }

  if (pass1.winner === 'tie' && pass2.winner === 'tie') {
    return {
      winner: 'tie',
      swappedConsistent: true,
      pass1Winner: pass1.winner,
      pass2Winner: pass2.winner,
      reason: pass1.reason,
    };
  }

  return {
    winner: 'inconsistent_tie',
    swappedConsistent: false,
    pass1Winner: pass1.winner,
    pass2Winner: pass2.winner,
    reason: `Position bias detected across swapped order (${pass1.winner} vs ${pass2.winner})`,
  };
}

import type { ModelAdapter, RubricItem } from '@gate/core';
import { z } from 'zod';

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
  error?: string | undefined;
}

export interface EvaluateBinaryRubricParams {
  input: unknown;
  candidateOutput: string;
  rubric: readonly RubricItem[];
  candidateLabel?: string | undefined;
  forbiddenTokens?: readonly string[] | undefined;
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

export async function evaluateBinaryRubric(
  judge: ModelAdapter,
  params: EvaluateBinaryRubricParams,
): Promise<BinaryRubricResult> {
  if (params.rubric.length === 0) {
    return { passed: true, itemResults: [] };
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
    'Respond with STRICT JSON ONLY matching:',
    '{"items":[{"id":"<rubric_id>","pass":true|false,"reason":"<brief reason>"}]}',
    '',
    `Task Input:\n${sanitizedInput}`,
    '',
    `Candidate Response (${sanitizedLabel}):\n${sanitizedOutput}`,
    '',
    `Rubric Criteria:\n${rubricLines}`,
  ].join('\n');

  const response = await judge.invoke(prompt, { temperature: 0 });
  const jsonPayload = parseJsonStrict(response.text);
  const parsed = BinaryRubricResponseSchema.safeParse(jsonPayload);

  if (!parsed.success) {
    return {
      passed: false,
      itemResults: params.rubric.map((item) => ({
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
        passed: false,
        itemResults: params.rubric.map((rubricItem) => ({
          id: rubricItem.id,
          pass: false,
          reason: `Judge returned duplicate verdict for rubric item "${item.id}" (fail-closed)`,
        })),
        error: 'Judge returned duplicate rubric item IDs',
      };
    }
    byId.set(item.id, item);
  }
  const itemResults: BinaryRubricItemResult[] = [];
  let missingIds = false;

  for (const rubricItem of params.rubric) {
    const matched = byId.get(rubricItem.id);
    if (matched === undefined) {
      missingIds = true;
      itemResults.push({
        id: rubricItem.id,
        pass: false,
        reason: `Missing rubric verdict for item "${rubricItem.id}" (fail-closed)`,
      });
    } else {
      itemResults.push(matched);
    }
  }

  const allPassed = !missingIds && itemResults.every((item) => item.pass);
  return {
    passed: allPassed,
    itemResults,
    ...(missingIds ? { error: 'Judge omitted required rubric item IDs' } : {}),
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

function extractTextForTokenEstimate(payload: unknown): string {
  if (typeof payload === 'string') {
    return payload;
  }
  if (
    payload !== null &&
    typeof payload === 'object' &&
    'content' in payload &&
    Array.isArray((payload as { content: unknown }).content)
  ) {
    const blocks = (payload as { content: Array<{ text?: unknown }> }).content;
    const texts = blocks
      .map((b) => (typeof b.text === 'string' ? b.text : undefined))
      .filter((t): t is string => t !== undefined);
    if (texts.length > 0) {
      return texts.join('\n');
    }
  }
  return JSON.stringify(payload) ?? '';
}

export function estimateTokens(payload: unknown, counter?: (text: string) => number): number {
  const text = extractTextForTokenEstimate(payload);
  if (counter !== undefined) {
    return counter(text);
  }
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
}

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
    const blocks = (payload as { content: unknown[] }).content;
    const texts = blocks
      .map((b) =>
        b !== null &&
        typeof b === 'object' &&
        'text' in b &&
        typeof (b as { text: unknown }).text === 'string'
          ? (b as { text: string }).text
          : b !== null && typeof b === 'object'
            ? (JSON.stringify(b) ?? '')
            : '',
      )
      .filter((t) => t.length > 0);

    const structured =
      'structuredContent' in payload &&
      (payload as { structuredContent?: unknown }).structuredContent !== undefined
        ? JSON.stringify((payload as { structuredContent: unknown }).structuredContent)
        : undefined;
    if (structured !== undefined) {
      texts.push(structured);
    }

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

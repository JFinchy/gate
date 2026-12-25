const STACK_TRACE_PATTERNS: readonly RegExp[] = [
  /\bat\s+[^\n]{1,256}\([^\n]{1,256}:\d+:\d+\)/,
  /\bat\s+(?:file:\/\/|\/|[A-Za-z]:\\)[^\n\s]{1,256}:\d+:\d+/,
  /Error:[^\n]{0,256}\n\s+at\s+/,
  /Traceback \(most recent call last\):/,
  /goroutine \d+ \[running\]:/,
  /\bpanic:/,
];

export function detectStackTrace(text: string, maxLength = 200): string | undefined {
  for (const pattern of STACK_TRACE_PATTERNS) {
    const match = text.match(pattern);
    if (match !== null) {
      return Number.isFinite(maxLength) ? match[0].slice(0, maxLength) : match[0];
    }
  }
  return undefined;
}

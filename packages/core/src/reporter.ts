import type { BaselineDiffResult } from './contracts/baseline.js';

export interface TerminalReportOptions {
  color?: boolean | undefined;
}

const ANSI_GREEN = '\u001b[32m';
const ANSI_RED = '\u001b[31m';
const ANSI_RESET = '\u001b[0m';

function padCell(value: string, width: number): string {
  return value.length >= width ? `${value} ` : value.padEnd(width, ' ');
}

function formatSlicesLine(diff: BaselineDiffResult): string {
  const entries = Object.entries(diff.current.slices).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) {
    return 'none';
  }
  return entries
    .map(([tag, slice]) => `${tag}: ${Math.round(slice.passCaretK * 100)}%`)
    .join('  |  ');
}

function formatClustersLine(diff: BaselineDiffResult): string {
  const entries = Object.entries(diff.current.clusters)
    .filter(([, count]) => count > 0)
    .sort(([nameA, countA], [nameB, countB]) => {
      if (countB !== countA) {
        return countB - countA;
      }
      return nameA.localeCompare(nameB);
    });
  if (entries.length === 0) {
    return 'none';
  }
  return entries.map(([cluster, count]) => `${count}x ${cluster}`).join('  |  ');
}

function formatGateLabel(passed: boolean, limitDisplay: string, color: boolean): string {
  const word = passed ? 'PASS' : 'FAIL';
  const colored = color ? `${passed ? ANSI_GREEN : ANSI_RED}${word}${ANSI_RESET}` : word;
  return `${colored} (${limitDisplay})`;
}

export function formatTerminalReport(
  diff: BaselineDiffResult,
  options: TerminalReportOptions = {},
): string {
  const color = options.color ?? false;
  const baselineLabel = diff.baselineCommitSha ?? 'unknown';
  const lines: string[] = [
    `@gate CI Report — ${diff.suiteName} (vs. baseline ${baselineLabel})`,
    '─'.repeat(67),
    `${padCell('Metric', 18)}${padCell('Current', 11)}${padCell('Baseline', 11)}${padCell('Delta', 10)}Gate`,
  ];

  for (const gate of diff.gates) {
    const row =
      `${padCell(gate.name, 18)}` +
      `${padCell(gate.currentDisplay, 11)}` +
      `${padCell(gate.baselineDisplay, 11)}` +
      `${padCell(gate.deltaDisplay, 10)}` +
      `${formatGateLabel(gate.passed, gate.limitDisplay, color)}`;
    lines.push(row.trimEnd());
  }

  lines.push('');
  lines.push(`Slices:   ${formatSlicesLine(diff)}`);
  lines.push(`Clusters: ${formatClustersLine(diff)}`);

  if (diff.criticalRegressions.length > 0) {
    lines.push(`Critical Regressions: ${diff.criticalRegressions.join(', ')}`);
  }

  return lines.join('\n');
}

export function formatMarkdownReport(diff: BaselineDiffResult): string {
  const icon = diff.passed ? '✅' : '❌';
  const verdict = diff.passed ? 'PASS' : 'FAIL';
  const baselineLabel = diff.baselineCommitSha ?? 'unknown';

  const lines: string[] = [
    `## ${icon} @gate CI Report — ${diff.suiteName}`,
    '',
    `Baseline: \`${baselineLabel}\` · Trials: \`k=${diff.k}\` · Result: **${verdict}**`,
    '',
    '| Metric | Current | Baseline | Delta | Gate |',
    '| :--- | :--- | :--- | :--- | :--- |',
  ];

  for (const gate of diff.gates) {
    const gateCell = `${gate.passed ? 'PASS' : 'FAIL'} (${gate.limitDisplay})`;
    lines.push(
      `| ${gate.name} | ${gate.currentDisplay} | ${gate.baselineDisplay} | ${gate.deltaDisplay} | ${gateCell} |`,
    );
  }

  lines.push('');
  lines.push('### Tag Slices');
  lines.push(formatSlicesLine(diff));
  lines.push('');
  lines.push('### Failure Clusters');
  lines.push(formatClustersLine(diff));

  if (diff.criticalRegressions.length > 0) {
    lines.push('');
    lines.push('### Critical Regressions');
    for (const caseId of diff.criticalRegressions) {
      lines.push(`- \`${caseId}\``);
    }
  }

  return lines.join('\n');
}

import { FLOAT_EPSILON, type ModelProvider } from '@gate/core';

export interface ParetoRow {
  modelId: string;
  provider: ModelProvider;
  passAtK: number;
  passCaretK: number;
  p95LatencyMs: number;
  costPer1kRunsUsd: number;
  paretoOptimal: boolean;
}

export type ParetoInputRow = Omit<ParetoRow, 'paretoOptimal'>;

function dominates(a: ParetoInputRow, b: ParetoInputRow): boolean {
  const atLeastAsGood =
    a.passCaretK >= b.passCaretK - FLOAT_EPSILON &&
    a.p95LatencyMs <= b.p95LatencyMs + FLOAT_EPSILON &&
    a.costPer1kRunsUsd <= b.costPer1kRunsUsd + FLOAT_EPSILON;

  const strictlyBetter =
    a.passCaretK > b.passCaretK + FLOAT_EPSILON ||
    a.p95LatencyMs < b.p95LatencyMs - FLOAT_EPSILON ||
    a.costPer1kRunsUsd < b.costPer1kRunsUsd - FLOAT_EPSILON;

  return atLeastAsGood && strictlyBetter;
}

export function computeParetoFrontier(rows: readonly ParetoInputRow[]): ParetoRow[] {
  const evaluated = rows.map((row, idx) => {
    const isDominated = rows.some((other, otherIdx) => otherIdx !== idx && dominates(other, row));
    return {
      ...row,
      paretoOptimal: !isDominated,
    };
  });

  return evaluated.sort((a, b) => {
    if (Math.abs(b.passCaretK - a.passCaretK) > FLOAT_EPSILON) {
      return b.passCaretK - a.passCaretK;
    }
    if (Math.abs(a.costPer1kRunsUsd - b.costPer1kRunsUsd) > FLOAT_EPSILON) {
      return a.costPer1kRunsUsd - b.costPer1kRunsUsd;
    }
    return a.p95LatencyMs - b.p95LatencyMs;
  });
}

function padCell(value: string, width: number, align: 'left' | 'right' = 'left'): string {
  return align === 'right' ? value.padStart(width, ' ') : value.padEnd(width, ' ');
}

export function formatParetoTable(rows: readonly ParetoRow[]): string {
  if (rows.length === 0) {
    return 'No benchmark models evaluated.';
  }

  const headers = ['Model', 'Provider', 'pass@k', 'pass^k', 'p95 Latency', 'Cost / 1k', 'Frontier'];
  const formattedRows = rows.map((row) => [
    row.modelId,
    row.provider,
    `${(row.passAtK * 100).toFixed(1)}%`,
    `${(row.passCaretK * 100).toFixed(1)}%`,
    `${Math.round(row.p95LatencyMs)}ms`,
    `$${row.costPer1kRunsUsd.toFixed(4)}`,
    row.paretoOptimal ? '★ OPTIMAL' : 'dominated',
  ]);

  const widths = headers.map((header, colIdx) => {
    const maxDataWidth = Math.max(0, ...formattedRows.map((cells) => (cells[colIdx] ?? '').length));
    return Math.max(header.length, maxDataWidth);
  });

  const renderLine = (cells: readonly string[], isHeader = false): string =>
    cells
      .map((cell, colIdx) => {
        const align: 'left' | 'right' = !isHeader && colIdx >= 2 && colIdx <= 5 ? 'right' : 'left';
        return padCell(cell, widths[colIdx] ?? cell.length, align);
      })
      .join(' | ');

  const divider = widths.map((w) => '-'.repeat(w)).join('-+-');
  const lines = [renderLine(headers, true), divider, ...formattedRows.map((r) => renderLine(r))];
  return lines.join('\n');
}

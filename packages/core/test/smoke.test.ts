import { describe, expect, it } from 'vitest';
import { GATE_CORE_VERSION } from '../src/index.js';

describe('@gate/core smoke', () => {
  it('exports the package version', () => {
    expect(GATE_CORE_VERSION).toBe('0.1.0');
  });
});

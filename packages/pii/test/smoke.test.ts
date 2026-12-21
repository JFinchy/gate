import { describe, expect, it } from 'vitest';
import { piiEngineVersion } from '../ts/index.js';

describe('@gate/pii native smoke', () => {
  it('calls compiled Rust napi-rs addon from Node.js', () => {
    expect(piiEngineVersion()).toBe('0.1.0');
  });
});

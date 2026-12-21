import { describe, expect, it } from 'vitest';
import { disposeSession, redactJson, rehydrateText, sessionTokenCount } from '../ts/index.js';

describe('@gate/pii native reversible tokenizer & path walker', () => {
  it('redacts nested and wildcard paths deterministically and rehydrates in a single pass', () => {
    const payload = {
      id: 'cust_99',
      fullName: 'Jane Doe',
      email: 'jane.doe@example.com',
      contacts: [{ email: 'jane.doe@example.com' }, { email: 'ops@example.com' }],
    };

    const output = redactJson(JSON.stringify(payload), [
      { path: ['fullName'], entityType: 'PERSON' },
      { path: ['email'], entityType: 'EMAIL' },
      { path: ['contacts', '*', 'email'], entityType: 'EMAIL' },
    ]);

    expect(JSON.parse(output.redactedJson)).toEqual({
      id: 'cust_99',
      fullName: '[PERSON_1]',
      email: '[EMAIL_1]',
      contacts: [{ email: '[EMAIL_1]' }, { email: '[EMAIL_2]' }],
    });
    expect(output.findings).toHaveLength(4);
    expect(output.tokenCount).toBe(3);
    expect(sessionTokenCount(output.handle)).toBe(3);

    const restored = rehydrateText(
      'Sent copy to [PERSON_1] at [EMAIL_1] and cc [EMAIL_2].',
      output.handle,
    );
    expect(restored).toBe('Sent copy to Jane Doe at jane.doe@example.com and cc ops@example.com.');

    disposeSession(output.handle);
    expect(sessionTokenCount(output.handle)).toBe(0);
    expect(() => rehydrateText('[PERSON_1]', output.handle)).toThrow(/GATE_PII_FAIL_CLOSED/);
  });

  it('fails closed on malformed JSON and invalid rules', () => {
    expect(() => redactJson('{bad-json', [{ path: ['email'], entityType: 'EMAIL' }])).toThrow(
      /GATE_PII_FAIL_CLOSED/,
    );
    expect(() => redactJson('{"a":"b"}', [{ path: [], entityType: 'EMAIL' }])).toThrow(
      /GATE_PII_FAIL_CLOSED/,
    );
  });
});

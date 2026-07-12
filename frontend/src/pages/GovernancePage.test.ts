import { describe, expect, it } from 'vitest';
import { linkedChangeRequestId } from './GovernancePage';

describe('GovernancePage change request deep link', () => {
  it('accepts a canonical UUID and normalizes its case', () => {
    const query = new URLSearchParams('cr=AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA');
    expect(linkedChangeRequestId(query)).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  });

  it('ignores missing and malformed targets', () => {
    expect(linkedChangeRequestId(new URLSearchParams())).toBeNull();
    expect(linkedChangeRequestId(new URLSearchParams('cr=not-a-uuid'))).toBeNull();
  });
});

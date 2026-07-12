import { describe, expect, it } from 'vitest';
import { focusTrapDestination } from './useFocusContainment';

describe('focusTrapDestination', () => {
  it('wraps forward focus from the final item to the first', () => {
    expect(focusTrapDestination('Tab', false, 2, 3)).toBe(0);
  });

  it('wraps reverse focus from the first item to the final item', () => {
    expect(focusTrapDestination('Tab', true, 0, 3)).toBe(2);
  });

  it('moves focus into the dialog when focus starts outside it', () => {
    expect(focusTrapDestination('Tab', false, -1, 3)).toBe(0);
    expect(focusTrapDestination('Tab', true, -1, 3)).toBe(2);
  });

  it('does not intercept focus within the middle or unrelated keys', () => {
    expect(focusTrapDestination('Tab', false, 1, 3)).toBeNull();
    expect(focusTrapDestination('Escape', false, 2, 3)).toBeNull();
    expect(focusTrapDestination('Tab', false, -1, 0)).toBeNull();
  });
});

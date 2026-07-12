import { describe, expect, it } from 'vitest';
import { searchKeyboardAction } from './GlobalSearch';

describe('GlobalSearch keyboard contract', () => {
  it('wraps ArrowDown and ArrowUp through the available options', () => {
    expect(searchKeyboardAction('ArrowDown', -1, 3)).toEqual({ type: 'activate', index: 0 });
    expect(searchKeyboardAction('ArrowDown', 2, 3)).toEqual({ type: 'activate', index: 0 });
    expect(searchKeyboardAction('ArrowUp', -1, 3)).toEqual({ type: 'activate', index: 2 });
    expect(searchKeyboardAction('ArrowUp', 0, 3)).toEqual({ type: 'activate', index: 2 });
  });

  it('selects the active option, defaults Enter to the first result, and closes on Escape', () => {
    expect(searchKeyboardAction('Enter', -1, 4)).toEqual({ type: 'select', index: 0 });
    expect(searchKeyboardAction('Enter', 2, 4)).toEqual({ type: 'select', index: 2 });
    expect(searchKeyboardAction('Escape', -1, 0)).toEqual({ type: 'close' });
    expect(searchKeyboardAction('Enter', -1, 0)).toBeNull();
  });
});

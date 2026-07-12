import { describe, expect, it } from 'vitest';

import { threeWayMerge } from './threeWayMerge';

describe('threeWayMerge', () => {
  it('automatically combines non-overlapping local and remote changes', () => {
    const result = threeWayMerge(
      'Title\nShared paragraph\nTail',
      'Local title\nShared paragraph\nTail',
      'Title\nShared paragraph\nRemote tail',
    );

    expect(result).toEqual({
      mergedContent: 'Local title\nShared paragraph\nRemote tail',
      hasConflicts: false,
      conflicts: [],
    });
  });

  it('reports overlapping edits and preserves all three versions', () => {
    const result = threeWayMerge(
      'Header\nOriginal paragraph\nFooter',
      'Header\nLocal paragraph\nFooter',
      'Header\nRemote paragraph\nFooter',
    );

    expect(result.hasConflicts).toBe(true);
    expect(result.conflicts).toEqual([{
      baseContent: 'Original paragraph',
      localContent: 'Local paragraph',
      remoteContent: 'Remote paragraph',
    }]);
    expect(result.mergedContent).toBe([
      'Header',
      '<<<<<<< LOCAL',
      'Local paragraph',
      '||||||| BASE',
      'Original paragraph',
      '=======',
      'Remote paragraph',
      '>>>>>>> REMOTE',
      'Footer',
    ].join('\n'));
  });

  it('treats identical concurrent edits as a resolved merge', () => {
    const result = threeWayMerge('before\nold\nafter', 'before\nnew\nafter', 'before\nnew\nafter');

    expect(result.hasConflicts).toBe(false);
    expect(result.mergedContent).toBe('before\nnew\nafter');
  });

  it('preserves a trailing newline', () => {
    const result = threeWayMerge('one\ntwo\n', 'local\ntwo\n', 'one\ntwo\n');

    expect(result.hasConflicts).toBe(false);
    expect(result.mergedContent).toBe('local\ntwo\n');
  });
});

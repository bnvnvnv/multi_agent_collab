import { diff3Merge } from 'node-diff3';

const LOCAL_MARKER = '<<<<<<< LOCAL';
const BASE_MARKER = '||||||| BASE';
const SEPARATOR_MARKER = '=======';
const REMOTE_MARKER = '>>>>>>> REMOTE';

export interface ThreeWayMergeConflict {
  baseContent: string;
  localContent: string;
  remoteContent: string;
}

export interface ThreeWayMergeResult {
  mergedContent: string;
  hasConflicts: boolean;
  conflicts: ThreeWayMergeConflict[];
}

function toLines(content: string): string[] {
  return content.split('\n');
}

export function threeWayMerge(
  baseContent: string,
  localContent: string,
  remoteContent: string,
): ThreeWayMergeResult {
  const regions = diff3Merge(
    toLines(localContent),
    toLines(baseContent),
    toLines(remoteContent),
    { excludeFalseConflicts: true },
  );
  const mergedLines: string[] = [];
  const conflicts: ThreeWayMergeConflict[] = [];

  for (const region of regions) {
    if (region.ok) {
      mergedLines.push(...region.ok);
      continue;
    }

    if (!region.conflict) continue;

    const conflict: ThreeWayMergeConflict = {
      baseContent: region.conflict.o.join('\n'),
      localContent: region.conflict.a.join('\n'),
      remoteContent: region.conflict.b.join('\n'),
    };
    conflicts.push(conflict);
    mergedLines.push(
      LOCAL_MARKER,
      ...region.conflict.a,
      BASE_MARKER,
      ...region.conflict.o,
      SEPARATOR_MARKER,
      ...region.conflict.b,
      REMOTE_MARKER,
    );
  }

  return {
    mergedContent: mergedLines.join('\n'),
    hasConflicts: conflicts.length > 0,
    conflicts,
  };
}

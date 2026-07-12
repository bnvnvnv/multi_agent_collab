import 'fake-indexeddb/auto';

import { describe, expect, it } from 'vitest';

import {
  deleteDocumentDraft,
  getDocumentDraft,
  saveDocumentDraft,
  type DocumentDraftKey,
} from './documentDrafts';

const key: DocumentDraftKey = {
  accountId: 'account-drafts-test',
  projectId: 'project-drafts-test',
  entityType: 'design_doc',
  entityId: 'design-drafts-test',
};

describe('document drafts', () => {
  it('persists the merge base and local content with an update timestamp', async () => {
    const saved = await saveDocumentDraft({
      ...key,
      baseVersion: 3,
      baseContent: '# Original',
      localContent: '# Local edit',
    });

    expect(Number.isNaN(Date.parse(saved.updatedAt))).toBe(false);
    await expect(getDocumentDraft(key)).resolves.toEqual(saved);

    await deleteDocumentDraft(key);
  });

  it('overwrites a draft only when all four key components match', async () => {
    const variants: DocumentDraftKey[] = [
      key,
      { ...key, accountId: 'another-account' },
      { ...key, projectId: 'another-project' },
      { ...key, entityType: 'requirement' },
      { ...key, entityId: 'another-design' },
    ];

    await Promise.all(variants.map((variant, index) => saveDocumentDraft({
      ...variant,
      baseVersion: index,
      baseContent: `base-${index}`,
      localContent: `local-${index}`,
    })));

    await saveDocumentDraft({
      ...key,
      baseVersion: 99,
      baseContent: 'new base',
      localContent: 'new local',
    });

    const records = await Promise.all(variants.map((variant) => getDocumentDraft(variant)));
    expect(records.map((record) => record?.baseVersion)).toEqual([99, 1, 2, 3, 4]);

    await Promise.all(variants.map((variant) => deleteDocumentDraft(variant)));
  });

  it('deletes only the requested draft', async () => {
    const siblingKey = { ...key, entityId: 'sibling-design' };
    await saveDocumentDraft({
      ...key,
      baseVersion: 1,
      baseContent: 'base',
      localContent: 'mine',
    });
    await saveDocumentDraft({
      ...siblingKey,
      baseVersion: 1,
      baseContent: 'base',
      localContent: 'sibling',
    });

    await deleteDocumentDraft(key);

    await expect(getDocumentDraft(key)).resolves.toBeUndefined();
    await expect(getDocumentDraft(siblingKey)).resolves.toMatchObject({ localContent: 'sibling' });

    await deleteDocumentDraft(siblingKey);
  });
});

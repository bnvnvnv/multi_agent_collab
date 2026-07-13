import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import Markdown from 'react-markdown';
import * as api from '../../api/client';
import { ApiError } from '../../api/client';
import type { DocumentType } from '../../api/types';
import { applyDocumentEditorsSnapshot } from '../../realtime/reduceRealtimeEvent';
import { useCanvasStore } from '../../state/canvas';
import { useSessionStore } from '../../state/session';
import {
  deleteDocumentDraft,
  getDocumentDraft,
  saveDocumentDraft,
  type DocumentDraftKey,
} from '../../storage/documentDrafts';
import { threeWayMerge } from '../../utils/threeWayMerge';

export interface MarkdownEditorProps {
  entityType: string;
  entityId: string;
  content: string;
  version: number;
  onSaved: () => void;
  onCancel: () => void;
}

interface ConflictInfo {
  baseContent: string;
  localContent: string;
  remoteContent: string;
  serverVersion: number;
  mergedContent: string;
}

const CONFLICT_MARKERS = ['<<<<<<< LOCAL', '||||||| BASE', '=======', '>>>>>>> REMOTE'];

function hasConflictMarkers(value: string): boolean {
  return CONFLICT_MARKERS.some((marker) => value.split('\n').includes(marker));
}

function toDocumentType(entityType: string): DocumentType | null {
  const normalized = api.normalizeEntityType(entityType);
  if (normalized === 'design') return 'design_doc';
  if (['requirement', 'feature', 'contract', 'task'].includes(normalized)) return normalized as DocumentType;
  return null;
}

export default function MarkdownEditor({
  entityType,
  entityId,
  content,
  version,
  onSaved,
  onCancel,
}: MarkdownEditorProps) {
  const queryClient = useQueryClient();
  const setEditorDirty = useCanvasStore((state) => state.setEditorDirty);
  const accountId = useSessionStore((state) => state.account?.id);
  const projectId = useSessionStore((state) => state.projectId);
  const [draft, setDraftState] = useState(content);
  const [baseContent, setBaseContent] = useState(content);
  const [baseVersion, setBaseVersion] = useState(version);
  const [preview, setPreview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirtyState] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [conflict, setConflict] = useState<ConflictInfo | null>(null);
  const [lockError, setLockError] = useState<string | null>(null);
  const dirtyRef = useRef(false);
  const saveInFlightRef = useRef(false);
  const latestRef = useRef({ draft, baseContent, baseVersion });

  const draftKey = useMemo<DocumentDraftKey | null>(() =>
    accountId && projectId
      ? { accountId, projectId, entityType: api.normalizeEntityType(entityType), entityId }
      : null,
  [accountId, projectId, entityType, entityId]);

  const setDirty = (value: boolean) => {
    dirtyRef.current = value;
    setDirtyState(value);
    setEditorDirty(value);
  };

  const setDraft = (value: string, nextDirty = true) => {
    setDraftState(value);
    setDirty(nextDirty);
  };

  useEffect(() => {
    latestRef.current = { draft: conflict?.localContent ?? draft, baseContent, baseVersion };
  }, [draft, baseContent, baseVersion, conflict?.localContent]);

  useEffect(() => {
    let cancelled = false;
    if (!draftKey || saveInFlightRef.current) return;
    void getDocumentDraft(draftKey)
      .then((stored) => {
        // IndexedDB reads are asynchronous. Never let a late restore overwrite text
        // the user has already entered in the freshly mounted editor.
        if (cancelled || saveInFlightRef.current || dirtyRef.current || !stored) return;
        if (stored.localContent === stored.baseContent || stored.localContent === content) {
          void deleteDocumentDraft(draftKey).catch(() => undefined);
          return;
        }
        if (stored.baseVersion === version && stored.baseContent === content) {
          setDraft(stored.localContent, true);
          setNotice('已恢复本地草稿');
          return;
        }
        const merged = threeWayMerge(stored.baseContent, stored.localContent, content);
        if (!merged.hasConflicts) {
          setBaseContent(content);
          setBaseVersion(version);
          setDraft(merged.mergedContent, true);
          setNotice('已合并本地草稿与服务器新版');
          return;
        }
        setDraftState(merged.mergedContent);
        setDirty(true);
        setConflict({
          baseContent: stored.baseContent,
          localContent: stored.localContent,
          remoteContent: content,
          serverVersion: version,
          mergedContent: merged.mergedContent,
        });
      })
      .catch(() => setErrorMsg('本地草稿读取失败'));
    return () => { cancelled = true; };
  }, [draftKey, content, version]);

  useEffect(() => {
    if (!dirty || !draftKey) return;
    const localContent = conflict?.localContent ?? draft;
    const timer = window.setTimeout(() => {
      void saveDocumentDraft({
        ...draftKey,
        baseVersion,
        baseContent,
        localContent,
      }).catch(() => setErrorMsg('本地草稿保存失败'));
    }, 500);
    return () => window.clearTimeout(timer);
  }, [dirty, draftKey, baseVersion, baseContent, draft, conflict?.localContent]);

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!dirtyRef.current) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      const latest = latestRef.current;
      if (dirtyRef.current && draftKey) {
        void saveDocumentDraft({
          ...draftKey,
          baseVersion: latest.baseVersion,
          baseContent: latest.baseContent,
          localContent: latest.draft,
        });
      }
      useCanvasStore.getState().setEditorDirty(false);
    };
  }, [draftKey]);

  useEffect(() => {
    const documentType = toDocumentType(entityType);
    if (!projectId || !documentType) return;
    const editorSessionId = crypto.randomUUID();
    let active = true;
    let pendingHeartbeat = Promise.resolve();
    const heartbeat = async () => {
      try {
        const result = await api.heartbeatDocumentEditSession(
          projectId,
          editorSessionId,
          documentType,
          entityId,
        );
        if (active) {
          setLockError(null);
          applyDocumentEditorsSnapshot(result.snapshot.editors);
        }
      } catch (error) {
        if (active) setLockError(error instanceof Error ? error.message : '协同编辑状态不可用');
      }
    };
    const enqueueHeartbeat = () => {
      pendingHeartbeat = pendingHeartbeat.then(heartbeat);
    };
    enqueueHeartbeat();
    const timer = window.setInterval(enqueueHeartbeat, 30_000);
    return () => {
      active = false;
      window.clearInterval(timer);
      // A fast close can happen before the initial PUT finishes. Releasing only
      // after queued heartbeats prevents that PUT from recreating a stale lock.
      void pendingHeartbeat
        .then(() => api.releaseDocumentEditSession(projectId, editorSessionId))
        .catch(() => undefined);
    };
  }, [entityType, entityId, projectId]);

  const save = async () => {
    if (conflict || hasConflictMarkers(draft)) {
      setErrorMsg('合并结果仍包含冲突块，不能保存');
      return;
    }
    saveInFlightRef.current = true;
    setSaving(true);
    setErrorMsg(null);
    try {
      const saved = await api.updateEntityMarkdown(entityType, entityId, {
        expectedVersion: baseVersion,
        markdown: draft,
      });
      dirtyRef.current = false;
      setDirtyState(false);
      setEditorDirty(false);
      if (draftKey) await deleteDocumentDraft(draftKey).catch(() => undefined);
      const entityQueryKey = ['entity', api.normalizeEntityType(entityType), entityId] as const;
      queryClient.setQueryData(entityQueryKey, (current: Record<string, unknown> | undefined) => ({
        ...current,
        ...saved,
        markdown: draft,
      }));
      onSaved();
      void Promise.all([
        queryClient.invalidateQueries({ queryKey: entityQueryKey }),
        queryClient.invalidateQueries({ queryKey: ['stage-review'] }),
        queryClient.invalidateQueries({ queryKey: ['timeline'] }),
      ]).catch(() => undefined);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'VERSION_CONFLICT') {
        try {
          const server = await api.getEntityDetail(entityType, entityId);
          const remoteContent = server.markdown ?? '';
          const merged = threeWayMerge(baseContent, draft, remoteContent);
          if (!merged.hasConflicts) {
            setBaseContent(remoteContent);
            setBaseVersion(server.version);
            setDraft(merged.mergedContent, true);
            setNotice(`已自动合并服务器 v${server.version}，请确认后保存`);
          } else {
            setDraftState(merged.mergedContent);
            setConflict({
              baseContent,
              localContent: draft,
              remoteContent,
              serverVersion: server.version,
              mergedContent: merged.mergedContent,
            });
          }
        } catch {
          setErrorMsg('版本冲突，且拉取服务器最新版本失败');
        }
      } else {
        setErrorMsg(error instanceof Error ? error.message : '保存失败，请重试');
      }
    } finally {
      saveInFlightRef.current = false;
      setSaving(false);
    }
  };

  const acceptResolvedMerge = () => {
    if (!conflict || hasConflictMarkers(conflict.mergedContent)) return;
    setBaseContent(conflict.remoteContent);
    setBaseVersion(conflict.serverVersion);
    setDraft(conflict.mergedContent, true);
    setConflict(null);
    setNotice(`冲突已解决，保存基线为服务器 v${conflict.serverVersion}`);
  };

  const takeServer = () => {
    if (!conflict) return;
    setBaseContent(conflict.remoteContent);
    setBaseVersion(conflict.serverVersion);
    setDraft(conflict.remoteContent, false);
    setConflict(null);
    setNotice('已采用服务器版本');
    if (draftKey) void deleteDocumentDraft(draftKey);
  };

  const cancel = () => {
    onCancel();
    queueMicrotask(() => {
      if (useCanvasStore.getState().drawerMode !== 'view') return;
      dirtyRef.current = false;
      if (draftKey) void deleteDocumentDraft(draftKey);
    });
  };

  if (conflict) {
    const unresolved = hasConflictMarkers(conflict.mergedContent);
    return (
      <div className="md-editor" data-testid="merge-conflict">
        <div className="conflict-panel">
          <h4 className="conflict-panel__title">版本冲突</h4>
          <div className="conflict-sources">
            <div><span>基线 v{baseVersion}</span><pre>{conflict.baseContent}</pre></div>
            <div><span>我的草稿</span><pre>{conflict.localContent}</pre></div>
            <div><span>服务器 v{conflict.serverVersion}</span><pre>{conflict.remoteContent}</pre></div>
          </div>
          <label className="form-label" htmlFor="merge-result">合并结果</label>
          <textarea
            id="merge-result"
            className="md-editor__textarea conflict-panel__merge"
            value={conflict.mergedContent}
            onChange={(event) => setConflict({ ...conflict, mergedContent: event.target.value })}
            spellCheck={false}
          />
          {unresolved && <div className="form-error">清除全部 LOCAL / BASE / REMOTE 冲突标记后才能继续</div>}
          <div className="md-editor__actions">
            <button className="btn btn--primary" disabled={unresolved} onClick={acceptResolvedMerge}>确认合并结果</button>
            <button className="btn" onClick={takeServer}>采用服务器版本</button>
            <button className="btn" onClick={cancel}>取消编辑</button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="md-editor" data-testid={`document-editor-${api.normalizeEntityType(entityType)}-${entityId}`}>
      <div className="md-editor__toolbar">
        <span className="md-editor__version">基线版本：v{baseVersion}</span>
        <div className="md-editor__toolbar-btns">
          <button className={`btn btn--sm${preview ? '' : ' btn--active'}`} onClick={() => setPreview(false)}>编辑</button>
          <button className={`btn btn--sm${preview ? ' btn--active' : ''}`} onClick={() => setPreview(true)}>预览</button>
        </div>
      </div>
      {notice && <div className="md-editor__notice" data-testid="merge-notice">{notice}</div>}
      {lockError && <div className="md-editor__lock-error">协同状态：{lockError}</div>}
      {preview ? (
        <div className="md-editor__preview markdown-body"><Markdown>{draft || '（空）'}</Markdown></div>
      ) : (
        <textarea
          className="md-editor__textarea"
          data-testid="document-editor-textarea"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          spellCheck={false}
          placeholder="输入 Markdown 内容…"
        />
      )}
      {errorMsg && <div className="form-error">{errorMsg}</div>}
      <div className="md-editor__actions">
        <button className="btn btn--primary" disabled={saving || !dirty} onClick={save}>
          {saving ? '保存中…' : '保存'}
        </button>
        <button className="btn" disabled={saving} onClick={cancel}>取消</button>
      </div>
    </div>
  );
}

/**
 * Markdown 编辑器：textarea 编辑 + 预览切换 + 乐观锁保存（expectedVersion）。
 * 409 VERSION_CONFLICT 时进入"版本冲突"面板：并排展示我的改动 vs 服务器新版
 * （自写逐行 diff 高亮），支持"基于新版本重新应用我的修改"与"采用服务器版本"。
 *
 * 脏保护（R2 P0-6）：content/version 只作为挂载时的初始值——编辑期间服务端出新版本
 * 不得重挂编辑器清稿，冲突统一交给保存时的 409 → 冲突面板处理；
 * 未保存草稿经 canvas store 的 editorDirty 标记阻止关闭/切换，并挂 beforeunload。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import Markdown from 'react-markdown';
import * as api from '../../api/client';
import { ApiError } from '../../api/client';
import { useCanvasStore } from '../../state/canvas';
import { diffLines } from '../../utils/diff';

export interface MarkdownEditorProps {
  entityType: string;
  entityId: string;
  content: string;
  /** 乐观锁版本号（保存时作为 expectedVersion 带上） */
  version: number;
  onSaved: () => void;
  onCancel: () => void;
}

interface ConflictInfo {
  serverContent: string;
  serverVersion: number;
}

export default function MarkdownEditor({ entityType, entityId, content, version, onSaved, onCancel }: MarkdownEditorProps) {
  const queryClient = useQueryClient();
  const setEditorDirty = useCanvasStore((s) => s.setEditorDirty);
  const [draft, setDraftState] = useState(content);
  const [baseVersion, setBaseVersion] = useState(version); // 当前保存基线版本
  const [preview, setPreview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [conflict, setConflict] = useState<ConflictInfo | null>(null);
  const [rebased, setRebased] = useState(false); // 是否已基于新版本重新应用

  // 脏标记同步到 store（供关闭/切换守卫）+ beforeunload 保护
  const dirtyRef = useRef(false);
  const setDraft = (value: string, dirty = true) => {
    setDraftState(value);
    dirtyRef.current = dirty;
    setEditorDirty(dirty);
  };
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!dirtyRef.current) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      // 卸载时清除脏标记，避免残留状态阻塞后续操作（守卫路径在卸载前已确认过）
      useCanvasStore.getState().setEditorDirty(false);
    };
  }, []);

  // 冲突时的逐行 diff（del=我的改动独有，add=服务器新版独有）
  const diff = useMemo(
    () => (conflict ? diffLines(draft, conflict.serverContent) : []),
    [conflict, draft],
  );

  const save = async () => {
    setSaving(true);
    setErrorMsg(null);
    try {
      await api.updateEntityMarkdown(entityType, entityId, {
        expectedVersion: baseVersion,
        markdown: draft,
      });
      // 保存成功：先清脏标记（onSaved 会触发退出编辑态的守卫），再失效详情与时间线查询。
      // 查询键必须用规范化类型（design_doc → design）：DetailDrawer 的查询键是规范化后的，
      // 用原始类型失效会 miss，导致保存后回显旧内容（R2 P1）
      dirtyRef.current = false;
      setEditorDirty(false);
      queryClient.invalidateQueries({ queryKey: ['entity', api.normalizeEntityType(entityType), entityId] });
      queryClient.invalidateQueries({ queryKey: ['timeline'] });
      onSaved();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'VERSION_CONFLICT') {
        // 版本冲突：拉取服务端最新版本进入冲突处理面板
        try {
          const server = await api.getEntityDetail(entityType, entityId);
          setConflict({ serverContent: server.markdown ?? '', serverVersion: server.version });
          setRebased(false);
        } catch {
          setErrorMsg('版本冲突，且拉取服务器最新版本失败，请稍后重试');
        }
      } else {
        setErrorMsg(err instanceof Error ? err.message : '保存失败，请重试');
      }
    } finally {
      setSaving(false);
    }
  };

  /** 基于新版本重新应用：保留我的草稿，把保存基线切到服务器最新版本号，再次保存即生效 */
  const rebaseMine = () => {
    if (!conflict) return;
    setBaseVersion(conflict.serverVersion);
    setConflict(null);
    setRebased(true);
  };

  /** 放弃我的修改：直接采用服务器版本内容与版本号（与服务器一致，不算脏） */
  const takeServer = () => {
    if (!conflict) return;
    setDraft(conflict.serverContent, false);
    setBaseVersion(conflict.serverVersion);
    setConflict(null);
    setRebased(false);
  };

  // ---------- 版本冲突面板 ----------
  if (conflict) {
    return (
      <div className="md-editor">
        <div className="conflict-panel">
          <h4 className="conflict-panel__title">版本冲突</h4>
          <p className="conflict-panel__hint">
            服务器上已有新版本 v{conflict.serverVersion}（我的基线是 v{baseVersion}）。
            左侧高亮为我的改动独有内容，右侧高亮为服务器新版独有内容。
          </p>
          <div className="conflict-diff">
            <div className="conflict-diff__pane">
              <div className="conflict-diff__head">我的改动（基于 v{baseVersion}）</div>
              <pre className="conflict-diff__body">
                {diff.filter((l) => l.type !== 'add').map((l, i) => (
                  <span key={i} className={`diff-line diff-line--${l.type}`}>{l.text || ' '}{'\n'}</span>
                ))}
              </pre>
            </div>
            <div className="conflict-diff__pane">
              <div className="conflict-diff__head">服务器新版（v{conflict.serverVersion}）</div>
              <pre className="conflict-diff__body">
                {diff.filter((l) => l.type !== 'del').map((l, i) => (
                  <span key={i} className={`diff-line diff-line--${l.type}`}>{l.text || ' '}{'\n'}</span>
                ))}
              </pre>
            </div>
          </div>
          <div className="md-editor__actions">
            <button className="btn btn--primary" onClick={rebaseMine}>基于新版本重新应用我的修改</button>
            <button className="btn" onClick={takeServer}>采用服务器版本</button>
            <button className="btn" onClick={onCancel}>取消编辑</button>
          </div>
        </div>
      </div>
    );
  }

  // ---------- 常规编辑态 ----------
  return (
    <div className="md-editor">
      <div className="md-editor__toolbar">
        <span className="md-editor__version">基线版本：v{baseVersion}{rebased ? '（已切换到最新，保存即重新应用）' : ''}</span>
        <div className="md-editor__toolbar-btns">
          <button className={`btn btn--sm${preview ? '' : ' btn--active'}`} onClick={() => setPreview(false)}>编辑</button>
          <button className={`btn btn--sm${preview ? ' btn--active' : ''}`} onClick={() => setPreview(true)}>预览</button>
        </div>
      </div>
      {preview ? (
        <div className="md-editor__preview markdown-body">
          <Markdown>{draft || '（空）'}</Markdown>
        </div>
      ) : (
        <textarea
          className="md-editor__textarea"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          spellCheck={false}
          placeholder="输入 Markdown 内容…"
        />
      )}
      {errorMsg && <div className="form-error">{errorMsg}</div>}
      <div className="md-editor__actions">
        <button className="btn btn--primary" disabled={saving} onClick={save}>
          {saving ? '保存中…' : '保存'}
        </button>
        <button className="btn" disabled={saving} onClick={onCancel}>取消</button>
      </div>
    </div>
  );
}

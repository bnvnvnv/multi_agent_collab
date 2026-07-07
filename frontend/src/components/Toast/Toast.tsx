/**
 * 全局 Toast 容器：读取 ui store 的队列，右上角堆叠展示，5s 自动消失、可点击关闭。
 * 由 App 根节点挂载一次，任何模块通过 state/ui 的 toast()/toastApiError() 触发。
 */
import { useUiStore } from '../../state/ui';

export default function ToastContainer() {
  const toasts = useUiStore((s) => s.toasts);
  const dismiss = useUiStore((s) => s.dismissToast);
  if (toasts.length === 0) return null;
  return (
    <div className="toast-stack" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast--${t.tone}`} onClick={() => dismiss(t.id)}>
          <span className="toast__icon" aria-hidden="true">
            {t.tone === 'success' ? '✓' : t.tone === 'error' ? '⚠' : 'ℹ'}
          </span>
          <span className="toast__msg">{t.message}</span>
        </div>
      ))}
    </div>
  );
}

/**
 * 状态徽章：语义状态 → 六色 token + 中文文案。
 * 可访问性：颜色不是唯一信息，始终同时显示文本状态。
 */
import { STATUS_COLORS, STATUS_TEXT_COLORS, statusLabel, statusTone } from '../../utils/status';

interface StatusBadgeProps {
  status: string | undefined | null;
  /** Workflow cards may use product-facing wording without changing the canonical status. */
  label?: string;
  /** small：画布节点内使用的紧凑尺寸 */
  size?: 'normal' | 'small';
}

export default function StatusBadge({ status, label, size = 'normal' }: StatusBadgeProps) {
  const tone = statusTone(status);
  const color = STATUS_COLORS[tone];
  // 文字用加深变体，保证浅色背景上的可读性（点/边保持原状态色）
  const textColor = STATUS_TEXT_COLORS[tone];
  return (
    <span
      className={`status-badge status-badge--${size}`}
      style={{ borderColor: color, color: textColor }}
      data-tone={tone}
    >
      {/* 色点 + 文本，双通道表达状态 */}
      <span className="status-badge__dot" style={{ background: color }} aria-hidden="true" />
      {label ?? statusLabel(status)}
    </span>
  );
}

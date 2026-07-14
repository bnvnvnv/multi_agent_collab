/**
 * Q 版小人（内联 SVG，48x48 设计网格）+ 四态 CSS 动画。
 * 四态：idle 呼吸 / busy 敲键盘循环 / error 顿足冒汗 / celebrate 跳跃撒花。
 * 性能：IntersectionObserver 检测视口外时暂停动画（animation-play-state）。
 * 可访问性：prefers-reduced-motion 时全部动画降级为静态（见 q-avatar.css）。
 */
import { useEffect, useRef } from 'react';
import type { AvatarState } from '../../utils/status';
import './q-avatar.css';

export type AvatarRole = 'dev' | 'test' | 'review';

/** 角色配色（身体/安全帽），用颜色+帽子区分 dev/test/review 三款小人 */
const ROLE_COLORS: Record<AvatarRole, { body: string; hat: string }> = {
  dev: { body: 'var(--primary)', hat: 'var(--c-yellow)' },
  test: { body: 'var(--c-green)', hat: 'var(--primary)' },
  review: { body: 'var(--c-purple)', hat: 'var(--c-orange)' },
};

interface AgentAvatarProps {
  state?: AvatarState;
  role?: AvatarRole;
  size?: number;
  /** 是否戴安全帽（默认戴，区分角色） */
  helmet?: boolean;
  name?: string;
}

/** 模块级共享 IntersectionObserver：视口外的小人统一加 qa-paused 暂停动画 */
let sharedObserver: IntersectionObserver | null = null;
function getObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver === 'undefined') return null;
  if (!sharedObserver) {
    sharedObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        entry.target.classList.toggle('qa-paused', !entry.isIntersecting);
      }
    });
  }
  return sharedObserver;
}

export default function AgentAvatar({
  state = 'idle',
  role = 'dev',
  size = 48,
  helmet = true,
  name,
}: AgentAvatarProps) {
  const rootRef = useRef<HTMLSpanElement>(null);
  const colors = ROLE_COLORS[role];

  // 视口外暂停动画（性能约束：03_NODE_VISUAL_SPEC §3.1）
  useEffect(() => {
    const el = rootRef.current;
    const obs = getObserver();
    if (!el || !obs) return;
    obs.observe(el);
    return () => obs.unobserve(el);
  }, []);

  return (
    <span
      ref={rootRef}
      className={`q-avatar qa-${state}`}
      style={{ width: size, height: size }}
      role="img"
      aria-label={name ? `${name}（${state}）` : `Agent 小人（${state}）`}
      title={name}
    >
      <svg viewBox="0 0 48 48" width="100%" height="100%">
        <g className="qa-figure">
          {/* 阴影 */}
          <ellipse cx="24" cy="44" rx="10" ry="2" fill="var(--c-gray-soft)" />
          {/* 腿 */}
          <rect x="19" y="38" width="4" height="6" rx="2" fill="var(--office-pants)" />
          <rect x="25" y="38" width="4" height="6" rx="2" fill="var(--office-pants)" />
          {/* 身体 */}
          <rect className="qa-body" x="16" y="26" width="16" height="14" rx="7" fill={colors.body} />
          {/* 左右手臂（busy 时敲键盘循环，celebrate 时举起） */}
          <g className="qa-arm qa-arm-l">
            <rect x="11" y="28" width="6" height="4" rx="2" fill={colors.body} />
            <circle cx="11.5" cy="30" r="2" fill="var(--office-skin)" />
          </g>
          <g className="qa-arm qa-arm-r">
            <rect x="31" y="28" width="6" height="4" rx="2" fill={colors.body} />
            <circle cx="36.5" cy="30" r="2" fill="var(--office-skin)" />
          </g>
          {/* busy 态的迷你键盘 */}
          <rect className="qa-keyboard" x="15" y="33" width="18" height="4" rx="1.5" fill="var(--office-monitor)" />
          {/* 头部（busy 时轻微点头） */}
          <g className="qa-head-group">
            <circle className="qa-head" cx="24" cy="15" r="10" fill="var(--office-skin)" />
            {helmet && (
              <path
                className="qa-helmet"
                d="M14.5 13.5 a9.5 8 0 0 1 19 0 l0 1 l-19 0 z"
                fill={colors.hat}
                stroke="var(--border-strong)"
                strokeWidth="0.5"
              />
            )}
            {/* 眼睛与嘴（error 时换成苦脸） */}
            <circle className="qa-eye" cx="20.5" cy="17" r="1.5" fill="#2A2F3A" />
            <circle className="qa-eye" cx="27.5" cy="17" r="1.5" fill="#2A2F3A" />
            <path className="qa-mouth qa-mouth-smile" d="M21 21 q3 2.4 6 0" stroke="#2A2F3A" strokeWidth="1.2" fill="none" strokeLinecap="round" />
            <path className="qa-mouth qa-mouth-sad" d="M21 22.5 q3 -2.2 6 0" stroke="#2A2F3A" strokeWidth="1.2" fill="none" strokeLinecap="round" />
          </g>
          {/* error 态：头顶汗滴 + 红色感叹号 */}
          <path className="qa-sweat" d="M35 8 q2.4 3.2 0 4.6 q-2.4 -1.4 0 -4.6 z" fill="var(--primary)" />
          <text className="qa-exclaim" x="10" y="10" fontSize="9" fontWeight="bold" fill="var(--c-red)">!</text>
        </g>
      </svg>
    </span>
  );
}

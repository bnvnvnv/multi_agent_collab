/**
 * Agent 活动页：在线 Agent 列表（由 SSE agent.online/offline 事件维护）
 * + 全项目实时事件时间线。
 */
import AgentAvatar from '../components/AgentAvatar/AgentAvatar';
import TimelinePanel from '../components/Timeline/TimelinePanel';
import { useCanvasStore } from '../state/canvas';
import { useSessionStore } from '../state/session';
import { formatRelative } from '../utils/time';

export default function AgentActivityPage() {
  const projectId = useSessionStore((s) => s.projectId);
  const onlineAgents = useCanvasStore((s) => s.onlineAgents);
  const sseConnected = useCanvasStore((s) => s.sseConnected);

  if (!projectId) return <div className="page-hint">请先在顶部选择或创建一个项目</div>;

  const agents = Object.entries(onlineAgents);

  return (
    <div className="page">
      <div className="page__head">
        <h2>Agent 活动</h2>
        <span className="chip">{sseConnected ? '实时流已连接' : '实时流未连接（自动重连中）'}</span>
      </div>

      <section className="card agent-online">
        <h3>在线 Agent（{agents.length}）</h3>
        {agents.length === 0 ? (
          <div className="page-hint">暂无在线 Agent（等待 agent.online 事件推送）</div>
        ) : (
          <div className="agent-online__list">
            {agents.map(([name, since]) => (
              <div className="agent-online__item" key={name}>
                <AgentAvatar state="busy" size={40} name={name} />
                <div>
                  <div className="agent-online__name">{name}</div>
                  <div className="agent-online__since">上线于 {formatRelative(since)}</div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="card">
        <h3>项目实时事件流</h3>
        <TimelinePanel projectId={projectId} pageSize={30} />
      </section>
    </div>
  );
}

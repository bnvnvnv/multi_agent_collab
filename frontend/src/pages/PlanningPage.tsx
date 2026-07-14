import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowRight,
  ExternalLink,
  FileCheck,
  ListTodo,
  PenTool,
  Plus,
  Puzzle,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import * as api from '../api/client';
import type {
  Contract,
  ContractType,
  DesignDoc,
  Feature,
  ImpactAreaInput,
  TaskDraftSuggestion,
} from '../api/types';
import StatusBadge from '../components/StatusBadge/StatusBadge';
import { navigate, useHashRoute } from '../hooks/useHashRoute';
import { useSessionStore } from '../state/session';
import { toast, toastApiError } from '../state/ui';

type Stage = 'feature' | 'design' | 'contract' | 'task';

const DEFAULT_CRITERIA = '通过全部关联测试\n代码编写阶段对抗审核通过';
const DEFAULT_IMPACT_AREA: ImpactAreaInput = { areaType: 'path', areaKey: 'src/*', changeType: 'modify' };

const STAGES: Array<{ id: Stage; label: string; icon: typeof Puzzle }> = [
  { id: 'feature', label: '功能清单', icon: Puzzle },
  { id: 'design', label: '设计文档', icon: PenTool },
  { id: 'contract', label: '契约', icon: FileCheck },
  { id: 'task', label: '开发任务', icon: ListTodo },
];

function lines(value: string): string[] {
  return value.split('\n').map((line) => line.trim()).filter(Boolean);
}

function normalizeAcceptanceCriterion(line: string): string {
  return line
    .replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, '')
    .trim()
    .replace(/\s+/g, ' ');
}

function criterionHash(value: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const char of value.normalize('NFKC').toLowerCase()) {
    hash ^= BigInt(char.codePointAt(0) ?? 0);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
}

export function featureAcceptanceCriteriaPayload(markdown: string, requirementId: string): {
  acceptanceCriteria: string[];
  acceptanceCriteriaIds: string[];
} {
  const acceptanceCriteria = lines(markdown)
    .map(normalizeAcceptanceCriterion)
    .filter(Boolean);
  const occurrences = new Map<string, number>();
  const acceptanceCriteriaIds = acceptanceCriteria.map((criterion) => {
    const digest = criterionHash(criterion);
    const occurrence = (occurrences.get(digest) ?? 0) + 1;
    occurrences.set(digest, occurrence);
    return `REQ-${requirementId}:AC-${digest}${occurrence > 1 ? `-${occurrence}` : ''}`;
  });
  return { acceptanceCriteria, acceptanceCriteriaIds };
}

export function buildFeatureCreateInput(input: {
  projectId: string;
  requirementId: string;
  title: string;
  summary: string;
  markdown: string;
}) {
  const criteria = featureAcceptanceCriteriaPayload(input.markdown, input.requirementId);
  return {
    projectId: input.projectId,
    requirementIds: [input.requirementId],
    acceptanceCriteriaIds: criteria.acceptanceCriteriaIds,
    title: input.title.trim(),
    summary: input.summary.trim() || undefined,
    markdown: input.markdown,
    structuredJson: { acceptanceCriteria: criteria.acceptanceCriteria },
  };
}

export function taskFeatureIdsPayload(featureIds: string[]): string[] {
  return [...new Set(featureIds.map((id) => id.trim()).filter(Boolean))];
}

function parseJson(value: string, label: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch {
    throw new Error(`${label}必须是 JSON 对象`);
  }
}

function openEntity(entityType: string, entityId: string): void {
  navigate(`/graph?e=${encodeURIComponent(`${entityType}:${entityId}`)}`);
}

function EntityListItem({
  entityType,
  entity,
  selected,
  onSelect,
}: {
  entityType: string;
  entity: { id: string; title: string; status: string; version: number };
  selected?: boolean;
  onSelect?: () => void;
}) {
  return (
    <article className={`planning-item${selected ? ' is-selected' : ''}`}>
      <button className="planning-item__main" onClick={onSelect ?? (() => openEntity(entityType, entity.id))}>
        <span className="planning-item__title">{entity.title}</span>
        <span className="planning-item__meta">
          <StatusBadge status={entity.status} size="small" />
          <span className="num">v{entity.version}</span>
        </span>
      </button>
      <button
        className="btn btn--sm planning-item__open"
        onClick={() => openEntity(entityType, entity.id)}
        title="打开详情"
        aria-label={`打开${entity.title}详情`}
      >
        <ExternalLink />
      </button>
    </article>
  );
}

function FeatureForm({ projectId, requirementId, onCreated }: {
  projectId: string;
  requirementId: string;
  onCreated: (feature: Feature) => void;
}) {
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [markdown, setMarkdown] = useState('');
  const criteria = featureAcceptanceCriteriaPayload(markdown, requirementId);
  const create = useMutation({
    mutationFn: () => api.createFeature(buildFeatureCreateInput({
      projectId,
      requirementId,
      title: title.trim(),
      summary,
      markdown,
    })),
    onSuccess: (feature) => {
      setTitle('');
      setSummary('');
      setMarkdown('');
      onCreated(feature);
      toast(`功能点「${feature.title}」已创建`, 'success');
    },
    onError: (error) => toastApiError(error, '创建功能点失败'),
  });
  return (
    <div className="planning-form" data-testid="feature-form">
      <h3>新建功能点</h3>
      <label className="form-label">标题</label>
      <input className="input" value={title} onChange={(event) => setTitle(event.target.value)} />
      <label className="form-label">摘要</label>
      <input className="input" value={summary} onChange={(event) => setSummary(event.target.value)} />
      <label className="form-label">验收内容</label>
      <textarea className="input form-textarea planning-form__markdown" value={markdown}
        onChange={(event) => setMarkdown(event.target.value)} />
      <button className="btn btn--primary" disabled={!title.trim() || criteria.acceptanceCriteria.length === 0 || create.isPending}
        onClick={() => create.mutate()}>
        <Plus /> {create.isPending ? '创建中…' : '创建功能点'}
      </button>
    </div>
  );
}

function DesignForm({ projectId, featureId, onCreated }: {
  projectId: string;
  featureId: string;
  onCreated: (design: DesignDoc) => void;
}) {
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [markdown, setMarkdown] = useState('');
  const [structured, setStructured] = useState('{\n  "apis": [],\n  "tables": [],\n  "pages": []\n}');
  const create = useMutation({
    mutationFn: () => api.createDesignDoc({
      projectId,
      featureIds: [featureId],
      title: title.trim(),
      summary: summary.trim() || undefined,
      markdown: markdown.trim() || `# ${title.trim()}`,
      structuredJson: parseJson(structured, '结构化设计'),
    }),
    onSuccess: (design) => {
      setTitle('');
      setSummary('');
      setMarkdown('');
      onCreated(design);
      toast(`设计「${design.title}」已创建`, 'success');
    },
    onError: (error) => toastApiError(error, '创建设计失败'),
  });
  return (
    <div className="planning-form" data-testid="design-form">
      <h3>新建设计</h3>
      <label className="form-label">标题</label>
      <input className="input" value={title} onChange={(event) => setTitle(event.target.value)} />
      <label className="form-label">摘要</label>
      <input className="input" value={summary} onChange={(event) => setSummary(event.target.value)} />
      <label className="form-label">Markdown</label>
      <textarea className="input form-textarea planning-form__markdown" value={markdown}
        onChange={(event) => setMarkdown(event.target.value)} />
      <label className="form-label">结构化设计</label>
      <textarea className="input form-textarea planning-form__json num" value={structured}
        onChange={(event) => setStructured(event.target.value)} spellCheck={false} />
      <button className="btn btn--primary" disabled={!title.trim() || create.isPending}
        onClick={() => create.mutate()}>
        <Plus /> {create.isPending ? '创建中…' : '创建设计'}
      </button>
    </div>
  );
}

function ContractForm({ projectId, designDocId, onCreated }: {
  projectId: string;
  designDocId: string;
  onCreated: (contract: Contract) => void;
}) {
  const [name, setName] = useState('');
  const [contractType, setContractType] = useState<ContractType>('api');
  const [markdown, setMarkdown] = useState('');
  const [schema, setSchema] = useState('{\n  "method": "POST",\n  "path": "/api/example",\n  "requestSchema": {},\n  "responseSchema": {}\n}');
  const create = useMutation({
    mutationFn: () => api.createContract({
      projectId,
      designDocId,
      contractType,
      name: name.trim(),
      markdown,
      schemaJson: parseJson(schema, '契约 Schema'),
    }),
    onSuccess: (contract) => {
      setName('');
      setMarkdown('');
      onCreated(contract);
      toast(`契约「${contract.name}」已创建`, 'success');
    },
    onError: (error) => toastApiError(error, '创建契约失败'),
  });
  return (
    <div className="planning-form" data-testid="contract-form">
      <h3>新建契约</h3>
      <label className="form-label">类型</label>
      <select className="input" value={contractType}
        onChange={(event) => setContractType(event.target.value as ContractType)}>
        <option value="api">API</option>
        <option value="data">数据</option>
        <option value="page">页面</option>
        <option value="job">任务</option>
        <option value="integration">集成</option>
      </select>
      <label className="form-label">名称</label>
      <input className="input" value={name} onChange={(event) => setName(event.target.value)} />
      <label className="form-label">Markdown</label>
      <textarea className="input form-textarea planning-form__markdown" value={markdown}
        onChange={(event) => setMarkdown(event.target.value)} />
      <label className="form-label">Schema JSON</label>
      <textarea className="input form-textarea planning-form__json num" value={schema}
        onChange={(event) => setSchema(event.target.value)} spellCheck={false} />
      <button className="btn btn--primary" disabled={!name.trim() || create.isPending}
        onClick={() => create.mutate()}>
        <Plus /> {create.isPending ? '创建中…' : '创建契约'}
      </button>
    </div>
  );
}

export function TaskForm({
  projectId,
  requirementId,
  features,
  initialFeatureId,
  designDocId,
  contracts,
  existingTasks,
  importedDraft,
  onCreated,
}: {
  projectId: string;
  requirementId: string;
  features: Feature[];
  initialFeatureId: string;
  designDocId?: string;
  contracts: Contract[];
  existingTasks: Array<{ id: string; title: string }>;
  importedDraft: TaskDraftSuggestion | null;
  onCreated: () => void;
}) {
  const [title, setTitle] = useState('');
  const [goal, setGoal] = useState('');
  const [inScope, setInScope] = useState('');
  const [outOfScope, setOutOfScope] = useState('');
  const [criteria, setCriteria] = useState(DEFAULT_CRITERIA);
  const [testRequirements, setTestRequirements] = useState('覆盖正常路径、边界条件与失败路径\n逐条验证完成标准并保存测试证据');
  const [featureIds, setFeatureIds] = useState<string[]>([initialFeatureId]);
  const [priority, setPriority] = useState<'low' | 'medium' | 'high' | 'critical'>('medium');
  const [impactAreas, setImpactAreas] = useState<ImpactAreaInput[]>([{ ...DEFAULT_IMPACT_AREA }]);
  const [baselineIds, setBaselineIds] = useState<string[]>([]);
  const [dependencyIds, setDependencyIds] = useState<string[]>([]);
  const dependencyDraftRef = useRef<TaskDraftSuggestion | null>(null);

  useEffect(() => {
    if (!importedDraft) return;
    setTitle(importedDraft.taskName);
    setGoal(importedDraft.goal);
    setInScope(importedDraft.boundary.inScope.join('\n'));
    setOutOfScope(importedDraft.boundary.outOfScope.join('\n'));
    setCriteria(importedDraft.completionCriteria.join('\n'));
    setTestRequirements(importedDraft.testRequirements.join('\n'));
    setImpactAreas(importedDraft.impactAreas.length ? importedDraft.impactAreas : [{ ...DEFAULT_IMPACT_AREA }]);
  }, [importedDraft]);

  useEffect(() => {
    if (!importedDraft) {
      dependencyDraftRef.current = null;
      return;
    }
    if (dependencyDraftRef.current === importedDraft) return;
    if (importedDraft.dependencies.length > 0 && existingTasks.length === 0) return;
    dependencyDraftRef.current = importedDraft;
    setDependencyIds(existingTasks
      .filter((task) => importedDraft.dependencies.includes(task.title))
      .map((task) => task.id));
  }, [importedDraft, existingTasks]);

  const create = useMutation({
    mutationFn: () => {
      const selectedFeatureIds = taskFeatureIdsPayload(featureIds)
        .filter((id) => features.some((feature) => feature.id === id));
      return api.createTask({
        projectId,
        title: title.trim(),
        goal: goal.trim(),
        markdown: `# ${title.trim()}\n\n${goal.trim()}`,
        boundary: { inScope: lines(inScope), outOfScope: lines(outOfScope) },
        completionCriteria: lines(criteria),
        impactAreas,
        featureIds: selectedFeatureIds,
        requirementIds: [requirementId],
        designDocIds: selectedFeatureIds.length === 1
          && selectedFeatureIds[0] === initialFeatureId
          && designDocId
          ? [designDocId]
          : [],
        contractLinks: baselineIds.map((contractBaselineId) => ({ contractBaselineId })),
        dependencies: dependencyIds.map((dependsOnTaskId) => ({ dependsOnTaskId, dependencyType: 'blocks' })),
        testRequirements: lines(testRequirements),
        deliverables: ['代码变更集', '测试证据', '评审结论'],
        priority,
      });
    },
    onSuccess: (task) => {
      setTitle('');
      setGoal('');
      setInScope('');
      setOutOfScope('');
      setCriteria(DEFAULT_CRITERIA);
      setTestRequirements('覆盖正常路径、边界条件与失败路径\n逐条验证完成标准并保存测试证据');
      setFeatureIds([initialFeatureId]);
      setPriority('medium');
      setImpactAreas([{ ...DEFAULT_IMPACT_AREA }]);
      setBaselineIds([]);
      setDependencyIds([]);
      onCreated();
      toast(`任务「${task.title}」已创建`, 'success');
    },
    onError: (error) => toastApiError(error, '创建任务失败'),
  });

  const updateImpact = (index: number, patch: Partial<ImpactAreaInput>) => {
    setImpactAreas((current) => current.map((area, i) => i === index ? { ...area, ...patch } : area));
  };
  const selectedFeatureIds = taskFeatureIdsPayload(featureIds)
    .filter((id) => features.some((feature) => feature.id === id));
  const valid = Boolean(
    title.trim() && goal.trim() && lines(inScope).length && lines(criteria).length
    && lines(testRequirements).length
    && selectedFeatureIds.length > 0
    && impactAreas.every((area) => area.areaKey.trim()),
  );

  return (
    <div className="planning-form" data-testid="task-form">
      <h3>新建任务契约</h3>
      <div className="planning-form__row">
        <label><span className="form-label">标题</span>
          <input className="input" value={title} onChange={(event) => setTitle(event.target.value)} /></label>
        <label><span className="form-label">优先级</span>
          <select className="input" value={priority}
            onChange={(event) => setPriority(event.target.value as typeof priority)}>
            <option value="critical">P0</option><option value="high">P1</option>
            <option value="medium">P2</option><option value="low">P3</option>
          </select></label>
      </div>
      <fieldset className="planning-checks" data-testid="task-feature-coverage">
        <legend>覆盖功能点（至少 1 个）</legend>
        {features.map((feature) => (
          <label key={feature.id}>
            <input
              type="checkbox"
              checked={selectedFeatureIds.includes(feature.id)}
              onChange={(event) => setFeatureIds((current) => event.target.checked
                ? taskFeatureIdsPayload([...current, feature.id])
                : current.filter((id) => id !== feature.id))}
            />
            <span>{feature.seq != null ? `FEAT-${feature.seq} · ` : ''}{feature.title}</span>
          </label>
        ))}
      </fieldset>
      <label className="form-label">目标</label>
      <textarea className="input form-textarea" value={goal} onChange={(event) => setGoal(event.target.value)} />
      <div className="planning-form__row">
        <label><span className="form-label">范围内</span>
          <textarea className="input form-textarea" value={inScope}
            onChange={(event) => setInScope(event.target.value)} /></label>
        <label><span className="form-label">范围外</span>
          <textarea className="input form-textarea" value={outOfScope}
            onChange={(event) => setOutOfScope(event.target.value)} /></label>
      </div>
      <label className="form-label">完成标准</label>
      <textarea className="input form-textarea" value={criteria} onChange={(event) => setCriteria(event.target.value)} />
      <label className="form-label">测试要求</label>
      <textarea className="input form-textarea" value={testRequirements}
        onChange={(event) => setTestRequirements(event.target.value)} />

      <div className="planning-form__section-head">
        <span className="form-label">影响范围</span>
        <button className="btn btn--sm" onClick={() => setImpactAreas((areas) => [
          ...areas, { areaType: 'path', areaKey: '', changeType: 'modify' },
        ])}><Plus /> 添加</button>
      </div>
      {impactAreas.map((area, index) => (
        <div className="impact-row" key={index}>
          <select className="input" value={area.areaType}
            onChange={(event) => updateImpact(index, { areaType: event.target.value as ImpactAreaInput['areaType'] })}>
            {['api', 'class', 'table', 'page', 'job', 'config', 'path'].map((type) =>
              <option value={type} key={type}>{type}</option>)}
          </select>
          <input className="input" value={area.areaKey} placeholder="标识，例如 POST:/payments"
            onChange={(event) => updateImpact(index, { areaKey: event.target.value })} />
          <select className="input" value={area.changeType}
            onChange={(event) => updateImpact(index, { changeType: event.target.value as ImpactAreaInput['changeType'] })}>
            <option value="create">创建</option><option value="modify">修改</option>
            <option value="delete">删除</option><option value="read">只读</option>
          </select>
          <button className="btn btn--sm" title="删除影响范围" aria-label="删除影响范围"
            disabled={impactAreas.length === 1}
            onClick={() => setImpactAreas((areas) => areas.filter((_, i) => i !== index))}><Trash2 /></button>
        </div>
      ))}

      {contracts.some((contract) => contract.status === 'frozen' && contract.activeBaselineId) && (
        <fieldset className="planning-checks">
          <legend>冻结契约 Baseline</legend>
          {contracts.filter((contract) => contract.status === 'frozen' && contract.activeBaselineId).map((contract) => (
            <label key={contract.id}>
              <input type="checkbox" checked={baselineIds.includes(contract.activeBaselineId!)}
                onChange={(event) => setBaselineIds((current) => event.target.checked
                  ? [...current, contract.activeBaselineId!]
                  : current.filter((id) => id !== contract.activeBaselineId))} />
              {contract.name}
            </label>
          ))}
        </fieldset>
      )}
      {existingTasks.length > 0 && (
        <fieldset className="planning-checks">
          <legend>前置任务</legend>
          {existingTasks.map((task) => (
            <label key={task.id}>
              <input type="checkbox" checked={dependencyIds.includes(task.id)}
                onChange={(event) => setDependencyIds((current) => event.target.checked
                  ? [...current, task.id]
                  : current.filter((id) => id !== task.id))} />
              {task.title}
            </label>
          ))}
        </fieldset>
      )}
      <button className="btn btn--primary" disabled={!valid || create.isPending}
        onClick={() => create.mutate()}>
        <Plus /> {create.isPending ? '创建中…' : '创建任务'}
      </button>
    </div>
  );
}

/**
 * 编辑区占位：把「阶段未解锁 / 先选一项」变成填满面板、说明清楚下一步的空状态。
 * 样式内联而非进 global.css —— 仅本路由使用，随 PlanningPage 懒加载分块走，避免占用全站 CSS 预算。
 */
const EMPTY_STYLES: Record<string, React.CSSProperties> = {
  root: {
    display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
    gap: 10, minHeight: '100%', padding: '44px 24px', textAlign: 'center',
  },
  icon: {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    width: 52, height: 52, marginBottom: 2, borderRadius: 14,
    background: 'var(--surface-2)', color: 'var(--text-faint)',
  },
  title: { fontSize: 15, fontWeight: 600, color: 'var(--text)' },
  desc: { maxWidth: 360, fontSize: 13, lineHeight: 1.6, color: 'var(--text-sub)' },
  actions: { display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 8, marginTop: 6 },
};

function EditorEmpty({ icon: Icon, title, desc, action }: {
  icon: LucideIcon;
  title: string;
  desc?: string;
  action?: React.ReactNode;
}) {
  return (
    <div style={EMPTY_STYLES.root}>
      <span style={EMPTY_STYLES.icon}><Icon /></span>
      <div style={EMPTY_STYLES.title}>{title}</div>
      {desc && <div style={EMPTY_STYLES.desc}>{desc}</div>}
      {action && <div style={EMPTY_STYLES.actions}>{action}</div>}
    </div>
  );
}

export default function PlanningPage() {
  const projectId = useSessionStore((state) => state.projectId);
  const route = useHashRoute();
  const queryClient = useQueryClient();
  const [stage, setStage] = useState<Stage>('feature');
  const [requirementId, setRequirementId] = useState(route.query.get('requirement') ?? '');
  const [featureId, setFeatureId] = useState('');
  const [designDocId, setDesignDocId] = useState('');
  const [splitDrafts, setSplitDrafts] = useState<TaskDraftSuggestion[]>([]);
  const [importedDraft, setImportedDraft] = useState<TaskDraftSuggestion | null>(null);
  const requestedRequirementId = route.query.get('requirement') ?? '';
  const previousRequestedRequirementId = useRef(requestedRequirementId);

  const resetDownstream = () => {
    setFeatureId('');
    setDesignDocId('');
    setSplitDrafts([]);
    setImportedDraft(null);
  };

  useEffect(() => {
    if (previousRequestedRequirementId.current === requestedRequirementId) return;
    previousRequestedRequirementId.current = requestedRequirementId;
    if (!requestedRequirementId || requestedRequirementId === requirementId) return;
    setRequirementId(requestedRequirementId);
    resetDownstream();
  }, [requestedRequirementId]);

  const requirements = useQuery({
    queryKey: ['requirements', projectId],
    queryFn: () => api.listRequirements(projectId!),
    enabled: !!projectId,
  });
  useEffect(() => {
    const items = requirements.data?.items;
    if (!items) return;
    if (items.some((item) => item.id === requirementId)) return;
    const nextRequirementId = items[0]?.id ?? '';
    if (nextRequirementId === requirementId) return;
    setRequirementId(nextRequirementId);
    resetDownstream();
  }, [requirementId, requirements.data]);

  const features = useQuery({
    queryKey: ['planning', 'features', projectId, requirementId],
    queryFn: () => api.listFeatures(projectId!, requirementId),
    enabled: !!projectId && !!requirementId,
  });
  useEffect(() => {
    const items = features.data?.items ?? [];
    if (!items.some((item) => item.id === featureId)) {
      const nextFeatureId = items[0]?.id ?? '';
      if (nextFeatureId === featureId) return;
      setFeatureId(nextFeatureId);
      setDesignDocId('');
      setSplitDrafts([]);
      setImportedDraft(null);
    }
  }, [features.data, featureId]);

  const designs = useQuery({
    queryKey: ['planning', 'designs', projectId, featureId],
    queryFn: () => api.listDesignDocs(projectId!, featureId),
    enabled: !!projectId && !!featureId,
  });
  useEffect(() => {
    const items = designs.data?.items ?? [];
    if (!items.some((item) => item.id === designDocId)) {
      const nextDesignDocId = items[0]?.id ?? '';
      if (nextDesignDocId === designDocId) return;
      setDesignDocId(nextDesignDocId);
      setSplitDrafts([]);
      setImportedDraft(null);
    }
  }, [designs.data, designDocId]);

  const contracts = useQuery({
    queryKey: ['planning', 'contracts', projectId, designDocId],
    queryFn: () => api.listContracts(projectId!, { designDocId }),
    enabled: !!projectId && !!designDocId,
  });
  const tasks = useQuery({
    queryKey: ['planning', 'tasks', projectId, requirementId],
    queryFn: () => api.listTasks(projectId!, { requirementId }),
    enabled: !!projectId && !!requirementId,
  });
  const analysisReview = useQuery({
    queryKey: ['stage-review', 'requirement', requirementId, 'analysis'],
    queryFn: () => api.getRequirementStageReviewSummary(requirementId, 'analysis'),
    enabled: !!projectId && !!requirementId,
  });
  const designReview = useQuery({
    queryKey: ['stage-review', 'requirement', requirementId, 'design'],
    queryFn: () => api.getRequirementStageReviewSummary(requirementId, 'design'),
    enabled: !!projectId && !!requirementId,
  });

  const selectedRequirement = requirements.data?.items.find((item) => item.id === requirementId);
  const selectedFeature = features.data?.items.find((item) => item.id === featureId);
  const selectedDesign = designs.data?.items.find((item) => item.id === designDocId);
  const analysisApproved = analysisReview.data?.review.effectiveStatus === 'approved'
    && analysisReview.data.review.isCurrent === true;
  const designApproved = designReview.data?.review.effectiveStatus === 'approved'
    && designReview.data.review.isCurrent === true;
  const artifactEntryAllowed = stage === 'task' ? designApproved : analysisApproved;
  const requiredWorkflowStage = stage === 'task' ? 'design' : 'analysis';
  const requiredWorkflowLabel = stage === 'task' ? '需求设计' : '需求分析';
  const counts = useMemo(() => ({
    feature: features.data?.total ?? 0,
    design: designs.data?.total ?? 0,
    contract: contracts.data?.total ?? 0,
    task: tasks.data?.total ?? 0,
  }), [features.data, designs.data, contracts.data, tasks.data]);

  const refresh = async (kind: Stage) => {
    await queryClient.invalidateQueries({ queryKey: ['planning', `${kind}s`] });
    await queryClient.invalidateQueries({ queryKey: ['canvas', projectId] });
  };

  const split = useMutation({
    mutationFn: () => api.suggestTaskSplit(designDocId),
    onSuccess: (result) => {
      const strategy = result.strategies.find((item) => item.strategy === result.recommended) ?? result.strategies[0];
      setSplitDrafts(strategy?.suggestions ?? []);
    },
    onError: (error) => toastApiError(error, '生成拆分建议失败'),
  });

  if (!projectId) return <div className="page-hint">请先在顶部选择或创建一个项目</div>;
  if (requirements.data && requirements.data.items.length === 0) {
    return (
      <div className="page planning-empty">
        <h2>规划工作台</h2>
        <button className="btn btn--primary" onClick={() => navigate('/requirements')}>
          <Plus /> 新建需求
        </button>
      </div>
    );
  }

  return (
    <div className="page page--wide planning-page">
      <header className="planning-head">
        <div>
          <h2>规划工作台</h2>
          <div className="planning-path">
            <span>{selectedRequirement?.title ?? '选择需求'}</span>
            {selectedFeature && <><ArrowRight /><span>{selectedFeature.title}</span></>}
            {selectedDesign && <><ArrowRight /><span>{selectedDesign.title}</span></>}
          </div>
        </div>
        <select className="input planning-head__requirement" value={requirementId}
          onChange={(event) => {
            setRequirementId(event.target.value);
            resetDownstream();
          }} aria-label="选择需求">
          {(requirements.data?.items ?? []).map((item) =>
            <option value={item.id} key={item.id}>{item.title}</option>)}
        </select>
      </header>

      <nav className="planning-stages" aria-label="设计与拆分产物">
        {STAGES.map((item) => (
          <button key={item.id} className={`planning-stage${stage === item.id ? ' is-active' : ''}`}
            data-testid={`planning-stage-${item.id}`}
            aria-current={stage === item.id ? 'step' : undefined}
            onClick={() => setStage(item.id)}>
            <item.icon /><span>{item.label}</span><span className="planning-stage__count num">{counts[item.id]}</span>
          </button>
        ))}
      </nav>

      <div className="planning-workspace">
        <section className="planning-list" aria-label={`${stage}列表`}>
          {stage === 'feature' && (features.data?.items ?? []).map((item) => (
            <EntityListItem key={item.id} entityType="feature" entity={item}
              selected={item.id === featureId} onSelect={() => {
                setFeatureId(item.id);
                setDesignDocId('');
                setSplitDrafts([]);
                setImportedDraft(null);
              }} />
          ))}
          {stage === 'design' && (designs.data?.items ?? []).map((item) => (
            <EntityListItem key={item.id} entityType="design" entity={item}
              selected={item.id === designDocId} onSelect={() => {
                setDesignDocId(item.id);
                setSplitDrafts([]);
                setImportedDraft(null);
              }} />
          ))}
          {stage === 'contract' && (contracts.data?.items ?? []).map((item) => (
            <EntityListItem key={item.id} entityType="contract"
              entity={{ ...item, title: item.name }} />
          ))}
          {stage === 'task' && (tasks.data?.items ?? []).map((item) => (
            <EntityListItem key={item.id} entityType="task" entity={item} />
          ))}
          {counts[stage] === 0 && <div className="planning-list__empty">暂无{STAGES.find((item) => item.id === stage)?.label}</div>}
        </section>

        <section className="planning-editor">
          {!artifactEntryAllowed ? (
            <EditorEmpty
              icon={ShieldCheck}
              title={`先通过${requiredWorkflowLabel}评审`}
              desc={`这一阶段的产物要等「${requiredWorkflowLabel}」在图谱里完成对抗评审并通过后才能录入。去图谱推进评审，通过后这里会自动解锁。`}
              action={(
                <button className="btn btn--primary" onClick={() => navigate(
                  `/graph?e=${encodeURIComponent(`requirement:${requirementId}`)}&ws=${requiredWorkflowStage}`,
                )}>
                  <ExternalLink /> 打开{requiredWorkflowLabel}
                </button>
              )}
            />
          ) : (
            <>
              {stage === 'feature' && requirementId && (
                <FeatureForm projectId={projectId} requirementId={requirementId}
                  onCreated={(feature) => { void refresh('feature').then(() => setFeatureId(feature.id)); }} />
              )}
              {stage === 'design' && (featureId ? (
                <DesignForm projectId={projectId} featureId={featureId}
                  onCreated={(design) => { void refresh('design').then(() => setDesignDocId(design.id)); }} />
              ) : <EditorEmpty icon={Puzzle} title="先选择一个功能点" desc="在左侧选中或新建功能点后，这里会显示对应的设计录入表单。" />)}
              {stage === 'contract' && (designDocId ? (
                <ContractForm projectId={projectId} designDocId={designDocId}
                  onCreated={() => void refresh('contract')} />
              ) : <EditorEmpty icon={PenTool} title="先选择一个设计" desc="在左侧选中或新建设计文档后，这里会显示契约录入表单。" />)}
              {stage === 'task' && (featureId ? (
                <>
                  {designDocId && (
                    <div className="split-tools">
                      <button className="btn" disabled={split.isPending} onClick={() => split.mutate()}>
                        <Sparkles /> {split.isPending ? '生成中…' : '生成拆分建议'}
                      </button>
                      {splitDrafts.length > 0 && (
                        <div className="split-drafts">
                          {splitDrafts.map((draft, index) => (
                            <button key={`${draft.taskName}-${index}`} className="split-draft"
                              onClick={() => setImportedDraft(draft)}>
                              <span>{draft.taskName}</span>
                              <span className="split-draft__meta">{draft.estimatedHours}h · {draft.estimatedComplexity}</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                  <TaskForm
                    key={`${requirementId}:${featureId}:${designDocId || 'no-design'}`}
                    projectId={projectId}
                    requirementId={requirementId}
                    features={features.data?.items ?? []}
                    initialFeatureId={featureId}
                    designDocId={designDocId || undefined}
                    contracts={contracts.data?.items ?? []}
                    existingTasks={(tasks.data?.items ?? []).map(({ id, title }) => ({ id, title }))}
                    importedDraft={importedDraft}
                    onCreated={() => {
                      setImportedDraft(null);
                      void refresh('task');
                    }}
                  />
                </>
              ) : <EditorEmpty icon={Puzzle} title="先选择一个功能点" desc="在左侧选中或新建功能点后，这里会显示任务拆分与录入表单。" />)}
            </>
          )}
        </section>
      </div>
    </div>
  );
}

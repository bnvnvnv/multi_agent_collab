import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Queryable } from '../../database/db.js';
import { Errors } from '../../common/errors.js';

export const SEARCH_ENTITY_TYPES = [
  'requirement',
  'feature',
  'task',
  'issue',
  'change_request',
] as const;

export type SearchEntityType = (typeof SEARCH_ENTITY_TYPES)[number];

export interface SearchParams {
  projectId: string;
  query: string;
  types: SearchEntityType[];
  limit: number;
  cursor?: string;
}

export interface SearchResultItem {
  entityType: SearchEntityType;
  entityId: string;
  projectId: string;
  seq: number;
  title: string;
  summary: string | null;
  status: string;
}

export interface SearchResponse {
  items: SearchResultItem[];
  nextCursor: string | null;
}

interface SearchRow {
  entity_type: SearchEntityType;
  entity_id: string;
  project_id: string;
  seq: number;
  title: string;
  summary: string | null;
  status: string;
  exact_match: 0 | 1;
  score: number;
}

const cursorSchema = z.object({
  v: z.literal(1),
  signature: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  exactMatch: z.union([z.literal(0), z.literal(1)]),
  score: z.number().int().nonnegative(),
  entityType: z.enum(SEARCH_ENTITY_TYPES),
  seq: z.number().int().positive(),
  entityId: z.string().uuid(),
}).strict();

type SearchCursor = z.infer<typeof cursorSchema>;

const SEARCH_SOURCES: Record<SearchEntityType, { table: string; summary: string; active: string }> = {
  requirement: { table: 'requirements', summary: 'summary', active: 'deleted_at IS NULL' },
  feature: { table: 'features', summary: 'summary', active: 'deleted_at IS NULL' },
  task: { table: 'tasks', summary: 'summary', active: 'deleted_at IS NULL' },
  issue: { table: 'issues', summary: 'description', active: 'TRUE' },
  change_request: { table: 'change_requests', summary: 'description', active: 'TRUE' },
};

const REF_TYPES: Record<string, SearchEntityType> = {
  REQ: 'requirement',
  FEAT: 'feature',
  TASK: 'task',
  ISS: 'issue',
  CR: 'change_request',
};

function parseShortRef(query: string): { type: SearchEntityType; seq: number } | null {
  const match = /^(REQ|FEAT|TASK|ISS|CR)-?([1-9][0-9]*)$/i.exec(query);
  if (!match) return null;
  const seq = Number(match[2]);
  if (!Number.isSafeInteger(seq) || seq > 2_147_483_647) return null;
  return { type: REF_TYPES[match[1].toUpperCase()], seq };
}

function querySignature(params: Pick<SearchParams, 'projectId' | 'query' | 'types'>): string {
  return createHash('sha256')
    .update(JSON.stringify([params.projectId, params.query.toLowerCase(), params.types]))
    .digest('base64url');
}

function decodeCursor(encoded: string | undefined, expectedSignature: string): SearchCursor | null {
  if (!encoded) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw Errors.validation('cursor 格式无效');
  try {
    const parsed = cursorSchema.parse(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')));
    if (parsed.signature !== expectedSignature) {
      throw Errors.validation('cursor 与当前项目、查询或类型过滤不匹配');
    }
    return parsed;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'VALIDATION_ERROR') throw error;
    throw Errors.validation('cursor 格式无效');
  }
}

function encodeCursor(row: SearchRow, signature: string): string {
  return Buffer.from(JSON.stringify({
    v: 1,
    signature,
    exactMatch: row.exact_match,
    score: row.score,
    entityType: row.entity_type,
    seq: row.seq,
    entityId: row.entity_id,
  } satisfies SearchCursor)).toString('base64url');
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, '\\$&');
}

function sourceQuery(type: SearchEntityType): string {
  const source = SEARCH_SOURCES[type];
  const summary = `COALESCE(${source.summary}, '')`;
  return `
    SELECT
      '${type}'::text AS entity_type,
      id AS entity_id,
      project_id,
      seq,
      title,
      NULLIF(${summary}, '') AS summary,
      status,
      CASE WHEN $4::text = '${type}' AND seq = $5::integer THEN 1 ELSE 0 END AS exact_match,
      CASE
        WHEN $4::text = '${type}' AND seq = $5::integer THEN 1000000
        WHEN lower(title) LIKE $2 ESCAPE '\\' THEN 800000
        WHEN lower(${summary}) LIKE $2 ESCAPE '\\' THEN 600000
        ELSE GREATEST(
          (similarity(lower(title), $3) * 100000)::integer,
          (similarity(lower(${summary}), $3) * 90000)::integer
        )
      END AS score
    FROM ${source.table}
    WHERE project_id = $1
      AND ${source.active}
      AND (
        ($4::text = '${type}' AND seq = $5::integer)
        OR lower(title) LIKE $2 ESCAPE '\\'
        OR lower(${summary}) LIKE $2 ESCAPE '\\'
        OR lower(title) % $3
        OR lower(${summary}) % $3
      )`;
}

export async function searchProject(db: Queryable, params: SearchParams): Promise<SearchResponse> {
  const normalizedQuery = params.query.toLowerCase();
  const signature = querySignature(params);
  const cursor = decodeCursor(params.cursor, signature);
  const shortRef = parseShortRef(params.query);
  const matches = params.types.map(sourceQuery).join('\nUNION ALL\n');
  const values: unknown[] = [
    params.projectId,
    `%${escapeLike(normalizedQuery)}%`,
    normalizedQuery,
    shortRef?.type ?? null,
    shortRef?.seq ?? null,
    cursor?.exactMatch ?? null,
    cursor?.score ?? null,
    cursor?.entityType ?? null,
    cursor?.seq ?? null,
    cursor?.entityId ?? null,
    params.limit + 1,
  ];

  const result = await db.query<SearchRow>(
    `WITH matches AS (${matches})
     SELECT entity_type, entity_id, project_id, seq, title, summary, status, exact_match, score
     FROM matches
     WHERE $6::integer IS NULL OR (
       exact_match < $6::integer
       OR (exact_match = $6::integer AND score < $7::integer)
       OR (exact_match = $6::integer AND score = $7::integer AND entity_type > $8::text)
       OR (exact_match = $6::integer AND score = $7::integer AND entity_type = $8::text AND seq > $9::integer)
       OR (exact_match = $6::integer AND score = $7::integer AND entity_type = $8::text
           AND seq = $9::integer AND entity_id > $10::uuid)
     )
     ORDER BY exact_match DESC, score DESC, entity_type ASC, seq ASC, entity_id ASC
     LIMIT $11`,
    values,
  );

  const hasMore = result.rows.length > params.limit;
  const rows = hasMore ? result.rows.slice(0, params.limit) : result.rows;
  const last = rows.at(-1);
  return {
    items: rows.map((row) => ({
      entityType: row.entity_type,
      entityId: row.entity_id,
      projectId: row.project_id,
      seq: row.seq,
      title: row.title,
      summary: row.summary,
      status: row.status,
    })),
    nextCursor: hasMore && last ? encodeCursor(last, signature) : null,
  };
}

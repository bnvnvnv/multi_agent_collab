import { Router } from 'express';
import { z } from 'zod';
import { assertProjectRole } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody } from '../../common/http.js';
import { getPool } from '../../database/db.js';
import { SEARCH_ENTITY_TYPES, searchProject, type SearchEntityType } from './search.service.js';

export const searchRouter = Router();

const rawSearchQuerySchema = z.object({
  projectId: z.string().uuid(),
  q: z.string().trim().min(1).max(200),
  types: z.string().min(1).max(200).optional(),
  limit: z.string().regex(/^(?:[1-9]|[1-4][0-9]|50)$/).optional(),
  cursor: z.string().min(1).max(1024).optional(),
}).strict();

function parseTypes(value: string | undefined): SearchEntityType[] {
  if (value === undefined) return [...SEARCH_ENTITY_TYPES];
  const requested = value.split(',');
  if (requested.some((type) => !SEARCH_ENTITY_TYPES.includes(type as SearchEntityType))) {
    throw Errors.validation('types 包含不支持的实体类型', { allowed: SEARCH_ENTITY_TYPES });
  }
  if (new Set(requested).size !== requested.length) {
    throw Errors.validation('types 不允许重复');
  }
  const selected = new Set(requested as SearchEntityType[]);
  return SEARCH_ENTITY_TYPES.filter((type) => selected.has(type));
}

searchRouter.get(
  '/search',
  h(async (req, res) => {
    const query = parseBody(rawSearchQuerySchema, req.query);
    const types = parseTypes(query.types);
    await assertProjectRole(getPool(), req.auth, query.projectId, 'read');
    res.json(await searchProject(getPool(), {
      projectId: query.projectId,
      query: query.q,
      types,
      limit: query.limit ? Number(query.limit) : 12,
      cursor: query.cursor,
    }));
  }),
);

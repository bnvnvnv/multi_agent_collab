export type RepositoryPathScope =
  | { kind: 'exact'; value: string }
  | { kind: 'subtree'; value: string }
  | { kind: 'prefix'; value: string };

function isSafeRepositoryPath(value: string, allowEmpty = false): boolean {
  if ((!value && !allowEmpty) || value.includes('\\') || value.includes('\0') || value.startsWith('/')) return false;
  if (!value) return true;
  return value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/**
 * Parse the deliberately small repository-path scope language.
 * `dir/*` and `dir/**` both mean the full subtree (the historical spec treats `*`
 * as recursive); a lone terminal `*` remains a prefix glob for compatibility.
 * Interior or repeated wildcard syntax is rejected as unprovable.
 */
export function parseRepositoryPathScope(raw: string): RepositoryPathScope | null {
  if (typeof raw !== 'string' || !raw) return null;
  if (raw.endsWith('/**')) {
    const value = raw.slice(0, -3);
    return !value.includes('*') && isSafeRepositoryPath(value) ? { kind: 'subtree', value } : null;
  }
  if (raw.endsWith('/*')) {
    const value = raw.slice(0, -2);
    return !value.includes('*') && isSafeRepositoryPath(value) ? { kind: 'subtree', value } : null;
  }
  if (raw.endsWith('*')) {
    const value = raw.slice(0, -1);
    return !value.includes('*') && isSafeRepositoryPath(value, true) ? { kind: 'prefix', value } : null;
  }
  return !raw.includes('*') && isSafeRepositoryPath(raw) ? { kind: 'exact', value: raw } : null;
}

export function repositoryPathScopeCoversFile(scopeRaw: string, file: string): boolean {
  const scope = parseRepositoryPathScope(scopeRaw);
  if (!scope || !isSafeRepositoryPath(file) || file.includes('*')) return false;
  if (scope.kind === 'exact') return file === scope.value;
  if (scope.kind === 'subtree') return file.startsWith(`${scope.value}/`);
  return file.startsWith(scope.value);
}

/** Directional containment: every path selected by `candidateRaw` is selected by `declaredRaw`. */
export function repositoryPathScopeCoversScope(declaredRaw: string, candidateRaw: string): boolean {
  const declared = parseRepositoryPathScope(declaredRaw);
  const candidate = parseRepositoryPathScope(candidateRaw);
  if (!declared || !candidate) return false;
  if (candidate.kind === 'exact') return repositoryPathScopeCoversFile(declaredRaw, candidate.value);
  if (declared.kind === 'exact') return false;
  if (declared.kind === 'prefix') {
    const candidatePrefix = candidate.kind === 'subtree' ? `${candidate.value}/` : candidate.value;
    return candidatePrefix.startsWith(declared.value);
  }
  if (candidate.kind === 'subtree') {
    return candidate.value === declared.value || candidate.value.startsWith(`${declared.value}/`);
  }
  return candidate.value.startsWith(`${declared.value}/`);
}

/** Symmetric intersection for conflict detection. */
export function repositoryPathScopesOverlap(aRaw: string, bRaw: string): boolean {
  const a = parseRepositoryPathScope(aRaw);
  const b = parseRepositoryPathScope(bRaw);
  if (!a || !b) return false;
  if (a.kind === 'exact') return repositoryPathScopeCoversFile(bRaw, a.value);
  if (b.kind === 'exact') return repositoryPathScopeCoversFile(aRaw, b.value);
  if (a.kind === 'subtree' && b.kind === 'subtree') {
    return a.value === b.value
      || a.value.startsWith(`${b.value}/`)
      || b.value.startsWith(`${a.value}/`);
  }
  if (a.kind === 'prefix' && b.kind === 'prefix') {
    return a.value.startsWith(b.value) || b.value.startsWith(a.value);
  }
  const subtree = (a.kind === 'subtree' ? a : b) as Extract<RepositoryPathScope, { kind: 'subtree' }>;
  const prefix = (a.kind === 'prefix' ? a : b) as Extract<RepositoryPathScope, { kind: 'prefix' }>;
  const subtreePrefix = `${subtree.value}/`;
  return subtreePrefix.startsWith(prefix.value) || prefix.value.startsWith(subtreePrefix);
}

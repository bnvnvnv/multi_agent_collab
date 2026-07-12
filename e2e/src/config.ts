const DEFAULT_E2E_DATABASE = 'collab_e2e';
const DEFAULT_EMBEDDED_PORT = readPort(process.env.EMBEDDED_PG_PORT ?? '5433', 'EMBEDDED_PG_PORT');

export const E2E_DATABASE_NAME = process.env.E2E_DATABASE_NAME?.trim() || DEFAULT_E2E_DATABASE;
export const E2E_PORT = readPort(process.env.E2E_PORT ?? '3100', 'E2E_PORT');
export const E2E_HOST = process.env.E2E_HOST?.trim() || '127.0.0.1';
export const BASE_URL = `http://${E2E_HOST}:${E2E_PORT}/api/v1`;

const explicitTestUrl = process.env.E2E_DATABASE_URL?.trim() || process.env.TEST_DATABASE_URL?.trim();
const externalBaseUrl = process.env.DATABASE_URL?.trim();
const embeddedBaseUrl = `postgresql://collab:collab@127.0.0.1:${DEFAULT_EMBEDDED_PORT}/collab`;

/** 只有三个外部数据库变量都缺失时，harness 才负责启动嵌入式 PostgreSQL。 */
export const USES_EMBEDDED_DATABASE = !explicitTestUrl && !externalBaseUrl;

/**
 * E2E_DATABASE_URL/TEST_DATABASE_URL 是明确的测试库，原样使用；DATABASE_URL 只提供
 * 服务端与凭证，数据库名替换成隔离的 collab_e2e，避免清理应用库。
 */
export const DATABASE_URL = explicitTestUrl ?? withDatabase(externalBaseUrl ?? embeddedBaseUrl, E2E_DATABASE_NAME);

function withDatabase(connectionString: string, databaseName: string): string {
  const parsed = parsePostgresUrl(connectionString);
  parsed.pathname = `/${encodeURIComponent(databaseName)}`;
  return parsed.toString();
}

export function databaseTarget(connectionString: string): {
  adminUrl: string;
  databaseName: string;
  safeLabel: string;
} {
  const parsed = parsePostgresUrl(connectionString);
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (!databaseName || ['postgres', 'template0', 'template1'].includes(databaseName)) {
    throw new Error(`E2E 数据库名不安全: ${databaseName || '（空）'}`);
  }
  const safeLabel = `${parsed.hostname}:${parsed.port || '5432'}/${databaseName}`;
  parsed.pathname = '/postgres';
  return { adminUrl: parsed.toString(), databaseName, safeLabel };
}

function parsePostgresUrl(connectionString: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch (cause) {
    throw new Error('E2E_DATABASE_URL/TEST_DATABASE_URL/DATABASE_URL 必须是合法 URL', { cause });
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`测试数据库 URL 必须使用 postgres/postgresql 协议，实际为 ${parsed.protocol}`);
  }
  return parsed;
}

function readPort(value: string, name: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`${name} 必须是 1-65535 的整数，实际为 ${value}`);
  }
  return port;
}

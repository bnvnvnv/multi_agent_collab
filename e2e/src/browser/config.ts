const DATABASE_NAME = readDatabaseName(process.env.BROWSER_DATABASE_NAME?.trim() || 'collab_browser');
const EMBEDDED_PORT = readPort(process.env.EMBEDDED_PG_PORT ?? '5433', 'EMBEDDED_PG_PORT');

export const BROWSER_BACKEND_PORT = readPort(
  process.env.BROWSER_BACKEND_PORT ?? '3200',
  'BROWSER_BACKEND_PORT',
);
export const BROWSER_VITE_PORT = readPort(process.env.BROWSER_VITE_PORT ?? '4175', 'BROWSER_VITE_PORT');
export const BROWSER_HOST = process.env.BROWSER_HOST?.trim() || '127.0.0.1';
export const BROWSER_APP_URL = `http://${BROWSER_HOST}:${BROWSER_VITE_PORT}`;
export const BROWSER_API_URL = `http://${BROWSER_HOST}:${BROWSER_BACKEND_PORT}/api/v1`;

const externalDatabaseUrl =
  process.env.BROWSER_DATABASE_URL?.trim()
  || process.env.TEST_DATABASE_URL?.trim()
  || process.env.E2E_DATABASE_URL?.trim()
  || process.env.DATABASE_URL?.trim();
const sourceDatabaseUrl = externalDatabaseUrl
  || `postgresql://collab:collab@127.0.0.1:${EMBEDDED_PORT}/collab`;

export const USES_EMBEDDED_BROWSER_DATABASE = !externalDatabaseUrl;
export const BROWSER_DATABASE_URL = withDatabase(sourceDatabaseUrl, DATABASE_NAME);
export const BROWSER_DATABASE_TARGET = databaseTarget(BROWSER_DATABASE_URL);

function withDatabase(connectionString: string, databaseName: string): string {
  const parsed = parsePostgresUrl(connectionString);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

function databaseTarget(connectionString: string): {
  adminUrl: string;
  databaseName: string;
  safeLabel: string;
} {
  const parsed = parsePostgresUrl(connectionString);
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (databaseName !== DATABASE_NAME) {
    throw new Error(`浏览器测试数据库必须是 ${DATABASE_NAME}，实际为 ${databaseName || '空'}`);
  }
  const safeLabel = `${parsed.hostname}:${parsed.port || '5432'}/${databaseName}`;
  parsed.pathname = '/postgres';
  return { adminUrl: parsed.toString(), databaseName, safeLabel };
}

function parsePostgresUrl(connectionString: string): URL {
  const parsed = new URL(connectionString);
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    throw new Error(`浏览器测试数据库必须使用 postgres/postgresql，实际为 ${parsed.protocol}`);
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

function readDatabaseName(value: string): string {
  if (!/^collab_browser(?:_[a-z0-9_]+)?$/.test(value)) {
    throw new Error(`BROWSER_DATABASE_NAME 必须使用 collab_browser 前缀，实际为 ${value}`);
  }
  return value;
}

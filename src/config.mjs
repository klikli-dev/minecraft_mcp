import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export function normalizeBaseUrl(address, label = 'MINECRAFT_MCP_URL') {
  // Never echo a malformed URL: it may contain credentials.
  const url = URL.canParse(address) ? new URL(address) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error(`${label} must be an http(s) base URL without credentials, query or fragment`);
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

function parseStaticInstances(raw) {
  if (!raw || !raw.trim()) return [];
  const trimmed = raw.trim();
  const jsonText = (trimmed.startsWith('[') || trimmed.startsWith('{'))
    ? trimmed
    : readFileSync(resolve(trimmed), 'utf8');
  const parsed = JSON.parse(jsonText);
  const items = Array.isArray(parsed) ? parsed : [parsed];
  return items.map((entry, idx) => {
    if (!entry || typeof entry !== 'object') throw new Error(`Invalid MINECRAFT_MCP_INSTANCES entry at index ${idx}`);
    const url = normalizeBaseUrl(String(entry.url ?? ''), `MINECRAFT_MCP_INSTANCES[${idx}].url`);
    const token = typeof entry.token === 'string' ? entry.token : '';
    const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : `static-${idx + 1}`;
    const key = typeof entry.key === 'string' && entry.key.trim() ? entry.key.trim() : name;
    return {
      key,
      name,
      url,
      token,
      gameDir: typeof entry.gameDir === 'string' ? entry.gameDir : undefined,
      source: 'static'
    };
  });
}

export function readConfig(env = process.env, cli = {}) {
  const hasLegacyUrl = Object.hasOwn(env, 'MINECRAFT_MCP_URL') && env.MINECRAFT_MCP_URL !== undefined;
  const hasLegacyToken = Object.hasOwn(env, 'MINECRAFT_MCP_TOKEN') && env.MINECRAFT_MCP_TOKEN !== undefined;
  const hasLegacyEnv = hasLegacyUrl || hasLegacyToken;

  const legacyTarget = hasLegacyEnv ? {
    key: 'configured',
    name: 'configured',
    url: normalizeBaseUrl(env.MINECRAFT_MCP_URL ?? 'http://127.0.0.1:28473/'),
    token: env.MINECRAFT_MCP_TOKEN ?? '',
    source: 'env'
  } : null;

  let discoveryEnabled = true;
  if (env.MINECRAFT_MCP_DISCOVERY === '0' || env.MINECRAFT_MCP_DISCOVERY === 'false') {
    discoveryEnabled = false;
  } else if (hasLegacyEnv && env.MINECRAFT_MCP_DISCOVERY !== '1' && env.MINECRAFT_MCP_DISCOVERY !== 'true') {
    // Preserve test isolation & explicit single-target configs.
    discoveryEnabled = false;
  }

  const registryDir = env.MINECRAFT_MCP_REGISTRY_DIR?.trim()
    ? resolve(env.MINECRAFT_MCP_REGISTRY_DIR.trim())
    : join(homedir(), '.minecraft_mcp', 'instances');
  const leaseDir = env.MINECRAFT_MCP_LEASE_DIR?.trim()
    ? resolve(env.MINECRAFT_MCP_LEASE_DIR.trim())
    : join(dirname(registryDir), 'leases');

  const staticInstances = parseStaticInstances(env.MINECRAFT_MCP_INSTANCES);
  const defaultInstance = (cli.instance ?? env.MINECRAFT_MCP_DEFAULT_INSTANCE)?.trim() || null;

  const httpPortRaw = cli.port ?? env.MINECRAFT_MCP_SERVER_PORT ?? 28472;
  const httpPort = Number(httpPortRaw);
  if (!Number.isInteger(httpPort) || httpPort < 0 || httpPort > 65535) {
    throw new Error('HTTP server port must be an integer from 0 to 65535');
  }
  const rawPath = cli.path ?? env.MINECRAFT_MCP_SERVER_PATH ?? '/mcp';
  const httpPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;

  return {
    // Backwards-compatible properties for callers expecting { url, token }
    url: legacyTarget?.url ?? normalizeBaseUrl('http://127.0.0.1:28473/'),
    token: legacyTarget?.token,
    legacyTarget,
    discoveryEnabled,
    registryDir,
    leaseDir,
    staticInstances,
    defaultInstance,
    http: {
      enabled: Boolean(cli.http || cli.transport === 'http'),
      host: (cli.host ?? env.MINECRAFT_MCP_SERVER_HOST ?? '127.0.0.1').trim(),
      port: httpPort,
      path: httpPath,
      authToken: env.MINECRAFT_MCP_SERVER_TOKEN || null
    }
  };
}

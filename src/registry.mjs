import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, normalize, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pkg from '../package.json' with { type: 'json' };
import { normalizeBaseUrl } from './config.mjs';

const COMPAT_RELEASE = pkg.version.split('.').slice(0, 2).join('.');
const STATUS_CACHE_TTL_MS = 1500;
const LEASE_TTL_MS = 30 * 60 * 1000;

function normalizePath(p) {
  if (!p) return null;
  let norm = resolve(normalize(p)).replace(/\\/g, '/');
  if (norm.length > 1 && norm.endsWith('/')) norm = norm.slice(0, -1);
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function isAncestorOrEqual(ancestor, child) {
  const a = normalizePath(ancestor);
  const c = normalizePath(child);
  if (!a || !c) return false;
  return c === a || c.startsWith(a + '/');
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

export function isVersionCompatible(modVersion) {
  if (typeof modVersion !== 'string') return false;
  return modVersion.split('.').slice(0, 2).join('.') === COMPAT_RELEASE;
}

export class InstanceManager {
  #config;
  #statusCache = new Map();
  #verifiedLegacy = false;

  constructor(config) {
    this.#config = config;
  }

  get config() {
    return this.#config;
  }

  invalidateCache(key) {
    if (key) {
      for (const cacheKey of this.#statusCache.keys()) {
        if (cacheKey.startsWith(`${key}|`)) this.#statusCache.delete(cacheKey);
      }
    } else {
      this.#statusCache.clear();
    }
  }

  async #fetchJson(url, token, path, body, timeoutMs) {
    let response;
    try {
      response = await fetch(new URL(path, url), {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error) {
      throw new Error(`${error.message}${error.cause ? ': ' + error.cause.message : ''}. Check the bridge URL/port and /mcp status.`);
    }
    let result;
    try {
      result = await response.json();
    } catch {
      throw new Error(`HTTP ${response.status}: bridge returned a non-JSON response; check the bridge URL and reverse proxy.`);
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${result?.error || response.statusText}`);
    if (result.error && !result.task) throw new Error(result.error);
    return result;
  }

  async #probe(target) {
    const cacheKey = `${target.key}|${target.url.href}|${target.instanceId ?? ''}`;
    const cached = this.#statusCache.get(cacheKey);
    if (cached && (Date.now() - cached.at) < STATUS_CACHE_TTL_MS) {
      return cached.value;
    }
    try {
      const status = await this.#fetchJson(target.url, target.token, 'status', undefined, 1500);
      if (target.instanceId && status.instanceId && status.instanceId !== target.instanceId) {
        const value = { reachable: false, error: 'Instance ID mismatch (stale registry entry)' };
        this.#statusCache.set(cacheKey, { at: Date.now(), value });
        return value;
      }
      const compatible = isVersionCompatible(status.version);
      const value = {
        reachable: true,
        compatible,
        status,
        error: compatible
          ? null
          : `Incompatible Minecraft MCP versions: MCP server ${pkg.version}, mod ${status.version ?? 'unknown'}. Install mod ${COMPAT_RELEASE}.x or an MCP server matching the mod's major.minor version.`
      };
      this.#statusCache.set(cacheKey, { at: Date.now(), value });
      return value;
    } catch (error) {
      const value = { reachable: false, error: error.message };
      this.#statusCache.set(cacheKey, { at: Date.now(), value });
      return value;
    }
  }

  async #loadRegistryEntries() {
    if (!this.#config.discoveryEnabled) return [];
    let entries;
    try {
      entries = await readdir(this.#config.registryDir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const candidates = [];
    for (const dirent of entries) {
      if (!dirent.isFile() || !dirent.name.endsWith('.json')) continue;
      const filePath = join(this.#config.registryDir, dirent.name);
      try {
        const raw = JSON.parse(await readFile(filePath, 'utf8'));
        if (!raw || typeof raw !== 'object' || !raw.url || !raw.token || !raw.key) continue;
        if (raw.pid && !isPidAlive(raw.pid)) {
          await rm(filePath, { force: true }).catch(() => {});
          continue;
        }
        candidates.push({
          key: String(raw.key),
          name: String(raw.name || raw.key),
          instanceId: raw.instanceId ? String(raw.instanceId) : undefined,
          url: normalizeBaseUrl(String(raw.url), `registry:${dirent.name}`),
          token: String(raw.token),
          pid: raw.pid,
          gameDir: raw.gameDir ? String(raw.gameDir) : undefined,
          loader: raw.loader ? String(raw.loader) : undefined,
          mcVersion: raw.mcVersion ? String(raw.mcVersion) : undefined,
          modVersion: raw.modVersion ? String(raw.modVersion) : undefined,
          startedAt: raw.startedAt ? String(raw.startedAt) : undefined,
          source: 'registry'
        });
      } catch {
        // Ignore malformed or mid-write registry files.
      }
    }
    return candidates;
  }

  async #loadLeases() {
    const leases = new Map();
    let files;
    try {
      files = await readdir(this.#config.leaseDir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return leases;
      return leases;
    }
    const now = Date.now();
    for (const dirent of files) {
      if (!dirent.isFile() || !dirent.name.endsWith('.json')) continue;
      const filePath = join(this.#config.leaseDir, dirent.name);
      try {
        const lease = JSON.parse(await readFile(filePath, 'utf8'));
        const expired = !lease?.updatedAt || (now - Date.parse(lease.updatedAt)) > LEASE_TTL_MS;
        if (!lease?.key || !lease?.sessionId || !isPidAlive(lease.ownerPid) || expired) {
          await rm(filePath, { force: true }).catch(() => {});
          continue;
        }
        leases.set(lease.key, lease);
      } catch {
        // Ignore malformed lease files.
      }
    }
    return leases;
  }

  async acquireLease(key, session) {
    if (!key || key === 'configured') return;
    try {
      await mkdir(this.#config.leaseDir, { recursive: true, mode: 0o700 });
      const filePath = join(this.#config.leaseDir, `${key}.json`);
      const payload = {
        key,
        sessionId: session.sessionId,
        ownerPid: process.pid,
        workspace: session.workspaceDirs[0] ?? null,
        updatedAt: new Date().toISOString()
      };
      await writeFile(filePath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
    } catch {
      // Advisory lease failure should never block tool execution.
    }
  }

  async releaseSession(sessionId) {
    let files;
    try {
      files = await readdir(this.#config.leaseDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const dirent of files) {
      if (!dirent.isFile() || !dirent.name.endsWith('.json')) continue;
      const filePath = join(this.#config.leaseDir, dirent.name);
      try {
        const lease = JSON.parse(await readFile(filePath, 'utf8'));
        if (lease?.sessionId === sessionId) {
          await rm(filePath, { force: true });
        }
      } catch {
        // Ignore.
      }
    }
  }

  async #discoverAll(session) {
    const rawTargets = [
      ...await this.#loadRegistryEntries(),
      ...this.#config.staticInstances
    ];
    const leases = await this.#loadLeases();
    const probed = await Promise.all(rawTargets.map(async target => {
      const probe = await this.#probe(target);
      const lease = leases.get(target.key);
      const inUseByOtherSession = Boolean(lease && session && lease.sessionId !== session.sessionId);
      return {
        target,
        probe,
        inUseByOtherSession,
        leasedBySession: lease?.sessionId ?? null
      };
    }));
    return probed;
  }

  sanitize(item, selectedSelector) {
    const { target, probe, inUseByOtherSession } = item;
    const status = probe.status ?? {};
    return {
      key: target.key,
      name: status.name ?? target.name,
      source: target.source,
      reachable: probe.reachable,
      compatible: probe.compatible ?? false,
      enabled: status.enabled ?? null,
      activeTasks: status.activeTasks ?? null,
      gameDir: status.gameDir ?? target.gameDir ?? null,
      loader: status.loader ?? target.loader ?? null,
      mcVersion: status.mcVersion ?? target.mcVersion ?? null,
      modVersion: status.version ?? target.modVersion ?? null,
      pid: status.pid ?? target.pid ?? null,
      url: target.url.origin + target.url.pathname,
      inUseByOtherSession,
      selected: Boolean(selectedSelector && this.#matchesSelector(item.target, selectedSelector)),
      ...(probe.error ? { error: probe.error } : {})
    };
  }

  #matchesSelector(target, selector) {
    if (!selector) return false;
    const s = selector.trim();
    if (!s) return false;
    if (target.key === s || target.name === s) return true;
    if (target.name.toLowerCase() === s.toLowerCase()) return true;
    if (target.gameDir && normalizePath(target.gameDir) === normalizePath(s)) return true;
    return false;
  }

  #pickMatch(items, selector) {
    const live = items.filter(i => i.probe.reachable);
    const exactKey = live.filter(i => i.target.key === selector);
    if (exactKey.length === 1) return { match: exactKey[0] };

    const exactName = live.filter(i => i.target.name === selector);
    if (exactName.length === 1) return { match: exactName[0] };
    if (exactName.length > 1) return { ambiguous: exactName };

    const ciName = live.filter(i => i.target.name.toLowerCase() === selector.toLowerCase());
    if (ciName.length === 1) return { match: ciName[0] };
    if (ciName.length > 1) return { ambiguous: ciName };

    const byDir = live.filter(i => i.target.gameDir && normalizePath(i.target.gameDir) === normalizePath(selector));
    if (byDir.length === 1) return { match: byDir[0] };
    if (byDir.length > 1) return { ambiguous: byDir };

    return { match: null };
  }

  #formatChoices(items) {
    const live = items.filter(i => i.probe.reachable);
    if (live.length === 0) return 'No running Minecraft MCP instances found.';
    const list = live.map(i => {
      const s = this.sanitize(i);
      return `${s.name} (key=${s.key}${s.gameDir ? `, gameDir=${s.gameDir}` : ''}${s.inUseByOtherSession ? ', in-use-by-other-agent' : ''})`;
    }).join('; ');
    return `Available instances: ${list}.`;
  }

  async listInstances(session, { includeUnreachable = false } = {}) {
    const items = await this.#discoverAll(session);
    const filtered = includeUnreachable ? items : items.filter(i => i.probe.reachable);
    return filtered.map(i => this.sanitize(i, session?.selectedInstance));
  }

  async selectInstance(session, selector, waitMs = 0) {
    const deadline = Date.now() + waitMs;
    while (true) {
      const items = await this.#discoverAll(session);
      const { match, ambiguous } = this.#pickMatch(items, selector);
      if (ambiguous) {
        throw new Error(`Multiple instances match "${selector}". Specify a unique key: ${ambiguous.map(i => `${i.target.key} (${i.target.gameDir})`).join(', ')}`);
      }
      if (match) {
        if (!match.probe.compatible) throw new Error(match.probe.error);
        session.selectedInstance = match.target.name;
        session.selectedKey = match.target.key;
        await this.acquireLease(match.target.key, session);
        return this.sanitize(match, session.selectedInstance);
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        throw new Error(`Instance "${selector}" is not running. ${this.#formatChoices(items)}`);
      }
      await delay(Math.min(250, left));
    }
  }

  async resolve(session, requestedInstance, { taskId } = {}) {
    // 1. Explicit instance parameter
    if (requestedInstance) {
      const items = await this.#discoverAll(session);
      const { match, ambiguous } = this.#pickMatch(items, requestedInstance);
      if (ambiguous) {
        throw new Error(`Multiple instances match "${requestedInstance}". Specify a unique key: ${ambiguous.map(i => `${i.target.key} (${i.target.gameDir})`).join(', ')}`);
      }
      if (!match) throw new Error(`Instance "${requestedInstance}" is not running. ${this.#formatChoices(items)}`);
      if (!match.probe.compatible) throw new Error(match.probe.error);
      await this.acquireLease(match.target.key, session);
      return match.target;
    }

    // 2. Task ID affinity
    if (taskId && session.taskRoutes.has(taskId)) {
      const routedKey = session.taskRoutes.get(taskId);
      const items = await this.#discoverAll(session);
      const { match } = this.#pickMatch(items, routedKey);
      if (match) {
        if (!match.probe.compatible) throw new Error(match.probe.error);
        return match.target;
      }
      if (this.#config.legacyTarget && routedKey === this.#config.legacyTarget.key) {
        return this.#config.legacyTarget;
      }
      throw new Error(`Instance "${routedKey}" for task ${taskId} is no longer running.`);
    }

    // 3. Session-bound instance (never fall back silently to another agent's instance)
    if (session.selectedInstance) {
      const items = await this.#discoverAll(session);
      // Prefer exact key match first if multiple share a name, otherwise match name/key.
      let picked = session.selectedKey ? this.#pickMatch(items, session.selectedKey) : { match: null };
      if (!picked.match && !picked.ambiguous) {
        picked = this.#pickMatch(items, session.selectedInstance);
      }
      if (picked.ambiguous) {
        throw new Error(`Multiple instances match bound "${session.selectedInstance}". Call select_instance with a unique key.`);
      }
      if (!picked.match) {
        throw new Error(`Bound instance "${session.selectedInstance}" is offline. Start it or call select_instance to switch. ${this.#formatChoices(items)}`);
      }
      if (!picked.match.probe.compatible) throw new Error(picked.match.probe.error);
      session.selectedKey = picked.match.target.key;
      await this.acquireLease(picked.match.target.key, session);
      return picked.match.target;
    }

    // 4. Workspace matching (cwd / MCP roots)
    const items = await this.#discoverAll(session);
    const live = items.filter(i => i.probe.reachable && i.probe.compatible);
    if (session.workspaceDirs.length > 0 && live.length > 0) {
      const wsMatches = live.filter(i => i.target.gameDir &&
        session.workspaceDirs.some(ws => isAncestorOrEqual(ws, i.target.gameDir)));
      if (wsMatches.length === 1) {
        const chosen = wsMatches[0];
        await this.acquireLease(chosen.target.key, session);
        return chosen.target;
      }
      if (wsMatches.length > 1) {
        throw new Error(`Multiple running instances match your workspace (${wsMatches.map(i => i.target.key).join(', ')}). Call select_instance or pass instance.`);
      }
    }

    // 5. Default instance from CLI / env
    if (this.#config.defaultInstance) {
      const { match, ambiguous } = this.#pickMatch(items, this.#config.defaultInstance);
      if (ambiguous) throw new Error(`Multiple instances match default "${this.#config.defaultInstance}".`);
      if (!match) throw new Error(`Default instance "${this.#config.defaultInstance}" is not running. ${this.#formatChoices(items)}`);
      if (!match.probe.compatible) throw new Error(match.probe.error);
      await this.acquireLease(match.target.key, session);
      return match.target;
    }

    // 6. Legacy single-target env config
    if (this.#config.legacyTarget) {
      return this.#config.legacyTarget;
    }

    // 7. Single unclaimed live instance fallback
    const unclaimed = live.filter(i => !i.inUseByOtherSession);
    if (live.length === 1 && unclaimed.length === 1) {
      const chosen = unclaimed[0];
      await this.acquireLease(chosen.target.key, session);
      return chosen.target;
    }

    if (live.length === 0) {
      throw new Error('No running Minecraft MCP instances found. Launch Minecraft with the mod or set MINECRAFT_MCP_TOKEN.');
    }
    throw new Error(`Cannot auto-select a Minecraft instance. ${this.#formatChoices(items)} Call select_instance or pass instance.`);
  }

  async request(target, path, body, waitMs = 0) {
    if (!target.token) throw new Error('Set MINECRAFT_MCP_TOKEN to the token shown in the mod settings');
    if (target.source === 'env' && !this.#verifiedLegacy) {
      const info = await this.#fetchJson(target.url, target.token, 'status', undefined, 5000);
      if (!isVersionCompatible(info.version)) {
        throw new Error(`Incompatible Minecraft MCP versions: MCP server ${pkg.version}, mod ${info.version ?? 'unknown'}. Install mod ${COMPAT_RELEASE}.x or an MCP server matching the mod's major.minor version.`);
      }
      this.#verifiedLegacy = true;
    }
    try {
      return await this.#fetchJson(target.url, target.token, path, body, Math.max(20000, waitMs + 10000));
    } catch (error) {
      this.invalidateCache(target.key);
      throw error;
    }
  }
}

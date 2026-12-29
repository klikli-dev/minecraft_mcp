import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import pkg from '../package.json' with { type: 'json' };
import { readConfig } from '../src/config.mjs';
import { InstanceManager } from '../src/registry.mjs';
import { startHttpServer } from '../src/http.mjs';

const SERVER_PATH = fileURLToPath(new URL('../src/server.mjs', import.meta.url));

async function startMockBridge({ registryDir, key, name, gameDir, loader = 'fabric', mcVersion = '26.3' }) {
  const instanceId = randomUUID();
  const token = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '');
  const tasks = new Map();
  let taskCounter = 0;

  const http = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        version: pkg.version,
        enabled: true,
        activeTasks: [...tasks.values()].filter(t => t.status === 'running').length,
        instanceId,
        key,
        name,
        gameDir,
        pid: process.pid,
        loader,
        mcVersion
      }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/command') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (body.op === 'execute') {
        const id = `${name}-task-${++taskCounter}`;
        tasks.set(id, {
          task: id,
          status: 'completed',
          error: null,
          output: `${name}:${instanceId}:${body.code}\n`
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ task: id }));
        return;
      }
      if (body.op === 'stop') {
        if (body.task && tasks.has(body.task)) {
          tasks.get(body.task).status = 'stopped';
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ enabled: true, activeTasks: 0 }));
        return;
      }
      if (body.op === 'chat') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ displayed: true, instance: name }));
        return;
      }
    }
    if (req.method === 'GET' && url.pathname === '/output') {
      const id = url.searchParams.get('task');
      const task = tasks.get(id);
      if (!task) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unknown or expired task' }));
        return;
      }
      const out = { ...task };
      task.output = '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  const { port } = http.address();
  const regFile = join(registryDir, `${key}.json`);
  await writeFile(regFile, JSON.stringify({
    schemaVersion: 1,
    key,
    name,
    instanceId,
    url: `http://127.0.0.1:${port}/`,
    token,
    pid: process.pid,
    gameDir,
    loader,
    mcVersion,
    modVersion: pkg.version,
    startedAt: new Date().toISOString()
  }));

  return {
    port,
    instanceId,
    token,
    regFile,
    async close({ keepFile = false } = {}) {
      await new Promise(resolve => http.close(resolve));
      if (!keepFile) await rm(regFile, { force: true });
    }
  };
}

async function callJson(client, name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  return {
    isError: Boolean(res.isError),
    text: res.content?.[0]?.text ?? '',
    json: res.isError ? null : JSON.parse(res.content[0].text)
  };
}

test('multi-instance stdio: workspace auto-match, leases, wait_ms, task routing, and restart persistence', { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-multi-stdio-'));
  const registryDir = join(root, 'instances');
  const leaseDir = join(root, 'leases');
  const modADir = join(root, 'mod-a');
  const modBDir = join(root, 'mod-b');
  await mkdir(registryDir, { recursive: true });
  await mkdir(join(modADir, 'run'), { recursive: true });
  await mkdir(join(modBDir, 'run'), { recursive: true });

  // Write a stale dead-PID registry entry to verify pruning.
  await writeFile(join(registryDir, 'dead-00000000.json'), JSON.stringify({
    schemaVersion: 1,
    key: 'dead-00000000',
    name: 'dead',
    instanceId: 'dead-id',
    url: 'http://127.0.0.1:59999/',
    token: 'x'.repeat(64),
    pid: 999999,
    gameDir: join(root, 'dead', 'run')
  }));

  let bridgeA = await startMockBridge({ registryDir, key: 'mod-a-11111111', name: 'mod-a', gameDir: join(modADir, 'run') });
  let bridgeB = null;

  const env = {
    MINECRAFT_MCP_REGISTRY_DIR: registryDir,
    MINECRAFT_MCP_LEASE_DIR: leaseDir
  };

  const clientA = new Client({ name: 'agent-a', version: '1.0.0' });
  const clientB = new Client({ name: 'agent-b', version: '1.0.0' });
  await clientA.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER_PATH], cwd: modADir, env, stderr: 'pipe' }));
  await clientB.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER_PATH], cwd: modBDir, env, stderr: 'pipe' }));

  try {
    // 1. Token must never leak in list_instances
    const listed = await callJson(clientA, 'list_instances');
    assert.equal(listed.isError, false);
    assert.equal(listed.json.instances.length, 1);
    assert.equal(listed.json.instances[0].name, 'mod-a');
    assert.equal(listed.text.includes(bridgeA.token), false);

    // 2. Agent A auto-matches mod-a via cwd and acquires lease
    const execA1 = await callJson(clientA, 'execute', { code: 'ping' });
    assert.equal(execA1.isError, false);
    assert.match(execA1.json.output, /^mod-a:/);

    // 3. Agent B (cwd=mod-b, where mod-b isn't running yet) must NOT hijack mod-a's leased instance
    const execBBlocked = await callJson(clientB, 'execute', { code: 'ping' });
    assert.equal(execBBlocked.isError, true);
    assert.match(execBBlocked.text, /Cannot auto-select|No running/);

    // 4. Agent B calls select_instance with wait_ms while mod-b boots asynchronously
    setTimeout(async () => {
      bridgeB = await startMockBridge({ registryDir, key: 'mod-b-22222222', name: 'mod-b', gameDir: join(modBDir, 'run') });
    }, 300);
    const selB = await callJson(clientB, 'select_instance', { instance: 'mod-b', wait_ms: 5000 });
    assert.equal(selB.isError, false);
    assert.equal(selB.json.name, 'mod-b');

    const execB1 = await callJson(clientB, 'execute', { code: 'hello-b' });
    assert.equal(execB1.isError, false);
    assert.match(execB1.json.output, /^mod-b:/);

    // 5. Explicit per-call instance override + task affinity routing
    const overrideCall = await callJson(clientA, 'execute', { instance: 'mod-b', code: 'override' });
    assert.match(overrideCall.json.output, /^mod-b:/);
    const readOverride = await callJson(clientA, 'read_output', { task: overrideCall.json.task });
    assert.equal(readOverride.isError, false);
    assert.equal(readOverride.json.task, overrideCall.json.task);

    // 6. Restart persistence: bind Agent A to mod-a, restart mod-a on new port + instanceId + token
    const selA = await callJson(clientA, 'select_instance', { instance: 'mod-a' });
    assert.equal(selA.json.name, 'mod-a');

    await bridgeA.close();
    const offlineErr = await callJson(clientA, 'execute', { code: 'while-offline' });
    assert.equal(offlineErr.isError, true);
    assert.match(offlineErr.text, /Bound instance "mod-a" is offline/);

    bridgeA = await startMockBridge({ registryDir, key: 'mod-a-11111111', name: 'mod-a', gameDir: join(modADir, 'run') });
    const execA2 = await callJson(clientA, 'execute', { code: 'after-restart' });
    assert.equal(execA2.isError, false);
    assert.ok(execA2.json.output.includes(bridgeA.instanceId));
  } finally {
    await clientA.close();
    await clientB.close();
    await bridgeA?.close();
    await bridgeB?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('multi-instance Streamable HTTP: 2 concurrent sessions on 1 shared server + Origin rejection', { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-multi-http-'));
  const registryDir = join(root, 'instances');
  const leaseDir = join(root, 'leases');
  await mkdir(registryDir, { recursive: true });

  const bridgeA = await startMockBridge({ registryDir, key: 'alpha-11111111', name: 'alpha', gameDir: join(root, 'alpha', 'run') });
  const bridgeB = await startMockBridge({ registryDir, key: 'beta-22222222', name: 'beta', gameDir: join(root, 'beta', 'run') });

  const config = readConfig({
    MINECRAFT_MCP_REGISTRY_DIR: registryDir,
    MINECRAFT_MCP_LEASE_DIR: leaseDir
  }, { http: true, port: 0, host: '127.0.0.1', path: '/mcp' });
  const manager = new InstanceManager(config);
  const httpServer = await startHttpServer(config, manager);

  const client1 = new Client({ name: 'opencode-1', version: '1.0.0' });
  const client2 = new Client({ name: 'opencode-2', version: '1.0.0' });

  try {
    // Reject browser Origin header
    const originRes = await fetch(httpServer.url, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(originRes.status, 403);

    const url1 = new URL(httpServer.url);
    url1.searchParams.set('instance', 'alpha');
    const url2 = new URL(httpServer.url);
    url2.searchParams.set('instance', 'beta');

    await client1.connect(new StreamableHTTPClientTransport(url1));
    await client2.connect(new StreamableHTTPClientTransport(url2));

    const [r1, r2] = await Promise.all([
      callJson(client1, 'execute', { code: 'from-1' }),
      callJson(client2, 'execute', { code: 'from-2' })
    ]);
    assert.equal(r1.isError, false);
    assert.equal(r2.isError, false);
    assert.match(r1.json.output, /^alpha:.*:from-1/);
    assert.match(r2.json.output, /^beta:.*:from-2/);
  } finally {
    await client1.close();
    await client2.close();
    await httpServer.close();
    await bridgeA.close();
    await bridgeB.close();
    await rm(root, { recursive: true, force: true });
  }
});

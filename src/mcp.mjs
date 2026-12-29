import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pkg from '../package.json' with { type: 'json' };
import { InstanceManager } from './registry.mjs';
import { registerSkillsExtension } from './skills.mjs';

const MAX_TASK_ROUTES = 256;

// JSON-RPC already constrains nested values to JSON. Preserve all object keys
// instead of reconstructing records (which silently drops __proto__ fields).
const scriptArgs = z.unknown().refine(value => value !== null && typeof value === 'object' && !Array.isArray(value),
  'args must be a JSON object').meta({type:'object', additionalProperties:true});

export function createMcpServer(configOrManager, sessionOptions = {}) {
  const manager = configOrManager instanceof InstanceManager
    ? configOrManager
    : new InstanceManager(configOrManager);

  const session = {
    sessionId: sessionOptions.sessionId ?? randomUUID(),
    selectedInstance: sessionOptions.initialInstance ?? manager.config.defaultInstance ?? null,
    selectedKey: null,
    workspaceDirs: sessionOptions.cwd ? [sessionOptions.cwd] : [],
    taskRoutes: new Map(),
    rootsLoaded: false
  };

  const server = new McpServer({ name: 'minecraft_mcp', version: pkg.version }, {
    instructions: [
      "Controls the player's real Minecraft client(s). The player can disable agent control with /mcp stop.",
      "Multiple Minecraft instances can run concurrently. Use list_instances to inspect running games and select_instance({instance, wait_ms}) to bind this session persistently (survives game restarts), or pass instance on individual tool calls.",
      "Skill instructions and helper scripts are available via Skills over MCP (skill://minecraft-mcp/SKILL.md)."
    ].join(' ')
  });

  registerSkillsExtension(server);

  async function refreshRoots() {
    if (session.rootsLoaded) return;
    session.rootsLoaded = true;
    try {
      const caps = server.server.getClientCapabilities();
      if (!caps?.roots) return;
      const { roots } = await server.server.listRoots();
      for (const root of roots ?? []) {
        if (typeof root?.uri === 'string' && root.uri.startsWith('file://')) {
          try {
            const fsPath = fileURLToPath(root.uri);
            if (!session.workspaceDirs.includes(fsPath)) session.workspaceDirs.push(fsPath);
          } catch { /* Ignore invalid file URI */ }
        }
      }
    } catch {
      // Client does not support roots or listRoots failed; keep cwd.
    }
  }

  server.server.oninitialized = () => {
    void refreshRoots();
  };

  const previousClose = server.server.onclose;
  server.server.onclose = () => {
    void manager.releaseSession(session.sessionId);
    previousClose?.();
  };

  function rememberTask(taskId, instanceKey) {
    if (!taskId || !instanceKey) return;
    if (session.taskRoutes.size >= MAX_TASK_ROUTES) {
      const oldest = session.taskRoutes.keys().next().value;
      if (oldest !== undefined) session.taskRoutes.delete(oldest);
    }
    session.taskRoutes.set(taskId, instanceKey);
  }

  async function resolveAndRequest(requestedInstance, path, body, waitMs = 0, taskId = undefined) {
    await refreshRoots();
    const target = await manager.resolve(session, requestedInstance, { taskId });
    const result = await manager.request(target, path, body, waitMs);
    return { target, result };
  }

  const text = result => ({ content: [{ type: 'text', text: JSON.stringify(result) }] });
  const instanceParam = z.string().min(1).optional()
    .describe('Target Minecraft instance name, key, or game directory. Omit to use the session selection or auto-matched workspace.');

  server.registerTool('list_instances', {
    description: 'List discovered and configured Minecraft MCP instances, their status, game directory, loader, Minecraft version, and whether another agent session is using them.',
    inputSchema: {
      include_unreachable: z.boolean().default(false).describe('Include registry entries that did not respond to /status.')
    }
  }, async ({ include_unreachable }) => {
    await refreshRoots();
    const instances = await manager.listInstances(session, { includeUnreachable: include_unreachable });
    return text({ selected: session.selectedInstance, instances });
  });

  server.registerTool('select_instance', {
    description: 'Bind this agent session persistently to a Minecraft instance by name, key, or game directory. Survives restarts of that Minecraft instance. Optionally waits up to wait_ms for a newly launched instance to finish starting.',
    inputSchema: {
      instance: z.string().min(1).describe('Instance name (e.g. MINECRAFT_MCP_INSTANCE or mod folder name), unique key, or game directory.'),
      wait_ms: z.number().int().min(0).max(60000).default(0).describe('Wait up to this many milliseconds for the instance to appear and respond.')
    }
  }, async ({ instance, wait_ms }) => {
    await refreshRoots();
    const selected = await manager.selectInstance(session, instance, wait_ms);
    return text(selected);
  });

  server.registerTool('execute', {
    description: 'Run JS code OR a .js file in a fresh JsMacrosCE context. Relative file paths resolve from the MCP working directory. Native JsMacrosCE and installed mod Java APIs are available. console.log/print are captured. Waits up to wait_ms for the script body to finish, then returns a task ID and buffered output; retain the ID for read_output or stop when running or active. args is available as mcp.args. keep_alive retains the context after the script body returns; defaults to false. Reaching the wait deadline leaves the script running.',
    inputSchema: {
      code: z.string().optional(),
      file: z.string().optional(),
      args: scriptArgs.optional(),
      keep_alive: z.boolean().default(false),
      wait_ms: z.number().int().min(0).max(30000).default(1000),
      instance: instanceParam
    }
  }, async ({ code, file, args, keep_alive, wait_ms, instance }) => {
    if ((code === undefined) === (file === undefined)) throw new Error('Provide exactly one of code or file');
    if (file !== undefined) { file = resolve(file); code = await readFile(file, 'utf8'); }
    const body = { op: 'execute', code, file, args, keep_alive };
    if (Buffer.byteLength(JSON.stringify(body)) > 1048576) throw new Error('Script and args exceed the 1 MiB request limit');
    const { target, result: task } = await resolveAndRequest(instance, 'command', body);
    rememberTask(task.task, target.key);
    const output = await manager.request(target, `output?task=${encodeURIComponent(task.task)}&wait_ms=${wait_ms}&wait_for_completion=true`, undefined, wait_ms);
    return text(output);
  });

  server.registerTool('read_output', {
    description: 'Read and consume newly buffered output for a task, plus its native execution state. Use one reader per task. Overflow is marked inline as [ …N bytes truncated… ]. Errors include script stack traces and precede output. Waits until output arrives, the task ends or wait_ms elapses.',
    inputSchema: {
      task: z.string(),
      wait_ms: z.number().int().min(0).max(30000).default(0),
      instance: instanceParam
    }
  }, async ({ task, wait_ms, instance }) => {
    const { result } = await resolveAndRequest(instance, `output?task=${encodeURIComponent(task)}&wait_ms=${wait_ms}`, undefined, wait_ms, task);
    return text(result);
  });

  server.registerTool('stop', {
    description: 'Stop one MCP-owned JsMacrosCE task, or all MCP tasks when task is omitted. Runs cleanup registered with mcp.track for the stopped tasks. Stopping all tasks also releases keys held in JsMacrosCE.',
    inputSchema: {
      task: z.string().optional(),
      instance: instanceParam
    }
  }, async ({ task, instance }) => {
    const { result } = await resolveAndRequest(instance, 'command', { op: 'stop', task }, 0, task);
    return text(result);
  });

  server.registerTool('screenshot', {
    description: 'Capture the Minecraft framebuffer including HUD, menus and overlays. Returns the image directly. Pass file to also save the original image on the MCP server and return its absolute path.',
    inputSchema: {
      file: z.string().min(1).optional().describe('New output file. Relative paths use the MCP working directory. Parent directories are created.'),
      instance: instanceParam
    }
  }, async ({ file, instance }) => {
    const { result } = await resolveAndRequest(instance, 'command', { op: 'screenshot' });
    if (!['image/png', 'image/jpeg'].includes(result.mimeType) || typeof result.data !== 'string') throw new Error('Invalid screenshot response');
    const content = [{ type: 'image', mimeType: result.mimeType, data: result.data }];
    if (file !== undefined) {
      const path = resolve(file);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, Buffer.from(result.data, 'base64'), { flag: 'wx' });
      content.push({ type: 'text', text: path });
    }
    return { content };
  });

  server.registerTool('chat', {
    description: 'Display a progress message in the player’s local Minecraft chat. The configured tag, name and colors are added automatically. Only the local player sees it.',
    inputSchema: {
      message: z.string().min(1).max(2000),
      instance: instanceParam
    }
  }, async ({ message, instance }) => {
    const { result } = await resolveAndRequest(instance, 'command', { op: 'chat', message });
    return text(result);
  });

  return server;
}

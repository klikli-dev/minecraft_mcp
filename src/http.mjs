import { createServer } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { createMcpServer } from './mcp.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

function isLoopbackHostHeader(hostHeader) {
  if (!hostHeader) return false;
  const host = hostHeader.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  return LOOPBACK_HOSTS.has(host) || host === '127.0.0.1';
}

function sendJsonError(res, status, code, message) {
  if (res.headersSent) return;
  const payload = JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null });
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload)
  });
  res.end(payload);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 2 * 1024 * 1024) {
      throw new Error('Request body too large');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return undefined;
  return JSON.parse(raw);
}

export async function startHttpServer(config, manager) {
  const sessions = new Map();
  const endpointPath = config.http.path;
  const isLoopbackBind = LOOPBACK_HOSTS.has(config.http.host.toLowerCase());

  const httpServer = createServer(async (req, res) => {
    try {
      if (req.headers.origin) {
        sendJsonError(res, 403, -32000, 'Browser Origin requests are not accepted');
        return;
      }
      if (isLoopbackBind && !isLoopbackHostHeader(req.headers.host)) {
        sendJsonError(res, 403, -32000, 'Invalid Host header');
        return;
      }
      if (config.http.authToken) {
        const expected = Buffer.from(`Bearer ${config.http.authToken}`, 'utf8');
        const supplied = Buffer.from(String(req.headers.authorization ?? ''), 'utf8');
        if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
          sendJsonError(res, 401, -32000, 'Unauthorized');
          return;
        }
      }

      const reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      if (reqUrl.pathname !== endpointPath) {
        sendJsonError(res, 404, -32000, 'Not found');
        return;
      }

      const sessionId = req.headers['mcp-session-id'];
      if (typeof sessionId === 'string' && sessionId) {
        const entry = sessions.get(sessionId);
        if (!entry) {
          sendJsonError(res, 404, -32000, 'Unknown or expired MCP session');
          return;
        }
        const parsedBody = req.method === 'POST' ? await readJsonBody(req) : undefined;
        await entry.transport.handleRequest(req, res, parsedBody);
        return;
      }

      if (req.method !== 'POST') {
        sendJsonError(res, 400, -32000, 'Missing Mcp-Session-Id header');
        return;
      }

      const parsedBody = await readJsonBody(req);
      if (!isInitializeRequest(parsedBody)) {
        sendJsonError(res, 400, -32600, 'Expected initialize request for new session');
        return;
      }

      const newSessionId = randomUUID();
      const initialInstance = reqUrl.searchParams.get('instance')
        || (typeof req.headers['x-minecraft-instance'] === 'string' ? req.headers['x-minecraft-instance'] : null);
      const workspaceHint = typeof req.headers['x-workspace-dir'] === 'string' ? req.headers['x-workspace-dir'] : null;

      let transport;
      const mcpServer = createMcpServer(manager, {
        sessionId: newSessionId,
        initialInstance: initialInstance?.trim() || undefined,
        cwd: workspaceHint?.trim() || undefined
      });

      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => newSessionId,
        onsessioninitialized: sid => {
          sessions.set(sid, { transport, server: mcpServer });
        },
        onsessionclosed: sid => {
          sessions.delete(sid);
          void manager.releaseSession(sid);
        }
      });

      transport.onclose = () => {
        if (transport.sessionId) {
          sessions.delete(transport.sessionId);
          void manager.releaseSession(transport.sessionId);
        }
      };

      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (error) {
      sendJsonError(res, 400, -32700, error.message || 'Bad request');
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    httpServer.once('error', rejectListen);
    httpServer.listen(config.http.port, config.http.host, () => {
      httpServer.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = httpServer.address();
  const host = addr.family === 'IPv6' ? `[${addr.address}]` : addr.address;
  const url = new URL(`http://${host}:${addr.port}${endpointPath}`);

  return {
    server: httpServer,
    url,
    sessions,
    async close() {
      for (const [sid, entry] of [...sessions.entries()]) {
        sessions.delete(sid);
        await entry.transport.close().catch(() => {});
        await manager.releaseSession(sid);
      }
      await new Promise(resolveClose => httpServer.close(() => resolveClose()));
    }
  };
}

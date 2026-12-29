#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMcpServer } from './mcp.mjs';
import { readConfig } from './config.mjs';
import { InstanceManager } from './registry.mjs';
import { startHttpServer } from './http.mjs';

try {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' },
      http: { type: 'boolean' },
      transport: { type: 'string' },
      host: { type: 'string' },
      port: { type: 'string' },
      path: { type: 'string' },
      instance: { type: 'string' }
    }
  });
  if (values.help) {
    console.log(`Minecraft MCP — control your local Minecraft client(s) over stdio or Streamable HTTP

Usage: minecraft-mcp [options]

Options:
  --http                    Run Streamable HTTP MCP server for multiple concurrent agents
  --transport stdio|http    Transport mode (default: stdio)
  --host <host>             HTTP listen host (default: 127.0.0.1)
  --port <port>             HTTP listen port (default: 28472)
  --path <path>             HTTP endpoint path (default: /mcp)
  --instance <name>         Default Minecraft instance name, key, or game directory

Environment:
  MINECRAFT_MCP_REGISTRY_DIR       Local discovery directory (default: ~/.minecraft_mcp/instances)
  MINECRAFT_MCP_DEFAULT_INSTANCE   Default instance name/key when omitted
  MINECRAFT_MCP_INSTANCES          Static JSON/file list of remote instances
  MINECRAFT_MCP_TOKEN              Legacy single-instance token from F8 settings
  MINECRAFT_MCP_URL                Legacy single-instance URL (default: http://127.0.0.1:28473/)
  MINECRAFT_MCP_SERVER_TOKEN       Optional bearer token for --http MCP server

Recommended: run the agent, MCP server and Minecraft on the same computer.
execute({file: "build.js"}) resolves paths from the MCP working directory.`);
  } else {
    const config = readConfig(process.env, values);
    const manager = new InstanceManager(config);
    if (config.http.enabled) {
      const http = await startHttpServer(config, manager);
      console.error(`Minecraft MCP Streamable HTTP listening on ${http.url.href}`);
      const shutdown = async () => {
        await http.close();
        process.exit(0);
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    } else {
      const server = createMcpServer(manager, { cwd: process.cwd() });
      await server.connect(new StdioServerTransport());
    }
  }
} catch (error) {
  console.error(`Minecraft MCP: ${error.message}`);
  process.exitCode = 1;
}

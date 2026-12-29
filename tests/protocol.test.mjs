import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { ResultSchema } from '@modelcontextprotocol/sdk/types.js';

const SkillsListResultSchema = ResultSchema.extend({
  resultType: z.literal('complete'),
  skills: z.array(z.any()),
  ttlMs: z.number(),
  cacheScope: z.string()
}).passthrough();

const SkillGetResultSchema = ResultSchema.extend({
  resultType: z.literal('complete'),
  skill: z.any(),
  ttlMs: z.number(),
  cacheScope: z.string()
}).passthrough();

const DirectoryReadResultSchema = ResultSchema.extend({
  resultType: z.literal('complete'),
  resources: z.array(z.any()),
  ttlMs: z.number(),
  cacheScope: z.string()
}).passthrough();

test('real MCP SDK negotiates stdio, validates tool schemas, and serves Skills over MCP', async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/server.mjs', import.meta.url))],
    cwd: tmpdir(),
    env: { MINECRAFT_MCP_TOKEN: '' },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'minecraft-mcp-protocol-check', version: '1.0.0' });
  try {
    await client.connect(transport);
    assert.equal(client.getServerVersion().name, 'minecraft_mcp');

    const caps = client.getServerCapabilities();
    assert.ok(caps?.resources, 'Server must declare resources capability');
    assert.deepEqual(caps?.extensions?.['io.modelcontextprotocol/skills'], { directoryRead: true });

    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map(t => t.name).sort(),
      ['chat', 'execute', 'list_instances', 'read_output', 'screenshot', 'select_instance', 'stop']
    );

    for (const name of ['chat', 'execute', 'read_output', 'screenshot', 'stop']) {
      const schema = tools.find(tool => tool.name === name).inputSchema;
      assert.equal(schema.properties.instance.type, 'string', `${name} must accept optional instance`);
    }

    // Validate boundary rejection through SDK JSON-RPC, not by calling implementation functions.
    const invalid = await client.callTool({ name: 'execute', arguments: { code: '1', wait_ms: -1 } });
    assert.equal(invalid.isError, true);
    for (const args of [null, [], 'not an object']) {
      const invalidArgs = await client.callTool({ name: 'execute', arguments: { code: '1', args } });
      assert.equal(invalidArgs.isError, true);
      assert.match(invalidArgs.content[0].text, /args/);
    }
    const executeSchema = tools.find(tool => tool.name === 'execute').inputSchema;
    assert.equal(executeSchema.properties.keep_alive.type, 'boolean');
    assert.equal(executeSchema.properties.keep_alive.default, false);
    assert.equal(executeSchema.properties.args.type, 'object');
    assert.equal(executeSchema.properties.args.additionalProperties, true);
    for (const name of ['execute', 'read_output']) {
      const tooLong = await client.callTool({ name, arguments: { code: '1', task: 'unused', wait_ms: 30001 } });
      assert.equal(tooLong.isError, true);
      assert.match(tooLong.content[0].text, /30000/);
    }
    const invalidSelect = await client.callTool({ name: 'select_instance', arguments: { instance: '' } });
    assert.equal(invalidSelect.isError, true);

    const ambiguous = await client.callTool({ name: 'execute', arguments: { code: '1', file: '/unused.js' } });
    assert.equal(ambiguous.isError, true);
    assert.equal(ambiguous.content[0].text, 'Provide exactly one of code or file');
    const oversized = await client.callTool({ name: 'execute', arguments: { code: '漢'.repeat(350000) } });
    assert.equal(oversized.isError, true);
    assert.match(oversized.content[0].text, /1 MiB request limit/);

    // A caller without an instance must not silently reach a developer's config.
    const unconfigured = await client.callTool({ name: 'execute', arguments: { code: 'console.log(1)' } });
    assert.equal(unconfigured.isError, true);
    assert.match(unconfigured.content[0].text, /Set MINECRAFT_MCP_TOKEN/);

    // Skills over MCP (io.modelcontextprotocol/skills)
    const listed = await client.request({ method: 'skills/list', params: {} }, SkillsListResultSchema);
    assert.equal(listed.resultType, 'complete');
    assert.equal(listed.cacheScope, 'public');
    assert.ok(listed.ttlMs > 0);
    const skill = listed.skills.find(s => s.uri === 'skill://minecraft-mcp/SKILL.md');
    assert.ok(skill, 'minecraft-mcp skill should be listed');
    assert.equal(skill.frontmatter.name, 'minecraft-mcp');
    assert.equal(typeof skill.frontmatter.description, 'string');
    assert.ok(Array.isArray(skill.resources) && skill.resources.length >= 6);

    const got = await client.request({
      method: 'skills/get',
      params: { uri: 'skill://minecraft-mcp/SKILL.md' }
    }, SkillGetResultSchema);
    assert.deepEqual(got.skill, skill);

    await assert.rejects(
      () => client.request({ method: 'skills/get', params: { uri: 'skill://unknown/SKILL.md' } }, SkillGetResultSchema),
      err => err.code === -32602
    );

    const { resources } = await client.listResources();
    for (const entry of skill.resources) {
      assert.ok(resources.some(r => r.uri === entry.uri), `resources/list missing ${entry.uri}`);
      const read = await client.readResource({ uri: entry.uri });
      assert.equal(read.contents.length, 1);
      const item = read.contents[0];
      const buf = item.text !== undefined
        ? Buffer.from(item.text, 'utf8')
        : Buffer.from(item.blob, 'base64');
      assert.equal(buf.byteLength, entry.size, `Size mismatch for ${entry.uri}`);
      assert.equal('sha256:' + createHash('sha256').update(buf).digest('hex'), entry.digest, `Digest mismatch for ${entry.uri}`);
    }

    await assert.rejects(
      () => client.readResource({ uri: 'skill://minecraft-mcp/does-not-exist.md' }),
      err => err.code === -32602
    );

    const rootDir = await client.request({
      method: 'resources/directory/read',
      params: { uri: 'skill://minecraft-mcp' }
    }, DirectoryReadResultSchema);
    assert.ok(rootDir.resources.some(r => r.uri === 'skill://minecraft-mcp/SKILL.md' && r.mimeType === 'text/markdown'));
    assert.ok(rootDir.resources.some(r => r.uri === 'skill://minecraft-mcp/scripts' && r.mimeType === 'inode/directory'));

    const scriptsDir = await client.request({
      method: 'resources/directory/read',
      params: { uri: 'skill://minecraft-mcp/scripts' }
    }, DirectoryReadResultSchema);
    assert.ok(scriptsDir.resources.some(r => r.uri === 'skill://minecraft-mcp/scripts/inspect.js'));

    await assert.rejects(
      () => client.request({ method: 'resources/directory/read', params: { uri: 'skill://minecraft-mcp/SKILL.md' } }, DirectoryReadResultSchema),
      err => err.code === -32602
    );
  } finally {
    await client.close();
  }
});

import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { extname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  ErrorCode,
  ListResourcesRequestSchema,
  McpError,
  PaginatedRequestSchema,
  ReadResourceRequestSchema,
  RequestSchema
} from '@modelcontextprotocol/sdk/types.js';

const DEFAULT_SKILLS_DIR = fileURLToPath(new URL('../skills', import.meta.url));
const CACHE_TTL_MS = 300000;
const PAGE_SIZE = 100;

const MIME_TYPES = {
  '.md': 'text/markdown',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.txt': 'text/plain',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml'
};

const TEXT_MIME_PREFIXES = ['text/', 'application/json', 'application/yaml'];

function mimeTypeFor(fileName) {
  return MIME_TYPES[extname(fileName).toLowerCase()] ?? 'application/octet-stream';
}

function isTextMime(mimeType) {
  return TEXT_MIME_PREFIXES.some(prefix => mimeType.startsWith(prefix));
}

function parseYamlScalar(raw) {
  const s = raw.trim();
  if (s === '' || s === 'null' || s === '~') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    if (s.startsWith('"')) {
      try { return JSON.parse(s); } catch { return s.slice(1, -1); }
    }
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

/**
 * Minimal YAML frontmatter parser preserving all fields verbatim as JSON values.
 */
export function parseFrontmatter(markdownText) {
  const match = markdownText.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    throw new Error('SKILL.md is missing YAML frontmatter');
  }
  const lines = match[1].split(/\r?\n/);
  const root = {};
  let i = 0;

  function parseBlock(minIndent) {
    const obj = {};
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim() || line.trim().startsWith('#')) { i++; continue; }
      const indent = line.match(/^ */)[0].length;
      if (indent < minIndent) break;
      const trimmed = line.slice(indent);
      if (trimmed.startsWith('- ')) break;
      const colon = trimmed.indexOf(':');
      if (colon === -1) { i++; continue; }
      const key = trimmed.slice(0, colon).trim();
      const rest = trimmed.slice(colon + 1).trim();
      i++;
      if (rest === '|' || rest === '>') {
        const blockLines = [];
        let blockIndent = null;
        while (i < lines.length) {
          const next = lines[i];
          if (!next.trim()) { blockLines.push(''); i++; continue; }
          const nextIndent = next.match(/^ */)[0].length;
          if (nextIndent <= indent) break;
          if (blockIndent === null) blockIndent = nextIndent;
          blockLines.push(next.slice(Math.min(nextIndent, blockIndent)));
          i++;
        }
        obj[key] = (rest === '>' ? blockLines.join(' ') : blockLines.join('\n')).trimEnd();
      } else if (rest === '') {
        // Peek next non-empty line to see if nested map or list
        let j = i;
        while (j < lines.length && (!lines[j].trim() || lines[j].trim().startsWith('#'))) j++;
        if (j < lines.length) {
          const nextIndent = lines[j].match(/^ */)[0].length;
          if (nextIndent > indent) {
            if (lines[j].slice(nextIndent).startsWith('- ')) {
              const arr = [];
              while (i < lines.length) {
                const itemLine = lines[i];
                if (!itemLine.trim() || itemLine.trim().startsWith('#')) { i++; continue; }
                const itemIndent = itemLine.match(/^ */)[0].length;
                if (itemIndent < nextIndent) break;
                const itemTrimmed = itemLine.slice(itemIndent);
                if (!itemTrimmed.startsWith('- ')) break;
                arr.push(parseYamlScalar(itemTrimmed.slice(2)));
                i++;
              }
              obj[key] = arr;
            } else {
              obj[key] = parseBlock(nextIndent);
            }
            continue;
          }
        }
        obj[key] = null;
      } else {
        obj[key] = parseYamlScalar(rest);
      }
    }
    return obj;
  }

  Object.assign(root, parseBlock(0));
  if (typeof root.name !== 'string' || !root.name) {
    throw new Error('SKILL.md frontmatter must include a string "name"');
  }
  if (typeof root.description !== 'string' || !root.description) {
    throw new Error('SKILL.md frontmatter must include a string "description"');
  }
  return root;
}

async function scanDirectory(fsDir, skillUriRoot, relDir, files, directories) {
  const dirUri = relDir ? `${skillUriRoot}/${relDir}` : skillUriRoot;
  const entries = (await readdir(fsDir, { withFileTypes: true }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const directChildren = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const childRel = relDir ? posix.join(relDir, entry.name) : entry.name;
    const childFs = join(fsDir, entry.name);
    const childUri = `${skillUriRoot}/${childRel}`;

    if (entry.isDirectory()) {
      directChildren.push({
        uri: childUri,
        name: entry.name,
        mimeType: 'inode/directory'
      });
      await scanDirectory(childFs, skillUriRoot, childRel, files, directories);
    } else if (entry.isFile()) {
      const bytes = await readFile(childFs);
      const mimeType = mimeTypeFor(entry.name);
      const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
      const fileRecord = {
        uri: childUri,
        name: entry.name,
        relPath: childRel,
        mimeType,
        size: bytes.byteLength,
        digest,
        bytes
      };
      files.set(childUri, fileRecord);
      directChildren.push({
        uri: childUri,
        name: entry.name,
        mimeType
      });
    }
  }
  directories.set(dirUri, directChildren);
}

export async function loadSkillsCatalog(skillsRoot = DEFAULT_SKILLS_DIR) {
  const skills = new Map();
  const files = new Map();
  const directories = new Map();

  let topEntries;
  try {
    topEntries = (await readdir(skillsRoot, { withFileTypes: true }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    if (error.code === 'ENOENT') return { skills, files, directories };
    throw error;
  }

  for (const entry of topEntries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const skillDir = join(skillsRoot, entry.name);
    const skillMdPath = join(skillDir, 'SKILL.md');
    let skillMdText;
    try {
      skillMdText = await readFile(skillMdPath, 'utf8');
    } catch {
      continue;
    }

    const frontmatter = parseFrontmatter(skillMdText);
    if (frontmatter.name !== entry.name) {
      throw new Error(`Skill directory "${entry.name}" does not match frontmatter name "${frontmatter.name}"`);
    }

    const skillUriRoot = `skill://${frontmatter.name}`;
    const skillMdUri = `${skillUriRoot}/SKILL.md`;
    const skillFiles = new Map();
    await scanDirectory(skillDir, skillUriRoot, '', skillFiles, directories);

    const resources = [];
    for (const f of skillFiles.values()) {
      files.set(f.uri, { ...f, description: f.uri === skillMdUri ? frontmatter.description : undefined });
      resources.push({ uri: f.uri, digest: f.digest, size: f.size });
    }

    skills.set(skillMdUri, {
      uri: skillMdUri,
      frontmatter,
      resources
    });
  }

  return { skills, files, directories };
}

function paginate(items, cursor) {
  let start = 0;
  if (cursor !== undefined) {
    const parsed = Number(cursor);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > items.length) {
      throw new McpError(ErrorCode.InvalidParams, 'Invalid pagination cursor');
    }
    start = parsed;
  }
  const slice = items.slice(start, start + PAGE_SIZE);
  const next = start + slice.length;
  return {
    items: slice,
    ...(next < items.length ? { nextCursor: String(next) } : {})
  };
}

const ListSkillsRequestSchema = PaginatedRequestSchema.extend({
  method: z.literal('skills/list')
});

const GetSkillRequestSchema = RequestSchema.extend({
  method: z.literal('skills/get'),
  params: z.object({
    uri: z.string()
  }).passthrough()
});

const ReadResourceDirectoryRequestSchema = PaginatedRequestSchema.extend({
  method: z.literal('resources/directory/read'),
  params: z.object({
    uri: z.string(),
    cursor: z.string().optional()
  }).passthrough()
});

export function registerSkillsExtension(mcpServer, skillsRoot = DEFAULT_SKILLS_DIR) {
  mcpServer.server.registerCapabilities({
    resources: {},
    extensions: {
      'io.modelcontextprotocol/skills': {
        directoryRead: true
      }
    }
  });

  mcpServer.server.setRequestHandler(ListSkillsRequestSchema, async (request) => {
    const catalog = await loadSkillsCatalog(skillsRoot);
    const page = paginate([...catalog.skills.values()], request.params?.cursor);
    return {
      resultType: 'complete',
      skills: page.items,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      ttlMs: CACHE_TTL_MS,
      cacheScope: 'public'
    };
  });

  mcpServer.server.setRequestHandler(GetSkillRequestSchema, async (request) => {
    const catalog = await loadSkillsCatalog(skillsRoot);
    const skill = catalog.skills.get(request.params.uri);
    if (!skill) {
      throw new McpError(ErrorCode.InvalidParams, `Unknown skill URI: ${request.params.uri}`);
    }
    return {
      resultType: 'complete',
      skill,
      ttlMs: CACHE_TTL_MS,
      cacheScope: 'public'
    };
  });

  mcpServer.server.setRequestHandler(ListResourcesRequestSchema, async (request) => {
    const catalog = await loadSkillsCatalog(skillsRoot);
    const allResources = [...catalog.files.values()].map(f => ({
      uri: f.uri,
      name: f.name,
      ...(f.description ? { description: f.description } : {}),
      mimeType: f.mimeType,
      size: f.size
    }));
    const page = paginate(allResources, request.params?.cursor);
    return {
      resources: page.items,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {})
    };
  });

  mcpServer.server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const catalog = await loadSkillsCatalog(skillsRoot);
    const file = catalog.files.get(request.params.uri);
    if (!file) {
      throw new McpError(ErrorCode.InvalidParams, `Unknown resource URI: ${request.params.uri}`);
    }
    const content = isTextMime(file.mimeType)
      ? { uri: file.uri, mimeType: file.mimeType, text: file.bytes.toString('utf8') }
      : { uri: file.uri, mimeType: file.mimeType, blob: file.bytes.toString('base64') };
    return {
      resultType: 'complete',
      contents: [content],
      ttlMs: CACHE_TTL_MS,
      cacheScope: 'public'
    };
  });

  mcpServer.server.setRequestHandler(ReadResourceDirectoryRequestSchema, async (request) => {
    const catalog = await loadSkillsCatalog(skillsRoot);
    const children = catalog.directories.get(request.params.uri);
    if (!children) {
      throw new McpError(ErrorCode.InvalidParams, `Unknown or non-directory URI: ${request.params.uri}`);
    }
    const page = paginate(children, request.params?.cursor);
    return {
      resultType: 'complete',
      resources: page.items,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      ttlMs: CACHE_TTL_MS,
      cacheScope: 'public'
    };
  });
}

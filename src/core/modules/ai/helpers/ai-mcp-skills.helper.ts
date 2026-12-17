import { createHash } from 'node:crypto';

import { RoleEnum } from '../../../common/enums/role.enum.js';

/** The MCP Skills extension (SEP-2640, `io.modelcontextprotocol/skills`, 2026-07-28 revision). */
export const MCP_SKILLS_EXTENSION_ID = 'io.modelcontextprotocol/skills';

/** The key under a skill's frontmatter `metadata` that names the roles the skill needs, comma-separated. */
export const MCP_SKILL_ROLES_METADATA_KEY = 'roles';

/** The folder `ai.mcp.skills: true` reads, relative to the working directory. */
export const MCP_SKILLS_DEFAULT_DIR = 'skills';

/**
 * At most this many bytes of skill files are served by one process. The files are held in memory, so a folder pointed
 * at something that is not a set of skills must stop the boot rather than fill the heap.
 */
export const MCP_SKILLS_MAX_TOTAL_BYTES = 64 * 1024 * 1024;

/** `ai.mcp.skills` resolved (12.19.4). */
export interface McpSkillsOptions {
  /** The folder of skill folders, as configured (relative to the working directory, or absolute) */
  dir: string;
  /** Organisational URI prefix: `'acme'` serves `skill://acme/<skill>/…` */
  prefix?: string;
  /** The roles a skill needs when its `SKILL.md` names none */
  roles: string[];
}

/** One file of a skill's manifest, as the extension publishes it. */
export interface McpSkillResourceEntry {
  digest: string;
  size: number;
  uri: string;
}

/** A skill entry as the extension publishes it (`skills/list`, `skills/get`). */
export interface McpSkillEntry {
  frontmatter: Record<string, unknown>;
  resources: 'dynamic' | readonly McpSkillResourceEntry[];
  uri: string;
}

/** A skill file's content as a skill source returns it: text, or bytes sent as a base64 blob. */
export type McpSkillReadResult = { bytes: Uint8Array; mimeType?: string } | { mimeType?: string; text: string };

/**
 * The skill source the SDK's `SkillsExtension` serves (structural: the SDK is loaded lazily). The framework builds one
 * per request, bound to the request's user; a project may return its own from an overridden
 * `CoreAiMcpModernService.skillSource()`.
 */
export interface McpSkillSourceLike {
  get(uri: string, ctx?: unknown): Promise<McpSkillEntry | undefined>;
  list(params: { cursor?: string }, ctx?: unknown): Promise<{ nextCursor?: string; skills: McpSkillEntry[] }>;
  read(uri: string, ctx?: unknown): Promise<McpSkillReadResult | undefined>;
}

/** The storage adapter of the SDK (`nodeSkillFiles()`), as far as the framework reads it. */
export interface McpSkillFilesLike {
  read(path: string): Promise<Uint8Array>;
}

/** Whether the user of a request may use a skill that needs these roles. */
export type McpSkillRoleCheck = (roles: readonly string[]) => boolean;

/**
 * Resolves `ai.mcp.skills` (12.19.4) — Boolean shorthand plus "presence implies enabled": absent, `false` or
 * `{ enabled: false }` → off (`undefined`); `true` or an object → on, with `dir` `'skills'` and the default roles
 * `[S_USER]` (every user who may use MCP) for whatever is not set.
 *
 * A value that cannot be read THROWS: a `dir` or `prefix` that is not a non-empty string (or a `prefix` with `..`),
 * `roles` that name no role. Skills tell the model how to use the server's tools, so a misconfiguration must stop the
 * boot instead of serving them to the wrong people or to nobody.
 */
export function resolveMcpSkillsOptions(value: unknown): McpSkillsOptions | undefined {
  if (value === true) {
    return { dir: MCP_SKILLS_DEFAULT_DIR, roles: [RoleEnum.S_USER] };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const config = value as Record<string, unknown>;
  if (config.enabled === false) {
    return undefined;
  }
  let dir = MCP_SKILLS_DEFAULT_DIR;
  if (config.dir !== undefined) {
    if (typeof config.dir !== 'string' || config.dir.trim() === '') {
      throw new TypeError('ai.mcp.skills.dir must be a non-empty path');
    }
    dir = config.dir.trim();
  }
  let prefix: string | undefined;
  if (config.prefix !== undefined) {
    const segments = typeof config.prefix === 'string' ? config.prefix.split('/').filter((part) => part !== '') : [];
    if (!segments.length || segments.some((part) => part === '.' || part === '..')) {
      throw new TypeError('ai.mcp.skills.prefix must be a relative path without "." or ".." segments');
    }
    prefix = segments.join('/');
  }
  const roles =
    config.roles === undefined ? [RoleEnum.S_USER] : parseMcpSkillRoles(config.roles, 'ai.mcp.skills.roles');
  return { dir, ...(prefix ? { prefix } : {}), roles };
}

/**
 * Reads a role list: an array of strings or a comma-separated string. Throws when the value names no role or holds
 * an entry that is not a non-empty string — `[]`, `''`, `'admin,'` — because such a value must never read as "everyone".
 */
export function parseMcpSkillRoles(value: unknown, label: string): string[] {
  const entries = typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : undefined;
  if (!entries?.length) {
    throw new TypeError(`${label} must name at least one role (an array, or a comma-separated string)`);
  }
  const roles = entries.map((entry) => (typeof entry === 'string' ? entry.trim() : ''));
  if (roles.some((role) => role === '')) {
    throw new TypeError(`${label} holds an empty or non-string entry: ${JSON.stringify(value)}`);
  }
  return [...new Set(roles)];
}

/**
 * The roles one skill needs: `metadata.roles` of its `SKILL.md` frontmatter (comma-separated, as the Agent Skills
 * format allows only strings under `metadata`), else `defaults`. A `metadata.roles` that names no role throws.
 */
export function mcpSkillRoles(entry: McpSkillEntry, defaults: readonly string[]): string[] {
  const metadata = entry.frontmatter?.metadata as Record<string, unknown> | undefined;
  const declared = metadata?.[MCP_SKILL_ROLES_METADATA_KEY];
  if (declared === undefined) {
    return [...defaults];
  }
  return parseMcpSkillRoles(declared, `metadata.${MCP_SKILL_ROLES_METADATA_KEY} of the skill ${entry.uri}`);
}

/** The MIME type of a skill file by its extension; `undefined` lets the client decide. */
export function mcpSkillMimeType(path: string): string | undefined {
  const extension = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  const types: Record<string, string> = {
    csv: 'text/csv',
    html: 'text/html',
    js: 'text/javascript',
    json: 'application/json',
    md: 'text/markdown',
    pdf: 'application/pdf',
    png: 'image/png',
    py: 'text/x-python',
    sh: 'text/x-shellscript',
    svg: 'image/svg+xml',
    ts: 'text/x-typescript',
    txt: 'text/plain',
    yaml: 'application/yaml',
    yml: 'application/yaml',
  };
  return path.includes('.') ? types[extension] : undefined;
}

/** The form of a URI the set compares with: what the URL parser makes of it, or the string itself. */
function canonicalSkillUri(uri: string): string {
  try {
    return new URL(uri).href;
  } catch {
    return uri;
  }
}

/** One skill the set serves: its published entry and the roles it needs. */
interface McpServedSkill {
  entry: McpSkillEntry;
  roles: string[];
}

/**
 * One file the set serves, read and checked against the manifest at boot. A file inside a nested skill's folder is
 * listed by the nested skill AND by every skill whose folder contains it (the SDK builds manifests that way), so it
 * has several owners — always with the same roles, which {@link McpSkillSet.build} enforces.
 */
interface McpServedSkillFile {
  bytes: Uint8Array;
  owners: McpServedSkill[];
  path: string;
}

/** Whether two role lists admit the same users: the same roles, in any order. */
function sameMcpSkillRoles(a: readonly string[], b: readonly string[]): boolean {
  const left = [...new Set(a)].sort();
  const right = [...new Set(b)].sort();
  return left.length === right.length && left.every((role, index) => role === right[index]);
}

/**
 * The skills one process serves (12.19.4): the entries the SDK's catalog built from the skills folder, each with the
 * roles it needs, and every file of every manifest read once at boot and checked against its size and digest. A
 * request sees only the skills whose roles its user satisfies — in `skills/list`, `skills/get` and `resources/read`
 * alike, and a skill the user may not use is answered exactly like one that does not exist.
 */
export class McpSkillSet {
  protected readonly files = new Map<string, McpServedSkillFile>();
  protected readonly skills: McpServedSkill[] = [];
  protected readonly byUri = new Map<string, McpServedSkill>();

  protected constructor(readonly baseUri: string) {}

  /**
   * Builds the set from the catalog's entries. `baseUri` is the catalog's root (`skill://` or `skill://<prefix>/`),
   * `files` the adapter the catalog read: every manifest file is read through it again (symlinks and paths leaving
   * the folder stay refused) and must match the size and digest the catalog published, or the boot stops.
   *
   * A skill inside another skill's folder is part of that skill's manifest too. With different roles, the outer
   * skill's users would read the inner skill's files (or lose files of their own skill), so the boot stops naming
   * both; with the same roles both are served.
   */
  static async build(
    entries: readonly McpSkillEntry[],
    options: { baseUri: string; defaultRoles: readonly string[]; files: McpSkillFilesLike },
  ): Promise<McpSkillSet> {
    const set = new McpSkillSet(options.baseUri);
    let total = 0;
    for (const entry of entries) {
      if (!Array.isArray(entry.resources)) {
        throw new Error(`The skill ${entry.uri} has no file manifest; only skills from the skills folder are served`);
      }
      const skill: McpServedSkill = { entry, roles: mcpSkillRoles(entry, options.defaultRoles) };
      for (const resource of entry.resources as readonly McpSkillResourceEntry[]) {
        const key = canonicalSkillUri(resource.uri);
        const shared = set.files.get(key);
        if (shared) {
          const other = shared.owners[0];
          if (!sameMcpSkillRoles(other.roles, skill.roles)) {
            throw new Error(
              `The skills ${other.entry.uri} (${other.roles.join(', ')}) and ${entry.uri} ` +
                `(${skill.roles.join(', ')}) both list ${resource.uri}: a skill inside another skill's folder is part ` +
                "of that skill's manifest and would reach its users. Move the inner skill out of the folder, or give " +
                'both the same roles.',
            );
          }
          shared.owners.push(skill);
          continue;
        }
        const path = set.storagePath(resource.uri);
        const bytes = await options.files.read(path);
        const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
        if (bytes.byteLength !== resource.size || digest !== resource.digest) {
          throw new Error(`The skill file ${path} changed while the skills were loaded; start again`);
        }
        total += bytes.byteLength;
        if (total > MCP_SKILLS_MAX_TOTAL_BYTES) {
          throw new Error(
            `The skills folder holds more than ${MCP_SKILLS_MAX_TOTAL_BYTES / 1024 / 1024} MiB; ` +
              'ai.mcp.skills keeps every skill file in memory — point ai.mcp.skills.dir at the skills only',
          );
        }
        set.files.set(key, { bytes, owners: [skill], path });
      }
      set.skills.push(skill);
      set.byUri.set(canonicalSkillUri(entry.uri), skill);
    }
    return set;
  }

  /** Number of skills served (for the boot log). */
  get size(): number {
    return this.skills.length;
  }

  /** The entries of every skill, and the roles each needs (for the boot log and the Hub). */
  describe(): { roles: string[]; uri: string }[] {
    return this.skills.map((skill) => ({ roles: [...skill.roles], uri: skill.entry.uri }));
  }

  /** The skills a user may use, in the catalog's order. */
  list(mayUse: McpSkillRoleCheck): McpSkillEntry[] {
    return this.skills.filter((skill) => mayUse(skill.roles)).map((skill) => skill.entry);
  }

  /** The entry whose `SKILL.md` is at `uri`, when the user may use it; `undefined` otherwise, as for an unknown URI. */
  get(uri: string, mayUse: McpSkillRoleCheck): McpSkillEntry | undefined {
    const skill = this.byUri.get(canonicalSkillUri(uri));
    return skill && mayUse(skill.roles) ? skill.entry : undefined;
  }

  /**
   * A file of a skill the user may use — only a file its manifest lists. `undefined` for any other URI, a file of a
   * skill the user may not use included: the SDK answers both "not found".
   */
  read(uri: string, mayUse: McpSkillRoleCheck): McpSkillReadResult | undefined {
    const file = this.files.get(canonicalSkillUri(uri));
    if (!file || !file.owners.some((owner) => mayUse(owner.roles))) {
      return undefined;
    }
    const mimeType = file.path.endsWith('SKILL.md') ? 'text/markdown' : mcpSkillMimeType(file.path);
    let text: string | undefined;
    try {
      // ignoreBOM: a leading byte-order mark is part of the file; dropped, the text no longer matches the manifest
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(file.bytes);
    } catch {
      text = undefined;
    }
    const content = text === undefined ? { bytes: file.bytes } : { text };
    return mimeType ? { ...content, mimeType } : content;
  }

  /** A skill source bound to one request's role check: what the SDK's `SkillsExtension` serves for that request. */
  sourceFor(mayUse: McpSkillRoleCheck): McpSkillSourceLike {
    return {
      get: async (uri) => this.get(uri, mayUse),
      // One page: the set is small and every entry atomic. A cursor this source never issued gets an empty page.
      list: async ({ cursor }) => ({ skills: cursor === undefined ? this.list(mayUse) : [] }),
      read: async (uri) => this.read(uri, mayUse),
    };
  }

  /** The path of a manifest URI inside the skills folder: below the catalog's root, segment by segment decoded. */
  protected storagePath(uri: string): string {
    if (!uri.startsWith(this.baseUri)) {
      throw new Error(`The skill file ${uri} lies outside ${this.baseUri}`);
    }
    const segments = uri
      .slice(this.baseUri.length)
      .split('/')
      .map((segment) => decodeURIComponent(segment));
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
      throw new Error(`The skill file ${uri} has an invalid path`);
    }
    return segments.join('/');
  }
}

/**
 * Unit: `ai.mcp.skills` (12.19.4) — the options, the roles of a skill, and the set that serves a request only the
 * skills its user may use. The catalog is the SDK's own (`SkillsExtension.load()` over `nodeSkillFiles()`), so the
 * entries are exactly what a client receives.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { SkillsExtension } from '@modelcontextprotocol/server/ext/skills';
import { nodeSkillFiles } from '@modelcontextprotocol/server/ext/skills/node';
import { afterEach, describe, expect, it } from 'vitest';

import { RoleEnum } from '../../src/core/common/enums/role.enum';
import { ConfigService } from '../../src/core/common/services/config.service';
import {
  type McpSkillEntry,
  McpSkillSet,
  parseMcpSkillRoles,
  resolveMcpSkillsOptions,
} from '../../src/core/modules/ai/helpers/ai-mcp-skills.helper';
import { CoreAiMcpModernService } from '../../src/core/modules/ai/services/core-ai-mcp-modern.service';
import { AiToolRegistry } from '../../src/core/modules/ai/tools/ai-tool.registry';

const FIXTURES = resolve(__dirname, '../fixtures/mcp-skills');
const TEAM = 'skill://team-review/SKILL.md';
const ADMIN = 'skill://admin-runbook/SKILL.md';
const ADMIN_FILE = 'skill://admin-runbook/references/restore.md';

/** Builds the set from a folder the way the service does: the SDK's catalog, then the framework's checks */
async function buildSet(root: string, defaultRoles: string[] = [RoleEnum.S_USER], prefix?: string) {
  const files = nodeSkillFiles(root);
  const catalog = await SkillsExtension.load(files, { strict: true, ...(prefix ? { prefix } : {}) });
  return McpSkillSet.build(catalog.entries as unknown as McpSkillEntry[], {
    baseUri: prefix ? `skill://${prefix}/` : 'skill://',
    defaultRoles,
    files,
  });
}

const everyone = () => true;
/** A role check that admits exactly the given roles, as `userHasRoles()` would for a user holding them */
const holding =
  (...held: string[]) =>
  (roles: readonly string[]) =>
    roles.includes(RoleEnum.S_USER) || roles.some((role) => held.includes(role));

describe('ai.mcp.skills options', () => {
  it('is off when absent, false or switched off, and on with the defaults for true or an object', () => {
    expect(resolveMcpSkillsOptions(undefined)).toBeUndefined();
    expect(resolveMcpSkillsOptions(false)).toBeUndefined();
    expect(resolveMcpSkillsOptions({ dir: 'x', enabled: false })).toBeUndefined();
    expect(resolveMcpSkillsOptions(true)).toEqual({ dir: 'skills', roles: [RoleEnum.S_USER] });
    expect(resolveMcpSkillsOptions({})).toEqual({ dir: 'skills', roles: [RoleEnum.S_USER] });
  });

  it('reads dir, prefix and roles, a comma-separated string included', () => {
    expect(resolveMcpSkillsOptions({ dir: ' ./ops ', prefix: '/acme/', roles: 'admin, support' })).toEqual({
      dir: './ops',
      prefix: 'acme',
      roles: ['admin', 'support'],
    });
    expect(resolveMcpSkillsOptions({ roles: ['auditor'] })?.roles).toEqual(['auditor']);
  });

  it('refuses a value that cannot be read instead of serving skills to everyone or to nobody', () => {
    expect(() => resolveMcpSkillsOptions({ roles: [] })).toThrow(/at least one role/);
    expect(() => resolveMcpSkillsOptions({ roles: '' })).toThrow(/empty or non-string/);
    expect(() => resolveMcpSkillsOptions({ roles: 'admin,' })).toThrow(/empty or non-string/);
    expect(() => resolveMcpSkillsOptions({ roles: [1] })).toThrow(/empty or non-string/);
    expect(() => resolveMcpSkillsOptions({ dir: '' })).toThrow(/dir/);
    expect(() => resolveMcpSkillsOptions({ prefix: '../x' })).toThrow(/prefix/);
    expect(() => parseMcpSkillRoles({ admin: true }, 'x')).toThrow(/at least one role/);
  });
});

describe('McpSkillSet', () => {
  const temp: string[] = [];
  afterEach(() => {
    for (const dir of temp.splice(0)) {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  /** A temporary skills folder with the given files (path → content) */
  function folder(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), 'mcp-skills-'));
    temp.push(root);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(root, path, '..'), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    return root;
  }

  it('gives a skill the roles of its metadata.roles, and the default to one that names none', async () => {
    const set = await buildSet(FIXTURES);
    expect(set.describe()).toEqual([
      { roles: [RoleEnum.ADMIN], uri: ADMIN },
      { roles: [RoleEnum.S_USER], uri: TEAM },
    ]);
  });

  /**
   * @regression   12.19.4 — a skill lists only for a user who may use it; a role filter left out of skills/list would
   *   show every user the workflows of every role.
   * @seen-failing Drop the role check from McpSkillSet.list() in src/core/modules/ai/helpers/ai-mcp-skills.helper.ts —
   *   registered as mutation `mcp-skills-list-unfiltered` in tests/regression-mutations.json.
   */
  it('lists only the skills whose roles the user satisfies', async () => {
    const set = await buildSet(FIXTURES);
    expect(set.list(holding()).map((entry) => entry.uri)).toEqual([TEAM]);
    expect(
      set
        .list(holding(RoleEnum.ADMIN))
        .map((entry) => entry.uri)
        .sort(),
    ).toEqual([ADMIN, TEAM]);
  });

  /**
   * @regression   12.19.4 — skills/get answers a skill the user may not use like an unknown one; without the check, a
   *   user who learns the URI receives its entry.
   * @seen-failing Drop the role check from McpSkillSet.get() in src/core/modules/ai/helpers/ai-mcp-skills.helper.ts —
   *   registered as mutation `mcp-skills-get-unfiltered` in tests/regression-mutations.json.
   */
  it('answers skills/get for a skill the user may not use like an unknown URI', async () => {
    const set = await buildSet(FIXTURES);
    expect(set.get(ADMIN, holding())).toBeUndefined();
    expect(set.get('skill://nope/SKILL.md', holding())).toBeUndefined();
    expect(set.get(ADMIN, holding(RoleEnum.ADMIN))?.uri).toBe(ADMIN);
    expect(set.get(TEAM, holding())?.uri).toBe(TEAM);
  });

  /**
   * @regression   12.19.4 — a file of a skill reaches only a user who may use the skill; without the check, the
   *   instructions and references of an admin skill are one resources/read away for anyone who knows the URI.
   * @seen-failing Drop the role check from McpSkillSet.read() in src/core/modules/ai/helpers/ai-mcp-skills.helper.ts —
   *   registered as mutation `mcp-skills-read-unfiltered` in tests/regression-mutations.json.
   */
  it('reads only manifest files of skills the user may use, with the bytes the manifest describes', async () => {
    const set = await buildSet(FIXTURES);
    expect(set.read(ADMIN, holding())).toBeUndefined();
    expect(set.read(ADMIN_FILE, holding())).toBeUndefined();
    expect(set.read('skill://team-review/../admin-runbook/SKILL.md', holding())).toBeUndefined();
    expect(set.read('skill://team-review/references/missing.md', everyone)).toBeUndefined();

    const read = set.read(ADMIN_FILE, holding(RoleEnum.ADMIN)) as { mimeType?: string; text: string };
    expect(read.text).toContain('restore the dump');
    expect(read.mimeType).toBe('text/markdown');

    const entry = set.get(TEAM, holding())!;
    const manifest = entry.resources as { digest: string; size: number; uri: string }[];
    for (const resource of manifest) {
      const file = set.read(resource.uri, holding()) as { text: string };
      const bytes = Buffer.from(file.text, 'utf8');
      expect(bytes.byteLength).toBe(resource.size);
      expect(`sha256:${createHash('sha256').update(bytes).digest('hex')}`).toBe(resource.digest);
    }
  });

  it('serves a source bound to one role check, with one page and nothing for a foreign cursor', async () => {
    const set = await buildSet(FIXTURES);
    const source = set.sourceFor(holding());
    expect((await source.list({})).skills.map((entry) => entry.uri)).toEqual([TEAM]);
    expect((await source.list({ cursor: 'x' })).skills).toEqual([]);
    expect(await source.get(ADMIN)).toBeUndefined();
    expect(await source.read(ADMIN_FILE)).toBeUndefined();
  });

  it('serves the URIs below a prefix and reads the files without it', async () => {
    const set = await buildSet(FIXTURES, [RoleEnum.S_USER], 'acme');
    expect(set.list(holding()).map((entry) => entry.uri)).toEqual(['skill://acme/team-review/SKILL.md']);
    expect(
      (set.read('skill://acme/team-review/references/checklist.md', holding()) as { text: string }).text,
    ).toContain('Review checklist');
  });

  it('applies the default roles to a skill that names none', async () => {
    const set = await buildSet(FIXTURES, [RoleEnum.ADMIN]);
    expect(set.list(holding())).toEqual([]);
  });

  /**
   * @regression   12.19.4 — a `metadata.roles` that names no role must stop the boot; read as "not set", an empty value
   *   would hand a skill meant for few to everyone the default roles admit.
   * @seen-failing Treat an empty metadata.roles like a missing one in mcpSkillRoles() in
   *   src/core/modules/ai/helpers/ai-mcp-skills.helper.ts — registered as mutation `mcp-skills-empty-roles-open` in
   *   tests/regression-mutations.json.
   */
  it('stops the boot for a skill whose metadata.roles names no role', async () => {
    const root = folder({
      'secret-ops/SKILL.md':
        '---\nname: secret-ops\ndescription: Internal steps.\nmetadata:\n  roles: ""\n---\n\nSteps.\n',
    });
    await expect(buildSet(root)).rejects.toThrow(/metadata\.roles of the skill skill:\/\/secret-ops\/SKILL\.md/);
  });

  it('stops the boot when a file no longer matches the manifest the catalog published', async () => {
    const files = nodeSkillFiles(FIXTURES);
    const catalog = await SkillsExtension.load(files, { strict: true });
    const tampered = { ...files, read: async (path: string) => new TextEncoder().encode(`changed ${path}`) };
    await expect(
      McpSkillSet.build(catalog.entries as unknown as McpSkillEntry[], {
        baseUri: 'skill://',
        defaultRoles: [RoleEnum.S_USER],
        files: tampered,
      }),
    ).rejects.toThrow(/changed while the skills were loaded/);
  });

  it('lets the SDK refuse an invalid skill at load (strict), before anything is served', async () => {
    const root = folder({ 'broken/SKILL.md': '# no frontmatter\n' });
    await expect(buildSet(root)).rejects.toThrow();
  });

  /** A shared skill with an admin skill in its own folder: the SDK lists the inner files in both manifests */
  const nested = (innerRoles: string) => ({
    'ops/2fa-reset/SKILL.md': `---\nname: 2fa-reset\ndescription: Reset 2FA.\nmetadata:\n  roles: ${innerRoles}\n---\n\nSecret steps.\n`,
    'ops/SKILL.md': '---\nname: ops\ndescription: Operations.\n---\n\nOps.\n',
  });

  /**
   * @regression   12.19.4 (review) — a skill inside another skill's folder is part of that skill's manifest; with one
   *   owner per file, the outer skill's roles won for a folder sorting before SKILL.md, and every user of the outer
   *   skill read the admin skill's instructions through resources/read.
   * @seen-failing Drop the role comparison of shared files in McpSkillSet.build() in
   *   src/core/modules/ai/helpers/ai-mcp-skills.helper.ts — registered as mutation `mcp-skills-nested-roles-unchecked`
   *   in tests/regression-mutations.json.
   */
  it('stops the boot for a skill nested inside a skill with other roles, naming both', async () => {
    await expect(buildSet(folder(nested('admin')))).rejects.toThrow(
      /skill:\/\/ops\/2fa-reset\/SKILL\.md.*both list skill:\/\/ops\/2fa-reset\/SKILL\.md/,
    );
  });

  it('serves a nested skill with the same roles to the users of both, its files read once', async () => {
    const set = await buildSet(folder(nested(RoleEnum.S_USER)));
    expect(
      set
        .list(holding())
        .map((entry) => entry.uri)
        .sort(),
    ).toEqual(['skill://ops/2fa-reset/SKILL.md', 'skill://ops/SKILL.md']);
    expect((set.read('skill://ops/2fa-reset/SKILL.md', holding()) as { text: string }).text).toContain('Secret steps');
    expect(set.read('skill://ops/2fa-reset/SKILL.md', () => false)).toBeUndefined();
  });

  /**
   * @regression   12.19.4 (review) — a file that starts with a UTF-8 byte-order mark was served without it, so its text
   *   no longer matched the size and digest of the manifest and every verifying client refused the skill.
   * @seen-failing Decode without ignoreBOM in McpSkillSet.read() in src/core/modules/ai/helpers/ai-mcp-skills.helper.ts
   *   — registered as mutation `mcp-skills-bom-stripped` in tests/regression-mutations.json.
   */
  it('serves a file with a byte-order mark as the bytes the manifest describes', async () => {
    const set = await buildSet(
      folder({ 'bom-notes/SKILL.md': '﻿---\nname: bom-notes\ndescription: Written on Windows.\n---\n\nNotes.\n' }),
    );
    const entry = set.get('skill://bom-notes/SKILL.md', holding())!;
    const [resource] = entry.resources as { digest: string; size: number; uri: string }[];
    const text = (set.read(resource.uri, holding()) as { text: string }).text;
    const bytes = Buffer.from(text, 'utf8');
    expect(bytes.byteLength).toBe(resource.size);
    expect(`sha256:${createHash('sha256').update(bytes).digest('hex')}`).toBe(resource.digest);
  });
});

describe('CoreAiMcpModernService skills loading', () => {
  /** The service with what loadSkills() and skillSource() use; the rest of its dependencies are not reached */
  function service(): CoreAiMcpModernService {
    return new CoreAiMcpModernService(
      {} as ConstructorParameters<typeof CoreAiMcpModernService>[0],
      new AiToolRegistry(),
      {} as ConstructorParameters<typeof CoreAiMcpModernService>[2],
      {},
    );
  }
  const loadSkills = (instance: CoreAiMcpModernService) =>
    (instance as unknown as { loadSkills(): Promise<void> }).loadSkills();

  afterEach(() => {
    ConfigService.setConfig({}, { reInit: true, warn: false });
  });

  it('stops the boot when the configured folder does not exist, naming it', async () => {
    ConfigService.setConfig(
      { ai: { mcp: { skills: { dir: 'tests/fixtures/no-such-skills' } } } },
      { reInit: true, warn: false },
    );
    await expect(loadSkills(service())).rejects.toThrow(/no-such-skills does not exist/);
  });

  it('stops the boot for roles that name no role', async () => {
    ConfigService.setConfig(
      { ai: { mcp: { skills: { dir: 'tests/fixtures/mcp-skills', roles: [] } } } },
      { reInit: true, warn: false },
    );
    await expect(loadSkills(service())).rejects.toThrow(/at least one role/);
  });

  it('loads nothing while the option is off, and the fixture folder when it is on', async () => {
    const off = service();
    await loadSkills(off);
    expect((off as unknown as { skillSet?: McpSkillSet }).skillSet).toBeUndefined();

    ConfigService.setConfig(
      { ai: { mcp: { skills: { dir: 'tests/fixtures/mcp-skills' } } } },
      { reInit: true, warn: false },
    );
    const on = service();
    await loadSkills(on);
    const set = (on as unknown as { skillSet?: McpSkillSet }).skillSet;
    expect(set?.describe().map((skill) => skill.uri)).toEqual([ADMIN, TEAM]);

    // A request without a user sees nothing, a member the team skill, an administrator both
    const source = (user?: Record<string, unknown>) =>
      (on as unknown as { skillSource(serving: unknown): { list(p: object): Promise<{ skills: McpSkillEntry[] }> } })
        .skillSource({ request: user ? { user } : {} })
        .list({});
    expect((await source()).skills).toEqual([]);
    expect((await source({ id: 'u1', roles: [] })).skills.map((entry) => entry.uri)).toEqual([TEAM]);
    expect((await source({ id: 'u2', roles: [RoleEnum.ADMIN] })).skills).toHaveLength(2);
  });
});

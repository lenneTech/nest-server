/**
 * E2E: Agent Skills over MCP on the 2026-07-28 path (12.19.4, `ai.mcp.skills`, SEP-2640).
 *
 * The server publishes the skills of `tests/fixtures/mcp-skills`: `team-review` (no roles of its own, so the default
 * `s_user`) and `admin-runbook` (`metadata.roles: admin`). The requests are written by hand (JSON-RPC over Streamable
 * HTTP with the 2026 envelope and headers), so the test sees exactly what goes over the wire: the capability in
 * `server/discover`, `skills/list`, `skills/get` and `resources/read` — and that a skill a user may not use is
 * answered in every method like one that does not exist.
 */
import { createHash } from 'node:crypto';

import { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CoreBetterAuthModule, RoleEnum, TestHelper } from '../src';
import envConfig from '../src/config.env';
import { ConfigService } from '../src/core/common/services/config.service';
import {
  apiTokenIamConfig,
  ApiTokenTestUser,
  bootApiTokenIamApp,
  signUpAndSignIn,
} from './helpers/api-token-e2e.helpers';
import { type IamTestDb, openIamTestDb } from './helpers/iam-test-db';

const SKILLS = 'io.modelcontextprotocol/skills';
const TEAM = 'skill://team-review/SKILL.md';
const ADMIN = 'skill://admin-runbook/SKILL.md';
const ADMIN_FILE = 'skill://admin-runbook/references/restore.md';

/** A skill entry as `skills/list` and `skills/get` send it */
interface SkillOnTheWire {
  frontmatter?: { metadata?: Record<string, string>; name?: string };
  resources?: { digest: string; size: number; uri: string }[];
  uri: string;
}

/** What the requests of this suite read from a JSON-RPC answer */
interface RpcAnswer {
  error?: { code: number; data?: unknown; message: string };
  result?: {
    cacheScope?: string;
    capabilities?: { extensions?: Record<string, unknown>; resources?: unknown };
    contents?: { text?: string }[];
    resultType?: string;
    skill?: SkillOnTheWire;
    skills?: SkillOnTheWire[];
  };
}

describe('MCP Skills extension on the 2026-07-28 path (e2e)', () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  let iamDb: IamTestDb;
  let previousConfig: typeof ConfigService.configFastButReadOnly;
  let member: ApiTokenTestUser;
  let admin: ApiTokenTestUser;
  let nextId = 1;

  /** One 2026-07-28 request as a client sends it; answers the JSON-RPC `result` or `error` */
  async function rpc(
    token: string,
    method: string,
    params: Record<string, unknown>,
    name?: string,
  ): Promise<RpcAnswer> {
    const response = await fetch(`${baseUrl}/mcp`, {
      body: JSON.stringify({
        id: nextId++,
        jsonrpc: '2.0',
        method,
        params: {
          ...params,
          _meta: {
            'io.modelcontextprotocol/clientCapabilities': { extensions: { [SKILLS]: {} } },
            'io.modelcontextprotocol/clientInfo': { name: 'e2e-skills', version: '1.0.0' },
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          },
        },
      }),
      headers: {
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'mcp-method': method,
        ...(name ? { 'mcp-name': name } : {}),
        'mcp-protocol-version': '2026-07-28',
      },
      method: 'POST',
    });
    const text = await response.text();
    return response.headers.get('content-type')?.includes('text/event-stream')
      ? JSON.parse(
          text
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trim())
            .pop() ?? '{}',
        )
      : JSON.parse(text);
  }

  const listSkills = (token: string) => rpc(token, 'skills/list', {});
  const getSkill = (token: string, uri: string) => rpc(token, 'skills/get', { uri });
  const readFile = (token: string, uri: string) => rpc(token, 'resources/read', { uri }, uri);

  beforeAll(async () => {
    previousConfig = ConfigService.configFastButReadOnly;
    const config = apiTokenIamConfig('mcp-skills', {
      ai: { ...envConfig.ai, mcp: { skills: { dir: 'tests/fixtures/mcp-skills' } } },
    });
    app = await bootApiTokenIamApp(config);
    const server = app.getHttpServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const helper = new TestHelper(app);
    iamDb = await openIamTestDb(config.mongoose.uri, { users: 'mongodb' });
    member = await signUpAndSignIn(helper, iamDb, 'mcp-skills-member');
    admin = await signUpAndSignIn(helper, iamDb, 'mcp-skills-admin', [RoleEnum.ADMIN]);
  });

  afterAll(async () => {
    const server = app?.getHttpServer();
    if (server?.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await app?.close();
    await iamDb?.close();
    CoreBetterAuthModule.reset();
    if (previousConfig) {
      ConfigService.setConfig(previousConfig, { reInit: true, warn: false });
    }
  });

  it('advertises the extension and the resources capability in server/discover', async () => {
    const { result } = await rpc(member.token, 'server/discover', {});
    expect(result?.capabilities?.extensions?.[SKILLS]).toEqual({});
    expect(result?.capabilities?.resources).toBeDefined();
  });

  /**
   * @regression   12.19.4 — every request's skills are those its user may use; a source built without the user's role
   *   check would list, hand out and read the admin skill for every member.
   * @seen-failing Build the skill source with a check that admits every role in skillSource() in
   *   src/core/modules/ai/services/core-ai-mcp-modern.service.ts — registered as mutation
   *   `mcp-skills-source-ignores-user` in tests/regression-mutations.json.
   */
  it('lists, gets and reads a skill only for a user who may use it', async () => {
    const memberList = await listSkills(member.token);
    expect(memberList.result?.skills?.map((skill: { uri: string }) => skill.uri)).toEqual([TEAM]);
    expect(memberList.result?.resultType).toBe('complete');
    expect(memberList.result?.cacheScope).toBe('private');

    const adminList = await listSkills(admin.token);
    expect(adminList.result?.skills?.map((skill: { uri: string }) => skill.uri).sort()).toEqual([ADMIN, TEAM]);

    const hiddenGet = await getSkill(member.token, ADMIN);
    const unknownGet = await getSkill(member.token, 'skill://nope/SKILL.md');
    expect(hiddenGet.result).toBeUndefined();
    expect(hiddenGet.error?.code).toBe(-32602);
    expect(hiddenGet.error?.code).toBe(unknownGet.error?.code);

    const hiddenRead = await readFile(member.token, ADMIN_FILE);
    const unknownRead = await readFile(member.token, 'skill://nope/SKILL.md');
    expect(hiddenRead.result).toBeUndefined();
    expect(hiddenRead.error?.code).toBe(-32602);
    expect(hiddenRead.error?.code).toBe(unknownRead.error?.code);
    expect(JSON.stringify(hiddenRead)).not.toContain('restore the dump');

    const adminGet = await getSkill(admin.token, ADMIN);
    expect(adminGet.result?.skill?.uri).toBe(ADMIN);
    const adminRead = await readFile(admin.token, ADMIN_FILE);
    expect(adminRead.result?.contents?.[0]?.text).toContain('restore the dump');
  });

  it('serves every file with the size and digest its manifest publishes, and the frontmatter unchanged', async () => {
    const { result } = await getSkill(member.token, TEAM);
    const skill = result?.skill;
    expect(skill?.frontmatter?.name).toBe('team-review');
    expect(skill?.resources?.map((resource: { uri: string }) => resource.uri).sort()).toEqual([
      TEAM,
      'skill://team-review/references/checklist.md',
    ]);
    for (const resource of skill?.resources ?? []) {
      const read = await readFile(member.token, resource.uri);
      const bytes = Buffer.from(read.result?.contents?.[0]?.text ?? '', 'utf8');
      expect(bytes.byteLength).toBe(resource.size);
      expect(`sha256:${createHash('sha256').update(bytes).digest('hex')}`).toBe(resource.digest);
    }

    const admins = await getSkill(admin.token, ADMIN);
    expect(admins.result?.skill?.frontmatter?.metadata).toEqual({ roles: 'admin' });
  });
});

/**
 * Generate FRAMEWORK-API.md — a compact, machine-readable API reference
 * extracted from the nest-server source code via ts-morph.
 *
 * Run: npx tsx scripts/generate-framework-api.ts
 * Integrated into: pnpm run build (post-step)
 */

import { Project, type InterfaceDeclaration } from 'ts-morph';
import { execSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

// The package is an ES module since 12.0.0 (`"type": "module"`), so tsx runs this file as ESM.
const ROOT = resolve(import.meta.dirname, '..');
const OUTPUT = resolve(ROOT, 'FRAMEWORK-API.md');

// ─── ts-morph setup ──────────────────────────────────────────────

const project = new Project({ tsConfigFilePath: resolve(ROOT, 'tsconfig.json') });

function getSourceFile(relativePath: string) {
  const full = resolve(ROOT, relativePath);
  const sf = project.getSourceFile(full);
  if (!sf) throw new Error(`Source file not found: ${full}`);
  return sf;
}

// ─── Interface extraction ────────────────────────────────────────

function extractInterfaceFields(iface: InterfaceDeclaration): string[] {
  return iface.getProperties().map((prop) => {
    const name = prop.getName();
    const type = prop
      .getType()
      .getText(prop)
      .replace(/import\([^)]+\)\./g, '');
    const optional = prop.hasQuestionToken() ? '?' : '';
    const jsDocs = prop.getJsDocs();
    let defaultVal = '';
    let description = '';

    for (const doc of jsDocs) {
      const text = doc.getDescription().trim();
      if (text) description = text.split('\n')[0].trim();
      for (const tag of doc.getTags()) {
        if (tag.getTagName() === 'default') {
          defaultVal = tag.getCommentText()?.trim() || '';
        }
      }
    }

    const parts = [`  - \`${name}${optional}\`: \`${truncateType(type)}\``];
    if (defaultVal) parts.push(`(default: \`${defaultVal}\`)`);
    if (description) parts.push(`— ${truncateDescription(description)}`);
    return parts.join(' ');
  });
}

function truncateType(type: string): string {
  // Simplify very long union/intersection types
  if (type.length > 80) {
    return type.substring(0, 77) + '...';
  }
  return type;
}

function truncateDescription(desc: string): string {
  if (desc.length > 120) {
    return desc.substring(0, 117) + '...';
  }
  return desc;
}

// ─── CrudService method extraction ──────────────────────────────

function extractCrudServiceMethods(): string[] {
  const sf = getSourceFile('src/core/common/services/crud.service.ts');
  const crudClass = sf.getClassOrThrow('CrudService');
  const methods: string[] = [];

  for (const method of crudClass.getMethods()) {
    const name = method.getName();
    // Skip private methods and overload implementations
    if (name.startsWith('#') || name.startsWith('_')) continue;

    const isAsync = method.isAsync();
    const params = method.getParameters().map((p) => {
      const paramName = p.getName();
      const paramType = p
        .getType()
        .getText(p)
        .replace(/import\([^)]+\)\./g, '');
      const optional = p.hasQuestionToken() || p.hasInitializer() ? '?' : '';
      return `${paramName}${optional}: ${truncateType(paramType)}`;
    });

    const returnType = method
      .getReturnType()
      .getText(method)
      .replace(/import\([^)]+\)\./g, '');

    // Get first line of JSDoc
    let desc = '';
    for (const doc of method.getJsDocs()) {
      const text = doc.getDescription().trim();
      if (text) {
        desc = text.split('\n')[0].trim();
        break;
      }
    }

    const asyncPrefix = isAsync ? 'async ' : '';
    const line = `- \`${asyncPrefix}${name}(${params.join(', ')})\`: \`${truncateType(returnType)}\`${desc ? ` — ${truncateDescription(desc)}` : ''}`;
    methods.push(line);
  }

  return methods;
}

// ─── CoreModule.forRoot extraction ──────────────────────────────

function extractForRootSignatures(): string[] {
  const sf = getSourceFile('src/core.module.ts');
  const coreModule = sf.getClassOrThrow('CoreModule');
  const lines: string[] = [];

  // Get the method with overloads
  const forRootMethods = coreModule.getMethod('forRoot');
  if (!forRootMethods) return lines;

  const overloads = forRootMethods.getOverloads();
  for (const overload of overloads) {
    const params = overload.getParameters().map((p) => {
      const name = p.getName();
      const type = p
        .getType()
        .getText(p)
        .replace(/import\([^)]+\)\./g, '');
      const optional = p.hasQuestionToken() ? '?' : '';
      return `${name}${optional}: ${truncateType(type)}`;
    });
    const returnType = overload
      .getReturnType()
      .getText(overload)
      .replace(/import\([^)]+\)\./g, '');
    // The legacy 3+ param signature is deprecated; the IAM-only (1-2 params) is recommended.
    const isDeprecated = overload.getParameters().length > 2;
    const prefix = isDeprecated ? '~~' : '';
    const suffix = isDeprecated ? '~~ *(deprecated)*' : '';
    lines.push(`- ${prefix}\`CoreModule.forRoot(${params.join(', ')})\`: \`${truncateType(returnType)}\`${suffix}`);
  }

  return lines;
}

// ─── Module overview ────────────────────────────────────────────

// ─── Exception extraction ────────────────────────────────────────

/**
 * Collect the exported error helpers (classes and factories) from the exception directories.
 *
 * Extracted from source rather than hard-coded: a new exception must show up here automatically,
 * otherwise a public export that changes HTTP semantics stays invisible in the very file CLAUDE.md
 * advertises as the framework's machine-readable API surface.
 */
function extractExceptions(): string[] {
  const rows: string[] = [];

  for (const sf of project.getSourceFiles(['src/core/**/exceptions/*.ts'])) {
    const file = sf.getFilePath().replace(`${ROOT}/`, '');

    for (const [name, decls] of sf.getExportedDeclarations()) {
      const decl = decls[0];
      if (!decl) continue;

      const kind = decl.getKindName();
      if (kind !== 'ClassDeclaration' && kind !== 'FunctionDeclaration') continue;

      const doc = (decl as any).getJsDocs?.()[0]?.getDescription?.() ?? '';
      const summary = truncateDescription(doc.trim().split('\n')[0] ?? '');
      const signature = kind === 'FunctionDeclaration' ? `${name}()` : name;

      rows.push(`| \`${signature}\` | ${summary || '—'} | \`${file}\` |`);
    }
  }

  return rows.sort();
}

function extractCoreModules(): string[] {
  const lines: string[] = [];
  const modulesDir = resolve(ROOT, 'src/core/modules');

  const dirs = readdirSync(modulesDir, { withFileTypes: true })
    .filter((d: any) => d.isDirectory())
    .map((d: any) => d.name)
    .sort();

  for (const dir of dirs) {
    const readmePath = resolve(modulesDir, dir, 'README.md');
    const checklistPath = resolve(modulesDir, dir, 'INTEGRATION-CHECKLIST.md');
    const hasReadme = existsSync(readmePath);
    const hasChecklist = existsSync(checklistPath);

    const docs: string[] = [];
    if (hasReadme) docs.push('README');
    if (hasChecklist) docs.push('CHECKLIST');

    lines.push(`| \`${dir}\` | ${docs.join(', ') || '—'} | \`src/core/modules/${dir}/\` |`);
  }

  return lines;
}

// ─── Main ───────────────────────────────────────────────────────

function main() {
  const serverOptionsSf = getSourceFile('src/core/common/interfaces/server-options.interface.ts');

  // Extract key interfaces
  const targetInterfaces = [
    'IServerOptions',
    'IAuth',
    'IMultiTenancy',
    'IErrorCode',
    'IJwt',
    'ICookiesConfig',
    'ICorsConfig',
    'IAi',
    'IAiRateLimit',
    'IAiDefaultConnection',
    // 11.33.0 infrastructure — without these the reference shows only the type NAMES, so a
    // consumer reading it from node_modules cannot see a single field or default.
    // IFileConfig belongs here for a second reason: `downloadRoles` / `uploadRoles` /
    // `deleteRoles` / `storage` / `storageDir` are the configuration of 11.33.0's headline
    // BREAKING change (file endpoints are no longer public), so leaving it out hides exactly
    // the knobs a consumer has to reach for after the upgrade.
    'IFileConfig',
    'IRedisConfig',
    'IS3Config',
    'ITusConfig',
    // 12.17.0: how class and handler @Roles() combine for every guard (security.routeRoles) and the
    // @Restricted() fallback on routes — the rule every new controller and AI tool depends on.
    'IRouteRolesConfig',
    'ICoreModuleOverrides',
  ];

  const interfaceSections: string[] = [];

  for (const name of targetInterfaces) {
    const iface = serverOptionsSf.getInterface(name);
    if (!iface) continue;

    const fields = extractInterfaceFields(iface);
    interfaceSections.push(`### ${name}\n\n${fields.join('\n')}`);
  }

  // IBetterAuth is a type alias (union), extract the underlying interfaces
  const betterAuthInterfaces = [
    'IBetterAuthPasskeyConfig',
    'IBetterAuthTwoFactorConfig',
    'IBetterAuthJwtConfig',
    'IBetterAuthEmailVerificationConfig',
    'IBetterAuthRateLimit',
    'IBetterAuthSignUpChecksConfig',
    'IBetterAuthUserField',
  ];

  for (const name of betterAuthInterfaces) {
    const iface = serverOptionsSf.getInterface(name);
    if (!iface) continue;

    const fields = extractInterfaceFields(iface);
    interfaceSections.push(`### ${name}\n\n${fields.join('\n')}`);
  }

  // IBetterAuth type alias — document it specially
  const betterAuthAlias = serverOptionsSf.getTypeAlias('IBetterAuth');
  if (betterAuthAlias) {
    // Get the two underlying interfaces
    const withPasskey = serverOptionsSf.getInterface('IBetterAuthWithPasskey');
    const withoutPasskey = serverOptionsSf.getInterface('IBetterAuthWithoutPasskey');
    const baseFields: string[] = [];

    // Use whichever has the most fields as the reference
    const ref = withoutPasskey || withPasskey;
    if (ref) {
      baseFields.push(...extractInterfaceFields(ref));
    }

    interfaceSections.splice(
      // Insert after IServerOptions
      interfaceSections.findIndex((s) => s.startsWith('### IAuth')) || 1,
      0,
      `### IBetterAuth (type alias: IBetterAuthWithoutPasskey | IBetterAuthWithPasskey)\n\nWhen \`passkey\` is enabled, \`trustedOrigins\` is required (compile-time enforcement).\n\n${baseFields.join('\n')}`,
    );
  }

  // ServiceOptions
  const serviceOptionsSf = getSourceFile('src/core/common/interfaces/service-options.interface.ts');
  const serviceOptionsIface = serviceOptionsSf.getInterface('ServiceOptions');
  if (serviceOptionsIface) {
    const fields = extractInterfaceFields(serviceOptionsIface);
    interfaceSections.push(`### ServiceOptions\n\n${fields.join('\n')}`);
  }

  // CrudService methods
  const crudMethods = extractCrudServiceMethods();

  // CoreModule.forRoot signatures
  const forRootSigs = extractForRootSignatures();

  // Core modules overview
  const coreModules = extractCoreModules();

  // Exported error helpers
  const exceptions = extractExceptions();

  // ─── Assemble document ─────────────────────────────────────────

  const version = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf-8')).version;

  // Derived from the SOURCE, never from the wall clock.
  //
  // `new Date()` here meant every `pnpm run build` on a new day rewrote this tracked file with
  // no source change behind it. That is not cosmetic: `build` is a step inside `check`, so
  // merely verifying the repo dirtied the working tree — and on 2026-09-03 it produced a
  // phantom path in a provenance audit, complete with an mtime and an apparent author, costing
  // two sessions a round of "did you change this?" over a one-line diff nobody had written.
  //
  // The commit date of HEAD answers the question the line is actually asking ("how current is
  // this?"). Outside a git checkout (an npm consumer rebuilding from the tarball) there is no
  // honest answer, so the clause is dropped rather than guessed. HEAD's date alone is not stable
  // either — see the comparison before the write below.
  let generatedFrom = '';
  try {
    const committed = execSync('git log -1 --format=%cs', { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(committed)) {
      generatedFrom = ` as of ${committed}`;
    }
  } catch {
    /* not a git checkout — omit the date rather than invent one */
  }

  const doc = `# @lenne.tech/nest-server — Framework API Reference

> Auto-generated from source code${generatedFrom} (v${version})
> File: \`FRAMEWORK-API.md\` — compact, machine-readable API surface for Claude Code

## CoreModule.forRoot()

${forRootSigs.join('\n')}

## Configuration Interfaces

${interfaceSections.join('\n\n')}

## CrudService Methods

Base class for all services. Located at \`src/core/common/services/crud.service.ts\`.

Generic: \`CrudService<Model, CreateInput, UpdateInput>\`

${crudMethods.join('\n')}

**Variants:** Each method has three variants:
- \`method()\` — Standard: applies \`securityCheck()\`, respects permissions
- \`methodForce()\` — Bypasses \`securityCheck()\`, still applies input validation
- \`methodRaw()\` — Direct database access, no security or validation

## Core Modules

| Module | Docs | Path |
|--------|------|------|
${coreModules.join('\n')}

## Errors & Status Codes

One 401/403 policy across all permission layers (role guards, tenant guard, \`check()\`,
\`checkRestricted()\`, model \`securityCheck()\`):

| Situation | Status | Message |
|-----------|--------|---------|
| Requester is **not authenticated** | **401** | \`ErrorCode.UNAUTHORIZED\` |
| Requester **is authenticated** but lacks a right | **403** | \`ErrorCode.ACCESS_DENIED\` |
| \`S_NO_ONE\` (locked for everyone, even admins) | **403 always** | \`ErrorCode.ACCESS_DENIED\` |

Never hand-roll the decision — use \`accessDeniedException(user)\`. It returns the **native**
\`ForbiddenException\` / \`UnauthorizedException\`, so \`instanceof\` checks and \`@Catch(...)\` filters
in consuming projects keep working.

### Exported error helpers

| Export | Purpose | Path |
|--------|---------|------|
${exceptions.join('\n')}

## Key Source Files

| File | Purpose |
|------|---------|
| \`src/core.module.ts\` | CoreModule.forRoot() — module registration |
| \`src/core/common/interfaces/server-options.interface.ts\` | All config interfaces |
| \`src/core/common/interfaces/service-options.interface.ts\` | ServiceOptions interface |
| \`src/core/common/services/crud.service.ts\` | CrudService base class |
| \`src/core/common/services/config.service.ts\` | ConfigService (global) |
| \`src/core/common/decorators/\` | @Restricted, @Roles, @CurrentUser, @UnifiedField |
| \`src/core/common/helpers/route-roles.helper.ts\` | resolveRouteRoles() — how class and handler @Roles() combine for every guard (security.routeRoles) |
| \`src/core/common/helpers/route-self.helper.ts\` | grantsSelf() / routeTargetId() — S_SELF on a route, one rule for all three guards |
| \`src/core/common/exceptions/\` | accessDeniedException — the 401/403 policy |
| \`src/core/common/interceptors/\` | CheckResponse, CheckSecurity, ResponseModel |
| \`src/core/common/helpers/process-diagnostics.helper.ts\` | installProcessDiagnostics() / handleFatalBootstrapError — opt-in, wire into your own main.ts |
| \`docs/REQUEST-LIFECYCLE.md\` | Complete request lifecycle |
| \`docs/security-overrides.md\` | pnpm overrides are NOT inherited — which entries your project still needs |
| \`.claude/rules/\` | Detailed rules for architecture, security, testing |
`;

  // The date is self-referential: this file is committed in the very commit whose date it would
  // have to show, so HEAD's date moves the moment that commit lands, and the next build rewrites
  // the line again (11.43.1 shipped "as of 2026-10-18", its parent's date, and every build after
  // it dirtied the tree). So the date is compared away: an unchanged API keeps the file, and its
  // date, as it is. Only the date clause is ignored, not the whole line, because the version sits
  // on the same line and a version bump must still rewrite the file.
  const withoutDate = (text: string) =>
    text.replace(/^(> Auto-generated from source code) as of \d{4}-\d{2}-\d{2}/m, '$1');
  if (existsSync(OUTPUT) && withoutDate(readFileSync(OUTPUT, 'utf-8')) === withoutDate(doc)) {
    console.log(`${OUTPUT} is up to date (${(doc.length / 1024).toFixed(1)} KB)`);
    return;
  }

  writeFileSync(OUTPUT, doc, 'utf-8');
  console.log(`Generated ${OUTPUT} (${(doc.length / 1024).toFixed(1)} KB)`);
}

main();

/**
 * Every action from outside this repository runs at a fixed commit.
 *
 * A tag can be moved to other code at any time, and the publish job holds the right to publish to npm. Dependabot
 * raises the commits and keeps the version in the trailing comment current (`.github/dependabot.yml`).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const GITHUB_DIR = resolve(process.cwd(), '.github');
const PINNED = /^[\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/;
/** A container image used as an action is fixed by its digest */
const PINNED_IMAGE = /^docker:\/\/\S+@sha256:[0-9a-f]{64}(?: #.*)?$/;

const isPinned = (value: string) => PINNED.test(value) || PINNED_IMAGE.test(value);

/** Workflow and composite action files, relative to `.github` */
const FILES = readdirSync(GITHUB_DIR, { recursive: true, encoding: 'utf8' }).filter((file) => /\.ya?ml$/.test(file));

/** The value of every `uses:` entry, comment included, without the actions of this repository */
function externalActions(source: string): string[] {
  return [...source.matchAll(/^\s*(?:-\s+)?uses:\s*(.+?)\s*$/gm)]
    .map((match) => match[1])
    .filter((value) => !value.startsWith('./'));
}

describe('GitHub Actions run at fixed commits', () => {
  it('reads the workflows', () => {
    const all = FILES.flatMap((file) => externalActions(readFileSync(join(GITHUB_DIR, file), 'utf8')));
    expect(all.length).toBeGreaterThan(10);
  });

  it.each(FILES)('%s names a commit and its version for every external action', (file) => {
    const open = externalActions(readFileSync(join(GITHUB_DIR, file), 'utf8')).filter((value) => !isPinned(value));
    expect(open).toEqual([]);
  });

  it.each([
    'actions/checkout@v7',
    'actions/checkout@main',
    'actions/checkout@3d3c42e # v7.0.1',
    `a/b@${'0'.repeat(40)}`,
  ])('refuses %s', (value) => {
    expect(externalActions(`      - uses: ${value}\n`)).toEqual([value]);
    expect(isPinned(value)).toBe(false);
  });

  it('accepts an image with a digest and leaves out the actions of this repository', () => {
    expect(isPinned(`docker://alpine@sha256:${'0'.repeat(64)}`)).toBe(true);
    expect(externalActions('      - uses: ./.github/actions/test-infra\n')).toEqual([]);
  });
});

describe('workflow tokens', () => {
  it.each(['build.yml', 'regression-evidence.yml', 'windows.yml'])('%s only reads the repository', (file) => {
    const source = readFileSync(join(GITHUB_DIR, 'workflows', file), 'utf8');
    expect(source).toMatch(/^permissions:\n {2}contents: read\n\n/m);
    expect(source).not.toMatch(/:\s*write(?:-all)?\s*$/m);
  });
});

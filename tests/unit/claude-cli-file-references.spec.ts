import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ResolvedAiConnection } from '../../src/core/modules/ai/interfaces/resolved-ai-connection.interface';

import { ClaudeCliProvider } from '../../src/core/modules/ai/providers/claude-cli.provider';

/**
 * `claude -p` replaces `@path` in its prompt with the content of that file, even with `--tools ""`. Foreign text in the
 * prompt would choose which file of the server goes to the provider. Measured with claude 2.1.358: `@/path` was read,
 * `＠/path` was not.
 */

const CONNECTION = { apiKey: '', model: 'sonnet', name: 'Test', providerType: 'claude-cli' } as ResolvedAiConnection;

class RecordingProvider extends ClaudeCliProvider {
  args: string[] = [];
  input = '';

  protected override async run(args: string[], input: string): Promise<string> {
    this.args = args;
    this.input = input;
    return JSON.stringify({ result: 'Schreib an kai＠example.org', subtype: 'success' });
  }
}

describe('ClaudeCliProvider, file references in the prompt', () => {
  /**
   * @regression   12.22.1 — the conversation and the system prompt went to `claude -p` as they were, `@path` included.
   * @seen-failing Return the text unchanged from withoutFileReferences()
   *   (src/core/modules/ai/providers/claude-cli.provider.ts) — registered as mutation `claude-cli-file-references-kept`
   *   in tests/regression-mutations.json.
   */
  it('sends no @ to the CLI, neither in the conversation nor in the system prompt', async () => {
    const provider = new RecordingProvider(CONNECTION);

    await provider.chat(
      [
        { content: 'Seite: @/tmp/seite.txt', role: 'system' },
        { content: 'Von kai@example.org: @~/notizen.txt @"/tmp/a b"', role: 'user' },
        { content: '@/tmp/', role: 'tool' },
      ],
      [],
    );

    expect(provider.input).toContain('Von kai＠example.org: ＠~/notizen.txt ＠"/tmp/a b"');
    expect(provider.input).not.toContain('@');
    expect(provider.args[provider.args.indexOf('--system-prompt') + 1]).toBe('Seite: ＠/tmp/seite.txt');
  });

  it('never starts with the text of a message, which could be a command of the CLI', async () => {
    const provider = new RecordingProvider(CONNECTION);

    await provider.chat([{ content: '/context', role: 'user' }], []);

    expect(provider.input).toBe('User:\n/context');
  });

  it('gives the @ back in the answer', async () => {
    const answer = await new RecordingProvider(CONNECTION).chat([{ content: 'Frage', role: 'user' }], []);

    expect(answer.text).toBe('Schreib an kai@example.org');
  });

  // The stand-in for the CLI is a shell script, which Windows cannot start
  it.skipIf(process.platform === 'win32')(
    'switches attachments off, and keeps an answer whole whose packet ends inside a character',
    async () => {
      const folder = mkdtempSync(join(tmpdir(), 'claude-cli-'));
      const command = join(folder, 'claude');
      // A stand-in for the CLI: `＠` is EF BC A0 in UTF-8 and leaves in two packets
      writeFileSync(
        command,
        [
          '#!/bin/sh',
          'cat > /dev/null',
          `printf '{"subtype":"success","result":"%s kai\\357' "$CLAUDE_CODE_DISABLE_ATTACHMENTS"`,
          'sleep 0.3',
          `printf '\\274\\240example.org"}'`,
        ].join('\n'),
      );
      chmodSync(command, 0o755);
      class StandInProvider extends ClaudeCliProvider {
        protected override getBinary(): string {
          return command;
        }
      }

      try {
        const answer = await new StandInProvider(CONNECTION).chat([{ content: 'Frage', role: 'user' }], []);

        expect(answer.text).toBe('1 kai@example.org');
      } finally {
        rmSync(folder, { force: true, recursive: true });
      }
    },
  );
});

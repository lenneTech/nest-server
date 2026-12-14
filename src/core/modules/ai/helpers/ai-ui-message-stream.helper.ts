import type { CoreAiAction } from '../models/core-ai-action.model.js';
import type { CoreAiResponse } from '../models/core-ai-response.model.js';

/**
 * The AI SDK UI message stream protocol (v1) for `POST /ai/chat` — what `useChat()` from `@ai-sdk/vue` /
 * `@ai-sdk/react` reads through `DefaultChatTransport`.
 *
 * Written here without the `ai` package, an optional peer the endpoint must not need: field names and the header
 * follow `uiMessageChunkSchema` and `UI_MESSAGE_STREAM_HEADERS` of `ai` 7 (`src/ui-message-stream/`). Every chunk is an
 * SSE frame `data: <json>\n\n`; the stream ends with `data: [DONE]\n\n`. tests/unit/ai-chat-ui-message-stream.spec.ts
 * parses the output with the SDK's own reader.
 */

/** Response header that marks a UI message stream (AI SDK `UI_MESSAGE_STREAM_HEADERS`). */
export const AI_UI_MESSAGE_STREAM_HEADER = 'x-vercel-ai-ui-message-stream';

/** Protocol version sent in {@link AI_UI_MESSAGE_STREAM_HEADER}. */
export const AI_UI_MESSAGE_STREAM_VERSION = 'v1';

/** The frame that ends a UI message stream. */
export const AI_UI_MESSAGE_STREAM_DONE = 'data: [DONE]\n\n';

/**
 * Response headers of `POST /ai/chat`: the AI SDK's `UI_MESSAGE_STREAM_HEADERS`, with `Cache-Control: no-transform`
 * as on `POST /ai/stream` — it keeps a `compression` middleware from holding the chunks until the run ends — and
 * `X-Accel-Buffering: no` against proxy-side buffering.
 */
export const AI_UI_MESSAGE_STREAM_RESPONSE_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'Content-Type': 'text/event-stream',
  'X-Accel-Buffering': 'no',
  [AI_UI_MESSAGE_STREAM_HEADER]: AI_UI_MESSAGE_STREAM_VERSION,
};

/**
 * The `CoreAiPromptInput` fields a chat request may set next to `messages` — through `DefaultChatTransport`'s `body`
 * option. `prompt` is not one of them: it is the text of the last user message ({@link aiChatPromptText}).
 */
export const AI_CHAT_PROMPT_FIELDS = [
  'agentMode',
  'attachments',
  'confirm',
  'connectionId',
  'context',
  'conversationId',
  'metadata',
  'mode',
  'rememberDecision',
  'requireConfirmation',
] as const;

/**
 * What the `finish` chunk carries as `messageMetadata` (`message.metadata` on the client): the server-side
 * conversation to continue (send it back as `conversationId`), the compact budget summary, and what a turn that
 * stopped for the user needs — the actions awaiting confirmation (send the next turn with `confirm: true`) or the
 * assistant's question.
 */
export interface AiChatMessageMetadata {
  budget?: CoreAiResponse['budget'];
  conversationId?: string;
  pendingActions?: { arguments?: Record<string, unknown>; name: string }[];
  pendingQuestion?: CoreAiResponse['pendingQuestion'];
  requiresConfirmation?: boolean;
}

/** The chunks `POST /ai/chat` writes — a subset of the AI SDK's `uiMessageChunkSchema`. */
export type AiUiMessageChunk =
  | { delta: string; id: string; type: 'text-delta' }
  | { dynamic: true; errorText: string; toolCallId: string; type: 'tool-output-error' }
  | { dynamic: true; input: unknown; toolCallId: string; toolName: string; type: 'tool-input-available' }
  | { dynamic: true; output: unknown; toolCallId: string; type: 'tool-output-available' }
  | { errorText: string; type: 'error' }
  | { finishReason: 'stop'; messageMetadata?: AiChatMessageMetadata; type: 'finish' }
  | { id: string; type: 'text-end' }
  | { id: string; type: 'text-start' }
  | { messageId: string; type: 'start' }
  | { type: 'finish-step' }
  | { type: 'start-step' };

/** One chunk as an SSE frame. */
export function aiUiMessageSseFrame(chunk: AiUiMessageChunk): string {
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The prompt of a chat request: the `text` parts of the LAST message with `role: 'user'`, joined by a line break.
 * `undefined` when there is no such message or its text is blank.
 *
 * Everything else in `messages` is ignored on purpose: earlier turns, assistant and system messages, tool parts,
 * `providerMetadata` and message `metadata` are written by the client, and a client can write anything there — a
 * forged assistant answer or tool output would steer the model and land in the stored conversation. The history the
 * model sees comes only from the server-side conversation.
 */
export function aiChatPromptText(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) {
    return undefined;
  }
  let userMessage: Record<string, unknown> | undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (isRecord(message) && message.role === 'user') {
      userMessage = message;
      break;
    }
  }
  if (!userMessage) {
    return undefined;
  }
  const parts: unknown[] = Array.isArray(userMessage.parts) ? userMessage.parts : [];
  const text = parts
    .filter((part): part is { text: string } => isRecord(part) && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
  return text.trim() ? text : undefined;
}

/**
 * The plain `CoreAiPromptInput` fields of a chat request: `prompt` from {@link aiChatPromptText}, plus the fields of
 * {@link AI_CHAT_PROMPT_FIELDS} the request sets. `undefined` when the request carries no user text. Not validated
 * yet — the caller runs `CoreAiPromptInput`'s rules on the result.
 */
export function aiChatPromptFields(input: unknown): Record<string, unknown> | undefined {
  if (!isRecord(input)) {
    return undefined;
  }
  const prompt = aiChatPromptText(input.messages);
  if (prompt === undefined) {
    return undefined;
  }
  const fields: Record<string, unknown> = { prompt };
  for (const key of AI_CHAT_PROMPT_FIELDS) {
    if (input[key] !== undefined && input[key] !== null) {
      fields[key] = input[key];
    }
  }
  return fields;
}

/** Title of a conversation a chat turn starts: the first line of the prompt, at most 80 characters. */
export function aiChatConversationTitle(prompt: string): string {
  const line = (prompt ?? '').trim().split(/\r?\n/, 1)[0].trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

/**
 * The message metadata of a finished turn ({@link AiChatMessageMetadata}). Nothing beyond what `POST /ai/stream`
 * sends in its `final` event; `undefined` when there is nothing to carry.
 */
export function aiChatMessageMetadata(response: CoreAiResponse | undefined): AiChatMessageMetadata | undefined {
  if (!response) {
    return undefined;
  }
  const metadata: AiChatMessageMetadata = {};
  if (response.conversationId) {
    metadata.conversationId = response.conversationId;
  }
  if (response.budget) {
    metadata.budget = response.budget;
  }
  if (response.requiresConfirmation) {
    metadata.requiresConfirmation = true;
  }
  if (response.pendingActions?.length) {
    metadata.pendingActions = response.pendingActions.map((action) => ({
      arguments: action.arguments,
      name: action.name,
    }));
  }
  if (response.pendingQuestion) {
    metadata.pendingQuestion = response.pendingQuestion;
  }
  return Object.keys(metadata).length ? metadata : undefined;
}

/** The error text of a failed tool action: the message the action's result carries, nothing else of it. */
export function aiActionErrorText(action: CoreAiAction): string {
  const error = isRecord(action?.result) ? action.result.error : undefined;
  const message = isRecord(error) ? error.message : undefined;
  return typeof message === 'string' && message ? message : 'The tool failed.';
}

/**
 * Turns the events of one prompt run into UI message chunks, in the order the AI SDK expects: `start`, the executed
 * tools as one step (`tool-input-available` + `tool-output-available` / `tool-output-error`), the answer as a second
 * step (`text-start`, `text-delta`…, `text-end`), then `finish` — or `error`.
 *
 * Tool parts are `dynamic`: the client does not know the server's tools at build time (`dynamic-tool` parts with
 * `toolName`). Tools and answer are separate steps, as the SDK's own server writes them, so a client using
 * `sendAutomaticallyWhen: lastAssistantMessageIsCompleteWithToolCalls` does not send the finished turn again.
 */
export class AiUiMessageStreamEncoder {
  protected step: 'text' | 'tools' | undefined;
  protected textOpen = false;
  protected toolCalls = 0;

  constructor(readonly messageId: string) {}

  /** Id of the answer's text part. */
  get textId(): string {
    return `${this.messageId}-text`;
  }

  /** The first chunk of the stream. */
  start(): AiUiMessageChunk[] {
    return [{ messageId: this.messageId, type: 'start' }];
  }

  /** An executed tool: its input and its output — or its error text when it failed. */
  action(action: CoreAiAction): AiUiMessageChunk[] {
    const chunks = this.enterStep('tools');
    const toolCallId = `${this.messageId}-tool-${++this.toolCalls}`;
    chunks.push({
      dynamic: true,
      input: action.arguments ?? {},
      toolCallId,
      toolName: action.name,
      type: 'tool-input-available',
    });
    chunks.push(
      action.success
        ? { dynamic: true, output: action.result ?? null, toolCallId, type: 'tool-output-available' }
        : { dynamic: true, errorText: aiActionErrorText(action), toolCallId, type: 'tool-output-error' },
    );
    return chunks;
  }

  /** A piece of the answer. */
  token(delta: string): AiUiMessageChunk[] {
    if (!delta) {
      return [];
    }
    const chunks = this.enterStep('text');
    if (!this.textOpen) {
      this.textOpen = true;
      chunks.push({ id: this.textId, type: 'text-start' });
    }
    chunks.push({ delta, id: this.textId, type: 'text-delta' });
    return chunks;
  }

  /** The end of a completed turn, with its metadata. */
  finish(messageMetadata?: AiChatMessageMetadata): AiUiMessageChunk[] {
    const chunks = this.closeStep();
    chunks.push(
      messageMetadata
        ? { finishReason: 'stop', messageMetadata, type: 'finish' }
        : { finishReason: 'stop', type: 'finish' },
    );
    return chunks;
  }

  /** The end of a failed turn. */
  error(errorText: string): AiUiMessageChunk[] {
    const chunks = this.closeStep();
    chunks.push({ errorText, type: 'error' });
    return chunks;
  }

  protected enterStep(step: 'text' | 'tools'): AiUiMessageChunk[] {
    if (this.step === step) {
      return [];
    }
    const chunks = this.closeStep();
    chunks.push({ type: 'start-step' });
    this.step = step;
    return chunks;
  }

  protected closeStep(): AiUiMessageChunk[] {
    const chunks: AiUiMessageChunk[] = [];
    if (this.textOpen) {
      chunks.push({ id: this.textId, type: 'text-end' });
      this.textOpen = false;
    }
    if (this.step) {
      chunks.push({ type: 'finish-step' });
      this.step = undefined;
    }
    return chunks;
  }
}

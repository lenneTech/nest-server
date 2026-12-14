import { DefaultChatTransport, readUIMessageStream, type UIMessage, type UIMessageChunk } from 'ai';

/**
 * A `useChat()` turn against `POST /ai/chat`, made with the AI SDK's OWN client pieces (`ai`, a devDependency):
 * `DefaultChatTransport` builds the request body exactly as `useChat()` sends it and validates every chunk against
 * `uiMessageChunkSchema`; `readUIMessageStream` assembles the assistant message the way `useChat()` does. A chunk the
 * SDK would refuse fails the turn — that is the compatibility proof, so no assertion parses the stream itself.
 */
export interface AiChatTurn {
  /** Every chunk, as the transport parsed and validated it. */
  chunks: UIMessageChunk[];
  /** What `useChat()` would report through `onError` (an `error` chunk's `errorText`). */
  errors: string[];
  headers: Headers;
  /** The assistant message as `useChat()` holds it once the stream ended. */
  message: undefined | UIMessage;
  status: number;
}

let messageCounter = 0;

/** A UI message as `useChat()` keeps it. */
export function uiMessage(
  role: UIMessage['role'],
  parts: UIMessage['parts'],
  extra: Partial<UIMessage> = {},
): UIMessage {
  return { id: `msg-${++messageCounter}`, parts, role, ...extra };
}

/** A user message with one text part. */
export function userTextMessage(text: string): UIMessage {
  return uiMessage('user', [{ text, type: 'text' }]);
}

/** Read a web stream to its end. */
async function readAll<T>(stream: ReadableStream<T>): Promise<T[]> {
  const reader = stream.getReader();
  const values: T[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return values;
    }
    values.push(value);
  }
}

/** Send one chat turn the way `useChat()` does and read the answer the way it does. */
export async function sendChatTurn(
  api: string,
  options: { body?: Record<string, unknown>; chatId?: string; headers?: Record<string, string>; messages: UIMessage[] },
): Promise<AiChatTurn> {
  let response: Response | undefined;
  const transport = new DefaultChatTransport<UIMessage>({
    api,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      response = await fetch(input, init);
      return response;
    }) as typeof fetch,
    headers: options.headers,
  });
  const stream = await transport.sendMessages({
    abortSignal: undefined,
    body: options.body,
    chatId: options.chatId ?? 'chat',
    messageId: undefined,
    messages: options.messages,
    trigger: 'submit-message',
  });
  const [forReader, forChunks] = stream.tee();
  const chunks = readAll(forChunks);
  const errors: string[] = [];
  let message: undefined | UIMessage;
  for await (const snapshot of readUIMessageStream<UIMessage>({
    onError: (error) => errors.push((error as Error).message),
    stream: forReader,
  })) {
    message = snapshot;
  }
  return { chunks: await chunks, errors, headers: response!.headers, message, status: response!.status };
}

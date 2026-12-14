import { InputType } from '@nestjs/graphql';

import { Restricted } from '../../../common/decorators/restricted.decorator.js';
import { UnifiedField } from '../../../common/decorators/unified-field.decorator.js';
import { RoleEnum } from '../../../common/enums/role.enum.js';
import { JSON } from '../../../common/scalars/json.scalar.js';

/**
 * Body of `POST /ai/chat`: what `useChat()` (`@ai-sdk/vue`, `@ai-sdk/react`) sends through `DefaultChatTransport` —
 * `id`, `messages`, `trigger`, `messageId` — plus the {@link CoreAiPromptInput} fields a client adds through the
 * transport's `body` option (`conversationId`, `mode`, `connectionId`, …).
 *
 * Only the text of the LAST `user` message is used, as the prompt. The rest of `messages` — earlier turns, assistant
 * and system messages, tool parts, `providerMetadata` — is client-controlled and never reaches the model or the
 * conversation: the history comes from the server-side conversation named by `conversationId`.
 *
 * The prompt fields are declared here so a request carrying them is not refused under
 * `security.mapAndValidatePipe.nonWhitelistedFields: 'error'`; they are validated again, with every rule of
 * {@link CoreAiPromptInput}, once they are mapped onto it.
 */
@InputType({ description: 'Input for an AI chat turn (AI SDK useChat request)', isAbstract: true })
@Restricted(RoleEnum.S_USER)
export class CoreAiChatInput {
  // ===================================================================================================================
  // Sent by useChat itself
  // ===================================================================================================================

  /**
   * Client-side id of the chat (`useChat({ id })`). Not used by the server: the server-side conversation is named by
   * `conversationId`.
   */
  @UnifiedField({
    description: 'Client-side chat id (not used by the server; see conversationId)',
    isOptional: true,
    roles: RoleEnum.S_USER,
    type: () => String,
  })
  id?: string = undefined;

  /**
   * The chat's UI messages. Only the `text` parts of the last message with `role: 'user'` are read.
   */
  @UnifiedField({
    description: "UI messages of the chat; only the text parts of the last 'user' message are used",
    isArray: true,
    roles: RoleEnum.S_USER,
    type: () => JSON,
  })
  messages: Record<string, unknown>[] = undefined;

  /**
   * Id of the message to regenerate (`trigger: 'regenerate-message'`). Not used by the server.
   */
  @UnifiedField({
    description: 'Id of the message to regenerate (not used by the server)',
    isOptional: true,
    roles: RoleEnum.S_USER,
    type: () => String,
  })
  messageId?: string = undefined;

  /**
   * `submit-message` or `regenerate-message`. Either way the last user message is sent as a new turn.
   */
  @UnifiedField({
    description: "'submit-message' or 'regenerate-message' (both send the last user message as a new turn)",
    isOptional: true,
    roles: RoleEnum.S_USER,
    type: () => String,
  })
  trigger?: string = undefined;

  // ===================================================================================================================
  // CoreAiPromptInput fields (DefaultChatTransport `body` option), validated again by CoreAiPromptInput's rules
  // ===================================================================================================================

  /** See {@link CoreAiPromptInput.agentMode}. */
  @UnifiedField({
    description: 'Named agent mode (admin-defined; restricts tools / prompts / model)',
    isOptional: true,
    roles: RoleEnum.S_USER,
    type: () => String,
  })
  agentMode?: string = undefined;

  /** See {@link CoreAiPromptInput.attachments}. */
  @UnifiedField({
    description: 'Multi-modal attachments (images, documents) for the prompt',
    isOptional: true,
    roles: RoleEnum.S_USER,
    type: () => JSON,
  })
  attachments?: { dataUrl?: string; mimeType: string; name?: string; url?: string }[] = undefined;

  /** See {@link CoreAiPromptInput.confirm}. */
  @UnifiedField({
    description: 'Confirm execution of destructive tool actions',
    isOptional: true,
    roles: RoleEnum.S_USER,
    type: () => Boolean,
  })
  confirm?: boolean = undefined;

  /** See {@link CoreAiPromptInput.connectionId}. */
  @UnifiedField({
    description: 'Id of the AI connection to use (defaults to the configured default)',
    isOptional: true,
    roles: RoleEnum.S_USER,
    type: () => String,
  })
  connectionId?: string = undefined;

  /** See {@link CoreAiPromptInput.context}. */
  @UnifiedField({
    description: 'Optional structured context for the assistant',
    isOptional: true,
    roles: RoleEnum.S_USER,
    type: () => JSON,
  })
  context?: Record<string, unknown> = undefined;

  /**
   * Server-side conversation to continue. Without it the turn starts a new conversation, whose id the stream's
   * `finish` chunk carries in `messageMetadata.conversationId`.
   */
  @UnifiedField({
    description: 'Server-side conversation to continue (a new one is started without it)',
    isOptional: true,
    roles: RoleEnum.S_USER,
    type: () => String,
  })
  conversationId?: string = undefined;

  /** See {@link CoreAiPromptInput.metadata}. */
  @UnifiedField({
    description: 'Optional client metadata (current URL, navigation steps, console logs, …)',
    isOptional: true,
    roles: RoleEnum.S_USER,
    type: () => JSON,
  })
  metadata?: Record<string, unknown> = undefined;

  /** See {@link CoreAiPromptInput.mode}. */
  @UnifiedField({
    description: "Execution mode: 'auto' (reactive loop) or 'plan' (validate all permissions, then execute atomically)",
    isOptional: true,
    roles: RoleEnum.S_USER,
    type: () => String,
  })
  mode?: string = undefined;

  /** See {@link CoreAiPromptInput.rememberDecision}. */
  @UnifiedField({
    description: "Remember the confirmation as a grant: 'conversation', 'user' or 'tenant'",
    isOptional: true,
    roles: RoleEnum.S_USER,
    type: () => String,
  })
  rememberDecision?: string = undefined;

  /** See {@link CoreAiPromptInput.requireConfirmation}. */
  @UnifiedField({
    description: 'Override the admin default for requiring confirmation of mutating actions (ignored when enforced)',
    isOptional: true,
    roles: RoleEnum.S_USER,
    type: () => Boolean,
  })
  requireConfirmation?: boolean = undefined;
}

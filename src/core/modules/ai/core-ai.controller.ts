import { randomUUID } from 'node:crypto';

import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Optional,
  Param,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import { ApiQuery } from '@nestjs/swagger';
import type { Response } from 'express';

import { RESTServiceOptions } from '../../common/decorators/rest-service-options.decorator.js';
import { Roles } from '../../common/decorators/roles.decorator.js';
import { RoleEnum } from '../../common/enums/role.enum.js';
import type { ServiceOptions } from '../../common/interfaces/service-options.interface.js';
import { MapAndValidatePipe } from '../../common/pipes/map-and-validate.pipe.js';
import { RequestContext } from '../../common/services/request-context.service.js';
import { ErrorCode } from '../error-code/error-codes.js';
import { AI_MCP_ENABLED } from './core-ai.constants.js';
import {
  AI_UI_MESSAGE_STREAM_DONE,
  AI_UI_MESSAGE_STREAM_RESPONSE_HEADERS,
  type AiChatMessageMetadata,
  aiChatConversationTitle,
  aiChatMessageMetadata,
  aiChatPromptFields,
  type AiUiMessageChunk,
  AiUiMessageStreamEncoder,
  aiUiMessageSseFrame,
} from './helpers/ai-ui-message-stream.helper.js';
import { CoreAiBudgetLimitCreateInput } from './inputs/core-ai-budget-limit-create.input.js';
import { CoreAiBudgetLimitInput } from './inputs/core-ai-budget-limit.input.js';
import { CoreAiChatInput } from './inputs/core-ai-chat.input.js';
import { CoreAiConnectionCreateInput } from './inputs/core-ai-connection-create.input.js';
import { CoreAiConnectionPreferenceInput } from './inputs/core-ai-connection-preference.input.js';
import { CoreAiConnectionInput } from './inputs/core-ai-connection.input.js';
import { CoreAiConversationCreateInput } from './inputs/core-ai-conversation-create.input.js';
import { CoreAiPromptHintCreateInput } from './inputs/core-ai-prompt-hint-create.input.js';
import { CoreAiPromptHintInput } from './inputs/core-ai-prompt-hint.input.js';
import { CoreAiPromptCreateInput } from './inputs/core-ai-prompt-create.input.js';
import { CoreAiPromptUpdateInput } from './inputs/core-ai-prompt-update.input.js';
import { CoreAiSlotCreateInput } from './inputs/core-ai-slot-create.input.js';
import { CoreAiSlotUpdateInput } from './inputs/core-ai-slot-update.input.js';
import { CoreAiPromptInput } from './inputs/core-ai-prompt.input.js';
import { CoreAiSettingsInput } from './inputs/core-ai-settings.input.js';
import { CoreAiAvailableConnection } from './models/core-ai-available-connection.model.js';
import { CoreAiBudgetLimit } from './models/core-ai-budget-limit.model.js';
import { CoreAiConnectionPreference } from './models/core-ai-connection-preference.model.js';
import { CoreAiConnection } from './models/core-ai-connection.model.js';
import { CoreAiConversation } from './models/core-ai-conversation.model.js';
import { CoreAiInteraction } from './models/core-ai-interaction.model.js';
import { CoreAiPromptHint } from './models/core-ai-prompt-hint.model.js';
import { CoreAiPrompt } from './models/core-ai-prompt.model.js';
import { CoreAiSlot } from './models/core-ai-slot.model.js';
import { CoreAiResponse } from './models/core-ai-response.model.js';
import { CoreAiSettings } from './models/core-ai-settings.model.js';
import { CoreAiStatus } from './models/core-ai-status.model.js';
import { CoreAiUsageInfo } from './models/core-ai-usage-info.model.js';
import { CoreAiBudgetService } from './services/core-ai-budget.service.js';
import { CoreAiConnectionPreferenceService } from './services/core-ai-connection-preference.service.js';
import { CoreAiConnectionResolverService } from './services/core-ai-connection-resolver.service.js';
import { CoreAiConnectionService } from './services/core-ai-connection.service.js';
import { CoreAiConversationService } from './services/core-ai-conversation.service.js';
import { CoreAiInteractionService } from './services/core-ai-interaction.service.js';
import { CoreAiPlaceholderRegistry } from './services/core-ai-placeholder.registry.js';
import { CoreAiUserSettingService } from './services/core-ai-user-setting.service.js';
import { CoreAiPromptHintService } from './services/core-ai-prompt-hint.service.js';
import { CoreAiPromptService } from './services/core-ai-prompt.service.js';
import { CoreAiSlotService } from './services/core-ai-slot.service.js';
import { CoreAiService } from './services/core-ai.service.js';

/**
 * REST controller for AI prompts and connection management.
 *
 * - `GET /ai/status`: everyone, also without a session.
 * - `POST /ai/prompt`: any authenticated user.
 * - `/ai/connections*`: admin only.
 *
 * Extend this controller in a project and pass it via `CoreAiModule.forRoot({ controller })`.
 */
@Controller('ai')
@Roles(RoleEnum.ADMIN)
export class CoreAiController {
  constructor(
    protected readonly aiService: CoreAiService,
    protected readonly connectionService: CoreAiConnectionService,
    protected readonly conversationService: CoreAiConversationService,
    protected readonly interactionService: CoreAiInteractionService,
    protected readonly budgetService: CoreAiBudgetService,
    protected readonly connectionResolver: CoreAiConnectionResolverService,
    protected readonly preferenceService: CoreAiConnectionPreferenceService,
    protected readonly slotService: CoreAiSlotService,
    protected readonly promptHintService: CoreAiPromptHintService,
    protected readonly promptService: CoreAiPromptService,
    protected readonly placeholderRegistry: CoreAiPlaceholderRegistry,
  ) {}

  /**
   * Personal AI settings (12.3.0+). Injected as a property, not through the constructor, so a project subclass
   * written before it keeps compiling and still gets the settings endpoints.
   */
  @Inject(CoreAiUserSettingService)
  protected readonly userSettingService: CoreAiUserSettingService;

  /** Whether the MCP endpoint is registered (`ai.mcp`, 12.3.1+). A property for the same reason as the settings. */
  @Optional()
  @Inject(AI_MCP_ENABLED)
  protected readonly mcpEnabled?: boolean;

  /**
   * What the AI module offers on this server (12.3.1+). Public on purpose: a frontend asks before anybody signs in,
   * to decide whether it shows the assistant at all. The route exists only while the module is registered, so a
   * `404` is the answer "AI is off"; the body names no user data.
   */
  @Get('status')
  @Roles(RoleEnum.S_EVERYONE)
  async status(): Promise<CoreAiStatus> {
    return { mcp: this.mcpEnabled === true };
  }

  /**
   * Send a prompt to the AI assistant.
   */
  @Post('prompt')
  @Roles(RoleEnum.S_USER)
  async prompt(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Body() input: CoreAiPromptInput,
  ): Promise<CoreAiResponse> {
    return this.aiService.prompt(input, serviceOptions);
  }

  /**
   * Send a prompt and stream the answer via Server-Sent Events.
   *
   * Emits `action`, `token`, `final` and `error` events as `data:` lines.
   * Uses the raw response (`@Res()`), so interceptors are bypassed — the events
   * already carry permission-filtered data from the orchestrator.
   */
  @Post('stream')
  @Roles(RoleEnum.S_USER)
  async stream(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Body() input: CoreAiPromptInput,
    @Res() res: Response,
  ): Promise<void> {
    // `no-transform` keeps a `compression` middleware out of the stream: gzip would otherwise hold every event until
    // the response ends (measured: events written at 0, 300 and 600 ms all arrived together at about 900 ms)
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('Content-Type', 'text/event-stream');
    // Disable proxy-side response buffering (nginx and friends honour this); without
    // it an intermediary can hold the events until the response ends, which defeats
    // the whole point of the stream.
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    // A prompt run can stay silent for a long time — a multi-step turn measured
    // 30-40 s, and `ai.maxRunMs` allows up to two minutes. Many proxies close an
    // idle connection at 60 s, which the client then sees as a turn that silently
    // vanished. Comment frames are ignored by every SSE client and keep the
    // connection observably alive.
    // A compressor that ignores `no-transform` still sends what was written once it is flushed (`compression` adds
    // `flush()` to the response)
    const send = (chunk: string) => {
      res.write(chunk);
      (res as Response & { flush?: () => void }).flush?.();
    };
    const heartbeat = setInterval(() => {
      send(': keep-alive\n\n');
    }, 15_000);
    heartbeat.unref?.();

    try {
      for await (const event of this.aiService.promptStream(input, serviceOptions)) {
        send(`data: ${JSON.stringify(event)}\n\n`);
      }
    } catch (err) {
      send(`data: ${JSON.stringify({ message: (err as Error).message, type: 'error' })}\n\n`);
    } finally {
      clearInterval(heartbeat);
      res.end();
    }
  }

  /**
   * A chat turn, streamed in the AI SDK UI message stream protocol (v1): what `useChat()` from `@ai-sdk/vue` /
   * `@ai-sdk/react` reads with `new DefaultChatTransport({ api: '<api>/ai/chat' })`, no `ai` package needed on the
   * server.
   *
   * The same run as `POST /ai/stream` (role filter, tool policies, confirmation, budgets, rate limit, audit, abort when
   * the client leaves); only the framing differs. The prompt is the text of the LAST `user` message — the rest of
   * `messages` is client-controlled and never reaches the model or the conversation (see
   * {@link chatPromptInput}). The `finish` chunk carries the server-side `conversationId` as message metadata; the
   * client sends it back (transport `body`) to continue the conversation.
   */
  @Post('chat')
  @Roles(RoleEnum.S_USER)
  async chat(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Body() input: CoreAiChatInput,
    @Res() res: Response,
  ): Promise<void> {
    // Validated before the first byte: a refused request is answered with its status, not inside a 200 stream
    const promptInput = await this.chatPromptInput(input, serviceOptions);

    // Same headers (plus the protocol header), heartbeat and flushing as stream() — see the reasons there
    res.status(200);
    for (const [name, value] of Object.entries(AI_UI_MESSAGE_STREAM_RESPONSE_HEADERS)) {
      res.setHeader(name, value);
    }
    res.flushHeaders?.();

    // `flush()` is what `compression` adds to the response
    const flushable = res as Response & { flush?: () => void };
    const send = (frame: string) => {
      res.write(frame);
      flushable.flush?.();
    };
    const write = (chunks: AiUiMessageChunk[]) => {
      for (const chunk of chunks) {
        send(aiUiMessageSseFrame(chunk));
      }
    };
    const heartbeat = setInterval(() => {
      send(': keep-alive\n\n');
    }, 15_000);
    heartbeat.unref?.();

    const encoder = new AiUiMessageStreamEncoder(randomUUID());
    write(encoder.start());
    try {
      for await (const event of this.aiService.promptStream(promptInput, serviceOptions)) {
        if (event.type === 'action') {
          write(encoder.action(event.action));
        } else if (event.type === 'token') {
          write(encoder.token(event.token));
        } else if (event.type === 'final') {
          write(encoder.finish(this.chatMessageMetadata(event.response)));
        } else if (event.type === 'error') {
          write(encoder.error(event.message));
        }
      }
    } catch (err) {
      // The message /ai/stream sends in its `error` event, nothing more
      write(encoder.error((err as Error).message));
    } finally {
      clearInterval(heartbeat);
      send(AI_UI_MESSAGE_STREAM_DONE);
      res.end();
    }
  }

  /**
   * The prompt input of a chat turn: the text of the last `user` message as `prompt`, plus the `CoreAiPromptInput`
   * fields the request sets next to `messages` (`AI_CHAT_PROMPT_FIELDS`, an explicit list), validated with every rule
   * of `CoreAiPromptInput` — exactly what `POST /ai/prompt` accepts. 400 without user text.
   *
   * The rest of `messages` is ignored: earlier turns, assistant and system messages, tool parts and `providerMetadata`
   * are written by the client, and a forged answer or tool output there would steer the model and be stored as the
   * conversation's history. The history comes from the server-side conversation only.
   *
   * Without a `conversationId` the turn starts a conversation of the caller's ({@link createChatConversation}).
   */
  protected async chatPromptInput(input: CoreAiChatInput, serviceOptions: ServiceOptions): Promise<CoreAiPromptInput> {
    const fields = aiChatPromptFields(input);
    if (!fields) {
      throw new BadRequestException(`${ErrorCode.REQUIRED_FIELD_MISSING} [messages]`);
    }
    const promptInput: CoreAiPromptInput = await new MapAndValidatePipe().transform(fields, {
      metatype: CoreAiPromptInput,
      type: 'body',
    });
    if (!promptInput.conversationId) {
      promptInput.conversationId = await this.createChatConversation(promptInput, serviceOptions);
    }
    return promptInput;
  }

  /**
   * The conversation a chat turn without `conversationId` starts, owned by the caller and titled with the prompt's
   * first line. Override to return `undefined` for turns without a conversation (no history, nothing stored).
   */
  protected async createChatConversation(
    promptInput: CoreAiPromptInput,
    serviceOptions: ServiceOptions,
  ): Promise<string | undefined> {
    const conversation = await this.conversationService.create(
      { title: aiChatConversationTitle(promptInput.prompt) },
      { ...serviceOptions, inputType: CoreAiConversationCreateInput },
    );
    return conversation?.id;
  }

  /**
   * What the `finish` chunk of a chat turn carries as message metadata: the conversation to continue, the budget
   * summary, pending confirmations or a pending question. Override to add project data — it reaches the client as
   * `message.metadata`.
   */
  protected chatMessageMetadata(response: CoreAiResponse): AiChatMessageMetadata | undefined {
    return aiChatMessageMetadata(response);
  }

  // ===================================================================================================================
  // Connection selection (user self-service + admin preferences)
  //
  // NOTE: literal subpaths (`connections/available`, `connections/preferences`) are
  // declared BEFORE `connections/:id` so Express matches them before the id param.
  // ===================================================================================================================

  /**
   * List the AI connections the current user/tenant may use (non-sensitive).
   */
  @Get('connections/available')
  @Roles(RoleEnum.S_USER)
  async availableConnections(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
  ): Promise<CoreAiAvailableConnection[]> {
    return this.connectionResolver.listAvailable({
      tenantId: RequestContext.getTenantId(),
      userId: serviceOptions?.currentUser?.id,
    });
  }

  /**
   * Set the current user's own default AI connection (validated against availability).
   */
  @Post('connections/select')
  @Roles(RoleEnum.S_USER)
  async setUserConnection(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Body('connectionId') connectionId: string,
  ): Promise<CoreAiAvailableConnection[]> {
    const tenantId = RequestContext.getTenantId();
    const userId = serviceOptions?.currentUser?.id;
    await this.connectionResolver.setUserConnection(userId, connectionId, tenantId);
    return this.connectionResolver.listAvailable({ tenantId, userId });
  }

  /**
   * Find AI connection preferences (admin).
   */
  @Get('connections/preferences')
  @Roles(RoleEnum.ADMIN)
  async findConnectionPreferences(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
  ): Promise<CoreAiConnectionPreference[]> {
    return this.preferenceService.find({}, serviceOptions);
  }

  /**
   * Upsert a tenant/user connection preference (admin).
   */
  @Post('connections/preferences')
  @Roles(RoleEnum.ADMIN)
  async setConnectionPreference(@Body() input: CoreAiConnectionPreferenceInput): Promise<CoreAiConnectionPreference> {
    return this.connectionResolver.setPreference(
      input.scope as 'tenant' | 'user',
      input.refId,
      input.connectionId,
      input.enforced ?? false,
    );
  }

  /**
   * Delete an AI connection preference by id (admin).
   */
  @Delete('connections/preferences/:id')
  @Roles(RoleEnum.ADMIN)
  async deleteConnectionPreference(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Param('id') id: string,
  ): Promise<CoreAiConnectionPreference> {
    return this.preferenceService.delete(id, serviceOptions);
  }

  /**
   * Find all AI connections.
   */
  @Get('connections')
  @Roles(RoleEnum.ADMIN)
  async findConnections(@RESTServiceOptions() serviceOptions: ServiceOptions): Promise<CoreAiConnection[]> {
    return this.connectionService.find({}, serviceOptions);
  }

  /**
   * Get an AI connection by id.
   */
  @Get('connections/:id')
  @Roles(RoleEnum.ADMIN)
  async getConnection(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Param('id') id: string,
  ): Promise<CoreAiConnection> {
    return this.connectionService.get(id, serviceOptions);
  }

  /**
   * Create a new AI connection.
   */
  @Post('connections')
  @Roles(RoleEnum.ADMIN)
  async createConnection(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Body() input: CoreAiConnectionCreateInput,
  ): Promise<CoreAiConnection> {
    return this.connectionService.create(input, { ...serviceOptions, inputType: CoreAiConnectionCreateInput });
  }

  /**
   * Probe an AI connection's endpoint to auto-detect and persist its capabilities
   * (JSON / native tools) for any flag left undefined.
   */
  @Post('connections/:id/detect-capabilities')
  @Roles(RoleEnum.ADMIN)
  async detectConnectionCapabilities(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Param('id') id: string,
  ): Promise<CoreAiConnection> {
    await this.connectionService.detectAndPersistCapabilities(id);
    return this.connectionService.get(id, serviceOptions);
  }

  /**
   * Update an AI connection.
   */
  @Put('connections/:id')
  @Roles(RoleEnum.ADMIN)
  async updateConnection(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Param('id') id: string,
    @Body() input: CoreAiConnectionInput,
  ): Promise<CoreAiConnection> {
    return this.connectionService.update(id, input, { ...serviceOptions, inputType: CoreAiConnectionInput });
  }

  /**
   * Delete an AI connection.
   */
  @Delete('connections/:id')
  @Roles(RoleEnum.ADMIN)
  async deleteConnection(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Param('id') id: string,
  ): Promise<CoreAiConnection> {
    return this.connectionService.delete(id, serviceOptions);
  }

  /**
   * Create a new AI conversation for the current user.
   */
  @Post('conversations')
  @Roles(RoleEnum.S_USER)
  async createConversation(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Body() input: CoreAiConversationCreateInput,
  ): Promise<CoreAiConversation> {
    return this.conversationService.create(input, { ...serviceOptions, inputType: CoreAiConversationCreateInput });
  }

  /**
   * Find the current user's AI conversations (own only by default). An admin may
   * pass `?all=true` to list every user's conversations; each result carries its
   * `createdBy` owner id for attribution. The flag is ignored for non-admins.
   *
   * The `messages` subdocument array is excluded from the list result — clients
   * fetching the conversation detail via `getConversation` get the full message
   * history. List payloads stay small even for users with many long conversations.
   */
  @Get('conversations')
  @Roles(RoleEnum.S_USER)
  async findConversations(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Query('all') all?: string,
  ): Promise<CoreAiConversation[]> {
    // Owner-scoped list shared with the GraphQL resolver — see
    // CoreAiConversationService.findForCurrentUser for the role/ownership rationale.
    // Admins default to their own conversations and opt in to the cross-user view via ?all=true.
    return this.conversationService.findForCurrentUser(serviceOptions, { all: all === 'true' });
  }

  /**
   * Get an AI conversation by id (owner or admin).
   */
  @Get('conversations/:id')
  @Roles(RoleEnum.S_USER)
  async getConversation(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Param('id') id: string,
  ): Promise<CoreAiConversation> {
    return this.conversationService.get(id, {
      ...serviceOptions,
      roles: [RoleEnum.ADMIN, RoleEnum.S_CREATOR, RoleEnum.S_SELF],
    });
  }

  /**
   * Delete an AI conversation (owner or admin).
   */
  @Delete('conversations/:id')
  @Roles(RoleEnum.S_USER)
  async deleteConversation(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Param('id') id: string,
  ): Promise<CoreAiConversation> {
    return this.conversationService.delete(id, {
      ...serviceOptions,
      roles: [RoleEnum.ADMIN, RoleEnum.S_CREATOR, RoleEnum.S_SELF],
    });
  }

  /**
   * Find AI interaction audit records.
   */
  @Get('interactions')
  @Roles(RoleEnum.ADMIN)
  async findInteractions(@RESTServiceOptions() serviceOptions: ServiceOptions): Promise<CoreAiInteraction[]> {
    return this.interactionService.find({}, serviceOptions);
  }

  /**
   * Get an AI interaction audit record by id.
   */
  @Get('interactions/:id')
  @Roles(RoleEnum.ADMIN)
  async getInteraction(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Param('id') id: string,
  ): Promise<CoreAiInteraction> {
    return this.interactionService.get(id, serviceOptions);
  }

  /**
   * Token usage for the current user (and tenant) until the next reset.
   */
  @Get('usage')
  @Roles(RoleEnum.S_USER)
  async usage(@RESTServiceOptions() serviceOptions: ServiceOptions): Promise<CoreAiUsageInfo> {
    return this.budgetService.getUsageInfo(serviceOptions?.currentUser?.id, RequestContext.getTenantId());
  }

  // ===================================================================================================================
  // Personal settings
  // ===================================================================================================================

  /**
   * The current user's AI settings as they take effect.
   */
  @Get('settings')
  @Roles(RoleEnum.S_USER)
  async settings(@RESTServiceOptions() serviceOptions: ServiceOptions): Promise<CoreAiSettings> {
    return this.userSettingService.getSettings(serviceOptions?.currentUser?.id);
  }

  /**
   * Change the current user's own AI settings (403 for a setting the server enforces).
   */
  @Put('settings')
  @Roles(RoleEnum.S_USER)
  async updateSettings(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Body() input: CoreAiSettingsInput,
  ): Promise<CoreAiSettings> {
    return this.userSettingService.updateSettings(serviceOptions?.currentUser?.id, input);
  }

  /**
   * Find AI budget limits (admin).
   */
  @Get('budget-limits')
  @Roles(RoleEnum.ADMIN)
  async findBudgetLimits(@RESTServiceOptions() serviceOptions: ServiceOptions): Promise<CoreAiBudgetLimit[]> {
    return this.budgetService.find({}, serviceOptions);
  }

  /**
   * Create an AI budget limit (admin).
   */
  @Post('budget-limits')
  @Roles(RoleEnum.ADMIN)
  async createBudgetLimit(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Body() input: CoreAiBudgetLimitCreateInput,
  ): Promise<CoreAiBudgetLimit> {
    return this.budgetService.create(input, { ...serviceOptions, inputType: CoreAiBudgetLimitCreateInput });
  }

  /**
   * Update an AI budget limit (admin).
   */
  @Put('budget-limits/:id')
  @Roles(RoleEnum.ADMIN)
  async updateBudgetLimit(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Param('id') id: string,
    @Body() input: CoreAiBudgetLimitInput,
  ): Promise<CoreAiBudgetLimit> {
    return this.budgetService.update(id, input, { ...serviceOptions, inputType: CoreAiBudgetLimitInput });
  }

  /**
   * Delete an AI budget limit (admin).
   */
  @Delete('budget-limits/:id')
  @Roles(RoleEnum.ADMIN)
  async deleteBudgetLimit(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Param('id') id: string,
  ): Promise<CoreAiBudgetLimit> {
    return this.budgetService.delete(id, serviceOptions);
  }

  // ===================================================================================================================
  // Placeholders — runtime registry, available to any signed-in user (for slot/prompt editors)
  // ===================================================================================================================

  /** List every registered placeholder with its name + description (for slot/prompt editors). */
  @Get('placeholders')
  @Roles(RoleEnum.S_USER)
  async listPlaceholders(): Promise<unknown[]> {
    return this.placeholderRegistry.list();
  }

  // ===================================================================================================================
  // Slots — admin-editable system-prompt building blocks (tenant-scoped)
  // ===================================================================================================================

  /**
   * Effective slots for the admin UI — framework defaults + tenant overrides + tenant customs.
   * Each entry carries `isSystem` / `isOverride` flags so the UI can render the correct action.
   * NOTE: this route comes BEFORE `:id` parameter routes so Express matches it literally.
   */
  @Get('slots/effective')
  @Roles(RoleEnum.ADMIN)
  async listEffectiveSlots(@RESTServiceOptions() serviceOptions: ServiceOptions): Promise<unknown[]> {
    return this.slotService.listEffective(serviceOptions);
  }

  /**
   * Reset a system-slot override (deletes the row → framework default applies
   * again). Returns the now-effective system-default slot so the caller can
   * refresh its UI without a follow-up `/ai/slots/effective` call.
   */
  @Post('slots/:id/reset')
  @Roles(RoleEnum.ADMIN)
  async resetSlot(@RESTServiceOptions() serviceOptions: ServiceOptions, @Param('id') id: string) {
    return this.slotService.resetSystemSlot(id, serviceOptions);
  }

  /** Find slots stored for the current tenant (admin). Custom + override rows only — system defaults are virtual. */
  @Get('slots')
  @Roles(RoleEnum.ADMIN)
  async findSlots(@RESTServiceOptions() serviceOptions: ServiceOptions): Promise<CoreAiSlot[]> {
    return this.slotService.find({}, serviceOptions);
  }

  /** Create a tenant slot (admin). Use the system-default `key` to override a default. */
  @Post('slots')
  @Roles(RoleEnum.ADMIN)
  async createSlot(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Body() input: CoreAiSlotCreateInput,
  ): Promise<CoreAiSlot> {
    return this.slotService.create(input, { ...serviceOptions, inputType: CoreAiSlotCreateInput });
  }

  /** Update a tenant slot (admin). Slot must belong to the calling admin's tenant. */
  @Put('slots/:id')
  @Roles(RoleEnum.ADMIN)
  async updateSlot(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Param('id') id: string,
    @Body() input: CoreAiSlotUpdateInput,
  ): Promise<CoreAiSlot> {
    return this.slotService.update(id, input, { ...serviceOptions, inputType: CoreAiSlotUpdateInput });
  }

  /** Delete a tenant slot (admin). Real delete; custom slots cannot be restored. */
  @Delete('slots/:id')
  @Roles(RoleEnum.ADMIN)
  async deleteSlot(@RESTServiceOptions() serviceOptions: ServiceOptions, @Param('id') id: string): Promise<CoreAiSlot> {
    return this.slotService.delete(id, serviceOptions);
  }

  // ===================================================================================================================
  // Learned prompt hints (governed self-improvement loop)
  // ===================================================================================================================

  /** Find learned prompt hints (admin). */
  @Get('prompt-hints')
  @Roles(RoleEnum.ADMIN)
  async findPromptHints(@RESTServiceOptions() serviceOptions: ServiceOptions): Promise<CoreAiPromptHint[]> {
    return this.promptHintService.find({}, serviceOptions);
  }

  /** Create a learned prompt hint manually (admin). */
  @Post('prompt-hints')
  @Roles(RoleEnum.ADMIN)
  async createPromptHint(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Body() input: CoreAiPromptHintCreateInput,
  ): Promise<CoreAiPromptHint> {
    return this.promptHintService.create(input, { ...serviceOptions, inputType: CoreAiPromptHintCreateInput });
  }

  /** Update a learned prompt hint (admin) — typically approve/reject or edit. */
  @Put('prompt-hints/:id')
  @Roles(RoleEnum.ADMIN)
  async updatePromptHint(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Param('id') id: string,
    @Body() input: CoreAiPromptHintInput,
  ): Promise<CoreAiPromptHint> {
    return this.promptHintService.update(id, input, { ...serviceOptions, inputType: CoreAiPromptHintInput });
  }

  /** Delete a learned prompt hint (admin). */
  @Delete('prompt-hints/:id')
  @Roles(RoleEnum.ADMIN)
  async deletePromptHint(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Param('id') id: string,
  ): Promise<CoreAiPromptHint> {
    return this.promptHintService.delete(id, serviceOptions);
  }

  // ===================================================================================================================
  // User-facing user prompts ("Vorlagen") — own / tenant / global
  // ===================================================================================================================

  /**
   * List user prompts visible to the current user (own + tenant + global). Enabled ones only — what the chat offers;
   * `?includeDisabled=true` lists disabled ones too, for the management screen (12.7.0).
   */
  @Get('prompts')
  @Roles(RoleEnum.S_USER)
  @ApiQuery({
    description: 'Also list disabled prompts (for managing them); default: enabled prompts only',
    name: 'includeDisabled',
    required: false,
    type: Boolean,
  })
  async findPrompts(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Query('includeDisabled') includeDisabled?: string,
  ): Promise<CoreAiPrompt[]> {
    return this.promptService.listVisible(serviceOptions, {
      includeDisabled: includeDisabled === 'true' || includeDisabled === '1',
    });
  }

  /** Create a user prompt for the current user / tenant (global requires admin). */
  @Post('prompts')
  @Roles(RoleEnum.S_USER)
  async createPrompt(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Body() input: CoreAiPromptCreateInput,
  ): Promise<CoreAiPrompt> {
    return this.promptService.create(input, { ...serviceOptions, inputType: CoreAiPromptCreateInput });
  }

  /** Update a user prompt (owner only; admins via standard admin pipeline). */
  @Put('prompts/:id')
  @Roles(RoleEnum.S_USER)
  async updatePrompt(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Param('id') id: string,
    @Body() input: CoreAiPromptUpdateInput,
  ): Promise<CoreAiPrompt> {
    return this.promptService.update(id, input, { ...serviceOptions, inputType: CoreAiPromptUpdateInput });
  }

  /** Delete a user prompt (owner only; admins via standard admin pipeline). */
  @Delete('prompts/:id')
  @Roles(RoleEnum.S_USER)
  async deletePrompt(
    @RESTServiceOptions() serviceOptions: ServiceOptions,
    @Param('id') id: string,
  ): Promise<CoreAiPrompt> {
    return this.promptService.delete(id, serviceOptions);
  }
}

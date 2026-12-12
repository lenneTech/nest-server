import { INestApplication } from '@nestjs/common';
import { Blob } from 'buffer';
import { createClient } from 'graphql-ws';
import { jsonToGraphQLQuery } from 'json-to-graphql-query';
import supertest from 'supertest';
import * as util from 'util';
import ws from 'ws';

import { getStringIds } from '../core/common/helpers/db.helper.js';
import { ConfigService } from '../core/common/services/config.service.js';
import { resolveBetterAuthSessionCookieName } from '../core/modules/better-auth/better-auth-cookie-prefix.helper.js';
import { isObjectIdLike } from '../core/common/helpers/id.helper.js';

/**
 * GraphQL request type
 */
export enum TestGraphQLType {
  MUTATION = 'mutation',
  QUERY = 'query',
  SUBSCRIPTION = 'subscription',
}

/**
 * GraphQL fields
 */
export interface TestFieldObject {
  [key: string]: (string | TestFieldObject)[] | boolean | TestFieldObject;
}

/**
 * GraphQL fields
 */
export type TestFields = string | string[] | TestFieldObject;

export interface TestGraphQLAttachment {
  file: Blob | boolean | Buffer | number | ReadableStream | string;
  options?: string | { contentType?: string | undefined; filename?: string | undefined };
}

/**
 * GraphQL request config
 */
export interface TestGraphQLConfig {
  /**
   * GraphQL arguments
   * https://graphql.org/learn/queries/#arguments
   */
  arguments?: { [key: string]: any };

  /**
   * GraphQL fields
   * https://graphql.org/learn/queries/#fields
   */
  fields?: TestFields | TestFields[];

  /**
   * Name of the request type
   */
  name?: string;

  /**
   * GraphQL request type
   * https://graphql.org/learn/queries
   */
  type?: TestGraphQLType;

  /**
   * GraphQL variables with variable name as key and Type as value
   */
  variables?: Record<string, string>;
}

/**
 * Options for graphql requests
 */
export interface TestGraphQLOptions {
  /**
   * Convert uppercase strings in arguments of query to enums
   * true: convert all, Array with key names (strings): convert special keys only
   */
  convertEnums?: boolean | string[];

  /**
   * Cookies for the request. Three usage modes (same as `TestRestOptions.cookies`):
   * - string (plain token without = or ;): Auto-detected as session token
   *   and converted via `buildBetterAuthCookies()` to all relevant cookie names
   *   (iam.session_token, token)
   * - string (with = or ;): Used as-is as a cookie string
   * - Record<string, string>: Key-value pairs joined into a cookie string
   *
   * Use this for cookie-based authentication (default since 11.25.0). Can be
   * combined with `token` — both headers will be sent.
   */
  cookies?: Record<string, string> | string;

  /**
   * Additional `connectionParams` for a SUBSCRIPTION handshake.
   *
   * Merged on top of the `Authorization` entry derived from `token`. A WebSocket carries no HTTP
   * headers per operation, so anything the server reads from a header on the HTTP path — the tenant
   * header above all — has to travel here instead. Without this a tenant-scoped subscription could
   * not be tested at all.
   */
  connectionParams?: Record<string, string>;

  /**
   * Count of subscription messages, specifies how many messages are to be received on subscription
   */
  countOfSubscriptionMessages?: number;

  /**
   * Language selected by user
   */
  language?: string;

  /**
   * Output information in the console
   */
  log?: boolean;

  /**
   * Log error when status of response >= 400
   */
  logError?: boolean;

  /**
   * Whether to prepare arguments (like dates)
   */
  prepareArguments?: boolean;

  /**
   * Status Code = 400
   */
  statusCode?: number;

  /**
   * Token of user who is logged in
   */
  token?: string;

  /**
   * GraphQL variables
   */
  variables?: Record<string, TestGraphQLVariable>;
}

export interface TestGraphQLVariable {
  type: 'attachment' | 'field';
  value: any | string | string[] | TestGraphQLAttachment | TestGraphQLAttachment[];
}

/**
 * Options for rest requests
 */
export interface TestRestOptions {
  attachments?: Record<string, string>;

  /**
   * Cookies for the request. Three usage modes:
   * - string (plain token without = or ;): Auto-detected as session token
   *   and converted via buildBetterAuthCookies() to all relevant cookie names
   *   (iam.session_token, token)
   * - string (with = or ;): Used as-is as a cookie string
   * - Record<string, string>: Key-value pairs joined into a cookie string
   */
  cookies?: Record<string, string> | string;

  headers?: Record<string, string>;
  log?: boolean;
  logError?: boolean;
  method?: 'DELETE' | 'GET' | 'PATCH' | 'POST' | 'PUT';
  payload?: any;
  /**
   * Return the full response object including headers instead of just the body.
   * Useful for inspecting Set-Cookie headers and other response metadata.
   */
  returnResponse?: boolean;
  statusCode?: number;
  token?: string;
}

/**
 * Options for download/downloadBuffer requests
 */
export interface TestDownloadOptions {
  /**
   * Cookie-based authentication. Pass a plain session token string
   * which is converted via buildBetterAuthCookies() to all relevant cookie names
   * (iam.session_token, token).
   */
  cookies?: string;

  /**
   * Additional request headers, e.g. `{ Range: 'bytes=0-1' }` for a ranged download or `If-None-Match`.
   * Set before `cookies` and `token`, which win for their own header. Since 12.9.3.
   */
  headers?: Record<string, string>;

  /**
   * Bearer token via Authorization header (JWT authentication).
   * Can be used simultaneously with `cookies` — token sets the Authorization header
   * while cookies sets the Cookie header.
   */
  token?: string;
}

/**
 * Options for MCP requests (`testHelper.mcp()` / `testHelper.mcpSession()`)
 */
export interface TestMcpOptions {
  /**
   * Cookie-based authentication, same three modes as {@link TestRestOptions.cookies}
   */
  cookies?: Record<string, string> | string;

  /**
   * Additional request headers, merged over the MCP defaults (`Accept`, `Content-Type`, `mcp-session-id`)
   */
  headers?: Record<string, string>;

  log?: boolean;
  logError?: boolean;

  /**
   * MCP endpoint path. Default: `/ai/mcp`, the built-in MCP server of the AI module
   */
  path?: string;

  /**
   * Value of the `mcp-session-id` header. Omit it for `initialize`, which opens a session.
   */
  sessionId?: string;

  /**
   * Expected HTTP status. Default: 200 for a request, 202 for a notification (a message without `id`)
   */
  statusCode?: number;

  /**
   * Bearer token: the user's normal session token or JWT, the same one `rest()` and `graphQl()` take
   */
  token?: string;
}

/**
 * Options for `testHelper.mcpSession()`
 */
export interface TestMcpSessionOptions extends Omit<TestMcpOptions, 'sessionId' | 'statusCode'> {
  /**
   * Whether the server runs without sessions; then no session id is expected or sent, and
   * `close()` does nothing. Defaults to `ai.mcp.stateless` of the running configuration.
   */
  stateless?: boolean;

  /**
   * `clientInfo` sent with `initialize`. Default: `{ name: 'nest-server-test-helper', version: '1.0.0' }`
   */
  clientInfo?: { name: string; version: string };

  /**
   * Protocol version requested in `initialize`. Default: `2025-03-26`
   */
  protocolVersion?: string;
}

/**
 * One JSON-RPC message as the MCP transport returns it. For an answer that is not JSON-RPC
 * (e.g. the JSON body of a 404 for an unknown session), the parsed body.
 */
export interface TestMcpMessage {
  [key: string]: any;
  error?: any;
  id?: null | number | string;
  jsonrpc?: '2.0';
  result?: any;
}

/**
 * Response of `testHelper.mcp()`
 */
export interface TestMcpResponse {
  /**
   * The JSON-RPC message from the SSE `data:` line or the JSON body; `null` for a notification (202, no body)
   */
  message: null | TestMcpMessage;

  /**
   * Full supertest response: status, headers, raw text
   */
  response: any;

  /**
   * `mcp-session-id` response header, set by `initialize`
   */
  sessionId?: string;
}

/**
 * Result of `session.callTool()`: the MCP `CallToolResult` plus its first text content parsed as JSON
 */
export interface TestMcpToolResult {
  [key: string]: any;
  content: { [key: string]: any; text?: string; type: string }[];
  isError?: boolean;

  /**
   * `content[0].text` parsed as JSON, or `undefined` when it is no JSON. The built-in MCP server returns a
   * tool's own result this way (`{ data, success }`), and an error result as plain text.
   */
  json?: any;
}

/**
 * MCP tool descriptor from `tools/list`
 */
export interface TestMcpTool {
  [key: string]: any;
  description?: string;
  inputSchema?: any;
  name: string;
}

/**
 * An initialized MCP session, returned by `testHelper.mcpSession()`
 */
export interface TestMcpSession {
  /**
   * `tools/call`. Expects a JSON-RPC result (a refused or failing tool is a result with `isError: true`,
   * not a protocol error) and returns it with `json` parsed from the first text content.
   */
  callTool(name: string, args?: Record<string, unknown>): Promise<TestMcpToolResult>;

  /**
   * Ends the session server-side (`DELETE` with the session id)
   */
  close(): Promise<void>;

  /**
   * Result of `initialize`: `serverInfo`, `capabilities`, `protocolVersion`
   */
  initializeResult: any;

  /**
   * `tools/list`. Expects a JSON-RPC result and returns its `tools`.
   */
  listTools(): Promise<TestMcpTool[]>;

  /**
   * Any JSON-RPC request in this session. Returns the whole message, so a test can assert a protocol `error`.
   */
  request(
    method: string,
    params?: Record<string, unknown>,
    options?: Pick<TestMcpOptions, 'log' | 'logError' | 'statusCode'>,
  ): Promise<null | TestMcpMessage>;

  /**
   * `mcp-session-id` the server assigned; `''` on a stateless server (`ai.mcp.stateless`)
   */
  sessionId: string;
}

/**
 * Test helper
 */
export class TestHelper {
  // app: FastifyInstance | INestApplication;
  app: INestApplication;

  // URL with port and directory to subscription endpoint
  // e.g.: ws://localhost:3030/graphql
  subscriptionUrl: string;

  /**
   * Constructor
   */
  constructor(app: any, subscriptionUrl?: string) {
    this.app = app;
    this.subscriptionUrl = subscriptionUrl;
  }

  /**
   * Download file from URL
   * To compare content data via string comparison
   * @param url - URL to download from
   * @param tokenOrOptions - Bearer token string, or {@link TestDownloadOptions} with `cookies` and/or `token`
   * @return Superagent response with additional data field containing the content of the file
   */
  download(url: string, tokenOrOptions?: string | TestDownloadOptions): Promise<any> {
    return new Promise((resolve, reject) => {
      const request = supertest((this.app as INestApplication).getHttpServer()).get(url);
      if (typeof tokenOrOptions === 'string') {
        request.set('Authorization', `bearer ${tokenOrOptions}`);
      } else if (tokenOrOptions) {
        for (const [name, value] of Object.entries(tokenOrOptions.headers ?? {})) {
          request.set(name, value);
        }
        if (tokenOrOptions.cookies) {
          const cookieRecord = TestHelper.buildBetterAuthCookies(tokenOrOptions.cookies);
          request.set(
            'Cookie',
            Object.entries(cookieRecord)
              .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
              .join('; '),
          );
        }
        if (tokenOrOptions.token) {
          request.set('Authorization', `bearer ${tokenOrOptions.token}`);
        }
      }
      let data = '';
      request
        .buffer()
        .parse((res: any, callback) => {
          res.setEncoding('binary');
          res.on('data', (chunk) => {
            data += chunk;
          });
          res.on('error', reject);
          res.on('end', (err) => {
            err ? reject(err) : callback(null, null);
          });
        })
        .end((err, res: any) => {
          (res as any & { data: string }).data = Buffer.from(data, 'binary').toString();
          err ? reject(err) : resolve(res as any);
        });
    });
  }

  /**
   * Download file from URL and get buffer
   * To compare content data via buffer comparison and with the possibility to save the file
   * @param url - URL to download from
   * @param tokenOrOptions - Bearer token string, or {@link TestDownloadOptions} with `cookies` and/or `token`
   */
  downloadBuffer(url: string, tokenOrOptions?: string | TestDownloadOptions): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const request = supertest(this.app.getHttpServer()).get(url);
      if (typeof tokenOrOptions === 'string') {
        request.set('Authorization', `bearer ${tokenOrOptions}`);
      } else if (tokenOrOptions) {
        for (const [name, value] of Object.entries(tokenOrOptions.headers ?? {})) {
          request.set(name, value);
        }
        if (tokenOrOptions.cookies) {
          const cookieRecord = TestHelper.buildBetterAuthCookies(tokenOrOptions.cookies);
          request.set(
            'Cookie',
            Object.entries(cookieRecord)
              .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
              .join('; '),
          );
        }
        if (tokenOrOptions.token) {
          request.set('Authorization', `bearer ${tokenOrOptions.token}`);
        }
      }

      // Array to store the data chunks
      const chunks: any[] = [];

      request
        .buffer()
        .parse((res: any, callback) => {
          res.on('data', (chunk) => {
            chunks.push(chunk);
          });
          res.on('error', reject);
          res.on('end', (err) => {
            err ? reject(err) : callback(null, Buffer.concat(chunks));
          });
        })
        .end((err, res: any) => {
          if (err) {
            return reject(err);
          }
          resolve(res.body); // res.body should be a Buffer
        });
    });
  }

  /**
   * GraphQL request
   *
   * The type parameter types the result: `await testHelper.graphQl<User[]>({ name: 'findUsers', … })`. It defaults to
   * `any`, so calls without it compile as before. The helper does not validate the shape; the type is the test's claim.
   */
  async graphQl<T = any>(graphql: string | TestGraphQLConfig, options: TestGraphQLOptions = {}): Promise<T> {
    // Default options
    const config = {
      convertEnums: true,
      countOfSubscriptionMessages: 1,
      language: null,
      log: false,
      logError: false,
      prepareArguments: true,
      statusCode: 200,
      token: null,
      ...options,
    };

    // Init vars
    const { cookies, language, log, logError, statusCode, token, variables } = config;

    // Init
    let query = '';
    let name: string = undefined;

    // Convert string to TestGraphQLConfig
    if (
      (typeof graphql === 'string' ||
        (typeof graphql === 'object' && graphql !== null && graphql.constructor === String)) &&
      /^(?![a-zA-Z]+$).*$/.test((graphql as string).trim())
    ) {
      // Use input as query
      query = (graphql as string).trim();
    } else {
      // Use input as name
      if (
        typeof graphql === 'string' ||
        (typeof graphql === 'object' && graphql !== null && graphql.constructor === String)
      ) {
        graphql = { name: (graphql as string).trim() } as any;
      }

      // Prepare config
      graphql = Object.assign(
        {
          arguments: null,
          fields: [],
          name: null,
          type: TestGraphQLType.QUERY,
        },
        graphql,
      ) as TestGraphQLConfig;
      name = graphql.name;

      // Init request
      const queryObj = {};

      // Set request type
      queryObj[graphql.type] = {};

      // Set variables
      if (graphql.variables) {
        queryObj[graphql.type]['__variables'] = graphql.variables;
      }

      // Set request name and fields
      queryObj[graphql.type][graphql.name] = this.prepareFields(graphql.fields) || {};

      // Set arguments
      if (graphql.arguments) {
        queryObj[graphql.type][graphql.name].__args = config.prepareArguments
          ? this.prepareArguments(graphql.arguments)
          : graphql.arguments;
      }

      // Create request payload query
      if (!graphql.fields?.length && !graphql.arguments) {
        query = `${graphql.type} { ${graphql.name} }`;
      } else {
        query = jsonToGraphQLQuery(queryObj, { pretty: true });
      }
    }

    if ((graphql as TestGraphQLConfig).type === TestGraphQLType.SUBSCRIPTION) {
      // The received messages: a subscription's `T` is the array the caller expects
      const messages: unknown = await this.getSubscription(graphql as TestGraphQLConfig, query, config);
      return messages as T;
    }

    // Convert uppercase strings in arguments of query to enums
    if (config.convertEnums) {
      if (Array.isArray(config.convertEnums)) {
        for (const key of Object.values(config.convertEnums)) {
          const regExpStr = `(?<=${key}:\\s*)"([A-Z0-9_]+)"(?=\\s*[,\\]}])`;
          const regExp = new RegExp(regExpStr, 'g');
          query = query.replace(regExp, (match, group1) => {
            // If group1 consists exclusively of digits, return original string
            if (/^\d+$/.test(group1)) {
              return match;
            }
            // Otherwise remove quotation marks
            return group1;
          });
        }
      } else {
        query = query.replace(/(?<=[:[,]\s*)"([A-Z0-9_]+)"(?=\s*[,\]}])/g, (match, group1) => {
          // If group1 only contains digits, the original string is returned
          if (/^\d+$/.test(group1)) {
            return match;
          }
          // Otherwise the quotation marks are removed
          return group1;
        });
      }
    }

    // Request configuration
    const requestConfig: any = {
      cookies,
      method: 'POST',
      payload: { query },
      url: '/graphql',
    };

    // Token
    if (token) {
      requestConfig.headers = { authorization: `Bearer ${token}` };
    }

    if (language) {
      requestConfig.headers = { ...requestConfig.headers, 'accept-language': language };
    }

    // Get response
    const response = await this.getResponse(token, requestConfig, statusCode, log, logError, variables);

    // Response of fastify
    // if ((this.app as FastifyInstance).inject) {
    //   // Check data
    //   expect(response.headers['content-type']).toBe('application/json');
    //
    //   // return data
    //   return JSON.parse(response.payload).data
    //     ? JSON.parse(response.payload).data[(graphql as TestGraphQLConfig).name]
    //     : JSON.parse(response.payload);
    // }

    // Check data
    expect(response.headers['content-type']).toMatch('application/json');

    // return data
    if (response.body) {
      if (response.body.data) {
        return name ? response.body.data[(graphql as TestGraphQLConfig).name] : response.body.data;
      }
      return response.body;
    }
    if (response.text) {
      if (JSON.parse(response.text).data) {
        return name
          ? JSON.parse(response.text).data[(graphql as TestGraphQLConfig).name]
          : JSON.parse(response.text).data;
      }
      return JSON.parse(response.text);
    }
    return undefined;
  }

  /**
   * Send one JSON-RPC message to an MCP endpoint (Streamable HTTP transport, default `/ai/mcp`).
   *
   * The transport answers a request as an SSE stream (`event: message` + `data: {…}`) and a notification
   * with 202 and no body. This method sets the `Accept` header both need, sends the session id when given,
   * checks the HTTP status like `rest()` does, and parses the JSON-RPC message out of the stream, so a test
   * reads `message.result` instead of splitting SSE lines itself.
   *
   * For a whole conversation (initialize, then tools), use {@link mcpSession}.
   *
   * @example
   * // An MCP endpoint without a token answers 401
   * await testHelper.mcp({ id: 1, method: 'initialize', params: {} }, { statusCode: 401 });
   */
  async mcp(message: Record<string, unknown>, options: TestMcpOptions = {}): Promise<TestMcpResponse> {
    const isNotification = message.id === undefined;
    const response = await this.rest(options.path ?? '/ai/mcp', {
      cookies: options.cookies,
      headers: {
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        ...(options.sessionId ? { 'mcp-session-id': options.sessionId } : {}),
        ...options.headers,
      },
      log: options.log,
      logError: options.logError,
      method: 'POST',
      payload: { jsonrpc: '2.0', ...message },
      returnResponse: true,
      statusCode: options.statusCode ?? (isNotification ? 202 : 200),
      token: options.token,
    });
    return {
      message: TestHelper.parseMcpMessage(response),
      response,
      sessionId: response?.headers?.['mcp-session-id'],
    };
  }

  /**
   * Open an MCP session the way every MCP client does (`initialize`, then `notifications/initialized`)
   * and return helpers for the calls a test makes: `listTools()`, `callTool()`, `request()`, `close()`.
   *
   * The session belongs to the user of `token` (or `cookies`): the built-in server filters `tools/list`
   * and `tools/call` by that user's roles, so open one session per user a test compares.
   *
   * @example
   * const session = await testHelper.mcpSession({ token: userToken });
   * const names = (await session.listTools()).map(tool => tool.name);
   * expect(names).not.toContain('delete_user');
   *
   * const refused = await session.callTool('delete_user', { id });
   * expect(refused.isError).toBe(true);
   */
  async mcpSession(options: TestMcpSessionOptions = {}): Promise<TestMcpSession> {
    const { clientInfo, protocolVersion, ...base } = options;
    const path = base.path ?? '/ai/mcp';

    const init = await this.mcp(
      {
        id: 1,
        method: 'initialize',
        params: {
          capabilities: {},
          clientInfo: clientInfo ?? { name: 'nest-server-test-helper', version: '1.0.0' },
          protocolVersion: protocolVersion ?? '2025-03-26',
        },
      },
      base,
    );
    expect(init.message?.error).toBeUndefined();
    // A stateless server (`ai.mcp.stateless`) issues no session id; every request stands alone there.
    const stateless = options.stateless ?? ConfigService.get<{ stateless?: boolean }>('ai.mcp')?.stateless === true;
    if (!stateless) {
      expect(init.sessionId).toBeTruthy();
    }
    const sessionId: string = stateless ? '' : (init.sessionId ?? '');
    await this.mcp({ method: 'notifications/initialized' }, { ...base, sessionId });

    let nextId = 2;
    const request: TestMcpSession['request'] = async (method, params, requestOptions = {}) => {
      const reply = await this.mcp(
        { id: nextId++, method, ...(params ? { params } : {}) },
        { ...base, ...requestOptions, sessionId },
      );
      return reply.message;
    };

    return {
      callTool: async (name, args = {}) => {
        const reply = await request('tools/call', { arguments: args, name });
        expect(reply?.error).toBeUndefined();
        const result = reply?.result ?? { content: [] };
        return { ...result, json: TestHelper.parseJsonOrUndefined(result.content?.[0]?.text) };
      },
      close: async () => {
        if (!sessionId) {
          return;
        }
        await this.rest(path, {
          cookies: base.cookies,
          headers: { ...base.headers, 'mcp-session-id': sessionId },
          log: base.log,
          logError: base.logError,
          method: 'DELETE',
          returnResponse: true,
          token: base.token,
        });
      },
      initializeResult: init.message?.result,
      listTools: async () => {
        const reply = await request('tools/list');
        expect(reply?.error).toBeUndefined();
        return reply?.result?.tools ?? [];
      },
      request,
      sessionId,
    };
  }

  /**
   * Send REST request
   *
   * The type parameter types the result: `await testHelper.rest<User>('/users/me', { token })`. It defaults to `any`, so
   * calls without it compile as before. The helper does not validate the shape; the type is the test's claim.
   */
  async rest<T = any>(url: string, options: TestRestOptions = {}): Promise<T> {
    // Default options
    const config: TestRestOptions = {
      log: false,
      logError: false,
      method: options?.attachments ? 'POST' : 'GET',
      payload: null,
      returnResponse: false,
      statusCode: 200,
      token: null,
      ...options,
    };

    // Init vars
    const { attachments, cookies, log, logError, returnResponse, statusCode, token } = config;

    // Request configuration
    const requestConfig: any = {
      cookies,
      headers: config.headers,
      method: config.method,
      url,
    };
    if (config.payload) {
      requestConfig.payload = config.payload;
    }

    // Process response
    const response = await this.getResponse(token, requestConfig, statusCode, log, logError, null, attachments);

    // Return full response if requested (useful for inspecting headers like Set-Cookie)
    if (returnResponse) {
      return response;
    }

    let result = response.text;
    if (response.text === '') {
      return null;
    }
    try {
      result = JSON.parse(response.text);
    } catch (e) {
      // nothing to do
    }

    // Return result
    return result;
  }

  /**
   * Prepare arguments
   */
  prepareArguments(args: any, objects?: WeakMap<any, any>) {
    if (!args) {
      return args;
    }
    if (args instanceof Date) {
      return args.toISOString();
    }
    if (isObjectIdLike(args)) {
      return getStringIds(args);
    }
    if (!objects) {
      objects = new WeakMap<any, any>();
    }
    if (typeof args === 'object' && objects.get(args)) {
      return objects.get(args);
    }
    if (Array.isArray(args)) {
      objects.set(args, args);
      return args.map((item) => this.prepareArguments(item, objects));
    }
    if (typeof args === 'object') {
      objects.set(args, args);
      for (const [key, value] of Object.entries(args)) {
        args[key] = this.prepareArguments(value, objects);
      }
      return args;
    }
    return args;
  }

  /**
   * Prepare GraphQL fields for request
   * @param fields
   */
  prepareFields(fields: any) {
    const result = {};

    // Process string
    if (typeof fields === 'string') {
      result[fields] = true;

      // Process array
    } else if (Array.isArray(fields)) {
      for (const item of fields) {
        // Process string array
        if (typeof item === 'string') {
          result[item] = true;

          // Process nested array
        } else if (Array.isArray(item)) {
          Object.assign(result, this.prepareFields(item));

          // Process object array
        } else if (typeof item === 'object') {
          for (const [key, val] of Object.entries(item)) {
            result[key] = this.prepareFields(val);
          }
        }
      }

      // Process object
    } else if (typeof fields === 'object') {
      for (const [key, val] of Object.entries(fields)) {
        result[key] = this.prepareFields(val);
      }

      // Process other fields
    } else {
      return fields;
    }

    // Return result
    return result;
  }

  /**
   * Get response
   */
  protected async getResponse(
    token: string,
    requestConfig: any,
    statusCode: number,
    log: boolean,
    logError: boolean,
    variables?: Record<string, TestGraphQLVariable>,
    attachments?: Record<string, string>,
  ): Promise<any> {
    // Token
    if (token) {
      requestConfig.headers = { authorization: `Bearer ${token}`, ...requestConfig.headers };
    }

    // Init response
    // let response: any;

    // // Response of fastify
    // if ((this.app as FastifyInstance).inject) {
    //   // Get response
    //   response = await (this.app as FastifyInstance).inject(requestConfig);
    //
    //   // Log response
    //   if (log) {
    //     console.info(response);
    //   }
    //
    //   // Check data
    //   expect(response.statusCode).toBe(statusCode);
    //
    //   // Return response
    //   return response;
    // }

    // Express request
    const method: string = requestConfig.method.toLowerCase();
    let request = supertest((this.app as INestApplication).getHttpServer())[method](requestConfig.url as string);
    if (token) {
      request.set('Authorization', `bearer ${token}`);
    }

    // Cookies
    if (requestConfig.cookies) {
      let cookieString: string;
      if (typeof requestConfig.cookies === 'string') {
        // Auto-detect: plain token (no = or ;) vs formatted cookie string
        if (!requestConfig.cookies.includes('=') && !requestConfig.cookies.includes(';')) {
          // Plain session token -> auto-build BetterAuth cookies
          const cookieRecord = TestHelper.buildBetterAuthCookies(requestConfig.cookies);
          cookieString = Object.entries(cookieRecord)
            .map(([k, v]) => `${k}=${v}`)
            .join('; ');
        } else {
          cookieString = requestConfig.cookies;
        }
      } else {
        cookieString = Object.entries(requestConfig.cookies)
          .map(([k, v]) => `${k}=${v}`)
          .join('; ');
      }
      request.set('Cookie', cookieString);
    }

    // Headers
    if (requestConfig.headers) {
      for (const [key, value] of Object.entries(requestConfig.headers)) {
        request.set(key, value);
      }
    }

    // Process variables (incl. attachments for GraphQL)
    if (variables) {
      request = this.processVariables(request, variables, (requestConfig.payload as any)?.query);
    }

    // Process REST attachments
    if (attachments) {
      for (const [key, value] of Object.entries(attachments)) {
        request.attach(key, value);
      }
    }

    // Process REST payload
    if (attachments && requestConfig.payload) {
      for (const [key, value] of Object.entries(requestConfig.payload)) {
        request.field(key, value);
      }
    }

    // Response
    if (log) {
      console.info(requestConfig);
    }
    const response = await (variables || attachments ? request : request.send(requestConfig.payload));
    return this.processResponse(response, statusCode, log, logError);
  }

  /**
   * Process GraphQL variables
   */
  processVariables(request: any, variables: Record<string, TestGraphQLVariable>, query: object | string) {
    // Check and optimize parameters
    if (!variables) {
      return request;
    }
    if (typeof query === 'object') {
      query = JSON.stringify(query).replace(/"/g, '');
    }

    // Create map
    const mapArray: { index?: number; key: string; type: 'attachment' | 'field'; value: any }[] = [];
    for (const [key, item] of Object.entries(variables)) {
      if (item.type === 'attachment' && Array.isArray(item.value)) {
        item.value.forEach((element, index) => {
          mapArray.push({ index, key, type: 'attachment', value: element });
        });
      } else {
        mapArray.push({ key, type: item.type, value: item.value });
      }
    }
    const map = {};
    mapArray.forEach((item, index) => {
      map[index] = [`variables.${item.key}${'index' in item ? `.${item.index}` : ''}`];
    });

    // Add operations
    request.field('operations', JSON.stringify({ query })).field('map', JSON.stringify(map));

    // Add variables as attachment or field
    mapArray.forEach((variable, i) => {
      if (variable.type === 'attachment') {
        // See https://stackoverflow.com/questions/74581070/apollo-client-this-operation-has-been-blocked-as-a-potential-cross-site-request
        request.set('Apollo-Require-Preflight', 'true');
        if (typeof variable.value === 'object' && variable.value.file) {
          request.attach(`${i}`, variable.value.file, variable.value.options);
        } else {
          request.attach(`${i}`, variable.value);
        }
      } else {
        request.field(`${i}`, variable.value);
      }
    });

    // Return processed request
    return request;
  }

  /**
   * Process GraphQL response
   */
  processResponse(response, statusCode, log, logError) {
    // Log response
    if (log) {
      console.info('Response', JSON.stringify(response, null, 2));
    }

    // Log error
    if (logError && response.statusCode !== statusCode && response.statusCode >= 400) {
      if (response && response.error && response.error.text) {
        const errors = JSON.parse(response.error.text).errors;
        if (!errors) {
          console.error(util.inspect(response.error.text, false, null, true));
        } else if (Array.isArray(errors)) {
          for (const error of errors) {
            console.error(util.inspect(error, false, null, true));
          }
        } else {
          console.error(util.inspect(errors, false, null, true));
        }
      }
    }

    // Check data
    expect(response.statusCode).toBe(statusCode);

    // Return response
    return response;
  }

  /**
   * Get subscription
   */
  async getSubscription(graphql: TestGraphQLConfig, query: string, options?: TestGraphQLOptions) {
    // Check url
    if (!this.subscriptionUrl) {
      throw new Error("Missing subscriptionUrl in TestHelper: new TestHelper(app, 'ws://localhost:3030/graphql')");
    }

    // Prepare subscription
    let connectionParams: Record<string, string> | undefined;
    if (options?.token) {
      connectionParams = { Authorization: `Bearer ${options?.token}` };
    }
    if (options?.connectionParams) {
      connectionParams = { ...connectionParams, ...options.connectionParams };
    }

    // Init client
    if (options.log) {
      console.info('Subscription query', JSON.stringify(query, null, 2));
    }
    const client = createClient({ connectionParams, url: this.subscriptionUrl, webSocketImpl: ws });
    const messages: any[] = [];
    let unsubscribe: () => void;
    let rejectSubscription: (reason: unknown) => void;

    const onNext = (message) => {
      if (options.log) {
        console.info('Subscription message', JSON.stringify(message, null, 2));
      }

      // A REFUSED subscription arrives as a `next` message carrying `errors`, not through the
      // transport's `error` callback: when a guard throws, graphql's `subscribe()` returns an
      // ExecutionResult instead of an async iterable, and graphql-ws emits that as one payload
      // followed by `complete`. Projecting only `data[name]` therefore turned "you may not subscribe
      // to this" into an indistinguishable `undefined`/`null` message — so a test asserting that an
      // unauthorized subscriber gets nothing passed just as well when the gate was wide open.
      // Rejecting makes the refusal observable, which is what the caller actually experiences.
      if (message?.errors?.length) {
        const detail = message.errors.map((error: any) => error?.message ?? String(error)).join('; ');
        rejectSubscription?.(new Error(`Subscription "${graphql.name}" failed: ${detail}`));
        unsubscribe?.();
        return;
      }

      messages.push(message?.data?.[graphql.name]);
      if (messages.length <= options.countOfSubscriptionMessages) {
        unsubscribe();
      }
    };

    // Subscribe
    //
    // Disposed in `finally`, including on the refusal path: without it the client keeps its socket
    // (and graphql-ws its reconnect timer) open past the end of the test, which surfaces later as a
    // hanging process or as an error attributed to whichever test happened to run next.
    try {
      await new Promise((resolve, reject) => {
        rejectSubscription = reject;
        unsubscribe = client.subscribe(
          { query },
          {
            complete: resolve as any,
            error: reject,
            next: onNext,
          },
        );
      });
    } finally {
      try {
        await client.dispose?.();
      } catch {
        // Already closing — nothing to clean up, and a teardown error must not mask the result.
      }
    }

    // Return subscribed messages
    return messages;
  }

  /**
   * Build a cookie Record for BetterAuth session authentication.
   * Sets the token in all relevant cookie names for compatibility.
   */
  static buildBetterAuthCookies(sessionToken: string, basePath: string = 'iam'): Record<string, string> {
    // Resolve the session cookie name through the shared resolver so tests honour
    // a COOKIE_PREFIX override exactly like the runtime (otherwise an authenticated
    // request in a COOKIE_PREFIX=acme app would send the wrong cookie name).
    return {
      [resolveBetterAuthSessionCookieName(basePath)]: sessionToken,
      token: sessionToken,
    };
  }

  /**
   * Extract all Set-Cookie values from a supertest response as a Record<name, value>.
   */
  static extractCookies(response: any): Record<string, string> {
    const cookies: Record<string, string> = {};
    const setCookieHeaders = response?.headers?.['set-cookie'];
    if (!setCookieHeaders) {
      return cookies;
    }
    const headerArray = Array.isArray(setCookieHeaders) ? setCookieHeaders : [setCookieHeaders];
    for (const cookie of headerArray) {
      const parts = cookie.split(';')[0];
      const eqIndex = parts.indexOf('=');
      if (eqIndex > 0) {
        const name = parts.substring(0, eqIndex).trim();
        const value = parts.substring(eqIndex + 1).trim();
        cookies[name] = value;
      }
    }
    return cookies;
  }

  /**
   * Extract a session token from Set-Cookie headers of a supertest response.
   * Handles signed cookies (value.signature format) by returning only the value part.
   *
   * The default cookie name is resolved through the shared resolver so it
   * honours a `COOKIE_PREFIX` env override exactly like the runtime (otherwise
   * tests against a `COOKIE_PREFIX=acme` app would look for the wrong cookie
   * and silently return `null`). Tests can still pass an explicit name.
   */
  static extractSessionToken(response: any, cookieName?: string): null | string {
    const resolvedCookieName = cookieName ?? resolveBetterAuthSessionCookieName('/iam');
    const cookies = TestHelper.extractCookies(response);
    const value = cookies[resolvedCookieName];
    if (!value) {
      return null;
    }
    // Handle signed cookies: value.signature -> return value
    const dotIndex = value.lastIndexOf('.');
    if (dotIndex > 0 && dotIndex < value.length - 1) {
      return value.substring(0, dotIndex);
    }
    return value;
  }

  /**
   * Parse the JSON-RPC message out of an MCP response: the first `data:` line that carries a `result` or
   * an `error` in an SSE stream (a server may send notifications before the response), or the JSON body
   * otherwise. Returns `null` for an empty body (a notification's 202).
   */
  static parseMcpMessage(response: { headers?: Record<string, any>; text?: string }): null | TestMcpMessage {
    const text = response?.text ?? '';
    if (!text.trim()) {
      return null;
    }
    const contentType = String(response?.headers?.['content-type'] ?? '');
    if (contentType.includes('text/event-stream') || /^(event|data|id):/m.test(text)) {
      for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith('data:')) {
          continue;
        }
        const parsed = TestHelper.parseJsonOrUndefined(line.slice(5).trim());
        if (parsed && (parsed.result !== undefined || parsed.error !== undefined)) {
          return parsed;
        }
      }
      return null;
    }
    return TestHelper.parseJsonOrUndefined(text) ?? null;
  }

  /**
   * `JSON.parse`, or `undefined` for input that is no JSON
   */
  static parseJsonOrUndefined(text: string | undefined): any {
    if (typeof text !== 'string') {
      return undefined;
    }
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  }

  /**
   * Convert JWT into to object
   * @param token
   */
  parseJwt(token) {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString());
  }
}

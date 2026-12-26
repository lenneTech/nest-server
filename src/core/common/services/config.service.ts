import _ from 'lodash';
import { BehaviorSubject, firstValueFrom } from 'rxjs';
import { filter, map } from 'rxjs/operators';

import { merge } from '../helpers/config.helper.js';
// Import from the clone.helper LEAF, never from input.helper: input.helper imports
// restricted.decorator, which reaches back here via core-tenant.helpers — that cycle is what the
// extraction removed. See clone.helper's docblock.
import { clone, deepFreeze } from '../helpers/clone.helper.js';
import { FRAMEWORK_SECRET_FIELDS, redactSecrets } from '../helpers/redact-secrets.helper.js';
import { IServerOptions } from '../interfaces/server-options.interface.js';

/**
 * Config service can be used as provider (after initialization in CoreModule.forRoot)
 *
 * Note:
 *
 * Direct access to the global configuration is not intended, since all objects in JavaScript interact by reference
 * it can come to unintentional changes. Two protected properties are available for access `config` and
 * `configFastButReadOnly`, as well as several methods that use these properties.
 *
 * The return value of `configFastButReadOnly` is a cached deep frozen object to speed up access and to avoid unwanted
 * side effects (like accidentally changing the global configuration). However, this results in the object and all its
 * contents being read-only. Attempts to change the configuration will result in the
 * `TypeError: Cannot assign to read only property ...` If this error occurs during further processing of the
 * configuration, `config` should be used instead of `configFastButReadOnly`. The access via `config` is substantially
 * slower, but offers the advantage that the clone can be processed further (also without changing the
 * global configuration).
 *
 * `configFastButReadOnly` => fast read only copy of global configuration
 *                            (return value of getFastButReadOnly, observableFastButReadOnly and promiseFastButReadOnly)
 *
 * `config` => slower read and writeable copy of global configuration
 *             (return value of get, observable and promise)
 */
export class ConfigService {
  // ===================================================================================================================
  // Properties
  // ===================================================================================================================

  /**
   * BehaviorSubject for config
   */
  protected static _configSubject$: BehaviorSubject<Partial<IServerOptions> & { [key: string]: any }> =
    new BehaviorSubject(undefined);

  /**
   * BehaviorSubject for frozen config
   */
  protected static _frozenConfigSubject$: BehaviorSubject<Partial<IServerOptions> & { [key: string]: any }> =
    new BehaviorSubject(undefined);

  /**
   * Singleton instance of ConfigService
   */
  protected static _instance: ConfigService;

  // ===================================================================================================================
  // Constructor
  // ===================================================================================================================

  /**
   * Create config service or return singleton instance if exists
   *
   * `warn: true` prints the whole merged configuration when this is a second construction — a debugging
   * aid, and an opt-in since 12.0.0 like it always was for `setConfig()` / `mergeConfig()`. As the default it
   * wrote every secret in the config (JWT and Better-Auth secrets, database and Redis URIs, API keys) to
   * stdout whenever `CoreModule.forRoot()` ran a second time in one process: tests, scripts, a second app.
   * Since 12.5.0 the printed configuration is redacted (`redactSecrets()`).
   */
  constructor(
    configObject?: Partial<IServerOptions> & { [key: string]: any },
    options?: { reInit?: boolean; warn?: boolean },
  ) {
    const config = {
      reInit: false,
      warn: false,
      ...options,
    };

    // Check initialization status
    const isInitialized = ConfigService.isInitialized;

    // Init subject handling
    if (!isInitialized) {
      ConfigService._configSubject$.subscribe((value) => {
        ConfigService._frozenConfigSubject$.next(deepFreeze(_.cloneDeep(value)));
      });
    }

    // Set config before setting instance
    if (typeof configObject === 'object') {
      isInitialized
        ? ConfigService.mergeConfig(configObject, {
            ...config,
            init: false,
          })
        : ConfigService.setConfig(configObject, {
            ...config,
            init: false,
          });
    }

    // Set instance if not yet initialized
    if (!isInitialized) {
      ConfigService._instance = this;
    }

    // Return instance
    return ConfigService._instance;
  }

  // ===================================================================================================================
  // Getter / Queries
  // ===================================================================================================================

  /**
   * Get readable and writable deep-cloned configuration
   */
  get config() {
    return ConfigService.config;
  }

  /**
   * Get readable and writable deep-cloned configuration
   */
  static get config() {
    return clone(ConfigService._configSubject$.getValue(), { circles: false });
  }

  /**
   * Get faster but read-only deep-frozen configuration
   */
  get configFastButReadOnly() {
    return ConfigService.configFastButReadOnly;
  }

  /**
   * Get faster but read-only deep-frozen configuration
   */
  static get configFastButReadOnly() {
    return ConfigService._frozenConfigSubject$.getValue();
  }

  /**
   * The configuration with every secret masked — the view to show anybody, an administrator included
   * (`GET /config` via `configEndpointResponse()`, the Hub config panel).
   *
   * A deep copy, masked by {@link redactSecrets}: key patterns, credentials in connection URIs, nested values,
   * plus the framework's secret fields and the project's `security.secretFields`. The live configuration is never
   * touched.
   *
   * @since 12.5.0
   */
  getRedactedConfig(): Record<string, unknown> {
    return ConfigService.getRedactedConfig();
  }

  /**
   * The configuration with every secret masked (see the instance method)
   *
   * @since 12.5.0
   */
  static getRedactedConfig(): Record<string, unknown> {
    return ConfigService.redact(ConfigService.configFastButReadOnly ?? {});
  }

  /**
   * Mask a configuration object with the framework's rules and the project's `security.secretFields`
   */
  protected static redact(
    config: Record<string, any>,
    projectSecretFields: unknown = config?.security?.secretFields,
  ): Record<string, unknown> {
    return redactSecrets(config, [
      ...FRAMEWORK_SECRET_FIELDS,
      ...(Array.isArray(projectSecretFields) ? projectSecretFields : []),
    ]) as Record<string, unknown>;
  }

  /**
   * Mask the value of a single property like the same value inside the whole configuration.
   *
   * The key is masked along with it, as the path it reads like: a plain string only shows by its key that it is a
   * secret, and `credentials.user` only by its first segment.
   */
  protected static redactProperty(key: string, value: unknown): unknown {
    const projectSecretFields = ConfigService.configFastButReadOnly?.security?.secretFields;
    return _.get(ConfigService.redact(_.set({}, key, value), projectSecretFields), key);
  }

  /**
   * Get readable and writable deep-cloned property from configuration
   */
  get<T = any>(key: string, defaultValue: any = undefined): T {
    return ConfigService.get(key, defaultValue);
  }

  /**
   * Get readable and writable deep-cloned property from configuration
   */
  static get<T = any>(key: string, defaultValue: any = undefined): T {
    return clone(_.get(ConfigService._configSubject$.getValue(), key, defaultValue), { circles: false });
  }

  /**
   * Get faster but read-ony deep-frozen property from configuration
   */
  getFastButReadOnly<T = any>(key: string, defaultValue: any = undefined): T {
    return ConfigService.getFastButReadOnly(key, defaultValue);
  }

  /**
   * Get faster but read-ony deep-frozen property from configuration
   */
  static getFastButReadOnly<T = any>(key: string, defaultValue: any = undefined): T {
    return _.get(ConfigService._frozenConfigSubject$.getValue(), key, defaultValue);
  }

  /**
   * Whether the ConfigService is initialized
   */
  get isInitialized() {
    return ConfigService.isInitialized;
  }

  /**
   * Whether the ConfigService is initialized
   */
  static get isInitialized() {
    return !!ConfigService._instance;
  }

  /**
   * Get observable for readable and writable deep-cloned configuration
   */
  get observableClone() {
    return ConfigService.observable;
  }

  /**
   * Get observable for readable and writable deep-cloned configuration
   */
  static get observable() {
    return ConfigService._configSubject$.asObservable().pipe(
      filter((config) => !config),
      map((config) => clone(config, { circles: false })),
    );
  }

  /**
   * Get observable for faster but read-only deep-frozen configuration
   */
  get observableFastButReadOnly() {
    return ConfigService.observableFastButReadOnly;
  }

  /**
   * Get observable for faster but read-only deep-frozen configuration
   */
  static get observableFastButReadOnly() {
    return ConfigService._frozenConfigSubject$.asObservable().pipe(filter((config) => !config));
  }

  /**
   * Get promise of first readable and writable deep-cloned configuration
   */
  get promise() {
    return ConfigService.promise;
  }

  /**
   * Get promise of first readable and writable deep-cloned configuration
   */
  static get promise() {
    return firstValueFrom(ConfigService.observable);
  }

  /**
   * Get promise of first faster but read-ony deep-frozen configuration
   */
  get promiseFastButReadOnly() {
    return ConfigService.promiseFastButReadOnly;
  }

  /**
   * Get promise of first faster but read-ony deep-frozen configuration
   */
  static get promiseFastButReadOnly() {
    return firstValueFrom(ConfigService.observableFastButReadOnly);
  }

  // ===================================================================================================================
  // Setter / Mutations
  // ===================================================================================================================

  /**
   * Merge config and set in ConfigService
   */
  mergeConfig(configData: Partial<IServerOptions> & { [key: string]: any }, options?: { warn?: boolean }) {
    return ConfigService.mergeConfig(configData, options);
  }

  /**
   * Merge config and set in ConfigService
   */
  static mergeConfig(
    configData: Partial<IServerOptions> & { [key: string]: any },
    options?: { init?: boolean; warn?: boolean },
  ) {
    const config = {
      init: true,
      warn: false,
      ...options,
    };

    // Get initialization status
    const isInitialized = ConfigService.isInitialized;

    // Init config service instance, if not yet initialized
    if (!isInitialized && config.init) {
      new ConfigService();
    }

    // Merge config
    const activity = isInitialized ? 'merged' : 'initialized';
    const merged = merge(ConfigService._configSubject$.getValue() || {}, _.cloneDeep(configData));
    ConfigService._configSubject$.next(merged);

    // Warn if requested
    if (config.warn) {
      // Redacted: this goes to stdout, and the merged configuration holds every secret of the deployment
      console.warn(`ConfigService ${activity}`, JSON.stringify(ConfigService.redact(merged), null, 2));
    }

    // Return configuration
    return ConfigService.config;
  }

  /**
   * Merge config property and set in ConfigService
   */
  mergeProperty(key: string, value: any, options?: { warn?: boolean }) {
    return ConfigService.mergeProperty(key, value, options);
  }

  /**
   * Merge config property and set in ConfigService
   */
  static mergeProperty(key: string, value: any, options?: { warn?: boolean }) {
    const config = {
      warn: false,
      ...options,
    };

    // Init config service instance, if not yet initialized
    if (!ConfigService.isInitialized) {
      new ConfigService();
    }

    // Merge property
    const current = ConfigService._configSubject$.getValue() || {};
    if (typeof value === 'object') {
      current[key] = merge(current[key], _.cloneDeep(value));
    } else {
      current[key] = value;
    }
    ConfigService._configSubject$.next(current);

    // Warn if requested
    if (config.warn) {
      // Redacted, the key included: what was merged into may hold a secret, and the key may be what names it
      console.warn(`ConfigService ${key}:`, JSON.stringify(ConfigService.redactProperty(key, current[key]), null, 2));
    }

    // Return configuration
    return ConfigService.config;
  }

  /**
   * Set config in ConfigService
   */
  setConfig(
    configData: Partial<IServerOptions> & { [key: string]: any },
    options?: { reInit?: boolean; warn?: boolean },
  ) {
    return ConfigService.setConfig(configData, options);
  }

  /**
   * Set config in ConfigService
   */
  static setConfig(
    configObject: Partial<IServerOptions> & { [key: string]: any },
    options?: { init?: boolean; reInit?: boolean; warn?: boolean },
  ) {
    const config = {
      init: true,
      reInit: true,
      warn: false,
      ...options,
    };

    // Check initialization
    const firstInitialization = !ConfigService.isInitialized;

    // Check for unintentional overwriting
    if (!firstInitialization && !config.reInit) {
      throw new Error(
        'Unintentional overwriting of the configuration. ' +
          'If overwriting is desired, please set `reInit` in setConfig of ConfigService to `true`.',
      );
    }

    // Init config service instance, if not yet initialized
    if (firstInitialization && config.init) {
      new ConfigService();
    }

    // (Re)Init
    if (firstInitialization || config.reInit) {
      ConfigService._configSubject$.next(configObject || {});

      // Warn if requested
      if (config.warn && !firstInitialization) {
        // Redacted: this goes to stdout, and the configuration holds every secret of the deployment
        console.warn('ConfigService reinitialized', JSON.stringify(ConfigService.redact(configObject || {}), null, 2));
      }
    }

    // Return configuration
    return ConfigService.config;
  }

  /**
   * Set config property in ConfigService
   */
  setProperty(key: string, value: any, options?: { warn?: boolean }) {
    return ConfigService.setProperty(key, value, options);
  }

  /**
   * Set config property in ConfigService
   */
  static setProperty(key: string, value: any, options?: { warn?: boolean }) {
    const config = {
      warn: false,
      ...options,
    };

    // Init config service instance
    if (!ConfigService.isInitialized) {
      new ConfigService();
    }

    // Set property
    const current = ConfigService._configSubject$.getValue() || {};
    current[key] = value;
    ConfigService._configSubject$.next(current);
    if (config.warn) {
      // Redacted, the key included: a plain string only shows by its key that it is a secret
      console.warn(`ConfigService ${key}:`, JSON.stringify(ConfigService.redactProperty(key, value), null, 2));
    }

    // Return config
    return ConfigService.config;
  }
}

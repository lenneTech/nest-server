/**
 * The Hub config viewer's masker — since 11.50.0 the framework-wide `redactSecrets()`
 * (`common/helpers/redact-secrets.helper.ts`), which the `ConfigService` debug output uses too.
 *
 * Kept under its old name so no import path broke.
 */
export { redactSecrets as maskConfigDeep } from '../../../common/helpers/redact-secrets.helper';

import { AUDITED_METADATA } from './core-audit-log.constants.js';

/**
 * Log every write of this model through `CrudService` in the audit log (`auditLog` config, DEV-4432): who created,
 * changed or deleted which record, and which fields a change touched — names only, never values. Without an
 * `auditLog` configuration the decorator does nothing. A subclass of an audited model is audited too.
 *
 * The alternative to the decorator is `auditLog.models: ['<ModelName>']` in the configuration.
 *
 * @example
 * ```typescript
 * @Audited()
 * @ObjectType()
 * @Schema({ timestamps: true })
 * export class Institution extends CorePersistenceModel { … }
 * ```
 */
export function Audited(): ClassDecorator {
  return (target) => {
    Reflect.defineMetadata(AUDITED_METADATA, true, target);
  };
}

/** Whether the class (or a parent class) carries `@Audited()` */
export function isAuditedModelClass(modelClass: Function | undefined): boolean {
  return !!modelClass && Reflect.getMetadata(AUDITED_METADATA, modelClass) === true;
}

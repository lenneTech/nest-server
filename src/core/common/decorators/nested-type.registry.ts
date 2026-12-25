/**
 * Which CLASS a model property declares — the only record of that fact at runtime.
 *
 * DELIBERATELY IMPORT-FREE. Two files need this map and they sit on opposite ends of an import
 * edge: `unified-field.decorator` writes it (and already imports `restricted.decorator` for
 * `@Restricted`), while `restricted.decorator` reads it. Keeping the map here means the reader adds
 * no import back into the writer — `restricted.decorator` drives field-level access control and its
 * position on zero import cycles is a defended property, not an accident.
 * See `.claude/rules/architecture.md` → "DI Token Placement (SWC-Safe)".
 *
 * WHY IT EXISTS AT ALL: TypeScript types are erased, and `design:type` degrades to `Array` for a
 * typed array and is only emitted for decorated properties. So a nested value read out of MongoDB —
 * an embedded subdocument, or an array of them — arrives as a PLAIN object whose constructor is
 * `Object`. Nothing on the value itself can say what it was declared as, which means nothing can
 * find the `@Restricted` / validation metadata that belongs to it. This map is what closes that gap.
 *
 * Filled by `@UnifiedField()` for every non-primitive property. A property declared without
 * `@UnifiedField` is absent, and consumers must treat "absent" as "unknown", never as "no
 * restrictions" — see `checkRestricted()` for how that is handled.
 */

/**
 * The registry, with entries that may be resolved on first read.
 *
 * `type: () => Inner` is called while the OUTER class is being defined. When `Inner` is declared further down the
 * same file, or sits on the other end of an import cycle, it does not exist yet. The entry is then deferred: storing
 * what was available at that moment (the arrow function, or `undefined`) left the nested value without its class, so
 * `@Restricted` on its fields was not enforced and `CombinedFilterInput.filters` could not be read at all.
 */
class NestedTypeRegistry extends Map<string, any> {
  private readonly deferred = new Map<string, () => any>();

  /** Record a type that does not exist yet; `resolve` answers `undefined` for as long as it does not. */
  defer(key: string, resolve: () => any): void {
    super.set(key, undefined);
    this.deferred.set(key, resolve);
  }

  override get(key: string): any {
    const resolve = this.deferred.get(key);
    if (resolve) {
      const type = resolve();
      if (type === undefined) {
        return undefined;
      }
      this.set(key, type);
    }
    return super.get(key);
  }

  override set(key: string, type: any): this {
    this.deferred.delete(key);
    return super.set(key, type);
  }
}

/** Key: `${className}.${propertyName}` — value: the declared (element) type. */
export const nestedTypeRegistry = new NestedTypeRegistry();

/**
 * The class a property of `ownerClass` declares, or `undefined` when nothing recorded it.
 *
 * Walks the PROTOTYPE CHAIN of the class, because `@UnifiedField()` registers under the class it was
 * applied to — a property inherited from a base model is recorded under the BASE class name, and a
 * lookup that only tried the leaf would miss it.
 */
export function resolveNestedType(ownerClass: unknown, propertyKey: string): any {
  let current: any = ownerClass;
  while (current && current !== Object && typeof current === 'function') {
    const found = nestedTypeRegistry.get(`${current.name}.${propertyKey}`);
    if (found) {
      return found;
    }
    current = Object.getPrototypeOf(current);
  }
  return undefined;
}

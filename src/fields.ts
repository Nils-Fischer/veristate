// Field types. They give TypeScript the value type, the runtime a check, and the checker
// a finite list of values to try.

export type Value = boolean | number | string;

export interface BoolField {
  readonly kind: "bool";
}

export interface IntField {
  readonly kind: "int";
  readonly min: number;
  readonly max: number;
  /** Values the checker tries. Default: all of them. */
  readonly check?: readonly number[];
}

export interface OneOfField<V extends string = string> {
  readonly kind: "oneOf";
  readonly values: readonly V[];
}

export interface TextField {
  readonly kind: "text";
  readonly check: readonly string[];
}

export type Field = BoolField | IntField | OneOfField | TextField;

export type Fields = Readonly<Record<string, Field>>;

export type ValueOf<F> = F extends BoolField
  ? boolean
  : F extends IntField
    ? number
    : F extends OneOfField<infer V>
      ? V
      : F extends TextField
        ? string
        : never;

export type DataOf<F> = { -readonly [K in keyof F]: ValueOf<F[K]> };

/** Above this, an `int` needs a `check` list. */
const MAX_VALUES = 1000;

export const bool = (): BoolField => ({ kind: "bool" });

/** A whole number from `min` to `max`. `check` limits which values the checker tries. */
export function int(
  min: number,
  max: number,
  options: { check?: readonly number[] } = {},
): IntField {
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min > max) {
    throw new RangeError(`int(${min}, ${max}): give two whole numbers with min <= max`);
  }

  const { check } = options;

  if (!check) return { kind: "int", min, max };

  const field: IntField = { kind: "int", min, max, check: [...new Set(check)] };

  if (check.length === 0 || !check.every((n) => fits(field, n))) {
    throw new RangeError(`int(${min}, ${max}): "check" needs values from this range`);
  }

  return field;
}

/** One of the given strings. List all of them. TypeScript must know them, so `string[]` fails. */
export function oneOf<const V extends string>(
  ...values: readonly (V & (string extends V ? never : V))[]
): OneOfField<V> {
  if (values.length === 0) throw new RangeError("oneOf(): give at least one value");

  return { kind: "oneOf", values: [...new Set(values)] };
}

/** Any string, such as an id. The checker tries only the `check` values. */
export function text(options: { check?: readonly string[] } = {}): TextField {
  const check = [...new Set(options.check ?? ["", "text"])];

  if (check.length === 0) throw new RangeError('text(): "check" needs at least one value');

  return { kind: "text", check };
}

/** True if `value` is allowed at runtime. The value can come from outside, so trust nothing. */
export function fits(field: Field, value: Value | undefined): boolean {
  switch (field.kind) {
    case "bool":
      return value === true || value === false;
    case "int":
      return (
        Number.isSafeInteger(value) && Number(value) >= field.min && Number(value) <= field.max
      );
    case "oneOf":
      return field.values.some((v) => v === value);
    case "text":
      return String(value) === value;
  }
}

/** The values the checker tries. */
export function valuesOf(field: Field, where: string): readonly Value[] {
  switch (field.kind) {
    case "bool":
      return [false, true];
    case "int": {
      if (field.check) return field.check;

      const count = field.max - field.min + 1;

      if (count > MAX_VALUES) {
        throw new RangeError(
          `${where}: int(${field.min}, ${field.max}) has ${count} values. Add { check: [...] } to say which to try`,
        );
      }

      return Array.from({ length: count }, (_, i) => field.min + i);
    }

    case "oneOf":
      return field.values;
    case "text":
      return field.check;
  }
}

/** Says which part of the values the checker tries, or undefined if it tries all of them. */
export function sampling(field: Field): string | undefined {
  if (field.kind === "text") return `${field.check.length} sample strings`;

  if (field.kind !== "int" || !field.check) return undefined;

  const count = field.max - field.min + 1;

  return field.check.length < count ? `${field.check.length} of ${count} values` : undefined;
}

/** True if every value of `from` has the type of `to`. Must agree with `Missing` in machine.ts. */
export function carries(from: Field | undefined, to: Field): boolean {
  if (from?.kind === "oneOf" && to.kind === "oneOf") {
    return from.values.every((v) => to.values.includes(v));
  }

  return from?.kind === to.kind || (from?.kind === "oneOf" && to.kind === "text");
}

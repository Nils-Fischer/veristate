// Field types. They give TypeScript the value type, the runtime a check, and the checker
// a finite list of values to try.

export type Value = boolean | number | string | null | Data;

/** Values by name: what a state, an event, a result or a nested object holds. */
export interface Data {
  [key: string]: Value;
}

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

export interface NumField {
  readonly kind: "num";
  readonly check: readonly number[];
}

export interface NullableField<F = Field> {
  readonly kind: "nullable";
  readonly of: F;
}

type Leaf = BoolField | IntField | OneOfField | TextField | NumField | NullableField;

/** One value, or a nested object. */
export type Field = Leaf | Fields;

export interface Fields {
  readonly [key: string]: Field;
}

export type ValueOf<F> = Field extends F
  ? Value // `F` is not known yet. Without this line, TypeScript would never finish.
  : KnownValueOf<F>;

type KnownValueOf<F> = F extends BoolField
  ? boolean
  : F extends IntField
    ? number
    : F extends OneOfField<infer V>
      ? V
      : F extends TextField
        ? string
        : F extends NumField
          ? number
          : F extends NullableField<infer V>
            ? ValueOf<V> | null
            : F extends Fields
              ? DataOf<F>
              : never;

export type DataOf<F> = { -readonly [K in keyof F]: ValueOf<F[K]> };

/** Read-only at every depth. */
export type Frozen<T> = T extends boolean | number | string | null
  ? T
  : { readonly [K in keyof T]: Frozen<T[K]> };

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

/** Any number, such as a coordinate. The checker tries only the `check` values. */
export function num(options: { check?: readonly number[] } = {}): NumField {
  // `+ 0` turns -0 into 0.
  const check = [...new Set((options.check ?? [0, 1.5]).map((n) => n + 0))];

  if (check.length === 0 || !check.every((n) => Number.isFinite(n))) {
    throw new RangeError('num(): "check" needs at least one value, and only finite ones');
  }

  return { kind: "num", check };
}

/** The value, or `null`. Works with an object too: `nullable({ name: text() })`. */
export function nullable<const F extends Field>(of: F): NullableField<F> {
  return { kind: "nullable", of };
}

/** A nested object can have a field with the name `kind`, but that is never a string. */
export function isNested(field: Field): field is Fields {
  return field.kind === undefined || isObject(field.kind);
}

/**
 * Checks a value and returns a copy with only the declared fields. The value can come from
 * outside, so trust nothing.
 */
export function readField(field: Field, value: Value | undefined, where: string): Value {
  if (isNested(field)) return readObject(field, value, where);

  if (field.kind === "nullable") return value === null ? null : readField(field.of, value, where);

  if (value === undefined || isObject(value) || !fits(field, value)) throw wrong(value, where);

  // -0 and 0 must be one state.
  return value === 0 ? 0 : value;
}

/** A string has fields too, such as `length`, so only an object will do. */
export function readObject(fields: Fields, value: Value | undefined, where: string): Data {
  if (!isObject(value)) throw wrong(value, where);

  return readFields(fields, (key) => value[key], where);
}

export function readFields(
  fields: Fields,
  get: (key: string) => Value | undefined,
  where: string,
): Data {
  return Object.fromEntries(
    Object.entries(fields).map(([key, field]) => [
      key,
      readField(field, get(key), `${where}.${key}`),
    ]),
  );
}

function wrong(value: Value | undefined, where: string) {
  const shown = isObject(value) ? "an object" : String(value);

  return new RangeError(`${where} = ${shown} is outside its type`);
}

export function isObject<T>(value: T): value is T & Data {
  return Object(value) === value;
}

/** A copy that handlers can change at every depth. */
export function copyData(data: Readonly<Data>): Data {
  return Object.fromEntries(
    Object.entries(data).map(([key, value]) => [key, isObject(value) ? copyData(value) : value]),
  );
}

export function freeze<T extends Data>(data: T): Readonly<T> {
  for (const value of Object.values(data)) if (isObject(value)) freeze(value);

  return Object.freeze(data);
}

function fits(field: Exclude<Leaf, NullableField>, value: Exclude<Value, Data>): boolean {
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
    case "num":
      return Number.isFinite(value);
  }
}

/** The values the checker tries. One at a time: all of them together may not fit in memory. */
export function* valuesOf(field: Field, where: string): Generator<Value> {
  if (isNested(field)) return yield* combinations(field, where);

  switch (field.kind) {
    case "bool":
      return yield* [false, true];
    case "int": {
      if (field.check) return yield* field.check;

      const count = field.max - field.min + 1;

      if (count > MAX_VALUES) {
        throw new RangeError(
          `${where}: int(${field.min}, ${field.max}) has ${count} values. Add { check: [...] } to say which to try`,
        );
      }

      for (let n = field.min; n <= field.max; n++) yield n;

      return;
    }

    case "oneOf":
      return yield* field.values;
    case "text":
    case "num":
      return yield* field.check;
    case "nullable":
      yield null;

      yield* valuesOf(field.of, where);
  }
}

/** Every object that the fields allow, from the values the checker tries. */
export function combinations(fields: Fields, where: string): Generator<Data> {
  return combine(Object.entries(fields), where, {});
}

function* combine(
  [first, ...rest]: readonly [string, Field][],
  where: string,
  data: Data,
): Generator<Data> {
  if (!first) return yield data;

  const [key, field] = first;

  for (const value of valuesOf(field, `${where}.${key}`)) {
    yield* combine(rest, where, { ...data, [key]: value });
  }
}

/** Says which fields the checker tries only in part. */
export function sampled(field: Field, where: string): string[] {
  if (isNested(field)) {
    return Object.entries(field).flatMap(([key, inner]) => sampled(inner, `${where}.${key}`));
  }

  switch (field.kind) {
    case "bool":
    case "oneOf":
      return [];
    case "nullable":
      return sampled(field.of, where);
    case "text":
      return [`${where}: tested with ${field.check.length} sample strings`];
    case "num":
      return [`${where}: tested with ${field.check.length} sample numbers`];
    case "int": {
      const count = field.max - field.min + 1;
      const tried = field.check?.length ?? count;

      return tried < count ? [`${where}: tested with ${tried} of ${count} values`] : [];
    }
  }
}

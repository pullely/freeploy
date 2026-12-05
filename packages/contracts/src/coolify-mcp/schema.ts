// Derived from laravel/framework@v12.72.0:src/Illuminate/JsonSchema/{JsonSchema,JsonSchemaTypeFactory,Serializer}.php
// and Types/*.php (MIT), modified.
//
// The JSON Schema builder laravel/mcp's Tool::toArray() uses for a tool's inputSchema. Serializer::serialize() emits
// a type's set attributes in their declaration order (Type's title, description, default, enum, then the subclass's
// own), then `type`, then an object's `required`; this builder keeps that order so a tools/list answer matches
// Coolify's byte for byte.

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

type Kind = "string" | "integer" | "number" | "boolean" | "object" | "array";

/** Attribute order per type: Type's own, then the subclass's (PHP's property table order). */
const ORDER: Record<Kind, readonly string[]> = {
  string: ["title", "description", "default", "enum", "minLength", "maxLength", "pattern", "format"],
  integer: ["title", "description", "default", "enum", "minimum", "maximum"],
  number: ["title", "description", "default", "enum", "minimum", "maximum"],
  boolean: ["title", "description", "default", "enum"],
  object: ["title", "description", "default", "enum", "additionalProperties", "properties"],
  array: ["title", "description", "default", "enum", "minItems", "maxItems", "items"],
};

export class SchemaType {
  readonly attrs: Record<string, unknown> = {};
  isRequired = false;
  isNullable = false;
  constructor(readonly kind: Kind) {}
  required(required = true): this {
    if (required) this.isRequired = true;
    return this;
  }
  nullable(nullable = true): this {
    if (nullable) this.isNullable = true;
    return this;
  }
  title(value: string): this {
    this.attrs.title = value;
    return this;
  }
  description(value: string): this {
    this.attrs.description = value;
    return this;
  }
  enum(values: readonly JsonValue[]): this {
    this.attrs.enum = [...values];
    return this;
  }
  default(value: JsonValue): this {
    this.attrs.default = value;
    return this;
  }
  /** StringType::min()/max(), IntegerType::min()/max(), ArrayType::min()/max(). */
  min(value: number): this {
    this.attrs[this.kind === "string" ? "minLength" : this.kind === "array" ? "minItems" : "minimum"] = value;
    return this;
  }
  max(value: number): this {
    this.attrs[this.kind === "string" ? "maxLength" : this.kind === "array" ? "maxItems" : "maximum"] = value;
    return this;
  }
  pattern(value: string): this {
    this.attrs.pattern = value;
    return this;
  }
  format(value: string): this {
    this.attrs.format = value;
    return this;
  }
  items(type: SchemaType): this {
    this.attrs.items = type;
    return this;
  }
  withoutAdditionalProperties(): this {
    this.attrs.additionalProperties = false;
    return this;
  }
  /** Serializer::serialize() */
  toJSON(): Record<string, JsonValue> {
    const out: Record<string, JsonValue> = {};
    for (const key of ORDER[this.kind]) {
      const value = this.attrs[key];
      if (value === undefined || value === null) continue;
      if (key === "items" && value instanceof SchemaType) out.items = value.toJSON();
      else if (key === "properties") continue;
      else out[key] = value as JsonValue;
    }
    const properties = this.kind === "object" ? ((this.attrs.properties as Record<string, SchemaType> | undefined) ?? {}) : null;
    if (properties && Object.keys(properties).length > 0) {
      // `properties` keeps its declared position.
      const ordered: Record<string, JsonValue> = {};
      for (const key of ORDER.object) {
        if (key === "properties") ordered.properties = Object.fromEntries(Object.entries(properties).map(([k, t]) => [k, t.toJSON()]));
        else if (key in out) ordered[key] = out[key]!;
      }
      Object.keys(out).forEach((k) => delete out[k]);
      Object.assign(out, ordered);
    }
    out.type = this.isNullable ? [this.kind, "null"] : this.kind;
    if (properties && Object.keys(properties).length > 0) {
      const required = Object.entries(properties)
        .filter(([, t]) => t.isRequired)
        .map(([k]) => k);
      if (required.length > 0) out.required = required;
    }
    return out;
  }
}

/** The $schema argument of Tool::schema() (JsonSchemaTypeFactory). */
export const schema = {
  string: () => new SchemaType("string"),
  integer: () => new SchemaType("integer"),
  number: () => new SchemaType("number"),
  boolean: () => new SchemaType("boolean"),
  array: () => new SchemaType("array"),
  object: (properties: Record<string, SchemaType> = {}) => {
    const t = new SchemaType("object");
    t.attrs.properties = properties;
    return t;
  },
};
export type SchemaFactory = typeof schema;

/** Tool::toArray()'s inputSchema: JsonSchema::object($this->schema(...)), with `properties` always present. */
export function inputSchema(properties: Record<string, SchemaType>): Record<string, JsonValue> {
  const out = schema.object(properties).toJSON();
  if (!("properties" in out)) {
    // $schema['properties'] ??= (object) [] — appended after `type`.
    out.properties = {};
  }
  return out;
}

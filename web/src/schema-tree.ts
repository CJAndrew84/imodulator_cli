/**
 * The schema graph as a browsable tree, and the ECSql a selection within it produces.
 *
 * This is the data layer behind the schema explorer panel. It is deliberately free of DOM and
 * of any host API: everything here is pure TypeScript over rows, so the same model drives the
 * standalone console and an iTwin Studio frontstage without change.
 *
 * Kept separate from ./schema-info, which indexes names for editor completion and is loaded
 * on every iModel open. This is loaded lazily, when the panel is first shown.
 */

/** What a class is, which is how the tree groups classes under a schema. */
export type ClassKind = "entity" | "mixin" | "relationship" | "struct" | "customAttribute";

/** Tree group order, matching the way schema browsers conventionally present these. */
export const CLASS_KINDS: readonly ClassKind[] = [
  "entity",
  "mixin",
  "struct",
  "customAttribute",
  "relationship",
];

export const CLASS_KIND_LABELS: Readonly<Record<ClassKind, string>> = {
  entity: "Entities",
  mixin: "Mixins",
  struct: "Structs",
  customAttribute: "Custom Attributes",
  relationship: "Relationships",
};

export interface PropertyNode {
  name: string;
  /**
   * The class that declares the property, as `Schema.Class`. Usually an ancestor rather than
   * the class it is being shown under -- most concrete BIS classes declare nothing of their own.
   */
  declaringClass: string;
  /** False when `declaringClass` is the class this property is listed under. */
  inherited: boolean;
  /** `string`, `long`, `navigation`, ... for the type badge. */
  typeLabel: string;
  /** Target of a navigation property, as `Schema.Class`, when this is one. */
  navigationTarget?: string;
  /** Persistence unit from the property's KindOfQuantity, e.g. `u:M`. */
  persistenceUnit?: string;
  description?: string;
}

export interface ClassNode {
  name: string;
  /** `Schema.Class`. */
  fullName: string;
  schema: string;
  kind: ClassKind;
  abstract: boolean;
  sealed: boolean;
  description?: string;
  /** Immediate base classes as `Schema.Class`, nearest first. */
  baseClasses: string[];
  /** Every property, inherited included, sorted by name. */
  properties: PropertyNode[];
}

export interface SchemaNode {
  name: string;
  alias: string;
  description?: string;
  classes: ClassNode[];
}

export interface SchemaTree {
  schemas: SchemaNode[];
  /**
   * Enrichments the iModel could not supply. The tree is still usable without them; the panel
   * uses this to leave a badge or a column out rather than showing it empty.
   */
  unavailable: TreeEnrichment[];
}

/** An optional part of the tree, each loaded by its own query so one failing degrades the rest. */
export type TreeEnrichment = "mixins" | "baseClasses" | "units";

export function emptySchemaTree(): SchemaTree {
  return { schemas: [], unavailable: [] };
}

// ---------------------------------------------------------------------------------------------
// Row shapes
// ---------------------------------------------------------------------------------------------

/** `[schema name, alias, schema description, class id, class name, type, modifier, description]`. */
export type ClassDefRow = [string, string, string | null, string, string, number, number, string | null];

/**
 * `[schema, class, property, description, kind, primitive type, declaring schema,
 * declaring class, navigation target schema, navigation target class, persistence unit]`.
 */
export type PropertyDefRow = [
  string, string, string, string | null, number, number | null,
  string, string, string | null, string | null, string | null,
];

/** `[class id]` of every class carrying the IsMixin custom attribute. */
export type MixinRow = [string];

/** `[schema, class, base schema, base class]` for immediate base classes. */
export type BaseClassRow = [string, string, string, string];

// ---------------------------------------------------------------------------------------------
// ECObjects enum mappings
//
// These are ECObjects enum values as stored in ECDbMeta, not values this code chooses. They are
// the one part of this module that cannot be checked without a real iModel -- the live tier of
// the test file is what pins them. An unrecognised value degrades to "entity"/"unknown" rather
// than throwing, so an unfamiliar schema shows up in the tree instead of breaking it.
// ---------------------------------------------------------------------------------------------

const CLASS_TYPE_ENTITY = 0;
const CLASS_TYPE_RELATIONSHIP = 1;
const CLASS_TYPE_STRUCT = 2;
const CLASS_TYPE_CUSTOM_ATTRIBUTE = 3;

const MODIFIER_ABSTRACT = 1;
const MODIFIER_SEALED = 2;

const PROPERTY_KIND_NAVIGATION = 4;

const PRIMITIVE_TYPE_LABELS: Readonly<Record<number, string>> = {
  0x101: "binary",
  0x201: "boolean",
  0x301: "dateTime",
  0x401: "double",
  0x501: "int",
  0x601: "long",
  0x701: "point2d",
  0x801: "point3d",
  0x901: "string",
  0xa01: "geometry",
};

const PROPERTY_KIND_LABELS: Readonly<Record<number, string>> = {
  0: "primitive",
  1: "struct",
  2: "array",
  3: "structArray",
  4: "navigation",
};

function classKindOf(type: number, isMixin: boolean): ClassKind {
  if (isMixin)
    return "mixin";
  switch (type) {
    case CLASS_TYPE_RELATIONSHIP: return "relationship";
    case CLASS_TYPE_STRUCT: return "struct";
    case CLASS_TYPE_CUSTOM_ATTRIBUTE: return "customAttribute";
    case CLASS_TYPE_ENTITY:
    default: return "entity";
  }
}

/** A primitive's own type where there is one, otherwise the kind: `string`, `navigation`, `array`. */
export function typeLabelOf(kind: number, primitiveType: number | null): string {
  if (kind !== PROPERTY_KIND_NAVIGATION && primitiveType !== null && PRIMITIVE_TYPE_LABELS[primitiveType])
    return PRIMITIVE_TYPE_LABELS[primitiveType];
  return PROPERTY_KIND_LABELS[kind] ?? "unknown";
}

// ---------------------------------------------------------------------------------------------
// Building
// ---------------------------------------------------------------------------------------------

const fullName = (schema: string, className: string): string => `${schema}.${className}`;

export interface BuildSchemaTreeInput {
  classes: ClassDefRow[];
  properties: PropertyDefRow[];
  /** Ids of classes carrying IsMixin. Omit when the iModel could not report them. */
  mixinClassIds?: MixinRow[];
  baseClasses?: BaseClassRow[];
  unavailable?: TreeEnrichment[];
}

/**
 * Assemble the tree from the rows each query returns.
 *
 * Properties arrive once per ancestor that declares them. Where a class overrides a property it
 * inherits, the class's own declaration wins, which is what makes the Defined In column say the
 * class itself for an override and the ancestor otherwise. Where two *ancestors* both declare it
 * the first row is kept: the rows carry no ancestry distance, so there is nothing here to rank
 * them by. That only shows up as a less precise Defined In, never as a missing property.
 */
export function buildSchemaTree(input: BuildSchemaTreeInput): SchemaTree {
  const mixinIds = new Set((input.mixinClassIds ?? []).map(([id]) => id.toLowerCase()));

  const bases = new Map<string, string[]>();
  for (const [schema, className, baseSchema, baseClass] of input.baseClasses ?? []) {
    const key = fullName(schema, className).toLowerCase();
    const list = bases.get(key) ?? [];
    list.push(fullName(baseSchema, baseClass));
    bases.set(key, list);
  }

  const propertiesByClass = groupProperties(input.properties);

  const schemas = new Map<string, SchemaNode>();
  for (const row of input.classes) {
    const [schemaName, alias, schemaDescription, classId, className, type, modifier, description] = row;

    let schema = schemas.get(schemaName);
    if (!schema) {
      schema = { name: schemaName, alias, description: schemaDescription ?? undefined, classes: [] };
      schemas.set(schemaName, schema);
    }

    const name = fullName(schemaName, className);
    schema.classes.push({
      name: className,
      fullName: name,
      schema: schemaName,
      kind: classKindOf(type, mixinIds.has(String(classId).toLowerCase())),
      abstract: modifier === MODIFIER_ABSTRACT,
      sealed: modifier === MODIFIER_SEALED,
      description: description ?? undefined,
      baseClasses: bases.get(name.toLowerCase()) ?? [],
      properties: propertiesByClass.get(name.toLowerCase()) ?? [],
    });
  }

  return { schemas: [...schemas.values()], unavailable: input.unavailable ?? [] };
}

function groupProperties(rows: PropertyDefRow[]): Map<string, PropertyNode[]> {
  const byClass = new Map<string, Map<string, PropertyNode>>();

  for (const row of rows) {
    const [
      schemaName, className, propertyName, description, kind, primitiveType,
      declaringSchema, declaringClass, navSchema, navClass, persistenceUnit,
    ] = row;

    const classKey = fullName(schemaName, className).toLowerCase();
    let properties = byClass.get(classKey);
    if (!properties) {
      properties = new Map();
      byClass.set(classKey, properties);
    }

    const declaredBy = fullName(declaringSchema, declaringClass);
    const inherited = declaredBy.toLowerCase() !== classKey;

    // An override is declared by the class itself, so it wins over the inherited declaration
    // whichever order the rows arrive in.
    const existing = properties.get(propertyName.toLowerCase());
    if (existing && (!existing.inherited || inherited))
      continue;

    properties.set(propertyName.toLowerCase(), {
      name: propertyName,
      declaringClass: declaredBy,
      inherited,
      typeLabel: typeLabelOf(kind, primitiveType),
      navigationTarget: navSchema && navClass ? fullName(navSchema, navClass) : undefined,
      persistenceUnit: persistenceUnit ?? undefined,
      description: description ?? undefined,
    });
  }

  const result = new Map<string, PropertyNode[]>();
  for (const [classKey, properties] of byClass)
    result.set(classKey, [...properties.values()].sort((a, b) => a.name.localeCompare(b.name)));
  return result;
}

// ---------------------------------------------------------------------------------------------
// Browsing
// ---------------------------------------------------------------------------------------------

export interface KindGroup {
  kind: ClassKind;
  label: string;
  classes: ClassNode[];
}

/**
 * A schema's classes grouped for display, in {@link CLASS_KINDS} order. Empty groups are left
 * out, so a schema holding only entity classes renders one group rather than five.
 */
export function groupByKind(schema: SchemaNode): KindGroup[] {
  const groups: KindGroup[] = [];
  for (const kind of CLASS_KINDS) {
    const classes = schema.classes.filter((c) => c.kind === kind);
    if (classes.length > 0)
      groups.push({ kind, label: CLASS_KIND_LABELS[kind], classes });
  }
  return groups;
}

export function findClass(tree: SchemaTree, classFullName: string): ClassNode | undefined {
  const wanted = classFullName.replace(":", ".").toLowerCase();
  for (const schema of tree.schemas)
    for (const node of schema.classes)
      if (node.fullName.toLowerCase() === wanted)
        return node;
  return undefined;
}

export interface ClassMatch {
  schema: string;
  node: ClassNode;
}

/**
 * Classes whose name contains `term`, for the tree's search box. Matching is on the class name
 * and on `Schema.Class`, so both `Element` and `bis.Elem` find something.
 */
export function searchClasses(tree: SchemaTree, term: string, limit = 200): ClassMatch[] {
  const needle = term.trim().toLowerCase();
  if (needle.length === 0)
    return [];

  const matches: ClassMatch[] = [];
  for (const schema of tree.schemas) {
    for (const node of schema.classes) {
      if (node.name.toLowerCase().includes(needle)
        || node.fullName.toLowerCase().includes(needle)
        || `${schema.alias}.${node.name}`.toLowerCase().includes(needle)) {
        matches.push({ schema: schema.name, node });
        if (matches.length >= limit)
          return matches;
      }
    }
  }
  return matches;
}

/**
 * The navigation properties on `from` that point at `to`, which are the join paths between them.
 *
 * Navigation properties cover the joins people actually write -- an element to its model, an
 * element to its category. Link-table relationships such as ElementRefersToElements are not
 * reachable this way and need relationship constraints, which this does not yet read.
 */
export function joinPaths(from: ClassNode, to: ClassNode): PropertyNode[] {
  const target = to.fullName.toLowerCase();
  return from.properties.filter((p) => p.navigationTarget?.toLowerCase() === target);
}

// ---------------------------------------------------------------------------------------------
// ECSql generation
// ---------------------------------------------------------------------------------------------

export interface SelectedClass {
  /** `Schema.Class`. */
  fullName: string;
  alias: string;
  /**
   * False wraps the class in ONLY. Polymorphic is ECSql's default and almost always what is
   * wanted, so the panel should default this to true and make turning it off deliberate.
   */
  polymorphic: boolean;
}

export interface SelectedProperty {
  /** Alias of the selected class this property belongs to. */
  alias: string;
  property: string;
}

export interface SelectedJoin {
  /** Alias of the class holding the navigation property. */
  fromAlias: string;
  /** The navigation property's name, e.g. `Model`. */
  navigationProperty: string;
  /** Alias of the class being joined to. */
  toAlias: string;
}

export interface QuerySelection {
  classes: SelectedClass[];
  /** Empty selects `*`. */
  properties: SelectedProperty[];
  joins: SelectedJoin[];
  limit?: number;
}

/** ECSql identifiers need brackets only when they are not plain words. */
const PLAIN_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function quoteIdentifier(name: string): string {
  return PLAIN_IDENTIFIER.test(name) ? name : `[${name}]`;
}

/** `BisCore.Element` -> `BisCore.Element`, bracketing either half only where it is needed. */
function quoteClassName(classFullName: string): string {
  const [schema, ...rest] = classFullName.replace(":", ".").split(".");
  const className = rest.join(".");
  return `${quoteIdentifier(schema)}.${quoteIdentifier(className)}`;
}

/**
 * Suggest a distinct alias for a class, given the aliases already in use.
 *
 * Initials of the class name's word boundaries, so GeometricElement3d becomes `ge`, falling back
 * to a numeric suffix. Aliases are only ever generated, never parsed back, so uniqueness is the
 * only property that matters.
 */
export function suggestAlias(className: string, taken: Iterable<string> = []): string {
  const used = new Set([...taken].map((a) => a.toLowerCase()));
  const initials = (className.match(/[A-Z]|^[a-z]/g) ?? ["t"]).join("").toLowerCase();

  if (!used.has(initials))
    return initials;
  for (let n = 2; ; n++) {
    const candidate = `${initials}${n}`;
    if (!used.has(candidate))
      return candidate;
  }
}

/**
 * The ECSql a selection describes.
 *
 * Emitted as text for the user to edit, never held as hidden state: the panel is there to save
 * typing, not to become a query builder there is no way out of.
 */
export function toEcsql(selection: QuerySelection): string {
  if (selection.classes.length === 0)
    throw new Error("Select at least one class to build a query.");

  const [primary, ...joined] = selection.classes;
  const byAlias = new Map(selection.classes.map((c) => [c.alias, c]));

  const selectList = selection.properties.length === 0
    ? "*"
    : selection.properties
      .map((p) => `${quoteIdentifier(p.alias)}.${quoteIdentifier(p.property)}`)
      .join(", ");

  const source = (c: SelectedClass): string =>
    `${c.polymorphic ? "" : "ONLY "}${quoteClassName(c.fullName)} ${quoteIdentifier(c.alias)}`;

  const lines = [`SELECT ${selectList}`, `FROM ${source(primary)}`];

  for (const join of selection.joins) {
    const to = byAlias.get(join.toAlias);
    if (!to)
      throw new Error(`Join refers to an alias that is not selected: ${join.toAlias}`);
    lines.push(
      `  JOIN ${source(to)} ON ${quoteIdentifier(join.fromAlias)}.${quoteIdentifier(join.navigationProperty)}.Id`
      + ` = ${quoteIdentifier(join.toAlias)}.ECInstanceId`,
    );
  }

  // A class selected but never joined would otherwise become a silent cross product.
  const reached = new Set([primary.alias, ...selection.joins.map((j) => j.toAlias)]);
  const unreached = joined.filter((c) => !reached.has(c.alias));
  if (unreached.length > 0)
    throw new Error(
      `No join was given for: ${unreached.map((c) => c.fullName).join(", ")}. `
      + "Add a join, or remove the class.",
    );

  if (selection.limit !== undefined)
    lines.push(`LIMIT ${selection.limit}`);

  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------------------------

/** The part of a query reader this needs, so a backend iModel can drive it in tests. */
export interface SchemaQueryable {
  createQueryReader(ecsql: string): AsyncIterable<{ toArray(): unknown[] }>;
}

const CLASS_SQL = `
  SELECT s.Name, s.Alias, s.Description, c.ECInstanceId, c.Name, c.Type, c.Modifier, c.Description
  FROM meta.ECClassDef c
    JOIN meta.ECSchemaDef s ON c.Schema.Id = s.ECInstanceId
  ORDER BY s.Name, c.Name`;

/**
 * Properties gathered through each class's whole ancestry, carrying the class that declares each
 * one so the tree can show where it came from. The KindOfQuantity join is outer because most
 * properties have none.
 */
const PROPERTY_SQL = `
  SELECT s.Name, c.Name, p.Name, p.Description, p.Kind, p.PrimitiveType,
         ds.Name, dc.Name, ns.Name, nc.Name, koq.PersistenceUnit
  FROM meta.ECPropertyDef p
    JOIN meta.ClassHasAllBaseClasses ancestry ON p.Class.Id = ancestry.TargetECInstanceId
    JOIN meta.ECClassDef c ON ancestry.SourceECInstanceId = c.ECInstanceId
    JOIN meta.ECSchemaDef s ON c.Schema.Id = s.ECInstanceId
    JOIN meta.ECClassDef dc ON p.Class.Id = dc.ECInstanceId
    JOIN meta.ECSchemaDef ds ON dc.Schema.Id = ds.ECInstanceId
    LEFT JOIN meta.ECClassDef nc ON p.NavigationRelationshipClass.Id = nc.ECInstanceId
    LEFT JOIN meta.ECSchemaDef ns ON nc.Schema.Id = ns.ECInstanceId
    LEFT JOIN meta.KindOfQuantityDef koq ON p.KindOfQuantity.Id = koq.ECInstanceId
  ORDER BY s.Name, c.Name, p.Name`;

const MIXIN_SQL = `
  SELECT ca.Class.Id
  FROM meta.ClassCustomAttribute ca
    JOIN meta.ECClassDef cac ON ca.CustomAttributeClass.Id = cac.ECInstanceId
  WHERE cac.Name = 'IsMixin'`;

const BASE_CLASS_SQL = `
  SELECT s.Name, c.Name, bs.Name, bc.Name
  FROM meta.ClassHasBaseClasses r
    JOIN meta.ECClassDef c ON r.SourceECInstanceId = c.ECInstanceId
    JOIN meta.ECSchemaDef s ON c.Schema.Id = s.ECInstanceId
    JOIN meta.ECClassDef bc ON r.TargetECInstanceId = bc.ECInstanceId
    JOIN meta.ECSchemaDef bs ON bc.Schema.Id = bs.ECInstanceId
  ORDER BY s.Name, c.Name`;

async function readRows<T>(imodel: SchemaQueryable, ecsql: string): Promise<T[]> {
  const rows: T[] = [];
  for await (const row of imodel.createQueryReader(ecsql))
    rows.push(row.toArray() as T);
  return rows;
}

/**
 * Read an enrichment, treating failure as absence.
 *
 * The meta classes these use are not present in every profile version, and a schema explorer
 * that refuses to open because one optional column is missing is worse than one that opens
 * without mixin badges. The caller learns what is missing through `SchemaTree.unavailable`.
 */
async function readOptional<T>(
  imodel: SchemaQueryable,
  ecsql: string,
  enrichment: TreeEnrichment,
  unavailable: TreeEnrichment[],
): Promise<T[] | undefined> {
  try {
    return await readRows<T>(imodel, ecsql);
  } catch {
    unavailable.push(enrichment);
    return undefined;
  }
}

/**
 * Read the whole schema graph.
 *
 * Runs over the ordinary query reader, so it needs nothing from the backend beyond an open
 * iModel and works unchanged against an IModelConnection in a frontend or an IModelDb in a test.
 */
export async function loadSchemaTree(imodel: SchemaQueryable): Promise<SchemaTree> {
  const unavailable: TreeEnrichment[] = [];

  const classes = await readRows<ClassDefRow>(imodel, CLASS_SQL);
  const properties = await readRows<PropertyDefRow>(imodel, PROPERTY_SQL);
  const mixinClassIds = await readOptional<MixinRow>(imodel, MIXIN_SQL, "mixins", unavailable);
  const baseClasses = await readOptional<BaseClassRow>(imodel, BASE_CLASS_SQL, "baseClasses", unavailable);

  return buildSchemaTree({ classes, properties, mixinClassIds, baseClasses, unavailable });
}

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BriefcaseDb } from "@itwin/core-backend";
import {
  buildSchemaTree, findClass, groupByKind, joinPaths, loadSchemaTree, searchClasses,
  suggestAlias, toEcsql, typeLabelOf,
  type BaseClassRow, type ClassDefRow, type MixinRow, type PropertyDefRow, type SchemaTree,
} from "../../../web/src/schema-tree";
import { closeCacheDb } from "../../cache/cache-db";
import { HubMockFixture } from "../hub-mock-fixture";

// ECObjects enum values, spelled out here so a change to the mapping fails a named test rather
// than quietly reshaping the tree.
const ENTITY = 0, RELATIONSHIP = 1, STRUCT = 2, CUSTOM_ATTRIBUTE = 3;
const NONE = 0, ABSTRACT = 1, SEALED = 2;
const PRIMITIVE = 0, NAVIGATION = 4;
const STRING = 0x901, DOUBLE = 0x401;

const classRows: ClassDefRow[] = [
  ["BisCore", "bis", "The BIS core schema", "0x42", "Element", ENTITY, ABSTRACT, "Smallest identifiable building block"],
  ["BisCore", "bis", "The BIS core schema", "0x43", "Model", ENTITY, ABSTRACT, null],
  ["BisCore", "bis", "The BIS core schema", "0x44", "GeometricElement3d", ENTITY, ABSTRACT, null],
  ["BisCore", "bis", "The BIS core schema", "0x50", "ElementRefersToElements", RELATIONSHIP, NONE, null],
  ["BisCore", "bis", "The BIS core schema", "0x60", "IParentElement", ENTITY, ABSTRACT, null],
  ["BisCore", "bis", "The BIS core schema", "0x70", "ElementAlignedBox", STRUCT, NONE, null],
  ["BisCore", "bis", "The BIS core schema", "0x80", "ClassHasHandler", CUSTOM_ATTRIBUTE, NONE, null],
  ["Generic", "generic", null, "0x99", "PhysicalObject", ENTITY, SEALED, null],
];

const propertyRows: PropertyDefRow[] = [
  ["BisCore", "Element", "CodeValue", "The code", PRIMITIVE, STRING, "BisCore", "Element", null, null, null],
  ["BisCore", "Element", "UserLabel", null, PRIMITIVE, STRING, "BisCore", "Element", null, null, null],
  ["BisCore", "Element", "Model", null, NAVIGATION, null, "BisCore", "Element", "BisCore", "Model", null],
  // PhysicalObject declares none of its own beyond the override below; the rest is ancestry.
  ["Generic", "PhysicalObject", "CodeValue", "The code", PRIMITIVE, STRING, "BisCore", "Element", null, null, null],
  ["Generic", "PhysicalObject", "Model", null, NAVIGATION, null, "BisCore", "Element", "BisCore", "Model", null],
  ["Generic", "PhysicalObject", "Height", null, PRIMITIVE, DOUBLE, "Generic", "PhysicalObject", null, null, "u:M"],
  // An override arrives twice -- once for the ancestor's declaration, once for its own.
  ["Generic", "PhysicalObject", "UserLabel", null, PRIMITIVE, STRING, "BisCore", "Element", null, null, null],
  ["Generic", "PhysicalObject", "UserLabel", null, PRIMITIVE, STRING, "Generic", "PhysicalObject", null, null, null],
];

const mixinRows: MixinRow[] = [["0x60"]];

const baseClassRows: BaseClassRow[] = [
  ["BisCore", "GeometricElement3d", "BisCore", "Element"],
  ["Generic", "PhysicalObject", "BisCore", "GeometricElement3d"],
];

const tree = buildSchemaTree({
  classes: classRows,
  properties: propertyRows,
  mixinClassIds: mixinRows,
  baseClasses: baseClassRows,
});

const classNode = (fullName: string) => {
  const node = findClass(tree, fullName);
  if (!node)
    throw new Error(`test setup: no ${fullName}`);
  return node;
};

describe("buildSchemaTree", () => {
  it("groups classes under the schema that declares them", () => {
    expect(tree.schemas.map((s) => s.name)).toEqual(["BisCore", "Generic"]);
    expect(tree.schemas[0].alias).toBe("bis");
    expect(tree.schemas[0].description).toBe("The BIS core schema");
    expect(tree.schemas[1].description).toBeUndefined();
  });

  it("reads the class kind from its ECObjects type", () => {
    expect(classNode("BisCore.Element").kind).toBe("entity");
    expect(classNode("BisCore.ElementRefersToElements").kind).toBe("relationship");
    expect(classNode("BisCore.ElementAlignedBox").kind).toBe("struct");
    expect(classNode("BisCore.ClassHasHandler").kind).toBe("customAttribute");
  });

  it("marks a mixin as one even though it is stored as an entity class", () => {
    // A mixin is an EntityClass carrying IsMixin, so only the custom attribute tells them apart.
    expect(classNode("BisCore.IParentElement").kind).toBe("mixin");
    expect(classNode("BisCore.Element").kind).toBe("entity");
  });

  it("reads abstract and sealed from the modifier", () => {
    expect(classNode("BisCore.Element")).toMatchObject({ abstract: true, sealed: false });
    expect(classNode("Generic.PhysicalObject")).toMatchObject({ abstract: false, sealed: true });
    expect(classNode("BisCore.ElementRefersToElements")).toMatchObject({ abstract: false, sealed: false });
  });

  it("records immediate base classes", () => {
    expect(classNode("Generic.PhysicalObject").baseClasses).toEqual(["BisCore.GeometricElement3d"]);
    expect(classNode("BisCore.Element").baseClasses).toEqual([]);
  });

  it("lists inherited properties under the inheriting class", () => {
    const properties = classNode("Generic.PhysicalObject").properties.map((p) => p.name);
    expect(properties).toEqual(["CodeValue", "Height", "Model", "UserLabel"]);
  });

  it("says which class declares each property", () => {
    const properties = classNode("Generic.PhysicalObject").properties;
    const codeValue = properties.find((p) => p.name === "CodeValue");
    expect(codeValue).toMatchObject({ declaringClass: "BisCore.Element", inherited: true });

    const height = properties.find((p) => p.name === "Height");
    expect(height).toMatchObject({ declaringClass: "Generic.PhysicalObject", inherited: false });
  });

  it("lets a class's own declaration win over the one it overrides", () => {
    const userLabel = classNode("Generic.PhysicalObject").properties.filter((p) => p.name === "UserLabel");
    expect(userLabel).toHaveLength(1);
    expect(userLabel[0]).toMatchObject({ declaringClass: "Generic.PhysicalObject", inherited: false });
  });

  it("carries the navigation target and the persistence unit", () => {
    const properties = classNode("BisCore.Element").properties;
    expect(properties.find((p) => p.name === "Model")?.navigationTarget).toBe("BisCore.Model");

    const height = classNode("Generic.PhysicalObject").properties.find((p) => p.name === "Height");
    expect(height?.persistenceUnit).toBe("u:M");
    expect(properties.find((p) => p.name === "CodeValue")?.persistenceUnit).toBeUndefined();
  });

  it("works without the optional enrichments, reporting what was missing", () => {
    const bare = buildSchemaTree({
      classes: classRows,
      properties: propertyRows,
      unavailable: ["mixins", "baseClasses"],
    });
    expect(bare.unavailable).toEqual(["mixins", "baseClasses"]);
    // Without the mixin query that class is simply what it is stored as.
    expect(findClass(bare, "BisCore.IParentElement")?.kind).toBe("entity");
    expect(findClass(bare, "Generic.PhysicalObject")?.baseClasses).toEqual([]);
    expect(findClass(bare, "Generic.PhysicalObject")?.properties.length).toBe(4);
  });

  it("does not invent a kind for a class type it does not know", () => {
    const odd = buildSchemaTree({
      classes: [["X", "x", null, "0x1", "Odd", 99, NONE, null]],
      properties: [],
    });
    expect(findClass(odd, "X.Odd")?.kind).toBe("entity");
  });
});

describe("typeLabelOf", () => {
  it("names a primitive by its own type", () => {
    expect(typeLabelOf(PRIMITIVE, STRING)).toBe("string");
    expect(typeLabelOf(PRIMITIVE, DOUBLE)).toBe("double");
    expect(typeLabelOf(PRIMITIVE, 0x601)).toBe("long");
  });

  it("names a navigation property by its kind, not by a primitive type", () => {
    expect(typeLabelOf(NAVIGATION, null)).toBe("navigation");
    // A navigation property reports the primitive type of its id; the kind is the useful label.
    expect(typeLabelOf(NAVIGATION, 0x601)).toBe("navigation");
  });

  it("falls back to the kind, then to unknown", () => {
    expect(typeLabelOf(2, null)).toBe("array");
    expect(typeLabelOf(99, null)).toBe("unknown");
    expect(typeLabelOf(PRIMITIVE, 0xbeef)).toBe("primitive");
  });
});

describe("groupByKind", () => {
  it("groups a schema's classes in display order, leaving empty groups out", () => {
    const groups = groupByKind(tree.schemas[0]);
    expect(groups.map((g) => g.kind)).toEqual(["entity", "mixin", "struct", "customAttribute", "relationship"]);
    expect(groups[0].classes.map((c) => c.name)).toEqual(["Element", "Model", "GeometricElement3d"]);
    expect(groups[0].label).toBe("Entities");
  });

  it("reports only the groups a schema actually has", () => {
    expect(groupByKind(tree.schemas[1]).map((g) => g.kind)).toEqual(["entity"]);
  });
});

describe("findClass", () => {
  it("accepts either ECSql spelling, case-insensitively", () => {
    expect(findClass(tree, "BisCore.Element")?.name).toBe("Element");
    expect(findClass(tree, "BisCore:Element")?.name).toBe("Element");
    expect(findClass(tree, "biscore.element")?.name).toBe("Element");
  });

  it("returns nothing for a class it does not have", () => {
    expect(findClass(tree, "BisCore.NoSuch")).toBeUndefined();
  });
});

describe("searchClasses", () => {
  it("matches on the class name and on either qualified spelling", () => {
    expect(searchClasses(tree, "element").map((m) => m.node.name))
      .toEqual(["Element", "GeometricElement3d", "ElementRefersToElements", "IParentElement", "ElementAlignedBox"]);
    expect(searchClasses(tree, "generic.phys").map((m) => m.node.name)).toEqual(["PhysicalObject"]);
    expect(searchClasses(tree, "bis.model").map((m) => m.node.name)).toEqual(["Model"]);
  });

  it("reports the schema each match came from", () => {
    expect(searchClasses(tree, "PhysicalObject")[0].schema).toBe("Generic");
  });

  it("finds nothing for an empty or blank term", () => {
    expect(searchClasses(tree, "")).toEqual([]);
    expect(searchClasses(tree, "   ")).toEqual([]);
  });

  it("stops at the limit", () => {
    expect(searchClasses(tree, "e", 2)).toHaveLength(2);
  });
});

describe("joinPaths", () => {
  it("finds the navigation property linking two classes", () => {
    const paths = joinPaths(classNode("Generic.PhysicalObject"), classNode("BisCore.Model"));
    expect(paths.map((p) => p.name)).toEqual(["Model"]);
  });

  it("finds nothing between classes with no navigation property between them", () => {
    expect(joinPaths(classNode("BisCore.Model"), classNode("Generic.PhysicalObject"))).toEqual([]);
  });
});

describe("suggestAlias", () => {
  it("uses the initials of the class name", () => {
    expect(suggestAlias("Element")).toBe("e");
    expect(suggestAlias("GeometricElement3d")).toBe("ge");
    expect(suggestAlias("PhysicalObject")).toBe("po");
  });

  it("avoids an alias already in use", () => {
    expect(suggestAlias("Element", ["e"])).toBe("e2");
    expect(suggestAlias("Element", ["e", "e2"])).toBe("e3");
  });

  it("ignores the case an existing alias was written in", () => {
    expect(suggestAlias("Element", ["E"])).toBe("e2");
  });
});

describe("toEcsql", () => {
  const element = { fullName: "BisCore.Element", alias: "e", polymorphic: true };
  const model = { fullName: "BisCore.Model", alias: "m", polymorphic: true };

  it("selects everything from one class by default", () => {
    expect(toEcsql({ classes: [element], properties: [], joins: [] }))
      .toBe("SELECT *\nFROM BisCore.Element e");
  });

  it("builds the select list from the chosen properties", () => {
    const sql = toEcsql({
      classes: [element],
      properties: [{ alias: "e", property: "ECInstanceId" }, { alias: "e", property: "CodeValue" }],
      joins: [],
    });
    expect(sql).toBe("SELECT e.ECInstanceId, e.CodeValue\nFROM BisCore.Element e");
  });

  it("writes ONLY when a class is not polymorphic", () => {
    // The difference between these two is the most consequential choice in an ECSql query.
    const sql = toEcsql({ classes: [{ ...element, polymorphic: false }], properties: [], joins: [] });
    expect(sql).toBe("SELECT *\nFROM ONLY BisCore.Element e");
  });

  it("joins through a navigation property", () => {
    const sql = toEcsql({
      classes: [element, model],
      properties: [{ alias: "e", property: "ECInstanceId" }],
      joins: [{ fromAlias: "e", navigationProperty: "Model", toAlias: "m" }],
    });
    expect(sql).toBe(
      "SELECT e.ECInstanceId\n"
      + "FROM BisCore.Element e\n"
      + "  JOIN BisCore.Model m ON e.Model.Id = m.ECInstanceId",
    );
  });

  it("appends a limit when one is given", () => {
    expect(toEcsql({ classes: [element], properties: [], joins: [], limit: 100 }))
      .toBe("SELECT *\nFROM BisCore.Element e\nLIMIT 100");
  });

  it("refuses a selected class that nothing joins to", () => {
    // Emitting this would be a silent cross product over two full classes.
    expect(() => toEcsql({ classes: [element, model], properties: [], joins: [] }))
      .toThrow(/No join was given for: BisCore.Model/);
  });

  it("refuses a join naming an alias that is not selected", () => {
    expect(() => toEcsql({
      classes: [element],
      properties: [],
      joins: [{ fromAlias: "e", navigationProperty: "Model", toAlias: "m" }],
    })).toThrow(/alias that is not selected: m/);
  });

  it("refuses to build a query with no class", () => {
    expect(() => toEcsql({ classes: [], properties: [], joins: [] })).toThrow(/at least one class/);
  });

  it("brackets identifiers that are not plain words", () => {
    const sql = toEcsql({
      classes: [{ fullName: "My Schema.Odd Class", alias: "o", polymorphic: true }],
      properties: [{ alias: "o", property: "Odd Property" }],
      joins: [],
    });
    expect(sql).toBe("SELECT o.[Odd Property]\nFROM [My Schema].[Odd Class] o");
  });

  it("accepts the colon spelling of a class name and normalizes it", () => {
    expect(toEcsql({
      classes: [{ fullName: "BisCore:Element", alias: "e", polymorphic: true }],
      properties: [],
      joins: [],
    })).toBe("SELECT *\nFROM BisCore.Element e");
  });
});

describe("loadSchemaTree against a real iModel", () => {
  const fixture = new HubMockFixture();
  let loaded: SchemaTree;

  beforeAll(async () => {
    await fixture.startup("schema-tree");
    const briefcase = await fixture.createBriefcase("schemas");
    const db = await BriefcaseDb.open({ fileName: briefcase.fileName, readonly: true });
    try {
      // A backend iModel drives the same createQueryReader the frontend uses.
      loaded = await loadSchemaTree(db);
    } finally {
      db.close();
    }
  });

  afterAll(async () => {
    closeCacheDb();
    await fixture.shutdown();
  });

  it("reads every schema in the file with its alias", () => {
    expect(loaded.schemas.length).toBeGreaterThan(1);
    expect(loaded.schemas.find((s) => s.name === "BisCore")?.alias).toBe("bis");
  });

  // This is what pins the ECObjects enum values the module maps: nothing else here can.
  it("classifies BisCore's classes by kind", () => {
    expect(findClass(loaded, "BisCore.Element")?.kind).toBe("entity");
    expect(findClass(loaded, "BisCore.ElementRefersToElements")?.kind).toBe("relationship");
    expect(findClass(loaded, "BisCore.Element")?.abstract).toBe(true);
  });

  it("reads inherited properties and where they were declared", () => {
    const physicalObject = findClass(loaded, "Generic.PhysicalObject");
    const codeValue = physicalObject?.properties.find((p) => p.name === "CodeValue");
    expect(codeValue).toBeDefined();
    expect(codeValue?.declaringClass).toBe("BisCore.Element");
    expect(codeValue?.inherited).toBe(true);
    expect(codeValue?.typeLabel).toBe("string");
  });

  it("reads the navigation target of a navigation property", () => {
    const model = findClass(loaded, "BisCore.Element")?.properties.find((p) => p.name === "Model");
    expect(model?.typeLabel).toBe("navigation");
    expect(model?.navigationTarget).toBe("BisCore.Model");
  });

  it("produces a query that the iModel will actually run", async () => {
    const element = findClass(loaded, "BisCore.Element");
    expect(element).toBeDefined();
    const sql = toEcsql({
      classes: [{ fullName: element!.fullName, alias: "e", polymorphic: true }],
      properties: [{ alias: "e", property: "ECInstanceId" }, { alias: "e", property: "CodeValue" }],
      joins: [],
      limit: 1,
    });

    const db = await BriefcaseDb.open({
      fileName: (await fixture.createBriefcase("emitted")).fileName,
      readonly: true,
    });
    try {
      // Round trip: the emitter's output has to parse and run, not merely look right.
      for await (const _row of db.createQueryReader(sql))
        break;
    } finally {
      db.close();
    }
  });

  it("names any enrichment the file could not supply rather than failing", () => {
    for (const missing of loaded.unavailable)
      expect(["mixins", "baseClasses", "units"]).toContain(missing);
  });
});

import { describe, expect, it } from "vitest";
import { scanSource } from "../check-dynamic-delete";

const scan = (src: string) => scanSource("probe.ts", src);

describe("dynamic delete gate", () => {
  it("flags a computed delete", () => {
    expect(scan("delete obj[key];")).toHaveLength(1);
  });

  it("flags the optional-chained computed form", () => {
    expect(scan("delete obj?.[key];")).toHaveLength(1);
  });

  it("flags a computed delete wrapped in a type assertion", () => {
    // tsc rejects the unary form here (TS2703), but scripts/ has no tsc lane,
    // so the gate itself must see through the assertion.
    expect(scan("delete (obj[key] as unknown);")).toHaveLength(1);
  });

  it("flags Reflect.deleteProperty(obj, key)", () => {
    expect(scan("Reflect.deleteProperty(obj, key);")).toHaveLength(1);
  });

  it("flags the computed-literal Reflect form", () => {
    // `Reflect["deleteProperty"]` is legal TypeScript and Biome-invisible.
    expect(scan('Reflect["deleteProperty"](obj, key);')).toHaveLength(1);
  });

  it("flags a parenthesized Reflect callee", () => {
    expect(scan("(Reflect.deleteProperty)(obj, key);")).toHaveLength(1);
  });

  it("flags a template-computed delete", () => {
    // Built from a template so Biome's noTemplateCurlyInString does not read
    // the fixture as a string that wanted to be a template itself.
    const src = `delete obj[\`k\${n}\`];`;
    expect(scan(src)).toHaveLength(1);
  });

  it("allows static deletes", () => {
    expect(scan("delete obj.name;")).toHaveLength(0);
    expect(scan('delete obj["static"];')).toHaveLength(0);
  });

  it("allows a Reflect delete of a literal key", () => {
    expect(scan('Reflect.deleteProperty(obj, "static");')).toHaveLength(0);
  });

  it("ignores methods that merely share the name", () => {
    expect(scan("other.deleteProperty(obj, key);")).toHaveLength(0);
  });
});

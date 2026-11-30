import { describe, expect, it } from "vitest";
import { scanSource } from "../lib/conditional-test-skips";

const scan = (src: string) => scanSource("probe.test.ts", src);

describe("conditional test skip scanner", () => {
  it("flags the plain dot form", () => {
    const v = scan('import { it } from "vitest";\nit.skipIf(!ok)("x", () => {});');
    expect(v).toHaveLength(1);
    expect(v[0]!.snippet).toContain("it.skipIf");
  });

  it("flags the computed-member form", () => {
    // `it["skipIf"]` skipped Biome and the old scanner alike.
    const v = scan('import { it } from "vitest";\nit["skipIf"](!ok)("x", () => {});');
    expect(v).toHaveLength(1);
  });

  it("flags a conditional modifier reached through an aliased import", () => {
    // `import { it as t }` used to hide the root from the identifier check.
    const v = scan('import { it as t } from "vitest";\nt.skipIf(!ok)("x", () => {});');
    expect(v).toHaveLength(1);
  });

  it("flags a describe alias through the .each form", () => {
    const v = scan('import { describe as d } from "vitest";\nd.each([1]).runIf(ok)("x", () => {});');
    expect(v).toHaveLength(1);
  });

  it("ignores modifiers on objects that are not test roots", () => {
    const v = scan(
      'import { it } from "vitest";\nconst foo = { skipIf: () => {} };\nfoo.skipIf(true)("x", () => {});\nit("fine", () => {});',
    );
    expect(v).toHaveLength(0);
  });
});

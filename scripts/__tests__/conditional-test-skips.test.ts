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

  it("flags a namespace import", () => {
    // `import * as vt from "vitest"; vt.it.skipIf(...)` rooted the chain at
    // `vt`, which was not in the root set, so both Biome and this gate passed.
    const v = scan('import * as vt from "vitest";\nvt.it.skipIf(!ok)("x", () => {});');
    expect(v).toHaveLength(1);
    expect(v[0]!.snippet).toContain("vt.it.skipIf");
  });

  it("flags a variable alias of a test root", () => {
    const v = scan('import { it } from "vitest";\nconst t = it;\nt.skipIf(!ok)("x", () => {});');
    expect(v).toHaveLength(1);
  });

  it("flags a member alias of a namespace test root", () => {
    const v = scan('import * as vt from "vitest";\nconst t = vt.it;\nt.skipIf(!ok)("x", () => {});');
    expect(v).toHaveLength(1);
  });

  it("flags a bun:test namespace import", () => {
    // The L2 suite imports from "bun:test"; narrowing namespace recognition to
    // vitest alone left conditional skips there undetectable by this gate.
    const v = scan('import * as bt from "bun:test";\nbt.test.skipIf(!ok)("x", () => {});');
    expect(v).toHaveLength(1);
  });

  it("does not treat another module's namespace import as a test namespace", () => {
    // The namespace registration ignored the import source, so an ordinary
    // `utils.test.skipIf(...)` member chain was flagged and blocked commits.
    const v = scan('import * as utils from "./utils";\nutils.test.skipIf(true)("x", () => {});');
    expect(v).toHaveLength(0);
  });

  it("does not flag a namespace member that is not a test root", () => {
    const v = scan('import * as vt from "vitest";\nvt.expect.skipIf(true)("x");');
    expect(v).toHaveLength(0);
  });

  it("ignores modifiers on objects that are not test roots", () => {
    const v = scan(
      'import { it } from "vitest";\nconst foo = { skipIf: () => {} };\nfoo.skipIf(true)("x", () => {});\nit("fine", () => {});',
    );
    expect(v).toHaveLength(0);
  });

  it("flags a modifier destructured off a test root", () => {
    // `const { skipIf } = it; skipIf(true)(...)` is a legal vitest call and
    // Biome does not cover it either — the exact form this gate exists for.
    const v = scan('import { it } from "vitest";\nconst { skipIf } = it;\nskipIf(!ok)("x", () => {});');
    expect(v).toHaveLength(1);
    expect(v[0]!.snippet).toContain("skipIf");
  });

  it("flags a destructured modifier through a namespace member and a rename", () => {
    const v = scan('import * as vt from "vitest";\nconst { runIf: run } = vt.test;\nrun(ok)("x", () => {});');
    expect(v).toHaveLength(1);
  });

  it("does not flag a destructured property of a non-test object", () => {
    const v = scan('const { skipIf } = { skipIf: () => {} };\nskipIf(true)("x", () => {});');
    expect(v).toHaveLength(0);
  });
});

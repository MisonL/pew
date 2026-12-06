import { describe, expect, it } from "vitest";
import { parsePushRefs, rangesFromPushRefs } from "../lib/push-refs";

const LOCAL = "1".repeat(40);
const REMOTE = "2".repeat(40);
const ZERO = "0".repeat(40);

describe("pre-push ref parsing", () => {
  it("parses the four-field ref lines git provides", () => {
    const refs = parsePushRefs(`refs/heads/a ${LOCAL} refs/heads/a ${REMOTE}\n`);
    expect(refs).toHaveLength(1);
    expect(refs[0]).toEqual({ localRef: "refs/heads/a", localSha: LOCAL, remoteRef: "refs/heads/a", remoteSha: REMOTE });
  });

  it("skips blank and malformed lines", () => {
    expect(parsePushRefs("\n\nnot a ref line with extras\nrefs/heads/x 123\n")).toHaveLength(0);
  });
});

describe("gitleaks ranges for a push", () => {
  it("scans exactly remote..local for an ordinary update", () => {
    const refs = parsePushRefs(`refs/heads/a ${LOCAL} refs/heads/a ${REMOTE}`);
    expect(rangesFromPushRefs(refs, "origin/main")).toEqual([`${REMOTE}..${LOCAL}`]);
  });

  it("scans a brand-new ref from the default base", () => {
    const refs = parsePushRefs(`refs/heads/new ${LOCAL} refs/heads/new ${ZERO}`);
    expect(rangesFromPushRefs(refs, "origin/main")).toEqual([`origin/main..${LOCAL}`]);
  });

  it("skips a deletion (all-zero local sha publishes nothing)", () => {
    const refs = parsePushRefs(`(delete) ${ZERO} refs/heads/gone ${REMOTE}`);
    expect(rangesFromPushRefs(refs, "origin/main")).toEqual([]);
  });

  it("falls back to the default base when the remote commit is gone", () => {
    const refs = parsePushRefs(`refs/heads/a ${LOCAL} refs/heads/a ${REMOTE}`);
    expect(rangesFromPushRefs(refs, "origin/main", () => false)).toEqual([`origin/main..${LOCAL}`]);
  });

  it("covers every ref of a push --all", () => {
    const localB = "3".repeat(40);
    const refs = parsePushRefs(
      `refs/heads/a ${LOCAL} refs/heads/a ${REMOTE}\nrefs/heads/b ${localB} refs/heads/b ${ZERO}`,
    );
    expect(rangesFromPushRefs(refs, "origin/main")).toEqual([`${REMOTE}..${LOCAL}`, `origin/main..${localB}`]);
  });
});

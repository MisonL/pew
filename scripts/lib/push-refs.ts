/**
 * Interpreting git's pre-push stdin for the G2 secret scan.
 *
 * git hands the hook one line per pushed ref:
 *   `<local ref> <local sha> <remote ref> <remote sha>`
 * The scanner used to ignore it and scan `@{u}..HEAD` only, so pushing a
 * branch that is not checked out (or `--all`) sent its commits to the remote
 * with no secret scan at all. The ranges here make the scan cover exactly
 * what the push will publish.
 */

/** One `<local ref> <local sha> <remote ref> <remote sha>` line. */
export interface PushRef {
  localRef: string;
  localSha: string;
  remoteRef: string;
  remoteSha: string;
}

const ZERO_SHA = /^0+$/;

export function parsePushRefs(raw: string): PushRef[] {
  const out: PushRef[] = [];
  for (const line of raw.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length !== 4) continue;
    const [localRef, localSha, remoteRef, remoteSha] = parts as [string, string, string, string];
    out.push({ localRef, localSha, remoteRef, remoteSha });
  }
  return out;
}

/**
 * The commit ranges gitleaks should scan for a push.
 *
 * - A deletion (all-zero local sha) publishes nothing new: skip.
 * - A brand-new ref (all-zero remote sha), or a remote commit missing from
 *   the local object store (force-push after a gc), is scanned from the
 *   default base — the same starting point the no-stdin scan uses.
 * - Everything else scans exactly `remote..local`.
 */
export function rangesFromPushRefs(
  refs: PushRef[],
  defaultBase: string,
  rangeExists: (sha: string) => boolean = () => true,
): string[] {
  const ranges: string[] = [];
  for (const ref of refs) {
    if (ZERO_SHA.test(ref.localSha)) continue;
    if (ZERO_SHA.test(ref.remoteSha) || !rangeExists(ref.remoteSha)) {
      ranges.push(`${defaultBase}..${ref.localSha}`);
    } else {
      ranges.push(`${ref.remoteSha}..${ref.localSha}`);
    }
  }
  return ranges;
}

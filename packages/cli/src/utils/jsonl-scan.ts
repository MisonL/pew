import { createReadStream } from "node:fs";

/**
 * Chunk size for JSONL scans. readline's async iterator costs one scheduler
 * tick per line, which dominates cold scans of multi-GB logs; scanning raw
 * chunks and slicing lines by hand removes that per-line cost. A larger
 * chunk also cuts per-chunk promise overhead: measured 1.8 GB/s pure-read at
 * 256 KiB versus 1 GB/s at the 64 KiB default.
 */
const SCAN_CHUNK_BYTES = 256 * 1024;

const NEWLINE = 0x0a;
const CARRIAGE_RETURN = 0x0d;

/**
 * Iterate the lines of a JSONL file as raw buffers, without readline.
 *
 * Behavior mirrors `createInterface({ crlfDelay: Infinity })`: complete lines
 * are delivered with the newline stripped and the trailing CR of a CRLF pair
 * removed, and a trailing unterminated line is delivered at stream end. The
 * caller is expected to pin `end` to a complete-record boundary (see
 * `jsonlCompleteBound`); a raw file tail would hand the parser half a record,
 * which JSON.parse rejects.
 *
 * `fastPath` is an OR-list of byte substrings that must survive to `onLine`.
 * The needles are checked on raw bytes, so a rejected line is never decoded
 * into a string. A needle that only ever appears inside an escaped JSON
 * string body would skip a line the caller wanted; each caller picks needles
 * that name the record types it consumes.
 */
export async function forEachJsonlLine(opts: {
  filePath: string;
  /** Inclusive byte offset of the first line. */
  start: number;
  /** Exclusive byte end, normally a complete-record bound. */
  end: number;
  /** Keep only lines containing at least one of these byte substrings. */
  fastPath?: readonly string[];
  onLine: (line: Buffer) => void;
}): Promise<void> {
  const { filePath, start, end, fastPath, onLine } = opts;
  if (start >= end) return;

  const stream = createReadStream(filePath, {
    highWaterMark: SCAN_CHUNK_BYTES,
    start,
    end: end - 1,
  });
  let carry: Buffer | null = null;
  const deliver = (line: Buffer): void => {
    if (line.length > 0 && fastPath && !fastPath.some((needle) => line.indexOf(needle) !== -1)) return;
    onLine(line);
  };

  try {
    for await (const chunk of stream) {
      let source: Buffer = chunk as Buffer;
      if (carry) {
        source = Buffer.concat([carry, source]);
        carry = null;
      }
      let offset = 0;
      for (;;) {
        const nl = source.indexOf(NEWLINE, offset);
        if (nl === -1) break;
        const lineEnd = nl > offset && source[nl - 1] === CARRIAGE_RETURN ? nl - 1 : nl;
        deliver(source.subarray(offset, lineEnd));
        offset = nl + 1;
      }
      if (offset < source.length) carry = Buffer.from(source.subarray(offset));
    }
  } finally {
    stream.destroy();
  }

  if (carry) deliver(carry);
}

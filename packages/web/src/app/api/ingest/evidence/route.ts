import { validateEvidenceRecord } from "@pew/core";
import { createIngestHandler, resolveIngestUrl } from "@/lib/ingest-handler";

export const POST = createIngestHandler({
  validateRecord: validateEvidenceRecord,
  getWorkerUrl: () => resolveIngestUrl("evidence"),
  entityName: "usage evidence",
  receiptName: "dropped_devices",
  // The rate limit bounds calls per minute, not buffered bodies in flight:
  // without this, a valid key could stack hundreds of 1 MiB requests and
  // push the single-instance heap over (the siblings carry the same bound).
  maxConcurrent: 8,
});

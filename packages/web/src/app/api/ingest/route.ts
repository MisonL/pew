/**
 * POST /api/ingest — receive token usage records from CLI and forward to Worker.
 *
 * Authentication: resolveUser (session, Bearer api_key, or E2E bypass).
 * Body: IngestRecord[] array.
 *
 * Validation and handler logic delegated to createIngestHandler factory.
 */

import { validateIngestRecord } from "@pew/core";
import { createIngestHandler, resolveIngestUrl } from "@/lib/ingest-handler";

export const POST = createIngestHandler({
  validateRecord: validateIngestRecord,
  getWorkerUrl: () => resolveIngestUrl("tokens"),
  entityName: "records",
  receiptName: "dropped_devices",
  // A 1 MB body still costs 1 MB of buffered memory per in-flight request.
  // The 300/min sliding window bounds a minute; this bounds the instant, so a
  // CLI fleet behind one NAT cannot stack hundreds of bodies at once. The
  // layer is per-process; a refused upload is a 503 the client retries.
  maxConcurrent: 8,
});

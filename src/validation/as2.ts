/**
 * Zod helpers for ActivityStreams 2.0 data from remote servers.
 *
 * AS2 lets most properties be null, a single value, or a list, and lets an IRI
 * be written as a string, a Link, or an embedded object. Servers use all of
 * those forms, so one unusual OPTIONAL field must not fail the whole read:
 * these helpers drop it or reduce it to the form the rest of the code expects.
 * Required fields (`id`, `type`, `inbox`, …) stay strict in the schemas.
 */

import { z } from "zod";

/** An optional field where null or a malformed value counts as absent. */
export function lenient<T extends z.ZodType>(schema: T) {
  return schema.optional().catch(undefined);
}

function linkTarget(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return undefined;
  const { href, id, url } = value as Record<string, unknown>;
  return [href, id, url].find((v): v is string => typeof v === "string");
}

/**
 * Reduce an AS2 reference to one IRI. For a list, prefer a plain string, then
 * the web page among the Links (PeerTube lists every video file first).
 */
function firstIri(value: unknown): string | undefined {
  if (!Array.isArray(value)) return linkTarget(value);
  const plain = value.find((v): v is string => typeof v === "string");
  if (plain) return plain;
  const page = value.find((v) => (v as { mediaType?: unknown } | null)?.mediaType === "text/html");
  return linkTarget(page) ?? value.map(linkTarget).find((v) => v !== undefined);
}

/** An optional IRI in any AS2 form, normalized to a string. */
export const as2Iri = lenient(z.preprocess(firstIri, z.string()));

/** An optional icon/image, given as one Image or a list of sizes. */
export const as2Image = lenient(
  z.preprocess(
    (v) => (Array.isArray(v) ? v[0] : v),
    z.object({ type: z.string(), url: z.preprocess(firstIri, z.string()) }),
  ),
);

/** JSON-LD context. Kept only for pass-through; nothing here interprets it. */
export const as2Context = lenient(
  z.union([z.string(), z.array(z.union([z.string(), z.looseObject({})]))]),
);

/** A reference to a collection: its URL, or the collection embedded inline. */
export const as2CollectionRef = lenient(z.union([z.string(), z.looseObject({})]));

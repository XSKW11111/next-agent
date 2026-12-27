import { z } from "zod";
import type { Runtime, Observation } from "./extension";

export const documentId = z.enum(["A", "B", "C"]);
const documentsById = {
  A: "A §1. Pilot Atlas delivered in 12 days, cost $420 and required two reviewers.",
  B: "B §1. Pilot Birch delivered in 17 days, cost $370 and required three reviewers.",
  C: "C §1. Pilot Cedar delivered in 9 days, cost $510 and required one reviewer.",
};

export function parseArguments(input: string): unknown {
  try {
    return JSON.parse(input);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export function readDocument(document: z.infer<typeof documentId>): Observation {
  return { text: documentsById[document], evidenceRefs: [document + "#1"] };
}

export const documents: Pick<Runtime, "instructions" | "tools" | "read"> = {
  instructions:
    "Use read_document for the synthetic pilot records A, B, C. Cite their section numbers. Do not invent findings.",
  tools: [
    {
      name: "read_document",
      description: "Read a synthetic pilot record and its section reference.",
      parameters: z.toJSONSchema(z.strictObject({ document: documentId })),
    },
  ],
  async read({ call, lease }) {
    const input = z.strictObject({ document: documentId }).safeParse(parseArguments(call.arguments));
    // Children can read only inside their assignment transaction.
    if (lease.session_id !== lease.root_id || call.name !== "read_document" || !input.success)
      return { text: "Invalid document request", evidenceRefs: [] };
    const observation = readDocument(input.data.document);
    return {
      ...observation,
      text: JSON.stringify({ record: observation.text, evidence: [call.id] }),
    };
  },
};

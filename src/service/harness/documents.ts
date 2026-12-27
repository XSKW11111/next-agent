import { z } from "zod";
import type { Runtime, Observation } from "./extension";

export const documentId = z.enum(["A", "B", "C"]);
const documentsById = {
  A: { name: "Atlas", days: 12, price: 420, reviewers: "two reviewers" },
  B: { name: "Birch", days: 17, price: 370, reviewers: "three reviewers" },
  C: { name: "Cedar", days: 9, price: 510, reviewers: "one reviewer" },
};

export function sourceFacts(references: ReadonlySet<string>) {
  return documentId.options.filter((id) => references.has(id + "#1")).map((id) => readDocument(id).text);
}

export function comparisonOrder(references: ReadonlySet<string>) {
  const ids = documentId.options.filter((id) => references.has(id + "#1"));
  if (ids.length < 2) return [];
  const order = (field: "days" | "price") =>
    [...ids].sort((a, b) => documentsById[a][field] - documentsById[b][field]).join(", ");
  return [
    "Verified source order for the comparison. Fastest to slowest: " + order("days") +
      ". Lowest to highest cost: " + order("price") + ". Use these orders for any comparison.",
  ];
}

export function parseArguments(input: string): unknown {
  try {
    return JSON.parse(input);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export function readDocument(document: z.infer<typeof documentId>): Observation {
  const record = documentsById[document];
  return {
    text: document + " §1. Pilot " + record.name + " delivered in " + record.days +
      " days, cost $" + record.price + " and required " + record.reviewers + ".",
    evidenceRefs: [document + "#1"],
  };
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

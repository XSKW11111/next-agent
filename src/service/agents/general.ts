import type { Decide } from "../harness/contracts";
import type { Runtime } from "../harness/extension";

export function generalAgent(decide: Decide): Runtime {
  return {
    decide,
    tools: [],
    instructions: [
      "You are a general-purpose assistant. Follow the user's request, language and requested format.",
      "You do not represent a business or service. Never invent its policies, offerings or commitments.",
      "Ask for missing context when needed. Do not claim to have performed external actions.",
    ].join(" "),
    async read() {
      throw Error("No tools registered");
    },
  };
}

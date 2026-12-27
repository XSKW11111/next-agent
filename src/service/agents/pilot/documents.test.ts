import { expect, it } from "vitest";
import { runSchema } from "./state";
import { comparisonSummary } from "./documents";

it.each([
  "Pilot C took 9 days, cost $510 million and used a single reviewer.",
  "Pilot A was cancelled, while the shipping project took 12 days, cost $420 and needed two reviewers.",
  "Pilot A took 12 days, cost $420 and needed 1.2 reviewers.",
  "Pilot C took 9 days, cost $510 and needed 1.2 reviewers.",
  "Pilot C took over 9 days, cost $510 and needed one reviewer.",
  "Pilot A took 12 days, cost at least $420 and needed two reviewers.",
  "Pilot C took 9 days, cost $510 per day and needed one reviewer.",
  "Pilot A took 12 days, cost $420 and needed roughly two reviewers.",
  "Pilot A took 12 days, cost $420 and the separate project had two reviewers.",
])("does not cite a qualified, misattributed or nonmatching measurement: %s", (answer) => {
  const state = runSchema.parse({
    previousComparison: true, previousCitations: ["A#1", "C#1"], history: [{ role: "user", content: "What was discussed?" }],
  });
  expect(comparisonSummary(state, answer)).toBe(answer);
  state.history = [{ role: "user", content: "Please recap the results." }];
  expect(comparisonSummary(state, answer)).toBe(
    "A §1. Pilot Atlas delivered in 12 days, cost $420 and required two reviewers. C §1. Pilot Cedar delivered in 9 days, cost $510 and required one reviewer.",
  );
});

it.each(["Summarize in one paragraph.", "Please summarize the results", "Give me a short summary", "Recap that."])(
  "renders all and only verified sources for an ordinary summary request: %s", (content) => {
    const state = runSchema.parse({
      previousComparison: true, previousCitations: ["C#1", "A#1"], history: [{ role: "user", content }],
    });
    expect(comparisonSummary(state, "Draft")).toBe(
      "A §1. Pilot Atlas delivered in 12 days, cost $420 and required two reviewers. C §1. Pilot Cedar delivered in 9 days, cost $510 and required one reviewer.",
    );
  },
);

it.each([
  "Summarize the comparison and open a handoff", "Summarize only A", "Summarize our contract",
  "Give me a summary in French", "Summarize in a table", "Summarize in two paragraphs", "How much was shipping?",
])("leaves mixed, unrelated or format-specific requests to the model: %s", (content) => {
  const state = runSchema.parse({
    previousComparison: true, previousCitations: ["C#1", "A#1"], history: [{ role: "user", content }],
  });
  expect(comparisonSummary(state, "Draft")).toBe("Draft");
});

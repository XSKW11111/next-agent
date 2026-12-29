import type { Pool, PoolClient } from "pg";
import type { Decide, ModelMessage, ModelTool, ModelToolCall, Operation } from "./contracts";
import type { PlanningPolicy } from "./plan";
import type { HistoryPolicy } from "./context";
import type { RunState } from "./state";
import type { Effect, Lease } from "./store";

export type Observation = {
  text: string;
  evidenceRefs: string[];
  preview?: string;
  parkFor?: string;
};

export type Extension = {
  allowContext?(db: PoolClient, lease: Lease, state: RunState): Promise<boolean>;
  planning?: PlanningPolicy;
  history?: HistoryPolicy;
  sweep?(pool: Pool): Promise<void>;
  isReceipt?(runtimeContent: string): boolean;
  prepare(
    db: PoolClient,
    lease: Lease,
    state: RunState,
  ): Promise<{
    tools: readonly ModelTool[];
    instructions: string;
    answerOnly?: boolean;
    explainUnavailable?(call: ModelToolCall): string | undefined;
  }>;
  intercept(db: PoolClient, lease: Lease, state: RunState, operation: Operation): Promise<Observation | undefined>;
  consume(db: PoolClient, lease: Lease, state: RunState, payload: unknown): Promise<ModelMessage | undefined>;
  finish(db: PoolClient, lease: Lease, state: RunState, effect: Effect): Promise<Effect>;
};

export type Runtime = {
  decide: Decide;
  instructions: string;
  tools: readonly ModelTool[];
  read(input: {
    call: ModelToolCall;
    operationId: string;
    lease: Lease;
    signal: AbortSignal;
  }): Promise<Observation>;
  extension?: Extension;
  contextTokens?: number;
  limits?: {
    steps: number;
    tools: number;
    revisions: number;
    retries: number;
    durationMs: number;
    spend: number;
    reservation: number;
  };
};

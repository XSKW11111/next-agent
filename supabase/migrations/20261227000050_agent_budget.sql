-- Descendants spend from their originating main turn, including when a
-- reusable session receives work from a different turn later.
alter table agent_turns
  add column budget_turn_id uuid references agent_turns(id),
  add column budget jsonb,
  add column prepaid boolean not null default false,
  add constraint agent_budget_owner check (budget_turn_id is null or budget is null);

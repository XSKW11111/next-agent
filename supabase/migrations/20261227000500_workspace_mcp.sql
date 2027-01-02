-- Local operator bindings are immutable. A changed configuration cannot
-- silently give old turns a new destination or restore a revoked grant.
create table agent_workspace_bindings (
  root_id uuid primary key references agent_sessions(id),
  binding text not null,
  tools text[] not null,
  delegable text[] not null,
  revoked_at timestamptz
);
create table agent_workspace_assignments (
  request_id uuid primary key references agent_requests(request_id),
  root_id uuid not null references agent_workspace_bindings(root_id),
  scope text not null,
  tools text[] not null
);
create table agent_workspace_intents (
  operation_id uuid primary key,
  turn_id uuid not null references agent_turns(id),
  root_id uuid not null references agent_workspace_bindings(root_id),
  binding text not null,
  tool text not null,
  target text,
  expected_revision text,
  argument_digest text not null,
  epoch integer not null,
  outcome text,
  revision text
);
alter table agent_workspace_bindings enable row level security;
alter table agent_workspace_assignments enable row level security;
alter table agent_workspace_intents enable row level security;

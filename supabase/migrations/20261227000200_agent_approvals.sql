alter table agent_events drop constraint agent_events_kind_check;
alter table agent_events add constraint agent_events_kind_check
  check(kind in ('input','progress','completed','failed','approval','dispatch','resolution'));

-- The driver's operation ID is also the LangGraph thread and synthetic effect key.
create table agent_approvals (
  operation_id uuid primary key,
  session_id uuid not null,
  turn_id uuid not null,
  goal_version integer not null,
  input_seq integer not null,
  details jsonb not null,
  expires_at timestamptz not null,
  checkpoint jsonb not null,
  phase text not null check(phase in ('pending','dispatched','confirmed','declined','expired','revoked','unresolved')),
  foreign key(session_id,turn_id) references agent_turns(session_id,id)
);
create index agent_review_queue on agent_approvals(expires_at) where phase in ('pending','dispatched');

-- Local effect simulator. There is no payment connector or live support endpoint.
create table agent_synthetic_receipts (
  operation_id uuid primary key references agent_approvals(operation_id),
  details jsonb not null
);

alter table agent_approvals enable row level security;
alter table agent_synthetic_receipts enable row level security;

-- The root row serializes family transitions. Database access belongs to the
-- API and worker only. No browser role can manipulate jobs or model state.
create table agent_sessions (
  id uuid primary key,
  root_id uuid not null references agent_sessions(id),
  owner_hash text not null check (owner_hash ~ '^[0-9a-f]{64}$'),
  closed boolean not null default false,
  event_seq integer not null default 0
);
create index agent_family on agent_sessions(root_id);

-- Each active row is itself the unique continuation job for its session.
create table agent_turns (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references agent_sessions(id),
  position bigint generated always as identity,
  status text not null check(status in ('queued','ready','running','waiting','done','cancelled')),
  state jsonb not null default '{}',
  input_seq integer not null default 0,
  cursor_seq integer not null default 0 check(cursor_seq between 0 and input_seq),
  goal_version integer not null default 1,
  waiting_for text,
  epoch integer not null default 0,
  version integer not null default 0,
  lease_until timestamptz,
  scheduled_at timestamptz not null default clock_timestamp(),
  unique(session_id,id),
  check ((status='running') = (lease_until is not null)),
  check ((status='waiting') = (waiting_for is not null))
);
create unique index agent_active on agent_turns(session_id) where status in ('running','ready','waiting');
create index agent_schedule on agent_turns(scheduled_at) where status in ('ready','running');
create index agent_fifo on agent_turns(session_id,position);

create table agent_inbox (
  session_id uuid not null,
  turn_id uuid not null,
  seq integer not null,
  request_id text not null,
  payload jsonb not null,
  primary key(session_id,request_id),
  unique(turn_id,seq),
  foreign key(session_id,turn_id) references agent_turns(session_id,id)
);

create table agent_events (
  session_id uuid not null,
  turn_id uuid not null,
  seq integer not null,
  kind text not null check(kind in ('input','progress','completed','failed')),
  text text not null,
  primary key(session_id,seq),
  foreign key(session_id,turn_id) references agent_turns(session_id,id)
);
create unique index agent_terminal on agent_events(turn_id) where kind in ('completed','failed');

alter table agent_sessions enable row level security;
alter table agent_turns enable row level security;
alter table agent_inbox enable row level security;
alter table agent_events enable row level security;

-- A reusable session is a capability scoped to one root and document.
-- A request is a one-shot return address. Its operation ID survives retries.
create table agent_children (
  child_id uuid primary key references agent_sessions(id),
  root_id uuid not null references agent_sessions(id),
  purpose text not null,
  document text not null check (document in ('A','B','C')),
  idle_since timestamptz,
  expires_at timestamptz,
  expired_at timestamptz,
  check (child_id <> root_id),
  check ((idle_since is null) = (expires_at is null))
);
create index agent_directory on agent_children(root_id);
create index agent_expiry on agent_children(expires_at) where expired_at is null;
create table agent_requests (
  request_id uuid primary key default gen_random_uuid(),
  operation_id uuid not null unique,
  tool_call_id text not null,
  root_id uuid not null,
  parent_turn uuid not null,
  goal_version integer not null,
  assignment text not null,
  child_id uuid not null references agent_children(child_id),
  child_turn uuid unique not null,
  outcome text check (outcome in ('completed','failed','cancelled')),
  summary text,
  evidence jsonb not null default '[]',
  foreign key(root_id,parent_turn) references agent_turns(session_id,id),
  foreign key(child_id,child_turn) references agent_turns(session_id,id)
);
create index agent_returns on agent_requests(parent_turn,goal_version) where outcome is null;
create index agent_continuity on agent_requests(child_id);
alter table agent_children enable row level security;
alter table agent_requests enable row level security;

-- Admission already owns the root lock. Fence claims in the same commit as
-- steering, even when the worker is offline or has an outstanding provider call.
create function revoke_assignments() returns trigger language plpgsql as $$
begin
  with revoked as (
    update agent_requests set outcome='cancelled',summary='Parent goal superseded or turn closed'
    where parent_turn=new.id and outcome is null
    returning child_turn
  )
  update agent_turns set status='cancelled',lease_until=null,waiting_for=null
  where id in (select child_turn from revoked);

  update agent_children c set idle_since=clock_timestamp(),expires_at=clock_timestamp()
  where c.root_id=new.session_id and c.idle_since is null
    and not exists(select from agent_requests r where r.child_id=c.child_id and r.outcome is null);
  return new;
end
$$;
create trigger agent_revoke after update of goal_version,status on agent_turns
  for each row when (new.goal_version<>old.goal_version or new.status='done')
  execute function revoke_assignments();

create table agent_workspace_files (
  root_id uuid not null references agent_sessions(id) on delete cascade,
  path text collate "C" not null check (length(path) between 1 and 180),
  content text not null check (octet_length(content) <= 16384),
  version integer not null check (version > 0),
  primary key (root_id, path)
);
alter table agent_workspace_files enable row level security;

-- Existing reviewers keep their scope. A general child has no document grant.
alter table agent_children alter column document drop not null;

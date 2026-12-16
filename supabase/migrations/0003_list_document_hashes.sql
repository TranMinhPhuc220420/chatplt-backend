-- Lets the ingest script skip documents whose content has not changed.
create or replace function public.list_document_hashes(p_collection_slug text)
returns table (source_key text, content_hash text)
language sql stable security definer set search_path = public as $$
  select d.source_key, d.content_hash
  from documents d
  join collections col on col.id = d.collection_id
  where col.slug = p_collection_slug
$$;

revoke execute on function public.list_document_hashes(text) from public;
do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke execute on function public.list_document_hashes(text) from %I', r);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public.list_document_hashes(text) to service_role;
  end if;
end $$;

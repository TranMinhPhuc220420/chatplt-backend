-- An empty keep list means the ingest found no content (usually a wrong --content-dir),
-- not "delete everything". Refuse it. `create or replace` keeps the existing grants.
create or replace function public.delete_missing_documents(p_collection_slug text, p_keep text[])
returns int
language plpgsql volatile security definer set search_path = public as $$
declare n int;
begin
  if coalesce(cardinality(p_keep), 0) = 0 then
    raise exception 'delete_missing_documents: p_keep is empty; refusing to delete every document';
  end if;
  delete from documents d
  using collections col
  where col.id = d.collection_id
    and col.slug = p_collection_slug
    and not (d.source_key = any (p_keep));
  get diagnostics n = row_count;
  return n;
end $$;

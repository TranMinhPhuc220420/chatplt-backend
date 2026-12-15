-- RPC functions called by the Worker and the ingest script over Supabase's HTTP API.

create or replace function public.match_chunks(
  query_embedding extensions.vector(768),
  collection_slug text,
  p_locale text,
  match_count int,
  min_score float
) returns table (document_id uuid, title text, url text, heading text, content text, score float)
language sql stable security definer set search_path = public, extensions as $$
  select c.document_id, d.title, d.url, c.heading, c.content,
         1 - (c.embedding <=> query_embedding) as score
  from chunks c
  join documents d on d.id = c.document_id
  join collections col on col.id = c.collection_id
  where col.slug = collection_slug
    and c.locale = p_locale
    and 1 - (c.embedding <=> query_embedding) >= min_score
  order by c.embedding <=> query_embedding
  limit greatest(match_count, 0)
$$;

create or replace function public.hit_rate_limit(p_key text, p_window_start timestamptz, p_limit int)
returns boolean
language plpgsql volatile security definer set search_path = public as $$
declare new_count int;
begin
  insert into rate_limits as r (key, window_start, count)
  values (p_key, p_window_start, 1)
  on conflict (key, window_start) do update set count = r.count + 1
  returning r.count into new_count;

  -- Opportunistic cleanup of old windows (about 1% of calls).
  if random() < 0.01 then
    delete from rate_limits where window_start < now() - interval '2 days';
  end if;

  return new_count <= p_limit;
end $$;

create or replace function public.replace_document_chunks(
  p_collection_slug text,
  p_source_key text,
  p_locale text,
  p_title text,
  p_url text,
  p_content_hash text,
  p_chunks jsonb
) returns uuid
language plpgsql volatile security definer set search_path = public, extensions as $$
declare col_id uuid; doc_id uuid;
begin
  select id into col_id from collections where slug = p_collection_slug;
  if col_id is null then
    raise exception 'unknown collection %', p_collection_slug;
  end if;

  insert into documents as d (collection_id, source_key, locale, title, url, content_hash, updated_at)
  values (col_id, p_source_key, p_locale, p_title, p_url, p_content_hash, now())
  on conflict (collection_id, source_key) do update
    set locale = excluded.locale, title = excluded.title, url = excluded.url,
        content_hash = excluded.content_hash, updated_at = now()
  returning d.id into doc_id;

  delete from chunks where document_id = doc_id;

  insert into chunks (document_id, collection_id, locale, ord, heading, content, embedding)
  select doc_id, col_id, p_locale, (c->>'ord')::int, c->>'heading', c->>'content',
         (c->'embedding')::text::vector
  from jsonb_array_elements(p_chunks) as c;

  return doc_id;
end $$;

create or replace function public.delete_missing_documents(p_collection_slug text, p_keep text[])
returns int
language plpgsql volatile security definer set search_path = public as $$
declare n int;
begin
  delete from documents d
  using collections col
  where col.id = d.collection_id
    and col.slug = p_collection_slug
    and not (d.source_key = any (p_keep));
  get diagnostics n = row_count;
  return n;
end $$;

-- Only the service role (and the owner) may call these. Supabase grants execute on new
-- functions to anon/authenticated by default; the roles do not exist in plain Postgres.
revoke execute on function public.match_chunks(extensions.vector, text, text, int, float) from public;
revoke execute on function public.hit_rate_limit(text, timestamptz, int) from public;
revoke execute on function public.replace_document_chunks(text, text, text, text, text, text, jsonb) from public;
revoke execute on function public.delete_missing_documents(text, text[]) from public;
do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke execute on function public.match_chunks(extensions.vector, text, text, int, float) from %I', r);
      execute format('revoke execute on function public.hit_rate_limit(text, timestamptz, int) from %I', r);
      execute format('revoke execute on function public.replace_document_chunks(text, text, text, text, text, text, jsonb) from %I', r);
      execute format('revoke execute on function public.delete_missing_documents(text, text[]) from %I', r);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public.match_chunks(extensions.vector, text, text, int, float) to service_role;
    grant execute on function public.hit_rate_limit(text, timestamptz, int) to service_role;
    grant execute on function public.replace_document_chunks(text, text, text, text, text, text, jsonb) to service_role;
    grant execute on function public.delete_missing_documents(text, text[]) to service_role;
  end if;
end $$;

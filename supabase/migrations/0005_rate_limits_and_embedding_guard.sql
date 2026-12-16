-- 1. hit_rate_limits: every rate-limit window in one call (one subrequest, one transaction).
-- 2. match_chunks: refuses a query embedded with another model or dimension than the collection.
-- 3. collection_embedding: lets the ingest script check the same before embedding anything.
--
-- hit_rate_limit (singular) stays so a Worker deployed before this migration keeps working;
-- drop it in a later migration.

-- Windows: per IP (10 minutes, UTC day), then global (UTC day). Stops at the first window
-- over its limit, so a refused request is not counted in later windows: a blocked IP never
-- uses up the global allowance. Rows are locked by the upserts until the transaction ends,
-- so concurrent calls cannot both take the last slot.
-- Returns 'ok', or the window that refused: 'ip_10m', 'ip_day' or 'global_day'.
create or replace function public.hit_rate_limits(
  p_ip_hash text,
  p_now timestamptz,
  p_ip_10m_limit int,
  p_ip_day_limit int,
  p_global_day_limit int
) returns text
language plpgsql volatile security definer set search_path = public as $$
declare
  w10  timestamptz := date_bin('10 minutes', p_now, timestamptz '2000-01-01 00:00:00+00');
  wday timestamptz := date_bin('1 day', p_now, timestamptz '2000-01-01 00:00:00+00');
  n int;
begin
  if p_ip_hash is null or p_ip_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'hit_rate_limits: p_ip_hash must be a hex SHA-256';
  end if;

  insert into rate_limits as r (key, window_start, count) values ('ip:' || p_ip_hash || ':10m', w10, 1)
  on conflict (key, window_start) do update set count = r.count + 1
  returning r.count into n;
  if n > p_ip_10m_limit then return 'ip_10m'; end if;

  insert into rate_limits as r (key, window_start, count) values ('ip:' || p_ip_hash || ':day', wday, 1)
  on conflict (key, window_start) do update set count = r.count + 1
  returning r.count into n;
  if n > p_ip_day_limit then return 'ip_day'; end if;

  insert into rate_limits as r (key, window_start, count) values ('global:day', wday, 1)
  on conflict (key, window_start) do update set count = r.count + 1
  returning r.count into n;
  if n > p_global_day_limit then return 'global_day'; end if;

  -- Opportunistic cleanup of old windows (about 1% of calls).
  if random() < 0.01 then
    delete from rate_limits where window_start < p_now - interval '2 days';
  end if;
  return 'ok';
end $$;

-- Function parameters ignore typmods, so vector(768) alone does not reject a vector of
-- another size. Check it, and the model, against the collection row. A null
-- p_embedding_model skips the model check (the call shape of Workers deployed before 0005).
drop function if exists public.match_chunks(extensions.vector, text, text, int, float);
create function public.match_chunks(
  query_embedding extensions.vector(768),
  collection_slug text,
  p_locale text,
  match_count int,
  min_score float,
  p_embedding_model text default null
) returns table (document_id uuid, title text, url text, heading text, content text, score float)
language plpgsql stable security definer set search_path = public, extensions as $$
declare col collections%rowtype;
begin
  select * into col from collections where slug = collection_slug;
  if not found then return; end if;
  if extensions.vector_dims(query_embedding) <> col.embedding_dims then
    raise exception 'match_chunks: query has % dimensions, collection % uses %',
      extensions.vector_dims(query_embedding), collection_slug, col.embedding_dims;
  end if;
  if p_embedding_model is not null and p_embedding_model <> col.embedding_model then
    raise exception 'match_chunks: query embedded with %, collection % uses %',
      p_embedding_model, collection_slug, col.embedding_model;
  end if;

  return query
  select c.document_id, d.title, d.url, c.heading, c.content,
         (1 - (c.embedding <=> query_embedding))::float as score
  from chunks c
  join documents d on d.id = c.document_id
  where c.collection_id = col.id
    and c.locale = p_locale
    and 1 - (c.embedding <=> query_embedding) >= min_score
  order by c.embedding <=> query_embedding
  limit greatest(match_count, 0);
end $$;

create or replace function public.collection_embedding(p_collection_slug text)
returns table (embedding_model text, embedding_dims int)
language sql stable security definer set search_path = public as $$
  select col.embedding_model, col.embedding_dims from collections col where col.slug = p_collection_slug
$$;

-- Only the service role (and the owner) may call these.
revoke execute on function public.hit_rate_limits(text, timestamptz, int, int, int) from public;
revoke execute on function public.match_chunks(extensions.vector, text, text, int, float, text) from public;
revoke execute on function public.collection_embedding(text) from public;
do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke execute on function public.hit_rate_limits(text, timestamptz, int, int, int) from %I', r);
      execute format('revoke execute on function public.match_chunks(extensions.vector, text, text, int, float, text) from %I', r);
      execute format('revoke execute on function public.collection_embedding(text) from %I', r);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public.hit_rate_limits(text, timestamptz, int, int, int) to service_role;
    grant execute on function public.match_chunks(extensions.vector, text, text, int, float, text) to service_role;
    grant execute on function public.collection_embedding(text) to service_role;
  end if;
end $$;

-- 1. One round trip for every rate-limit window (was one RPC per window).
-- p_windows: [{ "key": text, "window_start": timestamptz, "limit": int }, ...], checked in order.
-- Stops at the first window over its limit, so later windows (the global one) are not spent
-- by a caller that is already blocked.
create or replace function public.hit_rate_limits(p_windows jsonb)
returns boolean
language plpgsql volatile security definer set search_path = public as $$
declare w jsonb; new_count int;
begin
  for w in select value from jsonb_array_elements(p_windows) loop
    insert into rate_limits as r (key, window_start, count)
    values (w->>'key', (w->>'window_start')::timestamptz, 1)
    on conflict (key, window_start) do update set count = r.count + 1
    returning r.count into new_count;
    if new_count > (w->>'limit')::int then
      return false;
    end if;
  end loop;

  -- Opportunistic cleanup of old windows (about 1% of calls).
  if random() < 0.01 then
    delete from rate_limits where window_start < now() - interval '2 days';
  end if;
  return true;
end $$;

-- The embedding settings a collection was built with, so ingest can refuse to mix
-- vectors from another model or size into the same index.
create or replace function public.get_collection(p_collection_slug text)
returns table (embedding_model text, embedding_dims int)
language sql stable security definer set search_path = public as $$
  select c.embedding_model, c.embedding_dims from collections c where c.slug = p_collection_slug
$$;

revoke execute on function public.hit_rate_limits(jsonb) from public;
revoke execute on function public.get_collection(text) from public;
do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke execute on function public.hit_rate_limits(jsonb) from %I', r);
      execute format('revoke execute on function public.get_collection(text) from %I', r);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public.hit_rate_limits(jsonb) to service_role;
    grant execute on function public.get_collection(text) to service_role;
  end if;
end $$;

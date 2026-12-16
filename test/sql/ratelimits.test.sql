-- Assertions for migration 0005: hit_rate_limits, the match_chunks guard, collection_embedding.
\set ON_ERROR_STOP on

create or replace function pg_temp.unit(i int, dims int default 768) returns extensions.vector
language sql as $$
  select (('[' || array_to_string(array(select case when g = i then 1 else 0 end from generate_series(1, dims) g), ',') || ']'))::extensions.vector
$$;

create or replace function pg_temp.count_of(k text) returns int
language sql as $$ select coalesce(sum(count), 0)::int from rate_limits where key = k $$;

-- Per-IP 10-minute window: allows up to the limit, then names the window that refused.
do $$
declare
  h text := repeat('a', 64);
  t timestamptz := '2026-12-16T10:17:42Z';
begin
  delete from rate_limits;
  assert hit_rate_limits(h, t, 2, 50, 500) = 'ok', 'call 1';
  assert hit_rate_limits(h, t, 2, 50, 500) = 'ok', 'call 2';
  assert hit_rate_limits(h, t, 2, 50, 500) = 'ip_10m', 'call 3 refused by the 10m window';
  -- Windows are derived in SQL: 10:17:42 falls in the 10:10 window and the UTC day.
  assert (select count(*) from rate_limits where key = 'ip:' || h || ':10m' and window_start = '2026-12-16T10:10:00Z') = 1, '10m window start';
  assert (select count(*) from rate_limits where key = 'global:day' and window_start = '2026-12-16T00:00:00Z') = 1, 'day window start';
  -- A request refused by the 10m window counts neither in the IP day nor in the global window.
  assert pg_temp.count_of('ip:' || h || ':day') = 2, 'refused request not counted in the IP day';
  assert pg_temp.count_of('global:day') = 2, 'refused request not counted globally';
  -- The next 10-minute window starts fresh.
  assert hit_rate_limits(h, t + interval '10 minutes', 2, 50, 500) = 'ok', 'new 10m window';
end $$;

-- Per-IP day window, and a blocked IP never uses up the global allowance.
do $$
declare
  blocked text := repeat('b', 64);
  other text := repeat('c', 64);
  t timestamptz := '2026-12-16T12:00:00Z';
  i int;
begin
  delete from rate_limits;
  assert hit_rate_limits(blocked, t, 100, 1, 3) = 'ok', 'first request';
  for i in 1..10 loop
    assert hit_rate_limits(blocked, t, 100, 1, 3) = 'ip_day', 'day limit refuses';
  end loop;
  assert pg_temp.count_of('global:day') = 1, 'blocked requests not counted globally';
  assert hit_rate_limits(other, t, 100, 10, 3) = 'ok', 'other IP, global 2';
  assert hit_rate_limits(other, t, 100, 10, 3) = 'ok', 'other IP, global 3';
  assert hit_rate_limits(other, t, 100, 10, 3) = 'global_day', 'global limit refuses';
end $$;

-- The key must be a SHA-256 hex digest, never a raw IP.
do $$
begin
  begin
    perform hit_rate_limits('203.0.113.7', now(), 10, 50, 500);
    assert false, 'a raw IP must be refused';
  exception when raise_exception then null;
  end;
end $$;

-- match_chunks refuses another dimension or model; null model keeps the 0002 call shape.
do $$
begin
  perform replace_document_chunks('about-me', 'blog/guard.en', 'en', 'G', '/en/blog/guard', 'hg',
    jsonb_build_array(jsonb_build_object('ord', 0, 'heading', null, 'content', 'guard', 'embedding', (pg_temp.unit(5))::text::jsonb)));

  assert (select count(*) from match_chunks(pg_temp.unit(5), 'about-me', 'en', 10, 0.9)) >= 1, '5-arg call still works';
  assert (select count(*) from match_chunks(pg_temp.unit(5), 'about-me', 'en', 10, 0.9, 'gemini-embedding-001')) >= 1, 'matching model';
  assert (select count(*) from match_chunks(pg_temp.unit(5), 'nope', 'en', 10, 0.0, 'gemini-embedding-001')) = 0, 'unknown collection';

  begin
    perform match_chunks(pg_temp.unit(5), 'about-me', 'en', 10, 0.0, 'text-embedding-3-small');
    assert false, 'another model must be refused';
  exception when raise_exception then null;
  end;

  begin
    perform match_chunks(pg_temp.unit(5, 1536), 'about-me', 'en', 10, 0.0, 'gemini-embedding-001');
    assert false, 'another dimension must be refused';
  exception when raise_exception then null;
  end;
end $$;

-- collection_embedding returns the seed row, and nothing for an unknown slug.
do $$
begin
  assert (select embedding_model || '/' || embedding_dims from collection_embedding('about-me')) = 'gemini-embedding-001/768', 'seed row';
  assert (select count(*) from collection_embedding('nope')) = 0, 'unknown collection';
end $$;

-- Only one match_chunks exists (no ambiguous overload for PostgREST).
do $$ begin
  assert (select count(*) from pg_proc where proname = 'match_chunks') = 1, 'single match_chunks';
end $$;

\echo RATE LIMIT AND EMBEDDING GUARD TESTS PASSED

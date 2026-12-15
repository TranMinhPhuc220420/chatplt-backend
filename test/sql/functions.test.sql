-- Assertions for the RPC functions. Runs against a database with all migrations applied.
\set ON_ERROR_STOP on

-- Helper: a 768-dim vector with `v` in position `i` (1-based) and 0 elsewhere.
create or replace function pg_temp.unit(i int, v float default 1) returns extensions.vector
language sql as $$
  select (('[' || array_to_string(array(select case when g = i then v else 0 end from generate_series(1, 768) g), ',') || ']'))::extensions.vector
$$;

-- hit_rate_limit: allows up to the limit, then refuses; keys are independent.
do $$
declare w timestamptz := '2026-12-15T10:10:00Z';
begin
  assert hit_rate_limit('k1', w, 3) = true, 'call 1';
  assert hit_rate_limit('k1', w, 3) = true, 'call 2';
  assert hit_rate_limit('k1', w, 3) = true, 'call 3';
  assert hit_rate_limit('k1', w, 3) = false, 'call 4 must be refused';
  assert hit_rate_limit('k2', w, 3) = true, 'other key unaffected';
  assert hit_rate_limit('k1', w + interval '10 minutes', 3) = true, 'new window resets';
end $$;

-- The seed collection exists.
do $$ begin
  assert (select count(*) from collections where slug = 'about-me' and visibility = 'public' and embedding_dims = 768) = 1, 'seed collection';
end $$;

-- replace_document_chunks: the second call replaces the first set of chunks.
do $$
declare d1 uuid; d2 uuid;
begin
  d1 := replace_document_chunks('about-me', 'blog/a.en', 'en', 'A', '/en/blog/a', 'h1',
    jsonb_build_array(
      jsonb_build_object('ord', 0, 'heading', 'Intro', 'content', 'old 0', 'embedding', (pg_temp.unit(1))::text::jsonb),
      jsonb_build_object('ord', 1, 'heading', null, 'content', 'old 1', 'embedding', (pg_temp.unit(2))::text::jsonb)));
  d2 := replace_document_chunks('about-me', 'blog/a.en', 'en', 'A2', '/en/blog/a', 'h2',
    jsonb_build_array(jsonb_build_object('ord', 0, 'heading', 'Intro', 'content', 'new 0', 'embedding', (pg_temp.unit(1))::text::jsonb)));
  assert d1 = d2, 'same document id';
  assert (select count(*) from chunks where document_id = d1) = 1, 'old chunks removed';
  assert (select content from chunks where document_id = d1) = 'new 0', 'new content';
  assert (select title || '|' || content_hash from documents where id = d1) = 'A2|h2', 'document updated';
end $$;

-- match_chunks: filters by locale and min_score, orders by score.
do $$
declare r record; n int := 0;
begin
  perform replace_document_chunks('about-me', 'blog/b.en', 'en', 'B', '/en/blog/b', 'hb',
    jsonb_build_array(jsonb_build_object('ord', 0, 'heading', 'B1', 'content', 'b close', 'embedding', (pg_temp.unit(1, 0.9) )::text::jsonb)));
  perform replace_document_chunks('about-me', 'blog/b.ja', 'ja', 'B ja', '/ja/blog/b', 'hbj',
    jsonb_build_array(jsonb_build_object('ord', 0, 'heading', 'B1', 'content', 'ja', 'embedding', (pg_temp.unit(1))::text::jsonb)));
  perform replace_document_chunks('about-me', 'blog/c.en', 'en', 'C', '/en/blog/c', 'hc',
    jsonb_build_array(jsonb_build_object('ord', 0, 'heading', null, 'content', 'c far', 'embedding', (pg_temp.unit(3))::text::jsonb)));

  for r in select * from match_chunks(pg_temp.unit(1), 'about-me', 'en', 10, 0.5) loop
    n := n + 1;
    assert r.url like '/en/%', 'only en rows';
    assert r.content <> 'c far', 'below min_score filtered';
  end loop;
  assert n = 2, format('expected 2 en matches, got %s', n);
  assert (select count(*) from match_chunks(pg_temp.unit(1), 'about-me', 'ja', 10, 0.5)) = 1, 'ja only';
  assert (select count(*) from match_chunks(pg_temp.unit(1), 'about-me', 'en', 1, 0.0)) = 1, 'match_count limits';
  assert (select score from match_chunks(pg_temp.unit(1), 'about-me', 'en', 10, 0.0) limit 1) > 0.99, 'best first';
  assert (select count(*) from match_chunks(pg_temp.unit(1), 'nope', 'en', 10, 0.0)) = 0, 'unknown collection';
end $$;

-- delete_missing_documents: removes only unlisted keys of that collection.
do $$
declare n int;
begin
  n := delete_missing_documents('about-me', array['blog/a.en', 'blog/b.en']);
  assert n = 2, format('expected 2 deleted, got %s', n);
  assert (select count(*) from documents) = 2, 'two remain';
  assert (select count(*) from chunks where content = 'c far') = 0, 'chunks cascade';
end $$;

-- RLS is on for every table.
do $$ begin
  assert (select bool_and(relrowsecurity) from pg_class where relname in ('collections','documents','chunks','rate_limits')), 'rls enabled';
end $$;

\echo 'SQL TESTS PASSED'

-- hit_rate_limits: one atomic call for every window; stops at the first refusal,
-- so a blocked IP does not spend the global quota.
do $$
declare w timestamptz := '2026-12-15T10:10:00Z';
  ws jsonb := jsonb_build_array(
    jsonb_build_object('key', 'rl:ip', 'window_start', w, 'limit', 2),
    jsonb_build_object('key', 'rl:global', 'window_start', w, 'limit', 100));
begin
  assert hit_rate_limits(ws) = true, 'call 1';
  assert hit_rate_limits(ws) = true, 'call 2';
  assert hit_rate_limits(ws) = false, 'call 3 refused by the ip window';
  assert hit_rate_limits(ws) = false, 'call 4 refused';
  assert (select count from rate_limits where key = 'rl:global') = 2, 'refused calls do not count globally';
  assert hit_rate_limits(jsonb_build_array(jsonb_build_object('key', 'rl:global', 'window_start', w, 'limit', 2))) = false, 'global limit applies';
  raise notice 'RATELIMITS TESTS PASSED';
end $$;

-- get_collection: the embedding settings the index was built with.
do $$ begin
  assert (select embedding_model || ':' || embedding_dims from get_collection('about-me')) = 'gemini-embedding-001:768', 'seed collection info';
  assert (select count(*) from get_collection('nope')) = 0, 'unknown collection';
  raise notice 'GET_COLLECTION TESTS PASSED';
end $$;

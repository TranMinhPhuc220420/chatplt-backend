\set ON_ERROR_STOP on
-- list_document_hashes returns the stored hash per source_key for one collection.
do $$
declare v text := '[' || array_to_string(array_fill(0::float, array[767]), ',') || ',1]';
begin
  perform replace_document_chunks('about-me', 'blog/h.en', 'en', 'H', '/en/blog/h', 'hash-h',
    jsonb_build_array(jsonb_build_object('ord', 0, 'heading', null, 'content', 'x', 'embedding', v::jsonb)));
  assert (select content_hash from list_document_hashes('about-me') where source_key = 'blog/h.en') = 'hash-h', 'hash listed';
  assert (select count(*) from list_document_hashes('nope')) = 0, 'unknown collection is empty';
end $$;
\echo 'HASH TESTS PASSED'

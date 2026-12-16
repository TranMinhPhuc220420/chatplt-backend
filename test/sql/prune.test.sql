-- delete_missing_documents must refuse an empty keep list (a wrong content dir would wipe the index).
do $$
declare failed boolean := false;
begin
  begin
    perform delete_missing_documents('about-me', array[]::text[]);
  exception when others then failed := true;
  end;
  if not failed then raise exception 'empty p_keep was accepted'; end if;
  failed := false;
  begin
    perform delete_missing_documents('about-me', null);
  exception when others then failed := true;
  end;
  if not failed then raise exception 'null p_keep was accepted'; end if;
  raise notice 'PRUNE TESTS PASSED';
end $$;

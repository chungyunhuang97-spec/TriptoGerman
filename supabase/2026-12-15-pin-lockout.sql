-- PIN 防暴力破解（接在 schema.sql 之後執行）
--
-- 同一趟旅程 15 分鐘內 PIN 錯 10 次就暫時鎖住，15 分鐘後自動解除。
-- trip_upsert_items / trip_delete_items 改成回傳 boolean（PIN 錯或被鎖時回 false），
-- 不再 raise：raise 會讓整筆交易 rollback，失敗紀錄就存不下來，攻擊者可以拿這兩支來無限猜。

create table if not exists public.trip_pin_failures (
  trip_id uuid not null references public.trip_trips(id) on delete cascade,
  at timestamptz not null default now()
);
create index if not exists trip_pin_failures_trip_at on public.trip_pin_failures (trip_id, at);
alter table public.trip_pin_failures enable row level security;
revoke all on public.trip_pin_failures from anon, authenticated;

-- 回傳 true = PIN 正確、false = PIN 錯誤、null = 嘗試太多次，暫時鎖住
create or replace function public.trip_pin_ok_internal(p_trip uuid, p_pin text)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_hash text;
begin
  select t.pin_hash into v_hash from public.trip_trips t where t.id = p_trip;
  if v_hash is null then
    return false;
  end if;

  if (select count(*) from public.trip_pin_failures f
      where f.trip_id = p_trip and f.at > now() - interval '15 minutes') >= 10 then
    return null;
  end if;

  if p_pin is not null and v_hash = extensions.crypt(p_pin, v_hash) then
    return true;
  end if;

  insert into public.trip_pin_failures (trip_id) values (p_trip);
  delete from public.trip_pin_failures f where f.trip_id = p_trip and f.at < now() - interval '1 day';
  return false;
end;
$$;
revoke all on function public.trip_pin_ok_internal(uuid, text) from public, anon, authenticated;

create or replace function public.trip_check_pin(p_trip uuid, p_pin text)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_ok boolean;
begin
  v_ok := public.trip_pin_ok_internal(p_trip, p_pin);
  if v_ok is null then
    raise exception 'PIN 嘗試次數太多，請 15 分鐘後再試' using errcode = '28000';
  end if;
  return v_ok;
end;
$$;

drop function if exists public.trip_upsert_items(uuid, text, jsonb);
create function public.trip_upsert_items(p_trip uuid, p_pin text, p_items jsonb)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.trip_pin_ok_internal(p_trip, p_pin) is not true then
    return false;
  end if;
  insert into public.trip_items (trip_id, id, data, deleted, updated_at)
  select p_trip, e->>'id', e, false, now()
  from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) e
  where e ? 'id'
  on conflict (trip_id, id) do update
    set data = excluded.data, deleted = false, updated_at = now();
  return true;
end;
$$;

drop function if exists public.trip_delete_items(uuid, text, text[]);
create function public.trip_delete_items(p_trip uuid, p_pin text, p_ids text[])
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.trip_pin_ok_internal(p_trip, p_pin) is not true then
    return false;
  end if;
  update public.trip_items
    set deleted = true, updated_at = now()
    where trip_id = p_trip and id = any(p_ids);
  return true;
end;
$$;

revoke all on function public.trip_upsert_items(uuid, text, jsonb) from public;
revoke all on function public.trip_delete_items(uuid, text, text[]) from public;
grant execute on function public.trip_check_pin(uuid, text) to anon, authenticated;
grant execute on function public.trip_upsert_items(uuid, text, jsonb) to anon, authenticated;
grant execute on function public.trip_delete_items(uuid, text, text[]) to anon, authenticated;

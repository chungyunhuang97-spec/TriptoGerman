-- 票券附件（PDF、圖片、QR code）
-- 在 schema.sql 之後執行一次即可。
--
-- 設計和 trip_items 一致：
--   * 表格不開放 anon 直接讀寫，所有存取都透過 RPC。
--   * 讀取：只要有旅程連結（UUID）；寫入與刪除：需要編輯 PIN。
--   * 檔案以 bytea 存在資料庫（票券多半只有幾百 KB），
--     不用 Storage bucket，是因為 bucket 的權限無法檢查本 App 的 PIN。
--   * 單檔上限 8 MB、每趟旅程總量上限 200 MB。
--   * 附件清單（檔名、大小）記在訂票項目的 data.files，跟著原本的同步機制走。

create table if not exists public.trip_files (
  trip_id uuid not null references public.trip_trips(id) on delete cascade,
  id text not null,
  item_id text not null,
  name text not null,
  mime text not null,
  size integer not null,
  data bytea not null,
  created_at timestamptz not null default now(),
  primary key (trip_id, id)
);

alter table public.trip_files enable row level security;
revoke all on public.trip_files from anon, authenticated;

create or replace function public.trip_file_put(
  p_trip uuid, p_pin text, p_id text, p_item text, p_name text, p_mime text, p_b64 text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_data bytea;
  v_total bigint;
begin
  if not public.trip_pin_ok_internal(p_trip, p_pin) then
    raise exception 'PIN 錯誤' using errcode = '28000';
  end if;
  if p_id is null or length(p_id) > 64 or p_item is null or length(p_item) > 64 then
    raise exception '檔案代號不正確';
  end if;
  v_data := decode(p_b64, 'base64');
  if length(v_data) > 8 * 1024 * 1024 then
    raise exception '檔案太大（上限 8 MB）';
  end if;
  select coalesce(sum(size), 0) into v_total from public.trip_files where trip_id = p_trip and id <> p_id;
  if v_total + length(v_data) > 200 * 1024 * 1024 then
    raise exception '這趟旅程的附件空間已滿（200 MB）';
  end if;
  insert into public.trip_files (trip_id, id, item_id, name, mime, size, data)
  values (p_trip, p_id, p_item, left(coalesce(p_name, 'file'), 200), left(coalesce(p_mime, 'application/octet-stream'), 100), length(v_data), v_data)
  on conflict (trip_id, id) do update
    set item_id = excluded.item_id, name = excluded.name, mime = excluded.mime,
        size = excluded.size, data = excluded.data, created_at = now();
end;
$$;

create or replace function public.trip_file_get(p_trip uuid, p_id text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object('name', f.name, 'mime', f.mime, 'b64', encode(f.data, 'base64'))
  from public.trip_files f
  where f.trip_id = p_trip and f.id = p_id;
$$;

create or replace function public.trip_file_delete(p_trip uuid, p_pin text, p_id text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.trip_pin_ok_internal(p_trip, p_pin) then
    raise exception 'PIN 錯誤' using errcode = '28000';
  end if;
  delete from public.trip_files where trip_id = p_trip and id = p_id;
end;
$$;

revoke all on function public.trip_file_put(uuid, text, text, text, text, text, text) from public;
revoke all on function public.trip_file_get(uuid, text) from public;
revoke all on function public.trip_file_delete(uuid, text, text) from public;
grant execute on function public.trip_file_put(uuid, text, text, text, text, text, text) to anon, authenticated;
grant execute on function public.trip_file_get(uuid, text) to anon, authenticated;
grant execute on function public.trip_file_delete(uuid, text, text) to anon, authenticated;

create table if not exists public.android_notification_preferences (
 user_id uuid primary key references auth.users(id) on delete cascade,
 party_updates boolean not null default true,
 achievement_alerts boolean not null default true,
 reengagement boolean not null default false,
 updated_at timestamptz not null default now()
);
alter table public.android_notification_preferences enable row level security;
create policy "Users manage their own Android notification preferences"
 on public.android_notification_preferences for all to authenticated
 using (auth.uid()=user_id) with check (auth.uid()=user_id);

create table if not exists public.android_notification_outbox (
 id bigint generated always as identity primary key,
 user_id uuid not null references auth.users(id) on delete cascade,
 kind text not null check(kind in ('party_joined','achievement','reengagement')),
 title text not null, body text not null, route text not null default '/',
 dedupe_key text not null unique, created_at timestamptz not null default now(),
 sent_at timestamptz, attempts integer not null default 0, last_error text
);
create index if not exists android_notification_outbox_pending_idx
 on public.android_notification_outbox(created_at) where sent_at is null;
alter table public.android_notification_outbox enable row level security;

create or replace function public.enqueue_party_join_notification()
returns trigger language plpgsql security definer set search_path=public as $$
declare host_user uuid;
begin
 if new.is_host then return new; end if;
 select p.user_id into host_user from public.stage_participants p
 where p.stage_id=new.stage_id and p.is_host=true and p.user_id is not null
 order by p.created_at limit 1;
 if host_user is not null then
  insert into public.android_notification_outbox(user_id,kind,title,body,route,dedupe_key)
  values(host_user,'party_joined','Someone joined your party',
   new.name || ' joined your party. Add songs and keep the party going.',
   '/party','party-join:'||new.id::text) on conflict(dedupe_key) do nothing;
 end if;
 return new;
end; $$;
drop trigger if exists android_notify_party_join on public.stage_participants;
create trigger android_notify_party_join after insert on public.stage_participants
for each row execute function public.enqueue_party_join_notification();

create or replace function public.enqueue_singing_achievement()
returns trigger language plpgsql security definer set search_path=public as $$
declare total integer;
begin
 if new.user_id is null then return new; end if;
 select count(*)::integer into total from public.scores where user_id=new.user_id;
 if total not in (1,10,25,50,100,250,500) then return new; end if;
 insert into public.android_notification_outbox(user_id,kind,title,body,route,dedupe_key)
 values(new.user_id,'achievement',
  case when total=1 then 'Your first song!' else total||' songs sung!' end,
  case when total=1 then 'You completed your first scored performance. Keep singing!'
   else 'You have completed '||total||' scored performances. What will you sing next?' end,
  '/profile','achievement-songs:'||new.user_id::text||':'||total::text)
 on conflict(dedupe_key) do nothing;
 return new;
end; $$;
drop trigger if exists android_notify_singing_achievement on public.scores;
create trigger android_notify_singing_achievement after insert on public.scores
for each row execute function public.enqueue_singing_achievement();

create or replace function public.enqueue_reengagement_notifications()
returns integer language plpgsql security definer set search_path=public,auth as $$
declare n integer;
begin
 with inactive as (
  select u.id from auth.users u
  where u.last_sign_in_at < now()-interval '14 days'
   and not exists(select 1 from public.scores s where s.user_id=u.id and s.created_at>now()-interval '14 days')
   and coalesce((select p.reengagement from public.android_notification_preferences p where p.user_id=u.id),false)
   and not exists(select 1 from public.android_notification_outbox o where o.user_id=u.id
    and o.kind='reengagement' and o.created_at>now()-interval '14 days')
 ), queued as (
  insert into public.android_notification_outbox(user_id,kind,title,body,route,dedupe_key)
  select id,'reengagement','Your next karaoke moment is waiting',
   'It has been a while. Pick a song and see how you score.','/discover',
   'reengagement:'||id::text||':'||to_char(now() at time zone 'UTC','YYYY-MM-DD')
  from inactive on conflict(dedupe_key) do nothing returning 1
 ) select count(*)::integer into n from queued;
 return n;
end; $$;
revoke all on function public.enqueue_reengagement_notifications() from public,anon,authenticated;
grant execute on function public.enqueue_reengagement_notifications() to service_role;

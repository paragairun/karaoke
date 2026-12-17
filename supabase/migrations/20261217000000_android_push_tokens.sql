create table if not exists public.android_push_tokens (
  token text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  platform text not null default 'android' check (platform = 'android'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists android_push_tokens_user_id_idx
  on public.android_push_tokens(user_id);

alter table public.android_push_tokens enable row level security;

create policy "Users can view their own Android push tokens"
  on public.android_push_tokens for select
  to authenticated using (auth.uid() = user_id);

create policy "Users can register their own Android push tokens"
  on public.android_push_tokens for insert
  to authenticated with check (auth.uid() = user_id);

create policy "Users can update their own Android push tokens"
  on public.android_push_tokens for update
  to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);

create policy "Users can remove their own Android push tokens"
  on public.android_push_tokens for delete
  to authenticated using (auth.uid() = user_id);

comment on table public.android_push_tokens is
  'FCM registration tokens for authenticated Android KaraokeParty installations. Tokens are private to their owning user.';
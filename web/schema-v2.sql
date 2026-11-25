-- Public leaderboard schema v2: accounts, passkeys, sessions and key claims.
--
-- Apply after schema.sql with:
--   psql "$ROOSTR_WEB_DB_URL" -f web/schema-v2.sql
-- Every statement is idempotent, so the file can be re-run.
--
-- A user is identified by a lowercased email. Passkeys are mandatory before a
-- session is issued to a new user: an email link only opens the registration
-- step, it never grants the dashboard by itself.
--
-- Nothing here stores a prompt, diff or file content.

begin;

-- Re-declared so this file stands on its own; identical body to schema.sql.
-- Used for user handles too, so a handle and a key handle look the same.
create or replace function roostr_key_handle(uid uuid)
returns text
language sql
immutable
as $$
  select substr(h, 1, 4) || '-' || substr(h, 5, 4)
  from (
    select string_agg(
      substr(
        '0123456789abcdefghjkmnpqrstvwxyz',
        (('x' || substr(m, i * 2 - 1, 2))::bit(8)::int % 32) + 1,
        1
      ),
      '' order by i
    ) as h
    from generate_series(1, 8) as i
    cross join (
      select md5(uid::text) || md5('roostr:' || uid::text) as m
    ) seed
  ) derived;
$$;

create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  email text not null unique check (email = lower(email) and char_length(email) <= 254),
  handle text generated always as (roostr_key_handle(id)) stored unique,
  display_name text check (display_name is null or char_length(display_name) <= 40),
  created_at timestamptz not null default now(),
  delete_requested_at timestamptz
);

-- WebAuthn credentials. `credential_id` is the base64url id the authenticator
-- returns; `public_key` stays in its COSE byte form.
create table if not exists passkeys (
  credential_id text primary key,
  user_id uuid not null references users (id) on delete cascade,
  public_key bytea not null,
  counter bigint not null default 0 check (counter >= 0),
  transports text[],
  created_at timestamptz not null default now()
);

create index if not exists passkeys_user_idx on passkeys (user_id);

-- Magic links are stored as sha256 of the token so a database read cannot be
-- replayed. The raw token only ever travels in the email.
create table if not exists magic_tokens (
  token_hash bytea primary key,
  user_id uuid not null references users (id) on delete cascade,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists magic_tokens_user_idx on magic_tokens (user_id);
create index if not exists magic_tokens_expires_idx on magic_tokens (expires_at);

-- Sessions are server side; the cookie only carries an opaque signed id.
create table if not exists sessions (
  id uuid primary key,
  user_id uuid not null references users (id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists sessions_user_idx on sessions (user_id);
create index if not exists sessions_expires_idx on sessions (expires_at);

-- A key may be claimed by more than one user: a shared install has one key and
-- several people who each want their own view of it.
create table if not exists user_keys (
  user_id uuid not null references users (id) on delete cascade,
  key_id uuid not null references keys (id) on delete cascade,
  claimed_at timestamptz not null default now(),
  primary key (user_id, key_id)
);

create index if not exists user_keys_key_idx on user_keys (key_id);

-- Email requests are counted for the five-per-hour-per-IP limit.
create table if not exists email_requests (
  ip text not null,
  requested_at timestamptz not null default now()
);

create index if not exists email_requests_ip_requested_idx
  on email_requests (ip, requested_at desc);

-- Claiming a key is what verifies it for the leaderboard's verified share.
commit;

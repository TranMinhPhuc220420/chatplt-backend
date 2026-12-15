-- Schema for the RAG index. Organized by collection so per-user collections (phase B)
-- can be added without changing these tables.
create schema if not exists extensions;
create extension if not exists vector with schema extensions;

create table if not exists public.collections (
  id              uuid primary key default gen_random_uuid(),
  slug            text unique not null,
  owner_id        uuid null,                      -- null = site-owned; phase B: user id
  visibility      text not null check (visibility in ('public', 'private')),
  embedding_model text not null,
  embedding_dims  int  not null,
  created_at      timestamptz not null default now()
);

create table if not exists public.documents (
  id            uuid primary key default gen_random_uuid(),
  collection_id uuid not null references public.collections(id) on delete cascade,
  source_key    text not null,                    -- 'blog/<slug>.<locale>'
  locale        text not null,
  title         text not null,
  url           text not null,                    -- site-relative, e.g. '/en/blog/<slug>'
  content_hash  text not null,
  updated_at    timestamptz not null default now(),
  unique (collection_id, source_key)
);

create table if not exists public.chunks (
  id            bigserial primary key,
  document_id   uuid not null references public.documents(id) on delete cascade,
  collection_id uuid not null references public.collections(id) on delete cascade,
  locale        text not null,
  ord           int  not null,
  heading       text,
  content       text not null,
  embedding     extensions.vector(768) not null
);
create index if not exists chunks_embedding_hnsw on public.chunks using hnsw (embedding extensions.vector_cosine_ops);
create index if not exists chunks_collection_locale on public.chunks (collection_id, locale);

create table if not exists public.rate_limits (
  key          text not null,
  window_start timestamptz not null,
  count        int  not null,
  primary key (key, window_start)
);

-- RLS on with no policies: the anon/authenticated keys can read nothing.
-- The backend uses the service role, which bypasses RLS.
alter table public.collections enable row level security;
alter table public.documents   enable row level security;
alter table public.chunks      enable row level security;
alter table public.rate_limits enable row level security;

insert into public.collections (slug, visibility, embedding_model, embedding_dims)
values ('about-me', 'public', 'gemini-embedding-001', 768)
on conflict (slug) do nothing;

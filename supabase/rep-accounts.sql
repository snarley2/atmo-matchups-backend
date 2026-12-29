CREATE TABLE IF NOT EXISTS public.rep_accounts (
 id uuid PRIMARY KEY,
 office text NOT NULL,
 rep_key text NOT NULL,
 username text NOT NULL UNIQUE,
 password_hash text NOT NULL,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
 created_at timestamptz NOT NULL DEFAULT now(),
 reviewed_at timestamptz,
 reviewed_by text,
 UNIQUE(office,rep_key)
);
ALTER TABLE public.rep_accounts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rep_accounts FROM anon, authenticated;

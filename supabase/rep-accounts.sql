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

-- Rep ID registration is separate from legacy password-based accounts.
CREATE TABLE IF NOT EXISTS public.rep_id_requests (
 id uuid PRIMARY KEY,
 office text NOT NULL,
 rep_key text NOT NULL,
 first_name text NOT NULL,
 last_name text NOT NULL,
 requested_rep_id text NOT NULL,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
 created_at timestamptz NOT NULL DEFAULT now(),
 reviewed_at timestamptz,
 reviewed_by text
);
CREATE UNIQUE INDEX IF NOT EXISTS rep_id_requests_one_pending
 ON public.rep_id_requests(office,rep_key) WHERE status='pending';
ALTER TABLE public.rep_id_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rep_id_requests FROM anon, authenticated;

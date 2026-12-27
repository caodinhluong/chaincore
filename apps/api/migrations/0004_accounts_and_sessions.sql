ALTER TABLE users
  ADD COLUMN disabled_at TIMESTAMPTZ,
  -- Set with every password that somebody else has seen.
  ADD COLUMN must_change_password BOOLEAN NOT NULL DEFAULT false;

-- Accounts used to be written by hand. Whatever does not fit its role is put right or, if that is impossible, closed.
UPDATE users SET partner_id = NULL, store_id = NULL WHERE role = 'HQ' AND (partner_id IS NOT NULL OR store_id IS NOT NULL);
UPDATE users SET store_id = NULL WHERE role = 'PARTNER' AND store_id IS NOT NULL;
UPDATE users u SET partner_id = s.partner_id FROM stores s
WHERE u.role = 'STORE' AND s.id = u.store_id AND u.partner_id IS DISTINCT FROM s.partner_id;

DO $$
DECLARE
  hits TEXT;
BEGIN
  WITH closed AS (
    UPDATE users SET disabled_at = NOW()
    WHERE (role = 'PARTNER' AND partner_id IS NULL) OR (role = 'STORE' AND store_id IS NULL) RETURNING email
  )
  SELECT string_agg(email, ', ' ORDER BY email) INTO hits FROM closed;
  IF hits IS NOT NULL THEN
    RAISE WARNING 'These accounts had no partner or store and saw nothing. They are disabled until HQ gives them one: %', hits;
  END IF;
END
$$;

ALTER TABLE users
  ADD CONSTRAINT users_scope_check CHECK (
    disabled_at IS NOT NULL
    OR (role = 'HQ' AND partner_id IS NULL AND store_id IS NULL)
    OR (role = 'PARTNER' AND partner_id IS NOT NULL AND store_id IS NULL)
    OR (role = 'STORE' AND partner_id IS NOT NULL AND store_id IS NOT NULL)
  ),
  ADD CONSTRAINT users_store_partner_fkey FOREIGN KEY (store_id, partner_id) REFERENCES stores (id, partner_id);

-- Sign-in ignores the case of an email, so two accounts must not differ in it alone.
CREATE UNIQUE INDEX ux_users_email ON users (lower(email));

CREATE TABLE sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id INT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX ix_sessions_user ON sessions (user_id);

-- Without FORCE: the functions below run as the owner, who has to see every account. The API is not the owner.
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
CREATE POLICY rls_users ON users USING (current_setting('app.tenant_role', true) = 'HQ');
CREATE POLICY rls_sessions ON sessions USING (current_setting('app.tenant_role', true) = 'HQ');

-- The existing policies let partners and stores see their own rows. Only HQ writes them.
CREATE POLICY hq_adds_partners ON partners AS RESTRICTIVE FOR INSERT WITH CHECK (current_setting('app.tenant_role', true) = 'HQ');
CREATE POLICY hq_changes_partners ON partners AS RESTRICTIVE FOR UPDATE USING (current_setting('app.tenant_role', true) = 'HQ');
CREATE POLICY hq_adds_stores ON stores AS RESTRICTIVE FOR INSERT WITH CHECK (current_setting('app.tenant_role', true) = 'HQ');
CREATE POLICY hq_changes_stores ON stores AS RESTRICTIVE FOR UPDATE USING (current_setting('app.tenant_role', true) = 'HQ');

DROP FUNCTION auth_find_user(TEXT);
CREATE FUNCTION auth_find_user(p_email TEXT)
RETURNS TABLE (id INT, email TEXT, password_hash TEXT)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT u.id, u.email, u.password_hash FROM public.users u WHERE lower(u.email) = lower(p_email) AND u.disabled_at IS NULL
$$;

-- Nothing is opened when the password was changed or the account disabled since p_hash was checked.
CREATE FUNCTION auth_open_session(p_user INT, p_hash TEXT, p_seconds INT) RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  opened UUID;
BEGIN
  INSERT INTO public.sessions (user_id, expires_at)
  SELECT u.id, NOW() + make_interval(secs => p_seconds) FROM public.users u
  WHERE u.id = p_user AND u.password_hash = p_hash AND u.disabled_at IS NULL
  FOR SHARE
  RETURNING id INTO opened;
  -- Last, and without waiting: whoever ends sessions locks the account first and then its sessions.
  DELETE FROM public.sessions WHERE id IN (
    SELECT s.id FROM public.sessions s WHERE s.expires_at <= NOW() FOR UPDATE SKIP LOCKED
  );
  RETURN opened;
END
$$;

-- The account as it is now, not as it was at sign-in.
CREATE FUNCTION auth_session(p_session UUID)
RETURNS TABLE (id INT, email TEXT, display_name TEXT, role TEXT, partner_id INT, store_id INT, must_change_password BOOLEAN)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT u.id, u.email, u.display_name, u.role, u.partner_id, u.store_id, u.must_change_password
  FROM public.sessions s JOIN public.users u ON u.id = s.user_id
  WHERE s.id = p_session AND s.expires_at > NOW() AND u.disabled_at IS NULL
$$;

CREATE FUNCTION auth_live_sessions(p_sessions UUID[]) RETURNS SETOF UUID
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT s.id FROM public.sessions s JOIN public.users u ON u.id = s.user_id
  WHERE s.id = ANY (p_sessions) AND s.expires_at > NOW() AND u.disabled_at IS NULL
$$;

CREATE FUNCTION auth_close_session(p_session UUID) RETURNS VOID
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
  DELETE FROM public.sessions WHERE id = p_session
$$;

-- For the owner of the session, who has just proved to know the old password. Ends all other sessions.
CREATE FUNCTION auth_change_password(p_session UUID, p_old TEXT, p_new TEXT) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  account INT;
BEGIN
  UPDATE public.users u SET password_hash = p_new, must_change_password = false
  FROM public.sessions s
  WHERE s.id = p_session AND s.expires_at > NOW() AND u.id = s.user_id AND u.password_hash = p_old AND u.disabled_at IS NULL
  RETURNING u.id INTO account;
  DELETE FROM public.sessions WHERE user_id = account AND id <> p_session;
  RETURN account IS NOT NULL;
END
$$;

REVOKE ALL ON FUNCTION auth_find_user(TEXT), auth_open_session(INT, TEXT, INT), auth_session(UUID),
  auth_live_sessions(UUID[]), auth_close_session(UUID), auth_change_password(UUID, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_find_user(TEXT), auth_open_session(INT, TEXT, INT), auth_session(UUID),
  auth_live_sessions(UUID[]), auth_close_session(UUID), auth_change_password(UUID, TEXT, TEXT) TO chaincore_app;

GRANT INSERT (code, name, region, royalty_rate, marketing_rate, min_royalty_floor_vnd),
  UPDATE (name, region, royalty_rate, marketing_rate, min_royalty_floor_vnd) ON partners TO chaincore_app;
GRANT INSERT (partner_id, code, name, city, manager_name), UPDATE (name, city, manager_name) ON stores TO chaincore_app;
-- Password hashes can be written, never read.
GRANT SELECT (id, email, display_name, role, partner_id, store_id, created_at, disabled_at, must_change_password),
  INSERT (email, display_name, password_hash, role, partner_id, store_id, must_change_password),
  UPDATE (display_name, password_hash, role, partner_id, store_id, disabled_at, must_change_password) ON users TO chaincore_app;
GRANT SELECT (user_id), DELETE ON sessions TO chaincore_app;
GRANT USAGE ON SEQUENCE partners_id_seq, stores_id_seq, users_id_seq TO chaincore_app;

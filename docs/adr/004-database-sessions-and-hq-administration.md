# ADR-004: Sessions in the Database and HQ Administration

- **Status:** Accepted
- **Date:** 2026-12-27
- **Scope:** `apps/api/src/auth.service.ts`, `apps/api/src/admin.controller.ts`, `apps/api/migrations/0004_accounts_and_sessions.sql`, `apps/web/src`

## Context

- The token carried role and scope for 12 hours. A sign-out, a new role or a deleted account changed nothing until it expired.
- The live stream took the token from the URL, where proxies and logs keep it.
- Partners, stores and accounts could only be created with SQL, and nobody could change a password.

## Decision

1. **A session is a row.** The token only names it. The API reads session and account on every request. We did not use short tokens with a refresh token: they leave a window in which an ended session still works, and need more code on both sides. The price is one query by primary key per request, next to the queries every request already makes.
2. **Live streams use `fetch`** with the `Authorization` header instead of `EventSource`. A one-time ticket in the URL would have needed another table and another request for every reconnect.
3. **HQ creates accounts with a temporary password**, shown once. There is no mail server, so no invitation links. Until it is replaced, the API answers nothing else.
4. **The database enforces it too:** only the HQ context can write partners, stores, accounts and sessions, and no context can read a password hash.
5. **The first HQ account comes from the command line** (`make admin`), with the owner's connection. An open sign-up page for the first visitor would be a race on a public address.

## Consequences

- Everybody has to sign in again after this upgrade.
- The API cannot answer signed-in requests without the database. It could not before either.
- An ended session may still receive live events for up to 10 seconds, until the next check.
- The token stays in `localStorage`, so a script injected into the page could read it. An `httpOnly` cookie needs the API and the console behind one origin.
- A temporary password has no expiry of its own. HQ can disable the account or reset it again.

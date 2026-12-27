# ADR-003: Separate Migrations, a Least-Privilege API Role and a Transactional Outbox

- **Status:** Accepted
- **Date:** 2026-12-27
- **Scope:** `apps/api/migrations`, `apps/api/src/db`, `apps/api/src/kafka`, `apps/api/src/events`, `docker-compose.yml`

## Context

- The API created and changed its own schema at start, so it held the owner's connection, a superuser that RLS does not bind. Sign-in, `/health` and the event log used it at run time. The password of `chaincore_app` was in the source code.
- Events were sent after the commit, inside the request. With a hung Redpanda a sale was saved but its request got no answer for more than 30 seconds, and a crash in between lost the event. The consumer dropped an event when the database refused it, and only the instance that consumed an event showed it on its live streams.

## Decision

1. **A `migrate` step** runs plain SQL files with the owner's connection and exits. It also creates `chaincore_app` with the password from `APP_DATABASE_URL`, and the demo data when asked. We wrote the runner (about 100 lines) instead of adding a library, because it also has to take over databases that earlier releases created without version numbers.
2. **The API gets `APP_DATABASE_URL` only**, with grants per table and column. `SECURITY DEFINER` functions give sign-in one account at a time.
3. **Events are rows of the same transaction** in `event_outbox`. A relay sends them, the log has a unique `event_id`, and `LISTEN/NOTIFY` brings them to every instance. We did not give each instance a consumer group of its own: groups of stopped instances would stay behind in the broker, and a console would show an event before the log has it.

## Consequences

- A broker failure costs time, not events: requests keep their speed and the log catches up. Tests stop, hang and restart the broker connection and count every event exactly once.
- A release that changes the schema has to run `migrate` first. Compose does; other set-ups must do it themselves. The API refuses to start until it is done.
- Moving to this release needs a stop: the old API creates its schema at start and publishes by itself, so both must not run together.
- A new table is invisible to the API until its migration grants the rights.
- Each instance uses one of its 25 database connections for `LISTEN`, and the working relay holds one for up to 10 seconds while the broker hangs.

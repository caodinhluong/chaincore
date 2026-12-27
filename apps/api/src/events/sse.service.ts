import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import type { Response } from 'express';
import type { PoolClient } from 'pg';
import { toTenant } from '../auth.service';
import { RlsDbService, SYSTEM, type TenantContext } from '../db/rls.service';
import type { AuthClaims } from '../engines/auth.engine';
import { EVENT_CHANNEL } from '../kafka/kafka.service';

interface SseClient {
  id: number;
  sid: string;
  tenant: TenantContext;
  res: Response;
  heartbeat: NodeJS.Timeout;
}

@Injectable()
export class SseEventService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(SseEventService.name);
  private nextId = 1;
  private clients = new Map<number, SseClient>();
  private closing = false;
  private sessionCheck: NodeJS.Timeout | null = null;
  private listener: PoolClient | null = null;
  private lastId: number | null = null;
  private forwarding: Promise<void> = Promise.resolve();

  constructor(@Inject(RlsDbService) private readonly db: RlsDbService) {}

  onApplicationBootstrap() {
    void this.listen();
    this.sessionCheck = setInterval(() => void this.dropEndedSessions(), 10_000);
  }

  /** A stream outlives the request that opened it, so it has to be closed when its session ends. */
  private async dropEndedSessions(): Promise<void> {
    // A stream opened while the query runs is not part of its answer.
    const streams = [...this.clients.values()];
    if (streams.length === 0) return;
    try {
      const { rows } = await this.db.appPool.query(`SELECT auth_live_sessions($1) AS sid`, [
        [...new Set(streams.map((c) => c.sid))],
      ]);
      const live = new Set(rows.map((r) => r.sid));
      for (const c of streams) {
        if (live.has(c.sid)) continue;
        // Taken out first: a client that does not read stays connected, and writing after the end is an error.
        this.removeClient(c.id);
        c.res.end();
        setTimeout(() => c.res.destroy(), 5_000).unref();
      }
    } catch (err) {
      this.logger.warn(`Sessions of live streams were not checked: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Every API instance hears of every logged event, whichever instance logged it. */
  private async listen(): Promise<void> {
    while (!this.closing) {
      let client: PoolClient | null = null;
      try {
        client = await this.db.appPool.connect();
        if (this.closing) return client.release();
        this.listener = client;
        const ended = new Promise<void>((resolve) => client!.once('end', resolve));
        client.on('notification', (n) => this.forward('id = $1', Number(n.payload)));
        await client.query(`LISTEN ${EVENT_CHANNEL}`);
        if (this.lastId === null) {
          const max = await this.db.withTenant(SYSTEM, (c) =>
            c.query(`SELECT COALESCE(MAX(id), 0) AS id FROM stream_events_log`),
          );
          this.lastId ??= Number(max.rows[0].id);
        } else {
          this.forward('id > $1', this.lastId); // what was logged while nobody listened
        }
        await ended;
      } catch (err) {
        if (!this.closing) this.logger.warn(`Live events are not available: ${err instanceof Error ? err.message : err}`);
      }
      if (this.closing) return;
      this.listener = null;
      client?.release(true); // it must not go back into the pool, it still listens
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }

  private forward(which: 'id = $1' | 'id > $1', id: number): void {
    this.forwarding = this.forwarding
      .then(async () => {
        for (let from = id, more = true; more; ) {
          const { rows } = await this.db.withTenant(SYSTEM, (c) =>
            c.query(
              `SELECT id, topic, partner_id, store_id, payload_json FROM stream_events_log WHERE ${which} ORDER BY id LIMIT 500`,
              [from],
            ),
          );
          for (const r of rows) {
            from = Number(r.id);
            this.lastId = Math.max(this.lastId ?? 0, from);
            this.publishToTenant(r.topic, r.partner_id, r.store_id, r.payload_json);
          }
          more = rows.length === 500;
        }
      })
      .catch((err) => this.logger.warn(`An event did not reach the live streams: ${err.message}`));
  }

  subscribe(claims: AuthClaims, res: Response): void {
    const tenant = toTenant(claims);
    if (this.closing) {
      // A stream opened while the server shuts down would keep it from ending.
      res.status(503).end();
      return;
    }
    const id = this.nextId++;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const welcome = JSON.stringify({
      status: 'connected',
      role: tenant.role,
      partnerId: tenant.partnerId,
      storeId: tenant.storeId,
      connectedAt: new Date().toISOString(),
    });
    res.write(`event: connected\ndata: ${welcome}\n\n`);

    const heartbeat = setInterval(() => {
      try {
        res.write(': keepalive\n\n');
      } catch {
        this.removeClient(id);
      }
    }, 15_000);

    this.clients.set(id, { id, sid: claims.sid, tenant, res, heartbeat });
    res.on('close', () => this.removeClient(id));
    // Without a listener the error of one stream would end the process.
    res.on('error', () => this.removeClient(id));
  }

  private removeClient(id: number): void {
    const c = this.clients.get(id);
    if (!c) return;
    clearInterval(c.heartbeat);
    this.clients.delete(id);
  }

  private isAuthorized(tenant: TenantContext, partnerId: number | null, storeId: number | null): boolean {
    if (tenant.role === 'HQ') return true;
    if (tenant.role === 'PARTNER') {
      return partnerId !== null && tenant.partnerId === partnerId;
    }
    return storeId !== null && tenant.storeId === storeId;
  }

  publishToTenant(
    topic: string,
    partnerId: number | null,
    storeId: number | null,
    payload: Record<string, unknown>,
  ): void {
    const data = JSON.stringify({
      topic,
      partnerId,
      storeId,
      payload,
      emittedAt: new Date().toISOString(),
    });
    const frame = `event: chaincore_event\ndata: ${data}\n\n`;

    for (const client of this.clients.values()) {
      if (!this.isAuthorized(client.tenant, partnerId, storeId)) continue;
      try {
        client.res.write(frame);
      } catch {
        this.removeClient(client.id);
      }
    }
  }

  onModuleDestroy(): void {
    this.closing = true;
    if (this.sessionCheck) clearInterval(this.sessionCheck);
    this.listener?.release(true); // ends the connection and with it listen()
    this.listener = null;
    for (const id of Array.from(this.clients.keys())) {
      const c = this.clients.get(id);
      if (c) {
        clearInterval(c.heartbeat);
        try {
          c.res.end();
        } catch {
          // ignore
        }
      }
    }
    this.clients.clear();
  }
}

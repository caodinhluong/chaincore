import { Injectable, OnModuleDestroy } from '@nestjs/common';
import type { Response } from 'express';
import type { TenantContext } from '../db/rls.service';

interface SseClient {
  id: number;
  tenant: TenantContext;
  res: Response;
  heartbeat: NodeJS.Timeout;
}

@Injectable()
export class SseEventService implements OnModuleDestroy {
  private nextId = 1;
  private clients = new Map<number, SseClient>();
  private closing = false;

  subscribe(tenant: TenantContext, res: Response): void {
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

    this.clients.set(id, { id, tenant, res, heartbeat });
    res.on('close', () => this.removeClient(id));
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

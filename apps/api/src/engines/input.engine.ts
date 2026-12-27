import { BadRequestException } from '@nestjs/common';
import { currentPeriod, isPeriod } from './period.engine';

/** PostgreSQL INT, the type of every id and unit count. */
const MAX_INT = 2_147_483_647;
/** Far above any real stock, far below where a sum of quantities loses precision. */
const MAX_QUANTITY = 1_000_000_000;

export type Body = Record<string, unknown>;

/** The JSON body as an object. A field this API does not know is refused, not silently ignored. */
export function readBody(body: unknown, allowed: string[]): Body {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestException('A JSON object is required');
  }
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new BadRequestException(`Unknown field(s): ${unknown.slice(0, 5).join(', ')}. Allowed: ${allowed.join(', ')}`);
  }
  return body as Body;
}

export function positiveInt(body: Body, field: string): number {
  const value = body[field];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_INT) {
    throw new BadRequestException(`${field} must be a positive whole number`);
  }
  return value;
}

export function quantity(body: Body, field: string): number {
  const value = body[field];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_QUANTITY) {
    throw new BadRequestException(`${field} must be a number from 0 to ${MAX_QUANTITY}`);
  }
  return value;
}

export function text(body: Body, field: string, min: number, max: number): string {
  const value = body[field] ?? '';
  const trimmed = typeof value === 'string' ? value.trim() : null;
  // PostgreSQL cannot store NUL in text.
  if (trimmed === null || trimmed.length < min || trimmed.length > max || trimmed.includes('\0')) {
    throw new BadRequestException(`${field} must be text of ${min} to ${max} characters`);
  }
  return trimmed;
}

/** A month that has begun, by default the current one. Nothing can be sold, counted or billed in the future. */
export function periodUpToNow(value: unknown, now: Date = new Date()): string {
  const current = currentPeriod(now);
  if (value === undefined || value === null) return current;
  if (!isPeriod(value)) throw new BadRequestException('The period must have the form YYYY-MM');
  if (value > current) throw new BadRequestException(`Period ${value} has not begun`);
  return value;
}

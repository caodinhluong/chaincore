import { BadRequestException } from '@nestjs/common';
import { currentPeriod, isPeriod, today } from './period.engine';

/** PostgreSQL INT, the type of every id and unit count. */
const MAX_INT = 2_147_483_647;
/** Far above any real stock, far below where a sum of quantities loses precision. */
const MAX_QUANTITY = 1_000_000_000;

/** Far above any invoice, and still exact as a JavaScript number. */
const MAX_MONEY = 1_000_000_000_000_000;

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

/** The code of a partner or store. It becomes part of invoice numbers and file names. */
export function code(body: Body, field: string): string {
  const value = text(body, field, 2, 20).toUpperCase();
  if (!/^[A-Z0-9]+(-[A-Z0-9]+)*$/.test(value)) {
    throw new BadRequestException(`${field} may contain letters, digits and single hyphens`);
  }
  return value;
}

export function email(body: Body, field: string): string {
  const value = text(body, field, 3, 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+$/.test(value)) throw new BadRequestException(`${field} must be an email address`);
  return value;
}

/** A limit in percent. Differences are rounded to one decimal, so a limit with more would never be met exactly. */
export function percent(body: Body, field: string): number {
  const value = quantity(body, field);
  if (value > 50 || Math.round(value * 10) / 10 !== value) {
    throw new BadRequestException(`${field} must be a percentage from 0 to 50 with at most one decimal`);
  }
  return value;
}

/** A share such as 0.06 for 6 %. */
export function rate(body: Body, field: string): number {
  const value = quantity(body, field);
  if (value > 0.5) throw new BadRequestException(`${field} must be a share from 0 to 0.5, for example 0.06 for 6%`);
  return value;
}

export function wholeAmount(body: Body, field: string): number {
  const value = quantity(body, field);
  if (!Number.isInteger(value)) throw new BadRequestException(`${field} must be a whole number`);
  return value;
}

/** An amount of money. An invoice can be more than a PostgreSQL INT. */
export function money(body: Body, field: string, min: number): number {
  const value = body[field];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > MAX_MONEY) {
    throw new BadRequestException(`${field} must be a whole number from ${min} to ${MAX_MONEY}`);
  }
  return value;
}

export function days(body: Body, field: string): number {
  const value = body[field];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 365) {
    throw new BadRequestException(`${field} must be a whole number of days from 0 to 365`);
  }
  return value;
}

/** A day YYYY-MM-DD that exists and is not in the future. */
export function dateUpToToday(body: Body, field: string, now: Date = new Date()): string {
  const value = body[field];
  const parsed = typeof value === 'string' && /^20\d{2}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : null;
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new BadRequestException(`${field} must be a date like 2026-12-31`);
  }
  if (value > today(now)) throw new BadRequestException(`${field} must not be in the future`);
  return value;
}

/** A password as typed. Never trimmed, and never part of an error message. */
export function secret(body: Body, field: string): string {
  const value = body[field];
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024) {
    throw new BadRequestException(`${field} is required`);
  }
  return value;
}

export function newPassword(body: Body, field: string, email: string): string {
  const value = secret(body, field);
  if (value.length < 12) throw new BadRequestException(`${field} must have at least 12 characters`);
  const name = email.split('@')[0];
  if ((name.length > 3 && value.toLowerCase().includes(name)) || new Set(value).size < 5) {
    throw new BadRequestException(`${field} is too easy to guess`);
  }
  return value;
}

/** The value of a field, or null when a PATCH leaves it out. */
export const given = <T>(body: Body, field: string, read: () => T): T | null =>
  body[field] === undefined ? null : read();

/** A month for a change of the catalog: the running one, which is the default, or one of the next twelve. */
export function periodFromNow(value: unknown, field: string, now: Date = new Date()): string {
  const current = currentPeriod(now);
  if (value === undefined || value === null) return current;
  if (!isPeriod(value)) throw new BadRequestException(`${field} must have the form YYYY-MM`);
  if (value < current) throw new BadRequestException(`${field} must not lie in the past: ended months keep their recipes`);
  if (value > `${Number(current.slice(0, 4)) + 1}${current.slice(4)}`) {
    throw new BadRequestException(`${field} must lie within the next 12 months`);
  }
  return value;
}

/** A month that has begun, by default the current one. Nothing can be sold, counted or billed in the future. */
export function periodUpToNow(value: unknown, now: Date = new Date()): string {
  const current = currentPeriod(now);
  if (value === undefined || value === null) return current;
  if (!isPeriod(value)) throw new BadRequestException('The period must have the form YYYY-MM');
  if (value > current) throw new BadRequestException(`Period ${value} has not begun`);
  return value;
}

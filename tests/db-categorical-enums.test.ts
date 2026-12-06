/**
 * Categorical columns get a domain (DB concepts review 2026-12-05, F3).
 *
 * Notification.type, AuditLog.action and AuditLog.entityType were free text, so a typo in code
 * silently created a new "kind" of notification or audit entry that no client or report knew. They
 * are now PostgreSQL enum types. The writes below use raw SQL so they reach the database without
 * the Prisma client's own type checks: the database itself must refuse a value outside the domain.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('resend', () => ({
  Resend: class {
    emails = { send: vi.fn(() => Promise.resolve({ data: { id: 'email_test' }, error: null })) };
  },
}));

const { prisma } = await import('../src/db/prisma.js');
const { redisConnection } = await import('../src/infra/redis.js');
const { takeViolations } = await import('../src/middleware/response-contract.js');
const { NotificationType } = await import('../src/openapi/schemas.js');
const { seedWorld } = await import('./helpers/world.js');

type World = Awaited<ReturnType<typeof seedWorld>>;
let w: World;

beforeAll(async () => {
  await prisma.$connect();
});

beforeEach(async () => {
  w = await seedWorld();
});

afterEach(() => {
  expect(takeViolations()).toEqual([]);
});

afterAll(async () => {
  await prisma.$disconnect();
  redisConnection.disconnect();
});

/** The labels of a PostgreSQL enum type, in declaration order. */
async function enumLabels(typeName: string): Promise<string[]> {
  const rows = await prisma.$queryRawUnsafe<Array<{ label: string }>>(
    `SELECT e.enumlabel AS label FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
     WHERE t.typname = $1 ORDER BY e.enumsortorder`,
    typeName,
  );
  return rows.map((r) => r.label);
}

describe('Notification.type', () => {
  // The value is written into the SQL as a literal, not bound as a parameter: Prisma binds a string
  // parameter as text, which PostgreSQL refuses for an enum column whatever the value.
  const insertNotification = (id: string, type: string) =>
    prisma.$executeRawUnsafe(
      `INSERT INTO "Notification" ("id", "userId", "type", "title", "message") VALUES ($1, $2, '${type}', 'T', 'M')`,
      id,
      w.buyer.id,
    );

  it('refuses a type outside the domain', async () => {
    await expect(insertNotification('notif-enum-probe', 'BID_OUTBIDD')).rejects.toThrow(/invalid input value for enum/);
  });

  it('accepts a type inside it, written the same way', async () => {
    await expect(insertNotification('notif-enum-control', 'BID_OUTBID')).resolves.toBe(1);
  });

  it('has exactly the values the API publishes', async () => {
    expect([...(await enumLabels('NotificationType'))].sort()).toEqual([...NotificationType.options].sort());
  });
});

describe('AuditLog.action and AuditLog.entityType', () => {
  const insertAudit = (id: string, action: string, entityType: string) =>
    prisma.$executeRawUnsafe(
      `INSERT INTO "AuditLog" ("id", "action", "entityType", "entityId") VALUES ($1, '${action}', '${entityType}', 'x')`,
      id,
    );

  it('refuses an action outside the domain', async () => {
    await expect(insertAudit('audit-action-probe', 'LISTING_APROVED', 'Listing')).rejects.toThrow(/invalid input value for enum/);
  });

  it('refuses an entity type outside the domain', async () => {
    await expect(insertAudit('audit-entity-probe', 'LISTING_APPROVED', 'Listings')).rejects.toThrow(/invalid input value for enum/);
  });

  it('accepts an action and entity type inside them, written the same way', async () => {
    await expect(insertAudit('audit-control', 'LISTING_APPROVED', 'Listing')).resolves.toBe(1);
  });

  it('names only real tables as entity types', async () => {
    const tables = await prisma.$queryRawUnsafe<Array<{ name: string }>>(
      `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public'`,
    );
    const names = new Set(tables.map((t) => t.name));
    const labels = await enumLabels('AuditEntityType');
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) expect(names.has(label), label).toBe(true);
  });
});

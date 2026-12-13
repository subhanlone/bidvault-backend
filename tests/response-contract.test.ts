/**
 * BV-016: the violation tracker dedupes by (operation, status) and never grows without
 * bound. Exercised directly against the middleware with hand-built req/res rather than a
 * full app + database — the thing under test is bookkeeping, not routing, and the app is
 * currently violation-free, so there is no real endpoint left to misbehave on demand.
 *
 * The 100-entry cap itself is not exercised here: the API publishes 43 operations with a
 * handful of statuses each, so reaching 100 *distinct* (operation, status) violations
 * simultaneously is not reachable through this API's real surface — it is a backstop against
 * a future with more operations, not a limit this suite can trigger honestly.
 */
import { describe, expect, it, vi } from 'vitest';
import express, { Router, type Request, type Response } from 'express';
import request from 'supertest';
import { contractMount, responseContract, takeViolations, violationCount } from '../src/middleware/response-contract.js';
import { errorHandler } from '../src/middleware/error-handler.js';

function fakeExchange(statusCode: number) {
  const req = { method: 'GET', baseUrl: '/api/v1', route: { path: '/health' } } as unknown as Request;
  const res = { statusCode, json: () => res } as unknown as Response;
  return { req, res };
}

describe('response-contract violation tracking', () => {
  it('dedupes repeated drift on the same (operation, status) and drains on takeViolations', () => {
    takeViolations(); // leftover from another test file importing the same module singleton
    const middleware = responseContract();
    // Missing every field HealthDto requires -- guaranteed to fail its schema regardless of
    // what the real handler happens to serve today.
    const badBody = { nothing: 'here' };

    for (let i = 0; i < 3; i++) {
      const { req, res } = fakeExchange(200);
      middleware(req, res, () => {});
      res.json(badBody);
    }

    expect(violationCount()).toBe(1);

    const drained = takeViolations();
    expect(drained).toHaveLength(1);
    expect(drained[0]).toContain('GET /health 200 does not match its schema');
    expect(violationCount()).toBe(0);
  });

  it('tracks two different statuses on the same operation as two entries', () => {
    takeViolations();
    const middleware = responseContract();
    const badBody = { nothing: 'here' };

    // 200 fails HealthDto's schema; 201 is a success status GET /health does not document at
    // all -- two different violation branches in check(), and two different dedupe keys.
    for (const statusCode of [200, 201]) {
      const { req, res } = fakeExchange(statusCode);
      middleware(req, res, () => {});
      res.json(badBody);
    }

    expect(violationCount()).toBe(2);
    takeViolations();
  });
});

/**
 * A route inside a router mounted at a prefix, the way app.ts mounts every module. When the
 * handler throws, errorHandler answers after Express has left the router and reset req.baseUrl;
 * the operation must still be known as the mounted one, not the route path alone.
 */
function mountedApp(handler: (req: Request, res: Response) => void) {
  const app = express();
  app.use(express.json());
  app.use(responseContract());
  const router = Router();
  router.post('/seller-verifications/:id/approve', handler);
  app.use('/api/v1/admin', contractMount, router);
  app.use(errorHandler);
  return app;
}

describe('the operation of a route inside a mounted router', () => {
  it('a 500 from errorHandler records no violation (500s are not in the contract)', async () => {
    takeViolations();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const app = mountedApp(() => {
      throw new Error('boom');
    });

    const res = await request(app).post('/api/v1/admin/seller-verifications/abc/approve').send({});
    expect(res.status).toBe(500);
    expect(takeViolations()).toEqual([]);
    errors.mockRestore();
  });

  it('a normal answer is still checked against the mounted operation', async () => {
    takeViolations();
    const app = mountedApp((_req, res) => {
      res.json({ success: true, data: { status: 'NOT-A-STATUS' } });
    });

    expect((await request(app).post('/api/v1/admin/seller-verifications/abc/approve').send({})).status).toBe(200);
    const drained = takeViolations();
    expect(drained).toHaveLength(1);
    expect(drained[0]).toContain('POST /admin/seller-verifications/{id}/approve 200 does not match its schema');
  });
});

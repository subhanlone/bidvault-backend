import { Router } from 'express';
import { prisma } from '../../db/prisma.js';
import { asyncHandler } from '../../utils/async-handler.js';
import { fail, ok } from '../../utils/response.js';
import { requireAuth } from '../../middleware/auth.js';

const router = Router();

router.get(
  '/',
  requireAuth(),
  asyncHandler(async (req, res) => {
    const notifications = await prisma.notification.findMany({
      where: { userId: req.auth!.userId },
      orderBy: [{ isRead: 'asc' }, { createdAt: 'desc' }],
      take: 50,
    });
    ok(res, notifications.map(n => ({
      id: n.id,
      type: n.type,
      title: n.title,
      message: n.message,
      isRead: n.isRead,
      createdAt: n.createdAt.toISOString(),
    })));
  }),
);

router.post(
  '/:notificationId/read',
  requireAuth(),
  asyncHandler(async (req, res) => {
    // Only an unread one is changed, so readAt keeps the first time it was read. Reading it again
    // changes nothing and still answers 200; a notification that is not the caller's answers 404.
    const updated = await prisma.notification.updateMany({
      where: { id: req.params.notificationId, userId: req.auth!.userId, isRead: false },
      data: { isRead: true, readAt: new Date() },
    });
    if (updated.count === 0) {
      const mine = await prisma.notification.count({
        where: { id: req.params.notificationId, userId: req.auth!.userId },
      });
      if (mine === 0) {
        fail(res, 'Notification not found.', 404);
        return;
      }
    }
    ok(res, { id: req.params.notificationId, isRead: true });
  }),
);

router.post(
  '/read-all',
  requireAuth(),
  asyncHandler(async (req, res) => {
    await prisma.notification.updateMany({
      where: { userId: req.auth!.userId, isRead: false },
      data: { isRead: true, readAt: new Date() },
    });
    ok(res, { message: 'All notifications marked as read.' });
  }),
);

export default router;

import { Router, Response } from 'express';
import { AuthenticatedRequest } from '../auth.js';
import { storage } from '../storage.js';
import { getDatabaseStatus } from '../mysql.js';
import { oltStore } from '../olt/store.js';
import { asyncHandler } from './helpers.js';

/** Pengaturan > Status Database (khusus superadmin). Tidak pernah mengirim password database. */
const router = Router();

router.get(
  '/database',
  asyncHandler(async (_req: AuthenticatedRequest, res: Response) => {
    const db = await getDatabaseStatus();
    const h = storage.getHealth();
    res.json({
      success: true,
      data: {
        ...db,
        app: {
          ready: h.mode !== 'uninitialized',
          pendingWrites: h.pendingWrites,
          failedWrites: h.failedWrites,
          lastWriteError: h.lastWriteError,
          cached: {
            users: storage.getUsers().length,
            routers: storage.getRouters().length,
            auditLogs: storage.getAuditLogs().length,
          },
          oltLastLoadedAt: oltStore.lastLoadedAt || null,
        },
      },
    });
  })
);

export default router;

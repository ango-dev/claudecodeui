import express from 'express';
import type { Request, Response } from 'express';

import { startFilePlacesProcess } from '@/modules/file-places/file-places.service.js';
import { forwardToPluginServer } from '@/modules/plugins/index.js';

const router = express.Router();

/** Every call goes to the file-places process as it is; it checks what it is asked (see process/main.ts). */
router.all('/rpc/*', async (req: Request, res: Response, next) => {
  try {
    const route = (req.params as Record<string, string>)['0'] ?? '';
    forwardToPluginServer(req, res, next, { port: await startFilePlacesProcess(), path: route });
  } catch (error) {
    next(error);
  }
});

export default router;

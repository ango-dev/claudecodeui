import express from 'express';
import type { Request, Response } from 'express';

import { chatSchedulesService } from '@/modules/scheduled-messages/services/chat-schedules.service.js';
import type { ChatScheduleInput } from '@/modules/scheduled-messages/services/chat-schedules.service.js';
import {
  getDispatcherRuntime,
  requestQueuedMessageDispatch,
} from '@/modules/scheduled-messages/services/scheduled-message-dispatcher.service.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

function readUserId(request: Request): number {
  const userId = Number((request as Request & { user?: { id?: number | string } }).user?.id);
  if (!Number.isInteger(userId)) {
    throw new AppError('Authenticated user is required.', { code: 'USER_REQUIRED', statusCode: 401 });
  }
  return userId;
}

/** The body as it came; the service checks each field. */
const readInput = (request: Request): ChatScheduleInput => (request.body ?? {}) as ChatScheduleInput;

const router = express.Router();

router.get('/', asyncHandler(async (req: Request, res: Response) => {
  res.json(createApiSuccessResponse(chatSchedulesService.list(readUserId(req))));
}));

router.post('/', asyncHandler(async (req: Request, res: Response) => {
  res.status(201).json(createApiSuccessResponse(chatSchedulesService.create(readUserId(req), readInput(req))));
}));

router.put('/:id', asyncHandler(async (req: Request, res: Response) => {
  res.json(createApiSuccessResponse(chatSchedulesService.update(readUserId(req), String(req.params.id), readInput(req))));
}));

router.put('/:id/paused', asyncHandler(async (req: Request, res: Response) => {
  const paused: unknown = req.body?.paused;
  if (typeof paused !== 'boolean') {
    throw new AppError('paused must be a boolean.', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
  }
  res.json(createApiSuccessResponse(chatSchedulesService.setPaused(readUserId(req), String(req.params.id), paused)));
}));

router.post('/:id/run', asyncHandler(async (req: Request, res: Response) => {
  chatSchedulesService.runNow(readUserId(req), String(req.params.id), getDispatcherRuntime(), requestQueuedMessageDispatch);
  res.status(202).json(createApiSuccessResponse({ started: true }));
}));

router.delete('/:id', asyncHandler(async (req: Request, res: Response) => {
  chatSchedulesService.delete(readUserId(req), String(req.params.id));
  res.json(createApiSuccessResponse({ deleted: true }));
}));

export default router;

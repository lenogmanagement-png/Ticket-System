import { Router as ExpressRouter } from 'express';

export const asyncHandler = (handler) => (req, res, next) => {
  Promise.resolve().then(() => handler(req, res, next)).catch(next);
};

// Express 4 does not forward rejected async route handlers to error middleware.
export function Router() {
  const router = ExpressRouter();
  for (const method of ['get', 'post', 'patch', 'put', 'delete']) {
    const register = router[method].bind(router);
    router[method] = (path, ...handlers) => register(path, ...handlers.map(asyncHandler));
  }
  return router;
}

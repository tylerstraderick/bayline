import { existsSync } from 'node:fs';
import path from 'node:path';
import express, { Router, type Request, type Response, type NextFunction } from 'express';
import { csrfProtection, requireCompany } from './auth/middleware';
import { sessionMiddleware } from './auth/session';
import { config } from './config';
import { HttpError, errorHandler } from './lib/http';
import { absencesRouter } from './routes/absences';
import { authRouter } from './routes/auth';
import { bookingsRouter, diaryRouter, techniciansRouter } from './routes/bookings';
import { customersRouter } from './routes/customers';
import { customerSmsRouter, smsWebhookRouter } from './routes/sms';
import { remindersRouter } from './routes/reminders';
import { rotaRouter } from './routes/rota';
import { teamRouter } from './routes/team';
import { dashboardRouter, headerRouter } from './routes/dashboard';
import { estimatesRouter } from './routes/estimates';
import { invoicesRouter } from './routes/invoices';
import { jobCardsRouter, jobPhotosRouter } from './routes/job-cards';
import { documentsRouter } from './routes/documents';
import { purchaseOrdersRouter } from './routes/purchase-orders';
import { stockRouter } from './routes/stock';
import { supplierConnectionsRouter } from './routes/supplier-connections';
import { supplierInvoicesRouter } from './routes/supplier-invoices';
import { suppliersRouter } from './routes/suppliers';
import { moneyRouter } from './routes/money';
import { searchRouter } from './routes/search';
import { vehiclesRouter } from './routes/vehicles';
import { workshopBoardRouter } from './routes/workshop-board';

/** Built React app. In dist/ the server lives at dist/server/app.js, so the client is ../client. */
const CLIENT_DIR = path.resolve(__dirname, '..', 'client');

export function createApp() {
  const { BASE_PATH, TRUST_PROXY } = config();
  const app = express();
  app.disable('x-powered-by');
  // cPanel/Passenger and most hosts put Apache/nginx in front of Node: needed for req.ip and secure cookies.
  if (TRUST_PROXY) app.set('trust proxy', 1);

  // Accept requests with or without the BASE_PATH prefix, so the app works whether or not the proxy strips it.
  if (BASE_PATH) {
    app.use((req: Request, _res: Response, next: NextFunction) => {
      if (req.url === BASE_PATH) req.url = '/';
      else if (req.url.startsWith(`${BASE_PATH}/`) || req.url.startsWith(`${BASE_PATH}?`)) req.url = req.url.slice(BASE_PATH.length);
      next();
    });
  }

  app.use((_req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'X-Frame-Options': 'DENY',
    });
    next();
  });

  // Provider webhooks: no session or CSRF; each handler authenticates the caller by signature.
  app.use('/api/webhooks', smsWebhookRouter);
  app.use('/api', apiRouter());

  if (existsSync(CLIENT_DIR)) {
    // Vite emits content-hashed files under /assets: cache them hard. Must come before the general handler.
    app.use('/assets', express.static(path.join(CLIENT_DIR, 'assets'), { immutable: true, maxAge: '1y', fallthrough: false }));
    app.use(express.static(CLIENT_DIR, { index: false, maxAge: '1h' }));
    // SPA fallback: every other GET serves index.html and React Router takes over.
    app.get(/.*/, (_req, res) => {
      res.set('Cache-Control', 'no-cache');
      res.sendFile(path.join(CLIENT_DIR, 'index.html'));
    });
  }

  app.use(errorHandler);
  return app;
}

function apiRouter() {
  const api = Router();
  api.use(express.json({ limit: '1mb' }));
  api.use(sessionMiddleware());
  api.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  api.use(csrfProtection);

  api.get('/health', (_req, res) => {
    res.json({ ok: true });
  });
  api.use('/auth', authRouter);

  // Everything below requires a signed-in user with an active company.
  const app = Router();
  app.use(requireCompany());
  app.use('/header', headerRouter);
  app.use('/dashboard', dashboardRouter);
  app.use('/diary', diaryRouter);
  app.use('/bookings', bookingsRouter);
  app.use('/technicians', techniciansRouter);
  app.use('/customers/:id/sms', customerSmsRouter);
  app.use('/reminders', remindersRouter);
  app.use('/customers', customersRouter);
  app.use('/vehicles', vehiclesRouter);
  app.use('/estimates', estimatesRouter);
  app.use('/job-cards', jobCardsRouter);
  app.use('/job-photos', jobPhotosRouter);
  app.use('/workshop-board', workshopBoardRouter);
  app.use('/invoices', invoicesRouter);
  app.use('/documents', documentsRouter);
  app.use('/stock', stockRouter);
  app.use('/suppliers', suppliersRouter);
  app.use('/purchase-orders', purchaseOrdersRouter);
  app.use('/supplier-invoices', supplierInvoicesRouter);
  app.use('/supplier-connections', supplierConnectionsRouter);
  app.use('/money', moneyRouter);
  app.use('/search', searchRouter);
  app.use('/team', teamRouter);
  app.use('/absences', absencesRouter);
  app.use('/rota', rotaRouter);
  api.use(app);

  api.use((_req, _res, next) => next(new HttpError(404, 'Not found.')));
  return api;
}

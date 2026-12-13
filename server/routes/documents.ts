import { Router, type Request } from 'express';
import { z } from 'zod';
import type { DocumentData, DocumentEmail, DocumentResponse, DocumentType } from '../../shared/api';
import { ROLE_GROUPS } from '../../shared/domain';
import { company, requireRole, userId } from '../auth/middleware';
import { db } from '../db';
import { isoTimestamp } from '../db/sql';
import { audit } from '../lib/audit';
import { documentFilename, loadDocument } from '../lib/documents';
import { HttpError, idParam, parseBody } from '../lib/http';
import { issueInvoice, lockInvoice } from '../lib/invoices';
import { mailEnabled, sendMail } from '../lib/mailer';
import { renderDocumentPdf } from '../lib/pdf';

// Port of print-document.php, document-pdf.php and email-document.php.
// /api/documents/estimate/:bookingId and /api/documents/invoice/:invoiceId
export const documentsRouter = Router();

function documentType(req: Request): DocumentType {
  const type = req.params.type;
  if (type !== 'estimate' && type !== 'invoice') throw new HttpError(404, 'Document not found.');
  return type;
}

const gbp = (value: number) => `£${value.toFixed(2)}`;

function defaultEmail(document: DocumentData) {
  const subject = `${document.title} ${document.reference} from ${document.company.name}`;
  const lines = [
    `Hello ${document.customer.name},`,
    '',
    `Please find attached ${document.title.toLowerCase()} ${document.reference} for ${document.vehicle.registration} (${document.vehicle.make_model}).`,
    '',
    document.type === 'invoice'
      ? `Amount due: ${gbp(document.balance ?? document.totals.total)}${document.termsLabel.startsWith('Due ') ? `, due ${document.termsLabel.slice(4)}` : ''}.`
      : `Total: ${gbp(document.totals.total)} including VAT. Please reply to let us know if you would like us to go ahead.`,
    '',
    'Kind regards,',
    document.company.name,
  ];
  return { to: document.customer.email ?? '', subject, message: lines.join('\n') };
}

/** What sending will also change, shown before the user sends. */
async function sendEffect(type: DocumentType, id: number, companyId: number): Promise<string | null> {
  if (type === 'invoice') {
    const invoice = await db().selectFrom('invoices').select('status').where('id', '=', id).where('company_id', '=', companyId).executeTakeFirst();
    return invoice?.status === 'draft' ? 'This invoice is still a draft. Sending it issues the invoice, and its lines can then no longer be changed.' : null;
  }
  const booking = await db()
    .selectFrom('bookings')
    .select('authorisation_status')
    .where('id', '=', id)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  return booking?.authorisation_status === 'not_sent' ? 'Sending marks the estimate as sent to the customer.' : null;
}

documentsRouter.get('/:type/:id', async (req, res) => {
  const type = documentType(req);
  const id = idParam(req);
  const companyId = company(req).id;
  const document = await loadDocument(type, id, companyId);
  const emails: DocumentEmail[] = await db()
    .selectFrom('document_emails as e')
    .leftJoin('users as u', 'u.id', 'e.sent_by')
    .select(['e.id', 'e.recipient', 'e.subject', 'e.status', 'e.error_message', 'u.name as sent_by', isoTimestamp('e.created_at').as('created_at')])
    .where('e.company_id', '=', companyId)
    .where('e.document_type', '=', type)
    .where('e.document_id', '=', id)
    .orderBy('e.created_at', 'desc')
    .orderBy('e.id', 'desc')
    .execute();
  const body: DocumentResponse = {
    document,
    emails,
    mailEnabled: mailEnabled(),
    email: defaultEmail(document),
    sendEffect: await sendEffect(type, id, companyId),
  };
  res.json(body);
});

documentsRouter.get('/:type/:id/pdf', async (req, res) => {
  const document = await loadDocument(documentType(req), idParam(req), company(req).id);
  const pdf = await renderDocumentPdf(document);
  const disposition = req.query.download ? 'attachment' : 'inline';
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Length': String(pdf.length),
    'Content-Disposition': `${disposition}; filename="${documentFilename(document)}"`,
  });
  res.send(pdf);
});

const emailSchema = z.object({
  to: z.email({ message: 'Enter a valid email address.' }).max(190),
  subject: z.string().trim().min(1, 'Enter a subject.').max(255),
  message: z.string().trim().min(1, 'Write a message.').max(5000),
});

/**
 * Emails the PDF. Sending moves the job on: an estimate becomes "sent"; a draft invoice is issued. Those changes,
 * the PDF and the send happen in one transaction, so a failed send leaves nothing half-done. Every attempt is
 * logged in document_emails.
 */
documentsRouter.post('/:type/:id/email', requireRole(ROLE_GROUPS.frontDesk), async (req, res) => {
  const type = documentType(req);
  const id = idParam(req);
  const input = parseBody(emailSchema, req);
  const companyId = company(req).id;
  const log = (status: 'sent' | 'failed', error: string | null = null) =>
    db()
      .insertInto('document_emails')
      .values({
        company_id: companyId,
        document_type: type,
        document_id: id,
        recipient: input.to,
        subject: input.subject,
        status,
        error_message: error?.slice(0, 500) ?? null,
        sent_by: userId(req),
      })
      .execute();

  try {
    await db()
      .transaction()
      .execute(async (trx) => {
        if (type === 'invoice') {
          const invoice = await lockInvoice(trx, companyId, id);
          if (invoice.status === 'void') throw new HttpError(409, 'This invoice has been voided.');
          if (invoice.status === 'draft') {
            if (invoice.total <= 0) throw new HttpError(422, 'Add at least one charged line before sending the invoice.');
            await issueInvoice(trx, companyId, id);
          }
        } else {
          await trx
            .updateTable('bookings')
            .set({ authorisation_status: 'sent' })
            .where('id', '=', id)
            .where('company_id', '=', companyId)
            .where('authorisation_status', '=', 'not_sent')
            .execute();
        }
        const document = await loadDocument(type, id, companyId, trx);
        const pdf = await renderDocumentPdf(document);
        await sendMail({
          to: input.to,
          subject: input.subject,
          text: input.message,
          attachments: [{ filename: documentFilename(document), content: pdf, contentType: 'application/pdf' }],
        });
        await audit(req, `${type}.emailed`, type, id, trx);
      });
  } catch (error) {
    // Validation/state problems are the user's to fix; anything else is a delivery failure worth logging.
    if (error instanceof HttpError && error.status !== 503) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    await log('failed', reason);
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, `The email could not be sent: ${reason}`);
  }
  await log('sent');
  res.status(201).json({ ok: true, message: `${type === 'invoice' ? 'Invoice' : 'Estimate'} emailed to ${input.to}.` });
});

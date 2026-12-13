// Renders a sample invoice PDF for checking the layout without a database:
//   npx tsx scripts/sample-pdf.ts out.pdf [lines]
import { writeFile } from 'node:fs/promises';
import type { DocumentData } from '../shared/api';
import { lineTotals } from '../shared/domain';
import { renderDocumentPdf } from '../server/lib/pdf';

const [out = 'sample.pdf', lineCount = '6'] = process.argv.slice(2);
const items = Array.from({ length: Number(lineCount) }, (_, index) => ({
  item_type: (index % 3 === 0 ? 'labour' : 'part') as 'labour' | 'part',
  description:
    index === 1
      ? 'Front brake pads and discs, including removal of seized caliper slider pins and a full brake fluid flush'
      : `Line item ${index + 1}`,
  quantity: index % 4 === 0 ? 1.5 : 1,
  unit_price: 20 + index * 7.25,
  vat_rate: 20,
}));
const totals = lineTotals(items);

const sample: DocumentData = {
  type: 'invoice',
  title: 'Invoice',
  id: 1,
  bookingId: 1,
  reference: 'INV-2026-00042',
  statusLabel: 'Draft',
  draft: true,
  dateLabel: '2 October 2026',
  termsLabel: 'Not yet issued',
  company: { name: 'Bayline Garage' },
  customer: { name: 'Alex Johnson', email: 'alex.johnson@example.com', phone: '07710 123456' },
  vehicle: { registration: 'AJ69 LXR', make_model: 'VW Golf', mileage: 36420 },
  jobType: 'Full service and brakes',
  items,
  totals,
  paid: 50,
  balance: totals.total - 50,
  notes: null,
};

renderDocumentPdf(sample).then((pdf) => writeFile(out, pdf)).then(() => console.log(`Wrote ${out}`));

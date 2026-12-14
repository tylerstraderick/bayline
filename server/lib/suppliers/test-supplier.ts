import { randomBytes } from 'node:crypto';
import { normalisePartNumber } from '../../../shared/domain';
import { todayLocal } from '../time';
import { SupplierApiError, type CatalogPart, type SupplierAdapter, type SupplierCredentials } from './adapter';

// The made-up "Test Motor Factors" (SUPPLIER_TEST_PROVIDER=on, development and tests). Any account number works; the
// API key "invalid" is refused, so a revoked account can be tried out. Part numbers match the fake invoice reader's.
// Orders are delivered and invoiced as soon as they're checked; a real supplier reports placed and dispatched first.

const CATALOGUE: CatalogPart[] = [
  { part_number: 'BP-1001', description: 'Front brake pad set', brand: 'Mintex', unit_cost: 24.5, available: 12, delivery: null },
  { part_number: 'BP-1002', description: 'Rear brake pad set', brand: 'Mintex', unit_cost: 21, available: 8, delivery: null },
  { part_number: 'BD-3001', description: 'Front brake discs (pair)', brand: 'Brembo', unit_cost: 58, available: 4, delivery: null },
  { part_number: 'OF-220', description: 'Oil filter', brand: 'Bosch', unit_cost: 6.5, available: 40, delivery: null },
  { part_number: 'OF-221', description: 'Oil filter (diesel)', brand: 'Mann', unit_cost: 7.2, available: 25, delivery: null },
  { part_number: 'AF-410', description: 'Air filter', brand: 'Bosch', unit_cost: 9.8, available: 15, delivery: null },
  { part_number: 'CF-510', description: 'Cabin filter', brand: 'Bosch', unit_cost: 11.4, available: 9, delivery: null },
  { part_number: 'WB-55', description: 'Wiper blade 22in', brand: 'Bosch Aerotwin', unit_cost: 6, available: 30, delivery: null },
  { part_number: 'WB-60', description: 'Wiper blade 24in', brand: 'Bosch Aerotwin', unit_cost: 6.5, available: 22, delivery: null },
  { part_number: 'SP-77', description: 'Spark plug (iridium)', brand: 'NGK', unit_cost: 8.9, available: 60, delivery: null },
  { part_number: 'EO-5W30', description: 'Engine oil 5W-30 5L', brand: 'Castrol', unit_cost: 27.5, available: 18, delivery: null },
  { part_number: 'BL-H7', description: 'Headlight bulb H7', brand: 'Osram', unit_cost: 4.2, available: 50, delivery: null },
  { part_number: 'BT-096', description: 'Battery 096', brand: 'Varta', unit_cost: 72, available: 0, delivery: null },
].map((part) => ({ ...part, delivery: part.available ? 'Next van 2:30pm' : 'Back in stock tomorrow' }));

const words = (value: string) => value.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

function checkCredentials(credentials: SupplierCredentials) {
  if (!credentials.account_number?.trim()) throw new SupplierApiError('auth', 'Enter the trade account number.');
  if (!credentials.api_key?.trim() || credentials.api_key.trim().toLowerCase() === 'invalid') {
    throw new SupplierApiError('auth', 'Test Motor Factors refused the API key.');
  }
}

const catalogPart = (partNumber: string) => CATALOGUE.find((part) => normalisePartNumber(part.part_number) === normalisePartNumber(partNumber));
const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

export const testSupplier: SupplierAdapter = {
  async verify(credentials) {
    checkCredentials(credentials);
    return { account_name: `Test Motor Factors · account ${credentials.account_number!.trim().toUpperCase()}` };
  },

  async search(credentials, query) {
    checkCredentials(credentials);
    const key = normalisePartNumber(query.text);
    const wanted = words(query.text);
    return CATALOGUE.filter((part) => {
      if (key && normalisePartNumber(part.part_number) === key) return true;
      const haystack = words(`${part.part_number} ${part.description} ${part.brand ?? ''}`);
      return wanted.every((word) => haystack.some((candidate) => candidate.startsWith(word)));
    }).map((part) => ({ ...part }));
  },

  async placeOrder(credentials, order) {
    checkCredentials(credentials);
    for (const line of order.lines) {
      if (!catalogPart(line.part_number)) throw new SupplierApiError('rejected', `Test Motor Factors doesn't list part ${line.part_number}.`);
    }
    return { reference: `TMF-ORD-${randomBytes(3).toString('hex').toUpperCase()}`, expected_at: todayLocal() };
  },

  async orderUpdate(credentials, order) {
    checkCredentials(credentials);
    const lines = order.lines.map((line) => ({
      line_type: 'part' as const,
      part_number: line.part_number,
      description: catalogPart(line.part_number)?.description ?? line.description,
      quantity: line.quantity,
      unit_cost: catalogPart(line.part_number)?.unit_cost ?? line.unit_cost,
      vat_rate: 20,
    }));
    const net = round2(lines.reduce((sum, line) => sum + line.quantity * line.unit_cost, 0));
    const vat = round2(net * 0.2);
    return {
      status: 'delivered',
      note: 'Delivered by van today.',
      expected_at: null,
      invoices: [
        {
          document_type: 'invoice',
          supplier_name: 'Test Motor Factors Ltd',
          supplier_account: credentials.account_number!.trim().toUpperCase(),
          invoice_number: order.reference.replace('ORD', 'INV'),
          invoice_date: todayLocal(),
          order_reference: order.our_reference,
          lines,
          net_total: net,
          vat_total: vat,
          gross_total: round2(net + vat),
        },
      ],
    };
  },
};

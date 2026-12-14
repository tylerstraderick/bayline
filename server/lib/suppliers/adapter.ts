import type { SupplierOrderStatus } from '../../../shared/domain';
import type { InvoiceExtraction } from '../invoice-reader';

// What every supplier integration provides. One adapter per provider (NAPA, Euro Car Parts, the test supplier);
// lib/supplier-connections.ts picks it and handles credentials, errors and the database. Adapters never touch the
// database and never see another garage's credentials: they are given one connection's details per call.

/** The trade account details the garage entered (SUPPLIER_PROVIDER_INFO fields), decrypted. */
export type SupplierCredentials = Record<string, string>;

export interface CatalogPart {
  part_number: string;
  description: string;
  brand: string | null;
  /** The garage's trade price, excluding VAT. */
  unit_cost: number;
  /** Units the supplier's branch has now, when it says. */
  available: number | null;
  /** When it can be delivered, in the supplier's words ("Next van 2:30pm"). */
  delivery: string | null;
}

export interface SupplierOrderLine {
  part_number: string;
  description: string;
  quantity: number;
  unit_cost: number;
}

export interface SupplierOrder {
  /** Our purchase order reference (PO-000012), quoted on the supplier's invoice. */
  our_reference: string;
  lines: SupplierOrderLine[];
  notes: string | null;
}

export interface PlacedOrder {
  /** The supplier's own order number. */
  reference: string;
  /** Expected delivery date (YYYY-MM-DD), when the supplier gives one. */
  expected_at: string | null;
}

export interface OrderUpdate {
  status: SupplierOrderStatus;
  note: string | null;
  expected_at: string | null;
  /** Invoices the supplier has issued for the order, when it sends them electronically. Passed through tidy(). */
  invoices: InvoiceExtraction[];
}

/**
 * auth: the supplier refused the account details (the connection is marked failed until the owner reconnects).
 * unavailable: the supplier couldn't be reached or failed; try again later.
 * rejected: the supplier understood the request and said no (unknown part, nothing in stock…); the message says why.
 */
export class SupplierApiError extends Error {
  constructor(
    readonly kind: 'auth' | 'unavailable' | 'rejected',
    message: string,
  ) {
    super(message);
  }
}

export interface SupplierAdapter {
  /** Checks the details work; returns how the supplier names the account. */
  verify(credentials: SupplierCredentials): Promise<{ account_name: string }>;
  search(credentials: SupplierCredentials, query: { text: string; registration: string | null }): Promise<CatalogPart[]>;
  placeOrder(credentials: SupplierCredentials, order: SupplierOrder): Promise<PlacedOrder>;
  orderUpdate(credentials: SupplierCredentials, order: SupplierOrder & { reference: string }): Promise<OrderUpdate>;
}

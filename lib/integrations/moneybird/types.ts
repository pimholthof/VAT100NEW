/**
 * Subset van de Moneybird API v2-entiteiten die de Copiloot gebruikt.
 * Bedragen komen van Moneybird als decimale strings ("1234.50").
 * Bron: https://developer.moneybird.com/
 */

export interface MoneybirdAdministration {
  id: string;
  name: string;
  language?: string;
  currency?: string;
  country?: string;
}

export interface MoneybirdContact {
  id: string;
  company_name: string | null;
  firstname: string | null;
  lastname: string | null;
  email: string | null;
  address1: string | null;
  city: string | null;
  zipcode: string | null;
  country: string | null;
  chamber_of_commerce: string | null;
  tax_number: string | null;
  version?: number;
}

export interface MoneybirdTaxRate {
  id: string;
  name: string;
  percentage: string | null;
  tax_rate_type: string;
  country?: string | null;
  active?: boolean;
}

export interface MoneybirdInvoiceDetail {
  id: string;
  description: string | null;
  amount: string | null;
  price: string | null;
  tax_rate_id: string | null;
  total_price_excl_tax_with_discount: string | null;
}

export type MoneybirdSalesInvoiceState =
  | "draft"
  | "open"
  | "scheduled"
  | "pending_payment"
  | "reminded"
  | "late"
  | "paid"
  | "uncollectible";

export interface MoneybirdSalesInvoice {
  id: string;
  contact_id: string;
  contact?: MoneybirdContact | null;
  invoice_id: string | null;
  state: MoneybirdSalesInvoiceState;
  invoice_date: string | null;
  due_date: string | null;
  paid_at: string | null;
  prices_are_incl_tax: boolean;
  total_price_excl_tax: string;
  total_price_excl_tax_with_discount?: string | null;
  total_price_incl_tax: string;
  original_sales_invoice_id?: string | null;
  details: MoneybirdInvoiceDetail[];
  version?: number;
}

export type MoneybirdDocumentState = "new" | "open" | "late" | "paid" | "pending_payment" | "saved" | string;

/** documents/purchase_invoices én documents/receipts delen deze vorm. */
export interface MoneybirdPurchaseDocument {
  id: string;
  contact_id: string | null;
  contact?: MoneybirdContact | null;
  reference: string | null;
  date: string | null;
  state: MoneybirdDocumentState;
  prices_are_incl_tax: boolean;
  total_price_excl_tax: string | null;
  total_price_incl_tax: string | null;
  details: MoneybirdInvoiceDetail[];
  version?: number;
}

export interface MoneybirdFinancialMutation {
  id: string;
  financial_account_id: string;
  date: string;
  amount: string;
  message: string | null;
  contra_account_name: string | null;
  version?: number;
}

export interface MoneybirdSyncEntry {
  id: string;
  version: number;
}

export interface MoneybirdTokenResponse {
  access_token: string;
  token_type: string;
  refresh_token?: string;
  scope?: string;
  created_at?: number;
  expires_in?: number;
}

export interface MoneybirdWebhook {
  id: string;
  url: string;
  token: string;
  events: string[];
}

/** Payload die Moneybird naar onze webhook POST. */
export interface MoneybirdWebhookPayload {
  administration_id: string;
  webhook_id: string;
  webhook_token: string;
  entity_type: string;
  entity_id: string;
  action: string;
  state?: string;
  entity?: unknown;
}

import type { AuctionTransaction, PaymentMethod, RefundReason, RefundedBy } from '@prisma/client';
import { depositRefundWay, type ReturningDeposit } from './deposit-texts.js';

/**
 * How a sale was paid and how it was refunded, worded for the person asking. Every reader (the
 * shared invoice, My Wins, the seller's items, admin transactions, refund notifications and
 * e-mails) goes through here, so the one rule that matters is enforced once: the seller never
 * learns where the buyer's money came from or went (no account hint, no bank reference, no
 * expected arrival). Admins see everything, because they answer buyers' questions.
 *
 * A sale paid on Safepay is refunded there too, which takes time and can fail: `RefundStates` says how
 * far that is, and the buyer is told "on its way" until the money has really been sent. The simulated
 * methods moved no money and have no state.
 *
 * Nothing is invented for legacy rows: a sale paid before payment methods existed was a card and
 * shows as "Card" with no hint; a refund made before the refund record existed shows only its
 * amount and payment reference.
 */

export type Viewer = 'buyer' | 'seller' | 'admin';

export type PresentableSale = Pick<
  AuctionTransaction,
  | 'status' | 'finalAmount' | 'depositApplied' | 'paymentReference' | 'paymentMethod' | 'paymentAccountHint' | 'bankTransferReference'
  | 'refundedAt' | 'refundReference' | 'refundReason' | 'refundedBy' | 'refundNote'
>;

export const METHOD_LABEL: Record<PaymentMethod, string> = {
  CARD: 'Card',
  JAZZCASH: 'JazzCash',
  EASYPAISA: 'Easypaisa',
  BANK_TRANSFER: 'Bank transfer',
  SAFEPAY: 'Safepay',
};

/** The buyer's words for why they were refunded (exact copy from the plan). */
export const REFUND_REASON_TEXT: Record<RefundReason, string> = {
  NOT_SHIPPED_SELLER: 'The seller could not send the item',
  NOT_SHIPPED_ADMIN: 'The item was not sent, so BidVault decided to refund you',
  NOT_SHIPPED_AUTO: 'The item was not sent after you reported it',
  DISPUTE_UPHELD: 'Your dispute was decided in your favour',
  LISTING_TAKEN_DOWN: 'BidVault removed this listing',
};

/** The same reasons for the seller and admins: about the buyer, not addressed to "you". */
export const REFUND_REASON_TEXT_OTHERS: Record<RefundReason, string> = {
  NOT_SHIPPED_SELLER: 'The seller could not send the item',
  NOT_SHIPPED_ADMIN: 'The item was not sent, so BidVault refunded the buyer',
  NOT_SHIPPED_AUTO: 'The item was not sent after the buyer reported it',
  DISPUTE_UPHELD: "The buyer's dispute was decided in their favour",
  LISTING_TAKEN_DOWN: 'BidVault removed this listing',
};

const SIMULATED = ' (simulated: no real money moves)';

/** Typical timing, worked out from the method rather than stored. */
export const EXPECTED_ARRIVAL: Record<PaymentMethod, string> = {
  CARD: `Usually 5–7 working days${SIMULATED}`,
  JAZZCASH: `Immediately${SIMULATED}`,
  EASYPAISA: `Immediately${SIMULATED}`,
  BANK_TRANSFER: `Usually 1–3 working days${SIMULATED}`,
  SAFEPAY: 'Your bank may take a few days to show it once Safepay has sent it',
};

/** Of money going back through Safepay: queued, sent by Safepay, or stuck until an admin sees to it. */
export type RefundState = 'ON_ITS_WAY' | 'SENT' | 'DELAYED';
/** `state` is about what the buyer paid for the sale, `depositState` about their deposit. */
export type RefundStates = { state?: RefundState; depositState?: RefundState };

export type PaymentInfoView = {
  method: PaymentMethod;
  methodLabel: string;
  accountHint?: string;
  bankTransferReference?: string;
};

export type RefundSummaryView = RefundStates & {
  /** Everything that goes back, the deposit included. */
  amount: number;
  /** The part of it that is the buyer's deposit. It goes back through Safepay, not to `paidTo`. */
  depositAmount?: number;
  reason?: RefundReason;
  reasonText?: string;
  refundedBy?: RefundedBy;
  note?: string;
  refundedAt?: string;
  refundReference?: string;
  paymentReference?: string;
  paidTo?: string;
  expectedArrival?: string;
};

/** Where the money came from (and goes back to): "JazzCash 0300•••567", "Visa •••4242",
 * "Bank transfer (ref FT2611110001)", "Visa •••1005, through Safepay"; a legacy card with no hint is
 * just "Card". */
function paidToOf(sale: PresentableSale, viewer: Viewer): string {
  const method = sale.paymentMethod ?? 'CARD';
  if (method === 'SAFEPAY') return `${sale.paymentAccountHint ?? `The way ${viewer === 'buyer' ? 'you' : 'they'} paid`}, through Safepay`;
  if (method === 'BANK_TRANSFER') {
    return sale.bankTransferReference ? `Bank transfer (ref ${sale.bankTransferReference})` : 'Bank transfer';
  }
  if (method === 'CARD') return sale.paymentAccountHint ?? 'Card';
  return sale.paymentAccountHint ? `${METHOD_LABEL[method]} ${sale.paymentAccountHint}` : METHOD_LABEL[method];
}

/** How the sale was paid, or undefined when it has not been. */
export function paymentInfo(sale: PresentableSale, viewer: Viewer): PaymentInfoView | undefined {
  if (!sale.paymentReference) return undefined;
  const method = sale.paymentMethod ?? 'CARD';
  const info: PaymentInfoView = { method, methodLabel: METHOD_LABEL[method] };
  if (viewer === 'seller') return info;
  if (sale.paymentAccountHint) info.accountHint = sale.paymentAccountHint;
  if (sale.bankTransferReference) info.bankTransferReference = sale.bankTransferReference;
  return info;
}

/** Safepay's number for a payment leads to the buyer's payment there, so the seller does not get it. */
export function paymentReferenceFor(sale: Pick<PresentableSale, 'paymentReference' | 'paymentMethod'>, viewer: Viewer): string | undefined {
  return viewer === 'seller' && sale.paymentMethod === 'SAFEPAY' ? undefined : (sale.paymentReference ?? undefined);
}

/** The refund explained, or undefined unless the sale is REFUNDED. */
export function refundSummary(sale: PresentableSale, viewer: Viewer, states: RefundStates = {}): RefundSummaryView | undefined {
  if (sale.status !== 'REFUNDED') return undefined;
  const view: RefundSummaryView = { amount: sale.finalAmount };
  if (sale.depositApplied > 0) view.depositAmount = sale.depositApplied;

  if (sale.refundReason) {
    view.reason = sale.refundReason;
    view.reasonText = (viewer === 'buyer' ? REFUND_REASON_TEXT : REFUND_REASON_TEXT_OTHERS)[sale.refundReason];
  }
  if (sale.refundedBy) view.refundedBy = sale.refundedBy;
  if (sale.refundNote) view.note = sale.refundNote;
  if (sale.refundedAt) view.refundedAt = sale.refundedAt.toISOString();
  if (sale.refundReference) view.refundReference = sale.refundReference;
  const reference = paymentReferenceFor(sale, viewer);
  if (reference) view.paymentReference = reference;

  if (viewer !== 'seller') {
    if (states.state) view.state = states.state;
    // A second-chance buyer's own deposit went back when they lost, and is no part of this refund.
    if (states.depositState && sale.depositApplied > 0) view.depositState = states.depositState;
  }

  // Where the money went and when it lands: the buyer's business, and admins', never the seller's.
  // Only for a refund that has its record; a legacy refund keeps to what is actually known.
  if (viewer !== 'seller' && sale.refundReason) {
    view.paidTo = paidToOf(sale, viewer);
    view.expectedArrival = EXPECTED_ARRIVAL[sale.paymentMethod ?? 'CARD'];
  }
  return view;
}

const DECIDED_BY: Record<RefundedBy, string> = {
  SELLER: 'the seller',
  ADMIN: 'BidVault',
  SYSTEM: 'BidVault automatically',
};

/** "The seller" / "BidVault" / "BidVault automatically", for an e-mail's "Decided by" row. */
export function decidedByText(by: RefundedBy): string {
  const text = DECIDED_BY[by];
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** A refund date the way the other e-mails print dates: "15 Nov 2026", Pakistan time. */
export function refundDateText(iso: string): string {
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Karachi' });
}

/** A sentence ends with one full stop, whatever the person who wrote the note typed. */
export const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);
const pkr = (amount: number) => `PKR ${amount.toLocaleString()}`;

/**
 * The buyer's in-app notice: how much, where it went, why, the references and when it lands. A deposit
 * goes back another way than the rest, so it has its own sentence and is not in the first sum.
 */
export function buyerRefundMessage(title: string, v: RefundSummaryView, deposit: ReturningDeposit | null): string {
  // "Back to: …" reads right for every method ("Back to: Card", "Back to: Bank transfer (ref …)"),
  // where "to your <method>" did not.
  const sum = pkr(v.amount - (deposit?.amount ?? 0));
  const parts = [v.state ? `Your refund of ${sum} for "${title}" is on its way.` : `Refunded ${sum} for "${title}".`];
  if (v.paidTo) parts.push(`Back to: ${v.paidTo}.`);
  if (v.reasonText) parts.push(`Why: ${sentence(v.reasonText)}`);
  if (v.note) parts.push(`Note: ${sentence(v.note)}`);
  if (v.refundReference) parts.push(`Refund ref ${v.refundReference}${v.paymentReference ? ` (payment ${v.paymentReference})` : ''}.`);
  if (v.expectedArrival) parts.push(sentence(v.expectedArrival));
  if (deposit) parts.push(`Your deposit of ${pkr(deposit.amount)} goes back ${depositRefundWay(deposit.cardHint)}.`);
  return parts.join(' ');
}

/** The seller's in-app notice: how much, why, who decided and when; never where the money went. */
export function sellerRefundMessage(title: string, v: RefundSummaryView): string {
  const parts = [`The buyer of "${title}" was refunded ${pkr(v.amount)}${v.depositAmount ? `, their ${pkr(v.depositAmount)} deposit included` : ''}.`];
  if (v.reasonText) parts.push(`Why: ${sentence(v.reasonText)}`);
  if (v.note) parts.push(`Note: ${sentence(v.note)}`);
  if (v.refundedBy) parts.push(`Decided by ${DECIDED_BY[v.refundedBy]}${v.refundedAt ? ` on ${refundDateText(v.refundedAt)}` : ''}.`);
  parts.push('No payout will be made.');
  return parts.join(' ');
}

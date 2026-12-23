/**
 * What people are told about a bidder's deposit, in one place because the app's notices and the e-mails
 * say the same things. A card is only mentioned when the deposit was paid by one (`cardHint`), and
 * "returned" is only said once the money really is (deposit-return.service.ts).
 */

export const pkr = (n: number) => `PKR ${n.toLocaleString('en-US')}`;

/** A deposit that is going back: how much, and the card it was paid with, if it was a card. */
export type ReturningDeposit = { amount: number; cardHint: string | null };

/** The two shares of a deposit that was kept. */
export type ForfeitedDeposit = { deposit: number; platformShare: number; sellerShare: number };

export const wayBack = (cardHint: string | null) => (cardHint ? 'to your card' : 'to the way you paid');

/** Follows a sentence that already names the auction. */
export const depositOnItsWay = (d: ReturningDeposit) => `Your deposit of ${pkr(d.amount)} is on its way back ${wayBack(d.cardHint)}.`;

/** For a winner whose deposit counts toward the price: what is left, by when, and what is at stake. */
export type WinnersDeposit = { deposit: number; amountDue: number; dueAt: Date };

export const depositAtStake = (w: WinnersDeposit) => {
  const by = w.dueAt.toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Karachi' });
  return `Your deposit of ${pkr(w.deposit)} counts toward the price. Pay the remaining ${pkr(w.amountDue)} by ${by}, or you lose the deposit.`;
};

export const depositReturningMessage = (title: string, d: ReturningDeposit) =>
  `Your deposit of ${pkr(d.amount)} for "${title}" is on its way back ${wayBack(d.cardHint)}.`;

export const forfeitedBuyerMessage = (title: string, f: ForfeitedDeposit) =>
  `You did not pay for "${title}" in time, so your deposit of ${pkr(f.deposit)} was kept.`;

export const forfeitedSellerMessage = (title: string, f: ForfeitedDeposit) =>
  `The winner of "${title}" did not pay. ${pkr(f.sellerShare)} of their ${pkr(f.deposit)} deposit has been added to ` +
  `your earnings; BidVault kept ${pkr(f.platformShare)}.`;

/** For someone who had lost their deposit, when the item turns out to be one BidVault removes. */
export const forfeitReturnedMessage = (title: string, d: ReturningDeposit) =>
  `BidVault removed "${title}", so the ${pkr(d.amount)} deposit you lost is on its way back ${wayBack(d.cardHint)}.`;

/** The seller's side of the same, in the notice and the e-mail about the removal. */
export const forfeitTakenBack = (amount: number) =>
  `The ${pkr(amount)} you received from a winner's deposit has been taken back from your earnings.`;

/** Where the deposit half of a refunded sale goes. The other half has its own "Back to". */
export const depositRefundWay = (cardHint: string | null) =>
  `${cardHint ? 'to the card you paid it with' : 'to the way you paid'}, through Safepay`;

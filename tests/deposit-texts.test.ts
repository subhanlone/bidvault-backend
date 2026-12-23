/**
 * What people are told about a deposit, in the app, by e-mail and by the API (design doc 2026-12-23,
 * section 7). Texts written before deposits say that nothing was charged, which is not true of someone
 * who paid one. Without a deposit every text stays as it was.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { resData } from './helpers/api.js';

const mail = vi.hoisted(() => ({
  send: vi.fn((_message: { to: string | string[]; subject: string; html: string }) => Promise.resolve({ data: { id: 'email_test' }, error: null })),
}));
vi.mock('resend', () => ({
  Resend: class {
    emails = { send: mail.send };
  },
}));

const { createApp } = await import('../src/app.js');
const { prisma } = await import('../src/db/prisma.js');
const { redisConnection } = await import('../src/infra/redis.js');
const { closeAuction } = await import('../src/workers/close-auction.js');
const { cancelAuction, takedownListing, voidOverduePayment } = await import('../src/services/auction-control.service.js');
const { refundUnshippedSale } = await import('../src/services/fulfillment.service.js');
const { APPROVED_TEST_CARD } = await import('../src/services/payment-gateway.service.js');
const { seedWorld } = await import('./helpers/world.js');
const { givenDepositAuction, givenHeldDeposit } = await import('./helpers/deposit.js');

const app = createApp();
const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
const DELIVERY = { deliveryAddress: '123 Test Street, Karachi', deliveryPhone: '03001234567' };

type World = Awaited<ReturnType<typeof seedWorld>>;
let w: World;
let auctionId: string;

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  w = await seedWorld();
  mail.send.mockClear();
  auctionId = (await givenDepositAuction(w)).id;
});

afterAll(async () => {
  vi.restoreAllMocks();
  await prisma.$disconnect();
  redisConnection.disconnect();
});

async function givenBid(buyerId: string, amount: number) {
  await prisma.bid.create({ data: { auctionId, buyerId, amount } });
  await prisma.auction.update({ where: { id: auctionId }, data: { currentBid: amount, bidCount: { increment: 1 } } });
}
async function givenSale() {
  await givenBid(w.buyer.id, 21_000);
  await closeAuction(auctionId);
  // The seller's and the winner's "auction ended" e-mails, sent after the close has answered.
  await vi.waitFor(() => expect(mail.send).toHaveBeenCalledTimes(2));
  mail.send.mockClear();
  return (await prisma.auctionTransaction.findUniqueOrThrow({ where: { auctionId } })).id;
}
const withoutCard = () => prisma.safepayPayment.updateMany({ data: { cardHint: null } });
const listingId = async () => (await prisma.auction.findUniqueOrThrow({ where: { id: auctionId } })).listingId;
const messages = async (userId: string, type: 'RESERVE_NOT_MET' | 'AUCTION_CANCELLED' | 'SALE_REFUNDED') =>
  (await prisma.notification.findMany({ where: { userId, type } })).map((n) => n.message);

/** The text of the one e-mail this person was sent, without its tags. */
async function emailTo(address: string): Promise<string> {
  await vi.waitFor(() => expect(mail.send.mock.calls.map(([m]) => m.to).flat()).toContain(address));
  const [html] = mail.send.mock.calls.filter(([m]) => [m.to].flat().includes(address)).map(([m]) => m.html);
  return html.replace(/<[^>]+>/g, ' ').replaceAll('&quot;', '"').replaceAll('&#39;', "'").replace(/\s+/g, ' ');
}

describe('the reserve was not met', () => {
  const end = async () => {
    await prisma.auction.update({ where: { id: auctionId }, data: { reservePrice: 50_000 } });
    await givenBid(w.buyer.id, 21_000);
    await closeAuction(auctionId);
  };
  const start = 'You were the highest bidder on "Deposit Probe" at PKR 21,000, but the seller\'s reserve was not met, so the item was not sold.';

  it('with a deposit, says it is on its way back', async () => {
    await givenHeldDeposit(auctionId, w.buyer.id);
    await end();
    expect(await messages(w.buyer.id, 'RESERVE_NOT_MET')).toEqual([`${start} No payment is due. Your deposit of PKR 5,000 is on its way back to your card.`]);
    const email = await emailTo(w.buyer.email);
    expect(email).toContain('No payment is due. Your deposit of PKR 5,000 is on its way back to your card.');
    expect(email).not.toContain('nothing has been charged');
  });

  it('names no card when there was none', async () => {
    await givenHeldDeposit(auctionId, w.buyer.id);
    await withoutCard();
    await end();
    expect((await messages(w.buyer.id, 'RESERVE_NOT_MET'))[0]).toContain('is on its way back to the way you paid.');
  });

  it('without one, reads as before', async () => {
    await end();
    expect(await messages(w.buyer.id, 'RESERVE_NOT_MET')).toEqual([`${start} No payment is due.`]);
    expect(await emailTo(w.buyer.email)).toContain('No payment is due and nothing has been charged.');
  });
});

describe('the winner', () => {
  const win = async (deposit: boolean) => {
    if (deposit) await givenHeldDeposit(auctionId, w.buyer.id);
    await givenBid(w.buyer.id, 21_000);
    await closeAuction(auctionId);
    const sale = await prisma.auctionTransaction.findUniqueOrThrow({ where: { auctionId } });
    const by = sale.paymentDueAt!.toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Karachi' });
    const notices = await prisma.notification.findMany({ where: { userId: w.buyer.id, type: 'AUCTION_WON', message: { contains: 'Deposit Probe' } } });
    return { by, messages: notices.map((n) => n.message) };
  };

  it('is told what is left to pay, by when, and that the deposit is at stake', async () => {
    const { by, messages: told } = await win(true);
    const terms = `Your deposit of PKR 5,000 counts toward the price. Pay the remaining PKR 16,000 by ${by}, or you lose the deposit.`;
    expect(told).toEqual([`Congratulations! You won "Deposit Probe" with a bid of PKR 21,000. ${terms}`]);
    expect(await emailTo(w.buyer.email)).toContain(terms);
  });

  it('is told even with win alerts off, because staying silent would cost them the deposit', async () => {
    await prisma.user.update({ where: { id: w.buyer.id }, data: { notifyWins: false } });
    expect((await win(true)).messages).toHaveLength(1);
    expect(await emailTo(w.buyer.email)).toContain('or you lose the deposit.');
  });

  it('without a deposit, reads as before, and win alerts off still means none', async () => {
    expect((await win(false)).messages)
      .toEqual(['Congratulations! You won "Deposit Probe" with a bid of PKR 21,000. Complete your payment to claim it.']);
    expect(await emailTo(w.buyer.email)).not.toContain('lose the deposit');

    auctionId = (await givenDepositAuction(w)).id;
    await prisma.user.update({ where: { id: w.buyer.id }, data: { notifyWins: false } });
    await prisma.notification.deleteMany();
    expect((await win(false)).messages).toEqual([]);
  });
});

describe('the auction was cancelled', () => {
  const byAdmin = () => cancelAuction(auctionId, { userId: w.admin.id, isAdmin: true, reason: 'Pricing error' });

  it('with a bid and a deposit, says what happens to both', async () => {
    await givenHeldDeposit(auctionId, w.buyer.id);
    await givenBid(w.buyer.id, 21_000);
    await byAdmin();
    const ending = 'Your bid is void. Your deposit of PKR 5,000 is on its way back to your card.';
    expect(await messages(w.buyer.id, 'AUCTION_CANCELLED')).toEqual([`The auction "Deposit Probe" you bid on was cancelled: Pricing error. ${ending}`]);
    expect(await emailTo(w.buyer.email)).toContain(`an administrator has cancelled this auction. ${ending}`);
  });

  it('with a deposit and no bid, does not speak of a bid, nor of an administrator when it was the seller', async () => {
    await givenHeldDeposit(auctionId, w.buyer.id);
    await cancelAuction(auctionId, { userId: w.seller.id, isAdmin: false, reason: 'Withdrawn by the seller.' });
    const ending = 'Your deposit of PKR 5,000 is on its way back to your card.';
    expect(await messages(w.buyer.id, 'AUCTION_CANCELLED'))
      .toEqual([`The auction "Deposit Probe" you paid a deposit for was cancelled: Withdrawn by the seller. ${ending}`]);
    const email = await emailTo(w.buyer.email);
    expect(email).toContain('An auction you paid a deposit for was cancelled');
    expect(email).toContain(`the seller has cancelled this auction. ${ending}`);
    expect(email).not.toContain('Your bid');
  });

  it('with a bid and no deposit, reads as before', async () => {
    await givenBid(w.buyer.id, 21_000);
    await byAdmin();
    expect(await messages(w.buyer.id, 'AUCTION_CANCELLED')).toEqual(['The auction "Deposit Probe" you bid on was cancelled: Pricing error']);
    expect(await emailTo(w.buyer.email)).toContain('an administrator has cancelled this auction. Your bid is void and nothing has been charged.');
  });
});

describe('an item removed before it was paid for', () => {
  const pay = async (saleId: string) =>
    (await request(app).post(`/api/v1/payments/${saleId}/pay`).set(auth(w.buyer.token)).send({ method: 'CARD', cardNumber: APPROVED_TEST_CARD, ...DELIVERY }));

  it('with a deposit, says it is on its way back, there and when they try to pay', async () => {
    await givenHeldDeposit(auctionId, w.buyer.id);
    const saleId = await givenSale();
    await takedownListing(await listingId(), w.admin.id, 'Counterfeit');
    expect(await messages(w.buyer.id, 'AUCTION_CANCELLED')).toEqual([
      'BidVault removed "Deposit Probe", so this sale is cancelled. Nothing more is owed. Your deposit of PKR 5,000 is on its way back to your card.',
    ]);
    const res = await pay(saleId);
    expect(res.status).toBe(409);
    expect((res.body as { error: string }).error)
      .toBe('BidVault removed this item, so it can no longer be paid for. Your deposit is on its way back to your card.');

    await prisma.auctionDeposit.updateMany({ where: { auctionId }, data: { status: 'RETURNED' } });
    expect(((await pay(saleId)).body as { error: string }).error)
      .toBe('BidVault removed this item, so it can no longer be paid for. Your deposit has gone back to your card.');
  });

  it('without one, reads as before', async () => {
    const saleId = await givenSale();
    await takedownListing(await listingId(), w.admin.id, 'Counterfeit');
    expect(await messages(w.buyer.id, 'AUCTION_CANCELLED'))
      .toEqual(['BidVault removed "Deposit Probe", so this sale is cancelled. Nothing is owed and nothing was charged.']);
    expect(((await pay(saleId)).body as { error: string }).error)
      .toBe('BidVault removed this item, so it can no longer be paid for. Nothing has been charged.');
  });
});

describe('the payment window ran out', () => {
  const runOut = async (saleId: string) => {
    await prisma.auctionTransaction.update({ where: { id: saleId }, data: { paymentDueAt: new Date(Date.now() - 60_000) } });
    await voidOverduePayment(saleId);
  };

  it('with a deposit, the e-mails say it was kept and how it was split', async () => {
    await givenHeldDeposit(auctionId, w.buyer.id);
    await runOut(await givenSale());
    const buyer = await emailTo(w.buyer.email);
    expect(buyer).toContain('You did not pay for "Deposit Probe" in time, so your deposit of PKR 5,000 was kept.');
    expect(buyer).toContain('Amount owed PKR 16,000');
    expect(await emailTo(w.seller.email)).toContain(
      'The winner of "Deposit Probe" did not pay. PKR 4,500 of their PKR 5,000 deposit has been added to your earnings; BidVault kept PKR 500.',
    );
  });

  it('for a suspended winner, the e-mail says it is on its way back, and the seller is told of no deposit', async () => {
    await givenHeldDeposit(auctionId, w.buyer.id);
    const saleId = await givenSale();
    await prisma.user.update({ where: { id: w.buyer.id }, data: { status: 'SUSPENDED' } });
    await runOut(saleId);
    expect(await emailTo(w.buyer.email)).toContain('Your deposit of PKR 5,000 for "Deposit Probe" is on its way back to your card.');
    expect(await emailTo(w.seller.email)).not.toContain('deposit');
  });

  it('without one, the e-mails read as before', async () => {
    await runOut(await givenSale());
    const buyer = await emailTo(w.buyer.email);
    expect(buyer).toContain('Amount owed PKR 21,000');
    expect(buyer).not.toContain('deposit');
  });
});

describe('a sale that is paid', () => {
  const pay = async (saleId: string) => {
    const res = await request(app).post(`/api/v1/payments/${saleId}/pay`).set(auth(w.buyer.token))
      .send({ method: 'JAZZCASH', walletNumber: '03001234567', ...DELIVERY });
    expect(resData<{ status: string }>(res).status).toBe('COMPLETED');
  };

  it('with a deposit, the e-mail shows the price, the deposit and what was paid now', async () => {
    await givenHeldDeposit(auctionId, w.buyer.id);
    await pay(await givenSale());
    expect(await emailTo(w.buyer.email)).toMatch(/Price PKR 21,000 .*Deposit paid earlier PKR 5,000 .*Amount paid PKR 16,000/);
    expect(await emailTo(w.seller.email)).toContain('Amount PKR 21,000');
  });

  it('without one, the e-mail reads as before', async () => {
    await pay(await givenSale());
    const email = await emailTo(w.buyer.email);
    expect(email).toContain('Amount paid PKR 21,000');
    expect(email).not.toContain('Deposit paid earlier');
  });

  it('and then refunded: the buyer is told where both parts go, the seller of no card', async () => {
    await givenHeldDeposit(auctionId, w.buyer.id);
    const saleId = await givenSale();
    await pay(saleId);
    await vi.waitFor(() => expect(mail.send).toHaveBeenCalledTimes(2));
    mail.send.mockClear();
    await refundUnshippedSale(saleId, { by: 'admin', userId: w.admin.id, reason: 'Seller unreachable' });

    const [toBuyer] = await messages(w.buyer.id, 'SALE_REFUNDED');
    expect(toBuyer).toMatch(/^Refunded PKR 16,000 for "Deposit Probe"\. Back to: JazzCash 0300•••567\. /);
    expect(toBuyer).toMatch(/Your deposit of PKR 5,000 goes back to the card you paid it with, through Safepay\.$/);
    const [toSeller] = await messages(w.seller.id, 'SALE_REFUNDED');
    expect(toSeller).toMatch(/^The buyer of "Deposit Probe" was refunded PKR 21,000, their PKR 5,000 deposit included\. /);
    expect(toSeller).not.toContain('card');

    const buyerEmail = await emailTo(w.buyer.email);
    expect(buyerEmail).toMatch(/Refunded PKR 16,000 .*Back to JazzCash 0300•••567/);
    expect(buyerEmail).toContain('Deposit PKR 5,000, to the card you paid it with, through Safepay');
    const sellerEmail = await emailTo(w.seller.email);
    expect(sellerEmail).toMatch(/Refunded PKR 21,000 .*Deposit included PKR 5,000/);
    expect(sellerEmail).not.toContain('card you paid');
  });

  it('and refunded when the deposit was not paid by card: no card is named', async () => {
    await givenHeldDeposit(auctionId, w.buyer.id);
    await withoutCard();
    const saleId = await givenSale();
    await pay(saleId);
    await refundUnshippedSale(saleId, { by: 'admin', userId: w.admin.id, reason: 'Seller unreachable' });
    expect((await messages(w.buyer.id, 'SALE_REFUNDED'))[0]).toMatch(/Your deposit of PKR 5,000 goes back to the way you paid, through Safepay\.$/);
  });
});

describe('the API', () => {
  const read = async <T>(path: string, token: string) => {
    const res = await request(app).get(`/api/v1${path}`).set(auth(token));
    expect(res.status).toBe(200);
    return resData<T>(res);
  };
  type Sale = { transactionId: string; depositApplied: number; amountDue: number };

  it('gives My Wins and the invoice the deposit and what is left to pay', async () => {
    await givenHeldDeposit(auctionId, w.buyer.id);
    const saleId = await givenSale();
    const wins = await read<Sale[]>('/payments/my-wins', w.buyer.token);
    expect(wins.find((s) => s.transactionId === saleId)).toMatchObject({ finalAmount: 21_000, depositApplied: 5_000, amountDue: 16_000 });
    expect(wins.find((s) => s.transactionId === w.transactionId)).toMatchObject({ finalAmount: 8_000, depositApplied: 0, amountDue: 8_000 });
    for (const token of [w.buyer.token, w.seller.token, w.admin.token]) {
      expect(await read<Sale>(`/payments/${saleId}/invoice`, token)).toMatchObject({ amount: 21_000, depositApplied: 5_000, amountDue: 16_000 });
    }
  });

  it('says when an unpaid sale must be paid, and stops once it is paid', async () => {
    const saleId = await givenSale();
    const { paymentDueAt } = await prisma.auctionTransaction.findUniqueOrThrow({ where: { id: saleId } });
    type Due = { transactionId: string; paymentDueAt?: string };
    const due = async () => [
      (await read<Due[]>('/payments/my-wins', w.buyer.token)).find((s) => s.transactionId === saleId)!.paymentDueAt,
      (await read<Due>(`/payments/${saleId}/invoice`, w.buyer.token)).paymentDueAt,
    ];
    expect(await due()).toEqual([paymentDueAt!.toISOString(), paymentDueAt!.toISOString()]);
    await prisma.auctionTransaction.update({ where: { id: saleId }, data: { status: 'COMPLETED', paidAt: new Date() } });
    expect(await due()).toEqual([undefined, undefined]);
  });

  it('says on Earnings what each credit was for, and what BidVault kept', async () => {
    await givenHeldDeposit(auctionId, w.buyer.id);
    const saleId = await givenSale();
    await prisma.auctionTransaction.update({ where: { id: saleId }, data: { paymentDueAt: new Date(Date.now() - 60_000) } });
    await voidOverduePayment(saleId);
    await prisma.ledgerEntry.create({ data: { sellerId: w.seller.id, transactionId: w.transactionId, amount: 8_000 } });
    const { entries } = await read<{ entries: Array<Record<string, unknown>> }>('/payments/earnings', w.seller.token);
    expect(entries.find((e) => e.transactionId === saleId)).toMatchObject({ kind: 'FORFEITED_DEPOSIT', amount: 4_500, platformShare: 500 });
    expect(entries.find((e) => e.transactionId === w.transactionId)).toMatchObject({ kind: 'SALE', amount: 8_000, platformShare: 0 });
  });
});

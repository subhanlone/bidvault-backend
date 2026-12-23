import { AuctionStatus } from '@prisma/client';
import { prisma } from '../db/prisma.js';
import { settleDepositsAtEnd } from '../services/deposit-outcome.service.js';
import { depositAtStake, depositOnItsWay, type WinnersDeposit } from '../services/deposit-texts.js';
import { getPlatformSettings, paymentDueAtFrom } from '../services/settings.service.js';
import { dispatchEmail, sendAuctionEndedEmail, sendReserveNotMetEmail } from '../services/email.service.js';

/**
 * Closes one auction: decides the outcome, writes it, and tells both parties.
 *
 * This lives apart from auction-lifecycle.worker.ts, which does nothing but hand jobs to it,
 * for the same reason openapi/requests.ts lives apart from the routes: importing the worker
 * constructs a real BullMQ Worker, which connects to Redis and starts consuming. A test that
 * imported it would join the queue. Here there is nothing to join.
 *
 * That matters because this is where BUG-15 lived — the reserve price was collected, stored,
 * displayed as "Auction won't close below this amount", and never compared against anything.
 * An auction closed 17% under its floor, declared a winner and invoiced them. The rule below
 * is the fix, and until now nothing tested it.
 */

export interface CloseResult {
  /**
   * The auction was not ACTIVE once its row was locked, so nothing was written: another run closed
   * it first, or it was cancelled.
   */
  alreadyClosed: boolean;
  /** null when no reserve was set, otherwise whether the top bid cleared it. */
  reserveMet: boolean | null;
  /** True when an AuctionTransaction was created — i.e. something is owed. */
  sold: boolean;
}

export interface CloseOptions {
  /** The seller ended it before its time with End Now; the winner's notice says so. */
  endedEarly?: boolean;
}

export async function closeAuction(auctionId: string, options: CloseOptions = {}): Promise<CloseResult> {
  const auction = await prisma.auction.findUnique({
    where: { id: auctionId },
    include: { seller: true },
  });

  if (!auction) return { alreadyClosed: false, reserveMet: null, sold: false };

  const { paymentDeadlineHours } = await getPlatformSettings();

  // NEW-09: the winning bid is read inside the transaction under a FOR UPDATE lock, so two
  // retries cannot both see status=ACTIVE and create duplicate transactions.
  const txResult = await prisma.$transaction(async (tx) => {
    // BV-036: bidCount is read here, under the lock, rather than from the pre-transaction read
    // at the top of the function -- a bid landing in the window between that read and this lock
    // must not be missing from the count the seller's email reports.
    // The reserve is read here too, not taken from that earlier read: a seller's lowerReserve that
    // holds this lock when the close starts (it commits just as the auction ends) has changed it,
    // and the close must judge the bids against the reserve that is actually in force.
    const [locked] = await tx.$queryRaw<Array<{ status: string; bidCount: number; reservePrice: number | null }>>`
      SELECT status, "bidCount", "reservePrice" FROM "Auction" WHERE id = ${auction.id} FOR UPDATE
    `;
    // Only a live auction is closed. A CANCELLED one must stay cancelled: its close job can outlive
    // the cancel (the job is removed only after the cancel commits, and that removal can fail), and
    // a job already running when the cancel happens waits here on the row lock and then sees the
    // cancel. Closing it anyway turned a cancelled auction into a sale with a winner who owed money.
    if (!locked || locked.status !== 'ACTIVE') {
      return { alreadyClosed: true, winningBid: null, notifyWinner: false, reserveMet: null, bidCount: 0, reservePrice: null, topBiddersDeposit: null, winnersDeposit: null };
    }

    // BV-018: buyerId is nullable now (a deleted buyer's bid is anonymised in place, not
    // cascaded away, so bidCount/currentBid stay accurate). A bid with no buyer left can't be
    // awarded a transaction -- there is no winnerId to write -- so it is excluded here rather
    // than filtered out after the fact, and the next real bidder wins instead.
    // BV-037: a single sort key leaves equal-amount bids to Postgres's discretion — reachable
    // via prisma/seed.ts, admin correction, or (later) proxy bidding, not just a typo case.
    // Earliest-first is the near-universal auction convention and the one a disputing bidder
    // would expect.
    const rawWinBid = await tx.bid.findFirst({
      where: { auctionId: auction.id, buyerId: { not: null } },
      orderBy: [{ amount: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
      include: { buyer: true },
    });
    // The where-filter above guarantees buyerId/buyer are non-null whenever a row comes back;
    // Prisma's generated type doesn't encode that, so narrow once here instead of asserting at
    // every later use of winBid.buyerId / winBid.buyer.
    const winBid = rawWinBid && rawWinBid.buyerId !== null && rawWinBid.buyer !== null
      ? { ...rawWinBid, buyerId: rawWinBid.buyerId, buyer: rawWinBid.buyer }
      : null;

    // The reserve is the seller's floor — the create-listing form promises "Auction won't close
    // below this amount". An auction that ends under it closes UNSOLD: no winner is declared and
    // no AuctionTransaction is created, so nothing is ever owed.
    const reservePrice = locked.reservePrice;
    const reserveMet = reservePrice === null ? null : (winBid?.amount ?? 0) >= reservePrice;

    await tx.auction.update({
      where: { id: auction.id },
      data: { status: AuctionStatus.CLOSED, reserveMet },
    });

    const winnerId = winBid && reserveMet !== false ? winBid.buyerId : null;
    const { applied, returning } = await settleDepositsAtEnd(tx, auction, winnerId, new Date());

    // Only when the top bid was under the reserve: a winner's deposit does not go back.
    const topBiddersDeposit = winBid ? (returning.get(winBid.buyerId) ?? null) : null;

    let notifyWinner = true;
    let winnersDeposit: WinnersDeposit | null = null;
    if (winBid && reserveMet === false) {
      // Bids were placed but the top one was under the floor. Both sides need telling: the
      // seller that it did not sell, and the top bidder that no invoice is coming. The bidder's
      // alert is not gated on notifyWins — it corrects an expectation rather than announcing a win.
      await tx.notification.createMany({
        data: [
          {
            userId: auction.sellerId,
            type: 'RESERVE_NOT_MET',
            title: 'Auction ended below your reserve',
            message: `"${auction.title}" ended at PKR ${winBid.amount.toLocaleString()}, below your reserve of PKR ${reservePrice!.toLocaleString()}. The item was not sold.`,
          },
          {
            userId: winBid.buyerId,
            type: 'RESERVE_NOT_MET',
            title: 'Reserve price not met',
            message: `You were the highest bidder on "${auction.title}" at PKR ${winBid.amount.toLocaleString()}, but the seller's reserve was not met, so the item was not sold. No payment is due.${topBiddersDeposit ? ` ${depositOnItsWay(topBiddersDeposit)}` : ''}`,
          },
        ],
      });
    } else if (winBid) {
      const dueAt = paymentDueAtFrom(new Date(), paymentDeadlineHours);
      if (applied > 0) winnersDeposit = { deposit: applied, amountDue: winBid.amount - applied, dueAt };

      // Respect the winner's notification preference for the in-app AUCTION_WON alert + win email,
      // unless a deposit is at stake: then not knowing about the deadline would cost them money.
      const winnerPrefs = await tx.user.findUnique({
        where: { id: winBid.buyerId },
        select: { notifyWins: true },
      });
      notifyWinner = winnersDeposit !== null || (winnerPrefs?.notifyWins ?? true);

      await tx.auctionTransaction.create({
        data: {
          auctionId: auction.id,
          winnerId: winBid.buyerId,
          sellerId: auction.sellerId,
          finalAmount: winBid.amount,
          depositApplied: applied,
          status: 'PENDING',
          // The buyer's payment clock starts now; the payment sweep voids the sale if it runs out.
          paymentDueAt: dueAt,
        },
      });

      if (notifyWinner) {
        const next = winnersDeposit ? depositAtStake(winnersDeposit) : 'Complete your payment to claim it.';
        await tx.notification.create({
          data: {
            userId: winBid.buyerId,
            type: 'AUCTION_WON',
            title: 'You won the auction!',
            message: options.endedEarly
              ? `The seller concluded "${auction.title}" early and your bid of PKR ${winBid.amount.toLocaleString()} won. ${next}`
              : `Congratulations! You won "${auction.title}" with a bid of PKR ${winBid.amount.toLocaleString()}. ${next}`,
          },
        });
      }
    }

    return { alreadyClosed: false, winningBid: winBid ?? null, notifyWinner, reserveMet, bidCount: locked.bidCount, reservePrice, topBiddersDeposit, winnersDeposit };
  });

  if (txResult.alreadyClosed) {
    return { alreadyClosed: true, reserveMet: null, sold: false };
  }

  const winningBid = txResult.winningBid;
  const sold = winningBid !== null && txResult.reserveMet !== false;

  // Not awaited (BV-012): concurrency:10 lets ten close jobs run in parallel, but each job's
  // own two awaited sends still serialised its slot for ~3.3s of measured Resend latency.
  // dispatchEmail matches what the HTTP routes already do -- fire-and-forget, failure logged
  // rather than swallowed. A retried job would not resend it anyway: the FOR UPDATE check
  // above returns early once status is CLOSED, before this point is ever reached again, so
  // awaiting here never actually bought a retry of the email -- only of the job wrapper.
  if (winningBid && txResult.reserveMet === false) {
    dispatchEmail(
      sendReserveNotMetEmail(
        { email: auction.seller.email, name: auction.seller.name },
        {
          title: auction.title,
          reservePrice: txResult.reservePrice!,
          bidCount: txResult.bidCount,
        },
        { email: winningBid.buyer.email, name: winningBid.buyer.name, amount: winningBid.amount, deposit: txResult.topBiddersDeposit },
      ),
      `reserve-not-met (${auction.id})`,
    );
    return { alreadyClosed: false, reserveMet: txResult.reserveMet, sold };
  }

  dispatchEmail(
    sendAuctionEndedEmail(
      { email: auction.seller.email, name: auction.seller.name },
      { title: auction.title, bidCount: txResult.bidCount },
      winningBid
        ? { email: winningBid.buyer.email, name: winningBid.buyer.name, amount: winningBid.amount, deposit: txResult.winnersDeposit }
        : null,
      txResult.notifyWinner,
    ),
    `auction-ended (${auction.id})`,
  );

  return { alreadyClosed: false, reserveMet: txResult.reserveMet, sold };
}

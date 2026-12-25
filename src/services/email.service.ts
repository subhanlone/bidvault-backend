import { Resend } from 'resend';
import { env } from '../config/env.js';
import { OTP_EXPIRY_SECONDS } from '../config/otp.js';
import {
  depositAtStake, depositOnItsWay, depositRefundWay, depositReturningMessage, forfeitedBuyerMessage, forfeitedSellerMessage,
  forfeitTakenBack, type ForfeitedDeposit, type ReturningDeposit, type WinnersDeposit,
} from './deposit-texts.js';
import { getPlatformSettings } from './settings.service.js';
import { decidedByText, refundDateText, refundSummary, type PresentableSale, type RefundStates, type RefundSummaryView } from './refund-summary.js';

const client = env.RESEND_API_KEY ? new Resend(env.RESEND_API_KEY) : null;
const FROM = env.RESEND_FROM_EMAIL ?? 'BidVault <onboarding@resend.dev>';

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[char]!);
}

function sanitizeSubject(value: string): string {
  // Subjects are mail headers, not HTML: remove CR/LF and control characters instead of
  // inserting HTML entities that recipients would see literally.
  return value
    .replace(/[\r\n]+/g, ' ')
    .split('')
    .filter((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127)
    .join('')
    .trim();
}

async function send(to: string | string[], subject: string, html: string): Promise<void> {
  const safeSubject = sanitizeSubject(subject);
  if (!client) {
    console.warn(`[email] RESEND_API_KEY not set — skipped: "${safeSubject}"`);
    return;
  }
  try {
    const { error } = await client.emails.send({ from: FROM, to, subject: safeSubject, html });
    if (error) console.error(`[email] send failed for "${safeSubject}":`, error.message);
  } catch (err) {
    // The SDK reports API-level problems via `error` above, but a transport failure — DNS,
    // timeout, connection reset — rejects instead. Callers dispatch these without awaiting,
    // so an escaping rejection would be unhandled and take the process down.
    console.error(`[email] transport error for "${safeSubject}":`, err instanceof Error ? err.message : err);
  }
}

/**
 * Send without making the caller wait.
 *
 * Every send used to be awaited inside the request that triggered it, so the user paid the
 * full Resend round-trip before getting a response: measured at 5023 ms for register and
 * 3281 ms for placing a bid — on the most latency-sensitive action in the product, where in
 * the closing seconds of a contested auction that delay decides who wins. The Stripe webhook
 * had the same problem, where a slow send risks exceeding Stripe's timeout and triggering
 * retries of an already-processed payment.
 *
 * Delivery is best-effort and always was: `send` swallows failures and only logs them, so
 * awaiting never gave the caller anything to act on. This makes that explicit rather than
 * paying for it. `context` identifies the site in logs, since there is no longer a request
 * to correlate the failure with.
 */
export function dispatchEmail(task: Promise<unknown>, context: string): void {
  void task.catch((err: unknown) => {
    console.error(`[email] background send failed (${context}):`, err instanceof Error ? err.message : err);
  });
}

// Activity/alert emails (bid, listing status, auction, payment) honour the platform-wide
// email toggle. Security emails (welcome/verify, password reset) always send and skip this.
async function alertsEnabled(): Promise<boolean> {
  try {
    return (await getPlatformSettings()).emailNotifsEnabled;
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------------------
// HTML helpers
// ---------------------------------------------------------------------------

function base(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#f1f5f9;padding:32px 16px;">
    <tr><td align="center">
      <table width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;">
        <!-- Header -->
        <tr>
          <td style="background-color:#0b1f3a;padding:24px 32px;border-radius:8px 8px 0 0;">
            <p style="margin:0;color:#ffffff;font-size:20px;font-weight:800;letter-spacing:-0.5px;">BidVault</p>
            <p style="margin:4px 0 0;color:rgba(255,255,255,0.45);font-size:12px;">Live Auction Platform</p>
          </td>
        </tr>
        <!-- Body -->
        <tr>
          <td style="background-color:#ffffff;padding:32px;border-radius:0 0 8px 8px;">
            ${body}
          </td>
        </tr>
        <!-- Footer -->
        <tr>
          <td style="padding:20px 0;text-align:center;">
            <p style="margin:0;color:#94a3b8;font-size:11px;">
              &copy; 2025 BidVault &nbsp;&middot;&nbsp; You received this because you have an account with us.
            </p>
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

function otpBlock(code: string): string {
  return `
    <table width="100%" cellpadding="0" cellspacing="0" style="margin:24px 0;">
      <tr>
        <td align="center" style="background-color:#f8fafc;border:2px dashed #e2e8f0;border-radius:8px;padding:20px;">
          <p style="margin:0 0 4px;color:#64748b;font-size:12px;font-weight:600;letter-spacing:1px;text-transform:uppercase;">Your Code</p>
          <p style="margin:0;color:#0b1f3a;font-size:36px;font-weight:800;letter-spacing:8px;">${escapeHtml(code)}</p>
          <p style="margin:6px 0 0;color:#94a3b8;font-size:11px;">Expires in ${OTP_EXPIRY_SECONDS} seconds</p>
        </td>
      </tr>
    </table>`;
}

function infoRow(label: string, value: string): string {
  return `
    <tr>
      <td style="padding:8px 0;border-bottom:1px solid #f1f5f9;">
        <table width="100%" cellpadding="0" cellspacing="0">
          <tr>
            <td style="color:#64748b;font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:0.5px;width:40%;">${escapeHtml(label)}</td>
            <td style="color:#1e293b;font-size:13px;font-weight:600;text-align:right;">${escapeHtml(value)}</td>
          </tr>
        </table>
      </td>
    </tr>`;
}

function h1(text: string): string {
  return `<h1 style="margin:0 0 8px;color:#0b1f3a;font-size:22px;font-weight:800;">${escapeHtml(text)}</h1>`;
}

function p(text: string): string {
  return `<p style="margin:0 0 16px;color:#475569;font-size:14px;line-height:1.6;">${escapeHtml(text)}</p>`;
}



function divider(): string {
  return `<hr style="border:none;border-top:1px solid #f1f5f9;margin:20px 0;">`;
}

// ---------------------------------------------------------------------------
// Auth emails
// ---------------------------------------------------------------------------

export async function sendWelcomeEmail(to: { email: string; name: string }, code: string): Promise<void> {
  await send(to.email, 'Welcome to BidVault — verify your email', base(
    'Verify your email',
    `
    ${h1(`Welcome, ${to.name}!`)}
    ${p('Thanks for signing up. Verify your email address with the code below to activate your account.')}
    ${otpBlock(code)}
    ${p('If you didn\'t create an account, you can safely ignore this email.')}
    `,
  ));
}

export async function sendEmailVerifiedEmail(to: { email: string; name: string }): Promise<void> {
  await send(to.email, 'Email verified — you\'re all set', base(
    'Email verified',
    `
    ${h1('Email verified!')}
    ${p(`Hi ${to.name}, your email address has been successfully verified. Your BidVault account is now fully active.`)}
    ${p('You can now browse live auctions, place bids, and track your wins.')}
    `,
  ));
}

export async function sendPasswordResetEmail(to: { email: string; name: string }, code: string): Promise<void> {
  await send(to.email, 'Reset your BidVault password', base(
    'Password reset',
    `
    ${h1('Reset your password')}
    ${p(`Hi ${to.name}, we received a request to reset your password. Use the code below to proceed.`)}
    ${otpBlock(code)}
    ${p('If you didn\'t request a password reset, please ignore this email. Your password will remain unchanged.')}
    `,
  ));
}

export async function sendPasswordResetCompletedEmail(to: { email: string; name: string }): Promise<void> {
  await send(to.email, 'Your BidVault password has been changed', base(
    'Password changed',
    `
    ${h1('Password changed')}
    ${p(`Hi ${to.name}, your password has been successfully updated. Other sessions can no longer renew. An access token already in use may remain active for up to 15 minutes.`)}
    ${p('If you did not make this change, contact support immediately.')}
    `,
  ));
}

// BV-018: sent to the address the account had *before* it was anonymised -- once the route
// clears User.email there is nowhere left to deliver this, so it has to go out first.
export async function sendAccountDeletedEmail(to: { email: string; name: string }): Promise<void> {
  await send(to.email, 'Your BidVault account has been deleted', base(
    'Account deleted',
    `
    ${h1('Account deleted')}
    ${p(`Hi ${to.name}, your BidVault account has been deleted. Your name and email have been removed; bid and transaction records are kept as required for dispute resolution and legal compliance, but are no longer linked to an identifiable account.`)}
    ${p('If you did not request this, contact support immediately.')}
    `,
  ));
}

// C2, Phase 7: account-standing emails, same "always send" tier as the security emails above --
// an admin action against the account itself, not routine activity, so it isn't gated on the
// emailNotifsEnabled toggle.
export async function sendAccountSuspendedEmail(
  to: { email: string; name: string },
  reason: string,
): Promise<void> {
  await send(to.email, 'Your BidVault account has been suspended', base(
    'Account suspended',
    `
    ${h1('Your account has been suspended')}
    ${p(`Hi ${to.name}, an administrator has suspended your BidVault account.`)}
    ${divider()}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${infoRow('Reason', reason)}
    </table>
    ${divider()}
    ${p('You will not be able to sign in or take any action on the platform until this is lifted. Contact support if you believe this is a mistake.')}
    `,
  ));
}

export async function sendSellingPausedEmail(
  to: { email: string; name: string },
  reason: string,
  endedLiveAuctions: boolean,
): Promise<void> {
  await send(to.email, 'Selling on your BidVault account has been paused', base(
    'Selling paused',
    `
    ${h1('Selling on your account has been paused')}
    ${p(`Hi ${to.name}, an administrator has paused selling on your BidVault account. You can still sign in and buy.`)}
    ${divider()}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${infoRow('Reason', reason)}
    </table>
    ${divider()}
    ${p(`Listings waiting for review were withdrawn. ${endedLiveAuctions ? 'Your live auctions were ended.' : 'Your live auctions will finish as normal.'} Sales you have already made continue: ship them and answer any dispute as usual.`)}
    ${p('You can appeal with new documents from your seller page, or contact support if you believe this is a mistake.')}
    `,
  ));
}

// ---- seller KYC (spec 6.9). No CNIC digits and no IBAN digits beyond the last four. ----------

export async function sendKycApprovedEmail(to: { email: string; name: string }): Promise<void> {
  await send(to.email, 'Your identity is verified on BidVault', base(
    'Identity verified',
    `
    ${h1('Your identity is verified')}
    ${p(`Hi ${to.name}, an administrator approved your CNIC and payout account. You can list items on BidVault now.`)}
    `,
  ));
}

export async function sendKycRejectedEmail(to: { email: string; name: string }, reasonText: string, note?: string): Promise<void> {
  await send(to.email, 'Your BidVault verification documents were not accepted', base(
    'Documents not accepted',
    `
    ${h1('Your documents were not accepted')}
    ${p(`Hi ${to.name}, an administrator could not accept the identity documents you sent.`)}
    ${divider()}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${infoRow('Reason', reasonText)}
      ${note ? infoRow('Note', note) : ''}
    </table>
    ${divider()}
    ${p('You can take new photos and send them again from your seller page.')}
    `,
  ));
}

export async function sendKycReverifyRequestedEmail(to: { email: string; name: string }, reasonText: string, note?: string): Promise<void> {
  await send(to.email, 'BidVault needs new identity documents from you', base(
    'New documents needed',
    `
    ${h1('Please send new identity documents')}
    ${p(`Hi ${to.name}, an administrator asked you to verify your identity again. Until you do, you cannot list new items; your running auctions, sales and payouts carry on.`)}
    ${divider()}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${infoRow('Reason', reasonText)}
      ${note ? infoRow('Note', note) : ''}
    </table>
    ${divider()}
    ${p('Take new photos of the same CNIC and send them from your seller page.')}
    `,
  ));
}

export async function sendAppealRejectedEmail(to: { email: string; name: string }, reasonText: string, note?: string): Promise<void> {
  await send(to.email, 'Your BidVault selling appeal was not accepted', base(
    'Appeal not accepted',
    `
    ${h1('Your appeal was not accepted')}
    ${p(`Hi ${to.name}, an administrator could not accept the documents you sent with your appeal, so selling stays paused on your account.`)}
    ${divider()}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${infoRow('Reason', reasonText)}
      ${note ? infoRow('Note', note) : ''}
    </table>
    ${divider()}
    ${p('You can appeal again with new documents from your seller page, or contact support.')}
    `,
  ));
}

export async function sendBankChangeRequestedEmail(to: { email: string; name: string }, ibanLast4: string): Promise<void> {
  await send(to.email, 'A change to your BidVault payout account was requested', base(
    'Payout account change',
    `
    ${h1('Payout account change requested')}
    ${p(`Hi ${to.name}, a change of your payout bank account to an account ending ${ibanLast4} was requested on BidVault. An administrator will review it; payouts keep going to your current account until then.`)}
    ${p("If this wasn't you, contact support.")}
    `,
  ));
}

export async function sendBankChangeApprovedEmail(to: { email: string; name: string }, ibanLast4: string): Promise<void> {
  await send(to.email, 'Your new BidVault payout account is approved', base(
    'Payout account approved',
    `
    ${h1('Your new payout account is approved')}
    ${p(`Hi ${to.name}, an administrator approved your new payout bank account ending ${ibanLast4}. Payouts from now on go to this account.`)}
    ${p("If this wasn't you, contact support.")}
    `,
  ));
}

export async function sendBankChangeRejectedEmail(to: { email: string; name: string }, reasonText: string, note?: string): Promise<void> {
  await send(to.email, 'Your new BidVault payout account was not accepted', base(
    'Payout account not accepted',
    `
    ${h1('Your new payout account was not accepted')}
    ${p(`Hi ${to.name}, an administrator could not accept the payout bank account you sent. Payouts keep going to your current account.`)}
    ${divider()}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${infoRow('Reason', reasonText)}
      ${note ? infoRow('Note', note) : ''}
    </table>
    ${divider()}
    ${p('You can send a different account from your seller page.')}
    `,
  ));
}

export async function sendSellingRestoredEmail(to: { email: string; name: string }): Promise<void> {
  await send(to.email, 'You can sell on BidVault again', base(
    'Selling restored',
    `
    ${h1('You can sell again')}
    ${p(`Hi ${to.name}, an administrator has restored selling on your BidVault account. You can list items again.`)}
    `,
  ));
}

export async function sendAccountReinstatedEmail(to: { email: string; name: string }): Promise<void> {
  await send(to.email, 'Your BidVault account has been reinstated', base(
    'Account reinstated',
    `
    ${h1('Your account has been reinstated')}
    ${p(`Hi ${to.name}, your BidVault account is no longer suspended. You can sign in and use the platform as normal.`)}
    `,
  ));
}

// BV-031: a revoked refresh token being presented again means two holders came from the same
// token family -- the signature the rotation machinery exists to catch. Revoking every
// session is the containment step; this is the notification, so the account owner learns
// about it instead of the incident going silent the way a bare 401 would leave it.
export async function sendSessionsRevokedSecurityAlertEmail(to: { email: string; name: string }): Promise<void> {
  await send(to.email, 'Security alert: all BidVault sessions were signed out', base(
    'Security alert',
    `
    ${h1('All sessions signed out')}
    ${p(`Hi ${to.name}, BidVault detected a sign-in token being used a second time after it had already been replaced. As a precaution, every session on your account has been signed out.`)}
    ${p('If this was you on another device, just sign in again. If it was not, change your password immediately and review your account activity.')}
    `,
  ));
}

export async function sendVerificationResentEmail(to: { email: string; name: string }, code: string): Promise<void> {
  await send(to.email, 'New verification code for BidVault', base(
    'New verification code',
    `
    ${h1('New verification code')}
    ${p(`Hi ${to.name}, here's your new email verification code. Your previous code has been invalidated.`)}
    ${otpBlock(code)}
    ${p('If you didn\'t request this, someone may have entered your email. You can ignore this safely.')}
    `,
  ));
}

/**
 * Someone tried to register with an address that already has a verified account. Registration
 * answers exactly as for a new address (so the form cannot be used to learn who has an account),
 * and the owner is told here instead.
 */
export async function sendAccountExistsEmail(to: { email: string; name: string }): Promise<void> {
  await send(to.email, 'You already have a BidVault account', base(
    'You already have an account',
    `
    ${h1('You already have an account')}
    ${p(`Hi ${to.name}, someone just tried to create a new BidVault account with this email address. It already has an account, so no new one was made.`)}
    ${p('If it was you, sign in with your password, or use "Forgot password?" on the sign-in page to choose a new one.')}
    ${p('If it was not you, you can ignore this email. Your account has not been changed.')}
    `,
  ));
}

// ---------------------------------------------------------------------------
// Listing emails
// ---------------------------------------------------------------------------

export async function sendListingSubmittedEmail(
  to: { email: string; name: string },
  listing: { title: string; listingCode: string },
): Promise<void> {
  if (!(await alertsEnabled())) return;
  await send(to.email, `Listing received — "${listing.title}"`, base(
    'Listing received',
    `
    ${h1('Listing received')}
    ${p(`Hi ${to.name}, we've received your listing and it's now under admin review.`)}
    ${divider()}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${infoRow('Listing', listing.title)}
      ${infoRow('Reference', listing.listingCode)}
      ${infoRow('Status', 'Pending Review')}
    </table>
    ${divider()}
    ${p('You\'ll receive an email once your listing is reviewed, typically within 24–48 hours.')}
    `,
  ));
}

export async function sendListingApprovedEmail(
  to: { email: string; name: string },
  listing: { title: string; listingCode: string },
): Promise<void> {
  if (!(await alertsEnabled())) return;
  await send(to.email, `Your listing has been approved — "${listing.title}"`, base(
    'Listing approved',
    `
    ${h1('Listing approved!')}
    ${p(`Hi ${to.name}, great news — your listing has been approved and your auction is now live.`)}
    ${divider()}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${infoRow('Listing', listing.title)}
      ${infoRow('Reference', listing.listingCode)}
      ${infoRow('Status', 'Live — accepting bids')}
    </table>
    ${divider()}
    ${p('Bidders can place bids right now. Approval starts the auction immediately — there is no separate start time to wait for.')}
    `,
  ));
}

export async function sendListingRejectedEmail(
  to: { email: string; name: string },
  listing: { title: string; reason: string },
): Promise<void> {
  if (!(await alertsEnabled())) return;
  await send(to.email, `Update on your listing — "${listing.title}"`, base(
    'Listing update',
    `
    ${h1('Listing not approved')}
    ${p(`Hi ${to.name}, unfortunately your listing was not approved after admin review.`)}
    ${divider()}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${infoRow('Listing', listing.title)}
      ${infoRow('Status', 'Rejected')}
      ${infoRow('Reason', listing.reason)}
    </table>
    ${divider()}
    ${p('You\'re welcome to make changes and submit a new listing that meets our guidelines.')}
    `,
  ));
}

// C3, Phase 7: an approved listing pulled for cause -- distinct from rejection (never approved
// in the first place). Same gating as the sibling status emails above.
export async function sendListingTakenDownEmail(
  to: { email: string; name: string },
  listing: { title: string; reason: string; takenBack: number },
): Promise<void> {
  if (!(await alertsEnabled())) return;
  await send(to.email, `Your listing has been removed — "${listing.title}"`, base(
    'Listing removed',
    `
    ${h1('Your listing has been removed')}
    ${p(`Hi ${to.name}, an administrator has removed this listing from BidVault.`)}
    ${divider()}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${infoRow('Listing', listing.title)}
      ${infoRow('Reason', listing.reason)}
    </table>
    ${divider()}
    ${listing.takenBack > 0 ? p(forfeitTakenBack(listing.takenBack)) : ''}
    ${p('If a live auction was running on this listing, it has been cancelled and every bidder notified. Contact support if you believe this was a mistake.')}
    `,
  ));
}

// ---------------------------------------------------------------------------
// Auction emails
// ---------------------------------------------------------------------------

export async function sendAuctionEndedEmail(
  seller: { email: string; name: string },
  auction: { title: string; bidCount: number },
  winner: { email: string; name: string; amount: number; deposit: WinnersDeposit | null } | null,
  notifyWinner = true,
): Promise<void> {
  if (!(await alertsEnabled())) return;
  const pkr = (n: number) => `PKR ${n.toLocaleString()}`;

  // Email to seller
  const sellerBody = winner
    ? `
      ${h1('Your auction has ended')}
      ${p(`Hi ${seller.name}, your auction has closed with a winning bid.`)}
      ${divider()}
      <table width="100%" cellpadding="0" cellspacing="0">
        ${infoRow('Item', auction.title)}
        ${infoRow('Final bid', pkr(winner.amount))}
        ${infoRow('Total bids', String(auction.bidCount))}
        ${infoRow('Winner', winner.name)}
      </table>
      ${divider()}
      ${p('The winner will complete their payment shortly. You\'ll be notified once payment is received.')}
    `
    : `
      ${h1('Your auction has ended')}
      ${p(`Hi ${seller.name}, your auction has closed without any bids.`)}
      ${divider()}
      <table width="100%" cellpadding="0" cellspacing="0">
        ${infoRow('Item', auction.title)}
        ${infoRow('Total bids', String(auction.bidCount))}
        ${infoRow('Result', 'No bids received')}
      </table>
      ${divider()}
      ${p('You can submit a new listing to auction this item again.')}
    `;

  await send(seller.email, `Auction ended — "${auction.title}"`, base('Auction ended', sellerBody));

  // Email to winner (if any, and if they haven't opted out of win notifications)
  if (winner && notifyWinner) {
    const winnerBody = `
      ${h1('Congratulations — you won!')}
      ${p(`Hi ${winner.name}, you placed the winning bid on this auction. Complete your payment to claim the item.`)}
      ${winner.deposit ? p(depositAtStake(winner.deposit)) : ''}
      ${divider()}
      <table width="100%" cellpadding="0" cellspacing="0">
        ${infoRow('Item', auction.title)}
        ${infoRow('Your winning bid', pkr(winner.amount))}
      </table>
      ${divider()}
      ${p('Log in to your BidVault account and go to My Wins to complete payment.')}
    `;
    await send(winner.email, `You won "${auction.title}"!`, base('You won!', winnerBody));
  }
}

/**
 * Sent instead of sendAuctionEndedEmail when an auction closed below its reserve.
 *
 * Both sides need telling explicitly: the seller so they know it did not sell, and the top
 * bidder so they are not left waiting for an invoice that will never arrive. The bidder's
 * mail is not gated on notifyWins — it is the correction of an expectation, not a win alert.
 */
export async function sendReserveNotMetEmail(
  seller: { email: string; name: string },
  auction: { title: string; reservePrice: number; bidCount: number },
  topBidder: { email: string; name: string; amount: number; deposit: ReturningDeposit | null },
): Promise<void> {
  if (!(await alertsEnabled())) return;
  const pkr = (n: number) => `PKR ${n.toLocaleString()}`;
  const shortfall = auction.reservePrice - topBidder.amount;

  const sellerBody = `
    ${h1('Your auction ended below its reserve')}
    ${p(`Hi ${seller.name}, bidding closed under the reserve price you set, so the item was not sold.`)}
    ${divider()}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${infoRow('Item', auction.title)}
      ${infoRow('Your reserve', pkr(auction.reservePrice))}
      ${infoRow('Highest bid', pkr(topBidder.amount))}
      ${infoRow('Short by', pkr(shortfall))}
      ${infoRow('Total bids', String(auction.bidCount))}
      ${infoRow('Result', 'Not sold — reserve not met')}
    </table>
    ${divider()}
    ${p('You keep the item and no sale was recorded. You can list it again, and lowering the reserve may help it sell.')}
  `;
  await send(
    seller.email,
    `Not sold — "${auction.title}" ended below reserve`,
    base('Reserve not met', sellerBody),
  );

  const bidderBody = `
    ${h1('The reserve price was not met')}
    ${p(`Hi ${topBidder.name}, you were the highest bidder on this auction, but the seller had set a reserve price that bidding did not reach — so the item was not sold.`)}
    ${divider()}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${infoRow('Item', auction.title)}
      ${infoRow('Your highest bid', pkr(topBidder.amount))}
      ${infoRow('Result', 'Not sold — reserve not met')}
    </table>
    ${divider()}
    ${p(`No payment is due${topBidder.deposit ? `. ${depositOnItsWay(topBidder.deposit)}` : ' and nothing has been charged.'} Browse BidVault for similar items still open for bidding.`)}
  `;
  await send(
    topBidder.email,
    `Reserve not met — "${auction.title}"`,
    base('Reserve not met', bidderBody),
  );
}

// B4/C4, Phase 6: one function for both cancel paths (seller withdrawing a bid-free auction,
// admin stopping any auction). `bidders` is everyone who bid or has a deposit held. On the seller's
// path nobody has bid (that route only allows cancelling before a first bid lands), so there it is
// only those who had paid a deposit.
export async function sendAuctionCancelledEmail(
  seller: { email: string; name: string },
  auction: { title: string },
  opts: {
    reason: string;
    cancelledByAdmin: boolean;
    bidders: { email: string; name: string; hadBid: boolean; deposit: ReturningDeposit | null }[];
  },
): Promise<void> {
  if (!(await alertsEnabled())) return;
  const sellerBody = `
    ${h1('Your auction was cancelled')}
    ${p(`Hi ${seller.name}, ${opts.cancelledByAdmin ? 'an administrator has cancelled' : "you've cancelled"} this auction.`)}
    ${divider()}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${infoRow('Item', auction.title)}
      ${infoRow('Reason', opts.reason)}
    </table>
    ${divider()}
    ${p('No sale or charge will result from this auction. You can submit a new listing to auction the item again.')}
  `;
  await send(seller.email, `Auction cancelled — "${auction.title}"`, base('Auction cancelled', sellerBody));

  for (const bidder of opts.bidders) {
    const outcome = bidder.deposit
      ? `${bidder.hadBid ? 'Your bid is void. ' : ''}${depositOnItsWay(bidder.deposit)}`
      : 'Your bid is void and nothing has been charged.';
    const bidderBody = `
      ${h1(`An auction you ${bidder.hadBid ? 'bid on' : 'paid a deposit for'} was cancelled`)}
      ${p(`Hi ${bidder.name}, ${opts.cancelledByAdmin ? 'an administrator' : 'the seller'} has cancelled this auction. ${outcome}`)}
      ${divider()}
      <table width="100%" cellpadding="0" cellspacing="0">
        ${infoRow('Item', auction.title)}
        ${infoRow('Reason', opts.reason)}
      </table>
    `;
    await send(bidder.email, `Auction cancelled — "${auction.title}"`, base('Auction cancelled', bidderBody));
  }
}

// A3, Phase 6: the worker's payment-deadline sweep auto-voids a transaction whose winner never
// paid — both sides need to hear why the sale disappeared before the seller decides what to do
// next (offer-next-bidder or relist, see payments.routes.ts).
export async function sendPaymentDeadlineVoidedEmail(
  buyer: { email: string; name: string },
  seller: { email: string; name: string },
  /** The winner's deposit was either sent back or kept; both null when there was none. */
  auction: { title: string; finalAmount: number; returned: ReturningDeposit | null; forfeited: ForfeitedDeposit | null },
): Promise<void> {
  if (!(await alertsEnabled())) return;
  const pkr = `PKR ${auction.finalAmount.toLocaleString()}`;
  const { returned, forfeited } = auction;
  const deposit = returned?.amount ?? forfeited?.deposit ?? 0;

  await send(buyer.email, `Payment window expired — "${auction.title}"`, base('Sale cancelled', `
    ${h1('This sale has been cancelled')}
    ${p(`Hi ${buyer.name}, you won this auction but the payment window closed before a successful payment was made.`)}
    ${divider()}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${infoRow('Item', auction.title)}
      ${deposit > 0 ? infoRow('Price', pkr) + infoRow('Deposit paid earlier', `PKR ${deposit.toLocaleString()}`) : ''}
      ${infoRow('Amount owed', `PKR ${(auction.finalAmount - deposit).toLocaleString()}`)}
      ${infoRow('Result', 'Sale cancelled — not paid in time')}
    </table>
    ${forfeited ? divider() + p(forfeitedBuyerMessage(auction.title, forfeited)) : ''}
    ${returned ? divider() + p(depositReturningMessage(auction.title, returned)) : ''}
  `));

  await send(seller.email, `Buyer didn't pay in time — "${auction.title}"`, base('Sale cancelled', `
    ${h1('The winning bidder did not pay in time')}
    ${p(`Hi ${seller.name}, the payment window for this sale has closed without payment.`)}
    ${divider()}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${infoRow('Item', auction.title)}
      ${infoRow('Winning bid', pkr)}
    </table>
    ${divider()}
    ${forfeited ? p(forfeitedSellerMessage(auction.title, forfeited)) : ''}
    ${p("You can offer the item to the next-highest bidder at their own bid, or relist it, from My Items.")}
  `));
}

// A5, Phase 6: the underbidder eBay's Second Chance Offer model reaches — offered their own
// last bid, not the defaulter's, since the seller never legitimately sold to them for more.
export async function sendSecondChanceOfferEmail(
  to: { email: string; name: string },
  auction: { title: string; amount: number },
): Promise<void> {
  if (!(await alertsEnabled())) return;
  await send(to.email, `You're being offered "${auction.title}"`, base('Second chance offer', `
    ${h1("You've been offered this item")}
    ${p(`Hi ${to.name}, the original winner of this auction did not complete payment. As the next-highest bidder, the seller is offering the item to you at your own last bid.`)}
    ${divider()}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${infoRow('Item', auction.title)}
      ${infoRow('Your price', `PKR ${auction.amount.toLocaleString()}`)}
    </table>
    ${divider()}
    ${p('Complete payment from My Wins to claim it.')}
  `));
}

export async function sendBidPlacedEmail(
  to: { email: string; name: string },
  bid: { title: string; amount: number; auctionId: string },
): Promise<void> {
  if (!(await alertsEnabled())) return;
  const pkr = (n: number) => `PKR ${n.toLocaleString()}`;
  await send(to.email, `Bid confirmed — ${pkr(bid.amount)} on "${bid.title}"`, base(
    'Bid confirmed',
    `
    ${h1('Bid confirmed')}
    ${p(`Hi ${to.name}, your bid has been placed successfully. You are currently the highest bidder.`)}
    ${divider()}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${infoRow('Item', bid.title)}
      ${infoRow('Your bid', pkr(bid.amount))}
    </table>
    ${divider()}
    ${p('We\'ll notify you if you get outbid. Log in to the live auction to monitor activity.')}
    `,
  ));
}

// ---------------------------------------------------------------------------
// Payment emails
// ---------------------------------------------------------------------------

export async function sendPaymentCompletedEmail(
  winner: { email: string; name: string },
  seller: { email: string; name: string },
  details: { auctionTitle: string; finalAmount: number; depositApplied: number; deliveryAddress: string; deliveryPhone: string },
): Promise<void> {
  if (!(await alertsEnabled())) return;
  const pkr = (n: number) => `PKR ${n.toLocaleString()}`;

  const winnerBody = `
    ${h1('Payment confirmed')}
    ${p(`Hi ${winner.name}, your payment has been received. We'll email you again once the seller marks it shipped.`)}
    ${divider()}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${infoRow('Item', details.auctionTitle)}
      ${details.depositApplied > 0 ? infoRow('Price', pkr(details.finalAmount)) + infoRow('Deposit paid earlier', pkr(details.depositApplied)) : ''}
      ${infoRow('Amount paid', pkr(details.finalAmount - details.depositApplied))}
      ${infoRow('Seller', seller.name)}
    </table>
    ${divider()}
    ${p('Thank you for using BidVault.')}
  `;

  // E4/A4: the platform previously collected no delivery contact data at all, so this email
  // could only say "arrange delivery" and leave the two parties to find each other off-platform.
  // deliveryAddress/deliveryPhone are collected at payment time now (BV-047) -- give the seller
  // the actual address here rather than the old hollow instruction.
  const sellerBody = `
    ${h1('Payment received')}
    ${p(`Hi ${seller.name}, the buyer has completed payment for your item. Ship it to the address below, then mark it shipped from My Items.`)}
    ${divider()}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${infoRow('Item', details.auctionTitle)}
      ${infoRow('Amount', pkr(details.finalAmount))}
      ${infoRow('Buyer', winner.name)}
      ${infoRow('Ship to', details.deliveryAddress)}
      ${infoRow('Phone', details.deliveryPhone)}
    </table>
  `;

  await Promise.all([
    send(winner.email, `Payment confirmed — "${details.auctionTitle}"`, base('Payment confirmed', winnerBody)),
    send(seller.email, `Payment received for "${details.auctionTitle}"`, base('Payment received', sellerBody)),
  ]);
}

// ---------------------------------------------------------------------------
// Fulfilment emails (BV-047)
// ---------------------------------------------------------------------------

export async function sendItemShippedEmail(
  buyer: { email: string; name: string },
  details: { auctionTitle: string; reviewTimeoutHours: number },
): Promise<void> {
  if (!(await alertsEnabled())) return;
  await send(buyer.email, `On its way — "${details.auctionTitle}"`, base('Item shipped', `
    ${h1('Your item is on its way')}
    ${p(`Hi ${buyer.name}, the seller has marked "${details.auctionTitle}" as shipped.`)}
    ${divider()}
    ${p(`Once it arrives, confirm receipt so the seller gets paid. If it doesn't turn up, or isn't what you ordered, you can report a problem instead — you have ${details.reviewTimeoutHours} hours from today. If we don't hear from you in that time, receipt is confirmed automatically.`)}
  `));
}

export async function sendDeliveryConfirmedEmail(
  seller: { email: string; name: string },
  details: { auctionTitle: string; finalAmount: number; auto: boolean },
): Promise<void> {
  if (!(await alertsEnabled())) return;
  const pkr = (n: number) => `PKR ${n.toLocaleString()}`;
  await send(seller.email, `Delivery confirmed — payout released for "${details.auctionTitle}"`, base('Payout released', `
    ${h1('Payout released')}
    ${p(`Hi ${seller.name}, ${details.auto ? 'the confirm-receipt window has passed with no dispute raised, so' : 'the buyer has confirmed receipt, so'} your payout for "${details.auctionTitle}" has been added to your earnings.`)}
    ${divider()}
    <table width="100%" cellpadding="0" cellspacing="0">
      ${infoRow('Item', details.auctionTitle)}
      ${infoRow('Payout amount', pkr(details.finalAmount))}
    </table>
  `));
}

export async function sendDisputeRaisedEmail(
  seller: { email: string; name: string },
  details: { auctionTitle: string; reason: string; respondBy: Date; windowDays: number },
): Promise<void> {
  if (!(await alertsEnabled())) return;
  const respondBy = details.respondBy.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Karachi',
  });
  await send(seller.email, `A dispute was raised — "${details.auctionTitle}"`, base('Dispute raised', `
    ${h1('The buyer has reported a problem')}
    ${p(`Hi ${seller.name}, the buyer has raised a dispute on "${details.auctionTitle}" instead of confirming receipt.`)}
    ${divider()}
    ${p(`Reason given: "${details.reason}"`)}
    ${divider()}
    ${p('Your payout for this sale is on hold until an admin reviews it.')}
    ${p(`You can add your side from My Items within ${details.windowDays} days, by ${respondBy}. You get one response and it is final once sent. An admin may decide after that date, with or without it.`)}
  `));
}

// FR-02: the buyer of a paid sale reports it has not been sent, after its ship-by time.
export async function sendNotShippedReportedEmail(
  seller: { email: string; name: string },
  details: { auctionTitle: string; note?: string; refundAt: Date; windowDays: number },
): Promise<void> {
  if (!(await alertsEnabled())) return;
  const refundAt = details.refundAt.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Karachi',
  });
  await send(seller.email, `The buyer has not received "${details.auctionTitle}"`, base('Not shipped', `
    ${h1('The buyer reports this item was not sent')}
    ${p(`Hi ${seller.name}, "${details.auctionTitle}" was paid for, but it was not marked shipped by its ship-by time and the buyer has reported it.`)}
    ${details.note ? `${divider()}${p(`The buyer wrote: "${details.note}"`)}` : ''}
    ${divider()}
    ${p(`Within ${details.windowDays} days, by ${refundAt}, mark it shipped from My Items or refund the buyer. If neither happens, the buyer is refunded automatically and no payout is made for this sale.`)}
  `));
}

// FR-02: a paid sale that was never shipped is refunded, by the seller, an admin (or a takedown),
// or automatically after an unanswered not-shipped report. Nobody was paid out: the seller is paid
// only once the buyer has the item.
/**
 * The refund explained as e-mail rows. The buyer's table has every row it has a value for: Item,
 * Refunded, Back to, Why, Note, Decided by, Date, Refund ref, Payment ref, Expected. The seller's
 * view (refund-summary.ts) never carries paidTo or expectedArrival, so "Back to" and "Expected"
 * cannot appear for the seller.
 */
function refundRows(auctionTitle: string, v: RefundSummaryView, buyersDeposit: ReturningDeposit | null = null): string {
  const pkr = (n: number) => `PKR ${n.toLocaleString()}`;
  // The buyer's deposit goes back another way than the rest, so they see two sums. The seller sees the
  // total, and never which way anything went.
  const rows: Array<[string, string | undefined]> = [
    ['Item', auctionTitle],
    [v.state ? 'Refund' : 'Refunded', pkr(v.amount - (buyersDeposit?.amount ?? 0))],
    ['Back to', v.paidTo],
    buyersDeposit
      ? ['Deposit', `${pkr(buyersDeposit.amount)}, ${depositRefundWay(buyersDeposit.cardHint)}`]
      : ['Deposit included', v.depositAmount ? pkr(v.depositAmount) : undefined],
    ['Why', v.reasonText],
    ['Note', v.note],
    ['Decided by', v.refundedBy ? decidedByText(v.refundedBy) : undefined],
    ['Date', v.refundedAt ? refundDateText(v.refundedAt) : undefined],
    ['Refund ref', v.refundReference],
    ['Payment ref', v.paymentReference],
    ['Expected', v.expectedArrival],
  ];
  return `<table width="100%" cellpadding="0" cellspacing="0">
      ${rows.filter(([, value]) => value).map(([label, value]) => infoRow(label, value!)).join('')}
    </table>`;
}

export async function sendSaleRefundedEmail(
  buyer: { email: string; name: string },
  seller: { email: string; name: string },
  details: {
    auctionTitle: string;
    by: 'seller' | 'admin' | 'system';
    /** The refunded sale. Each side's wording is made here from it (refund-summary.ts), so the
     * buyer's view, with where the money went, can never be handed to the seller. */
    sale: PresentableSale;
    /** How far the buyer's money is; `state` is set when it goes back through Safepay. */
    states: RefundStates;
    /** The buyer's deposit, if it is going back too. */
    deposit: ReturningDeposit | null;
  },
): Promise<void> {
  if (!(await alertsEnabled())) return;
  const buyerRefund = refundSummary(details.sale, 'buyer', details.states);
  const heading = buyerRefund?.state ? 'Your refund is on its way' : 'Your purchase has been refunded';
  const sellerRefund = refundSummary(details.sale, 'seller');

  await send(buyer.email, `${buyerRefund?.state ? heading : 'Refunded'} — "${details.auctionTitle}"`, base(buyerRefund?.state ? 'Refund on its way' : 'Refunded', `
    ${h1(heading)}
    ${p(buyerRefund?.state
      ? `Hi ${buyer.name}, your purchase of "${details.auctionTitle}" was cancelled and your money is on its way back. Here is where it is going and why.`
      : `Hi ${buyer.name}, your purchase of "${details.auctionTitle}" has been refunded. Here is where the money went and why.`)}
    ${divider()}
    ${buyerRefund ? refundRows(details.auctionTitle, buyerRefund, details.deposit) : ''}
  `));

  // A seller who refunded the sale themselves needs no e-mail telling them so.
  if (details.by === 'seller') return;
  await send(seller.email, `Sale refunded — "${details.auctionTitle}"`, base('Sale refunded', `
    ${h1('This sale was refunded to the buyer')}
    ${p(`Hi ${seller.name}, the buyer of "${details.auctionTitle}" has been refunded. No payout will be made for this sale.`)}
    ${divider()}
    ${sellerRefund ? refundRows(details.auctionTitle, sellerRefund) : ''}
  `));
}

export async function sendDisputeResolvedEmail(
  buyer: { email: string; name: string },
  seller: { email: string; name: string },
  details: {
    auctionTitle: string;
    resolution: 'REFUNDED' | 'RELEASED';
    note: string;
    /** Present when REFUNDED: the refunded sale, worded per side here (refund-summary.ts). */
    sale?: PresentableSale;
    /** How far the buyer's money is; `state` is set when it goes back through Safepay. */
    states?: RefundStates;
    /** The buyer's deposit, if it is going back too. */
    deposit?: ReturningDeposit | null;
  },
): Promise<void> {
  if (!(await alertsEnabled())) return;
  const refunded = details.resolution === 'REFUNDED';
  const buyerRefund = refunded && details.sale ? refundSummary(details.sale, 'buyer', details.states) : undefined;
  const sellerRefund = refunded && details.sale ? refundSummary(details.sale, 'seller') : undefined;
  // The refund table already has the admin's note as its "Note" row; say it once.
  const notePara = (view: RefundSummaryView | undefined) => (view?.note ? '' : p(`Note from the admin: ${details.note}`));
  const buyerBody = `
    ${h1('Dispute resolved')}
    ${p(`Hi ${buyer.name}, an admin has reviewed your dispute on "${details.auctionTitle}".`)}
    ${divider()}
    ${p(refunded ? (buyerRefund?.state ? 'Your payment is on its way back to you.' : 'Your payment has been refunded.') : 'The seller\'s payout has been released — the item was found to have been delivered as described.')}
    ${notePara(buyerRefund)}
    ${buyerRefund ? `${divider()}${refundRows(details.auctionTitle, buyerRefund, details.deposit)}` : ''}
  `;
  const sellerBody = `
    ${h1('Dispute resolved')}
    ${p(`Hi ${seller.name}, an admin has reviewed the dispute raised on "${details.auctionTitle}".`)}
    ${divider()}
    ${p(refunded ? 'The buyer has been refunded; no payout will be sent for this sale.' : 'Your payout has been released.')}
    ${notePara(sellerRefund)}
    ${sellerRefund ? `${divider()}${refundRows(details.auctionTitle, sellerRefund)}` : ''}
  `;
  await Promise.all([
    send(buyer.email, `Dispute resolved — "${details.auctionTitle}"`, base('Dispute resolved', buyerBody)),
    send(seller.email, `Dispute resolved — "${details.auctionTitle}"`, base('Dispute resolved', sellerBody)),
  ]);
}

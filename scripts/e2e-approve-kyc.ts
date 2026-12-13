/**
 * Gives one account an approved seller KYC, for the frontend's Playwright specs that enrol a
 * throwaway seller and then list (seller KYC spec 6.6).
 *
 *   cd backend
 *   npm run e2e:approve-kyc -- <email>
 *
 * Only for the local *_test database with KYC_ENV=test (writeApprovedKyc refuses anything else).
 * The CNIC is made up per call and never printed.
 */
import { prisma } from '../src/db/prisma.js';
import { givenApprovedKyc } from '../tests/helpers/kyc.js';

const email = process.argv[2]?.trim().toLowerCase();
if (!email) {
  console.error('usage: npm run e2e:approve-kyc -- <email>');
  process.exit(2);
}

const user = await prisma.user.findUnique({ where: { email }, select: { id: true } });
if (!user) {
  console.error('e2e-approve-kyc: no account with that email.');
  await prisma.$disconnect();
  process.exit(1);
}
await givenApprovedKyc(user.id);
console.log('e2e-approve-kyc: approved.');
await prisma.$disconnect();

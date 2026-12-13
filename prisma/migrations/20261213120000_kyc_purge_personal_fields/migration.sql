-- AlterTable
ALTER TABLE "SellerVerification" ALTER COLUMN "cnicLast4" DROP NOT NULL;

-- AlterTable
ALTER TABLE "SellerBankAccount" ALTER COLUMN "accountTitle" DROP NOT NULL,
ALTER COLUMN "ibanLast4" DROP NOT NULL;


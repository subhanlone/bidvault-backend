-- DB concepts review (docs/DB-CONCEPTS-REVIEW-2026-12-05.md), finding F3: Notification.type,
-- AuditLog.action and AuditLog.entityType were free text. Each becomes a PostgreSQL enum, so the
-- database refuses a value outside the domain.
--
-- The CREATE TYPE statements are as `prisma migrate diff` generated them. The column changes are
-- not: Prisma generated DROP COLUMN + ADD COLUMN, which would delete every existing notification
-- type and audit action (and fail on a non-empty table, NOT NULL with no default). ALTER COLUMN ...
-- TYPE ... USING converts each row in place and ends in the same schema. A row holding a value that
-- is not in the enum makes the cast fail and the whole migration stop, rather than lose the row; the
-- enums list every value the code has ever written (checked against the full git history).

-- CreateEnum
CREATE TYPE "NotificationType" AS ENUM ('BID_OUTBID', 'AUCTION_WON', 'RESERVE_NOT_MET', 'LISTING_APPROVED', 'LISTING_REJECTED', 'NEW_REVIEW', 'ITEM_SHIPPED', 'PAYOUT_RECEIVED', 'DISPUTE_RAISED', 'DISPUTE_RESOLVED', 'AUCTION_CANCELLED', 'SECOND_CHANCE_OFFER', 'LISTING_RELISTED', 'REVIEW_REPLY', 'LISTING_REMOVED', 'BID_RECEIVED', 'NOT_SHIPPED_REPORTED', 'SALE_REFUNDED', 'SELLER_WELCOME', 'SELLER_LIMIT_NEAR', 'SELLER_GRADUATED', 'SELLER_LIMIT_RETURNED', 'SELLER_REVOKED', 'SELLER_RESTORED', 'SELLER_LIMIT_CHANGED', 'SELLER_LIMIT_REQUESTED');

-- CreateEnum
CREATE TYPE "AuditAction" AS ENUM ('AUCTION_CANCELLED', 'AUCTION_ENDED_EARLY', 'AUCTION_INCREMENT_CHANGED', 'AUCTION_RESERVE_LOWERED', 'DISPUTE_RESOLVED_REFUNDED', 'DISPUTE_RESOLVED_RELEASED', 'LISTING_APPROVED', 'LISTING_REJECTED', 'LISTING_REMOVED', 'LISTING_REPORT_RESOLVED', 'SELLER_ENROLLED', 'SELLER_LIMIT_REQUESTED', 'SELLER_LIMIT_SET', 'SELLER_RESTORED', 'SELLER_REVOKED', 'TRANSACTION_REFUNDED', 'TRANSACTION_VOIDED', 'TRANSACTION_VOIDED_OVERDUE', 'USER_ANONYMIZED', 'USER_REINSTATED', 'USER_SUSPENDED');

-- CreateEnum
CREATE TYPE "AuditEntityType" AS ENUM ('Auction', 'AuctionTransaction', 'Dispute', 'Listing', 'ListingReport', 'User');

-- AlterTable
ALTER TABLE "AuditLog"
  ALTER COLUMN "action" TYPE "AuditAction" USING ("action"::"AuditAction"),
  ALTER COLUMN "entityType" TYPE "AuditEntityType" USING ("entityType"::"AuditEntityType");

-- AlterTable
ALTER TABLE "Notification"
  ALTER COLUMN "type" TYPE "NotificationType" USING ("type"::"NotificationType");

-- CreateEnum
CREATE TYPE "DispatchOutboxStatus" AS ENUM ('PENDING', 'PUBLISHING', 'PUBLISHED', 'DONE', 'FAILED');

-- AlterTable
ALTER TABLE "Order" ADD COLUMN "assignedRiderId" UUID;

-- CreateTable
CREATE TABLE "DispatchOutbox" (
    "id" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "status" "DispatchOutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DispatchOutbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DispatchOutbox_orderId_key" ON "DispatchOutbox"("orderId");

-- CreateIndex
CREATE INDEX "DispatchOutbox_status_nextAttemptAt_idx" ON "DispatchOutbox"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "Order_assignedRiderId_status_idx" ON "Order"("assignedRiderId", "status");

-- One accepted offer is enough to assign an order permanently.
CREATE UNIQUE INDEX "DispatchOffer_order_accepted_key"
ON "DispatchOffer"("orderId")
WHERE "status" = 'ACCEPTED';

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_assignedRiderId_fkey"
FOREIGN KEY ("assignedRiderId") REFERENCES "Rider"("id")
ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DispatchOutbox" ADD CONSTRAINT "DispatchOutbox_orderId_fkey"
FOREIGN KEY ("orderId") REFERENCES "Order"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

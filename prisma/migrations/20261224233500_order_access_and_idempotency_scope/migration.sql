-- Add optional ownership for existing restaurants without requiring backfills.
ALTER TABLE "Restaurant" ADD COLUMN "userId" UUID;

CREATE UNIQUE INDEX "Restaurant_userId_key" ON "Restaurant"("userId");

ALTER TABLE "Restaurant"
ADD CONSTRAINT "Restaurant_userId_fkey"
FOREIGN KEY ("userId") REFERENCES "User"("id")
ON DELETE SET NULL ON UPDATE CASCADE;

-- Idempotency keys are unique per customer, not globally.
DROP INDEX "IdempotencyKey_key_key";

CREATE UNIQUE INDEX "IdempotencyKey_userId_key_key"
ON "IdempotencyKey"("userId", "key");

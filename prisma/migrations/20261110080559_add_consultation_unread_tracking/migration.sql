BEGIN;

-- Existing applications are excluded at rollout, not claimed to have been read.
ALTER TABLE "Consultation" ADD COLUMN     "needsReview" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "reviewedAt" TIMESTAMP(3),
ADD COLUMN     "reviewedById" TEXT;

-- New inserts, including from the previous backend during rollout, need review.
-- The same transaction keeps inserts from observing the temporary false default.
ALTER TABLE "Consultation" ALTER COLUMN "needsReview" SET DEFAULT true;

COMMIT;

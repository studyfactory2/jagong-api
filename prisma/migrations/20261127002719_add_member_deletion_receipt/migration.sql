-- CreateTable
CREATE TABLE "MemberDeletionReceipt" (
    "memberId" TEXT NOT NULL,
    "deletedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedById" TEXT NOT NULL,

    CONSTRAINT "MemberDeletionReceipt_pkey" PRIMARY KEY ("memberId")
);

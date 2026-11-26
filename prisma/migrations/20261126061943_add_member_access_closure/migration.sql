-- CreateTable
CREATE TABLE "MemberAccessClosure" (
    "memberId" TEXT NOT NULL,
    "closedById" TEXT NOT NULL,
    "closedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MemberAccessClosure_pkey" PRIMARY KEY ("memberId")
);

-- CreateIndex
CREATE INDEX "MemberAccessClosure_closedById_idx" ON "MemberAccessClosure"("closedById");

-- AddForeignKey
ALTER TABLE "MemberAccessClosure" ADD CONSTRAINT "MemberAccessClosure_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MemberAccessClosure" ADD CONSTRAINT "MemberAccessClosure_closedById_fkey" FOREIGN KEY ("closedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

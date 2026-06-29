-- CreateTable
CREATE TABLE "PolicyConsent" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
    "consultationId" TEXT,
    "policyVersion" TEXT NOT NULL,
    "termsAgreed" BOOLEAN NOT NULL DEFAULT false,
    "privacyAgreed" BOOLEAN NOT NULL DEFAULT false,
    "refundAgreed" BOOLEAN NOT NULL DEFAULT false,
    "cameraAgreed" BOOLEAN NOT NULL DEFAULT false,
    "operationAgreed" BOOLEAN NOT NULL DEFAULT false,
    "marketingAgreed" BOOLEAN NOT NULL DEFAULT false,
    "requiredAgreedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "marketingAgreedAt" TIMESTAMP(3),
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PolicyConsent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PolicyConsent_userId_createdAt_idx" ON "PolicyConsent"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "PolicyConsent_consultationId_createdAt_idx" ON "PolicyConsent"("consultationId", "createdAt");

-- CreateIndex
CREATE INDEX "PolicyConsent_policyVersion_idx" ON "PolicyConsent"("policyVersion");

-- AddForeignKey
ALTER TABLE "PolicyConsent" ADD CONSTRAINT "PolicyConsent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PolicyConsent" ADD CONSTRAINT "PolicyConsent_consultationId_fkey" FOREIGN KEY ("consultationId") REFERENCES "Consultation"("id") ON DELETE SET NULL ON UPDATE CASCADE;

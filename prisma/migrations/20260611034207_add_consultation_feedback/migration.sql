-- CreateTable
CREATE TABLE "ConsultationFeedback" (
    "id" TEXT NOT NULL,
    "consultationId" TEXT NOT NULL,
    "rating" INTEGER,
    "comment" TEXT NOT NULL,
    "consentAd" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ConsultationFeedback_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ConsultationFeedback_consultationId_key" ON "ConsultationFeedback"("consultationId");

-- AddForeignKey
ALTER TABLE "ConsultationFeedback" ADD CONSTRAINT "ConsultationFeedback_consultationId_fkey" FOREIGN KEY ("consultationId") REFERENCES "Consultation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

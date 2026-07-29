/*
  Warnings:

  - A unique constraint covering the columns `[eligibilityGrantId]` on the table `StudyChallenge` will be added. If there are existing duplicate values, this will fail.

*/
-- CreateIndex
CREATE UNIQUE INDEX "StudyChallenge_eligibilityGrantId_key" ON "StudyChallenge"("eligibilityGrantId");

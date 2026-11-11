/*
  Warnings:

  - A unique constraint covering the columns `[displayOrder]` on the table `User` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterTable
ALTER TABLE "User" ADD COLUMN     "displayOrder" INTEGER;

-- CreateIndex
CREATE UNIQUE INDEX "User_displayOrder_key" ON "User"("displayOrder");

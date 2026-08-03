-- CreateEnum
CREATE TYPE "MemberStatus" AS ENUM ('ACTIVE', 'BLOCKED');

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "memberStatus" "MemberStatus" NOT NULL DEFAULT 'ACTIVE';

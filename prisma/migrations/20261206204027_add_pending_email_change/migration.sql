/*
  Warnings:

  - You are about to drop the column `used` on the `EmailChangeToken` table. All the data in the column will be lost.
  - You are about to drop the column `userId` on the `EmailChangeToken` table. All the data in the column will be lost.
  - A unique constraint covering the columns `[pendingEmailChangeId,purpose]` on the table `EmailChangeToken` will be added. If there are existing duplicate values, this will fail.
  - Added the required column `pendingEmailChangeId` to the `EmailChangeToken` table without a default value. This is not possible if the table is not empty.
  - Added the required column `purpose` to the `EmailChangeToken` table without a default value. This is not possible if the table is not empty.

*/
-- CreateEnum
CREATE TYPE "public"."EmailChangeTokenPurpose" AS ENUM ('OLD_EMAIL_CONFIRMATION', 'NEW_EMAIL_VERIFICATION');

-- DropForeignKey
ALTER TABLE "public"."EmailChangeToken" DROP CONSTRAINT "EmailChangeToken_userId_fkey";

-- DropForeignKey
ALTER TABLE "public"."Message" DROP CONSTRAINT "Message_conversationId_fkey";

-- DropForeignKey
ALTER TABLE "public"."Participant" DROP CONSTRAINT "Participant_conversationId_fkey";

-- DropIndex
DROP INDEX "public"."EmailChangeToken_userId_hashedToken_idx";

-- AlterTable
ALTER TABLE "public"."EmailChangeToken" DROP COLUMN "used",
DROP COLUMN "userId",
ADD COLUMN     "pendingEmailChangeId" TEXT NOT NULL,
ADD COLUMN     "purpose" "public"."EmailChangeTokenPurpose" NOT NULL,
ADD COLUMN     "usedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "public"."PendingEmailChange" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "oldEmail" TEXT NOT NULL,
    "newEmail" TEXT NOT NULL,
    "oldEmailConfirmedAt" TIMESTAMP(3),
    "newEmailVerifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PendingEmailChange_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PendingEmailChange_userId_key" ON "public"."PendingEmailChange"("userId");

-- CreateIndex
CREATE INDEX "PendingEmailChange_expiresAt_idx" ON "public"."PendingEmailChange"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "PendingEmailChange_newEmail_key" ON "public"."PendingEmailChange"("newEmail");

-- CreateIndex
CREATE INDEX "EmailChangeToken_expiresAt_idx" ON "public"."EmailChangeToken"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "EmailChangeToken_pendingEmailChangeId_purpose_key" ON "public"."EmailChangeToken"("pendingEmailChangeId", "purpose");

-- CreateIndex
CREATE INDEX "Message_conversationId_createdAt_idx" ON "public"."Message"("conversationId", "createdAt");

-- CreateIndex
CREATE INDEX "Message_senderId_idx" ON "public"."Message"("senderId");

-- CreateIndex
CREATE INDEX "Participant_conversationId_idx" ON "public"."Participant"("conversationId");

-- AddForeignKey
ALTER TABLE "public"."Participant" ADD CONSTRAINT "Participant_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "public"."Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."Message" ADD CONSTRAINT "Message_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "public"."Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."PendingEmailChange" ADD CONSTRAINT "PendingEmailChange_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."EmailChangeToken" ADD CONSTRAINT "EmailChangeToken_pendingEmailChangeId_fkey" FOREIGN KEY ("pendingEmailChangeId") REFERENCES "public"."PendingEmailChange"("id") ON DELETE CASCADE ON UPDATE CASCADE;

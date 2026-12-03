/*
  Warnings:

  - A unique constraint covering the columns `[userId]` on the table `RecoverAccountToken` will be added. If there are existing duplicate values, this will fail.

*/
-- DropIndex
DROP INDEX "public"."RefreshToken_userId_key";

-- CreateIndex
CREATE UNIQUE INDEX "RecoverAccountToken_userId_key" ON "public"."RecoverAccountToken"("userId");

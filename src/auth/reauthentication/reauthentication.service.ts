import { Injectable, UnauthorizedException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { createHash, randomBytes } from "crypto";
import { PrismaService } from "src/prisma/prisma.service";

@Injectable()
export class ReauthenticationService {
  constructor(
    private readonly prisma: PrismaService,
  ) { }

  async generateReauthenticationProof(
    userId: string,
    intent: string,
  ) {
    // 1. Generate a cryptographically random token.
    const token = randomBytes(32).toString("hex");

    // 2. Hash the token before storing it.
    const tokenHash = createHash("sha256")
      .update(token)
      .digest("hex");

    // 3. Set a five-minute expiry.
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);

    // 4. Store only the hash.
    await this.prisma.reauthenticationProof.create({
      data: {
        userId,
        intent,
        tokenHash,
        expiresAt,
      },
    });
    // console.log("reauth reach", token);

    // 5. Return the original token for the HTTP-only cookie.
    return token;
  }

  async verifyReauthenticationProof(
    userId: string,
    intent: string,
    token: string,
    tx?: Prisma.TransactionClient,
  ) {
    const tokenHash = createHash('sha256')
      .update(token)
      .digest('hex');

    const db = tx ?? this.prisma;

    const result = await db.reauthenticationProof.updateMany({
      where: {
        userId,
        intent,
        tokenHash,
        usedAt: null,
        expiresAt: {
          gt: new Date(),
        },
      },
      data: {
        usedAt: new Date(),
      },
    });

    if (result.count !== 1) {
      throw new UnauthorizedException(
        'Your Google verification has expired or is invalid. Please verify again.',
      );
    }
  }

}



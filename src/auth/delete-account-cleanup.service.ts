
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from './auth.service';

@Injectable()
export class DeletedAccountCleanupService {
  private readonly logger = new Logger(
    DeletedAccountCleanupService.name,
  );

  constructor(
    private readonly prisma: PrismaService,
    private readonly authService: AuthService,
  ) { }

  @Cron('0 10 * * *', {
    timeZone: 'Africa/Lagos',
  })
  async handleDeletedAccounts() {
    const users = await this.prisma.user.findMany({
      where: {
        isDeleted: true,
        deletedAt: { not: null },
      },
      select: {
        id: true,
        email: true,
        userName: true,
        deletedAt: true,
        deletionWarningSent: true,
      },
    });

    const DAY_IN_MS = 24 * 60 * 60 * 1000;
    const RECOVERY_PERIOD = 30 * DAY_IN_MS;

    for (const user of users) {
      if (!user.deletedAt) continue;

      const recoveryDeadline =
        user.deletedAt.getTime() + RECOVERY_PERIOD;

      const remainingMs = recoveryDeadline - Date.now();

      // Permanently delete after 30 days.
      if (remainingMs <= 0) {
        await this.prisma.user.delete({
          where: { id: user.id },
        });

        this.logger.log(`Deleted account: ${user.email}`);
        continue;
      }

      // Send warning during the final 24 hours.
      if (
        remainingMs <= DAY_IN_MS &&
        !user.deletionWarningSent
      ) {
        const remainingSeconds = Math.ceil(
          remainingMs / 1000,
        );

        await this.authService.generateAndSendRecoverToken(
          user,
          {
            expiresIn: `${remainingSeconds}s`,
            emailType: 'warning',
          },
        );

        await this.prisma.user.update({
          where: { id: user.id },
          data: { deletionWarningSent: true },
        });

        this.logger.log(
          `Warning email sent to ${user.email}`,
        );
      }
    }
  }
}

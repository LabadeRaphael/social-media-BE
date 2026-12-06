import { BadRequestException, ConflictException, ForbiddenException, GoneException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { handlePrismaError } from './../utils/prisma.error';
import { LoginDto } from 'src/auth/dto/login.dto';
import { ForgotPswDto } from 'src/auth/dto/forgot-psw.dto';
import { RegisterDto } from 'src/auth/dto/register.dto';
import * as bcrypt from 'bcrypt';
import { AuthHelper } from 'src/auth/helpers/verify-password.helper';
import { CloudinaryService } from 'src/cloudinary/cloudinary.service';
import { randomBytes } from 'crypto';
import { ReauthenticationService } from 'src/auth/reauthentication/reauthentication.service';
import { EmailChangeTokenPurpose, Prisma } from '@prisma/client';

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authHelper: AuthHelper,
    private readonly cloudinaryService: CloudinaryService,
    private readonly reauthenticationService: ReauthenticationService,
  ) { }

  async register(user: RegisterDto, hashedPassword: string) {

    return this.prisma.user.create({
      data: {
        email: user.email,
        userName: user.userName,
        password: hashedPassword,
      },
      select: {
        id: true,
        email: true,
        userName: true,
      },
    });
  }


  async login(login: LoginDto) {
    const { email } = login;
    const user = await this.prisma.user.findUnique({
      where: { email },
    });
    return user
  }

  async findOrCreateGoogleUser({
    googleId,
    email,
    emailVerified,
    picture,
  }: {
    googleId: string;
    email: string;
    emailVerified: boolean;
    picture?: string;
  }) {
    // 1. Only accept verified Google email addresses.
    if (!googleId || !email || emailVerified !== true) {
      throw new ForbiddenException({
        code: 'GOOGLE_EMAIL_UNVERIFIED',
        message: 'Google account email must be verified.',
      });
    }

    // 2. Check whether this Google account is already linked.
    const existingGoogleAccount =
      await this.prisma.oAuthAccount.findUnique({
        where: {
          provider_providerAccountId: {
            provider: 'google',
            providerAccountId: googleId,
          },
        },
        include: {
          user: true,
        },
      });

    if (existingGoogleAccount) {
      const user = existingGoogleAccount.user;

      if (user.isDeleted) {
        throw new ForbiddenException({
          code: 'GOOGLE_ACCOUNT_DELETED',
          message: 'This account has been deleted. Please recover your account first.',
        });
      }
      //avoid emailverify for existing user
      if (!user.emailVerifiedAt) {
        return this.prisma.user.update({
          where: { id: user.id },
          data: {
            emailVerifiedAt: new Date(),
          },
        });
      }

      return user;
    }

    // 3. Check whether the email already belongs to another account.
    const existingUser = await this.findByEmail(email);

    if (existingUser) {
      if (existingUser.isDeleted) {
        throw new ForbiddenException({
          code: 'GOOGLE_ACCOUNT_DELETED',
          message: 'This account has been deleted.',
        });
      }

      throw new ConflictException({
        code: 'GOOGLE_ACCOUNT_EXISTS',
        message:
          'An account with this email already exists. Sign in using your existing method before linking Google.',
      });
    }

    // 4. Generate a unique username.
    const baseUsername =
      email
        .split('@')[0]
        .toLowerCase()
        .replace(/[^a-z0-9_]/g, '')
        .slice(0, 20) || 'google_user';

    const userName = `${baseUsername}_${randomBytes(4).toString('hex')}`;

    // 5. Create the user and Google account together.
    return this.prisma.user.create({
      data: {
        email,
        userName,
        password: null,
        avatarUrl: picture ?? null,
        emailVerifiedAt: new Date(),

        oauthAccounts: {
          create: {
            provider: 'google',
            providerAccountId: googleId,
          },
        },
      },
    });
  }

  async saveRefreshToken(userId: string, token: string, expiresAt: Date) {
    try {
      if (!userId || !token || !expiresAt) {
        throw new Error('Invalid input: userId, token, and expiresAt are required');
      }

      const user = await this.prisma.user.findUnique({ where: { id: userId } });
      console.log("prisma user", user);

      if (!user) {
        throw new Error(`User not found`);
      }

      const saved = await this.prisma.refreshToken.create({
        data: { userId, token, expiresAt },
      });
      console.log('Saved refresh token:', saved);
      return saved;
    } catch (error) {
      console.error('Failed to save refresh token:', error);
      handlePrismaError(error);
      throw error;
    }
  }

  async findByEmail(email: string) {
    return this.prisma.user.findUnique({
      where: { email },
    });
  }
  // async saveResetPswToken(userId: string, hashedPswToken: string, expiresAt: Date) {
  //   return this.prisma.passwordResetToken.create({
  //     data: {
  //       hashedPswToken,
  //       userId,
  //       expiresAt
  //     },
  //   });
  // }
  async saveResetPswToken(
    userId: string,
    hashedPswToken: string,
    expiresAt: Date,
  ) {
    return this.prisma.$transaction(async (tx) => {
      // Invalidate all previous unused reset tokens.
      await tx.passwordResetToken.updateMany({
        where: {
          userId,
          used: false,
        },
        data: {
          used: true,
        },
      });

      // Save the new reset token.
      return tx.passwordResetToken.create({
        data: {
          hashedPswToken,
          userId,
          expiresAt,
        },
      });
    });
  }

  async completePasswordReset(
    userId: string,
    tokenRecordId: string,
    hashedPassword: string,
  ) {
    const now = new Date();

    return this.prisma.$transaction(async (tx) => {
      // 1. Atomically claim the reset token.
      const claimedToken = await tx.passwordResetToken.updateMany({
        where: {
          id: tokenRecordId,
          userId,
          used: false,
          expiresAt: {
            gt: now,
          },
        },
        data: {
          used: true,
        },
      });

      if (claimedToken.count !== 1) {
        return false;
      }

      // 2. Update only an account that is still active.
      const updatedUser = await tx.user.updateMany({
        where: {
          id: userId,
          isDeleted: false,
        },
        data: {
          password: hashedPassword,
          failedAuthAttempts: 0,
          authLockedUntil: null,
        },
      });

      if (updatedUser.count !== 1) {
        throw new ForbiddenException(
          'This account is deleted. Please recover your account first.',
        );
      }

      // 3. Invalidate any other unused reset tokens.
      await tx.passwordResetToken.updateMany({
        where: {
          userId,
          used: false,
        },
        data: {
          used: true,
        },
      });

      // 4. Revoke existing sessions.
      await tx.refreshToken.deleteMany({
        where: { userId },
      });

      return true;
    });
  }

  async isGoogleAccountLinked(userId: string, googleId: string) {
    const account = await this.prisma.oAuthAccount.findFirst({
      where: {
        provider: 'google',
        providerAccountId: googleId,
        userId,
        user: {
          isDeleted: false,
        },
      },
      select: {
        id: true,
      },
    });

    return !!account;
  }
  async hasPassword(userId: string): Promise<boolean> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        password: true,
      },
    });

    return Boolean(user?.password);
  }

  async saveRecoverActToken(
    userId: string,
    hashedToken: string,
    expiresAt: Date,
  ) {
    return this.prisma.recoverAccountToken.upsert({
      where: { userId },
      update: {
        hashedToken,
        expiresAt,
        used: false,
      },
      create: {
        userId,
        hashedToken,
        expiresAt,
        used: false,
      },
    });
  }


  async restoreAccountWithToken(userId: string, token: string) {
    const now = new Date();
    const recoveryPeriod = 30 * 24 * 60 * 60 * 1000;

    return this.prisma.$transaction(async (tx) => {
      // 1. Find the account.
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          isDeleted: true,
          deletedAt: true,
        },
      });

      if (!user) {
        throw new NotFoundException("Account not found.");
      }

      // 2. Ensure the account is awaiting recovery.
      if (!user.isDeleted || !user.deletedAt) {
        throw new BadRequestException(
          "This account is not awaiting recovery.",
        );
      }

      // 3. Enforce the 30-day recovery period.
      const recoveryDeadline =
        user.deletedAt.getTime() + recoveryPeriod;

      if (recoveryDeadline <= now.getTime()) {
        throw new GoneException(
          "Account recovery period has expired.",
        );
      }

      // 4. Find the latest unused recovery token.
      const tokenRecord = await tx.recoverAccountToken.findFirst({
        where: {
          userId,
          used: false,
        },
        orderBy: {
          createdAt: "desc",
        },
      });

      if (!tokenRecord) {
        throw new BadRequestException(
          "Recovery link is invalid or already used.",
        );
      }

      // 5. Check database token expiry.
      if (tokenRecord.expiresAt <= now) {
        throw new GoneException(
          "Recovery link has expired. Please request a new one.",
        );
      }

      // 6. Verify the supplied token against its stored hash.
      const isValidToken = await bcrypt.compare(
        token,
        tokenRecord.hashedToken,
      );

      if (!isValidToken) {
        throw new ForbiddenException("Invalid recovery token.");
      }

      // 7. Atomically consume the recovery token.
      const consumedToken = await tx.recoverAccountToken.updateMany({
        where: {
          id: tokenRecord.id,
          userId,
          used: false,
          expiresAt: {
            gt: now,
          },
        },
        data: {
          used: true,
        },
      });

      if (consumedToken.count !== 1) {
        throw new BadRequestException(
          "Recovery link already used or expired.",
        );
      }

      // 8. Restore the account.
      const restoredUser = await tx.user.updateMany({
        where: {
          id: userId,
          isDeleted: true,
          deletedAt: user.deletedAt,
        },
        data: {
          isDeleted: false,
          deletedAt: null,
          deletionWarningSent: false,
        },
      });

      if (restoredUser.count !== 1) {
        throw new ConflictException(
          "Account could not be restored. Please try again.",
        );
      }

      // 9. Revoke all existing refresh tokens.
      await tx.refreshToken.deleteMany({
        where: { userId },
      });

      // 10. Delete the consumed recovery token.
      await tx.recoverAccountToken.deleteMany({
        where: {
          id: tokenRecord.id,
          userId,
        },
      });

      return true;
    });
  }



  // async saveEmailChangeToken(userId: string, hashedEmailChangeToken: string, expiresAt: Date) {
  //   return this.prisma.emailChangeToken.create({
  //     data: {
  //       hashedToken: hashedEmailChangeToken,
  //       userId,
  //       expiresAt
  //     },
  //   });
  // }

  async createPendingEmailChange(
    userId: string,
    oldEmail: string,
    newEmail: string,
    expiresAt: Date,
    oldEmailTokenHash: string,
    newEmailTokenHash: string,
  ) {
    return this.prisma.pendingEmailChange.upsert({
      where: { userId },

      create: {
        userId,
        oldEmail,
        newEmail,
        expiresAt,
        tokens: {
          create: [
            {
              hashedToken: oldEmailTokenHash,
              purpose: EmailChangeTokenPurpose.OLD_EMAIL_CONFIRMATION,
              expiresAt,
            },
            {
              hashedToken: newEmailTokenHash,
              purpose: EmailChangeTokenPurpose.NEW_EMAIL_VERIFICATION,
              expiresAt,
            },
          ],
        },
      },

      update: {
        oldEmail,
        newEmail,
        oldEmailConfirmedAt: null,
        newEmailVerifiedAt: null,
        expiresAt,
        tokens: {
          deleteMany: {},
          create: [
            {
              hashedToken: oldEmailTokenHash,
              purpose: EmailChangeTokenPurpose.OLD_EMAIL_CONFIRMATION,
              expiresAt,
            },
            {
              hashedToken: newEmailTokenHash,
              purpose: EmailChangeTokenPurpose.NEW_EMAIL_VERIFICATION,
              expiresAt,
            },
          ],
        },
      },
    });
  }

  async confirmEmailChangeToken(tokenHash: string) {
    const now = new Date();

    try {
      return await this.prisma.$transaction(
        async (tx) => {
          const token = await tx.emailChangeToken.findUnique({
            where: { hashedToken: tokenHash },
            include: {
              pendingEmailChange: {
                include: {
                  user: true,
                },
              },
            },
          });

          if (!token || token.usedAt) {
            throw new BadRequestException('Invalid or already used token');
          }

          if (
            token.expiresAt <= now ||
            token.pendingEmailChange.expiresAt <= now
          ) {
            throw new GoneException('Email change request has expired');
          }

          const pending = token.pendingEmailChange;
          const user = pending.user;

          if (user.isDeleted || user.email !== pending.oldEmail) {
            throw new BadRequestException('This email change request is no longer valid');
          }

          // Claim the token so it cannot be used twice.
          const claimedToken = await tx.emailChangeToken.updateMany({
            where: {
              id: token.id,
              usedAt: null,
              expiresAt: { gt: now },
            },
            data: {
              usedAt: now,
            },
          });

          if (claimedToken.count !== 1) {
            throw new BadRequestException('Invalid or already used token');
          }

          // Record the confirmation based on the token's purpose.
          if (
            token.purpose ===
            EmailChangeTokenPurpose.OLD_EMAIL_CONFIRMATION
          ) {
            const confirmation = await tx.pendingEmailChange.updateMany({
              where: {
                id: pending.id,
                oldEmailConfirmedAt: null,
                expiresAt: { gt: now },
              },
              data: {
                oldEmailConfirmedAt: now,
              },
            });
            if (confirmation.count !== 1) {
              throw new BadRequestException(
                'Old email confirmation could not be recorded.',
              );
            }
          } else if (
            token.purpose ===
            EmailChangeTokenPurpose.NEW_EMAIL_VERIFICATION
          ) {
            const confirmation = await tx.pendingEmailChange.updateMany({
              where: {
                id: pending.id,
                newEmailVerifiedAt: null,
                expiresAt: { gt: now },
              },
              data: {
                newEmailVerifiedAt: now,
              },
            });
            if (confirmation.count !== 1) {
              throw new BadRequestException(
                'New email confirmation could not be recorded.',
              );
            }
          } else {
            throw new BadRequestException('Invalid email change token purpose');
          }

          const updatedPending =
            await tx.pendingEmailChange.findUnique({
              where: { id: pending.id },
            });

          if (!updatedPending) {
            throw new BadRequestException('Email change request not found');
          }

          // Both confirmations are required.
          if (
            !updatedPending.oldEmailConfirmedAt ||
            !updatedPending.newEmailVerifiedAt
          ) {
            return {
              status: true,
              completed: false,
              message: 'Confirmation received. Waiting for the other email confirmation.',
            };
          }

          // Change the email only if the original email is still current.
          const updatedUser = await tx.user.updateMany({
            where: {
              id: user.id,
              email: pending.oldEmail,
              isDeleted: false,
            },
            data: {
              email: pending.newEmail,
              emailVerifiedAt: now,
            },
          });

          if (updatedUser.count !== 1) {
            throw new ConflictException(
              'Your email has changed or this request is no longer valid',
            );
          }

          // Revoke existing refresh-token sessions.
          await tx.refreshToken.deleteMany({
            where: { userId: user.id },
          });

          // Deleting the pending request also deletes its tokens through
          // the schema's onDelete: Cascade relation.
          await tx.pendingEmailChange.delete({
            where: { id: pending.id },
          });

          return {
            status: true,
            completed: true,
            message: 'Email address successfully changed',
          };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        },
      );
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException('This email address is already in use');
      }

      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2034'
      ) {
        throw new ConflictException(
          'This confirmation is being processed. Please try again.',
        );
      }

      throw error;
    }
  }

  async findPendingEmailChange(userId: string) {
    return this.prisma.pendingEmailChange.findUnique({
      where: { userId },
      include: {
        tokens: true,
      },
    });
  }

  async updateEmailChangeConfirmation(
    pendingEmailChangeId: string,
    purpose: EmailChangeTokenPurpose,
  ) {
    const confirmedAt = new Date();

    return this.prisma.pendingEmailChange.update({
      where: { id: pendingEmailChangeId },
      data:
        purpose === EmailChangeTokenPurpose.OLD_EMAIL_CONFIRMATION
          ? { oldEmailConfirmedAt: confirmedAt }
          : { newEmailVerifiedAt: confirmedAt },
    });
  }

  async deletePendingEmailChange(userId: string) {
    return this.prisma.pendingEmailChange.deleteMany({
      where: { userId },
    });
  }
  async completeEmailChange(userId: string) {
    return this.prisma.$transaction(async (tx) => {
      const pending = await tx.pendingEmailChange.findUnique({
        where: { userId },
      });

      if (!pending) {
        throw new NotFoundException(
          'No pending email change request found.',
        );
      }

      if (pending.expiresAt <= new Date()) {
        throw new BadRequestException(
          'This email change request has expired.',
        );
      }

      if (
        !pending.oldEmailConfirmedAt ||
        !pending.newEmailVerifiedAt
      ) {
        throw new BadRequestException(
          'Both email addresses must be confirmed.',
        );
      }

      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { email: true },
      });

      if (!user || user.email !== pending.oldEmail) {
        throw new BadRequestException(
          'Your account email has changed. Please start again.',
        );
      }

      const existingUser = await tx.user.findUnique({
        where: { email: pending.newEmail },
        select: { id: true },
      });

      if (existingUser) {
        throw new ConflictException(
          'This email address is already associated with another account.',
        );
      }

      await tx.user.update({
        where: { id: userId },
        data: {
          email: pending.newEmail,
          emailVerifiedAt: new Date(),
        },
      });

      await tx.refreshToken.deleteMany({
        where: { userId },
      });

      await tx.pendingEmailChange.delete({
        where: { id: pending.id },
      });

      return {
        message: 'Email address changed successfully.',
        status: true,
      };
    });
  }


  async saveEmailVerificationToken(
    userId: string,
    tokenHash: string,
    expiresAt: Date,
  ) {
    return this.prisma.emailVerificationToken.upsert({
      where: { userId },
      create: {
        userId,
        tokenHash,
        expiresAt,
      },
      update: {
        tokenHash,
        expiresAt,
      },
    });
  }

  async findEmailVerificationToken(tokenHash: string) {
    return this.prisma.emailVerificationToken.findUnique({
      where: { tokenHash },
    });
  }
  async completeEmailVerification(
    userId: string,
    tokenId: string,
  ) {
    const now = new Date();

    return this.prisma.$transaction(async (tx) => {
      // 1. Atomically consume the verification token.
      const consumedToken =
        await tx.emailVerificationToken.deleteMany({
          where: {
            id: tokenId,
            userId,
            expiresAt: {
              gt: now,
            },
          },
        });

      if (consumedToken.count !== 1) {
        return false;
      }

      // 2. Mark the account as verified.
      const updatedUser = await tx.user.updateMany({
        where: {
          id: userId,
          isDeleted: false,
        },
        data: {
          emailVerifiedAt: now,
        },
      });

      if (updatedUser.count !== 1) {
        throw new ForbiddenException(
          'This account cannot be verified.',
        );
      }

      return true;
    });
  }
  // async consumeReauthenticationProof(
  //   userId: string,
  //   intent: string,
  //   tokenHash: string,
  // ) {
  //   const result = await this.prisma.reauthenticationProof.updateMany({
  //     where: {
  //       userId,
  //       intent,
  //       tokenHash,
  //       usedAt: null,
  //       expiresAt: {
  //         gt: new Date(),
  //       },
  //     },
  //     data: {
  //       usedAt: new Date(),
  //     },
  //   });

  //   return result.count === 1;
  // }
  async findResetToken(userId: string) {
    console.log("userId", userId);

    return this.prisma.passwordResetToken.findFirst({
      where: { userId, used: false },
      orderBy: {
        createdAt: 'desc',
      },
    });
  }


  async updatePassword(userId: string, hashedPassword: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new Error(`User not found`);
    }
    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        failedAuthAttempts: 0,
        authLockedUntil: null,
      },
    });
    return this.prisma.user.update({
      where: { id: userId },
      data: { password: hashedPassword },
    });
  }
  async updateTokenState(userId: string) {
    return this.prisma.passwordResetToken.updateMany({
      where: { userId: userId },
      data: { used: true },
    });
  }

  async findById(userId?: string) {
    return this.prisma.user.findUnique({
      where: { id: userId },
    });
  }

  async deleteAllRefreshTokens(userId: string) {
    return this.prisma.refreshToken.deleteMany({
      where: { userId },
    });
  }

  async logout(refreshToken: string) {

    const token = await this.prisma.refreshToken.findFirst({
      where: { token: refreshToken },
    });
    if (token) {
      await this.prisma.refreshToken.delete({
        where: { id: token.id },
      });
    }
  }

  async validateRefreshToken(oldRefreshToken: string) {
    return this.prisma.refreshToken.findFirst({
      where: { token: oldRefreshToken },
    });
  }

  async deleteRefreshToken(oldRefreshToken: string) {
    await this.prisma.refreshToken.deleteMany({
      where: {
        token: oldRefreshToken,
      },
    });
  }


  async getUserByUsername(normalized: string, currentUserId: string) {
    return this.prisma.user.findMany({
      where: {
        userName: {
          contains: normalized,
          mode: 'insensitive',
        }, id: {
          not: currentUserId, // exclude the logged-in user
        },
      }, select: {
        id: true,
        email: true,
        userName: true,
      },
    });
  }
  async getUserProfile(userId?: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        userName: true,
        avatarUrl: true,
        password: true,
        blockedUsers: { select: { id: true } },
      },
    });

    if (!user) return null;

    const { password, ...userProfile } = user;

    return {
      ...userProfile,
      hasPassword: Boolean(password),
    };
  }
  async blockUser(userId?: string, targetUserId?: string) {
    console.log("reach here");
    console.log("From block", userId, targetUserId);

    return this.prisma.user.update({
      where: { id: userId },
      data: {
        blockedUsers: {
          connect: { id: targetUserId },
        },
      },
    });

  }
  async unblockUser(userId?: string, blockedUserId?: string) {
    const isBlocked = await this.prisma.user.findFirst({
      where: { id: userId, blockedUsers: { some: { id: blockedUserId } } },
    });

    if (!isBlocked) {
      console.log("user not block");

      return { success: false, message: 'User was not blocked' };
    }

    return await this.prisma.user.update({
      where: { id: userId },
      data: {
        blockedUsers: {
          disconnect: { id: blockedUserId },
        },
      },
      select: {
        id: true,
        blockedUsers: { select: { id: true } },
      },

    });
  }
  // async updateUser(
  //   userId: string,
  //   data: { userName?: string; password?: string; re_auth_psw: string },
  //   avatar?: Express.Multer.File
  // ) {
  //   const updateData: any = {};

  //   const user = await this.prisma.user.findUnique({
  //     where: { id: userId },
  //   });

  //   if (!user) throw new NotFoundException('User not found');

  //   // validate password input
  //   if (!data.re_auth_psw) {
  //     throw new BadRequestException('Password is required');
  //   }

  //   // verify password
  //   await this.authHelper.verifyPasswordOrThrow(user.id, data.re_auth_psw);



  //   // handle avatar
  //   let avatarUrl: string | undefined;

  //   if (avatar && !avatar.mimetype.startsWith('image/')) {
  //     throw new BadRequestException('Only image files are allowed');
  //   }

  //   if (avatar) {
  //     const uploadResult = await this.cloudinaryService.uploadFile(avatar);

  //     if (!('secure_url' in uploadResult)) {
  //       throw new BadRequestException('Cloudinary upload failed');
  //     }

  //     avatarUrl = uploadResult.secure_url;
  //   }

  //   // update fields
  //   if (data.userName) updateData.userName = data.userName;

  //   if (data.password) {
  //     const hashedPassword = await bcrypt.hash(data.password, 10);
  //     updateData.password = hashedPassword;
  //   }

  //   if (avatarUrl) {
  //     updateData.avatarUrl = avatarUrl;
  //   }

  //   const updatedUser = await this.prisma.user.update({
  //     where: { id: userId },
  //     data: updateData,
  //     select: {
  //       id: true,
  //       userName: true,
  //       email: true,
  //       avatarUrl: true,
  //     },
  //   });
  //   return updatedUser;
  // }

  // async softDeleteUser(userId: string, password: string) {
  //   const user = await this.prisma.user.findUnique({
  //     where: { id: userId },
  //   });
  //   console.log(user);

  //   if (!user) throw new ForbiddenException('User not found');
  //   await this.authHelper.verifyPasswordOrThrow(
  //     user.id,
  //     password
  //   );
  //   // const passwordMatches = await bcrypt.compare(password, user.password);
  //   // if (!passwordMatches) throw new ForbiddenException('Incorrect password');

  //   // Soft delete
  //   const deleteAccount = await this.prisma.user.update({
  //     where: { id: userId },
  //     data: {
  //       isDeleted: true,
  //       deletedAt: new Date(),
  //     },
  //     select: {
  //       id: true,
  //       userName: true,
  //       email: true,
  //       isDeleted: true
  //     }

  //   });
  //   const deletionWarningState = await this.prisma.user.update({
  //     where: { id: userId },
  //     data: { deletionWarningSent: false },
  //   })
  //   console.log("deletionWarningState", deletionWarningState);

  //   console.log(deleteAccount);

  //   return deleteAccount

  // }
  async updateUser(
    userId: string,
    data: {
      userName?: string;
      password?: string;
      re_auth_psw?: string;
    },
    avatar?: Express.Multer.File,
    googleProof?: string,
  ) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const updateData: any = {};

    // Only require reauthentication when changing a password.
    if (data.password) {
      if (user.password) {
        if (!data.re_auth_psw) {
          throw new UnauthorizedException(
            'Please enter your current password.',
          );
        }

        await this.authHelper.verifyPasswordOrThrow(
          user.id,
          data.re_auth_psw,
        );
      } else {
        if (!googleProof) {
          throw new UnauthorizedException(
            'Please verify your Google account first.',
          );
        }

        // Verify a one-time proof with intent: 'set-password'.
        await this.reauthenticationService.verifyReauthenticationProof(
          user.id,
          'set-password',
          googleProof,
        );
      }

      updateData.password = await bcrypt.hash(data.password, 10);
    }

    // Update username only when it actually changes.
    if (
      data.userName !== undefined &&
      data.userName !== user.userName
    ) {
      updateData.userName = data.userName;
    }

    if (avatar && !avatar.mimetype.startsWith('image/')) {
      throw new BadRequestException('Only image files are allowed');
    }

    if (avatar) {
      const uploadResult = await this.cloudinaryService.uploadFile(avatar);

      if (!('secure_url' in uploadResult)) {
        throw new BadRequestException('Cloudinary upload failed');
      }

      updateData.avatarUrl = uploadResult.secure_url;
    }

    // Nothing changed: don't make an unnecessary database update.
    if (Object.keys(updateData).length === 0) {
      return {
        message: 'No changes to save.',
        status: true,
        user: {
          id: user.id,
          userName: user.userName,
          email: user.email,
          avatarUrl: user.avatarUrl,
        },
      };
    }

    const updatedUser = await this.prisma.user.update({
      where: { id: userId },
      data: updateData,
      select: {
        id: true,
        userName: true,
        email: true,
        avatarUrl: true,
      },
    });

    return {
      message: 'Profile updated successfully.',
      status: true,
      user: updatedUser,
    };
  }
  // async createReauthenticationProof(
  //   userId: string,
  //   intent: string,
  //   tokenHash: string,
  //   expiresAt: Date,
  // ) {
  //   return this.prisma.reauthenticationProof.create({
  //     data: {
  //       userId,
  //       intent,
  //       tokenHash,
  //       expiresAt,
  //     },
  //   });
  // }
  async softDeleteUser(userId: string, password: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new ForbiddenException('User not found');
    }

    if (user.isDeleted) {
      throw new BadRequestException('Account is already deleted.');
    }

    // Verify the user's current password.
    await this.authHelper.verifyPasswordOrThrow(user.id, password);

    return this.prisma.$transaction(async (tx) => {
      const deleted = await tx.user.updateMany({
        where: {
          id: userId,
          isDeleted: false,
        },
        data: {
          isDeleted: true,
          deletedAt: new Date(),
          deletionWarningSent: false,
        },
      });

      if (deleted.count !== 1) {
        throw new BadRequestException('Account is already deleted.');
      }

      // Revoke all existing sessions.
      await tx.refreshToken.deleteMany({
        where: { userId },
      });

      return tx.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          userName: true,
          email: true,
          isDeleted: true,
        },
      });
    });
  }

  async softDeleteUserWithGoogle(userId: string, googleId: string) {
    // 1. Find the Google identity linked to this Nestfinity account.
    const account = await this.prisma.oAuthAccount.findFirst({
      where: {
        provider: 'google',
        providerAccountId: googleId,
        userId,
      },
      select: {
        id: true,
      },
    });

    if (!account) {
      throw new ForbiddenException(
        'This Google account is not linked to your Nestfinity account.',
      );
    }

    // 2. Soft-delete the account.
    return this.prisma.$transaction(async (tx) => {
      const deleted = await tx.user.updateMany({
        where: {
          id: userId,
          isDeleted: false,
        },
        data: {
          isDeleted: true,
          deletedAt: new Date(),
          deletionWarningSent: false,
        },
      });

      if (deleted.count !== 1) {
        throw new BadRequestException(
          'Account is already deleted.',
        );
      }

      // 3. Revoke all existing sessions.
      await tx.refreshToken.deleteMany({
        where: { userId },
      });

      // 4. Return the deleted account information.
      return tx.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          userName: true,
          email: true,
          isDeleted: true,
        },
      });
    });
  }

  async deleteRecoverToken(userId: string) {
    return this.prisma.recoverAccountToken.deleteMany({
      where: { userId },
    });
  }
  async deleteEmailChangeToken(userId: string) {
    return this.prisma.emailChangeToken.deleteMany({
      where: { userId },
    });
  }
  async findRecoverToken(userId: string) {
    return this.prisma.recoverAccountToken.findFirst({
      where: {
        userId,
        used: false,
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
  }
  async findEmailChangeToken(userId: string) {
    return this.prisma.emailChangeToken.findFirst({
      where: {
        userId,
        used: false,
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
  }
  async restoreAccount(userId: string) {
    return this.prisma.user.update({
      where: { id: userId },
      data: {
        deletedAt: null,
        isDeleted: false,
        deletionWarningSent: false,
      },
    });
  }
  async updateRecoverTokenState(userId: string) {
    return this.prisma.recoverAccountToken.updateMany({
      where: {
        userId,
        used: false,
      },
      data: {
        used: true,
      },
    });
  }
  async updateChangeEmailState(userId: string) {
    return this.prisma.emailChangeToken.updateMany({
      where: {
        userId,
        used: false,
      },
      data: {
        used: true,
      },
    });
  }
  async updateEmail(userId: string, newEmail: string) {
    return this.prisma.user.update({
      where: { id: userId },
      data: {
        email: newEmail,
      },
    });
  }
  // async resetFailedAttempts(userId: string) {
  //   return this.prisma.user.update({
  //     where: { id: userId },
  //     data: {
  //       failedAuthAttempts: 0,
  //       authLockedUntil: null,
  //     },
  //   });
  // }

}


import { createHash, randomBytes, randomUUID } from 'crypto';

import * as bcrypt from 'bcrypt';
import * as ms from 'ms';

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  HttpException,
  Inject,
  Injectable,
  InternalServerErrorException,
  UnauthorizedException,
} from '@nestjs/common';

import { JwtService } from '@nestjs/jwt';
import { ConfigType } from '@nestjs/config';
import { User } from '@prisma/client';

import authConfig from 'src/config/auth.config';

import { UsersService } from '../users/users.service';

import {
  sendEmailChangeVerification,
  sendEmailVerification,
  sendOldEmailChangeConfirmation,
  sendRecoverAccountEmail,
  sendResetPasswordEmail,
  sendWarningRecoverAccount,
} from '../utils/mailer';

import { AuthHelper } from './helpers/verify-password.helper';
import { ReauthenticationService } from './reauthentication/reauthentication.service';
import { SafeUser, TokenPurpose } from './types/auth.types';

import { ForgotPswDto } from './dto/forgot-password.dto';
import { LoginDto } from './dto/login.dto';
import { RecoverDto } from './dto/recover-account.dto';
import { SignUpDto } from './dto/sign-up.dto';
import { RequestEmailChangeDto } from './dto/request-email-change.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { VerifyActDto } from './dto/verify-account.dto';
import { VerifyEmailChangeDto } from './dto/verify-email-change.dto';
import { VerifyEmailDto } from './dto/verify-email.dto';
import { ResendVerificationDto } from './dto/resend-verification.dto';

@Injectable()
export class AuthService {
  constructor(
    private readonly usersService: UsersService,
    @Inject(authConfig.KEY)
    private readonly authConfiguration: ConfigType<typeof authConfig>,
    private readonly jwtService: JwtService,
    private readonly authHelper: AuthHelper,
    private readonly reauthenticationService: ReauthenticationService,
  ) { }

  private async signToken<T>(userId: string, expiresIn: string, secret: string, payload?: T,) {
    return this.jwtService.signAsync({
      sub: userId,
      ...payload
    }, {
      secret: secret,
      expiresIn: expiresIn,
      audience: this.authConfiguration.jwtAudience,
      issuer: this.authConfiguration.jwtIssuer
    })
  }

  private async generateLoginTokens(user: User) {
    // 1. Create a unique ID for this login session.
    const sessionId = randomUUID();

    // 2. Generate the access token.
    const accessToken = await this.signToken(
      user.id,
      this.authConfiguration.jwtAccessExpiration!,
      this.authConfiguration.jwtAccessSecret!,
      { email: user.email },
    );

    // 3. Generate the refresh token with its session ID.
    const refreshToken = await this.signToken(
      user.id,
      this.authConfiguration.jwtRefreshExpiration!,
      this.authConfiguration.jwtRefreshSecret!,
      { sid: sessionId },
    );

    // 4. Calculate refresh token expiry.
    const expiresAt = this.getExpiryDate(
      this.authConfiguration.jwtRefreshExpiration!,
    );

    // 5. Hash the refresh token before storing it.
    const refreshTokenHash = createHash('sha256')
      .update(refreshToken)
      .digest('hex');

    // 6. Persist the session.
    await this.usersService.createSession(
      sessionId,
      user.id,
      refreshTokenHash,
      expiresAt,
    );

    // 7. Get access token expiry.
    const decoded = this.jwtService.verify(accessToken, {
      secret: this.authConfiguration.jwtAccessSecret,
      audience: this.authConfiguration.jwtAudience,
      issuer: this.authConfiguration.jwtIssuer,
    });

    // 8. Return the existing frontend response structure.
    return {
      accessToken,
      refreshToken,
      accessTokenExpireAt: decoded.exp * 1000,
    };
  }
  private async generateResetToken(user: User) {
    const resetPswToken = await this.signToken(
      user.id,
      this.authConfiguration.jwtResetPswExpiration!,
      this.authConfiguration.jwtResetPswSecret!
    );

    return resetPswToken;
  }

  private generateSecureToken(type: TokenPurpose) {
    const token = randomBytes(32).toString('hex');

    const tokenHash = createHash('sha256')
      .update(token)
      .digest('hex');

    return {
      token,
      tokenHash,
      type
    };
  }

  private getExpiryDate(expiresIn: string): Date {
    const duration = ms(expiresIn as ms.StringValue);

    if (typeof duration !== 'number' || !Number.isFinite(duration)) {
      throw new InternalServerErrorException(
        `Invalid token expiration duration: ${expiresIn}`,
      );
    }

    return new Date(Date.now() + duration);
  }

  async signup(signUpDto: SignUpDto) {
    // 1. Hash the user's password.
    const { password } = signUpDto
    const hashedPassword = await bcrypt.hash(password, 10);

    // 2. Create the account.
    const newUser = await this.usersService.signup(
      signUpDto,
      hashedPassword,
    );

    // 3. Generate a secure random verification token.
    const { token: verificationToken, tokenHash } = this.generateSecureToken("email-verification");

    // 4. Set the token expiration.
    const expiresAt = this.getExpiryDate(
      this.authConfiguration.jwtVerifyEmailExpiration!,
    );
    // 5. Save the hashed token.
    await this.usersService.saveEmailVerificationToken(
      newUser.id,
      tokenHash,
      expiresAt,
    );

    // 6. Send the original token to the user's email.
    await sendEmailVerification(
      newUser.email,
      verificationToken,
    );

    return {
      message: 'Registration successful. Please check your email to verify your account.',
    };
  }

  async login(login: LoginDto) {
    const user = await this.usersService.login(login);

    if (!user) {
      throw new UnauthorizedException('Invalid email or password.');
    }

    const verifiedUser = await this.authHelper.verifyPasswordOrThrow(
      user.id,
      login.password,
    );

    if (!verifiedUser.emailVerifiedAt) {
      throw new ForbiddenException(
        'Please verify your email before logging in.',
      );
    }

    return this.generateLoginTokens(verifiedUser);
  }

  async loginWithGoogle({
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
    const user = await this.usersService.findOrCreateGoogleUser({
      googleId,
      email,
      emailVerified,
      picture,
    });

    return this.generateLoginTokens(user);
  }

  async forgotPassword(forgotDto: ForgotPswDto) {
    const { email } = forgotDto;

    const user = await this.usersService.findByEmail(email);
    if (!user) {
      console.log(`Password reset requested for non-existent email: ${forgotDto.email}`);
      return;
    }

    // Prevent password reset on deleted accounts.
    if (user.isDeleted) {
      console.log(`Password reset requested for deleted account: ${email}`);
      return;
    }

    const resetPswToken = await this.generateResetToken(user)

    const expiresAt = this.getExpiryDate(
      this.authConfiguration.jwtResetPswExpiration!,
    );
    const hashedPswToken = await bcrypt.hash(resetPswToken, 10);
    await this.usersService.saveResetPswToken(user?.id, hashedPswToken, expiresAt)

    // Send email with nodemailer util
    await sendResetPasswordEmail(user.email, resetPswToken);

  }

  async resetPassword(resetDto: ResetPasswordDto) {
    const { newPassword, confirmPassword, token } = resetDto;

    if (newPassword !== confirmPassword) {
      throw new BadRequestException('Passwords do not match');
    }

    try {
      // 1. Verify the JWT signature, expiry, audience and issuer.
      const payload = await this.jwtService.verifyAsync(token, {
        secret: this.authConfiguration.jwtResetPswSecret,
        audience: this.authConfiguration.jwtAudience,
        issuer: this.authConfiguration.jwtIssuer,
      });

      const userId = payload.sub;

      if (!userId) {
        throw new BadRequestException('Invalid reset token.');
      }

      // 2. Find the account.
      const user = await this.usersService.findById(userId);

      if (!user) {
        throw new UnauthorizedException('Invalid token or user not found');
      }

      // 3. Do not allow password changes on deleted accounts.
      if (user.isDeleted) {
        throw new ForbiddenException(
          'This account is deleted. Please recover your account first.',
        );
      }

      // 4. Find the corresponding unused reset-token record.
      const tokenRecord = await this.usersService.findResetToken(userId);

      if (!tokenRecord) {
        throw new BadRequestException(
          'This reset link is invalid or has already been used.',
        );
      }

      // 5. Check database expiry as well as JWT expiry.
      if (tokenRecord.expiresAt <= new Date()) {
        throw new GoneException(
          'Reset link has expired. Please request a new one.',
        );
      }

      // 6. Verify that this JWT matches the stored hash.
      const match = await bcrypt.compare(
        token,
        tokenRecord.hashedPswToken,
      );

      if (!match) {
        throw new ForbiddenException('Invalid reset token');
      }

      // 7. Prevent reusing the existing password.
      // Google-only users have no existing password, so this check is skipped.
      if (
        user.password &&
        await bcrypt.compare(newPassword, user.password)
      ) {
        throw new BadRequestException(
          'New password cannot be the same as the old one',
        );
      }

      // 8. Hash the new password.
      const hashedPassword = await bcrypt.hash(newPassword, 10);

      // 9. Atomically update password, consume tokens and revoke sessions.
      const completed = await this.usersService.completePasswordReset(
        userId,
        tokenRecord.id,
        hashedPassword,
      );

      if (!completed) {
        throw new BadRequestException(
          'This reset link is invalid, expired or has already been used.',
        );
      }

      return {
        status: true,
        message: 'Password successfully updated. Please log in again.',
      };
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === 'PASSWORD_RESET_ACCOUNT_INACTIVE'
      ) {
        throw new ConflictException(
          'Password reset could not be completed because the account is inactive.',
        );
      }

      if (error instanceof HttpException) {
        throw error;
      }

      if (error instanceof Error && error.name === 'TokenExpiredError') {
        throw new GoneException(
          'Reset token has expired. Please request a new one.',
        );
      }

      if (error instanceof Error && error.name === 'JsonWebTokenError') {
        throw new BadRequestException('Invalid reset token.');
      }

      throw new InternalServerErrorException(
        'Unable to reset password. Please try again.',
      );
    }
  }
  async generateAndSendRecoverToken(

    user: SafeUser,
    options: {
      expiresIn: string;
      emailType: 'recover' | 'warning';
    }
  ) {
    const { expiresIn, emailType } = options;

    const recoverToken = await this.jwtService.signAsync(
      {
        sub: user.id,
        email: user.email,
      },
      {
        secret: this.authConfiguration.jwtRecoverAccountSecret,
        expiresIn,
        audience: this.authConfiguration.jwtAudience,
        issuer: this.authConfiguration.jwtIssuer,
      }
    );

    const expiresAt = this.getExpiryDate(expiresIn);
    const hashedToken = await bcrypt.hash(recoverToken, 10);
    await this.usersService.saveRecoverActToken(user.id, hashedToken, expiresAt)

    // Different emails based on context
    if (emailType === 'recover') {
      await sendRecoverAccountEmail(user.email, recoverToken);
    }
    else {
      await sendWarningRecoverAccount(user.email, recoverToken);
    }
  }

  async recoverAccount(recoverDto: RecoverDto) {
    const { email } = recoverDto;

    const genericResponse = {
      status: true,
      message: 'If an eligible account exists, recovery instructions will be sent.',
    };

    const user = await this.usersService.findByEmail(email);

    if (!user || !user.isDeleted || !user.deletedAt) {
      return genericResponse;
    }

    // Check the 30-day recovery deadline.
    const recoveryDeadline = new Date(
      user.deletedAt.getTime() + 30 * 24 * 60 * 60 * 1000,
    );

    if (recoveryDeadline <= new Date()) {
      return genericResponse;
    }

    await this.generateAndSendRecoverToken(user, {
      expiresIn: this.authConfiguration.jwtRecoverAccountExpiration!,
      emailType: 'recover',
    });

    return genericResponse;
  }

  async verifyRecoverAccount(verifyActDto: VerifyActDto) {
    const { token } = verifyActDto;

    try {
      // 1. Verify JWT signature and claims.
      const payload = await this.jwtService.verifyAsync(token, {
        secret: this.authConfiguration.jwtRecoverAccountSecret,
        audience: this.authConfiguration.jwtAudience,
        issuer: this.authConfiguration.jwtIssuer,
      });

      const userId = payload.sub;

      if (!userId || typeof userId !== "string") {
        throw new BadRequestException("Invalid recovery token.");
      }

      // 2. Validate token and restore account.
      const restored = await this.usersService.restoreAccountWithToken(
        userId,
        token,
      );

      if (!restored) {
        throw new BadRequestException(
          'Recovery link is invalid, expired or no longer available.',
        );
      }

      return {
        status: true,
        message: "Account successfully restored.",
      };

    } catch (error) {

      if (
        error instanceof Error &&
        error.message === 'ACCOUNT_RESTORE_CONFLICT'
      ) {
        throw new ConflictException(
          'Account restoration could not be completed. Please try again.',
        );
      }

      if (error instanceof HttpException) {
        throw error;
      }

      if (
        error instanceof Error &&
        error.name === "TokenExpiredError"
      ) {
        throw new GoneException(
          "Recovery link has expired. Please request a new one.",
        );
      }

      if (
        error instanceof Error &&
        error.name === "JsonWebTokenError"
      ) {
        throw new BadRequestException("Invalid recovery token.");
      }

      throw new InternalServerErrorException(
        "Unable to recover account. Please try again.",
      );
    }
  }

  async isGoogleAccountLinked(userId: string, googleId: string) {
    return this.usersService.isGoogleAccountLinked(userId, googleId);
  }

  async userHasPassword(userId: string): Promise<boolean> {
    return this.usersService.hasPassword(userId);
  }

  async requestGoogleAccountLink(userId: string, password: string) {
    await this.authHelper.verifyPasswordOrThrow(
      userId,
      password,
    );

    return this.reauthenticationService
      .generateReauthenticationProof(userId, 'link-google');
  }

  async linkGoogleAccount(userId: string, googleId: string, proof: string) {
    return this.usersService.linkGoogleAccount(
      userId,
      googleId,
      proof,
    );
  }

  async softDeleteUserWithGoogle(userId: string, googleId: string) {
    try {

      return this.usersService.softDeleteUserWithGoogle(userId, googleId);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === 'ACCOUNT_ALREADY_DELETED'
      ) {
        throw new ConflictException(
          'This account has already been deleted.',
        );
      }

      throw error;
    }
  }

  async verifyEmail(verifyEmailDto: VerifyEmailDto) {
    try {

      // 1. Hash the token received from the frontend.
      const tokenHash = createHash('sha256')
        .update(verifyEmailDto.token)
        .digest('hex');

      // 2. Find the matching verification token.
      const verificationToken =
        await this.usersService.findEmailVerificationToken(tokenHash);

      if (!verificationToken) {
        throw new BadRequestException(
          'Invalid or expired verification link.',
        );
      }

      // 3. Check whether the token has expired.
      if (verificationToken.expiresAt <= new Date()) {
        throw new BadRequestException(
          'This verification link has expired. Please request a new one.',
        );
      }

      // 4. Consume the token and verify the account.
      const verified =
        await this.usersService.completeEmailVerification(
          verificationToken.userId,
          verificationToken.id,
        );

      if (!verified) {
        throw new BadRequestException(
          'Invalid or expired verification link.',
        );
      }

      return {
        message: 'Email verified successfully.',
        status: true,
      };
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === 'EMAIL_VERIFICATION_ACCOUNT_INACTIVE'
      ) {
        throw new ConflictException(
          'Email verification cannot be completed because this account is inactive.',
        );
      }

      if (error instanceof HttpException) {
        throw error;
      }

      throw new InternalServerErrorException(
        'Unable to verify email. Please try again.',
      );
    }
  }

  async resendVerification(dto: ResendVerificationDto) {
    const user = await this.usersService.findByEmail(dto.email);

    // Don't send verification emails for nonexistent accounts,
    // deleted accounts, or accounts already verified.
    if (!user || user.isDeleted || user.emailVerifiedAt) {
      return;
    }

    // Generate a new secure token.
    const { token: resendVerifyToken, tokenHash } = this.generateSecureToken("resend-email-verification");

    const expiresAt = this.getExpiryDate(
      this.authConfiguration.jwtVerifyEmailExpiration!,
    );
    // Save the new token, replacing the previous one.
    await this.usersService.saveEmailVerificationToken(
      user.id,
      tokenHash,
      expiresAt,
    );

    // Send the original token to the user's email.
    await sendEmailVerification(user.email, resendVerifyToken);
  }

  async requestEmailChange(
    userId: string,
    requestEmailChangeDto: RequestEmailChangeDto,
    googleProof?: string,
  ) {
    const { newEmail, emailAuthPassword } = requestEmailChangeDto;

    const user = await this.usersService.findById(userId);

    if (!user) {
      throw new BadRequestException('User not found');
    }
    const normalizedNewEmail = newEmail.trim().toLowerCase();

    if (normalizedNewEmail === user.email.toLowerCase()) {
      throw new BadRequestException(
        'This is already your current email address.',
      );
    }

    const existingUser = await this.usersService.findByEmail(
      normalizedNewEmail,
    );

    if (existingUser) {
      throw new ConflictException(
        'This email address is already associated with another account.',
      );
    }

    if (user.password) {
      // Password-based account.
      if (!emailAuthPassword) {
        throw new UnauthorizedException(
          'Please enter your current password.',
        );
      }

      await this.authHelper.verifyPasswordOrThrow(
        user.id,
        emailAuthPassword,
      );
    } else {
      // Google-only account.
      if (!googleProof) {
        throw new UnauthorizedException(
          'Please verify your Google account first.',
        );
      }

      await this.reauthenticationService.verifyReauthenticationProof(
        user.id,
        'change-email',
        googleProof,
      );
    }

    // Generate two independent secure tokens.
    const {
      token: oldEmailToken,
      tokenHash: oldEmailTokenHash,
    } = this.generateSecureToken('email-change');

    const {
      token: newEmailToken,
      tokenHash: newEmailTokenHash,
    } = this.generateSecureToken('email-change');

    const expiresAt = this.getExpiryDate(
      this.authConfiguration.jwtChangeEmailExpiration!,
    );

    // Save the pending request and both hashed tokens.
    await this.usersService.createPendingEmailChange(
      user.id,
      user.email,
      normalizedNewEmail,
      expiresAt,
      oldEmailTokenHash,
      newEmailTokenHash,
    );

    // Send confirmation to the existing email.
    await sendOldEmailChangeConfirmation(
      user.email,
      oldEmailToken,
    );

    // Send verification to the proposed new email.
    await sendEmailChangeVerification(
      normalizedNewEmail,
      newEmailToken,
    );

    return {
      message: 'Confirmation links sent to both email addresses.',
      status: true,
    };
  }

  async verifyEmailChange(dto: VerifyEmailChangeDto) {
    const tokenHash = createHash('sha256')
      .update(dto.token)
      .digest('hex');
    try {
      return await this.usersService.confirmEmailChangeToken(tokenHash);

    } catch (error) {
      if (
        error instanceof Error &&
        error.message === 'EMAIL_CHANGE_COMPLETION_CONFLICT'
      ) {
        throw new ConflictException(
          'Your email address has changed or this request is no longer valid.',
        );

      }
      if (error instanceof HttpException) {
        throw error;
      }

      throw new InternalServerErrorException(
        'Unable to verify email change. Please try again.',
      );
    }
  }


  async refreshToken(oldRefreshToken?: string) {
    // 1. Ensure the refresh token exists.
    if (!oldRefreshToken) {
      throw new UnauthorizedException('Refresh token is missing');
    }

    // 2. Verify the refresh JWT.
    let payload: { sub: string; sid: string };

    try {
      payload = await this.jwtService.verifyAsync(oldRefreshToken, {
        secret: this.authConfiguration.jwtRefreshSecret,
        audience: this.authConfiguration.jwtAudience,
        issuer: this.authConfiguration.jwtIssuer,
      });
    } catch {
      throw new UnauthorizedException(
        'Refresh token is invalid or expired',
      );
    }

    // 3. Validate required JWT claims.
    if (!payload.sub || !payload.sid) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    // 4. Hash the presented refresh token.
    const oldTokenHash = createHash('sha256')
      .update(oldRefreshToken)
      .digest('hex');

    // 5. Find the account.
    const user = await this.usersService.findById(payload.sub);

    if (!user || user.isDeleted) {
      throw new UnauthorizedException('Account is unavailable');
    }

    // 6. Generate a new access token.
    const accessToken = await this.signToken(
      user.id,
      this.authConfiguration.jwtAccessExpiration!,
      this.authConfiguration.jwtAccessSecret!,
      { email: user.email },
    );

    // 7. Generate a new refresh token for the same session.
    const refreshToken = await this.signToken(
      user.id,
      this.authConfiguration.jwtRefreshExpiration!,
      this.authConfiguration.jwtRefreshSecret!,
      { sid: payload.sid },
    );

    // 8. Calculate the new expiry.
    const expiresAt = this.getExpiryDate(
      this.authConfiguration.jwtRefreshExpiration!,
    );

    // 9. Hash the new refresh token.
    const newTokenHash = createHash('sha256')
      .update(refreshToken)
      .digest('hex');

    // 10. Atomically rotate the stored refresh token.
    const rotated = await this.usersService.rotateSessionRefreshToken(
      payload.sid,
      user.id,
      oldTokenHash,
      newTokenHash,
      expiresAt,
    );

    if (rotated.count !== 1) {
      throw new UnauthorizedException(
        'Refresh token is invalid or session has expired',
      );
    }

    // 11. Return the existing frontend response structure.
    const decoded = this.jwtService.verify(accessToken, {
      secret: this.authConfiguration.jwtAccessSecret,
      audience: this.authConfiguration.jwtAudience,
      issuer: this.authConfiguration.jwtIssuer,
    });

    return {
      accessToken,
      refreshToken,
      accessTokenExpireAt: decoded.exp * 1000,
    };
  }

  async logout(refreshToken?: string): Promise<void> {
    if (!refreshToken) {
      return;
    }

    try {
      const payload = await this.jwtService.verifyAsync(refreshToken, {
        secret: this.authConfiguration.jwtRefreshSecret,
        audience: this.authConfiguration.jwtAudience,
        issuer: this.authConfiguration.jwtIssuer,
      });

      if (!payload.sub || !payload.sid) {
        return;
      }

      await this.usersService.revokeSession(
        payload.sid,
        payload.sub,
      );
    } catch {
      // Invalid or expired tokens cannot identify a session to revoke.
      return;
    }
  }

}



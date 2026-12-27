import { GoogleAuthService } from './google/google-auth.service';
import * as ms from 'ms';
import { Request, Response } from 'express';

import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Post,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';

import { JwtService } from '@nestjs/jwt';
import { ConfigType } from '@nestjs/config';

import authConfig from 'src/config/auth.config';
import { AllowAnonymous } from 'src/decorators/public.decorator';

import { AuthService } from './auth.service';
import { CookiesService } from './cookies.service';
import { GoogleAuthIntent, GoogleOidcService } from './google/google-oidc.service';
import { ReauthenticationService } from './reauthentication/reauthentication.service';

import { ForgotPswDto } from './dto/forgot-password.dto';
import { LoginDto } from './dto/login.dto';
import { RecoverDto } from './dto/recover-account.dto';
import { SignUpDto } from './dto/sign-up.dto';
import { RequestEmailChangeDto } from './dto/request-email-change.dto';
import { ResendVerificationDto } from './dto/resend-verification.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { VerifyActDto } from './dto/verify-account.dto';
import { VerifyEmailChangeDto } from './dto/verify-email-change.dto';
import { VerifyEmailDto } from './dto/verify-email.dto';
import { RequestGoogleLinkDto } from './dto/request-link-google.dto';
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly jwtService: JwtService,
    @Inject(authConfig.KEY)
    private readonly authConfiguration: ConfigType<typeof authConfig>,
    private readonly cookieService: CookiesService,
    private readonly googleOidcService: GoogleOidcService,
    private readonly googleAuthService: GoogleAuthService,
    private readonly reauthenticationService: ReauthenticationService,
  ) { }


  @AllowAnonymous()
  @Post('signup')
  async signup(@Body() signUpDto: SignUpDto) {

    await this.authService.signup(signUpDto);

    return {
      message: 'Registration successful. Please check your email to verify your account.',
      status: true,
    };
  }
  
  @AllowAnonymous()
  @Post('verify-email')
  async verifyEmail(@Body() verifyEmailDto: VerifyEmailDto) {

    const result = await this.authService.verifyEmail(verifyEmailDto);
    console.log("result", result);
    
    return {
      message: 'Email verified successfully. You can now log in.',
      status: true,
    };
  }
  
  @AllowAnonymous()
  @Post('resend-verification')
  async resendVerification(@Body() dto: ResendVerificationDto) {
    await this.authService.resendVerification(dto);

    return {
      message:
        'If an unverified account exists for that email, a verification link will be sent.',
      status: true,
    };
  }
  
  @AllowAnonymous()
  @Post('login')
  async login(@Body() loginDto: LoginDto, @Res({ passthrough: true }) res: Response) {

    const tokens = await this.authService.login(loginDto);
    const { accessToken, refreshToken } = tokens

    const accessExpirationMs = ms(this.authConfiguration.jwtAccessExpiration);
    const refreshExpirationMs = ms(this.authConfiguration.jwtRefreshExpiration);

    this.cookieService.setAuthCookie(res, 'accessToken', accessToken, accessExpirationMs);
    this.cookieService.setAuthCookie(res, 'refreshToken', refreshToken, refreshExpirationMs);

    return { message: 'Login successful redirecting', status: true };

  }

  @AllowAnonymous()
  @Get('google')
  async googleLogin(
    @Res({ passthrough: true }) res: Response,
  ) {
    try {
      const {
        authorizationUrl,
        state,
        nonce,
        codeVerifier,
        intent,
      } = await this.googleOidcService.createAuthorizationRequest();

      const maxAge = 5 * 60 * 1000;

      const oauthCookies = {
        google_oauth_state: state,
        google_oauth_nonce: nonce,
        google_oauth_code_verifier: codeVerifier,
        google_oauth_intent: intent,
      };

      for (const [name, value] of Object.entries(oauthCookies)) {
        this.cookieService.setOAuthCookie(res, name, value, maxAge);
      }

      return res.redirect(authorizationUrl.href);
    } catch (error) {
      console.error('Google reauthentication initialization failed:', error);

      const errorCode =
        error instanceof ServiceUnavailableException
          ? 'google_auth_network_error'
          : 'google_auth_failed';

      const errorUrl = new URL(
        'dashboard/chats',
        this.authConfiguration.frontendUrl,
      );

      errorUrl.searchParams.set('active', 'settings');
      errorUrl.searchParams.set('error', errorCode);

      return res.redirect(errorUrl.toString());
    }
  }

  @Get('google/reauthenticate')
  async googleReauthenticate(
    @Req() req: Request & { user: { sub: string } },
    @Res({ passthrough: true }) res: Response,
    @Query('intent') intent?: string,
  ) {
    const allowedIntents = [
      'delete-account',
      'change-email',
      'set-password',
      'link-google',
    ] as const satisfies readonly GoogleAuthIntent[];

    const authorizationIntent: GoogleAuthIntent =
      allowedIntents.find((allowed) => allowed === intent) ??
      'change-email';

    if (intent && !allowedIntents.includes(
      intent as (typeof allowedIntents)[number],
    )) {
      throw new BadRequestException(
        'Invalid Google reauthentication intent.',
      );
    }

    const {
      authorizationUrl,
      state,
      nonce,
      codeVerifier,
      intent: storedIntent,
    } = await this.googleOidcService.createAuthorizationRequest(
      authorizationIntent,
    );

    const maxAge = 5 * 60 * 1000;

    const oauthCookies = {
      google_oauth_state: state,
      google_oauth_nonce: nonce,
      google_oauth_code_verifier: codeVerifier,
      google_oauth_intent: storedIntent,
      google_oauth_user_id: req.user.sub,
    };

    for (const [name, value] of Object.entries(oauthCookies)) {
      this.cookieService.setOAuthCookie(res, name, value, maxAge);
    }

    return res.redirect(authorizationUrl.href);
  }

  @Post('google/link/request')
  async requestGoogleAccountLink(
    @Req() req: Request & { user: { sub: string } },
    @Body() dto: RequestGoogleLinkDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const proof = await this.authService.requestGoogleAccountLink(
      req.user.sub,
      dto.password,
    );

    this.cookieService.setOAuthCookie(
      res,
      'google_link_proof',
      proof,
      5 * 60 * 1000,
    );

    return {
      status: true,
      message: 'Password verified. Continue with Google.',
    };
  }

  @AllowAnonymous()
  @Get('google/callback')
  async googleCallback(
    @Req() req: Request,
    @Res() res: Response,
  ) {
    let redirectUrl = `${this.authConfiguration.frontendUrl}/dashboard/chats`;

    try {
      redirectUrl = await this.googleAuthService.handleCallback(req);
    } catch (error) {
      redirectUrl = this.googleAuthService.handleCallbackError(error, req);
    } finally {
      this.googleAuthService.clearOAuthCookies(res);
    }

    return res.redirect(redirectUrl);
  }

  @AllowAnonymous()
  @Post('forgot-password')
  async forgotPassword(
    @Req() req: Request & { user: { sub: string } },
    @Body() forgotDto: ForgotPswDto) {
    await this.authService.forgotPassword(forgotDto);
    return { message: 'If your email is registered, you will receive a reset link shortly.', status: true };
  }
  
  @AllowAnonymous()
  @Post('recover-account')
  async recoverAccount(
    @Req() req: Request & { user: { sub: string } },
    @Body() recoverDto: RecoverDto) {
    await this.authService.recoverAccount(recoverDto);

    return {
      message: "If an account exists, you will receive an email with instructions.",
      status: true,
    };
  }

  @AllowAnonymous()
  @Post('reset-password')
  async resetPassword(
    @Body() resetDto: ResetPasswordDto,
    @Res({ passthrough: true }) res: Response) {

    await this.authService.resetPassword(resetDto);
    this.cookieService.clearCookie(res, 'refreshToken');
    this.cookieService.clearCookie(res, 'accessToken');
    return { message: 'Password reset successful', status: true };
  }
  @AllowAnonymous()
  @Post('recover-account-verify')
  async verifyRecoverAccount
    (@Body() verifyActDto: VerifyActDto) {
    return this.authService.verifyRecoverAccount(verifyActDto);
  }

  @AllowAnonymous()
  @Post('refresh-token')
  async refreshToken(@Req() req: Request, @Res({ passthrough: true }) res: Response) {

    const oldRefreshToken = this.cookieService.getAuthCookie(req, 'refreshToken');

    const { refreshToken, accessToken, accessTokenExpireAt } = await this.authService.refreshToken(oldRefreshToken);

    const accessExpirationMs = ms(this.authConfiguration.jwtAccessExpiration);
    const refreshExpirationMs = ms(this.authConfiguration.jwtRefreshExpiration);

    this.cookieService.setAuthCookie(res, 'accessToken', accessToken, accessExpirationMs);
    this.cookieService.setAuthCookie(res, 'refreshToken', refreshToken, refreshExpirationMs);

    return { message: 'Refresh token generation successful', status: true, accessTokenExpireAt };
  }
  @AllowAnonymous()
  @Post('logout')
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {

    const refreshToken = this.cookieService.getAuthCookie(req, 'refreshToken');

    try {
      await this.authService.logout(refreshToken);
    } finally {
      this.cookieService.clearCookie(res, 'refreshToken');
      this.cookieService.clearCookie(res, 'accessToken');
    }

    return { message: 'Logout successful', status: true };
  }

  @AllowAnonymous()
  @Get('token-info')
  tokenInfo(@Req() req: Request) {
    const accessToken = this.cookieService.getAuthCookie(
      req,
      'accessToken',
    );

    if (!accessToken) {
      throw new UnauthorizedException('No access token provided');
    }

    let decoded: any;

    try {
      decoded = this.jwtService.verify(accessToken, {
        secret: this.authConfiguration.jwtAccessSecret,
        audience: this.authConfiguration.jwtAudience,
        issuer: this.authConfiguration.jwtIssuer,
      });
    } catch {
      throw new UnauthorizedException('Access token invalid or expired');
    }

    if (!decoded?.exp) {
      throw new UnauthorizedException('Invalid token payload');
    }

    return {
      accessTokenExpireAt: decoded.exp * 1000,
    };
  }

  @Post('request-email-change')
  async requestEmailChange(
    @Req() req: Request & {
      user: { sub: string };
    },
    @Body() requestEmailChangeDto: RequestEmailChangeDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const userId = req.user.sub;

    const proof = this.cookieService.getAuthCookie(
      req,
      'google_reauth_proof',
    );

    const result = await this.authService.requestEmailChange(
      userId,
      requestEmailChangeDto,
      proof,
    );

    if (proof) {
      this.cookieService.clearOAuthCookie(
        res,
        'google_reauth_proof',
      );
    }

    return result;
  }
  @AllowAnonymous()
  @Post('verify-email-change')
  async verifyEmailChange
    (@Body() token: VerifyEmailChangeDto,
      @Res({ passthrough: true }) res: Response
    ) {

    const emailChangeResponse = await this.authService.verifyEmailChange(token);

    this.cookieService.clearCookie(res, 'refreshToken');
    this.cookieService.clearCookie(res, 'accessToken');
    // console.log(emailChangeResponse);
    return emailChangeResponse

  }

}
import { GoogleAuthService } from './google/google-auth.service';
import * as oidc from 'openid-client';
import * as ms from 'ms';
import { Request, Response } from 'express';

import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  InternalServerErrorException,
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

    await this.authService.verifyEmail(verifyEmailDto);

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

  // @AllowAnonymous()
  // @Get('google')
  // async googleLogin(
  //   @Res({ passthrough: true }) res: Response,
  // ) {
  //   try {
  //     const {
  //       authorizationUrl,
  //       state,
  //       nonce,
  //       codeVerifier,
  //       intent,
  //     } = await this.googleOidcService.createAuthorizationRequest('login');

  //     const maxAge = 5 * 60 * 1000;

  //     this.cookieService.setOAuthCookie(
  //       res, 'google_oauth_state', state, maxAge,
  //     );

  //     this.cookieService.setOAuthCookie(
  //       res, 'google_oauth_nonce', nonce, maxAge,
  //     );

  //     this.cookieService.setOAuthCookie(
  //       res, 'google_oauth_code_verifier', codeVerifier, maxAge,
  //     );

  //     this.cookieService.setOAuthCookie(
  //       res, 'google_oauth_intent', intent, maxAge,
  //     );

  //     return res.redirect(authorizationUrl.href);

  //   } catch (error) {
  //     console.error('Google login initialization failed:', error);

  //     const errorCode =
  //       error instanceof ServiceUnavailableException
  //         ? 'google_auth_network_error'
  //         : 'google_auth_failed';

  //     const errorUrl = new URL(
  //       'auth/login',
  //       this.authConfiguration.frontendUrl,
  //     );

  //     errorUrl.searchParams.set('error', errorCode);

  //     return res.redirect(errorUrl.toString());
  //   }
  // }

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
      // console.error('Google login initialization failed:', error);

      // const errorCode =
      //   error instanceof ServiceUnavailableException
      //     ? 'google_auth_network_error'
      //     : 'google_auth_failed';

      // const errorUrl = new URL(
      //   'auth/login',
      //   this.authConfiguration.frontendUrl,
      // );

      // errorUrl.searchParams.set('error', errorCode);

      // return res.redirect(errorUrl.toString());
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




  // @Get('google/reauthenticate')
  // async googleReauthenticate(
  //   @Req() req: Request & { user: { sub: string } },
  //   @Res({ passthrough: true }) res: Response,
  //   @Query('intent') intent?: string,
  // ) {
  //   const allowedIntents = ['delete-account', 'change-email', 'set-password'];

  //   if (intent && !allowedIntents.includes(intent)) {
  //     throw new BadRequestException(
  //       'Invalid Google reauthentication intent.',
  //     );
  //   }
  //   const authorizationIntent =
  //     intent ?? 'delete-account';
  //   const {
  //     authorizationUrl,
  //     state,
  //     nonce,
  //     codeVerifier,
  //     intent: storedIntent,
  //   } = await this.googleOidcService.createAuthorizationRequest(
  //     authorizationIntent as 'delete-account' | 'change-email' | 'set-password',
  //   );

  //   const maxAge = 5 * 60 * 1000;

  //   this.cookieService.setOAuthCookie(
  //     res, 'google_oauth_state', state, maxAge,
  //   );

  //   this.cookieService.setOAuthCookie(
  //     res, 'google_oauth_nonce', nonce, maxAge,
  //   );

  //   this.cookieService.setOAuthCookie(
  //     res, 'google_oauth_code_verifier', codeVerifier, maxAge,
  //   );

  //   this.cookieService.setOAuthCookie(
  //     res, 'google_oauth_intent', storedIntent, maxAge,
  //   );

  //   this.cookieService.setOAuthCookie(
  //     res, 'google_oauth_user_id', req.user.sub, maxAge,
  //   );

  //   return res.redirect(authorizationUrl.href);
  // }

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

  // @AllowAnonymous()
  // @Get('google/callback')
  // async googleCallback(
  //   @Req() req: Request & {
  //     cookies?: Record<string, string>;
  //   },
  //   @Res() res: Response,
  // ) {
  //   // 1. Retrieve the original OAuth values from cookies.
  //   const storedState = this.cookieService.getAuthCookie(
  //     req,
  //     'google_oauth_state',
  //   );

  //   const storedNonce = this.cookieService.getAuthCookie(
  //     req,
  //     'google_oauth_nonce',
  //   );

  //   const storedCodeVerifier = this.cookieService.getAuthCookie(
  //     req,
  //     'google_oauth_code_verifier',
  //   );
  //   const intent = this.cookieService.getAuthCookie(
  //     req,
  //     'google_oauth_intent',
  //   );
  //   const oauthUserId = this.cookieService.getAuthCookie(
  //     req,
  //     'google_oauth_user_id',
  //   );

  //   let redirectUrl = `${this.authConfiguration.frontendUrl}/dashboard/chats`;
  //   try {
  //     // 2. Check whether Google returned an error.
  //     if (typeof req.query.error === 'string') {
  //       throw new UnauthorizedException(
  //         'Google sign-in was cancelled or denied',
  //       );
  //     }
  //     if (intent !== 'login' && intent !== 'change-email' && intent !== 'delete-account' && intent !== 'set-password') {
  //       throw new UnauthorizedException(
  //         'Invalid Google authentication session.',
  //       );
  //     }
  //     // 3. Validate the returned state.
  //     const returnedState = req.query.state;

  //     if (
  //       typeof returnedState !== 'string' ||
  //       !storedState ||
  //       returnedState !== storedState
  //     ) {
  //       throw new UnauthorizedException(
  //         'Invalid Google authentication request',
  //       );
  //     }

  //     // 4. Make sure the other security values exist.
  //     if (!storedNonce || !storedCodeVerifier) {
  //       throw new UnauthorizedException(
  //         'Google authentication session has expired',
  //       );
  //     }

  //     // 5. Make sure Google returned an authorization code.
  //     if (typeof req.query.code !== 'string') {
  //       throw new BadRequestException(
  //         'Google authorization code is missing',
  //       );
  //     }

  //     // 6. Confirm that the callback URL is configured.
  //     const redirectUri =
  //       this.authConfiguration.googleCallbackUrl;

  //     if (!redirectUri) {
  //       throw new InternalServerErrorException(
  //         'Google callback URL is not configured',
  //       );
  //     }

  //     // 7. Reconstruct Google's complete callback URL.
  //     const callbackUrl = new URL(req.originalUrl, redirectUri);

  //     // 8. Retrieve Google's OIDC configuration.
  //     const configuration =
  //       await this.googleOidcService.getConfiguration();

  //     // 9. Exchange the authorization code for tokens.
  //     const tokens = await oidc.authorizationCodeGrant(
  //       configuration,
  //       callbackUrl,
  //       {
  //         expectedState: storedState,
  //         expectedNonce: storedNonce,
  //         pkceCodeVerifier: storedCodeVerifier,
  //       },
  //     );

  //     // 10. Extract the validated Google ID token claims.
  //     const claims = tokens.claims();

  //     const email = claims?.email;
  //     const picture = claims?.picture;

  //     if (
  //       !claims?.sub ||
  //       typeof email !== 'string' ||
  //       claims.email_verified !== true
  //     ) {
  //       throw new ForbiddenException(
  //         'Google account email could not be verified.',
  //       );
  //     }

  //     const profilePicture =
  //       typeof picture === 'string' ? picture : undefined;

  //     // 11. Handle the requested Google authentication intent.
  //     if (intent === 'delete-account') {
  //       if (!oauthUserId) {
  //         throw new UnauthorizedException(
  //           'Google authentication session has expired.',
  //         );
  //       }

  //       // Retrieve the existing Nestfinity access token.
  //       const accessToken = this.cookieService.getAuthCookie(
  //         req,
  //         'accessToken',
  //       );

  //       if (!accessToken) {
  //         throw new UnauthorizedException(
  //           'Your Nestfinity session has expired. Please sign in again.',
  //         );
  //       }

  //       // Verify the existing Nestfinity session.
  //       const payload = await this.jwtService.verifyAsync<{ sub: string }>(
  //         accessToken,
  //         {
  //           secret: this.authConfiguration.jwtAccessSecret,
  //           audience: this.authConfiguration.jwtAudience,
  //           issuer: this.authConfiguration.jwtIssuer,
  //         },
  //       );

  //       // Ensure this is the same user who initiated reauthentication.
  //       if (payload.sub !== oauthUserId) {
  //         throw new ForbiddenException(
  //           'Your account verification session does not match.',
  //         );
  //       }

  //       // Google identity-to-account verification comes next.
  //       const isGoogleAccountLinked =
  //         await this.authService.isGoogleAccountLinked(
  //           oauthUserId,
  //           claims.sub,
  //         );

  //       if (!isGoogleAccountLinked) {
  //         throw new ForbiddenException(
  //           'This Google account is not linked to your Nestfinity account.',
  //         );
  //       }
  //       await this.authService.softDeleteUserWithGoogle(
  //         oauthUserId,
  //         claims.sub,
  //       );

  //       // Clear the user's Nestfinity authentication cookies.
  //       this.cookieService.clearCookie(res, 'accessToken');
  //       this.cookieService.clearCookie(res, 'refreshToken');
  //       redirectUrl = new URL(
  //         'auth/login?success=account_deleted',
  //         this.authConfiguration.frontendUrl,
  //       ).toString();


  //     } else if (intent === 'change-email') {
  //       const maxAge = 5 * 60 * 1000;
  //       if (!oauthUserId) {
  //         throw new UnauthorizedException(
  //           'Google authentication session has expired.',
  //         );
  //       }

  //       // 1. Retrieve the existing Nestfinity access token.
  //       const accessToken = this.cookieService.getAuthCookie(
  //         req,
  //         'accessToken',
  //       );

  //       if (!accessToken) {
  //         throw new UnauthorizedException(
  //           'Your Nestfinity session has expired. Please sign in again.',
  //         );
  //       }

  //       // 2. Verify the Nestfinity session.
  //       const payload = await this.jwtService.verifyAsync<{ sub: string }>(
  //         accessToken,
  //         {
  //           secret: this.authConfiguration.jwtAccessSecret,
  //           audience: this.authConfiguration.jwtAudience,
  //           issuer: this.authConfiguration.jwtIssuer,
  //         },
  //       );

  //       // 3. Ensure the same user initiated reauthentication.
  //       if (payload.sub !== oauthUserId) {
  //         throw new ForbiddenException(
  //           'Your account verification session does not match.',
  //         );
  //       }

  //       // 4. Verify that this Google account belongs to this user.
  //       const isGoogleAccountLinked =
  //         await this.authService.isGoogleAccountLinked(
  //           oauthUserId,
  //           claims.sub,
  //         );

  //       if (!isGoogleAccountLinked) {
  //         throw new ForbiddenException(
  //           'This Google account is not linked to your Nestfinity account.',
  //         );
  //       }

  //       // 5. Generate a single-use reauthentication proof.
  //       const proof = await this.reauthenticationService.generateReauthenticationProof(
  //         oauthUserId,
  //         'change-email',
  //       );

  //       // 6. Store the proof in an HTTP-only cookie.
  //       this.cookieService.setOAuthCookie(
  //         res,
  //         'google_reauth_proof',
  //         proof,
  //         maxAge
  //       );

  //       // Reauthentication succeeded.
  //       redirectUrl = new URL(
  //         'dashboard/chats?active=settings&google_verified=change-email',
  //         this.authConfiguration.frontendUrl,
  //       ).toString();

  //     }
  //     else if (intent === 'set-password') {
  //       const maxAge = 5 * 60 * 1000;

  //       // 1. Ensure the OAuth session belongs to an existing user.
  //       if (!oauthUserId) {
  //         throw new UnauthorizedException(
  //           'Google authentication session has expired.',
  //         );
  //       }

  //       // 2. Retrieve the existing Nestfinity access token.
  //       const accessToken = this.cookieService.getAuthCookie(
  //         req,
  //         'accessToken',
  //       );

  //       if (!accessToken) {
  //         throw new UnauthorizedException(
  //           'Your Nestfinity session has expired. Please sign in again.',
  //         );
  //       }

  //       // 3. Verify the existing Nestfinity session.
  //       const payload = await this.jwtService.verifyAsync<{
  //         sub: string;
  //       }>(accessToken, {
  //         secret: this.authConfiguration.jwtAccessSecret,
  //         audience: this.authConfiguration.jwtAudience,
  //         issuer: this.authConfiguration.jwtIssuer,
  //       });

  //       // 4. Ensure the same user initiated reauthentication.
  //       if (payload.sub !== oauthUserId) {
  //         throw new ForbiddenException(
  //           'Your account verification session does not match.',
  //         );
  //       }

  //       // 5. Verify that this Google account belongs to this user.
  //       const isGoogleAccountLinked =
  //         await this.authService.isGoogleAccountLinked(
  //           oauthUserId,
  //           claims.sub,
  //         );

  //       if (!isGoogleAccountLinked) {
  //         throw new ForbiddenException(
  //           'This Google account is not linked to your Nestfinity account.',
  //         );
  //       }

  //       // 6. Ensure this is a Google-only account.
  //       const hasPassword =
  //         await this.authService.userHasPassword(oauthUserId);

  //       if (hasPassword) {
  //         throw new ForbiddenException(
  //           'This account already has a password. Use the normal password-change process.',
  //         );
  //       }

  //       // 7. Generate a single-use proof for setting a password.
  //       const proof =
  //         await this.reauthenticationService.generateReauthenticationProof(
  //           oauthUserId,
  //           'set-password',
  //         );

  //       // 8. Store the proof in an HTTP-only cookie.
  //       this.cookieService.setOAuthCookie(
  //         res,
  //         'google_reauth_proof',
  //         proof,
  //         maxAge,
  //       );

  //       // 9. Redirect to Settings after successful verification.
  //       redirectUrl = new URL(
  //         'dashboard/chats?active=settings&google_verified=set-password',
  //         this.authConfiguration.frontendUrl,
  //       ).toString();
  //     }
  //     else {
  //       // Normal Google login.
  //       const {
  //         accessToken,
  //         refreshToken,
  //         accessTokenExpireAt,
  //       } = await this.authService.loginWithGoogle({
  //         googleId: claims.sub,
  //         email,
  //         emailVerified: true,
  //         picture: profilePicture,
  //       });

  //       // 12. Set Nestfinity authentication cookies.
  //       this.cookieService.setAuthCookie(
  //         res,
  //         'accessToken',
  //         accessToken,
  //         accessTokenExpireAt - Date.now(),
  //       );

  //       this.cookieService.setAuthCookie(
  //         res,
  //         'refreshToken',
  //         refreshToken,
  //         ms(this.authConfiguration.jwtRefreshExpiration!),
  //       );
  //     }

  //   } catch (error) {

  //     console.error('Google OAuth callback failed:', error);
  //     let errorCode = 'google_auth_failed';
  //     // User cancelled or denied Google authorization.
  //     if (typeof req.query.error === 'string') {
  //       errorCode =
  //         req.query.error === 'access_denied'
  //           ? 'google_access_denied'
  //           : 'google_auth_failed';
  //     }
  //     else if (error instanceof ServiceUnavailableException) {
  //       const response = error.getResponse();
  //       // console.log(response);

  //       const code =
  //         typeof response === 'object' && response !== null
  //           ? (response as { code?: string }).code
  //           : undefined;

  //       if (code === 'GOOGLE_NETWORK_ERROR') {
  //         errorCode = 'google_auth_network_error';
  //       }
  //     }

  //     // OAuth state or session validation failed.
  //     else if (error instanceof UnauthorizedException) {
  //       errorCode = 'google_session_invalid';
  //     }
  //     // Existing Nestfinity account.
  //     else if (error instanceof ConflictException) {
  //       errorCode = 'google_account_exists';
  //     }

  //     // Account or email verification restrictions.
  //     else if (error instanceof ForbiddenException) {
  //       const response = error.getResponse();

  //       const code =
  //         typeof response === 'object' && response !== null
  //           ? (response as { code?: string }).code
  //           : undefined;

  //       if (code === 'GOOGLE_ACCOUNT_DELETED') {
  //         errorCode = 'google_account_deleted';
  //       } else if (code === 'GOOGLE_EMAIL_UNVERIFIED') {
  //         errorCode = 'google_email_unverified';
  //       } else if (intent === 'delete-account') {
  //         errorCode = 'google_delete_verification_failed';
  //       }
  //     }

  //     const destination =
  //       intent === 'delete-account'
  //         ? 'dashboard/settings'
  //         : 'auth/login';

  //     const errorUrl = new URL(
  //       destination,
  //       this.authConfiguration.frontendUrl,
  //     );
  //     console.log(errorCode);

  //     errorUrl.searchParams.set('error', errorCode);
  //     redirectUrl = errorUrl.toString();
  //   }
  //   finally {
  //     // 13. Clear temporary OAuth cookies BEFORE sending the response.
  //     this.cookieService.clearOAuthCookie(
  //       res,
  //       'google_oauth_state',
  //     );

  //     this.cookieService.clearOAuthCookie(
  //       res,
  //       'google_oauth_nonce',
  //     );

  //     this.cookieService.clearOAuthCookie(
  //       res,
  //       'google_oauth_code_verifier',
  //     );
  //     this.cookieService.clearOAuthCookie(
  //       res,
  //       'google_oauth_intent',
  //     );

  //     this.cookieService.clearOAuthCookie(
  //       res,
  //       'google_oauth_user_id',
  //     );
  //   }
  //   // 14. Redirect only after cookie cleanup is complete.
  //   return res.redirect(redirectUrl);
  // }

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
    console.log(emailChangeResponse);
    return emailChangeResponse

  }

}
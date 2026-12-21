import {
    BadRequestException,
    ConflictException,
    ForbiddenException,
    Injectable,
    Inject,
    InternalServerErrorException,
    ServiceUnavailableException,
    UnauthorizedException,
} from '@nestjs/common';

import { Request, Response } from 'express';
import { JwtService } from '@nestjs/jwt';
import { ConfigType } from '@nestjs/config';
import * as ms from 'ms';

import authConfig from 'src/config/auth.config';

import { AuthService } from '../auth.service';
import { CookiesService } from '../cookies.service';
import { ReauthenticationService } from '../reauthentication/reauthentication.service';
import {
    GoogleAuthIntent,
    GoogleOidcService,
} from './google-oidc.service';

type GoogleRequest = Request & {
    cookies?: Record<string, string>;
};

@Injectable()
export class GoogleAuthService {
    constructor(
        private readonly authService: AuthService,
        private readonly googleOidcService: GoogleOidcService,
        private readonly cookieService: CookiesService,
        private readonly jwtService: JwtService,
        private readonly reauthenticationService: ReauthenticationService,

        @Inject(authConfig.KEY)
        private readonly authConfiguration: ConfigType<typeof authConfig>,
    ) { }

    async handleCallback(req: Request): Promise<string> {
        const request = req as GoogleRequest;

        const state = this.cookieService.getAuthCookie(
            request,
            'google_oauth_state',
        );

        const nonce = this.cookieService.getAuthCookie(
            request,
            'google_oauth_nonce',
        );

        const codeVerifier = this.cookieService.getAuthCookie(
            request,
            'google_oauth_code_verifier',
        );

        const intent = this.cookieService.getAuthCookie(
            request,
            'google_oauth_intent',
        ) as GoogleAuthIntent | undefined;

        const userId = this.cookieService.getAuthCookie(
            request,
            'google_oauth_user_id',
        );

        const accessToken = this.cookieService.getAuthCookie(
            request,
            'accessToken',
        );

        // 1. Handle Google's returned error.
        if (typeof req.query.error === 'string') {
            if (req.query.error === 'access_denied') {
                throw new ForbiddenException({
                    code: 'GOOGLE_ACCESS_DENIED',
                    message: 'Google authentication was cancelled.',
                });
            }

            throw new BadRequestException(
                'Google authentication failed.',
            );
        }

        // 2. Validate OAuth transaction.
        if (!state || !nonce || !codeVerifier) {
            throw new BadRequestException(
                'Google authentication transaction is incomplete.',
            );
        }

        const allowedIntents: GoogleAuthIntent[] = [
            'login',
            'change-email',
            'delete-account',
            'set-password',
            'link-google',
        ];

        const currentIntent = intent ?? 'login';

        if (!allowedIntents.includes(currentIntent)) {
            throw new BadRequestException(
                'Invalid Google authentication intent.',
            );
        }

        if (currentIntent !== 'login' && !userId) {
            throw new BadRequestException(
                'Google account verification session is missing.',
            );
        }

        if (
            typeof req.query.state !== 'string' ||
            req.query.state !== state
        ) {
            throw new BadRequestException(
                'Google authentication state validation failed.',
            );
        }

        if (typeof req.query.code !== 'string') {
            throw new BadRequestException(
                'Google authorization code is missing.',
            );
        }

        // 3. Exchange authorization code and validate Google identity.
        const callbackUri = this.authConfiguration.googleCallbackUrl;

        if (!callbackUri) {
            throw new InternalServerErrorException(
                'Google callback URL is not configured.',
            );
        }

        const identity =
            await this.googleOidcService.completeAuthorizationRequest(
                new URL(req.originalUrl, callbackUri),
                {
                    state,
                    nonce,
                    codeVerifier,
                },
            );

        // 4. Normal Google login.
        if (currentIntent === 'login') {
            const tokens = await this.authService.loginWithGoogle({
                googleId: identity.googleId,
                email: identity.email,
                emailVerified: true,
                picture: identity.picture,
            });

            this.cookieService.setAuthCookie(
                req.res as Response,
                'accessToken',
                tokens.accessToken,
                tokens.accessTokenExpireAt - Date.now(),
            );

            this.cookieService.setAuthCookie(
                req.res as Response,
                'refreshToken',
                tokens.refreshToken,
                ms(this.authConfiguration.jwtRefreshExpiration!)!,
            );

            return `${this.authConfiguration.frontendUrl}/dashboard/chats`;
        }

        // 5. Verify existing Nestfinity session.
        const verifiedUserId = await this.verifyUserSession(
            userId!,
            accessToken,
        );

        // 6. Link a new Google identity to the existing Nestfinity account.
        if (currentIntent === 'link-google') {
            const linkProof = this.cookieService.getAuthCookie(
                request,
                'google_link_proof',
            );


            if (!linkProof) {
                throw new UnauthorizedException({
                    code: 'GOOGLE_LINK_PROOF_MISSING',
                    message: 'Google account linking verification has expired. Please try again.',
                });
            }

            await this.authService.linkGoogleAccount(
                verifiedUserId,
                identity.googleId,
                linkProof,
            );

            this.cookieService.clearOAuthCookie(
                req.res as Response,
                'google_link_proof',
            );

            return this.createRedirect('dashboard/chats', {
                active: 'settings',
                google_linked: 'success',
            });
        }

        // Confirm Google account is linked to the user.
        const isLinked = await this.authService.isGoogleAccountLinked(
            verifiedUserId,
            identity.googleId,
        );
        console.log("reaching this endpoint", isLinked);

        if (!isLinked) {
            throw new ForbiddenException({
                code: 'GOOGLE_ACCOUNT_NOT_LINKED',
                message: 'This Google account is not linked to your Nestfinity account.',
            });
        }

        // 7. Account deletion.
        if (currentIntent === 'delete-account') {
            await this.authService.softDeleteUserWithGoogle(
                verifiedUserId,
                identity.googleId,
            );

            this.cookieService.clearCookie(
                req.res as Response,
                'accessToken',
            );

            this.cookieService.clearCookie(
                req.res as Response,
                'refreshToken',
            );

            return this.createRedirect('auth/login', {
                success: 'account_deleted',
            });
        }

        // 8. Set-password verification.
        if (currentIntent === 'set-password') {
            const hasPassword =
                await this.authService.userHasPassword(verifiedUserId);

            if (hasPassword) {
                throw new ForbiddenException(
                    'This account already has a password. Use the normal password-change process.',
                );
            }
        }

        // 9. Generate reauthentication proof.
        const proof =
            await this.reauthenticationService.generateReauthenticationProof(
                verifiedUserId,
                currentIntent,
            );

        this.cookieService.setOAuthCookie(
            req.res as Response,
            'google_reauth_proof',
            proof,
            5 * 60 * 1000,
        );

        return this.createRedirect('dashboard/chats', {
            active: 'settings',
            google_verified: currentIntent,
        });
    }

    handleCallbackError(error: unknown, req: Request): string {
        const request = req as GoogleRequest;

        const intent = this.cookieService.getAuthCookie(
            request,
            'google_oauth_intent',
        );

        let errorCode = 'google_auth_failed';

        if (
            error instanceof ForbiddenException &&
            this.getErrorCode(error) === 'GOOGLE_ACCESS_DENIED'
        ) {
            errorCode = 'google_access_denied';
        } else if (
            error instanceof ServiceUnavailableException &&
            this.getErrorCode(error) === 'GOOGLE_NETWORK_ERROR'
        ) {
            errorCode = 'google_auth_network_error';
        }
        else if (
            error instanceof UnauthorizedException &&
            this.getErrorCode(error) === 'GOOGLE_LINK_PROOF_MISSING'
        ) {
            errorCode = 'google_link_verification_failed';
        }
        else if (error instanceof UnauthorizedException) {
            errorCode = 'google_session_invalid';
        } else if (error instanceof ConflictException) {
            errorCode = 'google_account_exists';
        } else if (
            error instanceof ForbiddenException &&
            this.getErrorCode(error) === 'GOOGLE_ACCOUNT_DELETED'
        ) {
            errorCode = 'google_account_deleted';
        } else if (
            error instanceof ForbiddenException &&
            this.getErrorCode(error) === 'GOOGLE_EMAIL_UNVERIFIED'
        ) {
            errorCode = 'google_email_unverified';
        } else if (
            error instanceof ForbiddenException &&
            this.getErrorCode(error) === 'GOOGLE_ACCOUNT_NOT_LINKED'
        ) {
            errorCode = 'google_account_not_linked';
        } else if (
            error instanceof ForbiddenException &&
            this.getErrorCode(error) === 'GOOGLE_SESSION_MISMATCH'
        ) {
            errorCode = 'google_session_invalid';
        } else if (intent === 'delete-account') {
            errorCode = 'google_delete_verification_failed';
        }

        const destination =
            intent === 'login'
                ? 'auth/login'
                : 'dashboard/chats';

        return this.createRedirect(destination, {
            ...(intent !== 'login' && { active: 'settings' }),
            error: errorCode,
        });
    }

    clearOAuthCookies(res: Response): void {
        const cookies = [
            'google_oauth_state',
            'google_oauth_nonce',
            'google_oauth_code_verifier',
            'google_oauth_intent',
            'google_oauth_user_id',
        ];

        cookies.forEach((name) => {
            this.cookieService.clearOAuthCookie(res, name);
        });
    }

    private async verifyUserSession(
        expectedUserId: string,
        accessToken?: string,
    ): Promise<string> {
        if (!accessToken) {
            throw new UnauthorizedException({
                code: 'GOOGLE_SESSION_INVALID',
                message: 'Your session has expired. Please sign in again.',
            });
        }

        let payload: { sub: string };

        try {
            payload = await this.jwtService.verifyAsync<{
                sub: string;
            }>(accessToken, {
                secret: this.authConfiguration.jwtAccessSecret,
                audience: this.authConfiguration.jwtAudience,
                issuer: this.authConfiguration.jwtIssuer,
            });
        } catch {
            throw new UnauthorizedException({
                code: 'GOOGLE_SESSION_INVALID',
                message: 'Your session has expired. Please sign in again.',
            });
        }

        if (payload.sub !== expectedUserId) {
            throw new ForbiddenException({
                code: 'GOOGLE_SESSION_MISMATCH',
                message: 'Your account verification session does not match.',
            });
        }

        return payload.sub;
    }

    private getErrorCode(error: Error): unknown {
        if (
            'getResponse' in error &&
            typeof error.getResponse === 'function'
        ) {
            const response = error.getResponse();

            if (
                typeof response === 'object' &&
                response !== null &&
                'code' in response
            ) {
                return response.code;
            }
        }

        return undefined;
    }

    private createRedirect(
        path: string,
        params?: Record<string, string>,
    ): string {
        const url = new URL(
            path,
            this.authConfiguration.frontendUrl,
        );

        if (params) {
            Object.entries(params).forEach(([key, value]) => {
                url.searchParams.set(key, value);
            });
        }

        return url.toString();
    }
}


import {
  Injectable,
  InternalServerErrorException,
  ServiceUnavailableException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { Inject } from '@nestjs/common';
import { ConfigType } from '@nestjs/config';
import * as oidc from 'openid-client';

import authConfig from 'src/config/auth.config';

export type GoogleAuthIntent =
  | 'login'
  | 'change-email'
  | 'delete-account'
  | 'set-password'
  | 'link-google';

export type GoogleIdentity = {
  googleId: string;
  email: string;
  picture?: string;
};

@Injectable()
export class GoogleOidcService {
  private readonly logger = new Logger(GoogleOidcService.name);

  private configurationPromise?: Promise<oidc.Configuration>;

  constructor(
    @Inject(authConfig.KEY)
    private readonly authConfiguration: ConfigType<typeof authConfig>,
  ) { }

  async getConfiguration(): Promise<oidc.Configuration> {
    const { googleClientId, googleClientSecret } =
      this.authConfiguration;

    if (!googleClientId || !googleClientSecret) {
      throw new InternalServerErrorException(
        'Google sign-in is not configured.',
      );
    }

    if (!this.configurationPromise) {
      this.configurationPromise = oidc.discovery(
        new URL('https://accounts.google.com'),
        googleClientId,
        googleClientSecret,
      );
    }

    try {
      return await this.configurationPromise;
    } catch (error) {
      this.configurationPromise = undefined;

      this.logger.error(
        'Failed to retrieve Google OIDC configuration.',
        error instanceof Error ? error.stack : String(error),
      );

      throw new ServiceUnavailableException({
        code: 'GOOGLE_NETWORK_ERROR',
        message: 'Unable to connect to Google. Please try again.',
      });
    }
  }

  async createAuthorizationRequest(
    intent: GoogleAuthIntent = 'login',
  ) {
    const callbackUrl = this.authConfiguration.googleCallbackUrl;

    if (!callbackUrl) {
      throw new InternalServerErrorException(
        'Google callback URL is not configured.',
      );
    }

    const configuration = await this.getConfiguration();

    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const codeVerifier = oidc.randomPKCECodeVerifier();

    const codeChallenge =
      await oidc.calculatePKCECodeChallenge(codeVerifier);

    const authorizationUrl = oidc.buildAuthorizationUrl(
      configuration,
      {
        redirect_uri: callbackUrl,
        scope: 'openid email profile',
        state,
        nonce,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      },
    );

    return {
      authorizationUrl,
      state,
      nonce,
      codeVerifier,
      intent,
    };
  }

  async completeAuthorizationRequest(
    callbackUrl: URL,
    transaction: {
      state: string;
      nonce: string;
      codeVerifier: string;
    },
  ): Promise<GoogleIdentity> {
    const configuration = await this.getConfiguration();

    const tokens = await oidc.authorizationCodeGrant(
      configuration,
      callbackUrl,
      {
        expectedState: transaction.state,
        expectedNonce: transaction.nonce,
        pkceCodeVerifier: transaction.codeVerifier,
      },
    );

    const claims = tokens.claims();

    if (
      !claims?.sub ||
      typeof claims.email !== 'string' ||
      claims.email_verified !== true
    ) {
      throw new UnauthorizedException(
        'Google account identity could not be verified.',
      );
    }

    return {
      googleId: claims.sub,
      email: claims.email,
      ...(typeof claims.picture === 'string'
        ? { picture: claims.picture }
        : {}),
    };
  }
}

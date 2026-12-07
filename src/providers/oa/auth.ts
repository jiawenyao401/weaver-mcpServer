import { randomBytes } from 'node:crypto';
import { CliError } from '../../runtime/errors.js';
import { isOaCredential, type OaTransport } from './transport.js';

interface OaAppCredentials {
  readonly corpId: string;
  readonly appKey: string;
  readonly appSecret: string;
}

interface OaAuthOptions {
  readonly signal?: AbortSignal;
}

type AuthTransport = Pick<OaTransport, 'auth' | 'withAuthDeadline'>;

/** Internal session material for the credential store and OA transport. */
export interface OaAuthSession {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresIn: number;
  readonly accessExpiresAt: number;
}

function invalidResponse(): CliError {
  return new CliError('OA_AUTH_RESPONSE_INVALID', 'OA returned an invalid authentication response.', { exitCode: 6 });
}

function optionalAccessToken(value: unknown): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (!isOaCredential(value)) throw invalidResponse();
  return value;
}

function parseSession(response: Record<string, unknown>, startedAt: number, receivedAt: number): OaAuthSession {
  const canonical = optionalAccessToken(response.accessToken);
  const legacy = optionalAccessToken(response.acessToken);
  if (canonical !== undefined && legacy !== undefined && canonical !== legacy) throw invalidResponse();

  const accessToken = canonical ?? legacy;
  const refreshToken = response.refreshToken;
  const expiresIn = response.expires_in;
  if (accessToken === undefined || !isOaCredential(refreshToken)
      || typeof expiresIn !== 'number' || !Number.isSafeInteger(expiresIn) || expiresIn <= 0) {
    throw invalidResponse();
  }
  const accessExpiresAt = startedAt + expiresIn * 1000;
  if (!Number.isSafeInteger(startedAt) || startedAt < 0 || !Number.isSafeInteger(receivedAt)
      || receivedAt < startedAt || !Number.isSafeInteger(accessExpiresAt) || accessExpiresAt <= receivedAt) {
    throw invalidResponse();
  }
  return { accessToken, refreshToken, expiresIn, accessExpiresAt };
}

export class OaAuth {
  readonly #transport: AuthTransport;
  readonly #credentials: OaAppCredentials;
  readonly #now: () => number;

  constructor(transport: AuthTransport, credentials: OaAppCredentials, options: { now?: () => number } = {}) {
    if (!isOaCredential(credentials.corpId) || !isOaCredential(credentials.appKey) || !isOaCredential(credentials.appSecret)) {
      throw new CliError('OA_AUTH_CONFIG_INVALID', 'OA application credentials are missing or invalid.', { exitCode: 2 });
    }
    this.#transport = transport;
    this.#credentials = { ...credentials };
    this.#now = options.now ?? Date.now;
  }

  async login(options: OaAuthOptions = {}): Promise<OaAuthSession> {
    return this.#transport.withAuthDeadline(async signal => this.exchange(await this.issue(signal), signal), options);
  }

  async getCode(options: OaAuthOptions = {}): Promise<string> {
    return this.#transport.withAuthDeadline(signal => this.issue(signal), options);
  }

  async exchangeCode(code: string, options: OaAuthOptions = {}): Promise<OaAuthSession> {
    return this.#transport.withAuthDeadline(signal => this.exchange(code, signal), options);
  }

  private async issue(signal: AbortSignal): Promise<string> {
    const authorization = await this.call('authorize', {
      corpid: this.#credentials.corpId,
      response_type: 'code',
      state: randomBytes(32).toString('hex'),
    }, { signal });
    if (!isOaCredential(authorization.code)) throw invalidResponse();
    return authorization.code;
  }

  private async exchange(code: string, signal: AbortSignal): Promise<OaAuthSession> {
    if (!isOaCredential(code)) throw invalidResponse();
    const { appKey, appSecret } = this.#credentials;
    const startedAt = this.#now();
    const response = await this.call('token', {
      app_key: appKey,
      app_secret: appSecret,
      grant_type: 'authorization_code',
      code,
    }, { signal });
    return parseSession(response, startedAt, this.#now());
  }

  async refresh(refreshToken: string, options: OaAuthOptions = {}): Promise<OaAuthSession> {
    if (!isOaCredential(refreshToken)) {
      throw new CliError('OA_REFRESH_TOKEN_INVALID', 'An OA refresh token is required.', { exitCode: 3 });
    }
    return this.#transport.withAuthDeadline(async (signal) => {
      const startedAt = this.#now();
      const response = await this.call('refresh', {
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }, { signal });
      return parseSession(response, startedAt, this.#now());
    }, options);
  }

  private async call(action: 'authorize' | 'token' | 'refresh', fields: Record<string, string>, options: OaAuthOptions): Promise<Record<string, unknown>> {
    try {
      return await this.#transport.auth(action, fields, options);
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw new CliError('OA_AUTH_FAILED', 'OA authentication could not be completed.', { exitCode: 3 });
    }
  }
}

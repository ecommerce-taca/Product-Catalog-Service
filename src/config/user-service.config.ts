import { registerAs } from '@nestjs/config';

export interface UserServiceConfig {
  baseUrl: string;
  internalToken?: string;
  timeoutMs: number;
}

export default registerAs('userService', (): UserServiceConfig => ({
  baseUrl: process.env.USER_SERVICE_BASE_URL || 'http://localhost:8081',
  internalToken: process.env.USER_SERVICE_INTERNAL_TOKEN || process.env.INTERNAL_SERVICE_TOKEN,
  timeoutMs: parseInt(process.env.USER_SERVICE_TIMEOUT_MS || '5000', 10),
}));

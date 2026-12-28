import { rateLimit } from "express-rate-limit";

export interface RateLimitOptions {
  windowMs: number;
  limit: number;
  message?: string;
}

export function createRateLimit(options: RateLimitOptions) {
  return rateLimit({
    windowMs: options.windowMs,
    limit: options.limit,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: "RATE_LIMITED",
      message: options.message ?? "Too many requests. Please wait and try again.",
    },
  });
}

export const apiRateLimit = createRateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
});

export const authRateLimit = createRateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  message: "Too many authentication requests. Wait before trying again.",
});

export const assistantRateLimit = createRateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  message: "The assistant is receiving too many requests. Wait a moment and try again.",
});

import cors from "cors";
import express from "express";
import helmet from "helmet";
import { apiRateLimit, assistantRateLimit, authRateLimit } from "./shared/rate-limit.js";
import { env } from "./config/env.js";
import { authRouter } from "./modules/auth/auth.routes.js";
import { categoriesRouter } from "./modules/categories/categories.routes.js";
import { healthRouter } from "./modules/health/health.routes.js";
import { listingsRouter } from "./modules/listings/listings.routes.js";
import { ordersRouter } from "./modules/orders/orders.routes.js";
import { wishlistRouter } from "./modules/wishlist/wishlist.routes.js";
import { dashboardRouter } from "./modules/dashboard/dashboard.routes.js";
import { paymentsRouter, paymentWebhookRouter } from "./modules/payments/payments.routes.js";
import { adminRouter } from "./modules/admin/admin.routes.js";
import { reviewsRouter } from "./modules/reviews/reviews.routes.js";
import { assistantRouter } from "./modules/assistant/assistant.routes.js";
import { notificationsRouter } from "./modules/notifications/notifications.routes.js";

export const app = express();

class DisallowedOriginError extends Error {
  constructor() {
    super("Origin is not allowed by CORS.");
    this.name = "DisallowedOriginError";
  }
}

app.disable("x-powered-by");
if (process.env.NODE_ENV === "production") {
  app.set("trust proxy", 1);
}
app.use(helmet());
app.use(cors({
  origin(origin, callback) {
    if (!origin || env.clientOrigins.includes(origin)) {
      callback(null, true);
      return;
    }
    callback(new DisallowedOriginError());
  },
  credentials: true,
}));
app.use("/api", apiRateLimit);
app.use("/api/payments", paymentWebhookRouter);
app.use("/api/auth", authRateLimit);
app.use("/api/assistant", assistantRateLimit);
app.use(express.json({ limit: "1mb" }));

app.use("/api/health", healthRouter);
app.use("/api/auth", authRouter);
app.use("/api/categories", categoriesRouter);
app.use("/api/listings", listingsRouter);
app.use("/api/orders", ordersRouter);
app.use("/api/wishlist", wishlistRouter);
app.use("/api/dashboard", dashboardRouter);
app.use("/api/assistant", assistantRouter);
app.use("/api/notifications", notificationsRouter);
app.use("/api/payments", paymentsRouter);
app.use("/api/reviews", reviewsRouter);
app.use("/api/admin", adminRouter);

app.use((_request, response) => {
  response.status(404).json({ error: "Route not found." });
});

app.use((error: unknown, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
  if (
    typeof error === "object" &&
    error !== null &&
    "type" in error &&
    error.type === "entity.too.large"
  ) {
    response.status(413).json({
      error: "REQUEST_TOO_LARGE",
      message: "The request body exceeds the allowed size.",
    });
    return;
  }
  if (error instanceof DisallowedOriginError) {
    response.status(403).json({
      error: "ORIGIN_NOT_ALLOWED",
      message: "This request origin is not allowed.",
    });
    return;
  }
  const errorName = error instanceof Error ? error.name : "UnknownError";
  console.error(`Unhandled API error (${errorName}).`);
  response.status(500).json({
    error: "INTERNAL_SERVER_ERROR",
    message: "The request could not be completed.",
  });
});

import { randomUUID } from "node:crypto";
import { Router, type Response } from "express";
import { z } from "zod";
import { requireAuthentication, requireBuyerAccess } from "../auth/auth.middleware.js";
import { answerMarketplaceQuestion, AssistantServiceError, detectAssistantIntent } from "./assistant.service.js";

export const assistantRouter = Router();

export const assistantRequestSchema = z.object({
  message: z.string().trim().min(2).max(500),
  history: z.array(z.object({
    role: z.enum(["user", "assistant"]),
    content: z.string().trim().min(1).max(500),
  }).strict()).max(8).optional().default([]),
}).strict();

function sendValidationError(response: Response, error: z.ZodError): void {
  response.status(400).json({
    error: "VALIDATION_ERROR",
    message: "Enter a message up to 500 characters and at most eight recent conversation turns.",
    issues: error.issues.map(({ path, message }) => ({ path, message })),
  });
}

assistantRouter.post("/", requireAuthentication, requireBuyerAccess, async (request, response, next) => {
  const parsed = assistantRequestSchema.safeParse(request.body);
  if (!parsed.success) {
    sendValidationError(response, parsed.error);
    return;
  }
  const requestId = randomUUID();
  console.info(JSON.stringify({
    route: "/api/assistant",
    requestId,
    stage: "request_received",
    intent: detectAssistantIntent(parsed.data.message),
    messageLength: parsed.data.message.length,
    historyCount: parsed.data.history.length,
  }));
  try {
    response.json(await answerMarketplaceQuestion(parsed.data.message, parsed.data.history, {}, requestId));
  } catch (error) {
    if (error instanceof AssistantServiceError) {
      response.status(error.statusCode).json({ error: error.code, message: error.message });
      return;
    }
    next(error);
  }
});

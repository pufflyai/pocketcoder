import { OpenAPIHono } from "@hono/zod-openapi";
import { ApiError } from "@pstdio/pocketcoder-contracts";
import type { AppEnv } from "./middleware";

// The public API app. Request validation failures become the stable error envelope.
export function createApiApp() {
  return new OpenAPIHono<AppEnv>({
    defaultHook: (result) => {
      if (!result.success) {
        const issue = result.error.issues[0];
        if (issue?.path.some((segment) => String(segment).toLowerCase() === "idempotency-key")) {
          throw new ApiError("validation.invalid", "Idempotency-Key header is required.");
        }
        throw new ApiError(
          "validation.invalid",
          issue ? `${issue.path.join(".") || "request"}: ${issue.message}` : "Invalid request.",
        );
      }
    },
  });
}

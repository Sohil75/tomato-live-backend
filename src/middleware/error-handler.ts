import type { ErrorRequestHandler } from "express";

export const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
  const status =
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    typeof error.status === "number" &&
    error.status >= 400 &&
    error.status < 600
      ? error.status
      : 500;

  const code = status === 500 ? "INTERNAL_SERVER_ERROR" : "REQUEST_ERROR";
  const message =
    status === 500
      ? "An unexpected error occurred"
      : error instanceof Error
        ? error.message
        : "The request could not be completed";

  if (status === 500 && process.env.NODE_ENV !== "production") {
    console.error("Unhandled request error:", error);
  } else if (status === 500) {
    console.error("Unhandled request error");
  }

  res.status(status).json({
    success: false,
    error: { code, message },
  });
};

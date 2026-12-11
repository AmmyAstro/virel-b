
import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import documentRoutes from "./routes/document.routes";
import { env } from "./config/env";
import healthRoutes from "./routes/health.routes";
import cookieParser from "cookie-parser";
import authRoutes from "./routes/auth.routes";
import chatRoutes from "./routes/chat.routes";

const app = express();

app.use(helmet());

app.use(
  cors({
    origin: env.FRONTEND_URL,
    credentials: true,
  })
);

app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
if (env.NODE_ENV === "development") {
  app.use(morgan("dev"));
}
app.use("/api/documents", documentRoutes);
// API routes
app.use("/api/health", healthRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/chat", chatRoutes);
// Root endpoint
app.get("/", (_req, res) => {
  res.json({
    success: true,
    message: "Welcome to Virallens API",
  });
});

// 404 handler
app.use((_req, res) => {
  res.status(404).json({
    success: false,
    message: "API route not found",
  });
});

// Global error handler
app.use(
  (
    error: Error,
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction
  ) => {
    console.error(error);

    res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
);

export default app;

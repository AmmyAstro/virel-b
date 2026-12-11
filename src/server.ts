
import app from "./app";
import { env } from "./config/env";
import { prisma } from "./lib/prisma";

async function startServer() {
  try {
    // Verify database connection
    await prisma.$connect();

    console.log("PostgreSQL connected successfully");

    const server = app.listen(env.PORT, () => {
      console.log(
        `Virallens backend running at http://localhost:${env.PORT}`
      );
    });

    const shutdown = async () => {
      console.log("Shutting down server...");

      server.close(async () => {
        await prisma.$disconnect();
        console.log("Database disconnected");
        process.exit(0);
      });
    };

    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  } catch (error) {
    console.error("Failed to start backend:", error);
    await prisma.$disconnect();
    process.exit(1);
  }
}

startServer();

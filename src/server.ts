import { app } from "./app.js";
import { connectToDatabase, disconnectFromDatabase } from "./config/database.js";
import { env } from "./config/env.js";

async function startServer(): Promise<void> {
  await connectToDatabase();

  const server = app.listen(env.port, "0.0.0.0", () => {
    console.info(`Bechedaw API listening on 0.0.0.0:${env.port}.`);
  });

  const shutdown = (signal: NodeJS.Signals) => {
    console.info(`${signal} received; closing Bechedaw API.`);
    server.close((error) => {
      if (error) {
        console.error("Could not close the HTTP server cleanly.", error);
        process.exitCode = 1;
      }

      void disconnectFromDatabase().catch((databaseError: unknown) => {
        console.error("Could not close the MongoDB connection cleanly.", databaseError);
        process.exitCode = 1;
      });
    });
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

startServer().catch((error: unknown) => {
  console.error("Bechedaw API startup failed.", error);
  process.exitCode = 1;
});

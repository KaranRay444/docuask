import { createApp } from "./app";
import { config } from "./config";

const app = createApp();

app.listen(config.port, () => {
  console.log(`DocuAsk listening on http://localhost:${config.port}`);
  if (!config.databaseUrl && config.demoMode) {
    console.log("Demo mode: in-memory data (lost on restart). Set DATABASE_URL for real storage.");
  } else if (!config.databaseUrl) {
    console.log("DATABASE_URL not set: DB-backed routes will return 503 until it is configured. Set DOCUASK_DEMO_MODE=1 to demo the UI without a database.");
  }
  if (!config.geminiApiKey) {
    console.log("GEMINI_API_KEY not set: running with the deterministic fake AI provider.");
  }
});

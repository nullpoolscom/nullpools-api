import { loadConfig } from "./config";
import { PostgresStore } from "./store/postgres";

const config = loadConfig();
if (!config.DATABASE_URL) {
  console.error("DATABASE_URL is required to run migrations.");
  process.exit(1);
}
const store = new PostgresStore(config.DATABASE_URL);
await store.init();
await store.close();
console.log("migrations applied");

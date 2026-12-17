import { createApp } from "./server";
import { Store } from "./store";

const store = new Store(process.env.DATABASE_PATH ?? "flags.db");
const app = createApp(store, { adminKey: process.env.FLAGS_ADMIN_KEY, sdkKey: process.env.FLAGS_SDK_KEY });
const port = Number(process.env.PORT ?? 7070);

app.listen(port, () => {
  console.log(`flags listening on http://localhost:${port}`);
  if (!process.env.FLAGS_ADMIN_KEY) console.log("FLAGS_ADMIN_KEY is not set: anyone who can reach this port can change flags");
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    app.closeStreams();
    app.close(() => {
      store.close();
      process.exit(0);
    });
  });
}

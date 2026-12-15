import { setTimeout as wait } from "node:timers/promises";

const admin = "http://127.0.0.1:" + (process.env.SAGA_ADMIN_PORT || 9070);
const workers = [
  "checkout",
  "registration",
  "composed",
  "wallet",
  "booking",
  "errors",
  "container",
  "directus",
  "scoped",
  "inventory",
];

for (const worker of workers) {
  const uri = "http://" + worker + ":9080";
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(admin + "/deployments", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ uri, force: true }),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(await response.text());
      const deployment = await response.json();
      console.log(worker, deployment.services.map((s) => s.name).join(", "));
      break;
    } catch (error) {
      if (attempt === 10) throw new Error("Could not register " + worker, { cause: error });
      await wait(1000);
    }
  }
}

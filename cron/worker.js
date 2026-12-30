// BRYBDPF Telegram maintenance cron Worker.
// Runs the shared maintenance sweep (delivery retry, dead-delivery admin
// alert, bounded cleanup) every 5 minutes = 288 runs/day, well inside the
// Cloudflare free tier. Logic lives in the canonical Pages handler so the
// two deployments can never diverge.
import { runTelegramMaintenance } from "../functions/[[path]].js";

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      runTelegramMaintenance(env).catch(error => {
        console.error("Telegram maintenance failed:", String(error?.message || error).slice(0, 300));
      })
    );
  },
  // No public HTTP surface: this Worker exists only for the cron trigger.
  async fetch() {
    return new Response("BRYBDPF cron worker", { status: 404 });
  }
};

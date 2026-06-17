import { log } from "../shared/log.js";
import { runReviewPrCli } from "./manualReviewTrigger.js";

void runReviewPrCli(process.argv.slice(2))
  .then((exitCode) => {
    process.exitCode = exitCode;
  })
  .catch((error: unknown) => {
    log("review:pr failed", {
      level: "error",
      metadata: { message: error instanceof Error ? error.message : "unknown error" }
    });
    process.exitCode = 1;
  });

// SPDX-License-Identifier: MPL-2.0

import {
  readPromotionRepository,
  verifyStablePromotion,
} from "./src/stable_promotion.ts";

if (import.meta.main) {
  const [approvalPath, approvedFileDigest, directory] = Deno.args;
  try {
    if (
      !approvalPath || !approvedFileDigest || !directory ||
      Deno.args.length !== 3
    ) {
      throw new Error(
        "usage: stable-promotion.ts <approval.json> <approved sha256:...> <repository>",
      );
    }
    const bytes = await Deno.readFile(approvalPath);
    const sha256 = await crypto.subtle.digest("SHA-256", bytes);
    if (`sha256:${new Uint8Array(sha256).toHex()}` !== approvedFileDigest) {
      throw new Error(
        "approval bytes differ from the independently pinned SHA-256",
      );
    }
    const approval = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    console.log(
      JSON.stringify(
        await verifyStablePromotion(
          approval,
          readPromotionRepository(directory),
        ),
      ),
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    Deno.exit(1);
  }
}

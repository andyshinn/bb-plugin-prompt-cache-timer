// Placeholder: implemented by the server child thread (see SPEC §5.4).
import type { BbPluginApi } from "@get-bb/plugin-sdk";

export default async function plugin(bb: BbPluginApi) {
  bb.log.info("loaded");
}

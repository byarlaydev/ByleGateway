import { config } from "dotenv";
import { resolve } from "node:path";
config({ path: resolve(process.cwd(), "../../.env") });
export default {
  poweredByHeader: false,
  images: {
    localPatterns: [{ pathname: "/mmqr-logo.png", search: "" }],
    qualities: [90],
  },
};

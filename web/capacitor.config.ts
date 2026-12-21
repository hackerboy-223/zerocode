import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  // A new application ID guarantees a clean beta install beside older test builds.
  appId: "app.zerocode.beta7",
  appName: "ZeroCode Beta 7",
  webDir: "dist",
  android: {
    allowMixedContent: false,
  },
  server: {
    androidScheme: "https",
  },
};

export default config;

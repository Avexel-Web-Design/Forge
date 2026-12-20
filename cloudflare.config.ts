import { bindings, defineConfig, defineContainer, exports, triggers } from "cf/config";

const cam = defineContainer({
  name: "baywatch-cam",
  image: { dockerfile: "./Dockerfile" },
  instanceType: "basic",
  maxInstances: 1,
});

export default defineConfig({
  accountId: "9eb2fa13726b8f930f8755e0e4b50ad5",
  worker: {
    name: "baywatch-cam",
    entrypoint: "./cloud/index.mjs",
    compatibilityDate: "2026-12-01",
    workersDev: false,
    previewUrls: false,
    domains: ["forge.frc7790.com", "cam.frc7790.com"],
    triggers: [triggers.fetch({ pattern: "dash.frc7790.com/forge-login", zone: "frc7790.com" })],
    env: {
      DASHBOARD: bindings.d1({
        name: "learn-frc-7790",
        id: "d7d50834-7fa7-4dec-adae-339e0e3a48a3",
      }),
      CAM: bindings.durableObject({ worker: "baywatch-cam", exportName: "Cam" }),
      PROJECTS: bindings.durableObject({ worker: "baywatch-cam", exportName: "Projects" }),
      BUDGET: bindings.durableObject({ worker: "baywatch-cam", exportName: "Budget" }),
      CAM_LOGIN_KEY: bindings.secret(),
      CAM_ORIGIN_KEY: bindings.secret(),
      FLASK_SECRET_KEY: bindings.secret(),
    },
    exports: {
      Cam: exports.durableObject({ storage: "sqlite", container: cam }),
      Projects: exports.durableObject({ storage: "sqlite" }),
      Budget: exports.durableObject({ storage: "sqlite" }),
    },
  },
  containers: [cam],
});

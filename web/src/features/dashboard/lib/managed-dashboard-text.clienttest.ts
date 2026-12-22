import managedDashboards from "../../../../../worker/src/constants/langfuse-dashboards.json";
import { createI18nInstance } from "@/src/features/i18n/instance";
import { translateManagedDashboardText } from "./managed-dashboard-text";

// Seeded names keep the upstream product name in the database; the UI shows
// them under the product display name.
const DISPLAY_NAMES: Record<string, string> = {
  "Litefuse Cost Dashboard": "DeepTrack Cost Dashboard",
  "Litefuse Latency Dashboard": "DeepTrack Latency Dashboard",
  "Litefuse Usage Management": "DeepTrack Usage Management",
};

describe("managed dashboard translations", () => {
  it.each(["dashboards", "widgets"] as const)(
    "translates every seeded %s name and description into Chinese",
    (kind) => {
      const i18n = createI18nInstance("zh-CN");
      const untranslated = managedDashboards[kind].flatMap((item) =>
        [item.name, item.description].filter(
          (text) =>
            translateManagedDashboardText(text, "LANGFUSE", i18n.t) === text,
        ),
      );

      expect(untranslated).toEqual([]);
    },
  );

  it("preserves the original English names and descriptions", () => {
    const i18n = createI18nInstance("en");
    const items = [
      ...managedDashboards.dashboards,
      ...managedDashboards.widgets,
    ];

    for (const item of items) {
      expect(translateManagedDashboardText(item.name, "LANGFUSE", i18n.t)).toBe(
        DISPLAY_NAMES[item.name] ?? item.name,
      );
      expect(
        translateManagedDashboardText(item.description, "LANGFUSE", i18n.t),
      ).toBe(item.description);
    }
  });

  it.each(["en", "zh-CN"] as const)(
    "never shows the upstream product name for managed content in %s",
    (language) => {
      const i18n = createI18nInstance(language);
      const texts = managedDashboards.dashboards.flatMap((item) => [
        item.name,
        item.description,
      ]);

      for (const text of texts) {
        expect(
          translateManagedDashboardText(text, "LANGFUSE", i18n.t),
        ).not.toMatch(/\bLitefuse\b/);
      }
    },
  );

  it("shows the display name of a branded dashboard for managed rows only", () => {
    for (const [seeded, display] of Object.entries(DISPLAY_NAMES)) {
      expect(
        translateManagedDashboardText(
          seeded,
          "LANGFUSE",
          createI18nInstance("en").t,
        ),
      ).toBe(display);
      expect(
        translateManagedDashboardText(
          seeded,
          "LANGFUSE",
          createI18nInstance("zh-CN").t,
        ),
      ).toContain("DeepTrack");
      expect(
        translateManagedDashboardText(
          seeded,
          "PROJECT",
          createI18nInstance("zh-CN").t,
        ),
      ).toBe(seeded);
    }
  });

  it("preserves project-owned content even when it matches a managed translation", () => {
    const i18n = createI18nInstance("zh-CN");
    for (const item of [
      ...managedDashboards.dashboards,
      ...managedDashboards.widgets,
    ]) {
      expect(translateManagedDashboardText(item.name, "PROJECT", i18n.t)).toBe(
        item.name,
      );
      expect(
        translateManagedDashboardText(item.description, "PROJECT", i18n.t),
      ).toBe(item.description);
    }
  });

  it("leaves unknown managed text unchanged instead of translating arbitrary UI keys", () => {
    const i18n = createI18nInstance("zh-CN");
    expect(translateManagedDashboardText("Save", "LANGFUSE", i18n.t)).toBe(
      "Save",
    );
    expect(
      translateManagedDashboardText("Future dashboard", "LANGFUSE", i18n.t),
    ).toBe("Future dashboard");
  });
});

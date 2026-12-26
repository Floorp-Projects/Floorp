import type * as React from "react";
import type {} from "@/types/settings_format.d.ts";
import { useTranslation } from "react-i18next";
import {
  BadgeInfo,
  Briefcase,
  Command,
  Cpu,
  DatabaseBackup,
  Gauge,
  Grip,
  House,
  Menu,
  MousePointer,
  Option,
  PanelLeft,
  PencilRuler,
  Puzzle,
  RefreshCw,
  Settings,
  UserRoundPen,
} from "lucide-react";
import { NavHeader } from "@/components/nav-header.tsx";
import {
  Sidebar,
  SidebarContent,
  SidebarHeader,
  SidebarRail,
} from "@/components/common/sidebar.tsx";
import {
  type Feature,
  NavFeatures,
  NavigationFocusScope,
} from "@/components/nav-features.tsx";
import { useEffect, useMemo, useState } from "react";
import { rpc } from "../lib/rpc/rpc.ts";
import {
  CONTEXT_MENU_SETTINGS_ROUTE,
  useContextMenuAvailability,
} from "@/lib/experiments/context-menu-availability.tsx";
import {
  featureHubNavigation,
  useFeatureHub,
} from "@/lib/feature-hub/FeatureHubProvider.tsx";

export function AppSidebar({ ...props }: React.ComponentProps<typeof Sidebar>) {
  const { t } = useTranslation();
  const hub = useFeatureHub();
  const contextMenuAvailable = useContextMenuAvailability() === "available";

  const overview = [
    { title: t("pages.home"), url: "/overview/home", icon: House },
  ];

  const [isFloorpOSVisible, setIsFloorpOSVisible] = useState<boolean | null>(
    null,
  );

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const hidden = await rpc.getBoolPref(
          "floorp.os.hidden",
        );
        // Show Floorp OS section when floorp.os.hidden is false
        if (mounted) setIsFloorpOSVisible(!hidden);
      } catch (e) {
        console.error(
          "failed to get pref floorp.os.hidden",
          e,
        );
        if (mounted) setIsFloorpOSVisible(false);
      }
    })();
    return () => {
      mounted = false;
    };
  }, []);

  const features = useMemo(() => [
    {
      title: t("pages.tabAndAppearance"),
      url: "/features/design",
      icon: PencilRuler,
    },
    {
      title: t("pages.browserSidebar"),
      url: "/features/sidebar",
      icon: PanelLeft,
    },
    {
      title: t("pages.mouseGesture"),
      url: "/features/gesture",
      icon: MousePointer,
    },
    {
      title: t("pages.workspaces"),
      url: "/features/workspaces",
      icon: Briefcase,
    },
    {
      title: t("pages.backup"),
      url: "/features/backup",
      icon: DatabaseBackup,
    },
    {
      title: t("pages.keyboardShortcuts"),
      url: "/features/shortcuts",
      icon: Option,
    },
    ...(contextMenuAvailable
      ? [{
        title: t("pages.contextMenu"),
        url: CONTEXT_MENU_SETTINGS_ROUTE,
        icon: Menu,
      }]
      : []),
    { title: t("pages.webApps"), url: "/features/webapps", icon: Grip },
    {
      title: t("pages.commandPalette"),
      url: "/features/command-palette",
      icon: Command,
    },
    // Floorp OS entry is conditional based on pref floorp.os.hidden
    ...(isFloorpOSVisible
      ? [
        {
          title: "Floorp OS",
          url: "/features/floorp-os",
          icon: Cpu,
        },
      ]
      : []),
    {
      title: t("pages.performance"),
      url: "/features/performance",
      icon: Gauge,
    },
    {
      title: t("pages.profileAndAccount"),
      url: "/features/accounts",
      icon: UserRoundPen,
    },
  ], [contextMenuAvailable, isFloorpOSVisible, t]);

  const about: Feature[] = [
    {
      title: t("sidebar.firefoxSettings"),
      url: "",
      icon: Settings,
      isExternal: true,
      onClick: () =>
        (globalThis as unknown as Window).NRAddTab("about:preferences"),
    },
    { title: t("pages.aboutBrowser"), url: "/about/browser", icon: BadgeInfo },
    { title: t("pages.updates"), url: "/about/updates", icon: RefreshCw },
  ];
  const hubFeatures: Feature[] = featureHubNavigation(
    hub.snapshot,
    hub.translate,
  ).map((item) => ({
    reactKey: item.key,
    title: item.title,
    url: item.url,
    icon: Puzzle,
    exactMatch: true,
    focusKey: item.url,
    disabled: hub.status !== "ready",
  }));

  return (
    <Sidebar {...props}>
      <SidebarHeader>
        <NavHeader />
      </SidebarHeader>
      <SidebarContent>
        <NavigationFocusScope>
          <NavFeatures
            title={t("sidebar.overview")}
            features={overview}
          />
          <NavFeatures
            title={t("sidebar.features")}
            features={features}
          />
          {hubFeatures.length > 0 && (
            <NavFeatures
              title={t("featureHub.navigation")}
              features={hubFeatures}
            />
          )}
          <NavFeatures
            title={t("sidebar.about")}
            features={about}
          />
        </NavigationFocusScope>
      </SidebarContent>
      {
        /* <SidebarFooter>
        <NavUser user={user} />
      </SidebarFooter> */
      }
      <SidebarRail />
    </Sidebar>
  );
}

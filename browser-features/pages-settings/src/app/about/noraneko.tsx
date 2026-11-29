import { Button } from "@/components/common/button.tsx";
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/common/card.tsx";
import { SiGithub } from "@icons-pack/react-simple-icons";
import { ExternalLink, Scale } from "lucide-react";
import { useEffect, useState } from "react";
import { useConstantsData } from "./dataManager";
import { useTranslation } from "react-i18next";
import type { ConstantsData } from "@/types/pref";

export default function Page() {
  const { t } = useTranslation();
  const [constantsData, setConstantsData] = useState<ConstantsData | null>(
    null,
  );

  useEffect(() => {
    async function fetchConstantsData() {
      const data = await useConstantsData();
      setConstantsData(data);
    }
    fetchConstantsData();
  }, []);

  return (
    <div className="floorp-settings-page">
      <div className="floorp-page-header">
        <h1 className="floorp-page-heading">{t("about.aboutBrowser")}</h1>
        <p className="floorp-page-description">{t("about.browserDescription")}</p>
      </div>

      <div className="floorp-settings-sections">
        <Card>
          <CardHeader>
            <CardTitle>{t("about.versionInfo")}</CardTitle>
          </CardHeader>
          <CardContent className="mb-4">
            <div className="flex items-center gap-4">
              <img
                src="chrome://branding/content/about-logo@2x.png"
                alt={t("about.noraneko.logoAlt")}
                className="w-11 h-11"
              />
              <p className="text-xl">
                {t("about.browserVersion", {
                  browserVersion:
                    constantsData?.MOZ_APP_VERSION.split("@")[0] ?? "unknown",
                  firefoxVersion:
                    constantsData?.MOZ_APP_VERSION.split("@")[1] ?? "unknown",
                })}
              </p>
            </div>
            <p>{t("about.noraneko.description")}</p>
            <p>{t("about.noraneko.communityCredit")}</p>
          </CardContent>
          <CardFooter>
            <Button asChild>
              <a
                href="https://blog.floorp.app/categories/release/"
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-2"
              >
                {t("about.releaseNotes")}
                <ExternalLink className="size-4" />
              </a>
            </Button>
          </CardFooter>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{t("about.license")}</CardTitle>
          </CardHeader>
          <CardContent className="mb-4">
            <div className="space-y-2">
              <p className="text-sm text-base-content/90">
                {t("about.copyright")}
              </p>
              <p className="text-sm text-base-content/70">
                {t("about.openSourceLicense")}
              </p>
            </div>
          </CardContent>
          <CardFooter className="flex flex-col items-start space-y-2">
            <Button asChild className="w-full">
              <a
                href="about:license"
                onClick={(event) => {
                  event.preventDefault();
                  globalThis.NRAddTab("about:license");
                }}
                className="flex items-center gap-2"
              >
                <Scale className="size-4" />
                {t("about.openSourceLicenseNotice")}
                <ExternalLink className="size-4" />
              </a>
            </Button>
            <Button asChild className="w-full">
              <a
                href="https://github.com/Floorp-Projects/Floorp"
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-2"
              >
                <SiGithub className="size-4" />
                {t("about.noraneko.repositoryLabel")}
                <ExternalLink className="size-4" />
              </a>
            </Button>
          </CardFooter>
        </Card>
      </div>
    </div>
  );
}

import { DiscordLogoIcon, GithubLogoIcon, XLogoIcon } from "@phosphor-icons/react/ssr";
import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared";
import { documentationNavigation } from "./navigation-links";

export function baseOptions(): BaseLayoutProps {
  return {
    nav: {
      title: (
        <span className="flex items-center gap-2 font-semibold">
          {/* The pinned brand version's marks (scripts/brand.mjs copies them into public/). */}
          <img
            className="skillplane-logo skillplane-logo-light"
            src="/docs/skillplane-mark-light.svg"
            alt=""
            aria-hidden="true"
            width={108}
            height={60}
            draggable={false}
          />
          <img
            className="skillplane-logo skillplane-logo-dark"
            src="/docs/skillplane-mark-dark.svg"
            alt=""
            aria-hidden="true"
            width={108}
            height={60}
            draggable={false}
          />
          Skillplane
        </span>
      ),
      url: documentationNavigation.landing,
    },
    links: [
      {
        text: "GitHub",
        url: documentationNavigation.repository,
        external: true,
      },
      {
        text: "Open Skillplane",
        url: documentationNavigation.app,
        external: true,
      },
      {
        type: "icon",
        label: "Skillplane on X",
        text: "X",
        url: documentationNavigation.x,
        external: true,
        icon: <XLogoIcon size={18} weight="regular" aria-hidden="true" />,
      },
      {
        type: "icon",
        label: "Join Skillplane on Discord",
        text: "Discord",
        url: documentationNavigation.discord,
        external: true,
        icon: <DiscordLogoIcon size={18} weight="regular" aria-hidden="true" />,
      },
      {
        type: "icon",
        label: "Skillplane on GitHub",
        text: "GitHub",
        url: documentationNavigation.repository,
        external: true,
        icon: <GithubLogoIcon size={18} weight="regular" aria-hidden="true" />,
      },
    ],
  };
}

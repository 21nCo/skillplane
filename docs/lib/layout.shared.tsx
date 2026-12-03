import { DiscordLogoIcon, GithubLogoIcon, XLogoIcon } from "@phosphor-icons/react/ssr";
import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared";
import { documentationXProfile } from "./navigation-links";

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
      url: "https://skillplane.dev",
    },
    links: [
      {
        text: "GitHub",
        url: "https://github.com/21nCo/skillplane",
        external: true,
      },
      {
        text: "Open Skillplane",
        url: "https://app.skillplane.dev",
        external: true,
      },
      {
        type: "icon",
        label: "Skillplane on X",
        text: "X",
        url: documentationXProfile,
        external: true,
        icon: <XLogoIcon size={18} weight="regular" aria-hidden="true" />,
      },
      {
        type: "icon",
        label: "Join Skillplane on Discord",
        text: "Discord",
        url: "https://discord.com/invite/9HJqKYTZKg",
        external: true,
        icon: <DiscordLogoIcon size={18} weight="regular" aria-hidden="true" />,
      },
      {
        type: "icon",
        label: "Skillplane on GitHub",
        text: "GitHub",
        url: "https://github.com/21nCo/skillplane",
        external: true,
        icon: <GithubLogoIcon size={18} weight="regular" aria-hidden="true" />,
      },
    ],
  };
}

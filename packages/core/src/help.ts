import { z } from "zod";

/**
 * The Help view's links. The page sends one of these words and nothing else; the main process maps it to a fixed
 * address here, so no URL ever travels from the renderer to `shell.openExternal`. "logs" opens the log folder instead.
 * Each address was checked to exist on 2026-11-11: issues on, private vulnerability reporting on (GitHub API
 * `private-vulnerability-reporting` = enabled). The Sponsors page was checked on the same day (GitHub GraphQL
 * `sponsorsListing.isPublic` = true). No Discussions page exists yet, so none is offered.
 */
export const HELP_TARGETS = [
  "issues",
  "security",
  "releases",
  "website",
  "sponsor",
  "star",
  "review",
  "startup",
  "logs",
] as const;
export type HelpTarget = (typeof HELP_TARGETS)[number];
export const HelpTargetSchema = z.enum(HELP_TARGETS);

export const HELP_LINKS: Readonly<Record<Exclude<HelpTarget, "logs">, string>> = {
  issues: "https://github.com/senderban/senderban/issues/new",
  security: "https://github.com/senderban/senderban/security/advisories/new",
  releases: "https://github.com/senderban/senderban/releases",
  website: "https://senderban.com/",
  sponsor: "https://github.com/sponsors/AlimKose",
  // The repository page, where the Star button is: GitHub has no address that stars by itself.
  star: "https://github.com/senderban/senderban",
  // The Store's rating dialog for the published product (learn.microsoft.com, "Launch the Microsoft Store app",
  // `ms-windows-store://review/?ProductId=`, read 2026-12-13).
  review: "ms-windows-store://review/?ProductId=9P73H1CNW9ZP",
  // Windows Settings > Apps > Startup (learn.microsoft.com, "Launch Windows Settings", `ms-settings:startupapps`, read 2026-11-22). The
  // one target that is not a web page: a Store install starts at sign-in through its manifest, and Windows owns that switch.
  startup: "ms-settings:startupapps",
};

# Plans

GitHub issues in sferarc/vscode-ai-gateway are the source of truth for pending work, progress and the roadmap. This note keeps the phases and links to their tracking issues; it holds no todo list.

The repository has been in maintenance scope since 2026-11-07: every phase below is closed, and new work is filed as a plain issue labelled `product:vscode-ai-gateway`, not under a phase.

The first release shipped as `0.5.0`; the untagged `0.5.1` and `0.5.2` were backfilled with tags and releases on 2026-10-22 ([[development/release]]).

Add a phase here, with a tracking issue labelled `roadmap`, when work is planned that is too large for a single pull request, or when a multi-step process waits on the owner.

## Phases

- Gaps left open after the first release: [#123](https://github.com/sferarc/vscode-ai-gateway/issues/123), closed 2026-11-03 with both children done ([#122](https://github.com/sferarc/vscode-ai-gateway/issues/122), [#124](https://github.com/sferarc/vscode-ai-gateway/issues/124) via #127).
- Marketplace listing, onboarding and positioning: [#196](https://github.com/sferarc/vscode-ai-gateway/issues/196), closed as not planned on 2026-11-10 under the maintenance scope. Done: the description and README opening (#188), the manifest's pricing, Q and A, banner and keywords (#190), the Get Started walkthrough (#191) and the grouped settings in the README (#192). Still open on their own, each waiting on the owner: README screenshots (#189), the display name (#193), a comparison with VS Code's built in providers (#195), and the repository website, the sferadev.com docs page and a Sponsor link (sferarc/hq#888, sferarc/hq#889, sferarc/hq#890). Open VSX (#194) was closed as not planned on 2026-12-13.
- Localized UI: [#274](https://github.com/sferarc/vscode-ai-gateway/issues/274), filed 2026-11-06 under the owner rule that machine translations ship and get fixed on feedback, closed as not planned on 2026-11-10 under the maintenance scope. Done: manifest strings into `package.nls.json` (#275), runtime messages through `vscode.l10n.t` (#276) and the model picker text (#280, landed on its own by #304 on 2026-12-31). The machine translated locale files (#277) were closed as not planned with the tracker, so the extension ships English only.
- Findable and usable by AI agents: [#200](https://github.com/sferarc/vscode-ai-gateway/issues/200), closed as not planned on 2026-11-10 under the maintenance scope. Done: the `AI_GATEWAY_API_KEY` session (#198), `AGENTS.md` (#197) and the status tool with its search input (#199, #217). Still open on their own: the owner's #189 and #193 shared with #196, and llms.txt on sferarc.com (sferarc/platform#2954), which the platform lane ships.

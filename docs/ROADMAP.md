# Roadmap

Current version: **v0.11.0**. Tags follow SemVer (ADR-53). For what each version brought, see [CHANGELOG.md](../CHANGELOG.md).

**Next step:** v1.0.0 (skill `release-checklist`), after two or three weeks of real use of v0.11.0. All items of the
[v1.0 milestone](https://github.com/pzanella/sluice/milestone/1) are done. Before it: check a replay with a public moq-lite player, and run the
extension on an old Chrome, as the manifest says 119.

## After v1.0

- **v1.1, work with other tools:** qlog export, tests against several real servers in CI, checks of protocol rules
- **v1.2, see more at a glance:** a time view of streams and groups, a score of what the viewer saw, previews of decoded key
  frames, a badge on the tab when a track stalls or a check fails, compare two recordings
- **v1.3, more real networks:** burst loss, network traces, late or starved tracks, regex rules that cannot hang the page
- **v1.4, in teams:** a Playwright package and a GitHub Action, a panel that shows more under load
- **v2.0:** Firefox
- When final: moq-lite 7, and the setup of `moql` sessions

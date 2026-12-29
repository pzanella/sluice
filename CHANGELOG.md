# Changelog

All notable changes to this project are written here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/)
(ADR-53).

## [Unreleased]

## [0.11.0] - 2026-12-29

### Added
- Key frames of LOC tracks (`packaging: loc` in the catalog) are found, for H.264, H.265, AV1 and VP9. H.264 and H.265 frames with
  lengths in place of start codes are read too (#43).
- **Record** has two buttons while a replay waits, for players that connect by themselves. **Close live session** closes the open
  session, so a player that connects again gets the recording. **Reload and play** reloads the page, and its first session gets the
  recording, also when it opens at page load (#30).
- Key frames of AV1 and VP9 video are found too, from the codec in the catalog: in Tracks, the Monitor, recordings and rules on
  key frames (#10).
- Messages has a **Source** tab: which code of the app sent a MoQ control message, and which code opened its stream. A click on
  a line opens the file in DevTools (#9).
- **Monitor** shows the numbers of the browser about each connection, once a second: round-trip time with a chart, packets
  lost, estimated send rate, and datagrams lost or dropped. The HTML report has them too. They need a browser with
  `WebTransport.getStats()`: Chrome 159 has it only behind a flag, and the Monitor says so when it is not there (#8).
- **Monitor** has a **Subscriptions** table for each live MoQ session: each subscription with its state (waiting, accepted,
  refused, done), the time to its answer, its updates, and the error or how it ended. IETF MoQT drafts 7 to 23 and moq-lite 3
  to 6. The HTML report has it too (#7).
- moq-lite 3 to 6: Messages names SUBSCRIBE_UPDATE of the app and the answers of the server on a SUBSCRIBE stream (#7).
- On a live MoQ session, the row of a chunk where a control message ends has a badge with its name, and a **Fields** tab shows
  what it says. IETF MoQT drafts 7 to 23 and moq-lite 3 to 6. The filter finds rows by these names (#6).
- IETF MoQT drafts 18 to 23: every control message has its name and the fields before its parameters, such as PUBLISH,
  REQUEST_ERROR, NAMESPACE and GOAWAY, also on the streams that the server opens. A PUBLISH of the server names its track
  (#6).
- IETF MoQT drafts 7 to 17: every control message has its name and the fields before its parameters, such as
  SUBSCRIBE_ERROR, UNSUBSCRIBE, ANNOUNCE, MAX_REQUEST_ID and CLIENT_SETUP. From draft 17 Sluice also reads the streams that
  the server opens, and from draft 12 a PUBLISH of the server names its track. This closes #6.
- In an opened `.moqtrace` file, Messages shows the name of SUBSCRIBE, SUBSCRIBE_OK, FETCH and SUBSCRIBE_NAMESPACE next to the
  type number, on IETF MoQT sessions.

### Fixed
- The box on the page during a replay has one line for a track with no known name, with its alias. Before, it showed the group
  number, with a new line for each group (#45).
- A replay waits for the player. Its clock stands still until the player asks for a recorded media track, then all of the recording
  plays at its recorded pace, however late the user starts the player. Before, the data went on with no player, and a player that
  started in the middle of a group got its frames all at once: it could stay frozen. For moq-lite and IETF MoQT (#46).
- A replay of IETF MoQT drafts 7 to 16 answers each request of the app when it comes, with the request ID of the app (#46).
- A recording keeps what the app asked for also when the session closes before **Stop recording**. Before, its replay could not
  match the requests of the player (#46).
- The panel follows the DevTools theme when it changes while DevTools is open. Before, it kept the old one (#33).
- SUBSCRIBE_NAMESPACE (0x50, drafts 18 to 23) is read: the `.moqtrace` export has its request ID and its namespace prefix (#18).
- The JSON tab of a message shows only the tree. Before, it also showed a piece of code and the same JSON as plain text.

### Changed
- Dev tools updated, with a security fix of `minimatch`. Nothing changes in the extension.

## [0.10.0] - 2026-12-03

### Added
- `pnpm docs:gif` makes the demo GIF of the README from the real panel and the local demo.

### Fixed
- Fetch streams (drafts 11 to 23) are cut into objects: the Monitor, a recording and the `.moqtrace` export now have their
  objects, with the track of their FETCH (#15).
- The Tracks view reads the catalog of IETF MoQT sessions: a JSON object on a track with `catalog` in its name, from a subgroup
  stream or a FETCH. The catalog parser also reads the `tracks` list shape (#16).
- A recording of an IETF MoQT session that starts while the session is open begins each track at the first new subgroup stream
  with a key frame. Before, it held media from the start of the session, then a hole, so a replay stalled (#17).
  The stream of an init segment (`ftyp`, `moov`), sent once when the session starts, is kept, so the player of a replay does
  not wait for it. So is the stream of a JSON catalog that comes before the answer that names its track.
- Key frames of CMAF fragments that start with a `styp` box are found.
- A replay of an IETF session with one control stream (drafts up to 16) answers the setup of the app. Before, the app
  waited for ever in its setup.
- IETF MoQT: frames that come before the SUBSCRIBE_OK of their track alias now count in the named track, in Tracks, the
  Monitor and the summary of a recording, not in a second `alias N` track. A track whose only object came first (an init
  segment) gets its name too.
- A track that no catalog names gets its kind from its frames (rare key frames: video; only key frames: audio), so the quick
  tests on video and audio work with players that ask for no catalog.
- A replay reaches sessions that an app opens in a worker: Play now also arms each instrumented worker, and a worker that
  starts later (#25). When the app opened one session in the page and one in a worker to the same server (a player in the
  page, a reader in a worker), the Record card holds both, and Play plays each part on its own side: before, both sessions
  got the same part, so the player waited for ever.

### Changed
- Dev tools updated, with the security fixes of `minimatch` and `cross-spawn` that they use. Nothing changes in the
  extension: it has no runtime dependency.
- A package loaded from `dist/` names its DevTools tab **Sluice LOCAL**, so it is easy to tell from the store install.
- Monitor and Tracks show in full, at the top, what runs now: open sessions and players that reported in the last 10 s. Each
  closed session goes down at once, as one line in **Earlier sessions** at the bottom, with their kind (live, replay, file, player) and when
  they opened and closed; a line opens to its full card. With nothing active, the newest line starts open.
- The README links to the Chrome Web Store and shows the state of CI.
- The README opens with a demo GIF and a short "Why Sluice", and has a table of what each part was tested with.

## [0.9.1] - 2026-11-12

### Changed
- **Save and apply** closes the open rule, so the list shows one line per rule. **Edit** opens it again.

## [0.9.0] - 2026-11-12

### Changed
- The toolbar popup is simpler: one main button with the next step (**Turn on**, **Turn off** or **Reload page**), one
  short line of state, and **More options** (workers, delete rules) closed until you need it. It opens by itself on a page
  that does not answer.

## [0.8.0] - 2026-11-12

### Added
- `pnpm package` packs `dist/` into `sluice-<version>.zip` for the Chrome Web Store, with no other tool (ADR-60). CI builds it
  on each run, and a version tag attaches it to a GitHub release.
- Store listing, permission reasons, store screenshots (1280×800), store icon and promo tile in `docs/store/`.
- Issue and pull request templates, and monthly dependency updates.

### Changed
- All screenshots of the docs are in the dark theme. A rule with an error has its screenshot made again with the others.
- The manifest names MoQ in its name and summary, and links to the repository.
- The demo, the docs and the comments no longer name an outside media library: the demo broadcast is `demo`.
- `CONTRIBUTING.md` says where things are and how a release works. The roadmap lists only what comes next.
- **Actions** left the top bar: **Run once now** on the quick tests **Rebuffer** and **Reconnect** (Rules > Simple) stalls or
  closes the newest open session once. The reset of one stream by hand is gone: the rule action **Reset the stream** does it on
  each stream that matches (ADR-41).

### Fixed
- A moq-lite replay follows a change of quality in the recording (2.avc3, then 1.avc3): the player gets the next quality on the
  subscription it has, so video goes on (ADR-59).
- The panel fits its window at any width and never scrolls sideways: the counters are cut when narrow, and long rows of Messages end with an ellipsis (Detail shows all).
- The filter, **Clear** and **Inject** are in a bar of the Messages view, so the toolbar never changes between views.
- **Start recording**, the replay state and **Stop playing** moved from the top bar to the top of the Record view. The top bar
  keeps the name and the **Session** picker; the Record tab shows a dot while it records, and **ready** or **playing** for a replay.
- Two quick clicks on quick tests no longer turn one back off for a moment.
- A moq-lite replay plays video when the player, made again, asks for another quality than the one recorded (for example
  `0.avc3` when the recording has `1.avc3`): it gets the recorded track of the same kind. A recording keeps the subscribe ID of
  each track for this (ADR-59).
- A moq-lite replay keeps the groups that come before the player asks for their track, and gives them when it asks: the first
  key frame of the video is no longer lost (ADR-59).
- The top bar no longer moves when the recording or the replay state changes: the state has its own place, and buttons keep
  their size.
- The box on the page during a replay is never cut: long lines wrap, and the CSS of the page cannot change it.
- A content script sync that fails while `dist/` is built again tries again quietly; it says "failed" only when all tries fail.
- A replay of a moq-lite player that starts on another quality plays video again: groups of a recorded track that the app did
  not ask for no longer reach it (ADR-59).
- Lists of selects open inside the panel, also near its edges (ADR-58).
- **Export .moqtrace** keeps the track of a stream whose first frame came in several chunks (a big key frame): video was
  missing from such files.
- **Delete** on a recording that waits or plays stops its replay. The top bar says **Replay ended: the app shows the last
  frame**, with a tip on what Stop playing does.

## [0.7.0] - 2026-11-11

### Added
- **Export .moqtrace** on each MoQ recording: a version-2 `.moqtrace` file with control messages, streams, objects with their
  payload, and the close, for other MoQ tools (ADR-57). **Open a .moqtrace** reads the track names of moq-lite in it, and the
  close code.
- **Delete** on each recording, and a clearer bar while the panel gets a recording from the page.
- Simple Rules: an **Active** line with **Turn all off**, quick tests in groups that show their controls when on, line icons.
- Tracks and Monitor say when the player left a track (another quality): **not received now** / **Not received**, with no failed
  check.
- **Simple Rules**: network profiles as cards, quick tests with a switch, a track picker and a slider, and a switch on each rule.
  The full editor is **Advanced** (ADR-55).

### Fixed
- A recording keeps the MoQ protocol that the page offered when the server chose none, so a replay of such a session matches
  moq-lite requests by track again.
- A replay no longer stops the video when the player subscribes again or asks for another quality: it gets the recorded track
  again (ADR-56).
- A recording no longer holds a session that plays a recording. The sessions of one recording show in one card.
- The catalog is a card of its own in Tracks, with its JSON, and is never "not received" or "Stalled".
- All selects, inputs and file buttons share one look in the panel and the popup, with the arrow of a select away from its border.
- A build no longer leaves `dist/` empty for some seconds: an unpacked Sluice could fail to register its scripts ("content
  script sync failed") and stop working on the sites. The service worker also tries the registration again.
- Templates use the real track names of the player, and a rule says when its track is not one that the player gets.

### Changed
- Docs: a one-page architecture, a short decision log, `CONTRIBUTING.md`, `SECURITY.md`, a privacy page, and test data
  licences in `THIRD_PARTY_NOTICES.md`. Internal notes are out of the tree (ADR-54).

## [0.6.0] - 2026-11-09

Player testing.

### Added
- **Timeline**: network, stall and close steps in time for each session, with an example (ADR-47).
- **Bandwidth cap** with a queue, in profiles and timeline steps, to test ABR (ADR-48).
- **Playback** in the Monitor: frames of WebCodecs decoders and `<video>`, decoder errors, freezes (ADR-49).
- **Lag** per track and **A/V** offset in the Monitor (ADR-50).
- **Save HTML report**: one file with charts, checks and events (ADR-51).

### Changed
- `moql` sessions are named, the UI says "key frame" everywhere, and a template that did nothing on live streams is replaced
  (ADR-52).

## [0.5.0] - 2026-11-08

A complete test and monitor tool for WebTransport and MoQ.

### Added
- moq-lite 3 to 6: groups and frames with track names, and rules on frames (ADR-30). Tracks view with catalog and key frames
  (ADR-31).
- **Monitor**: health of each track, bitrate chart, gaps, pauses, late and dropped key frames, events, a JSON report (ADR-42).
- **Checks** with pass or fail, readable in Playwright through `openSluicePanel` (ADR-44).
- **Actions**: stall, close or reset a session, by hand or as rule actions (ADR-41).
- What the app sends: in the list, with rules and hold (ADR-29).
- Record and replay that work on a real player: the start of the session, whole streams, hold at the end, Stop playing, a box on
  the page, answers matched to each request (ADR-33 to ADR-39, ADR-43). A recording shows what it holds (ADR-37).
- Track names for IETF MoQT drafts 7 to 23 (ADR-45). **Open a .moqtrace** file for analysis (ADR-46).
- Seed, network profiles, datagram order, scenario files and a Playwright example (ADR-25).
- A new look, rule templates, recipes and screenshots made from the panel (ADR-40). A top bar with a session picker (ADR-38).

## [0.4.0] - 2026-11-06

### Added
- MoQT draft detection, and rules on whole objects for drafts 7 to 23 (ADR-21, ADR-23, ADR-27).

## [0.3.0] - 2026-11-06

### Added
- **Hold**: a rule can stop a message until you forward, edit or drop it, with a timeout in the page (ADR-16).
- **Inject**: send the app a datagram or a new uni stream (ADR-17).
- **Record and replay** with no server (ADR-19).

## [0.2.0] - 2026-11-05

### Added
- Per-site opt-in with a toolbar popup and badge (ADR-8, ADR-13).
- DevTools panel: sessions, streams, messages with hex, text and JSON views, filter, keyboard.
- Rules form, saved for each site (ADR-11). Dedicated workers behind a switch (ADR-14).

## [0.1.0] - 2026-11-04

### Added
- Page runtime that patches `WebTransport`, with byte streams, a rule engine and backpressure (ADR-1, ADR-5, ADR-7).
- Local WebTransport test server and demo page (ADR-6). Unit and end-to-end tests.

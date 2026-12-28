# Monitor

**Monitor** shows, for each MoQ track, what the app got in the last two minutes and the problems it saw. **Run once
now** in Rules changes a live session on purpose: stall it or close it. Use the two together: act, then watch what the player
does.

![Monitor](../images/monitor.png)

## Playback

At the top, **Playback** shows what the player showed, next to what the network gave:

- for a player that decodes with WebCodecs (most MoQ players): the frames that its `VideoDecoder`
  and `AudioDecoder` give back each second, their codec and size, the decode queue, and decoder errors;
- for a player with a `<video>`: the frames it showed and dropped, and its `waiting`, `stalled`, `playing` and error events.

The state is **Playing**, **Frozen** (video frames came, then none for 2 s) or **Waiting**. For example, with a bandwidth cap
lower than the stream, video frames per second drop here while the track rows show the pauses of the network. Counts only:
no frame leaves the page. A page sends them once it has a WebTransport session and the panel is open.

## Monitor

Open the **Monitor** tab and start the player. The **Session** picker in the top bar chooses which sessions show: by default
the open ones. Each session has a card with one row for each track:

| Column | What it says |
|---|---|
| State | **OK**, **Problem** (a problem in the last 10 s), **Stalled** (no frame for longer than the pause limit, while the session is open), **Not received** (quiet for 10 s while other tracks come: the player left it, for example for another quality; no `receiving` check) or **Waiting** |
| Bitrate, last 60 s | A chart of the bytes per second that the app got |
| Now | Bitrate of the last full second |
| Frames/s | Frames per second, over the last 4 full seconds |
| Key every | Mean time between key frames (video) |
| Gaps | Times a group was skipped: the app got group 7, then group 10 |
| Pauses | Times no frame came for longer than the pause limit |
| Late keys | Times two key frames were further apart than the key frame limit |
| Lag | How much later than its best of the last 30 s the last frame came, from the timestamps in the frames. A lag that grows means the track falls behind live |
| Last frame | How long ago the last frame came |
| Checks | Pass (✓) or fail (✗) for each check below. Point at one to see what was seen |

### Checks

| Check | Passes when |
|---|---|
| `gaps` | No group was skipped |
| `pauses` | No pause longer than the pause limit |
| `key-frames` | No key frame was dropped by a rule, none came late, and the last one is not older than the key frame limit. Only for tracks with key frames |
| `receiving` | Frames still arrive. Only for an open session |

The session header shows **A/V**: the media time of the last video frame minus the one of the last audio frame, such as
`audio 56 ms ahead`. Above 1 s it is marked: the player has to buffer the one ahead. Lag and A/V need timestamps in the frames:
moq-lite tracks with a timescale, or the older frame container with a timestamp before each frame (video and audio).

**Events** lists each problem with its time and track, newest first, and also what Sluice did (a stall, a reset, a close) and
when the session closed. For example:

```
13:36:56  gap         0.aac   group 181254 missing
13:36:46  stall               Sluice stalled the session for 3.0 s
```

A key frame that a rule drops is an event too, so the track shows **Problem**. A gap is often what the relay does on purpose: a player that cannot keep up gets newer groups, and older ones are skipped.

**Reset checks** starts counts, checks and events from zero, for example after you change a rule. **Clear** in Messages does
it too.

### Connection

At the top of each session card, what the browser says about the connection (`WebTransport.getStats()`), once a second while the
panel is open:

| Number | What it says |
|---|---|
| RTT, with a chart of the last 60 s | Smoothed round-trip time |
| RTT min, RTT variation | The lowest round-trip time so far, and how much it changes |
| Packets lost | Packets that the browser sent and that were lost |
| Send rate | What the browser estimates it can **send** to the server. It is not the download rate: for that, see the bitrate of the tracks |
| Datagrams lost | Datagrams of the app that were lost on the way to the server |
| Datagrams dropped | Datagrams that came and were dropped, because the app did not read them in time |

Only the numbers that the browser gives show. **Chrome 159 has `getStats()` only behind a flag**: turn on
`chrome://flags/#enable-experimental-web-platform-features` and start Chrome again. It then gives no count of lost packets. With
no `getStats()`, the card says that the browser does not give the numbers. This part also shows for a session with no MoQ. Rules
do not change these numbers: a delay or a loss made by Sluice happens after the network. A replay has none.

### Subscriptions

On a live MoQ session, one row for each subscription, newest first:

| Column | What it says |
|---|---|
| Track | The track, with its namespace or broadcast. A mark says when the server asked for it, or when a side offered it (PUBLISH) |
| State | **Waiting** (no answer yet), **Accepted**, **Refused** or **Done** |
| Asked at | When the request went out |
| Answer after | Time from the request to the answer. It includes a delay that a rule adds to the request |
| Updates | How many times the subscription was changed (SUBSCRIBE_UPDATE or REQUEST_UPDATE) |
| Ended at, Details | When and how it ended: the code and the reason of an error, or who ended it |

It works for IETF MoQT drafts 7 to 23 and moq-lite 3 to 6. moq-lite has no error message, so a stream that the server resets
before an answer counts as **Refused**. moq-lite 5 and 6 have no accept message either: the answer is SUBSCRIBE_START, which
comes when the server knows the first group. The list keeps 256 subscriptions of each session; ended ones go first. **Clear** in
Messages removes the ended ones, and **Reset checks** changes nothing here.

### Limits you can set

At the top: **Warn when a track has no frame for** (default 1000 ms) and **when key frames are more than** (default 5 s; 0 turns
it off). The pause limit is never less than 4 times the usual time between frames of a track, so a catalog that changes rarely
is not a problem. The limits are kept in this browser.

### Earlier sessions

Each replay, each new connection and each opened file is a new session. So the view shows in full only what runs now: open
sessions and Playback cards that got a report in the last 10 s, at the top. A session goes down as soon as it closes: each
closed session is one line in **Earlier sessions**, at the bottom, newest first, with their kind (`live`, `replay`, `file` or `player`) and when they opened and closed,
for example `12:03:10 → 12:03:31, 21 s`. Click a line to see its full card. When nothing runs, the newest line starts open.
**Tracks** groups closed sessions in the same way. The HTML report still has all of them.

### Save HTML report

**Save HTML report** (at the top) gives one HTML file with Playback, each session with its connection, tracks, subscriptions, checks, lag, A/V, bitrate
charts and events. It has no script, no outside resource and no payloads, and the URLs have no query, so you can attach it to a
ticket and anyone can open it.

![HTML report](../images/html-report.png)

### Save report

**Save report** gives a JSON file with the limits, `pass` (true when every check passed), each track with its checks, its
bitrate and frames per second over the last 10 s and its counts by second, and the events. It has no payloads, so
you can attach it to a bug report. The URL in it has no query.

## Stall or close once, by hand

In **Rules** > **Simple**, the quick tests **Rebuffer** and **Reconnect** have **Run once now**. It acts once on the newest open
session that the **Session** picker shows, and leaves the quick test off. The switch of a quick test runs it again and again.

![Run once now](../images/actions.png)

| Run once now on | What the app sees | Does the server see it? |
|---|---|---|
| **Rebuffer** (the seconds of its slider, 3 s first) | Nothing more of this session for that time. Then everything that came comes, in order. Like a network that stops, then catches up. | No |
| **Reconnect** | The session closes (code 0), as after `WebTransport.close()`: `closed` resolves, and streams end. | Yes: a real close |

Each action shows in **Events** of the Monitor. To reset streams, use the rule action **Reset the stream**: it works on each
stream that matches (a track, a group), which a MoQ player opens and ends many times a second.

What to look for after an action:

- **Stall**: does the player show a spinner, keep playing from its buffer, then catch up or jump to live? With a large buffer,
  a short stall shows nothing.
- **Close session**: does the player reconnect, and how soon? The Monitor then shows the new session. The closed one is in the
  **Session** picker.

## The same from a rule, every time

The full editor (**Advanced**) has these actions with any value, and **Reset the stream**, so a test can run by itself and in CI. See [rules.md](rules.md#actions) and the recipes
[Rebuffer at key frames](recipes.md#10-make-the-player-rebuffer) and [Reconnect](recipes.md#11-test-reconnect).

## Checks in CI

The Playwright helper `openSluicePanel` opens the panel next to your page and reads the same report:

```ts
const sluice = await openSluicePanel(context, worker, page);
await startPlayer(page);
await page.waitForTimeout(5000);
const [report] = await sluice.report();
expect(report.pass).toBe(true);
```

See [`examples/playwright/checks.spec.ts`](../../examples/playwright/checks.spec.ts): with no rules the video track passes, and with
the scenario that drops key frames the `key-frames` check fails.

## Limits

- Subscriptions that started before the panel opened have no row, and an opened `.moqtrace` file has none. The answers of the
  server show only if the app reads that stream. When messages were lost under heavy load, a row can stay in an old state.
- The Monitor counts what reaches the panel. Under heavy load that is a sample (at most 500 messages per second for each frame),
  and the status bar says how many messages were not shown.
- Times are when the network delivered a frame to Sluice, before rules. A stall or a delay of Sluice does not show as a pause.
- IETF drafts show a track by its name once its SUBSCRIBE went by (and SUBSCRIBE_OK, from draft 12). Before that, and for a track the server publishes on its own, they show `alias N`.
- A stall holds bytes in the page. A session stops reading from the network past `maxDelayedBytes` (8 MiB by default), and
  the server then slows down, as with a real slow network.

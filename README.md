# GeoFS Black Box

A flight recorder addon for [GeoFS](https://www.geo-fs.com/), by prof-fiddlesticks.

Companion to [GeoFS Alarm](https://github.com/prof-fiddlesticks/GeoFS-Alarm):
the Alarm warns you while you fly, the Black Box remembers the flight so you
can debrief after you land. Real flight recorders are painted bright orange
so they can be found, so this panel is orange too.

## What it does

- **Auto-records** your flight. Recording starts on the takeoff roll (or when
  you spawn airborne) and stops after you land and slow down. You can also
  start and stop it yourself.
- **Live panel**: flight phase (Taxi Out, Takeoff Roll, Climb, Cruise,
  Descent, Approach, Rollout...), recording time, IAS, ground speed,
  altitude, AGL, vertical speed, heading. Drag it anywhere, minimize it,
  hide it with Alt+B.
- **Event timeline**: liftoff, touchdown, bounced landing, stall, bank
  angle, sink rate, overspeed (against the aircraft's own VNO), gear and
  flap changes, autopilot on/off, go-around, and teleport/respawn detection.
- **Landing grade**: Butter, Smooth, Firm, Hard, or Very hard, from your
  touchdown vertical speed, with IAS and G at touchdown.
- **Debrief**: flight time, distance in nautical miles, max altitude, max
  IAS and Mach, G range, landing grade, and a score out of 100 with a letter
  grade (S/A/B/C/D). The score is for fun, it is not an official judgement.
- **Graph**: altitude and IAS over the whole flight, with event ticks and a
  scrubber you can drag to replay the numbers second by second.
- **Export**: CSV (open it in Excel or Google Sheets and make your own
  graphs), JSON (summary, events, and every sample), or copy a short debrief
  to paste into Discord.
- **Saved flights**: your last 10 finished flights are kept in your browser
  (localStorage) and can be reloaded into the panel. Nothing is uploaded
  anywhere, there is no server and no account.

## Install

### Option 1: Tampermonkey (recommended)

1. Install the [Tampermonkey](https://www.tampermonkey.net/) extension.
2. Open `userscript.js` in this repo, click **Raw**, and copy everything.
3. In Tampermonkey, click **+** (Create a new script), delete the template,
   paste, and save with Ctrl+S.
4. Open GeoFS and fly. The orange panel appears at the bottom left.

### Option 2: Browser console (no install, one session)

1. Open GeoFS, press F12, and go to the **Console** tab.
2. Paste the whole of `userscript.js` and press Enter.
3. Refreshing the page removes it, paste again next time.

Only ever paste code into your console that you have read and trust. That
goes for this addon too, the whole thing is one readable file on purpose.

## Keys

- **Alt+B**: show/hide the panel
- **Alt+R**: start/stop recording

## Settings in the panel

- **Auto-record** on/off
- **Sample rate**: 2, 4 (default), or 10 samples per second. Higher is
  smoother on the graph, lower makes smaller export files.

## How it works (for addon makers)

A GeoFS addon is just JavaScript running on the GeoFS page, usually through
Tampermonkey or the console. GeoFS keeps the live flight state in
`geofs.animation.values` (the same values it uses to animate the aircraft),
and the aircraft itself in `geofs.aircraft.instance`.

This addon, every 250 ms:

1. Reads one sample: `kias`, `groundSpeedKnt`, `altitude`, `haglFeet`,
   `verticalSpeed`, `heading360`, `aroll`, `atilt`, `throttle`,
   `gearPosition`, `flapsPosition`, `groundContact`, `loadFactor`, `mach`,
   `VNO`, plus `aircraft.instance.llaLocation` for latitude/longitude and
   `aircraft.instance.stalling`.
2. Compares it with the previous sample. A change from ground to air is a
   liftoff, air to ground is a touchdown, and so on. Flags make sure a
   10-second stall is one event, not forty.
3. Adds the distance flown since the last sample (haversine formula), and
   ignores huge jumps, which are teleports, not flying.
4. Redraws the panel and graph.

Every value is read defensively with fallbacks, so if a future GeoFS version
renames one field, the recorder keeps working with the rest.

Console API for tinkerers: `window.GeoFSBlackBox` with `start()`, `stop()`,
`togglePanel()`, `getSummary()`, `getState()`, `exportCsv()`, `exportJson()`.

## Known limits

- The score and landing grades are simple rules of thumb, not real airline
  standards. A "Butter" in a Cessna and a "Butter" in a 737 are graded the
  same way here.
- Distance needs latitude/longitude; if GeoFS ever stops exposing it, the
  rest still works and distance stays at 0.
- Saved flights live in one browser on one computer. Clearing site data
  deletes them, export anything you want to keep.

## Roadmap ideas

- Touchdown point on a mini map
- Compare two saved flights side by side
- Shareable debrief image
- Works with GeoFS Alarm: alarm events marked on the Black Box timeline

## License

MIT. Fly safe, land smooth.

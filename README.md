# GeoFS-BlackBox

A flight recorder addon for GeoFS. It records your flight and tells you how it went after you land.

Made to go with [GeoFS Alarm](https://github.com/prof-fiddlesticks/GeoFS-Alarm). The alarm warns you while you fly, this one remembers the flight.

Current Version: 1.0.0

## What it does

- Starts recording on the takeoff roll and stops after you land and slow down
- Shows your phase, speed, altitude, AGL, vertical speed and heading
- Marks events like liftoff, touchdown, stall, bank angle, gear and flaps
- Grades your landing (Butter, Smooth, Firm, Hard, Very hard)
- Gives you a score out of 100 and a graph of the flight
- You can export the flight as CSV or JSON, or copy the debrief
- Saves your last 10 flights in your browser

The score is just for fun, it is not official or anything.

## Install

Tampermonkey (recommended):

1. Install Tampermonkey
2. Open `userscript.js`, click Raw and copy everything
3. Make a new script in Tampermonkey, paste it in and save
4. Open GeoFS and fly

Or paste `userscript.js` into the browser console on GeoFS. That only works until you refresh.

Only paste code into your console if you trust it.

## Keys

- Alt+B: hide/show the panel
- Alt+R: start/stop recording

Found a bug? Open an issue and tell me what plane you were flying and what happened.

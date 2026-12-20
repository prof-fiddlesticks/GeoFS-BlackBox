// ==UserScript==
// @name         GeoFS Black Box
// @namespace    https://github.com/prof-fiddlesticks/GeoFS-BlackBox
// @version      1.0.0
// @description  Flight recorder for GeoFS: auto-records your flight, marks events like stalls and touchdowns, then gives you a debrief with a graph, landing grade, score, and CSV/JSON export.
// @author       prof-fiddlesticks
// @match        https://www.geo-fs.com/geofs.php*
// @match        https://*.geo-fs.com/geofs.php*
// @icon         https://www.geo-fs.com/images/icons/favicon.ico
// @grant        none
// @run-at       document-idle
// @license      MIT
// ==/UserScript==

/*
  GeoFS Black Box, by prof-fiddlesticks
  -------------------------------------
  Companion addon to GeoFS Alarm. The Alarm warns you while you fly.
  The Black Box remembers the flight so you can debrief after you land.

  Install: Tampermonkey (recommended, loads every flight) or paste this
  whole file into the browser console on geo-fs.com (one session only).

  Keys: Alt+B show/hide panel, Alt+R start/stop recording.

  How it works, in one breath: every 250 ms it reads the same values
  GeoFS itself uses for animation (geofs.animation.values), saves a
  sample, compares it with the previous sample to spot events
  (liftoff, touchdown, stall, gear change...), and draws the result.
  No server, no account, nothing leaves your browser. Finished flights
  are kept in localStorage on your own computer.
*/

(function () {
  'use strict';

  /* ---------------------------------------------------------------
     1. Small pure helpers (no GeoFS, no DOM). These are exported at
        the bottom when run under Node, so they can be unit tested.
     --------------------------------------------------------------- */

  function num(value, fallback) {
    var n = Number(value);
    return Number.isFinite(n) ? n : (fallback === undefined ? 0 : fallback);
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function fmtInt(value) {
    return Math.round(num(value)).toLocaleString('en-US');
  }

  function fmtTime(totalSeconds) {
    var s = Math.max(0, Math.floor(num(totalSeconds)));
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var sec = s % 60;
    function pad(x) { return (x < 10 ? '0' : '') + x; }
    return h > 0 ? h + ':' + pad(m) + ':' + pad(sec) : m + ':' + pad(sec);
  }

  // Great-circle distance in nautical miles.
  function haversineNm(lat1, lon1, lat2, lon2) {
    var R = 3440.065; // Earth radius in nautical miles
    var toRad = Math.PI / 180;
    var dLat = (lat2 - lat1) * toRad;
    var dLon = (lon2 - lon1) * toRad;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) *
      Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  // Grade a touchdown by vertical speed in feet per minute.
  // Negative means descending, so -60 is a very gentle arrival.
  function landingGrade(vsFpm) {
    var vs = num(vsFpm);
    if (vs > -60) return 'Butter';
    if (vs > -180) return 'Smooth';
    if (vs > -350) return 'Firm';
    if (vs > -600) return 'Hard';
    return 'Very hard';
  }

  // Guess the flight phase from one sample. ctx carries memory:
  // hasFlown (has been airborne) and hasLanded (touched down since).
  function phaseFor(s, ctx) {
    ctx = ctx || {};
    if (s.onGround) {
      if (s.gs < 3) return 'Parked';
      if (ctx.hasLanded && s.gs >= 40) return 'Rollout';
      if (s.gs >= 40) return 'Takeoff Roll';
      return ctx.hasLanded ? 'Taxi In' : 'Taxi Out';
    }
    if (s.agl < 1500 && s.vs > 300) return 'Initial Climb';
    if (s.agl < 2000 && s.vs < -100) return 'Approach';
    if (s.vs > 500) return 'Climb';
    if (s.vs < -500) return 'Descent';
    return 'Cruise';
  }

  // A fun score out of 100, not an official judgement. Deductions are
  // capped per category so one bad minute cannot zero a long flight.
  function scoreFlight(events) {
    var counts = {};
    var worstTouchdown = null;
    var order = ['Butter', 'Smooth', 'Firm', 'Hard', 'Very hard'];
    (events || []).forEach(function (e) {
      counts[e.type] = (counts[e.type] || 0) + 1;
      if (e.type === 'touchdown' && e.grade) {
        if (worstTouchdown === null ||
            order.indexOf(e.grade) > order.indexOf(worstTouchdown)) {
          worstTouchdown = e.grade;
        }
      }
    });
    var score = 100;
    score -= Math.min(20, (counts.stall || 0) * 4);
    score -= Math.min(12, (counts.bank || 0) * 3);
    score -= Math.min(15, (counts.sink || 0) * 5);
    score -= Math.min(15, (counts.overspeed || 0) * 5);
    score -= Math.min(12, (counts.bounce || 0) * 6);
    var touchdownCost = { Butter: 0, Smooth: 1, Firm: 3, Hard: 8, 'Very hard': 15 };
    if (worstTouchdown) score -= touchdownCost[worstTouchdown] || 0;
    score = clamp(Math.round(score), 0, 100);
    var letter = score >= 95 ? 'S' : score >= 85 ? 'A' :
      score >= 70 ? 'B' : score >= 55 ? 'C' : 'D';
    return { score: score, letter: letter };
  }

  // Node test hook. In the browser `document` exists, so this is skipped.
  if (typeof document === 'undefined') {
    if (typeof module !== 'undefined' && module.exports) {
      module.exports = {
        haversineNm: haversineNm,
        landingGrade: landingGrade,
        phaseFor: phaseFor,
        scoreFlight: scoreFlight,
        fmtTime: fmtTime
      };
    }
    return;
  }

  /* ---------------------------------------------------------------
     2. Setup. In Tampermonkey the page's own objects live on
        unsafeWindow; in the console they are just window.
     --------------------------------------------------------------- */

  var root = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  if (root.__geofsBlackBoxLoaded) {
    if (root.GeoFSBlackBox) root.GeoFSBlackBox.togglePanel();
    return;
  }
  root.__geofsBlackBoxLoaded = true;

  var VERSION = '1.0.0';
  var STORE_KEY = 'geofsBlackBox.flights.v1';
  var SETTINGS_KEY = 'geofsBlackBox.settings.v1';
  var MAX_SAVED_FLIGHTS = 10;
  var MAX_STORED_SAMPLES = 2000;

  var settings = { autoRecord: true, sampleMs: 250 };
  try {
    var savedSettings = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
    if (savedSettings) {
      settings.autoRecord = savedSettings.autoRecord !== false;
      if ([100, 250, 500].indexOf(savedSettings.sampleMs) >= 0) {
        settings.sampleMs = savedSettings.sampleMs;
      }
    }
  } catch (err) { /* private mode etc: defaults are fine */ }

  function saveSettings() {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); }
    catch (err) { /* ignore */ }
  }

  // Everything about the current (or loaded) flight lives here.
  var S = {
    recording: false,
    viewingHistory: false,
    aircraft: 'Unknown aircraft',
    startedAt: null,
    samples: [],
    events: [],
    distanceNm: 0,
    prev: null,
    hasFlown: false,
    hasLanded: false,
    airborneSince: null,
    lastTouchdownAt: null,
    slowSince: null,
    autoConditionWas: false,
    followScrub: true,
    flags: {}
  };

  function resetFlight() {
    S.samples = [];
    S.events = [];
    S.distanceNm = 0;
    S.prev = null;
    S.hasFlown = false;
    S.hasLanded = false;
    S.airborneSince = null;
    S.lastTouchdownAt = null;
    S.slowSince = null;
    S.followScrub = true;
    S.flags = {
      stall: false, bank: false, sink: false, overspeed: false,
      gearUp: null, flapState: null, ap: null, goAroundArmed: false
    };
  }
  resetFlight();

  /* ---------------------------------------------------------------
     3. Reading GeoFS. Every field is read defensively: if a future
        GeoFS version renames one value, the recorder keeps working
        with the rest instead of crashing.
     --------------------------------------------------------------- */

  function getGeoFS() {
    var g = root.geofs;
    if (!g || !g.animation || !g.animation.values) return null;
    if (!g.aircraft || !g.aircraft.instance) return null;
    return g;
  }

  function readSample(g) {
    var v = g.animation.values;
    var inst = g.aircraft.instance;
    var lla = inst.llaLocation || inst.lastLlaLocation || [];
    var altitude = num(v.altitude);
    var agl = Number.isFinite(Number(v.haglFeet))
      ? num(v.haglFeet)
      : altitude - num(v.groundElevationFeet);
    var gForce = Number.isFinite(Number(v.loadFactor))
      ? num(v.loadFactor, 1)
      : (Number.isFinite(Number(v.accZ)) ? num(v.accZ) / 9.80665 : 1);

    return {
      epoch: Date.now(),
      t: 0, // seconds since recording start, filled in by tick()
      lat: Number.isFinite(Number(lla[0])) ? Number(lla[0]) : null,
      lon: Number.isFinite(Number(lla[1])) ? Number(lla[1]) : null,
      altitude: altitude,
      agl: agl,
      ias: num(v.kias),
      gs: Number.isFinite(Number(v.groundSpeedKnt))
        ? num(v.groundSpeedKnt) : num(v.groundSpeed),
      mach: num(v.mach),
      vs: num(v.verticalSpeed),
      heading: num(v.heading360),
      pitch: num(v.atilt),
      roll: num(v.aroll),
      throttle: num(v.throttle),
      gear: Number.isFinite(Number(v.gearPosition)) ? num(v.gearPosition) : null,
      flaps: Number.isFinite(Number(v.flapsPosition)) ? num(v.flapsPosition) : null,
      onGround: !!v.groundContact,
      stalling: !!(inst.stalling || v.stalling),
      ap: !!(g.autopilot && g.autopilot.on),
      g: gForce,
      vno: num(v.VNO),
      phase: ''
    };
  }

  function aircraftName(g) {
    try {
      var name = g.aircraft.instance.aircraftRecord.name;
      return name ? String(name).trim() : 'Unknown aircraft';
    } catch (err) {
      return 'Unknown aircraft';
    }
  }

  /* ---------------------------------------------------------------
     4. Events: compare each sample with the previous one and mark
        the moments a pilot would want to see in a debrief.
     --------------------------------------------------------------- */

  function addEvent(type, label, detail, severity, extra) {
    var e = {
      type: type,
      label: label,
      detail: detail || '',
      severity: severity || 'info',
      t: S.samples.length ? S.samples[S.samples.length - 1].t : 0
    };
    if (extra) {
      Object.keys(extra).forEach(function (k) { e[k] = extra[k]; });
    }
    S.events.push(e);
    renderEvents();
    return e;
  }

  function detectEvents(s) {
    var p = S.prev;
    if (!p) {
      // First sample of the flight: learn the starting state quietly,
      // so we do not announce "gear down" just for starting to record.
      S.flags.gearUp = s.gear === null ? null : s.gear > 0.5;
      S.flags.flapState = flapStateOf(s);
      S.flags.ap = s.ap;
      if (!s.onGround) {
        S.hasFlown = true;
        S.airborneSince = s.epoch;
      }
      return;
    }

    // Liftoff and touchdown.
    if (p.onGround && !s.onGround) {
      S.hasFlown = true;
      S.airborneSince = s.epoch;
      if (S.lastTouchdownAt && s.epoch - S.lastTouchdownAt < 6000) {
        addEvent('bounce', 'Bounced landing',
          'Back in the air ' +
            ((s.epoch - S.lastTouchdownAt) / 1000).toFixed(1) +
            's after touchdown', 'warn');
      } else {
        addEvent('liftoff', 'Liftoff', fmtInt(s.ias) + ' kt IAS', 'good');
      }
    }
    if (!p.onGround && s.onGround) {
      var airborneFor = S.airborneSince
        ? (s.epoch - S.airborneSince) / 1000 : 0;
      if (airborneFor > 3) {
        // The last airborne sample holds the real touchdown sink rate.
        var grade = landingGrade(p.vs);
        S.hasLanded = true;
        S.lastTouchdownAt = s.epoch;
        S.flags.goAroundArmed = false;
        addEvent('touchdown', 'Touchdown: ' + grade,
          fmtInt(p.vs) + ' fpm, ' + fmtInt(p.ias) + ' kt IAS, ' +
            p.g.toFixed(2) + ' G',
          grade === 'Butter' || grade === 'Smooth' ? 'good' :
            grade === 'Firm' ? 'info' : 'bad',
          { grade: grade, vs: Math.round(p.vs), ias: Math.round(p.ias) });
      }
      S.airborneSince = null;
    }

    // Stall, bank, sink rate, overspeed: edge-triggered with a flag,
    // so a 10 second stall is one event, not forty.
    edge('stall', s.stalling && !s.onGround, function () {
      addEvent('stall', 'Stall warning', fmtInt(s.ias) + ' kt IAS', 'bad');
    });
    edge('bank', !s.onGround && Math.abs(s.roll) > 45, function () {
      addEvent('bank', 'Bank angle', fmtInt(Math.abs(s.roll)) + ' degrees', 'warn');
    });
    edge('sink', !s.onGround && s.agl < 2500 && s.vs < -3000, function () {
      addEvent('sink', 'Sink rate', fmtInt(s.vs) + ' fpm at ' +
        fmtInt(s.agl) + ' ft AGL', 'bad');
    });
    edge('overspeed', s.vno > 0 && s.ias > s.vno, function () {
      addEvent('overspeed', 'Overspeed',
        fmtInt(s.ias) + ' kt IAS, VNO ' + fmtInt(s.vno) + ' kt', 'bad');
    });

    // Gear, flaps, autopilot changes.
    if (s.gear !== null) {
      var gearUp = s.gear > 0.5;
      if (S.flags.gearUp !== null && gearUp !== S.flags.gearUp) {
        addEvent('gear', gearUp ? 'Gear up' : 'Gear down',
          fmtInt(s.agl) + ' ft AGL', 'info');
      }
      S.flags.gearUp = gearUp;
    }
    var flapState = flapStateOf(s);
    if (flapState !== null && S.flags.flapState !== null &&
        flapState !== S.flags.flapState) {
      var names = ['Flaps up', 'Flaps partial', 'Flaps full'];
      addEvent('flaps', names[flapState],
        Math.round(s.flaps * 100) + '%', 'info');
    }
    if (flapState !== null) S.flags.flapState = flapState;

    if (S.flags.ap !== null && s.ap !== S.flags.ap) {
      addEvent('ap', s.ap ? 'Autopilot on' : 'Autopilot off', '', 'info');
    }
    S.flags.ap = s.ap;

    // Go-around: low on approach, then climbing hard with power on.
    if (!s.onGround && s.agl < 1200 && s.vs < -100) {
      S.flags.goAroundArmed = true;
    }
    if (S.flags.goAroundArmed && !s.onGround &&
        s.vs > 600 && s.throttle > 0.65) {
      S.flags.goAroundArmed = false;
      addEvent('goaround', 'Go-around', 'Good decision', 'good');
    }
  }

  function edge(flag, condition, onStart) {
    if (condition && !S.flags[flag]) onStart();
    S.flags[flag] = !!condition;
  }

  function flapStateOf(s) {
    if (s.flaps === null) return null;
    if (s.flaps < 0.05) return 0;
    if (s.flaps < 0.85) return 1;
    return 2;
  }

  /* ---------------------------------------------------------------
     5. Recording control: manual, plus auto start on the takeoff
        roll (or spawning airborne) and auto stop after landing.
     --------------------------------------------------------------- */

  function startRecording(reason, g) {
    resetFlight();
    S.recording = true;
    S.viewingHistory = false;
    S.startedAt = Date.now();
    S.aircraft = g ? aircraftName(g) : 'Unknown aircraft';
    addEvent('start', 'Recording started',
      S.aircraft + (reason ? ' (' + reason + ')' : ''), 'info');
    updateButtons();
    renderDebrief();
  }

  function stopRecording(reason) {
    if (!S.recording) return;
    S.recording = false;
    addEvent('stop', 'Recording stopped', reason || '', 'info');
    saveFlightToHistory();
    updateButtons();
    renderDebrief();
    renderHistoryOptions();
  }

  function tick() {
    var g = getGeoFS();
    if (!g) {
      setStatus('Waiting for GeoFS...');
      return;
    }
    var s = readSample(g);
    s.phase = phaseFor(s, S);
    renderLive(s);

    // Auto-record triggers on the rising edge only, so pressing Stop
    // mid-flight does not instantly restart the recording.
    var autoCondition = settings.autoRecord &&
      ((s.onGround && s.gs > 40) || (!s.onGround && s.agl > 50));
    if (!S.recording && autoCondition && !S.autoConditionWas) {
      startRecording(s.onGround ? 'takeoff roll' : 'airborne', g);
    }
    S.autoConditionWas = autoCondition;

    if (!S.recording) return;

    s.t = (s.epoch - S.startedAt) / 1000;

    // Distance: add up small hops. A huge hop is a teleport or
    // respawn, not flying, so it is marked and not counted.
    var p = S.prev;
    if (p && p.lat !== null && s.lat !== null) {
      var hop = haversineNm(p.lat, p.lon, s.lat, s.lon);
      if (hop > 5) {
        addEvent('teleport', 'Teleport / respawn detected',
          fmtInt(hop) + ' nm jump, not counted in distance', 'warn');
      } else {
        S.distanceNm += hop;
      }
    }

    S.samples.push(s);
    detectEvents(s);
    S.prev = s;

    // Auto stop: landed, slowed down, stayed slow for 5 seconds.
    if (S.hasLanded && s.onGround && s.gs < 15) {
      if (!S.slowSince) S.slowSince = s.epoch;
      if (s.epoch - S.slowSince > 5000) {
        stopRecording('landed and slowed down');
        return;
      }
    } else {
      S.slowSince = null;
    }

    syncScrubber();
    drawGraph();
  }

  /* ---------------------------------------------------------------
     6. Summary, debrief text, export.
     --------------------------------------------------------------- */

  function summarize() {
    var samples = S.samples;
    var duration = samples.length
      ? samples[samples.length - 1].t : 0;
    var maxAlt = 0, maxIas = 0, maxMach = 0, maxG = 0, minG = 99;
    samples.forEach(function (s) {
      if (s.altitude > maxAlt) maxAlt = s.altitude;
      if (s.ias > maxIas) maxIas = s.ias;
      if (s.mach > maxMach) maxMach = s.mach;
      if (s.g > maxG) maxG = s.g;
      if (s.g < minG) minG = s.g;
    });
    var touchdowns = S.events.filter(function (e) {
      return e.type === 'touchdown';
    });
    var scored = scoreFlight(S.events);
    return {
      aircraft: S.aircraft,
      durationSec: Math.round(duration),
      distanceNm: Math.round(S.distanceNm * 10) / 10,
      maxAltitudeFt: Math.round(maxAlt),
      maxIasKt: Math.round(maxIas),
      maxMach: Math.round(maxMach * 100) / 100,
      maxG: Math.round(maxG * 100) / 100,
      minG: samples.length ? Math.round(minG * 100) / 100 : 1,
      touchdowns: touchdowns.map(function (e) {
        return { grade: e.grade, vsFpm: e.vs, iasKt: e.ias, atSec: Math.round(e.t) };
      }),
      score: scored.score,
      scoreLetter: scored.letter,
      eventCount: S.events.length
    };
  }

  function summaryText() {
    var sum = summarize();
    var lines = [
      'GeoFS Black Box debrief',
      'Aircraft: ' + sum.aircraft,
      'Flight time: ' + fmtTime(sum.durationSec) +
        ' | Distance: ' + sum.distanceNm + ' nm',
      'Max altitude: ' + fmtInt(sum.maxAltitudeFt) + ' ft' +
        ' | Max IAS: ' + sum.maxIasKt + ' kt' +
        (sum.maxMach >= 0.5 ? ' | Max Mach: ' + sum.maxMach : ''),
      'G range: ' + sum.minG + ' to ' + sum.maxG
    ];
    if (sum.touchdowns.length) {
      var td = sum.touchdowns[sum.touchdowns.length - 1];
      lines.push('Landing: ' + td.grade + ' (' + td.vsFpm +
        ' fpm, ' + td.iasKt + ' kt)');
    }
    lines.push('Score: ' + sum.score + '/100 (' + sum.scoreLetter + ')');
    return lines.join('\n');
  }

  function download(filename, text, mime) {
    var blob = new Blob([text], { type: mime });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
  }

  function exportCsv() {
    if (!S.samples.length) return;
    var header = 't_sec,lat,lon,altitude_ft,agl_ft,ias_kt,gs_kt,mach,' +
      'vs_fpm,heading_deg,pitch_deg,roll_deg,throttle,gear,flaps,' +
      'on_ground,stalling,autopilot,g,phase';
    var rows = S.samples.map(function (s) {
      return [
        s.t.toFixed(2),
        s.lat === null ? '' : s.lat.toFixed(6),
        s.lon === null ? '' : s.lon.toFixed(6),
        Math.round(s.altitude), Math.round(s.agl),
        Math.round(s.ias), Math.round(s.gs), s.mach.toFixed(3),
        Math.round(s.vs), Math.round(s.heading),
        s.pitch.toFixed(1), s.roll.toFixed(1), s.throttle.toFixed(2),
        s.gear === null ? '' : s.gear.toFixed(2),
        s.flaps === null ? '' : s.flaps.toFixed(2),
        s.onGround ? 1 : 0, s.stalling ? 1 : 0, s.ap ? 1 : 0,
        s.g.toFixed(2), s.phase
      ].join(',');
    });
    download('geofs-blackbox-' + Date.now() + '.csv',
      header + '\n' + rows.join('\n'), 'text/csv');
  }

  function exportJson() {
    if (!S.samples.length) return;
    download('geofs-blackbox-' + Date.now() + '.json', JSON.stringify({
      addon: 'GeoFS Black Box',
      version: VERSION,
      summary: summarize(),
      events: S.events,
      samples: S.samples
    }, null, 2), 'application/json');
  }

  function copySummary() {
    var text = summaryText();
    function done() { setStatus('Debrief copied. Paste it anywhere.'); }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () {
        fallbackCopy(text); done();
      });
    } else {
      fallbackCopy(text); done();
    }
  }

  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (err) { /* ignore */ }
    ta.remove();
  }

  /* ---------------------------------------------------------------
     7. Saved flights in localStorage (this browser only).
     --------------------------------------------------------------- */

  function loadHistory() {
    try {
      var parsed = JSON.parse(localStorage.getItem(STORE_KEY) || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch (err) {
      return [];
    }
  }

  function saveFlightToHistory() {
    if (S.samples.length < 8) return; // too short to be a flight
    // Thin the samples out so 10 flights fit comfortably in storage.
    var stride = Math.max(1, Math.ceil(S.samples.length / MAX_STORED_SAMPLES));
    var storedSamples = S.samples.filter(function (_, i) {
      return i % stride === 0;
    });
    var flight = {
      id: Date.now(),
      date: new Date().toISOString(),
      aircraft: S.aircraft,
      distanceNm: S.distanceNm,
      summary: summarize(),
      events: S.events,
      samples: storedSamples
    };
    var history = loadHistory();
    history.unshift(flight);
    history = history.slice(0, MAX_SAVED_FLIGHTS);
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(history));
    } catch (err) {
      // Storage full: keep summaries and events, drop sample data.
      try {
        history.forEach(function (f) { f.samples = []; });
        localStorage.setItem(STORE_KEY, JSON.stringify(history));
      } catch (err2) { /* give up quietly, flight is still on screen */ }
    }
  }

  function loadFlightFromHistory(id) {
    var flight = loadHistory().filter(function (f) {
      return String(f.id) === String(id);
    })[0];
    if (!flight) return;
    if (S.recording) stopRecording('loaded a saved flight');
    resetFlight();
    S.viewingHistory = true;
    S.aircraft = flight.aircraft || 'Unknown aircraft';
    S.distanceNm = num(flight.distanceNm);
    S.samples = flight.samples || [];
    S.events = flight.events || [];
    S.prev = S.samples.length ? S.samples[S.samples.length - 1] : null;
    renderEvents();
    renderDebrief();
    syncScrubber(true);
    drawGraph();
    setStatus('Loaded saved flight: ' + S.aircraft);
  }

  /* ---------------------------------------------------------------
     8. The panel. Bright orange, like a real flight recorder.
        All class names start with gbb- so GeoFS styles cannot
        clash with ours, and ours cannot clash with GeoFS.
     --------------------------------------------------------------- */

  var ui = {};

  function buildPanel() {
    var style = document.createElement('style');
    style.textContent = [
      '.gbb-panel{position:fixed;left:16px;bottom:16px;width:344px;max-width:calc(100vw - 32px);',
      'background:rgba(18,18,22,.94);color:#f2f2f2;border:2px solid #ff7a00;border-radius:12px;',
      'font-family:Roboto,Helvetica,Arial,sans-serif;font-size:13px;z-index:99999;',
      'box-shadow:0 8px 30px rgba(0,0,0,.55);overflow:hidden}',
      '.gbb-head{display:flex;align-items:center;gap:8px;padding:9px 12px;cursor:move;',
      'background:linear-gradient(90deg,#ff7a00,#ff9a2e);color:#161616;font-weight:700}',
      '.gbb-dot{width:10px;height:10px;border-radius:50%;background:#555;flex:none}',
      '.gbb-dot.gbb-rec{background:#d40000;animation:gbb-pulse 1.2s infinite}',
      '@keyframes gbb-pulse{0%,100%{opacity:1}50%{opacity:.25}}',
      '.gbb-title{flex:1;letter-spacing:.4px}',
      '.gbb-icon{background:rgba(0,0,0,.18);border:none;border-radius:6px;color:#161616;',
      'font-weight:700;cursor:pointer;padding:2px 8px}',
      '.gbb-body{padding:10px 12px 12px;max-height:72vh;overflow-y:auto}',
      '.gbb-status{color:#ffb066;min-height:16px;margin-bottom:6px}',
      '.gbb-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin-bottom:8px}',
      '.gbb-cell{background:rgba(255,255,255,.07);border-radius:8px;padding:5px 7px}',
      '.gbb-cell b{display:block;font-size:15px}',
      '.gbb-cell span{font-size:10px;text-transform:uppercase;color:#aaa;letter-spacing:.6px}',
      '.gbb-row{display:flex;gap:6px;flex-wrap:wrap;margin:8px 0}',
      '.gbb-btn{background:#2a2a31;color:#f2f2f2;border:1px solid #444;border-radius:8px;',
      'padding:6px 10px;cursor:pointer;font-size:12px}',
      '.gbb-btn:hover{border-color:#ff7a00}',
      '.gbb-btn.gbb-main{background:#ff7a00;color:#161616;font-weight:700;border-color:#ff7a00}',
      '.gbb-canvas{width:100%;height:92px;background:rgba(255,255,255,.05);border-radius:8px}',
      '.gbb-legend{font-size:11px;color:#aaa;margin-top:3px}',
      '.gbb-events{margin:8px 0;padding:0;list-style:none}',
      '.gbb-events li{padding:4px 8px;border-left:3px solid #555;margin-bottom:4px;',
      'background:rgba(255,255,255,.05);border-radius:0 6px 6px 0}',
      '.gbb-events .gbb-good{border-color:#35c759}.gbb-events .gbb-warn{border-color:#ffcc00}',
      '.gbb-events .gbb-bad{border-color:#ff3b30}',
      '.gbb-events small{color:#aaa}',
      '.gbb-debrief{white-space:pre-wrap;background:rgba(255,255,255,.05);',
      'border-radius:8px;padding:8px;font-size:12px;line-height:1.5}',
      '.gbb-select{background:#2a2a31;color:#f2f2f2;border:1px solid #444;border-radius:8px;',
      'padding:5px;max-width:190px}',
      '.gbb-check{display:flex;align-items:center;gap:5px;font-size:12px;color:#ccc}',
      '.gbb-scrub{width:100%}',
      '.gbb-scrub-read{font-size:12px;color:#ccc;min-height:15px}'
    ].join('');
    document.head.appendChild(style);

    var panel = document.createElement('div');
    panel.className = 'gbb-panel';
    panel.innerHTML =
      '<div class="gbb-head">' +
        '<div class="gbb-dot" data-gbb="dot"></div>' +
        '<div class="gbb-title">GEOFS BLACK BOX</div>' +
        '<button class="gbb-icon" data-gbb="min" title="Minimize">_</button>' +
        '<button class="gbb-icon" data-gbb="close" title="Hide (Alt+B)">x</button>' +
      '</div>' +
      '<div class="gbb-body" data-gbb="body">' +
        '<div class="gbb-status" data-gbb="status">Ready.</div>' +
        '<div class="gbb-grid">' +
          cell('phase', 'Phase') + cell('time', 'Rec time') +
          cell('ias', 'IAS kt') + cell('gs', 'GS kt') +
          cell('alt', 'Alt ft') + cell('agl', 'AGL ft') +
          cell('vs', 'VS fpm') + cell('hdg', 'Heading') +
        '</div>' +
        '<div class="gbb-row">' +
          '<button class="gbb-btn gbb-main" data-gbb="toggleRec">Start recording</button>' +
          '<button class="gbb-btn" data-gbb="copy">Copy debrief</button>' +
          '<button class="gbb-btn" data-gbb="csv">Export CSV</button>' +
          '<button class="gbb-btn" data-gbb="json">Export JSON</button>' +
        '</div>' +
        '<canvas class="gbb-canvas" data-gbb="graph" width="640" height="184"></canvas>' +
        '<div class="gbb-legend">Orange: altitude. Cyan: IAS. Ticks: events.</div>' +
        '<input class="gbb-scrub" data-gbb="scrub" type="range" min="0" max="0" value="0">' +
        '<div class="gbb-scrub-read" data-gbb="scrubRead">No samples yet.</div>' +
        '<ul class="gbb-events" data-gbb="events"></ul>' +
        '<div class="gbb-debrief" data-gbb="debrief">Fly a flight and your debrief will appear here.</div>' +
        '<div class="gbb-row">' +
          '<select class="gbb-select" data-gbb="history"></select>' +
          '<button class="gbb-btn" data-gbb="load">Load</button>' +
          '<button class="gbb-btn" data-gbb="delete">Delete</button>' +
        '</div>' +
        '<div class="gbb-row">' +
          '<label class="gbb-check"><input type="checkbox" data-gbb="auto"> Auto-record</label>' +
          '<label class="gbb-check">Sample ' +
            '<select class="gbb-select" data-gbb="rate">' +
              '<option value="500">2x/sec</option>' +
              '<option value="250">4x/sec</option>' +
              '<option value="100">10x/sec</option>' +
            '</select>' +
          '</label>' +
        '</div>' +
        '<div class="gbb-legend">Alt+B hide/show, Alt+R start/stop. v' + VERSION + '</div>' +
      '</div>';
    document.body.appendChild(panel);

    function cell(key, label) {
      return '<div class="gbb-cell"><b data-gbb="live-' + key + '">-</b>' +
        '<span>' + label + '</span></div>';
    }

    panel.querySelectorAll('[data-gbb]').forEach(function (el) {
      ui[el.getAttribute('data-gbb')] = el;
    });
    ui.panel = panel;

    ui.auto.checked = settings.autoRecord;
    ui.rate.value = String(settings.sampleMs);

    ui.toggleRec.addEventListener('click', function () {
      if (S.recording) stopRecording('stopped by pilot');
      else startRecording('manual', getGeoFS());
    });
    ui.copy.addEventListener('click', copySummary);
    ui.csv.addEventListener('click', exportCsv);
    ui.json.addEventListener('click', exportJson);
    ui.min.addEventListener('click', function () {
      ui.body.style.display = ui.body.style.display === 'none' ? '' : 'none';
    });
    ui.close.addEventListener('click', function () {
      panel.style.display = 'none';
    });
    ui.auto.addEventListener('change', function () {
      settings.autoRecord = ui.auto.checked;
      saveSettings();
    });
    ui.rate.addEventListener('change', function () {
      settings.sampleMs = Number(ui.rate.value);
      saveSettings();
      restartTimer();
    });
    ui.scrub.addEventListener('input', function () {
      S.followScrub = false;
      renderScrubReadout(Number(ui.scrub.value));
      drawGraph();
    });
    ui.load.addEventListener('click', function () {
      if (ui.history.value) loadFlightFromHistory(ui.history.value);
    });
    ui.delete.addEventListener('click', function () {
      var id = ui.history.value;
      if (!id) return;
      var history = loadHistory().filter(function (f) {
        return String(f.id) !== String(id);
      });
      try { localStorage.setItem(STORE_KEY, JSON.stringify(history)); }
      catch (err) { /* ignore */ }
      renderHistoryOptions();
    });

    makeDraggable(panel, panel.querySelector('.gbb-head'));
    renderHistoryOptions();
    updateButtons();
  }

  function makeDraggable(panel, handle) {
    var startX, startY, startLeft, startTop, dragging = false;
    handle.addEventListener('mousedown', function (e) {
      if (e.target.tagName === 'BUTTON') return;
      var rect = panel.getBoundingClientRect();
      dragging = true;
      startX = e.clientX; startY = e.clientY;
      startLeft = rect.left; startTop = rect.top;
      panel.style.left = startLeft + 'px';
      panel.style.top = startTop + 'px';
      panel.style.bottom = 'auto';
      e.preventDefault();
    });
    document.addEventListener('mousemove', function (e) {
      if (!dragging) return;
      panel.style.left = clamp(startLeft + e.clientX - startX,
        0, window.innerWidth - 80) + 'px';
      panel.style.top = clamp(startTop + e.clientY - startY,
        0, window.innerHeight - 50) + 'px';
    });
    document.addEventListener('mouseup', function () { dragging = false; });
  }

  function setStatus(text) {
    if (ui.status) ui.status.textContent = text;
  }

  function updateButtons() {
    if (!ui.toggleRec) return;
    ui.toggleRec.textContent = S.recording
      ? 'Stop recording' : 'Start recording';
    ui.dot.className = 'gbb-dot' + (S.recording ? ' gbb-rec' : '');
    setStatus(S.recording
      ? 'Recording: ' + S.aircraft
      : S.viewingHistory
        ? 'Viewing a saved flight.'
        : settings.autoRecord
          ? 'Ready. Recording starts on the takeoff roll.'
          : 'Ready. Press Start recording, or Alt+R.');
  }

  function renderLive(s) {
    if (!ui['live-phase']) return;
    ui['live-phase'].textContent = s.phase;
    ui['live-time'].textContent = S.recording
      ? fmtTime((Date.now() - S.startedAt) / 1000) : '-';
    ui['live-ias'].textContent = fmtInt(s.ias);
    ui['live-gs'].textContent = fmtInt(s.gs);
    ui['live-alt'].textContent = fmtInt(s.altitude);
    ui['live-agl'].textContent = fmtInt(s.agl);
    ui['live-vs'].textContent = fmtInt(s.vs);
    ui['live-hdg'].textContent =
      String(Math.round(s.heading)).padStart(3, '0') + '°';
  }

  function renderEvents() {
    if (!ui.events) return;
    var last = S.events.slice(-6).reverse();
    ui.events.innerHTML = last.map(function (e) {
      return '<li class="gbb-' + escapeHtml(e.severity) + '">' +
        '<small>' + fmtTime(e.t) + '</small> <b>' +
        escapeHtml(e.label) + '</b>' +
        (e.detail ? '<br><small>' + escapeHtml(e.detail) + '</small>' : '') +
        '</li>';
    }).join('');
  }

  function renderDebrief() {
    if (!ui.debrief) return;
    ui.debrief.textContent = S.samples.length
      ? summaryText()
      : 'Fly a flight and your debrief will appear here.';
  }

  function renderHistoryOptions() {
    if (!ui.history) return;
    var history = loadHistory();
    ui.history.innerHTML = history.length
      ? history.map(function (f) {
          var when = new Date(f.date).toLocaleDateString();
          var score = f.summary ? f.summary.score : '?';
          return '<option value="' + f.id + '">' +
            escapeHtml(when + ' ' + f.aircraft + ' (' + score + '/100)') +
            '</option>';
        }).join('')
      : '<option value="">No saved flights yet</option>';
  }

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function syncScrubber(force) {
    if (!ui.scrub) return;
    var max = Math.max(0, S.samples.length - 1);
    ui.scrub.max = String(max);
    if (S.followScrub || force) {
      ui.scrub.value = String(max);
      renderScrubReadout(max);
    }
    if (S.recording && S.samples.length % 20 === 0) renderDebrief();
  }

  function renderScrubReadout(index) {
    if (!ui.scrubRead) return;
    var s = S.samples[index];
    if (!s) {
      ui.scrubRead.textContent = 'No samples yet.';
      return;
    }
    ui.scrubRead.textContent =
      fmtTime(s.t) + ' | ' + s.phase + ' | ' + fmtInt(s.altitude) +
      ' ft | ' + fmtInt(s.ias) + ' kt IAS | ' + fmtInt(s.vs) + ' fpm';
  }

  function drawGraph() {
    if (!ui.graph || ui.body.style.display === 'none') return;
    var canvas = ui.graph;
    var ctx = canvas.getContext && canvas.getContext('2d');
    if (!ctx) return;
    var W = canvas.width, H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    if (S.samples.length < 2) return;

    var maxAlt = 1000, maxIas = 200, maxT = 1;
    S.samples.forEach(function (s) {
      if (s.altitude > maxAlt) maxAlt = s.altitude;
      if (s.ias > maxIas) maxIas = s.ias;
      if (s.t > maxT) maxT = s.t;
    });
    function x(t) { return (t / maxT) * (W - 8) + 4; }
    function yAlt(a) { return H - 8 - (a / maxAlt) * (H - 20); }
    function yIas(i) { return H - 8 - (i / maxIas) * (H - 20); }

    ctx.strokeStyle = 'rgba(255,255,255,.14)';
    ctx.lineWidth = 1;
    [0.25, 0.5, 0.75].forEach(function (f) {
      ctx.beginPath();
      ctx.moveTo(0, H * f);
      ctx.lineTo(W, H * f);
      ctx.stroke();
    });

    // Event ticks along the bottom.
    S.events.forEach(function (e) {
      ctx.strokeStyle = e.severity === 'bad' ? '#ff3b30' :
        e.severity === 'warn' ? '#ffcc00' :
        e.severity === 'good' ? '#35c759' : 'rgba(255,255,255,.5)';
      ctx.beginPath();
      ctx.moveTo(x(e.t), H - 4);
      ctx.lineTo(x(e.t), H - 18);
      ctx.stroke();
    });

    var stride = Math.max(1, Math.floor(S.samples.length / 600));
    function line(getY, color) {
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      for (var i = 0; i < S.samples.length; i += stride) {
        var s = S.samples[i];
        var px = x(s.t), py = getY(s);
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.stroke();
    }
    line(function (s) { return yAlt(s.altitude); }, '#ff7a00');
    line(function (s) { return yIas(s.ias); }, '#32d7e6');

    // Scrub cursor.
    var idx = Number(ui.scrub.value);
    var cur = S.samples[idx];
    if (cur) {
      ctx.strokeStyle = 'rgba(255,255,255,.75)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x(cur.t), 4);
      ctx.lineTo(x(cur.t), H - 4);
      ctx.stroke();
    }
  }

  /* ---------------------------------------------------------------
     9. Keys, timer, public API, start.
     --------------------------------------------------------------- */

  document.addEventListener('keydown', function (e) {
    if (!e.altKey || e.repeat) return;
    var target = e.target;
    if (target && (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' || target.isContentEditable)) {
      // Still allow Alt+B / Alt+R from the chat box? No: typing wins.
      if (target.type !== 'range' && target.type !== 'checkbox') return;
    }
    var key = e.key.toLowerCase();
    if (key === 'b') {
      e.preventDefault();
      togglePanel();
    } else if (key === 'r') {
      e.preventDefault();
      if (S.recording) stopRecording('stopped by pilot');
      else startRecording('manual', getGeoFS());
    }
  });

  function togglePanel() {
    if (!ui.panel) return;
    ui.panel.style.display =
      ui.panel.style.display === 'none' ? '' : 'none';
  }

  var timer = null;
  function restartTimer() {
    if (timer) clearInterval(timer);
    timer = setInterval(tick, settings.sampleMs);
  }

  root.GeoFSBlackBox = {
    version: VERSION,
    start: function () { startRecording('manual', getGeoFS()); },
    stop: function () { stopRecording('stopped by pilot'); },
    togglePanel: togglePanel,
    getSummary: summarize,
    getState: function () {
      return {
        recording: S.recording,
        aircraft: S.aircraft,
        samples: S.samples.length,
        events: S.events.slice()
      };
    },
    exportCsv: exportCsv,
    exportJson: exportJson
  };

  buildPanel();
  restartTimer();
  tick();
  console.log('[GeoFS Black Box] v' + VERSION +
    ' loaded. Alt+B panel, Alt+R record. API: window.GeoFSBlackBox');
})();

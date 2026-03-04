import { useState, useEffect, useCallback, useMemo, useRef } from "react";

// ============================================================
// MEET TRACKER v3 — Powered by Chrome Extension Bridge
// Reads live event data from YOUR Firebase database, which is
// populated by the Meet Tracker Bridge Chrome extension watching
// HalfMileTiming's live results page.
// ============================================================

// -----------------------------------------------
// FIREBASE CONFIG — MUST MATCH YOUR EXTENSION
// Replace this with your Firebase Realtime Database URL
// -----------------------------------------------
const FIREBASE_DB_URL = "https://meet-tracker-b8d50-default-rtdb.firebaseio.com";
// -----------------------------------------------

async function fetchMeetFromFirebase(meetId) {
  if (!FIREBASE_DB_URL || FIREBASE_DB_URL.includes("YOUR_FIREBASE")) return null;
  try {
    const res = await fetch(`${FIREBASE_DB_URL}/meets/${meetId}.json`);
    if (!res.ok) return null;
    const data = await res.json();
    return data;
  } catch (err) {
    console.error("Firebase fetch error:", err);
    return null;
  }
}

async function listMeetsFromFirebase() {
  if (!FIREBASE_DB_URL || FIREBASE_DB_URL.includes("YOUR_FIREBASE")) return null;
  try {
    const res = await fetch(`${FIREBASE_DB_URL}/meets.json?shallow=true`);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

// --- Event Duration Estimation ---
// Estimates how long each event takes based on its name and heat count.
// If the extension detected real heat counts, those override defaults.
// Track events: duration = race time × heats + transition time between heats
// Field events: run concurrently, minimal sequential time
function estimateEventDuration(eventName, heatsFromExtension) {
  const name = eventName.toLowerCase();

  // Detect if it's a field event
  const isField = /shot put|discus|javelin|high jump|long jump|triple jump|pole vault|hammer|weight throw/.test(name);
  if (isField) {
    // Field events always count as scanned — they don't have heats
    return { baseMinutes: 2, isField: true, heats: 1, raceMinutes: 0, distance: 0, scanned: true };
  }

  const isRelay = /relay|4x/.test(name);

  let distance = 0;
  const relayMatch = name.match(/4x(\d+)/);
  if (relayMatch) {
    distance = parseInt(relayMatch[1]);
  } else {
    const distMatch = name.match(/\b(\d{3,4})\b/);
    if (distMatch) distance = parseInt(distMatch[1]);
    if (/\bmile\b/i.test(name) && !/two|2/i.test(name)) distance = 1600;
    if (/two mile|2 mile/i.test(name)) distance = 3200;
  }

  const isHurdles = /hurdle/.test(name);

  let raceMinutes;
  if (distance <= 0) {
    raceMinutes = 3;
  } else if (distance <= 110) {
    raceMinutes = isHurdles ? 1.5 : 1;
  } else if (distance <= 200) {
    raceMinutes = 1.5;
  } else if (distance <= 400) {
    raceMinutes = isRelay ? 4.5 : 2;
  } else if (distance <= 800) {
    raceMinutes = isRelay ? 10 : 3.5;
  } else if (distance <= 1600) {
    raceMinutes = isRelay ? 5 : 6;
  } else if (distance <= 3200) {
    raceMinutes = 12;
  } else {
    raceMinutes = 18;
  }

  // ONLY use real heat data from the extension — no defaults
  const hasRealHeats = heatsFromExtension && heatsFromExtension > 0;
  const heats = hasRealHeats ? heatsFromExtension : 1;
  const transitionMinutes = 2;
  const totalMinutes = hasRealHeats
    ? (raceMinutes * heats) + (transitionMinutes * Math.max(0, heats - 1))
    : raceMinutes; // Without real heats, just use base race time (will be hidden anyway)

  return {
    baseMinutes: totalMinutes,
    isField,
    distance,
    isRelay,
    isHurdles,
    heats,
    raceMinutes,
    scanned: hasRealHeats, // true = we have real heat data for this event
  };
}

// --- ETA Prediction Engine ---
// Uses scheduled start times + actual meet pace + per-event duration estimates
// to predict upcoming events. Core idea: sum up estimated durations for each
// event between now and the target, then apply the pace ratio to adjust for
// how fast/slow the meet is actually running.
function predictETAs(events, currentTime) {
  if (!events || !events.length) return [];

  // Parse all scheduled start times and estimate durations
  const today = new Date(currentTime);
  const enrichedEvents = events.map((e) => ({
    ...e,
    scheduledTime: parseTimeString(e.startTime, today),
    duration: estimateEventDuration(e.name, e.heats),
  }));

  // Find the current position in the meet
  const completedIndices = [];
  let inProgressIdx = -1;
  events.forEach((e, i) => {
    if (e.status === "completed") completedIndices.push(i);
    if (e.status === "in-progress" && inProgressIdx === -1) inProgressIdx = i;
  });

  const currentIdx = inProgressIdx >= 0 ? inProgressIdx
    : completedIndices.length > 0 ? completedIndices[completedIndices.length - 1]
    : -1;

  // Calculate total scheduled duration for completed events to establish pace ratio
  // Sum the estimated durations of completed events
  let scheduledDurationCompleted = 0;
  for (let i = 0; i <= currentIdx && i < enrichedEvents.length; i++) {
    if (!enrichedEvents[i].duration.isField) {
      scheduledDurationCompleted += enrichedEvents[i].duration.baseMinutes;
    }
  }

  // Calculate pace ratio from scheduled times if available
  let paceRatio = 1.0;
  let paceConfidence = 0;

  if (currentIdx >= 0 && completedIndices.length >= 2) {
    // Find first completed event with a scheduled time
    const firstWithTime = enrichedEvents.find(
      (e) => e.status === "completed" && e.scheduledTime
    );

    if (firstWithTime && firstWithTime.scheduledTime) {
      const firstIdx = enrichedEvents.indexOf(firstWithTime);

      // Sum estimated durations from first timed event to current
      let estimatedDuration = 0;
      for (let i = firstIdx; i <= currentIdx; i++) {
        if (!enrichedEvents[i].duration.isField) {
          estimatedDuration += enrichedEvents[i].duration.baseMinutes;
        }
      }

      // Actual elapsed time
      const actualElapsed = (currentTime - firstWithTime.scheduledTime) / 60000;

      if (estimatedDuration > 0 && actualElapsed > 0) {
        paceRatio = actualElapsed / estimatedDuration;
        paceRatio = Math.max(0.3, Math.min(3.0, paceRatio));
        paceConfidence = Math.min(1.0, completedIndices.length / 6);
      }
    }
  }

  // Effective pace multiplier (blend toward 1.0 when confidence is low)
  const effectivePaceRatio = paceConfidence * paceRatio + (1 - paceConfidence) * 1.0;

  // Calculate cumulative time-to-event for each pending event
  // by summing estimated durations from current position forward
  let foundUpNext = false;
  let cumulativeMinutes = 0;

  // If there's an in-progress event, add its remaining time estimate
  if (inProgressIdx >= 0) {
    const ipDuration = enrichedEvents[inProgressIdx].duration;
    // Assume we're halfway through the current event on average
    cumulativeMinutes = (ipDuration.isField ? 1 : ipDuration.baseMinutes * 0.5);
  }

  return enrichedEvents.map((event, i) => {
    let displayStatus = event.status;
    if (!foundUpNext && event.status === "pending") {
      displayStatus = "up-next";
      foundUpNext = true;
    }

    if (event.status === "completed" || event.status === "in-progress") {
      return { ...event, displayStatus, predictedETA: null, minutesAway: null, confidence: "done" };
    }

    // No reference point yet (no events started)
    if (currentIdx < 0) {
      return {
        ...event,
        displayStatus,
        predictedETA: null,
        minutesAway: null,
        confidence: event.duration.scanned ? "waiting" : "scanning",
        scanned: event.duration.scanned,
        heatsDetected: event.duration.scanned ? event.duration.heats : null,
      };
    }

    if (i <= currentIdx) {
      return { ...event, displayStatus, predictedETA: null, minutesAway: null, confidence: "done" };
    }

    // Check if ALL events between current position and this one have been scanned
    // If any event in the path is unscanned, we can't give a reliable ETA
    let allScanned = true;
    for (let j = currentIdx + 1; j <= i; j++) {
      if (!enrichedEvents[j].duration.scanned) {
        allScanned = false;
        break;
      }
    }

    if (!allScanned) {
      return {
        ...event,
        displayStatus,
        predictedETA: null,
        minutesAway: null,
        confidence: "scanning",
        scanned: event.duration.scanned,
        heatsDetected: event.duration.scanned ? event.duration.heats : null,
      };
    }

    // All events in path are scanned — calculate real ETA
    let minutesToThis = 0;
    for (let j = currentIdx + 1; j <= i; j++) {
      minutesToThis += enrichedEvents[j].duration.baseMinutes;
    }

    // Add remaining time of in-progress event
    if (inProgressIdx >= 0) {
      const ipDur = enrichedEvents[inProgressIdx].duration;
      minutesToThis += (ipDur.isField ? 0.5 : ipDur.baseMinutes * 0.5);
    }

    // Apply pace ratio
    const adjustedMinutes = Math.round(minutesToThis * effectivePaceRatio);
    const predictedETA = new Date(currentTime.getTime() + adjustedMinutes * 60000);

    // Confidence based on distance + data quality
    let confidence = "high";
    if (paceConfidence < 0.3) confidence = "moderate";
    else if (adjustedMinutes > 90) confidence = "low";
    else if (adjustedMinutes > 45) confidence = "moderate";

    return {
      ...event,
      displayStatus,
      predictedETA,
      minutesAway: adjustedMinutes,
      confidence,
      scanned: true,
      heatsDetected: event.duration.heats,
    };
  });
}

function parseTimeString(str, referenceDate) {
  if (!str) return null;
  try {
    const ref = referenceDate || new Date();
    const d = new Date(ref.toDateString() + " " + str);
    return isNaN(d) ? null : d;
  } catch { return null; }
}

function formatTime(date) {
  if (!date) return "--:--";
  return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function formatMinutesAway(mins) {
  if (mins == null) return "";
  if (mins < 1) return "Any moment";
  if (mins < 60) return `~${mins}m away`;
  const h = Math.floor(mins / 60), r = mins % 60;
  return r === 0 ? `~${h}h away` : `~${h}h ${r}m away`;
}

// ============================================================
// UI COMPONENTS
// ============================================================

function StatusPill({ status }) {
  const c = {
    completed: { label: "Done", bg: "rgba(34,197,94,0.12)", color: "#16a34a", border: "rgba(34,197,94,0.25)" },
    "in-progress": { label: "NOW", bg: "rgba(251,146,60,0.14)", color: "#ea580c", border: "rgba(251,146,60,0.35)" },
    "up-next": { label: "Next", bg: "rgba(96,165,250,0.12)", color: "#2563eb", border: "rgba(96,165,250,0.3)" },
    delayed: { label: "Delayed", bg: "rgba(239,68,68,0.1)", color: "#dc2626", border: "rgba(239,68,68,0.25)" },
    pending: { label: "Pending", bg: "rgba(148,163,184,0.08)", color: "#94a3b8", border: "rgba(148,163,184,0.15)" },
  }[status] || { label: "Pending", bg: "rgba(148,163,184,0.08)", color: "#94a3b8", border: "rgba(148,163,184,0.15)" };
  return (
    <span style={{
      display: "inline-block", padding: "3px 10px", borderRadius: "20px", fontSize: "10px",
      fontWeight: 800, letterSpacing: "0.8px", textTransform: "uppercase",
      background: c.bg, color: c.color, border: `1px solid ${c.border}`,
      fontFamily: "'IBM Plex Mono', monospace",
    }}>{c.label}</span>
  );
}

function ConfidenceDot({ confidence }) {
  const color = { high: "#22c55e", moderate: "#eab308", low: "#ef4444", done: "transparent", waiting: "#475569", scanning: "#3b82f6" }[confidence] || "#475569";
  if (confidence === "scanning") {
    return <span style={{ display: "inline-block", width: "6px", height: "6px", borderRadius: "50%", background: color, flexShrink: 0, animation: "pulse 1.5s ease-in-out infinite" }} />;
  }
  return <span style={{ display: "inline-block", width: "6px", height: "6px", borderRadius: "50%", background: color, flexShrink: 0 }} />;
}

function ProgressBar({ events }) {
  const total = events.length;
  const done = events.filter((e) => e.status === "completed" || e.status === "in-progress").length;
  const pct = total > 0 ? (done / total) * 100 : 0;
  return (
    <div style={{ marginBottom: "20px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "6px", fontFamily: "'IBM Plex Mono', monospace", fontSize: "11px", color: "#64748b", letterSpacing: "0.3px" }}>
        <span>MEET PROGRESS</span><span>{done}/{total}</span>
      </div>
      <div style={{ height: "4px", background: "#1e293b", borderRadius: "2px", overflow: "hidden" }}>
        <div style={{ height: "100%", width: `${pct}%`, background: "linear-gradient(90deg, #f97316, #ef4444)", borderRadius: "2px", transition: "width 0.8s cubic-bezier(0.16, 1, 0.3, 1)" }} />
      </div>
    </div>
  );
}

// ============================================================
// SETUP SCREEN — shown when Firebase URL not configured
// ============================================================
function SetupScreen() {
  return (
    <div style={{
      minHeight: "100vh", display: "flex", flexDirection: "column",
      alignItems: "center", justifyContent: "center", padding: "40px 24px", textAlign: "center",
    }}>
      <div style={{
        width: "72px", height: "72px", borderRadius: "18px",
        background: "linear-gradient(135deg, #f97316 0%, #ef4444 100%)",
        display: "flex", alignItems: "center", justifyContent: "center",
        fontSize: "32px", marginBottom: "28px",
        boxShadow: "0 12px 40px rgba(239,68,68,0.25)",
      }}>🏃</div>

      <h1 style={{
        fontFamily: "'Outfit', sans-serif", fontSize: "32px", fontWeight: 800,
        color: "#f8fafc", marginBottom: "8px", letterSpacing: "-1px",
      }}>Meet Tracker</h1>

      <p style={{ color: "#64748b", fontSize: "14px", maxWidth: "320px", lineHeight: 1.6, marginBottom: "32px", fontFamily: "'Outfit', sans-serif" }}>
        Set up your Firebase database to get started.
      </p>

      <div style={{
        background: "#0f172a", border: "1px solid #1e293b", borderRadius: "14px",
        padding: "20px", textAlign: "left", maxWidth: "380px", width: "100%",
      }}>
        <h3 style={{ fontFamily: "'Outfit', sans-serif", fontSize: "14px", fontWeight: 700, color: "#f1f5f9", marginBottom: "12px" }}>
          Setup Steps:
        </h3>
        <div style={{ fontSize: "13px", color: "#94a3b8", lineHeight: 1.8, fontFamily: "'Outfit', sans-serif" }}>
          <p style={{ marginBottom: "8px" }}>1. Go to <span style={{ color: "#f97316" }}>console.firebase.google.com</span></p>
          <p style={{ marginBottom: "8px" }}>2. Create a project called "meet-tracker"</p>
          <p style={{ marginBottom: "8px" }}>3. Go to Build → Realtime Database → Create</p>
          <p style={{ marginBottom: "8px" }}>4. Choose <span style={{ color: "#22c55e" }}>Test Mode</span></p>
          <p style={{ marginBottom: "8px" }}>5. Copy your database URL</p>
          <p style={{ marginBottom: "8px" }}>6. Paste it in both:</p>
          <p style={{ marginBottom: "4px", paddingLeft: "16px", color: "#cbd5e1" }}>• This app's source code (line 11)</p>
          <p style={{ paddingLeft: "16px", color: "#cbd5e1" }}>• The extension's background.js (line 15)</p>
        </div>
      </div>
    </div>
  );
}

// ============================================================
// CONNECT SCREEN — enter meet ID to watch
// ============================================================
function ConnectScreen({ onConnect, loading, error, availableMeets }) {
  const [input, setInput] = useState("");

  const extractId = (s) => {
    const m = s.match(/meets\/(\d+)/);
    if (m) return m[1];
    const n = s.trim().match(/^\d+$/);
    return n ? n[0] : null;
  };

  return (
    <div style={{
      minHeight: "100vh", display: "flex", flexDirection: "column",
      alignItems: "center", justifyContent: "center", padding: "40px 24px", textAlign: "center",
    }}>
      <style>{`
        @keyframes pulse { 0%,100%{opacity:1;transform:scale(1)} 50%{opacity:.5;transform:scale(.85)} }
        @keyframes fadeIn { from{opacity:0;transform:translateY(8px)} to{opacity:1;transform:translateY(0)} }
        @keyframes slideIn { from{opacity:0;transform:translateX(-12px)} to{opacity:1;transform:translateX(0)} }
      `}</style>

      <div style={{
        width: "72px", height: "72px", borderRadius: "18px",
        background: "linear-gradient(135deg, #f97316 0%, #ef4444 100%)",
        display: "flex", alignItems: "center", justifyContent: "center",
        fontSize: "32px", marginBottom: "28px",
        boxShadow: "0 12px 40px rgba(239,68,68,0.25), 0 4px 12px rgba(249,115,22,0.2)",
      }}>🏃</div>

      <h1 style={{
        fontFamily: "'Outfit', sans-serif", fontSize: "32px", fontWeight: 800,
        color: "#f8fafc", marginBottom: "8px", letterSpacing: "-1px",
      }}>Meet Tracker</h1>

      <p style={{
        color: "#64748b", fontSize: "14px", maxWidth: "320px", lineHeight: 1.6,
        marginBottom: "32px", fontFamily: "'Outfit', sans-serif",
      }}>
        Live ETAs for every event at your track meet. Zero effort required.
      </p>

      <div style={{ width: "100%", maxWidth: "380px" }}>
        {/* Available meets from Firebase */}
        {availableMeets && Object.keys(availableMeets).length > 0 && (
          <div style={{ marginBottom: "20px" }}>
            <p style={{ fontSize: "11px", color: "#64748b", fontFamily: "'IBM Plex Mono', monospace", letterSpacing: "0.5px", marginBottom: "8px", textTransform: "uppercase" }}>
              Active Meets
            </p>
            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              {Object.keys(availableMeets).map((id) => (
                <button key={id} onClick={() => onConnect(id)} style={{
                  padding: "12px 14px", textAlign: "left",
                  background: "#0f172a", border: "1px solid #1e293b", borderRadius: "10px",
                  color: "#e2e8f0", fontSize: "14px", cursor: "pointer",
                  fontFamily: "'Outfit', sans-serif", fontWeight: 600,
                  display: "flex", justifyContent: "space-between", alignItems: "center",
                  transition: "border-color 0.15s ease",
                }}>
                  <span>Meet #{id}</span>
                  <span style={{ fontSize: "11px", color: "#f97316", fontFamily: "'IBM Plex Mono', monospace" }}>→</span>
                </button>
              ))}
            </div>
          </div>
        )}

        <div style={{ position: "relative" }}>
          <input type="text" value={input} onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && extractId(input) && onConnect(extractId(input))}
            placeholder="Enter meet # or paste URL"
            style={{
              width: "100%", padding: "14px 16px", boxSizing: "border-box",
              background: "#0f172a", border: "1px solid #1e293b", borderRadius: "12px",
              color: "#f1f5f9", fontSize: "14px", outline: "none",
              fontFamily: "'IBM Plex Mono', monospace", transition: "border-color 0.2s ease",
            }}
            onFocus={(e) => e.target.style.borderColor = "#f97316"}
            onBlur={(e) => e.target.style.borderColor = "#1e293b"}
          />
        </div>

        <button onClick={() => { const id = extractId(input); if (id) onConnect(id); }}
          disabled={!extractId(input) || loading}
          style={{
            width: "100%", padding: "14px", marginTop: "10px",
            background: extractId(input) && !loading ? "linear-gradient(135deg, #f97316, #ef4444)" : "#1e293b",
            border: "none", borderRadius: "12px",
            color: extractId(input) && !loading ? "#fff" : "#475569",
            fontSize: "15px", fontWeight: 700, cursor: extractId(input) && !loading ? "pointer" : "default",
            fontFamily: "'Outfit', sans-serif",
            boxShadow: extractId(input) && !loading ? "0 8px 24px rgba(239,68,68,0.3)" : "none",
          }}>
          {loading ? "Connecting..." : "Connect →"}
        </button>

        {error && (
          <div style={{
            marginTop: "14px", padding: "12px", borderRadius: "10px",
            background: "rgba(239,68,68,0.08)", border: "1px solid rgba(239,68,68,0.2)",
          }}>
            <p style={{ fontSize: "13px", color: "#ef4444", margin: 0, fontFamily: "'Outfit', sans-serif" }}>{error}</p>
          </div>
        )}

        <p style={{ marginTop: "20px", fontSize: "11px", color: "#334155", fontFamily: "'IBM Plex Mono', monospace", lineHeight: 1.6 }}>
          Make sure the Meet Tracker Bridge extension<br/>is running on a computer with the meet page open.
        </p>
      </div>
    </div>
  );
}

// ============================================================
// LIVE TRACKER
// ============================================================
function LiveTracker({ meetId, meetData, events, lastUpdated, onDisconnect }) {
  const [selectedEvents, setSelectedEvents] = useState(new Set());
  const [filterMode, setFilterMode] = useState("all");
  const [now, setNow] = useState(new Date());

  useEffect(() => { const i = setInterval(() => setNow(new Date()), 5000); return () => clearInterval(i); }, []);

  const eventsWithETAs = useMemo(() => predictETAs(events, now), [events, now]);

  const toggleEvent = (id) => {
    const n = new Set(selectedEvents);
    if (n.has(id)) n.delete(id); else n.add(id);
    setSelectedEvents(n);
  };

  const displayEvents = filterMode === "mine" && selectedEvents.size > 0
    ? eventsWithETAs.filter((e) => selectedEvents.has(e.id))
    : eventsWithETAs;

  const currentEvent = eventsWithETAs.find((e) => e.status === "in-progress");
  const updateAge = lastUpdated ? Math.round((Date.now() - lastUpdated) / 1000) : null;
  const isLive = updateAge !== null && updateAge < 120;
  const meetName = meetData?.meetName || `Meet #${meetId}`;
  const heatScanDone = meetData?.heatScanComplete === true;

  // Count scanned vs total non-field pending events
  const pendingNonField = eventsWithETAs.filter(e =>
    e.status !== "completed" && e.status !== "in-progress" && !e.duration?.isField
  );
  const scannedCount = pendingNonField.filter(e => e.scanned || e.duration?.scanned).length;
  const totalToScan = pendingNonField.length;

  return (
    <div>
      <style>{`
        @keyframes pulse { 0%,100%{opacity:1;transform:scale(1)} 50%{opacity:.5;transform:scale(.85)} }
        @keyframes fadeIn { from{opacity:0;transform:translateY(8px)} to{opacity:1;transform:translateY(0)} }
        @keyframes slideIn { from{opacity:0;transform:translateX(-12px)} to{opacity:1;transform:translateX(0)} }
      `}</style>

      {/* Header */}
      <div style={{ marginBottom: "20px", animation: "fadeIn 0.4s ease" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: "8px" }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <h1 style={{
              fontFamily: "'Outfit', sans-serif", fontSize: "20px", fontWeight: 800,
              color: "#f8fafc", margin: "0 0 6px 0", letterSpacing: "-0.5px",
              overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
            }}>{meetName}</h1>
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <div style={{
                width: "8px", height: "8px", borderRadius: "50%",
                background: isLive ? "#22c55e" : "#ef4444",
                boxShadow: isLive ? "0 0 8px rgba(34,197,94,0.5)" : "none",
                animation: isLive ? "pulse 2s ease-in-out infinite" : "none",
              }} />
              <span style={{
                fontSize: "11px", fontFamily: "'IBM Plex Mono', monospace",
                color: isLive ? "#22c55e" : "#ef4444", letterSpacing: "0.5px", fontWeight: 600,
              }}>{isLive ? "LIVE" : "STALE"}</span>
              {updateAge !== null && (
                <span style={{ fontSize: "10px", color: "#475569", fontFamily: "'IBM Plex Mono', monospace" }}>
                  {updateAge < 60 ? `${updateAge}s ago` : `${Math.round(updateAge/60)}m ago`}
                </span>
              )}
            </div>
          </div>
          <button onClick={onDisconnect} style={{
            padding: "6px 12px", background: "rgba(239,68,68,0.08)",
            border: "1px solid rgba(239,68,68,0.15)", borderRadius: "8px",
            color: "#ef4444", fontSize: "11px", cursor: "pointer",
            fontFamily: "'IBM Plex Mono', monospace", fontWeight: 600,
          }}>EXIT</button>
        </div>
      </div>

      {/* Current event */}
      {currentEvent && (
        <div style={{
          padding: "16px 18px", marginBottom: "16px", borderRadius: "14px",
          background: "linear-gradient(135deg, rgba(249,115,22,0.1) 0%, rgba(239,68,68,0.06) 100%)",
          border: "1px solid rgba(249,115,22,0.2)", animation: "fadeIn 0.5s ease",
        }}>
          <div style={{ fontSize: "10px", fontFamily: "'IBM Plex Mono', monospace", color: "#f97316", textTransform: "uppercase", letterSpacing: "1.2px", marginBottom: "6px", fontWeight: 700 }}>
            Happening Now
          </div>
          <div style={{ fontSize: "18px", fontWeight: 800, color: "#f8fafc", fontFamily: "'Outfit', sans-serif" }}>
            {currentEvent.name}
          </div>
        </div>
      )}

      <ProgressBar events={events} />

      {/* Heat scan progress banner */}
      {!heatScanDone && totalToScan > 0 && (
        <div style={{
          padding: "10px 14px", marginBottom: "14px", borderRadius: "10px",
          background: "rgba(96,165,250,0.06)", border: "1px solid rgba(96,165,250,0.12)",
          display: "flex", alignItems: "center", gap: "10px",
        }}>
          <div style={{
            width: "14px", height: "14px", borderRadius: "50%",
            border: "2px solid rgba(96,165,250,0.3)",
            borderTopColor: "#3b82f6",
            animation: "spin 1s linear infinite",
          }} />
          <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
          <div>
            <span style={{
              fontSize: "12px", color: "#93c5fd", fontFamily: "'Outfit', sans-serif", fontWeight: 600,
            }}>Scanning heats...</span>
            <span style={{
              fontSize: "11px", color: "#64748b", fontFamily: "'IBM Plex Mono', monospace", marginLeft: "8px",
            }}>{scannedCount}/{totalToScan} events</span>
          </div>
        </div>
      )}

      {heatScanDone && totalToScan > 0 && scannedCount === totalToScan && (
        <div style={{
          padding: "8px 14px", marginBottom: "14px", borderRadius: "10px",
          background: "rgba(34,197,94,0.06)", border: "1px solid rgba(34,197,94,0.12)",
          display: "flex", alignItems: "center", gap: "8px",
        }}>
          <span style={{ fontSize: "12px" }}>✓</span>
          <span style={{
            fontSize: "11px", color: "#4ade80", fontFamily: "'IBM Plex Mono', monospace", fontWeight: 600,
          }}>All events scanned — ETAs are based on real heat data</span>
        </div>
      )}

      {/* Filter */}
      <div style={{ display: "flex", gap: "6px", marginBottom: "16px" }}>
        {["all", "mine"].map((mode) => (
          <button key={mode} onClick={() => setFilterMode(mode)} style={{
            padding: "7px 14px",
            background: filterMode === mode ? "rgba(248,250,252,0.08)" : "transparent",
            border: filterMode === mode ? "1px solid rgba(248,250,252,0.12)" : "1px solid transparent",
            borderRadius: "8px", color: filterMode === mode ? "#f1f5f9" : "#475569",
            fontSize: "12px", cursor: "pointer", fontFamily: "'Outfit', sans-serif",
            fontWeight: filterMode === mode ? 700 : 500,
          }}>
            {mode === "all" ? `All Events (${events.length})` : `My Events${selectedEvents.size > 0 ? ` (${selectedEvents.size})` : ""}`}
          </button>
        ))}
      </div>

      {/* Events */}
      <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
        {displayEvents.map((event, i) => {
          const sel = selectedEvents.has(event.id);
          const ds = event.displayStatus || event.status;
          const isActive = ds === "in-progress";
          const isDone = ds === "completed";
          return (
            <div key={event.id} onClick={() => toggleEvent(event.id)} style={{
              padding: "12px 14px", cursor: "pointer", borderRadius: "10px",
              background: isActive ? "rgba(249,115,22,0.06)" : sel ? "rgba(96,165,250,0.04)" : "#0c1322",
              border: isActive ? "1px solid rgba(249,115,22,0.15)" : sel ? "1px solid rgba(96,165,250,0.15)" : "1px solid #131c2e",
              opacity: isDone ? 0.35 : 1, transition: "all 0.2s ease",
              animation: `slideIn 0.3s ease ${Math.min(i * 0.02, 0.4)}s both`,
            }}>
              <div style={{
                display: "flex", justifyContent: "space-between", alignItems: "center",
                marginBottom: (event.minutesAway != null && !isDone && !isActive) ? "4px" : 0,
              }}>
                <div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0 }}>
                  <div style={{
                    width: "18px", height: "18px", borderRadius: "5px",
                    border: sel ? "2px solid #3b82f6" : "1.5px solid #1e293b",
                    background: sel ? "rgba(59,130,246,0.15)" : "transparent",
                    display: "flex", alignItems: "center", justifyContent: "center",
                    fontSize: "10px", color: "#3b82f6", flexShrink: 0,
                  }}>{sel ? "✓" : ""}</div>
                  <ConfidenceDot confidence={event.confidence} />
                  <span style={{
                    fontSize: "13px", color: isDone ? "#475569" : "#e2e8f0",
                    fontFamily: "'Outfit', sans-serif", fontWeight: isActive ? 700 : 500,
                    overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
                  }}>{event.name}</span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
                  {event.startTime && (
                    <span style={{
                      fontFamily: "'IBM Plex Mono', monospace", fontSize: "11px",
                      color: isActive ? "#f97316" : "#475569", fontWeight: isActive ? 600 : 500,
                    }}>{event.startTime}</span>
                  )}
                  <StatusPill status={ds} />
                </div>
              </div>
              {/* ETA line — only shows when scanned */}
              {!isDone && !isActive && event.confidence === "scanning" && (
                <div style={{
                  marginLeft: "50px", fontSize: "11px",
                  color: "#475569",
                  fontFamily: "'IBM Plex Mono', monospace", fontWeight: 500,
                  fontStyle: "italic",
                }}>scanning...</div>
              )}
              {!isDone && !isActive && event.minutesAway != null && event.confidence !== "scanning" && (
                <div style={{
                  marginLeft: "50px", fontSize: "11px",
                  color: ds === "up-next" ? "#3b82f6" : "#94a3b8",
                  fontFamily: "'IBM Plex Mono', monospace", fontWeight: 500,
                  display: "flex", alignItems: "center", gap: "8px",
                }}>
                  <span>{formatMinutesAway(event.minutesAway)}</span>
                  {event.heatsDetected && event.heatsDetected > 1 && (
                    <span style={{
                      fontSize: "9px", color: "#64748b",
                      background: "#0f172a", padding: "1px 5px", borderRadius: "4px",
                      border: "1px solid #1e293b",
                    }}>{event.heatsDetected} heats</span>
                  )}
                  {event.predictedETA && (
                    <span style={{ color: "#475569" }}>
                      est. {formatTime(event.predictedETA)}
                    </span>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {filterMode === "all" && selectedEvents.size === 0 && events.length > 0 && (
        <p style={{ textAlign: "center", color: "#334155", fontSize: "11px", marginTop: "20px", fontFamily: "'IBM Plex Mono', monospace" }}>
          Tap events to add them to "My Events"
        </p>
      )}

      <div style={{ marginTop: "32px", paddingTop: "16px", borderTop: "1px solid #131c2e", textAlign: "center" }}>
        <p style={{ fontSize: "10px", color: "#334155", fontFamily: "'IBM Plex Mono', monospace", margin: 0, lineHeight: 1.7 }}>
          Data from HalfMileTiming via Meet Tracker Bridge<br />
          Auto-refreshes every 10 seconds
        </p>
      </div>
    </div>
  );
}

// ============================================================
// MAIN APP
// ============================================================
export default function MeetTracker() {
  const [screen, setScreen] = useState("connect");
  const [meetId, setMeetId] = useState(null);
  const [meetData, setMeetData] = useState(null);
  const [events, setEvents] = useState([]);
  const [lastUpdated, setLastUpdated] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [availableMeets, setAvailableMeets] = useState(null);
  const pollRef = useRef(null);

  const notConfigured = !FIREBASE_DB_URL || FIREBASE_DB_URL.includes("YOUR_FIREBASE");

  // Check for available meets on load
  useEffect(() => {
    if (notConfigured) return;
    listMeetsFromFirebase().then(setAvailableMeets);
  }, [notConfigured]);

  const fetchAndUpdate = useCallback(async (id) => {
    const data = await fetchMeetFromFirebase(id);
    if (data && data.events) {
      setMeetData(data);
      setEvents(data.events);
      setLastUpdated(data.lastUpdated || Date.now());
      return true;
    }
    return false;
  }, []);

  const handleConnect = useCallback(async (id) => {
    setLoading(true);
    setError(null);
    const ok = await fetchAndUpdate(id);
    if (ok) {
      setMeetId(id);
      setScreen("live");
      pollRef.current = setInterval(() => fetchAndUpdate(id), 10000);
    } else {
      setError("No data found for that meet. Make sure the Bridge extension is running and has scraped the meet page.");
    }
    setLoading(false);
  }, [fetchAndUpdate]);

  const handleDisconnect = useCallback(() => {
    if (pollRef.current) clearInterval(pollRef.current);
    setScreen("connect");
    setMeetId(null);
    setMeetData(null);
    setEvents([]);
    listMeetsFromFirebase().then(setAvailableMeets);
  }, []);

  useEffect(() => () => { if (pollRef.current) clearInterval(pollRef.current); }, []);

  if (notConfigured) {
    return (
      <div style={{ minHeight: "100vh", background: "#080d19", color: "#f8fafc", fontFamily: "'Outfit', sans-serif" }}>
        <link href="https://fonts.googleapis.com/css2?family=Outfit:wght@400;500;600;700;800;900&family=IBM+Plex+Mono:wght@400;500;600;700&display=swap" rel="stylesheet" />
        <div style={{ maxWidth: "480px", margin: "0 auto", padding: "20px" }}>
          <SetupScreen />
        </div>
      </div>
    );
  }

  return (
    <div style={{ minHeight: "100vh", background: "#080d19", color: "#f8fafc", fontFamily: "'Outfit', sans-serif" }}>
      <link href="https://fonts.googleapis.com/css2?family=Outfit:wght@400;500;600;700;800;900&family=IBM+Plex+Mono:wght@400;500;600;700&display=swap" rel="stylesheet" />
      <div style={{ maxWidth: "480px", margin: "0 auto", padding: "20px" }}>
        {screen === "connect" && (
          <ConnectScreen onConnect={handleConnect} loading={loading} error={error} availableMeets={availableMeets} />
        )}
        {screen === "live" && (
          <LiveTracker meetId={meetId} meetData={meetData} events={events} lastUpdated={lastUpdated} onDisconnect={handleDisconnect} />
        )}
      </div>
    </div>
  );
}
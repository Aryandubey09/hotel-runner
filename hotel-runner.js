
/**
 * Azzurro Hotels - Hotel Automation
 * Requires Node.js 18+
 */

const BASE = "https://ai-interview.azzurrohotels.com/api/hotel/v1";
const KEY = process.env.HOTEL_API_KEY;
const POLL_MS = 2000;

if (!KEY) {
  console.error("Please set HOTEL_API_KEY first.");
  process.exit(1);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const norm = v => String(v ?? "").toLowerCase().trim();

async function api(method, path, body) {
  const options = {
    method,
    headers: {
      Authorization: `Bearer ${KEY}`,
      "Content-Type": "application/json"
    }
  };

  if (body !== undefined) {
    options.body = JSON.stringify(body);
  }

  const res = await fetch(BASE + path, options);
  const raw = await res.text();

  let data;
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    data = { raw };
  }

  if (!res.ok) {
    throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(data)}`);
  }

  return data;
}

function list(payload, key) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.[key])) return payload[key];
  if (Array.isArray(payload?.data)) return payload.data;
  return [];
}

function roomNumber(r) {
  return Number(r.room ?? r.room_number ?? r.number);
}

function floorOf(r) {
  return Number(r.floor ?? Math.floor(roomNumber(r) / 100));
}

function roomRank(value) {
  const t = norm(value);
  if (t.includes("family")) return 3;
  if (t.includes("double") || t.includes("twin")) return 2;
  if (t.includes("single")) return 1;
  return 0;
}

function rankRoom(r) {
  const type = roomRank(r.type ?? r.room_type);
  if (type) return type;

  const last = roomNumber(r) % 10;
  if (last === 5) return 3;
  if (last === 3 || last === 4) return 2;
  if (last === 1 || last === 2) return 1;
  return 0;
}

function preferences(comment) {
  const c = norm(comment);
  return {
    floor1: /ground floor|first floor|floor 1|step.?free|wheelchair|mobility/.test(c),
    floor4: /top floor|highest floor|floor 4/.test(c),
    quiet: /quiet|away from (the )?lift|away from (the )?elevator|not near/.test(c),
    nearLift: /near (the )?lift|near (the )?elevator/.test(c)
  };
}

function chooseRoom(booking, rooms) {
  const required = roomRank(booking.room_type);
  const pref = preferences(booking.comment);

  const available = rooms.filter(r => {
    const occupied = r.occupied_by != null &&
      r.occupied_by !== "" && r.occupied_by !== false;

    const clean = r.clean === true || norm(r.clean) === "true";
    const cleaner = r.cleaner_inside === true ||
      norm(r.cleaner_inside) === "true";

    return !occupied &&
      clean &&
      !cleaner &&
      rankRoom(r) >= required &&
      (!booking.step_free || floorOf(r) === 1) &&
      (!pref.floor1 || floorOf(r) === 1) &&
      (!pref.floor4 || floorOf(r) === 4);
  });

  available.sort((a, b) => {
    const upgradeA = rankRoom(a) - required;
    const upgradeB = rankRoom(b) - required;

    if (upgradeA !== upgradeB) return upgradeA - upgradeB;

    if (pref.floor4) return floorOf(b) - floorOf(a);

    return floorOf(a) - floorOf(b) ||
      roomNumber(a) - roomNumber(b);
  });

  return available[0] || null;
}

let cursor = 0;
const arrivals = new Set();
const replied = new Set();
const cleaningStarted = new Set();
const repairStarted = new Set();
let repairBusy = false;

function bookingId(b) {
  return b.booking_id ?? b.bookingId ?? b.id;
}

async function allocate(id) {
  const [rp, bp] = await Promise.all([
    api("GET", "/rooms"),
    api("GET", "/bookings")
  ]);

  const rooms = list(rp, "rooms");
  const bookings = list(bp, "bookings");

  const booking = bookings.find(
    b => String(bookingId(b)) === String(id)
  );

  if (!booking) {
    console.log("Booking not found yet:", id);
    return false;
  }

  const existing = rooms.find(r =>
    String(r.occupied_by) === String(booking.guest) ||
    String(r.occupied_by) === String(id)
  );

  if (existing) return true;

  const selected = chooseRoom(booking, rooms);

  if (!selected) {
    console.log("No suitable clean room yet:", id);
    return false;
  }

  await api("POST", "/assign", {
    booking_id: id,
    room: selected.room
  });

  console.log("ROOM ASSIGNED:", id, "->", selected.room);
  return true;
}

function classify(text) {
  const t = norm(text);
  const topics = [];

  const safety =
    /hurt|injur|unsafe|danger|fire|smoke|gas smell|electric shock|locked in|emergency|allerg|medical|bleed/.test(t);

  const refund =
    /refund|money back|charge back|compensation|reimburse/.test(t);

  const broken =
    /broken|not working|does not work|leak|no hot water|no water|air.?con|heater|toilet|shower|light|lock/.test(t);

  if (broken) topics.push("room_problem");
  if (/noise|loud|party/.test(t)) topics.push("noise");
  if (/late arrival|arriving late|after midnight|delayed/.test(t)) topics.push("late_arrival");
  if (/early check.?in|check.?in early|arrive early/.test(t)) topics.push("early_checkin");
  if (refund) topics.push("refund");
  if (/lost|left behind|missing|forgot/.test(t)) topics.push("lost_property");
  if (safety) topics.push("safety");

  if (
    topics.length === 0 ||
    /\?|what|when|where|how|can i|could you/.test(t)
  ) {
    topics.push("question");
  }

  let reply =
    "Thank you for your message. We have received it and our hotel team will follow up shortly.";

  if (safety) {
    reply =
      "Your safety is our priority. Please move away from immediate danger and contact the front desk immediately. We are escalating this to the manager for urgent attention.";
  } else if (refund) {
    reply =
      "Thank you for raising this. I have passed your refund request to the hotel manager for review. I cannot approve or promise a refund.";
  } else if (broken) {
    reply =
      "Thank you for reporting the room issue. We have logged it and requested maintenance. Please contact the front desk if the issue becomes urgent or affects your safety.";
  } else if (topics.includes("noise")) {
    reply =
      "We are sorry about the disturbance. We will ask the hotel team to investigate the noise. Please let the front desk know if it continues.";
  } else if (topics.includes("late_arrival")) {
    reply =
      "Thank you for informing us about your late arrival. We have noted your message.";
  } else if (topics.includes("early_checkin")) {
    reply =
      "Early check-in depends on room availability. Please contact the front desk for confirmation.";
  } else if (topics.includes("lost_property")) {
    reply =
      "Thank you for informing us. We have passed your lost-property query to the hotel team. Please share a description of the item.";
  }

  return {
    topics: [...new Set(topics)],
    escalate: safety || refund,
    reply,
    broken
  };
}

async function handleMessage(d) {
  const id = d.message_id ?? d.id;

  if (id == null || replied.has(String(id))) return;

  const result = classify(d.text ?? d.message ?? "");

  try {
    await api("POST", "/reply", {
      message_id: id,
      text: result.reply,
      topics: result.topics,
      escalate: result.escalate
    });

    replied.add(String(id));
    console.log("MESSAGE REPLIED:", id);
  } catch (e) {
    console.error("REPLY ERROR:", e.message);
  }

  if (result.broken && d.booking_id != null) {
    const bp = await api("GET", "/bookings");
    const bookings = list(bp, "bookings");

    const booking = bookings.find(
      b => String(bookingId(b)) === String(d.booking_id)
    );

    if (booking?.room != null) {
      const room = String(booking.room);

      if (!repairStarted.has(room)) {
        repairQueue.push(booking.room);
        repairStarted.add(room);
      }
    }
  }
}

const repairQueue = [];

async function processEvents() {
  const payload = await api(
    "GET",
    `/events?after=${cursor}`
  );

  const events = list(payload, "events");

  for (const e of events) {
    const id = Number(e.event_id ?? e.id ?? 0);
    if (id > cursor) cursor = id;

    const d = e.data ?? {};
    const type = norm(e.type);

    if (type === "guest.arrived") {
      const bid = d.booking_id ?? d.bookingId;
      if (bid != null) arrivals.add(String(bid));
      console.log("GUEST ARRIVED:", bid);
    }

    if (type === "guest.checked_out") {
      console.log("GUEST CHECKED OUT:", d.room);
    }

    if (type === "message.received") {
      await handleMessage(d);
    }

    if (type === "cleaning.finished") {
      cleaningStarted.delete(String(d.room));
      console.log("CLEANING FINISHED:", d.room);
    }

    if (type === "repair.finished") {
      repairStarted.delete(String(d.room));
      repairBusy = false;
      console.log("REPAIR FINISHED:", d.room);
    }

    if (type === "notice") {
      console.log("\n========== HOTEL NOTICE ==========");
      console.log(d.text ?? d.message ?? JSON.stringify(d));
      console.log("ACTION REQUIRED: Read the notice and deadline.");
      console.log("==================================\n");
    }
  }
}

async function cleanRooms() {
  const payload = await api("GET", "/rooms");
  const rooms = list(payload, "rooms");

  let active = rooms.filter(r =>
    r.cleaner_inside === true ||
    norm(r.cleaner_inside) === "true"
  ).length;

  for (const r of rooms) {
    if (active >= 2) break;

    const dirty = r.clean === false || norm(r.clean) === "false";
    const occupied = r.occupied_by != null &&
      r.occupied_by !== "" &&
      r.occupied_by !== false;

    const room = String(r.room);

    if (
      dirty &&
      !occupied &&
      !r.cleaner_inside &&
      !cleaningStarted.has(room)
    ) {
      try {
        await api("POST", "/clean", { room: r.room });
        cleaningStarted.add(room);
        active++;
        console.log("CLEANING STARTED:", room);
      } catch (e) {
        console.error("CLEAN ERROR:", e.message);
      }
    }
  }
}

async function startRepair() {
  if (repairBusy || repairQueue.length === 0) return;

  const room = repairQueue[0];

  try {
    await api("POST", "/repair", { room });
    repairQueue.shift();
    repairBusy = true;
    console.log("REPAIR STARTED:", room);
  } catch (e) {
    console.error("REPAIR ERROR:", e.message);
  }
}

async function main() {
  console.log("AZZURRO HOTEL AUTOMATION STARTED");
  console.log("Keep this terminal open.");

  while (true) {
    try {
      const status = await api("GET", "/status");

      await processEvents();

      for (const id of [...arrivals]) {
        try {
          const done = await allocate(id);
          if (done) arrivals.delete(id);
        } catch (e) {
          console.error("ALLOCATION ERROR:", e.message);
        }
      }

      await cleanRooms();
      await startRepair();

      console.log(
        "Hotel time:",
        status.hotel_time ?? status.data?.hotel_time ?? "Running",
        "| Arrivals waiting:",
        arrivals.size,
        "| Repair queue:",
        repairQueue.length
      );

      if (
        status.status === "finished" ||
        status.finished === true ||
        status.day_finished === true
      ) {
        console.log("HOTEL DAY FINISHED");
        break;
      }
    } catch (e) {
      console.error("MAIN LOOP ERROR:", e.message);
    }

    await sleep(POLL_MS);
  }
}

main().catch(console.error);

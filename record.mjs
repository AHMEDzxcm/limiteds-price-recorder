// Limiteds Tracker 24/7 price recorder.
// Runs once an hour (GitHub Actions). For every item the game has ever tracked
// (keys "h_<id>" in LimitedPriceHistory_v1) it reads the live price from the public
// Roblox catalog and appends an hourly + daily point in exactly the format the game uses.
// It also refreshes the shared "movers" list so Top gainers / Biggest drops work
// even when nobody is in the game.
//
// Env:
//   ROBLOX_API_KEY  Open Cloud key with data store read/list/create/update on the universe
//   UNIVERSE_ID     defaults to the Limiteds Tracker universe
//   DRY_RUN=1       print what would be written, write nothing
//   IDS=1,2,3       only these items (handy with DRY_RUN; skips listing keys)
//   NOTIFY_MESSAGE_ID  id of the price-alert notification string from Creator Dashboard.
//                      When set, players whose price alerts hit get a Roblox notification
//                      (phone app + website). Unset = alerts only show inside the game.

const API_KEY = process.env.ROBLOX_API_KEY || "";
const UNIVERSE = process.env.UNIVERSE_ID || "10780998137";
const DRY = process.env.DRY_RUN === "1";

// Must match LimitedTrackerShared.
const HISTORY_STORE = "LimitedPriceHistory_v1";
const MOVERS_STORE = "LimitedMovers_v1";
const ALERTS_STORE = "LimitedAlerts_v1";
const NOTIFY_ID = process.env.NOTIFY_MESSAGE_ID || "";
const HISTORY_STEP = 3600;
const HOURLY_KEEP = 336;
const DAILY_KEEP = 730;
const MAX_REAL_PRICE = 50_000_000;

const DS = `https://apis.roblox.com/cloud/v2/universes/${UNIVERSE}/data-stores`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ------------------------------------------------------------------ HTTP helpers
async function request(method, url, { body, headers = {}, okStatuses = [], backoff = 1500 } = {}) {
	for (let attempt = 1; attempt <= 6; attempt++) {
		let res;
		try {
			res = await fetch(url, {
				method,
				headers: { "content-type": "application/json", ...headers },
				body: body === undefined ? undefined : JSON.stringify(body),
			});
		} catch (e) {
			if (attempt === 6) throw e;
			await sleep(1000 * attempt);
			continue;
		}
		if (res.ok || okStatuses.includes(res.status)) return res;
		if (res.status === 429 || res.status >= 500) {
			const wait = Number(res.headers.get("retry-after")) * 1000 || backoff * attempt;
			await sleep(wait);
			continue;
		}
		return res; // caller handles other errors
	}
	throw new Error(`${method} ${url} kept failing`);
}

const ds = (method, path, opts = {}) =>
	request(method, `${DS}/${path}`, { ...opts, headers: { "x-api-key": API_KEY, ...(opts.headers || {}) } });

// ------------------------------------------------------------------ data stores (Open Cloud v2)
async function listKeys(store) {
	// The game saves in the default "global" scope; the unscoped list returned nothing.
	const keys = new Set();
	for (const base of [`${encodeURIComponent(store)}/scopes/global/entries`, `${encodeURIComponent(store)}/entries`]) {
		let token = "";
		do {
			const res = await ds("GET", `${base}?maxPageSize=256${token ? `&pageToken=${encodeURIComponent(token)}` : ""}`);
			if (!res.ok) throw new Error(`list ${store}: ${res.status} ${await res.text()}`);
			const j = await res.json();
			for (const e of j.dataStoreEntries || []) {
				const id = String(e.id || e.path || "").split("/").pop();
				if (id) keys.add(id);
			}
			token = j.nextPageToken || "";
		} while (token);
		if (keys.size) break;
	}
	return [...keys];
}

async function getEntry(store, key) {
	const res = await ds("GET", `${encodeURIComponent(store)}/entries/${encodeURIComponent(key)}`, { okStatuses: [404] });
	if (res.status === 404) return null;
	if (!res.ok) throw new Error(`get ${key}: ${res.status} ${await res.text()}`);
	const j = await res.json();
	return { value: j.value, etag: j.etag };
}

// Returns true when written, false on an etag clash (someone else wrote first).
async function putEntry(store, key, value, etag) {
	const body = { value };
	if (etag) body.etag = etag;
	const res = await ds("PATCH", `${encodeURIComponent(store)}/entries/${encodeURIComponent(key)}?allowMissing=true`, {
		body,
		okStatuses: [409, 412],
	});
	if (res.status === 409 || res.status === 412) return false;
	if (!res.ok) {
		const text = await res.text();
		if (/etag|precondition|aborted/i.test(text)) return false;
		throw new Error(`write ${key}: ${res.status} ${text}`);
	}
	return true;
}

// Read, change, write; retried if a game server writes the same key at the same time.
async function updateEntry(store, key, change) {
	for (let attempt = 1; attempt <= 4; attempt++) {
		const cur = await getEntry(store, key);
		const next = change(cur ? cur.value : null);
		if (next === undefined) return "skipped";
		if (DRY) return "dry";
		if (await putEntry(store, key, next, cur && cur.etag)) return "written";
		await sleep(300 * attempt);
	}
	return "gave up";
}

// ------------------------------------------------------------------ prices (public catalog)
let csrf = "";
async function catalogDetails(ids) {
	const out = new Map();
	for (let i = 0; i < ids.length; i += 100) {
		// Negative ids are bundles (limited heads / bodies), same as in the game.
		const items = ids.slice(i, i + 100).map((id) => (id < 0 ? { itemType: "Bundle", id: -id } : { itemType: "Asset", id }));
		for (let attempt = 1; attempt <= 5; attempt++) {
			let res;
			try {
				res = await request("POST", "https://catalog.roblox.com/v1/catalog/items/details", {
					body: { items },
					headers: csrf ? { "x-csrf-token": csrf } : {},
					okStatuses: [403],
					backoff: 12000, // Roblox throttles GitHub's servers; back off hard (12s, 24s, 36s...)
				});
			} catch (e) {
				log(`catalog batch skipped: ${e.message}`);
				break;
			}
			if (res.status === 403 && res.headers.get("x-csrf-token")) {
				csrf = res.headers.get("x-csrf-token");
				continue;
			}
			if (!res.ok) {
				log(`catalog batch failed: ${res.status}`);
				break;
			}
			for (const it of (await res.json()).data || []) out.set(it.itemType === "Bundle" ? -Number(it.id) : Number(it.id), it);
			break;
		}
		await sleep(5000);
	}
	return out;
}

// Always track the most popular limiteds too, so their graphs fill even before
// anyone opens them in the game.
async function popularLimiteds() {
	const lists = [
		{ q: "sortType=1&creatorTargetId=1&creatorType=User", pages: 2 }, // most favorited Roblox-made limiteds
		{ q: "sortType=1", pages: 1 }, // most favorited limiteds overall
		{ q: "sortType=2", pages: 1 }, // best selling limiteds
	];
	const ids = new Set();
	for (const l of lists) {
		let cursor = "";
		for (let p = 0; p < l.pages; p++) {
			const path = `/v1/search/items?category=All&salesTypeFilter=2&limit=120&${l.q}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
			// Roblox rate-limits catalog search from GitHub; fall back to roproxy, and a
			// page that still fails is skipped, never fatal.
			let j;
			for (const host of ["https://catalog.roblox.com", "https://catalog.roproxy.com"]) {
				try {
					const res = await request("GET", host + path);
					if (res.ok) { j = await res.json(); break; }
				} catch (e) { /* try the next host */ }
			}
			if (!j) { log(`popular list skipped: ${l.q}`); break; }
			for (const it of j.data || []) ids.add(it.itemType === "Bundle" ? -Number(it.id) : Number(it.id));
			cursor = j.nextPageCursor || "";
			await sleep(3000);
			if (!cursor) break;
		}
	}
	return [...ids];
}

// Same rules as the game's valueOf / restrictionsOf.
function isLimited(it) {
	return (it.itemRestrictions || []).some((r) => r === "Limited" || r === "LimitedUnique" || r === "Collectible");
}
function valueOf(it) {
	let value;
	if (it.hasResellers && Number(it.lowestResalePrice) > 0) value = Number(it.lowestResalePrice);
	const price = Number(it.price) || 0;
	if (!it.isOffSale && Number(it.unitsAvailableForConsumption) > 0 && price > 0) {
		value = value !== undefined ? Math.min(value, price) : price;
	}
	return value;
}

// ------------------------------------------------------------------ history format (matches appendPoint in LimitedTrackerServer)
function appendPoint(data, value, now) {
	const hb = now - (now % HISTORY_STEP);
	const h = data.h;
	if (h.length >= 2 && h[h.length - 2] === hb) h[h.length - 1] = value;
	else h.push(hb, value);
	while (h.length > HOURLY_KEEP * 2) h.splice(0, 2);
	const db = now - (now % 86400);
	const d = data.d;
	if (d.length >= 2 && d[d.length - 2] === db) d[d.length - 1] = value;
	else d.push(db, value);
	while (d.length > DAILY_KEEP * 2) d.splice(0, 2);
	data.s = data.s || now;
}

function valueAt(data, t) {
	let found;
	for (let i = 0; i < data.h.length; i += 2) {
		if (data.h[i] <= t) found = data.h[i + 1];
		else break;
	}
	if (found !== undefined) return [found, true];
	for (let i = 0; i < data.d.length; i += 2) {
		if (data.d[i] <= t) found = data.d[i + 1];
		else break;
	}
	if (found !== undefined) return [found, true];
	return [data.h[1], false];
}

const asList = (v) => (Array.isArray(v) ? v : v && typeof v === "object" ? Object.values(v) : []);

// ------------------------------------------------------------------ price alerts (same rules as CheckAlerts in LimitedTrackerServer)
// u_<userId> = { l: [{ i: itemId, k: "b"|"a", p: price, n?: copy name, s?: sell target }], t }
// f_<userId> = { "<i>|<k>|<p>": firedAt, ... }  (shared with the game, so nothing fires twice)
const ruleKey = (r) => `${r.i}|${r.k}|${r.p}`;
const commas = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

async function sendNotification(userId, rule, item, value) {
	const what = rule.s ? `${item.name} (${rule.n || "your copy"})` : item.name;
	const res = await request("POST", `https://apis.roblox.com/cloud/v2/users/${userId}/notifications`, {
		headers: { "x-api-key": API_KEY },
		body: {
			source: { universe: `universes/${UNIVERSE}` },
			payload: {
				message_id: NOTIFY_ID,
				type: "MOMENT",
				parameters: {
					item: { string_value: what.slice(0, 60) },
					price: { string_value: commas(value) },
				},
				join_experience: { launch_data: `item:${rule.i}` },
				analytics_data: { category: rule.s ? "Sell target" : "Price alert" },
			},
		},
		okStatuses: [400, 403, 404],
	});
	if (!res.ok) log(`notify ${userId}: ${res.status} ${(await res.text()).slice(0, 200)}`);
	return res.ok;
}

async function checkAlerts(details, now) {
	let keys;
	try { keys = (await listKeys(ALERTS_STORE)).filter((k) => /^u_\d+$/.test(k)); }
	catch (e) { log(`alerts: ${e.message}`); return; }
	if (keys.length === 0) { log("alerts: none set"); return; }
	const users = [];
	for (const k of keys) {
		const e = await getEntry(ALERTS_STORE, k);
		const rules = asList(e && e.value && e.value.l).filter((r) => r && Number.isFinite(r.i) && Number.isFinite(r.p));
		if (rules.length) users.push({ id: k.slice(2), rules });
	}
	const need = [...new Set(users.flatMap((u) => u.rules.map((r) => r.i)))].filter((id) => !details.has(id));
	if (need.length) for (const [id, it] of await catalogDetails(need)) details.set(id, it);
	const counts = { users: users.length, hit: 0, sent: 0 };
	for (const u of users) {
		const hits = [];
		for (const r of u.rules) {
			const it = details.get(r.i);
			const v = it && isLimited(it) ? valueOf(it) : undefined;
			if (!v || v > MAX_REAL_PRICE) continue;
			if ((r.k === "b" && v <= r.p) || (r.k === "a" && v >= r.p)) hits.push({ r, it, v });
		}
		if (!hits.length) continue;
		let newly = [];
		const res = await updateEntry(ALERTS_STORE, `f_${u.id}`, (old) => {
			const f = old && typeof old === "object" && !Array.isArray(old) ? old : {};
			newly = hits.filter((h) => !f[ruleKey(h.r)]);
			if (!newly.length) return undefined;
			for (const h of newly) f[ruleKey(h.r)] = now;
			return f;
		});
		if (!newly.length || (res !== "written" && res !== "dry")) continue;
		counts.hit += newly.length;
		// Roblox allows about one notification per player per day; send the first hit.
		if (NOTIFY_ID && !DRY) {
			const h = newly[0];
			if (await sendNotification(u.id, h.r, h.it, h.v)) counts.sent++;
		} else if (DRY) log(`  would notify ${u.id}: ${newly[0].it.name} ${newly[0].r.k} ${newly[0].r.p}`);
	}
	log("alerts:", JSON.stringify(counts), NOTIFY_ID ? "" : "(NOTIFY_MESSAGE_ID not set: in-game only)");
}

// ------------------------------------------------------------------ main
async function main() {
	if (!API_KEY && !DRY) throw new Error("ROBLOX_API_KEY is not set");
	const now = Math.floor(Date.now() / 1000);
	const hb = now - (now % HISTORY_STEP);

	let ids;
	if (process.env.IDS) ids = process.env.IDS.split(",").map((s) => Number(s.trim())).filter(Boolean);
	else {
		const keys = API_KEY ? await listKeys(HISTORY_STORE) : [];
		const known = keys.filter((k) => /^h_-?\d+$/.test(k)).map((k) => Number(k.slice(2)));
		const popular = await popularLimiteds();
		ids = [...new Set([...known, ...popular])];
		log(`${known.length} items the game tracks + ${popular.length} popular limiteds`);
	}
	// Shuffle so that if Roblox blocks one batch, it's different items each hour.
	for (let i = ids.length - 1; i > 0; i--) {
		const k = Math.floor(Math.random() * (i + 1));
		[ids[i], ids[k]] = [ids[k], ids[i]];
	}
	log(`${ids.length} tracked items`);

	const details = await catalogDetails(ids);
	log(`${details.size} prices fetched`);

	const counts = {};
	const movers = {};
	const queue = ids.slice();
	async function worker() {
		while (queue.length) {
			const id = queue.shift();
			const it = details.get(id);
			if (!it || !isLimited(it)) { counts.noPrice = (counts.noPrice || 0) + 1; continue; }
			const value = valueOf(it);
			if (!value || value > MAX_REAL_PRICE) { counts.noPrice = (counts.noPrice || 0) + 1; continue; }
			let finalData;
			let result;
			if (API_KEY) {
				result = await updateEntry(HISTORY_STORE, `h_${id}`, (old) => {
					const data = old && typeof old === "object" ? old : {};
					data.h = asList(data.h);
					data.d = asList(data.d);
					delete data.loadedAt;
					finalData = data;
					if (data.h.length >= 2 && data.h[data.h.length - 2] === hb) return undefined; // the game already recorded this hour
					appendPoint(data, value, now);
					return data;
				});
			} else {
				result = "dry";
				finalData = { h: [], d: [] };
				appendPoint(finalData, value, now);
			}
			counts[result] = (counts[result] || 0) + 1;
			if (DRY) log(`  ${id} ${it.name}: ${value} -> ${result}`);
			// Movers entry, same shape as the game's noteMover.
			if (finalData) {
				const [p24, full] = valueAt(finalData, now - 86400);
				if (full && p24 > 0) movers[String(id)] = { n: it.name, v: value, p: p24, t: now };
			}
		}
	}
	await Promise.all(Array.from({ length: 4 }, worker));
	log("history:", JSON.stringify(counts));

	const moverCount = Object.keys(movers).length;
	if (API_KEY && moverCount > 0) {
		const r = await updateEntry(MOVERS_STORE, "movers", (old) => {
			const m = old && typeof old === "object" && !Array.isArray(old) ? old : {};
			Object.assign(m, movers);
			const list = Object.entries(m).filter(([, e]) => now - (e.t || 0) < 2 * 86400);
			list.sort((a, b) => (b[1].t || 0) - (a[1].t || 0));
			return Object.fromEntries(list.slice(0, 2000)); // same cap as the game
		});
		log(`movers (${moverCount}): ${r}`);
	} else {
		log(`movers: ${moverCount} with a full day of data`);
	}

	if (API_KEY && !process.env.IDS) await checkAlerts(details, now);
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});

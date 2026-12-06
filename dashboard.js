const TICKER_URL = "https://api.exchange.coinbase.com/products/BTC-USD/ticker";
const STATS_URL = "https://api.exchange.coinbase.com/products/BTC-USD/stats";
const CANDLES_URL = "https://api.exchange.coinbase.com/products/BTC-USD/candles";
const WEATHER_URL =
  "https://api.open-meteo.com/v1/forecast?latitude=28.03&longitude=-80.59&current=temperature_2m,weather_code&daily=sunrise,sunset&temperature_unit=fahrenheit&timezone=America%2FNew_York&forecast_days=1";

// Coinbase public REST allows 10 requests/second per IP. The PC and the Pi
// share that budget, and the ticker response is cached for about 1 second,
// so the price polls once a second. The 24-hour open is one stats request
// every 10 seconds. The day line is one 5-minute candle request per minute.
// A timer settles each request even if the browser never rejects a stalled
// fetch. A separate watchdog restarts a stale poll and reloads the page.
const TICK_MS = 1_000;
const STATS_MS = 10_000;
const CANDLE_MS = 60_000;
const FETCH_TIMEOUT_MS = 10_000;
const PRICE_STALE_MS = 60_000;
const PRICE_RELOAD_MS = 3 * 60_000;
const CANDLE_STALE_MS = 3 * 60_000;
const WEATHER_STALE_MS = 25 * 60_000;
const PHOTO_STALE_MS = 90_000;
const PHOTO_RELOAD_MS = 4 * 60_000;
const WATCH_MS = 15_000;
const VERSION_MS = 3 * 60_000;
const RELOAD_COOLDOWN_MS = 15 * 60_000;
const TICK_BACKOFF_MAX_MS = 10_000;
const STATS_BACKOFF_MAX_MS = 5 * 60_000;
const CANDLE_BACKOFF_MAX_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const CANDLE_GRANULARITY = 300;

// Open-Meteo's current block steps every 15 minutes, and the free tier is
// fine with far more than this. Ten minutes stays well under the limit.
const WEATHER_MS = 10 * 60_000;
const WEATHER_BACKOFF_MAX_MS = 30 * 60_000;

const CONDITION_WORD = {
  sun: "Clear",
  cloud: "Cloudy",
  rain: "Rain",
  snow: "Snow",
  lightning: "Storm",
};

const dateEl = document.getElementById("date");
const hourEl = document.getElementById("time-hour");
const minuteEl = document.getElementById("time-minute");
const secondEl = document.getElementById("time-second");
const periodEl = document.getElementById("time-period");
const tempEl = document.getElementById("temp");
const conditionsEl = document.getElementById("conditions");
const iconEl = document.getElementById("weather-icon");
const priceEl = document.getElementById("price");
const changeEl = document.getElementById("change");
const chartEl = document.getElementById("btc-day");
const sunriseEl = document.getElementById("sunrise");
const sunsetEl = document.getElementById("sunset");
const moonShape = document.getElementById("moon-shape");
const fullMoonEl = document.getElementById("full-moon");
const fullMoonWaitEl = document.getElementById("full-moon-wait");

const dateFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
});

const timeFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
});

const fullMoonFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  weekday: "short",
  month: "short",
  day: "numeric",
});

const easternDay = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function paintClock() {
  try {
    const now = new Date();
    dateEl.textContent = dateFormat.format(now);
    const parts = timeFormat.formatToParts(now);
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (part.type === "hour") {
        hourEl.textContent = part.value;
      } else if (part.type === "minute") {
        minuteEl.textContent = part.value;
      } else if (part.type === "second") {
        secondEl.textContent = part.value;
      } else if (part.type === "dayPeriod") {
        periodEl.textContent = ` ${part.value}`;
      }
    }
  } finally {
    const delay = 1000 - (Date.now() % 1000);
    window.setTimeout(paintClock, delay);
  }
}

paintClock();

let tickDelay = TICK_MS;
let statsDelay = STATS_MS;
let weatherDelay = WEATHER_MS;
let candleDelay = CANDLE_MS;
let latest = null;
let open = null;
let dayCloses = [];
const startedAt = Date.now();
let originReachable = false;
let originCheckedAt = 0;
let versionCheckBusy = false;
let lastStaleReload = 0;

function makeLoop() {
  return {
    gen: 0,
    abort: new AbortController(),
    okAt: 0,
    lastRestart: 0,
  };
}

const priceLoop = makeLoop();
const statsLoop = makeLoop();
const weatherLoop = makeLoop();
const candleLoop = makeLoop();
const photoLoop = makeLoop();

function fetchWithTimeout(url, timeoutMs, parentSignal) {
  const limit = timeoutMs > 0 ? timeoutMs : FETCH_TIMEOUT_MS;
  const controller = new AbortController();
  const onParent = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort();
    } else {
      parentSignal.addEventListener("abort", onParent);
    }
  }
  const request = fetch(url, { cache: "no-store", signal: controller.signal });
  let timer = 0;
  const timeout = new Promise((_, reject) => {
    timer = window.setTimeout(() => {
      controller.abort();
      reject(new Error("timeout"));
    }, limit);
  });
  const stopped = new Promise((_, reject) => {
    if (!parentSignal) {
      return;
    }
    if (parentSignal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    parentSignal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  request.catch(() => {});
  timeout.catch(() => {});
  stopped.catch(() => {});
  return Promise.race([request, timeout, stopped]).finally(() => {
    window.clearTimeout(timer);
    if (parentSignal) {
      parentSignal.removeEventListener("abort", onParent);
    }
  });
}

function readBody(response, timeoutMs) {
  const limit = timeoutMs > 0 ? timeoutMs : FETCH_TIMEOUT_MS;
  let timer = 0;
  const incoming = response.json();
  const timeout = new Promise((_, reject) => {
    timer = window.setTimeout(() => {
      if (response.body && typeof response.body.cancel === "function") {
        response.body.cancel().catch(() => {});
      }
      reject(new Error("body"));
    }, limit);
  });
  incoming.catch(() => {});
  timeout.catch(() => {});
  return Promise.race([incoming, timeout]).finally(() => {
    window.clearTimeout(timer);
  });
}

function retryAfterMs(response) {
  if (!response || !response.headers || !response.headers.get) {
    return 0;
  }
  const raw = response.headers.get("retry-after");
  if (!raw) {
    return 0;
  }
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }
  const when = Date.parse(raw);
  if (Number.isFinite(when)) {
    return Math.max(0, when - Date.now());
  }
  return 0;
}

function nextDelay(current, floor, ceiling, response) {
  const safeFloor = floor > 0 ? floor : 1_000;
  const safeCeiling = ceiling >= safeFloor ? ceiling : safeFloor;
  const base = Number.isFinite(current) && current > 0 ? current : safeFloor;
  const wait = retryAfterMs(response);
  if (response && response.status === 429) {
    const retry = wait > 0 ? wait : Math.max(base * 2, safeFloor * 2);
    return Math.min(Math.max(retry, safeFloor), safeCeiling);
  }
  if (response && !response.ok) {
    return Math.min(Math.max(base * 2, safeFloor), safeCeiling);
  }
  return safeFloor;
}

function formatThousands(amount) {
  const truncated = Math.trunc(amount / 100) / 10;
  return `$${truncated.toFixed(1)}K`;
}

function renderChange() {
  if (latest == null || open == null || open === 0) {
    changeEl.textContent = "";
    changeEl.className = "";
    return;
  }
  const delta = latest - open;
  const percent = Math.abs(delta / open);
  const text = `${(Math.round(percent * 1000) / 10).toFixed(1)}%`;
  if (delta > 0) {
    changeEl.textContent = `↑ ${text}`;
    changeEl.className = "up";
  } else if (delta < 0) {
    changeEl.textContent = `↓ ${text}`;
    changeEl.className = "down";
  } else {
    changeEl.textContent = text;
    changeEl.className = "";
  }
}

function iconKind(code) {
  if (code === 0 || code === 1) {
    return "sun";
  }
  if (code === 95 || code === 96 || code === 99) {
    return "lightning";
  }
  if (code === 71 || code === 73 || code === 75 || code === 77 || code === 85 || code === 86) {
    return "snow";
  }
  if ((code >= 51 && code <= 67) || code === 80 || code === 81 || code === 82) {
    return "rain";
  }
  return "cloud";
}

function showIcon(kind) {
  for (const group of iconEl.querySelectorAll("[data-kind]")) {
    const on = group.getAttribute("data-kind") === kind;
    group.toggleAttribute("hidden", !on);
    group.style.display = on ? "inline" : "none";
  }
}

function formatSun(value) {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/.exec(String(value));
  if (!match) {
    return "";
  }
  let hour = Number(match[2]);
  const suffix = hour >= 12 ? "PM" : "AM";
  hour = hour % 12 || 12;
  return `${hour}:${match[3]} ${suffix}`;
}

function paintSun(el, value) {
  const text = formatSun(value);
  const parts = text.split(":");
  if (parts.length !== 2) {
    el.textContent = text;
    return;
  }
  const colon = document.createElement("span");
  colon.className = "colon";
  colon.textContent = ":";
  el.replaceChildren(parts[0], colon, parts[1]);
}

async function tick() {
  const loop = priceLoop;
  const gen = loop.gen;
  let response = null;
  try {
    response = await fetchWithTimeout(TICKER_URL, FETCH_TIMEOUT_MS, loop.abort.signal);
    if (!response.ok) {
      tickDelay = nextDelay(tickDelay, TICK_MS, TICK_BACKOFF_MAX_MS, response);
    } else {
      const data = await readBody(response, FETCH_TIMEOUT_MS);
      const amount = Number(data.price);
      if (!Number.isFinite(amount)) {
        throw new Error("price");
      }
      latest = amount;
      priceEl.textContent = formatThousands(amount);
      loop.okAt = Date.now();
      tickDelay = TICK_MS;
      renderChange();
      try {
        drawDay();
      } catch {
        // A chart draw failure should not slow the price.
      }
    }
  } catch {
    tickDelay = nextDelay(tickDelay, TICK_MS, TICK_BACKOFF_MAX_MS, response);
  } finally {
    if (gen === loop.gen) {
      window.setTimeout(tick, tickDelay);
    }
  }
}

async function loadStats() {
  const loop = statsLoop;
  const gen = loop.gen;
  let response = null;
  try {
    response = await fetchWithTimeout(STATS_URL, FETCH_TIMEOUT_MS, loop.abort.signal);
    if (!response.ok) {
      statsDelay = nextDelay(statsDelay, STATS_MS, STATS_BACKOFF_MAX_MS, response);
    } else {
      const data = await readBody(response, FETCH_TIMEOUT_MS);
      const amount = Number(data.open);
      if (!Number.isFinite(amount)) {
        throw new Error("open");
      }
      open = amount;
      loop.okAt = Date.now();
      statsDelay = STATS_MS;
      renderChange();
    }
  } catch {
    statsDelay = nextDelay(statsDelay, STATS_MS, STATS_BACKOFF_MAX_MS, response);
  } finally {
    if (gen === loop.gen) {
      window.setTimeout(loadStats, statsDelay);
    }
  }
}

async function loadWeather() {
  const loop = weatherLoop;
  const gen = loop.gen;
  let response = null;
  try {
    response = await fetchWithTimeout(WEATHER_URL, FETCH_TIMEOUT_MS, loop.abort.signal);
    if (!response.ok) {
      weatherDelay = nextDelay(weatherDelay, WEATHER_MS, WEATHER_BACKOFF_MAX_MS, response);
    } else {
      const data = await readBody(response, FETCH_TIMEOUT_MS);
      const current = data.current || {};
      const daily = data.daily || {};
      const temp = Number(current.temperature_2m);
      const code = Number(current.weather_code);
      const sunrise = Array.isArray(daily.sunrise) ? daily.sunrise[0] : "";
      const sunset = Array.isArray(daily.sunset) ? daily.sunset[0] : "";
      if (!Number.isFinite(temp) || !Number.isFinite(code)) {
        throw new Error("weather");
      }
      const kind = iconKind(code);
      tempEl.textContent = `${Math.round(temp)}°`;
      conditionsEl.textContent = CONDITION_WORD[kind];
      showIcon(kind);
      paintSun(sunriseEl, sunrise);
      paintSun(sunsetEl, sunset);
      loop.okAt = Date.now();
      weatherDelay = WEATHER_MS;
    }
  } catch {
    weatherDelay = nextDelay(weatherDelay, WEATHER_MS, WEATHER_BACKOFF_MAX_MS, response);
  } finally {
    if (gen === loop.gen) {
      window.setTimeout(loadWeather, weatherDelay);
    }
  }
}

function drawDay() {
  const points = dayCloses.slice();
  if (latest != null) {
    points.push({ t: Date.now() / 1000, v: latest });
  }
  const width = window.innerWidth;
  const height = window.innerHeight;
  if (width < 2 || height < 2 || points.length < 2) {
    chartEl.replaceChildren();
    return;
  }
  let min = points[0].v;
  let max = points[0].v;
  let t0 = points[0].t;
  let t1 = points[0].t;
  for (let i = 1; i < points.length; i += 1) {
    const point = points[i];
    if (point.v < min) min = point.v;
    if (point.v > max) max = point.v;
    if (point.t < t0) t0 = point.t;
    if (point.t > t1) t1 = point.t;
  }
  const span = max - min || 1;
  const timeSpan = t1 - t0 || 1;
  const band = 0.50;
  const padY = (height * (1 - band)) / 2;
  const usable = height * band;
  let d = "";
  for (let i = 0; i < points.length; i += 1) {
    const point = points[i];
    const x = ((point.t - t0) / timeSpan) * width;
    const y = padY + (1 - (point.v - min) / span) * usable;
    d += `${i === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`;
    if (i !== points.length - 1) {
      d += " ";
    }
  }
  let path = chartEl.querySelector(".line");
  if (!path) {
    path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("class", "line");
    chartEl.appendChild(path);
  }
  path.setAttribute("d", d);
  chartEl.setAttribute("viewBox", `0 0 ${width} ${height}`);
}

async function loadCandles() {
  const loop = candleLoop;
  const gen = loop.gen;
  let response = null;
  try {
    const end = new Date();
    const start = new Date(end.getTime() - DAY_MS);
    const url = `${CANDLES_URL}?granularity=${CANDLE_GRANULARITY}&start=${encodeURIComponent(start.toISOString())}&end=${encodeURIComponent(end.toISOString())}`;
    response = await fetchWithTimeout(url, FETCH_TIMEOUT_MS, loop.abort.signal);
    if (!response.ok) {
      candleDelay = nextDelay(candleDelay, CANDLE_MS, CANDLE_BACKOFF_MAX_MS, response);
    } else {
      const rows = await readBody(response, FETCH_TIMEOUT_MS);
      if (!Array.isArray(rows) || rows.length === 0) {
        throw new Error("candles");
      }
      const startSec = start.getTime() / 1000;
      const closes = [];
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i];
        const t = Number(row[0]);
        const close = Number(row[4]);
        if (Number.isFinite(t) && t >= startSec && Number.isFinite(close)) {
          closes.push({ t, v: close });
        }
      }
      if (closes.length < 2) {
        throw new Error("candles");
      }
      closes.sort((a, b) => a.t - b.t);
      dayCloses = closes;
      loop.okAt = Date.now();
      candleDelay = CANDLE_MS;
      drawDay();
    }
  } catch {
    candleDelay = nextDelay(candleDelay, CANDLE_MS, CANDLE_BACKOFF_MAX_MS, response);
  } finally {
    if (gen === loop.gen) {
      window.setTimeout(loadCandles, candleDelay);
    }
  }
}

window.addEventListener("resize", drawDay);

function staleFor(okAt) {
  return Date.now() - (okAt || startedAt);
}

function restartLoop(loop, start) {
  loop.gen += 1;
  loop.abort.abort();
  loop.abort = new AbortController();
  loop.lastRestart = Date.now();
  start();
}

function kick(loop, staleMs, resetDelay, start) {
  if (staleFor(loop.okAt) < staleMs) {
    return;
  }
  if (Date.now() - loop.lastRestart < staleMs) {
    return;
  }
  resetDelay();
  restartLoop(loop, start);
}

function pageVersion() {
  const meta = document.querySelector('meta[name="artpi-version"]');
  return meta ? meta.getAttribute("content") || "" : "";
}

function devPreview() {
  const host = location.hostname;
  const version = pageVersion();
  return host === "127.0.0.1" || host === "localhost" || host === "" || version === "__ARTPI_VERSION__" || version === "";
}

function stored(key) {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function store(key, value) {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    // A blocked storage write still leaves the in-memory cooldown.
  }
}

function reloadPage(stamp) {
  const url = new URL(location.href);
  url.searchParams.set("v", stamp);
  location.replace(url.href);
}

function reloadStale() {
  if (devPreview() || !originReachable || Date.now() - originCheckedAt > VERSION_MS + 30_000) {
    return;
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return;
  }
  const remembered = Number(stored("artpi-stale-at") || 0);
  const previous = Math.max(lastStaleReload, remembered);
  if (Date.now() - previous < RELOAD_COOLDOWN_MS) {
    return;
  }
  lastStaleReload = Date.now();
  store("artpi-stale-at", String(lastStaleReload));
  reloadPage(`fresh-${lastStaleReload}`);
}

function reloadForVersion(sha) {
  if (sha === pageVersion()) {
    return;
  }
  const seen = stored("artpi-saw-version");
  const seenAt = Number(stored("artpi-version-at") || 0);
  if (seen === sha && Date.now() - seenAt < RELOAD_COOLDOWN_MS) {
    return;
  }
  store("artpi-saw-version", sha);
  store("artpi-version-at", String(Date.now()));
  reloadPage(sha);
}

function versionUrl() {
  const url = new URL("version.txt", location.href);
  url.searchParams.set("t", String(Date.now()));
  return url.href;
}

function checkVersion() {
  if (devPreview()) {
    return;
  }
  if (versionCheckBusy) {
    window.setTimeout(checkVersion, VERSION_MS);
    return;
  }
  versionCheckBusy = true;
  const failTimer = window.setTimeout(() => {
    versionCheckBusy = false;
    originReachable = false;
  }, FETCH_TIMEOUT_MS + 2_000);
  fetchWithTimeout(versionUrl(), FETCH_TIMEOUT_MS)
    .then((response) => {
      if (!response.ok) {
        throw new Error("version");
      }
      return readBodyText(response);
    })
    .then((text) => {
      window.clearTimeout(failTimer);
      const sha = String(text || "").trim();
      originReachable = /^[0-9a-f]{40}$/.test(sha);
      originCheckedAt = Date.now();
      if (originReachable) {
        reloadForVersion(sha);
      }
    })
    .catch(() => {
      window.clearTimeout(failTimer);
      originReachable = false;
    })
    .finally(() => {
      versionCheckBusy = false;
    });
  window.setTimeout(checkVersion, VERSION_MS);
}

function readBodyText(response) {
  let timer = 0;
  const incoming = response.text();
  const timeout = new Promise((_, reject) => {
    timer = window.setTimeout(() => {
      if (response.body && typeof response.body.cancel === "function") {
        response.body.cancel().catch(() => {});
      }
      reject(new Error("body"));
    }, FETCH_TIMEOUT_MS);
  });
  incoming.catch(() => {});
  timeout.catch(() => {});
  return Promise.race([incoming, timeout]).finally(() => {
    window.clearTimeout(timer);
  });
}

function watchFreshness() {
  try {
    kick(priceLoop, PRICE_STALE_MS, () => {
      tickDelay = TICK_MS;
    }, tick);
    kick(statsLoop, PRICE_STALE_MS, () => {
      statsDelay = STATS_MS;
    }, loadStats);
    kick(candleLoop, CANDLE_STALE_MS, () => {
      candleDelay = CANDLE_MS;
    }, loadCandles);
    kick(weatherLoop, WEATHER_STALE_MS, () => {
      weatherDelay = WEATHER_MS;
    }, loadWeather);
    if (staleFor(photoLoop.okAt) > PHOTO_STALE_MS && Date.now() - photoLoop.lastRestart >= PHOTO_STALE_MS) {
      photoLoop.lastRestart = Date.now();
      if (photoUrls.length) {
        photoStarted = true;
        restartLoop(photoLoop, advancePhoto);
      }
      maybeRefillPhotos();
    }
    if (staleFor(priceLoop.okAt) > PRICE_RELOAD_MS || staleFor(candleLoop.okAt) > CANDLE_STALE_MS * 2 || staleFor(weatherLoop.okAt) > WEATHER_STALE_MS + WEATHER_MS || staleFor(photoLoop.okAt) > PHOTO_RELOAD_MS) {
      reloadStale();
    }
  } finally {
    window.setTimeout(watchFreshness, WATCH_MS);
  }
}

tick();
loadStats();
loadWeather();
loadCandles();
watchFreshness();
window.setTimeout(checkVersion, 20_000);

const MOON_EPOCH = 2451550.09766;
const MOON_MONTH = 29.530588861;
const UNIX_JD = 2440587.5;

function sinDeg(deg) {
  return Math.sin((deg * Math.PI) / 180);
}

function deltaTMillis(year) {
  const t = year - 2000;
  return (62.92 + 0.32217 * t + 0.005589 * t * t) * 1000;
}

function fromJde(jde) {
  const utc = (jde - UNIX_JD) * 86400000;
  return new Date(utc - deltaTMillis(new Date(utc).getUTCFullYear()));
}

function lunarK(date) {
  return (date.getTime() / 86400000 + UNIX_JD - MOON_EPOCH) / MOON_MONTH;
}

function phaseJde(k, kind) {
  const T = k / 1236.85;
  const T2 = T * T;
  const T3 = T2 * T;
  const T4 = T3 * T;
  const jde = MOON_EPOCH + MOON_MONTH * k + 0.00015437 * T2 - 0.00000015 * T3 + 0.00000000073 * T4;
  const E = 1 - 0.002516 * T - 0.0000074 * T2;
  const E2 = E * E;
  const M = 2.5534 + 29.1053567 * k - 0.0000014 * T2 - 0.00000011 * T3;
  const Mp = 201.5643 + 385.81693528 * k + 0.0107582 * T2 + 0.00001238 * T3 - 0.000000058 * T4;
  const F = 160.7108 + 390.67050284 * k - 0.0016118 * T2 - 0.00000227 * T3 + 0.000000011 * T4;
  const Om = 124.7746 - 1.56375588 * k + 0.0020672 * T2 + 0.00000215 * T3;
  const adj =
    kind === "new"
      ? -0.4072 * sinDeg(Mp) +
        0.17241 * E * sinDeg(M) +
        0.01608 * sinDeg(2 * Mp) +
        0.01039 * sinDeg(2 * F) +
        0.00739 * E * sinDeg(Mp - M) -
        0.00514 * E * sinDeg(Mp + M) +
        0.00208 * E2 * sinDeg(2 * M) -
        0.00111 * sinDeg(Mp - 2 * F) -
        0.00057 * sinDeg(Mp + 2 * F) +
        0.00056 * E * sinDeg(2 * Mp + M) -
        0.00042 * sinDeg(3 * Mp) +
        0.00042 * E * sinDeg(M + 2 * F) +
        0.00038 * E * sinDeg(M - 2 * F) -
        0.00024 * E * sinDeg(2 * Mp - M) -
        0.00017 * sinDeg(Om) -
        0.00007 * sinDeg(Mp + 2 * M) +
        0.00004 * sinDeg(2 * Mp - 2 * F) +
        0.00004 * sinDeg(3 * M) +
        0.00003 * sinDeg(Mp + M - 2 * F) +
        0.00003 * sinDeg(2 * Mp + 2 * F) -
        0.00003 * sinDeg(Mp + M + 2 * F) +
        0.00003 * sinDeg(Mp - M + 2 * F) -
        0.00002 * sinDeg(Mp - M - 2 * F) -
        0.00002 * sinDeg(3 * Mp + M) +
        0.00002 * sinDeg(4 * Mp)
      : -0.40614 * sinDeg(Mp) +
        0.17302 * E * sinDeg(M) +
        0.01614 * sinDeg(2 * Mp) +
        0.01043 * sinDeg(2 * F) +
        0.00734 * E * sinDeg(Mp - M) -
        0.00514 * E * sinDeg(Mp + M) +
        0.00209 * E2 * sinDeg(2 * M) -
        0.00111 * sinDeg(Mp - 2 * F) -
        0.00057 * sinDeg(Mp + 2 * F) +
        0.00056 * E * sinDeg(2 * Mp + M) -
        0.00042 * sinDeg(3 * Mp) +
        0.00042 * E * sinDeg(M + 2 * F) +
        0.00038 * E * sinDeg(M - 2 * F) -
        0.00024 * E * sinDeg(2 * Mp - M) -
        0.00017 * sinDeg(Om) -
        0.00007 * sinDeg(Mp + 2 * M) +
        0.00004 * sinDeg(2 * Mp - 2 * F) +
        0.00004 * sinDeg(3 * M) +
        0.00003 * sinDeg(Mp + M - 2 * F) +
        0.00003 * sinDeg(2 * Mp + 2 * F) -
        0.00003 * sinDeg(Mp + M + 2 * F) +
        0.00003 * sinDeg(Mp - M + 2 * F) -
        0.00002 * sinDeg(Mp - M - 2 * F) -
        0.00002 * sinDeg(3 * Mp + M) +
        0.00002 * sinDeg(4 * Mp);
  const extras = [
    [299.77 + 0.107408 * k - 0.009173 * T2, 0.000325],
    [251.88 + 0.016321 * k, 0.000165],
    [251.83 + 26.651886 * k, 0.000164],
    [349.42 + 36.412478 * k, 0.000126],
    [84.66 + 18.206239 * k, 0.00011],
    [141.74 + 53.303771 * k, 0.000062],
    [207.14 + 2.453732 * k, 0.00006],
    [154.84 + 7.30686 * k, 0.000056],
    [34.52 + 27.261239 * k, 0.000047],
    [207.19 + 0.121824 * k, 0.000042],
    [291.34 + 1.844379 * k, 0.00004],
    [161.72 + 24.198154 * k, 0.000037],
    [239.56 + 25.513099 * k, 0.000035],
    [331.55 + 3.592518 * k, 0.000023],
  ];
  let extra = 0;
  for (let i = 0; i < extras.length; i += 1) {
    extra += extras[i][1] * sinDeg(extras[i][0]);
  }
  return jde + adj + extra;
}

function nextFullMoon(date) {
  const k0 = lunarK(date);
  let k = Math.floor(k0) + 0.5;
  let when = fromJde(phaseJde(k, "full"));
  if (when.getTime() <= date.getTime()) {
    k += 1;
    when = fromJde(phaseJde(k, "full"));
  }
  return when;
}

function moonPhase(date) {
  const k0 = lunarK(date);
  let kNew = Math.floor(k0);
  let born = fromJde(phaseJde(kNew, "new"));
  if (born.getTime() > date.getTime()) {
    kNew -= 1;
    born = fromJde(phaseJde(kNew, "new"));
  }
  const full = fromJde(phaseJde(kNew + 0.5, "full"));
  const next = fromJde(phaseJde(kNew + 1, "new"));
  const t = date.getTime();
  if (t < full.getTime()) {
    return 0.5 * ((t - born.getTime()) / (full.getTime() - born.getTime()));
  }
  return 0.5 + 0.5 * ((t - full.getTime()) / (next.getTime() - full.getTime()));
}

function moonPath(phase) {
  const p = ((phase % 1) + 1) % 1;
  const cx = 50;
  const cy = 50;
  const r = 46;
  if (p < 0.008 || p > 0.992) {
    return "";
  }
  const k = Math.cos(p * Math.PI * 2);
  const num = (value) => (Math.round(value * 100) / 100).toString();
  const top = num(cy - r);
  const bottom = num(cy + r);
  if (p <= 0.5) {
    const rx = Math.abs(k) * r;
    const sweep = k < 0 ? 0 : 1;
    const back = rx < 0.4 ? `L ${cx} ${top}` : `A ${num(rx)} ${r} 0 0 ${sweep} ${cx} ${top}`;
    return `M ${cx} ${top} A ${r} ${r} 0 0 0 ${cx} ${bottom} ${back} Z`;
  }
  const bulge = -k;
  const rx = Math.abs(bulge) * r;
  const sweep = bulge < 0 ? 0 : 1;
  const back = rx < 0.4 ? `L ${cx} ${top}` : `A ${num(rx)} ${r} 0 0 ${sweep} ${cx} ${top}`;
  return `M ${cx} ${top} A ${r} ${r} 0 0 1 ${cx} ${bottom} ${back} Z`;
}

let moonKey = "";

function easternMidnightUtc(date) {
  const parts = easternDay.formatToParts(date);
  let year = 0;
  let month = 0;
  let day = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
  }
  return Date.UTC(year, month - 1, day);
}

function daysUntilFullMoon(now, when) {
  return Math.round((easternMidnightUtc(when) - easternMidnightUtc(now)) / 86_400_000);
}

function fullMoonWaitCopy(days) {
  if (days <= 0) return "today";
  if (days === 1) return "tomorrow";
  return `in ${days} days`;
}

function paintMoon() {
  try {
    const now = new Date();
    const when = nextFullMoon(now);
    const path = moonPath(moonPhase(now));
    const dateText = fullMoonFormat.format(when);
    const waitText = fullMoonWaitCopy(daysUntilFullMoon(now, when));
    const key = `${path}|${dateText}|${waitText}`;
    if (key !== moonKey) {
      moonKey = key;
      moonShape.setAttribute("d", path);
      fullMoonEl.textContent = dateText;
      fullMoonWaitEl.textContent = waitText;
    }
  } finally {
    window.setTimeout(paintMoon, 60_000);
  }
}

paintMoon();

const PHOTO_EVERY_MS = 20_000;
const PHOTO_FADE_MS = 4_000;
const WIKI_API = "https://commons.wikimedia.org/w/api.php";
const NASA_API = "https://images-api.nasa.gov/search";
const PHOTO_LOAD_MS = 8_000;
const PHOTO_RETRY_MS = 5_000;
const PHOTO_POOL_GAP_MS = 1_100;
const WIKI_CATEGORIES = [
  "Featured pictures of landscapes",
  "Quality images of landscapes",
  "Featured pictures of mountains",
  "Quality images of mountains",
  "Quality images of waterfalls",
  "Earth from space",
  "Featured pictures of forests",
  "Quality images of glaciers",
  "Featured pictures of clouds",
  "Featured pictures of volcanoes",
  "Featured pictures of aurora",
  "Featured pictures of galaxies",
  "Underwater photographs of fish",
  "Featured pictures of lakes",
  "Quality images of lakes",
  "Featured pictures of caves",
  "Featured pictures of lightning",
  "Featured pictures of snow",
  "Featured pictures of ice",
  "Featured pictures of coral",
  "Underwater photographs of corals",
];
const NASA_QUERIES = [
  "galaxy",
  "nebula",
  "aurora borealis",
  "jupiter",
  "saturn",
  "mars surface",
  "sahara",
  "grand canyon",
  "earth from space",
  "hurricane",
  "glacier",
  "ocean",
  "forest",
  "desert",
  "moon surface",
  "milky way",
  "volcano",
  "coral reef",
  "iceberg",
  "lightning",
  "canyon",
  "underwater",
  "storm clouds",
  "snow landscape",
  "cave",
  "wildlife",
  "birds",
];
const WIKI_BLOCK =
  /\b(people|persons?|portraits?|hands?|crowds?|astronauts?|cosmonauts?|spacesuits?|selfies?|tourists?|divers?|swimmers?|children|child|kids|cities|city|urban|streets?|buildings?|villages?|towns?|churches?|temples?|mosques?|cathedrals?|skylines?|palaces?|castles?|statues?|skyscrapers?)\b/i;
const NASA_BLOCK = /\b(astronauts?|cosmonauts?|spacesuits?|selfies?|tourists?|divers?|swimmers?|crowds?|people|persons?|portraits?|hands?|children|child|kids)\b/i;
const NASA_NOT_PHOTO = /\b(diagrams?|illustrations?|schematics?|animations?|artist'?s? concepts?|charts?|maps?|logos?|posters?|graphs?|stud(y|ies))\b/i;

const photoA = document.getElementById("photo-a");
const photoB = document.getElementById("photo-b");
let photoUrls = [];
let photoCursor = 0;
let photoFront = photoA;
let photoBack = photoB;
let photoStarted = false;

function shufflePhotos(list) {
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const swap = list[i];
    list[i] = list[j];
    list[j] = swap;
  }
  return list;
}

function addPhotoUrls(found) {
  const seen = new Set(photoUrls);
  const fresh = [];
  for (let i = 0; i < found.length; i += 1) {
    const url = found[i];
    if (!seen.has(url)) {
      seen.add(url);
      fresh.push(url);
    }
  }
  if (!fresh.length) {
    return;
  }
  const upcoming = photoUrls.slice(photoCursor);
  photoUrls = photoUrls.slice(0, photoCursor).concat(shufflePhotos(upcoming.concat(fresh)));
}

function preloadPhoto(url, signal) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    let timer = 0;
    let settled = false;
    let onAbort = () => {};
    const finish = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      window.clearTimeout(timer);
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      img.onload = null;
      img.onerror = null;
      if (error) {
        img.src = "";
        reject(error);
        return;
      }
      resolve(url);
    };
    onAbort = () => finish(new Error("aborted"));
    if (signal) {
      if (signal.aborted) {
        finish(new Error("aborted"));
        return;
      }
      signal.addEventListener("abort", onAbort);
    }
    timer = window.setTimeout(() => finish(new Error("photo")), PHOTO_LOAD_MS);
    img.onload = () => finish();
    img.onerror = () => finish(new Error("photo"));
    img.src = url;
  });
}

async function takePhotoUrl(signal) {
  const attempts = Math.min(2, photoUrls.length);
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (signal && signal.aborted) {
      return "";
    }
    const url = photoUrls[photoCursor % photoUrls.length];
    photoCursor += 1;
    try {
      return await preloadPhoto(url, signal);
    } catch {
      if (signal && signal.aborted) {
        return "";
      }
    }
  }
  return "";
}

function showPhoto(url) {
  photoFront.style.zIndex = "0";
  photoBack.style.zIndex = "1";
  photoBack.src = url;
  photoBack.classList.add("is-shown");
  const outgoing = photoFront;
  const incoming = photoBack;
  window.setTimeout(() => {
    outgoing.classList.add("no-fade");
    outgoing.classList.remove("is-shown");
    void outgoing.offsetWidth;
    outgoing.classList.remove("no-fade");
  }, PHOTO_FADE_MS);
  photoFront = incoming;
  photoBack = outgoing;
}

async function advancePhoto() {
  const loop = photoLoop;
  const gen = loop.gen;
  let shown = false;
  try {
    const url = await takePhotoUrl(loop.abort.signal);
    if (gen !== loop.gen) {
      return;
    }
    if (url) {
      showPhoto(url);
      loop.okAt = Date.now();
      shown = true;
    }
  } catch {
    // A failed load retries below while this generation is still current.
  } finally {
    if (gen === loop.gen) {
      window.setTimeout(() => {
        if (gen === loop.gen) {
          advancePhoto();
        }
      }, shown ? PHOTO_EVERY_MS : PHOTO_RETRY_MS);
    }
  }
}

function startPhotos() {
  if (photoStarted || !photoUrls.length) {
    return;
  }
  photoStarted = true;
  advancePhoto();
}

async function fetchWikiCategory(name) {
  const url = new URL(WIKI_API);
  url.searchParams.set("action", "query");
  url.searchParams.set("format", "json");
  url.searchParams.set("origin", "*");
  url.searchParams.set("generator", "categorymembers");
  url.searchParams.set("gcmtitle", `Category:${name}`);
  url.searchParams.set("gcmtype", "file");
  url.searchParams.set("gcmlimit", "50");
  url.searchParams.set("prop", "imageinfo");
  url.searchParams.set("iiprop", "mime|size|url|extmetadata");
  url.searchParams.set("iiurlwidth", "1920");
  url.searchParams.set("iiextmetadatafilter", "Categories");
  const response = await fetchWithTimeout(url, FETCH_TIMEOUT_MS);
  if (!response.ok) {
    throw new Error("wiki");
  }
  const data = await readBody(response, FETCH_TIMEOUT_MS);
  const pages = data.query && data.query.pages ? Object.values(data.query.pages) : [];
  const found = [];
  for (let i = 0; i < pages.length; i += 1) {
    const page = pages[i];
    const info = page.imageinfo && page.imageinfo[0];
    if (!info || !info.thumburl || !/^image\/(jpeg|png|webp)$/.test(info.mime)) {
      continue;
    }
    if ((info.width || 0) < 1280 || (info.height || 0) < 720 || info.width < info.height) {
      continue;
    }
    const categories = String(
      info.extmetadata && info.extmetadata.Categories && info.extmetadata.Categories.value || "",
    ).replace(/<[^>]+>/g, " ");
    if (WIKI_BLOCK.test(`${page.title} ${categories}`)) {
      continue;
    }
    found.push(info.thumburl);
  }
  return found;
}

function nasaImageUrl(item) {
  const links = Array.isArray(item.links) ? item.links : [];
  const images = [];
  for (let i = 0; i < links.length; i += 1) {
    const link = links[i];
    if (link.render === "image" && typeof link.href === "string" && /\.jpe?g($|\?)/i.test(link.href)) {
      images.push(link);
    }
  }
  const fit = images.filter((link) => {
    const width = link.width || 0;
    const height = link.height || 0;
    const size = link.size || 0;
    return width >= 1280 && height >= 720 && width >= height && size > 0 && size <= 1_600_000;
  });
  fit.sort((a, b) => b.width - a.width);
  if (fit.length) {
    return fit[0].href;
  }
  const roomy = images.filter((link) => {
    const width = link.width || 0;
    const height = link.height || 0;
    const size = link.size || 0;
    return width >= 1280 && height >= 720 && width >= height && size > 1_600_000 && size <= 4_000_000;
  });
  roomy.sort((a, b) => a.size - b.size);
  if (roomy.length) {
    return roomy[0].href;
  }
  return "";
}

async function fetchNasaQuery(query) {
  const url = new URL(NASA_API);
  url.searchParams.set("media_type", "image");
  url.searchParams.set("page_size", "100");
  url.searchParams.set("q", query);
  const response = await fetchWithTimeout(url, FETCH_TIMEOUT_MS);
  if (!response.ok) {
    throw new Error("nasa");
  }
  const data = await readBody(response, FETCH_TIMEOUT_MS);
  const items = data.collection && Array.isArray(data.collection.items) ? data.collection.items : [];
  const found = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const meta = item.data && item.data[0];
    if (!meta) {
      continue;
    }
    const keywords = Array.isArray(meta.keywords) ? meta.keywords : [];
    const blob = `${meta.title || ""} ${meta.description || ""} ${keywords.join(" ")}`;
    const keywordHit = keywords.some((keyword) => /^(people|person|astronauts?|crew|crowds?)$/i.test(keyword));
    if (keywordHit || NASA_BLOCK.test(blob) || NASA_NOT_PHOTO.test(blob)) {
      continue;
    }
    const imageUrl = nasaImageUrl(item);
    if (imageUrl) {
      found.push(imageUrl);
    }
  }
  return found;
}

let photoPoolBusy = false;
let photoPoolAt = 0;
let photoRefillTimer = 0;

function photoJobs(names, queries) {
  return names.map((name) => () => fetchWikiCategory(name)).concat(
    queries.map((query) => () => fetchNasaQuery(query)),
  );
}

async function runPhotoJobs(jobs) {
  const failed = [];
  for (let i = 0; i < jobs.length; i += 1) {
    try {
      addPhotoUrls(await jobs[i]());
    } catch {
      failed.push(jobs[i]);
    }
    if (!photoStarted && photoUrls.length >= 12) {
      startPhotos();
    }
    await new Promise((resolve) => {
      window.setTimeout(resolve, PHOTO_POOL_GAP_MS);
    });
  }
  return failed;
}

function schedulePhotoRefill(jobs, delay) {
  window.clearTimeout(photoRefillTimer);
  photoRefillTimer = window.setTimeout(() => {
    loadPhotoJobs(jobs);
  }, delay);
}

async function loadPhotoJobs(jobs) {
  if (photoPoolBusy || !jobs.length) {
    return;
  }
  photoPoolBusy = true;
  let failed = [];
  try {
    failed = await runPhotoJobs(jobs);
  } finally {
    photoPoolBusy = false;
    photoPoolAt = Date.now();
  }
  if (!photoStarted && photoUrls.length) {
    startPhotos();
  }
  if (failed.length) {
    schedulePhotoRefill(failed, 60_000);
    return;
  }
  if (!photoUrls.length) {
    schedulePhotoRefill(photoJobs(WIKI_CATEGORIES, NASA_QUERIES), 60_000);
  }
}

function maybeRefillPhotos() {
  if (photoPoolBusy) {
    return;
  }
  if (photoUrls.length >= 12 && photoPoolAt && Date.now() - photoPoolAt < 10 * 60_000) {
    return;
  }
  loadPhotoJobs(photoJobs(WIKI_CATEGORIES, NASA_QUERIES));
}

function loadPhotoPool() {
  loadPhotoJobs(photoJobs(WIKI_CATEGORIES, NASA_QUERIES));
}

loadPhotoPool();

window.addEventListener("online", () => {
  tickDelay = TICK_MS;
  statsDelay = STATS_MS;
  candleDelay = CANDLE_MS;
  if (staleFor(priceLoop.okAt) > TICK_MS * 5) {
    restartLoop(priceLoop, tick);
  }
  if (staleFor(statsLoop.okAt) > STATS_MS) {
    restartLoop(statsLoop, loadStats);
  }
  if (!photoUrls.length) {
    loadPhotoPool();
    return;
  }
  if (staleFor(photoLoop.okAt) > PHOTO_RETRY_MS) {
    photoStarted = true;
    restartLoop(photoLoop, advancePhoto);
  }
});

const TAP_GAP_MS = 600;
const TAP_COUNT = 5;
let tapTimes = [];
let activePointer = -1;
const ignoredPointers = new Set();

function noteScreenTap(times, now) {
  const last = times.length ? times[times.length - 1] : 0;
  const next = last && now - last > TAP_GAP_MS ? [] : times.slice();
  next.push(now);
  if (next.length >= TAP_COUNT) {
    return { times: [], reload: true };
  }
  return { times: next, reload: false };
}

window.addEventListener("pointerdown", (event) => {
  if (activePointer !== -1 || (event.pointerType === "mouse" && event.button !== 0)) {
    ignoredPointers.add(event.pointerId);
    return;
  }
  activePointer = event.pointerId;
});

window.addEventListener("pointerup", (event) => {
  if (ignoredPointers.has(event.pointerId)) {
    ignoredPointers.delete(event.pointerId);
    return;
  }
  if (event.pointerId !== activePointer) {
    return;
  }
  activePointer = -1;
  const now = Date.now();
  const tap = noteScreenTap(tapTimes, now);
  tapTimes = tap.times;
  if (tap.reload) {
    reloadPage(`tap-${now}`);
  }
});

window.addEventListener("pointercancel", (event) => {
  ignoredPointers.delete(event.pointerId);
  if (event.pointerId === activePointer) {
    activePointer = -1;
  }
});

const GLOW_ENABLED = false;
const glow = document.getElementById("glow");
const GLOW_VERT = `#version 300 es
void main() {
  float id = float(gl_VertexID);
  gl_Position = vec4(id == 1.0 ? 3.0 : -1.0, id == 2.0 ? 3.0 : -1.0, 0.0, 1.0);
}`;
const GLOW_FRAG = `#version 300 es
precision highp float;
uniform vec2 uRes;
uniform float uTime;
out vec4 fragColor;

vec3 linearOklch(float L, float C, float Hdeg) {
  float h = Hdeg * 0.01745329251;
  float a = C * cos(h);
  float bb = C * sin(h);
  float l_ = L + 0.3963377774 * a + 0.2158037573 * bb;
  float m_ = L - 0.1055613458 * a - 0.0638541728 * bb;
  float s_ = L - 0.0894841775 * a - 1.2914855480 * bb;
  float l = l_ * l_ * l_;
  float m = m_ * m_ * m_;
  float s = s_ * s_ * s_;
  return vec3(
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
  );
}

bool inGamut(vec3 c) {
  return c.r >= 0.0 && c.r <= 1.0 && c.g >= 0.0 && c.g <= 1.0 && c.b >= 0.0 && c.b <= 1.0;
}

float fitChroma(float L, float Hdeg) {
  float lo = 0.0;
  float hi = 0.34;
  for (int i = 0; i < 8; i++) {
    float mid = 0.5 * (lo + hi);
    if (inGamut(linearOklch(L, mid, Hdeg))) lo = mid;
    else hi = mid;
  }
  return lo * 0.96;
}

float encode(float c) {
  c = clamp(c, 0.0, 1.0);
  return c <= 0.0031308 ? 12.92 * c : 1.055 * pow(c, 0.4166667) - 0.055;
}

float yellowness(float Hdeg) {
  float h = mod(Hdeg, 360.0);
  return smoothstep(55.0, 90.0, h) * (1.0 - smoothstep(115.0, 155.0, h));
}

void main() {
  vec2 uv = gl_FragCoord.xy / uRes;
  float drift = uTime * 0.035;
  vec2 violet = vec2(0.26 + 0.16 * sin(drift * 0.70 + 1.1), 0.30 + 0.14 * cos(drift * 0.55));
  vec2 pink = vec2(0.70 + 0.15 * sin(drift * 0.62 + 2.2), 0.58 + 0.16 * cos(drift * 0.48 + 1.6));
  vec2 orange = vec2(0.76 + 0.14 * sin(drift * 0.58 + 3.3), 0.24 + 0.13 * cos(drift * 0.66 + 2.4));
  float spin = mod(uTime, 180.0) * 2.0;
  float hDeep = spin;
  float hViolet = spin + 32.48;
  float hPink = spin + 63.84;
  float hOrange = spin + 95.2;
  float wViolet = exp(-dot(uv - violet, uv - violet) * 6.2);
  float wPink = exp(-dot(uv - pink, uv - pink) * 6.2);
  float wOrange = exp(-dot(uv - orange, uv - orange) * 5.6);
  float vividW = wViolet + wPink + wOrange;
  float H = (hViolet * wViolet + hPink * wPink + hOrange * wOrange) / max(vividW, 0.0001);
  float cover = smoothstep(0.06, 0.48, vividW);
  H = mix(hDeep, H, cover);
  float warm = yellowness(H);
  float deepL = mix(0.52, 0.66, warm);
  float vividL = mix(0.66, 0.76, warm);
  float L = mix(deepL, vividL, cover);
  vec3 lin = linearOklch(L, fitChroma(L, H), H);
  vec3 rgb = vec3(encode(lin.r), encode(lin.g), encode(lin.b));
  float y = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  rgb *= min(1.0, 0.78 / max(y, 0.0001));
  fragColor = vec4(rgb, 1.0);
}`;

let glowGl = null;
let glowTime = null;
let glowRes = null;
let glowW = 0;
let glowH = 0;
let glowFrame = 0;

function compileGlow(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function initGlow() {
  glowGl = glow.getContext("webgl2", {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference: "low-power",
  });
  if (!glowGl) {
    return false;
  }
  const vert = compileGlow(glowGl, glowGl.VERTEX_SHADER, GLOW_VERT);
  const frag = compileGlow(glowGl, glowGl.FRAGMENT_SHADER, GLOW_FRAG);
  if (!vert || !frag) {
    glowGl = null;
    return false;
  }
  const program = glowGl.createProgram();
  glowGl.attachShader(program, vert);
  glowGl.attachShader(program, frag);
  glowGl.linkProgram(program);
  if (!glowGl.getProgramParameter(program, glowGl.LINK_STATUS)) {
    glowGl = null;
    return false;
  }
  glowGl.useProgram(program);
  glowTime = glowGl.getUniformLocation(program, "uTime");
  glowRes = glowGl.getUniformLocation(program, "uRes");
  glowW = 0;
  glowH = 0;
  return true;
}

function fitGlow() {
  const scale = Math.min(1, 960 / Math.max(window.innerWidth, 1));
  const nextW = Math.max(2, Math.round(window.innerWidth * scale));
  const nextH = Math.max(2, Math.round(window.innerHeight * scale));
  if (nextW === glowW && nextH === glowH) {
    return;
  }
  glowW = nextW;
  glowH = nextH;
  glow.width = nextW;
  glow.height = nextH;
  glowGl.viewport(0, 0, nextW, nextH);
}

function paintGlow(now) {
  fitGlow();
  glowGl.uniform1f(glowTime, now * 0.001);
  glowGl.uniform2f(glowRes, glowW, glowH);
  glowGl.drawArrays(glowGl.TRIANGLES, 0, 3);
}

function glowLoop(now) {
  paintGlow(now);
  glowFrame = window.requestAnimationFrame(glowLoop);
}

function startGlow() {
  if (document.hidden || !glowGl) {
    return;
  }
  window.cancelAnimationFrame(glowFrame);
  glowFrame = window.requestAnimationFrame(glowLoop);
}

if (GLOW_ENABLED) {
  glow.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    window.cancelAnimationFrame(glowFrame);
    glowGl = null;
  });

  glow.addEventListener("webglcontextrestored", () => {
    if (initGlow()) {
      startGlow();
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      window.cancelAnimationFrame(glowFrame);
      return;
    }
    startGlow();
  });

  if (initGlow()) {
    startGlow();
  }
}

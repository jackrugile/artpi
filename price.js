const TICKER_URL = "https://api.exchange.coinbase.com/products/BTC-USD/ticker";
const CANDLES_URL = "https://api.exchange.coinbase.com/products/BTC-USD/candles";

// Public REST allows 10 requests/second per IP. The PC and the Pi share it,
// so each browser polls the ticker every 250ms (8/s together). One candle
// request per minute is part of that same budget.
const TICK_MS = 250;
const CANDLE_MS = 60_000;
const TICK_BACKOFF_MAX_MS = 10_000;
const CANDLE_BACKOFF_MAX_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;

const priceEl = document.getElementById("price");
const changeEl = document.getElementById("change");
const chartEl = document.getElementById("chart");
const clockDateEl = document.getElementById("clock-date");
const clockTimeEl = document.getElementById("clock-time");

const clockDateFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  weekday: "short",
  month: "short",
  day: "numeric",
});

const clockTimeFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
});

function paintClock() {
  const now = new Date();
  clockDateEl.textContent = clockDateFormat.format(now);
  clockTimeEl.textContent = clockTimeFormat.format(now);
  const delay = 1000 - (Date.now() % 1000);
  window.setTimeout(paintClock, delay);
}

paintClock();

const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const signedUsd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  signDisplay: "always",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const signedPercent = new Intl.NumberFormat("en-US", {
  style: "percent",
  signDisplay: "always",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

let tickDelay = TICK_MS;
let candleDelay = CANDLE_MS;
let latest = null;
let baseline = null;
let series = [];

function nextDelay(current, floor, ceiling, response) {
  const retryAfter = Number(response && response.headers.get("retry-after"));
  if (response && response.status === 429 && Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(Math.max(retryAfter * 1000, current * 2), ceiling);
  }
  return Math.min(Math.max(current * 2, floor * 2), ceiling);
}

function renderChange() {
  if (latest == null || baseline == null || baseline === 0) {
    changeEl.textContent = "";
    changeEl.className = "";
    return;
  }
  const delta = latest - baseline;
  changeEl.textContent = `${signedUsd.format(delta)}   ${signedPercent.format(delta / baseline)}`;
  if (delta > 0) {
    changeEl.className = "up";
  } else if (delta < 0) {
    changeEl.className = "down";
  } else {
    changeEl.className = "";
  }
}

function svgShape(name) {
  return document.createElementNS("http://www.w3.org/2000/svg", name);
}

function draw() {
  const points = series.slice();
  if (latest != null) {
    points.push(latest);
  }
  const width = chartEl.clientWidth;
  const height = chartEl.clientHeight;
  if (width < 2 || height < 2 || points.length < 2) {
    chartEl.replaceChildren();
    return null;
  }

  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min || 1;
  const pad = 16;
  const coords = points.map((value, index) => {
    const x = pad + (index / (points.length - 1)) * (width - pad * 2);
    const y = pad + (1 - (value - min) / span) * (height - pad * 2);
    return [x, y];
  });

  let path = chartEl.querySelector(".line");
  if (!path) {
    path = svgShape("path");
    path.setAttribute("class", "line");
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "white");
    path.setAttribute("stroke-width", "2.5");
    path.setAttribute("stroke-linejoin", "round");
    path.setAttribute("stroke-linecap", "round");
    chartEl.appendChild(path);
  }
  path.setAttribute(
    "d",
    coords
      .map((point, index) => `${index === 0 ? "M" : "L"}${point[0].toFixed(1)} ${point[1].toFixed(1)}`)
      .join(" "),
  );

  const last = coords[coords.length - 1];
  let dot = chartEl.querySelector(".end-dot");
  if (!dot) {
    dot = svgShape("circle");
    dot.setAttribute("class", "end-dot");
    dot.setAttribute("r", "4.5");
    dot.setAttribute("fill", "white");
    chartEl.appendChild(dot);
  }
  dot.setAttribute("cx", last[0].toFixed(1));
  dot.setAttribute("cy", last[1].toFixed(1));
  chartEl.setAttribute("viewBox", `0 0 ${width} ${height}`);
  return last;
}

function pulse(point) {
  const ring = svgShape("circle");
  ring.setAttribute("class", "blip");
  ring.setAttribute("cx", point[0].toFixed(1));
  ring.setAttribute("cy", point[1].toFixed(1));
  ring.setAttribute("r", "4.5");
  ring.addEventListener("animationend", () => {
    ring.remove();
  });
  chartEl.appendChild(ring);
}

async function tick() {
  let response = null;
  try {
    response = await fetch(TICKER_URL, { cache: "no-store" });
    if (!response.ok) {
      tickDelay = nextDelay(tickDelay, TICK_MS, TICK_BACKOFF_MAX_MS, response);
    } else {
      const data = await response.json();
      const amount = Number(data.price);
      if (!Number.isFinite(amount)) {
        throw new Error("price");
      }
      const changed = latest !== amount;
      latest = amount;
      priceEl.textContent = usd.format(amount);
      tickDelay = TICK_MS;
      renderChange();
      const end = draw();
      if (end && changed) {
        pulse(end);
      }
    }
  } catch {
    tickDelay = nextDelay(tickDelay, TICK_MS, TICK_BACKOFF_MAX_MS, response);
  }
  window.setTimeout(tick, tickDelay);
}

async function loadCandles() {
  let response = null;
  try {
    const end = new Date();
    const start = new Date(end.getTime() - DAY_MS);
    const url = `${CANDLES_URL}?granularity=300&start=${encodeURIComponent(start.toISOString())}&end=${encodeURIComponent(end.toISOString())}`;
    response = await fetch(url, { cache: "no-store" });
    if (!response.ok) {
      candleDelay = nextDelay(candleDelay, CANDLE_MS, CANDLE_BACKOFF_MAX_MS, response);
    } else {
      const rows = await response.json();
      if (!Array.isArray(rows) || rows.length === 0) {
        throw new Error("candles");
      }
      rows.sort((a, b) => a[0] - b[0]);
      const open = Number(rows[0][3]);
      const closes = rows.map((row) => Number(row[4])).filter((value) => Number.isFinite(value));
      if (!Number.isFinite(open) || closes.length === 0) {
        throw new Error("candles");
      }
      baseline = open;
      series = [open, ...closes];
      candleDelay = CANDLE_MS;
      renderChange();
      draw();
    }
  } catch {
    candleDelay = nextDelay(candleDelay, CANDLE_MS, CANDLE_BACKOFF_MAX_MS, response);
  }
  window.setTimeout(loadCandles, candleDelay);
}

new ResizeObserver(() => {
  draw();
}).observe(chartEl);

tick();
loadCandles();

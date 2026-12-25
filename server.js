// Sana Relay — a tiny proxy that runs on an Iranian server so pages from
// Iranian-only sites (adliran.ir and friends) can be fetched from anywhere.
// Zero dependencies: Node 20+ built-in fetch and http.
//
// Routes (all need RELAY_KEY, given as ?key=… or the x-relay-key header):
//   GET  /health                      → "ok" (no key, for Liara health check)
//   GET  /fetch?url=…&jar=…           → fetch a URL through a cookie jar
//   POST /api   {url, method, body, headers, jar}  → same, with JSON body
//   GET  /cookies?jar=…               → show what the jar holds (debugging)

const http = require("http");
const { URL } = require("url");

const PORT = process.env.PORT || 8080;
const KEY = process.env.RELAY_KEY || "sana-7f3k9q2m";

// Only these hosts may be fetched, so the relay cannot be used as an open proxy.
const ALLOWED_SUFFIXES = [
  "adliran.ir",
  "eadl.ir",
  "ipinfo.io",
  "api.ipify.org",
  "ifconfig.me",
  "httpbin.org",
];

const jars = new Map(); // jar name → Map(host → Map(name → value))

function jarFor(name) {
  if (!jars.has(name)) jars.set(name, new Map());
  return jars.get(name);
}

function cookieHeader(jar, host) {
  const hostMap = jarFor(jar).get(host);
  if (!hostMap || hostMap.size === 0) return "";
  return [...hostMap.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function storeCookies(jar, host, setCookies) {
  const hostMap = jarFor(jar);
  if (!hostMap.has(host)) hostMap.set(host, new Map());
  const store = hostMap.get(host);
  for (const raw of setCookies || []) {
    const [pair, ...attrs] = raw.split(";");
    const eq = pair.indexOf("=");
    if (eq < 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const dead = attrs.some((a) => /^\s*max-age\s*=\s*(0|-\d+)\s*$/i.test(a));
    if (dead || value === "") store.delete(name);
    else store.set(name, value);
  }
}

function hostAllowed(hostname) {
  return ALLOWED_SUFFIXES.some(
    (s) => hostname === s || hostname.endsWith("." + s)
  );
}

async function relayFetch({ url, method = "GET", headers = {}, body, jar = "default" }, depth = 0) {
  const target = new URL(url);
  if (!hostAllowed(target.hostname)) {
    return { ok: false, error: `host not allowed: ${target.hostname}` };
  }

  const outHeaders = {
    "user-agent":
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1",
    accept:
      "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.9,*/*;q=0.8",
    "accept-language": "fa-IR,fa;q=0.9,en;q=0.8",
    ...headers,
  };
  const cookie = cookieHeader(jar, target.hostname);
  if (cookie) outHeaders.cookie = cookie;

  let res;
  try {
    res = await fetch(target, {
      method,
      headers: outHeaders,
      body: method === "GET" || method === "HEAD" ? undefined : body,
      redirect: "manual",
      signal: AbortSignal.timeout(25000),
    });
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }

  const setCookies =
    typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  storeCookies(jar, target.hostname, setCookies);

  const location = res.headers.get("location");
  if (res.status >= 300 && res.status < 400 && location && depth < 5) {
    const next = new URL(location, target).toString();
    return relayFetch(
      { url: next, method: "GET", headers: {}, jar },
      depth + 1
    );
  }

  const contentType = res.headers.get("content-type") || "";
  const binary = /pdf|image\/|octet-stream|zip|excel|spreadsheet/i.test(contentType);
  let text;
  let base64;
  try {
    const buf = Buffer.from(await res.arrayBuffer());
    if (binary) base64 = buf.toString("base64");
    else text = buf.toString("utf8").slice(0, 3000000);
  } catch (err) {
    return { ok: false, error: `reading body: ${err}` };
  }

  return {
    ok: true,
    status: res.status,
    url: target.toString(),
    contentType,
    location: location || undefined,
    text,
    base64,
  };
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size <= 2_000_000) chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => resolve(""));
  });
}

function reply(res, status, payload, type = "application/json; charset=utf-8") {
  res.writeHead(status, {
    "content-type": type,
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type, x-relay-key",
  });
  res.end(typeof payload === "string" ? payload : JSON.stringify(payload, null, 2));
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (req.method === "OPTIONS") return reply(res, 204, "");
  if (u.pathname === "/health") return reply(res, 200, "ok", "text/plain");

  const key = u.searchParams.get("key") || req.headers["x-relay-key"];
  if (key !== KEY) return reply(res, 401, { ok: false, error: "unauthorized" });

  if (req.method === "GET" && u.pathname === "/") {
    return reply(res, 200, {
      ok: true,
      service: "sana-relay",
      now: new Date().toISOString(),
    });
  }

  if (req.method === "GET" && u.pathname === "/fetch") {
    const url = u.searchParams.get("url");
    const jar = u.searchParams.get("jar") || "default";
    if (!url) return reply(res, 400, { ok: false, error: "url required" });
    return reply(res, 200, await relayFetch({ url, jar }));
  }

  if (req.method === "POST" && u.pathname === "/api") {
    let input = {};
    try {
      input = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return reply(res, 400, { ok: false, error: "invalid JSON" });
    }
    if (!input.url) return reply(res, 400, { ok: false, error: "url required" });
    return reply(res, 200, await relayFetch(input));
  }

  if (req.method === "GET" && u.pathname === "/cookies") {
    const jar = u.searchParams.get("jar") || "default";
    const dump = {};
    for (const [host, cookies] of jarFor(jar)) {
      dump[host] = Object.fromEntries(cookies);
    }
    return reply(res, 200, { ok: true, jar, cookies: dump });
  }

  return reply(res, 404, { ok: false, error: "not found" });
});

server.listen(PORT, () => {
  console.log(`sana-relay listening on ${PORT}`);
});

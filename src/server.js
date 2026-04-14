import http from "node:http";
import { URL } from "node:url";

const PORT = Number(process.env.PORT || 3000);
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const BASE62_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

class Base62Codec {
  static encode(value) {
    if (!Number.isInteger(value) || value < 0) {
      throw new Error("Base62 encoder requires a non-negative integer.");
    }

    if (value === 0) {
      return BASE62_ALPHABET[0];
    }

    let remaining = value;
    let encoded = "";

    while (remaining > 0) {
      encoded = BASE62_ALPHABET[remaining % 62] + encoded;
      remaining = Math.floor(remaining / 62);
    }

    return encoded;
  }
}

class SequenceGenerator {
  constructor(initialValue = 0) {
    this.currentValue = initialValue;
  }

  next() {
    this.currentValue += 1;
    return this.currentValue;
  }
}

class UrlRepository {
  constructor() {
    this.byCode = new Map();
    this.byId = new Map();
  }

  save(record) {
    this.byCode.set(record.shortCode, record);
    this.byId.set(record.id, record);
    return record;
  }

  findByShortCode(shortCode) {
    return this.byCode.get(shortCode) || null;
  }

  shortCodeExists(shortCode) {
    return this.byCode.has(shortCode);
  }
}

class RedisLikeCache {
  constructor(defaultTtlMs) {
    this.defaultTtlMs = defaultTtlMs;
    this.entries = new Map();
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) {
      return null;
    }

    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return null;
    }

    return entry.value;
  }

  set(key, value, ttlMs = this.defaultTtlMs) {
    this.entries.set(key, {
      value,
      expiresAt: Date.now() + ttlMs
    });
  }

  delete(key) {
    this.entries.delete(key);
  }
}

class AnalyticsQueue {
  constructor() {
    this.events = [];
    this.aggregates = new Map();
  }

  publishRedirect(event) {
    this.events.push(event);
    const existing = this.aggregates.get(event.shortCode) || {
      shortCode: event.shortCode,
      totalRedirects: 0,
      lastAccessedAt: null,
      visitors: new Set()
    };

    existing.totalRedirects += 1;
    existing.lastAccessedAt = event.timestamp;

    if (event.ipAddress) {
      existing.visitors.add(event.ipAddress);
    }

    this.aggregates.set(event.shortCode, existing);
  }

  getSummary(shortCode) {
    const aggregate = this.aggregates.get(shortCode);
    if (!aggregate) {
      return {
        shortCode,
        totalRedirects: 0,
        uniqueVisitors: 0,
        lastAccessedAt: null
      };
    }

    return {
      shortCode: aggregate.shortCode,
      totalRedirects: aggregate.totalRedirects,
      uniqueVisitors: aggregate.visitors.size,
      lastAccessedAt: aggregate.lastAccessedAt
    };
  }
}

class UrlShortenerService {
  constructor({ repository, cache, analyticsQueue, idGenerator, baseUrl }) {
    this.repository = repository;
    this.cache = cache;
    this.analyticsQueue = analyticsQueue;
    this.idGenerator = idGenerator;
    this.baseUrl = baseUrl.replace(/\/$/, "");
  }

  createShortUrl({ longUrl, customAlias, expiryTime }) {
    const normalizedLongUrl = normalizeLongUrl(longUrl);
    const normalizedExpiryTime = normalizeExpiryTime(expiryTime);
    const id = this.idGenerator.next();
    const shortCode = customAlias ? validateCustomAlias(customAlias) : this.generateShortCodeFromId(id);

    if (this.repository.shortCodeExists(shortCode)) {
      throw new HttpError(409, "Short code already exists.");
    }

    const record = {
      id,
      shortCode,
      longUrl: normalizedLongUrl,
      createdAt: new Date().toISOString(),
      expiryTime: normalizedExpiryTime,
      isActive: true
    };

    this.repository.save(record);
    this.cache.set(shortCode, record);

    return {
      shortUrl: `${this.baseUrl}/${shortCode}`,
      shortCode
    };
  }

  getRedirect(shortCode, requestMetadata) {
    const code = validateShortCode(shortCode);
    let record = this.cache.get(code);

    if (!record) {
      record = this.repository.findByShortCode(code);
      if (record) {
        this.cache.set(code, record);
      }
    }

    if (!record || !record.isActive) {
      throw new HttpError(404, "Short URL not found.");
    }

    if (record.expiryTime && new Date(record.expiryTime).getTime() <= Date.now()) {
      this.cache.delete(code);
      throw new HttpError(410, "Short URL has expired.");
    }

    this.analyticsQueue.publishRedirect({
      shortCode: code,
      timestamp: new Date().toISOString(),
      ipAddress: requestMetadata.ipAddress,
      userAgent: requestMetadata.userAgent
    });

    return record;
  }

  getAnalytics(shortCode) {
    const code = validateShortCode(shortCode);
    const record = this.repository.findByShortCode(code);

    if (!record) {
      throw new HttpError(404, "Short URL not found.");
    }

    return {
      shortCode: code,
      longUrl: record.longUrl,
      createdAt: record.createdAt,
      expiryTime: record.expiryTime,
      isActive: record.isActive,
      analytics: this.analyticsQueue.getSummary(code)
    };
  }

  generateShortCodeFromId(id) {
    return Base62Codec.encode(id);
  }
}

function normalizeLongUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new HttpError(400, "longUrl is required.");
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new HttpError(400, "longUrl must be a valid absolute URL.");
  }

  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new HttpError(400, "Only http and https URLs are supported.");
  }

  return parsed.toString();
}

function normalizeExpiryTime(expiryTime) {
  if (expiryTime === undefined || expiryTime === null || expiryTime === "") {
    return null;
  }

  const expiresAt = new Date(expiryTime);
  if (Number.isNaN(expiresAt.getTime())) {
    throw new HttpError(400, "expiryTime must be a valid ISO-8601 timestamp.");
  }

  if (expiresAt.getTime() <= Date.now()) {
    throw new HttpError(400, "expiryTime must be in the future.");
  }

  return expiresAt.toISOString();
}

function validateCustomAlias(alias) {
  if (typeof alias !== "string" || alias.trim().length === 0) {
    throw new HttpError(400, "customAlias must be a non-empty string.");
  }

  const cleaned = alias.trim();
  if (!/^[A-Za-z0-9_-]{3,32}$/.test(cleaned)) {
    throw new HttpError(400, "customAlias must be 3-32 characters and use only letters, numbers, _ or -.");
  }

  return cleaned;
}

function validateShortCode(shortCode) {
  if (typeof shortCode !== "string" || shortCode.trim().length === 0) {
    throw new HttpError(400, "shortCode is required.");
  }

  const cleaned = shortCode.trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(cleaned)) {
    throw new HttpError(400, "shortCode contains invalid characters.");
  }

  return cleaned;
}

function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";

    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1_000_000) {
        reject(new HttpError(413, "Request body is too large."));
        req.destroy();
      }
    });

    req.on("end", () => {
      if (!body) {
        resolve({});
        return;
      }

      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new HttpError(400, "Request body must be valid JSON."));
      }
    });

    req.on("error", reject);
  });
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload, null, 2));
}

function sendRedirect(res, statusCode, location) {
  res.writeHead(statusCode, { Location: location });
  res.end();
}

const service = new UrlShortenerService({
  repository: new UrlRepository(),
  cache: new RedisLikeCache(DEFAULT_CACHE_TTL_MS),
  analyticsQueue: new AnalyticsQueue(),
  idGenerator: new SequenceGenerator(),
  baseUrl: BASE_URL
});

const server = http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url || "/", BASE_URL);
    const pathname = parsedUrl.pathname;

    if (req.method === "POST" && pathname === "/api/v1/urls") {
      const body = await parseJsonBody(req);
      const result = service.createShortUrl(body);
      sendJson(res, 201, result);
      return;
    }

    if (req.method === "GET" && pathname.startsWith("/api/v1/urls/") && pathname.endsWith("/analytics")) {
      const shortCode = pathname.split("/")[4];
      const analytics = service.getAnalytics(shortCode);
      sendJson(res, 200, analytics);
      return;
    }

    if (req.method === "GET" && pathname !== "/") {
      const shortCode = pathname.slice(1);
      const record = service.getRedirect(shortCode, {
        ipAddress: req.socket.remoteAddress || null,
        userAgent: req.headers["user-agent"] || null
      });
      sendRedirect(res, 302, record.longUrl);
      return;
    }

    if (req.method === "GET" && pathname === "/") {
      sendJson(res, 200, {
        service: "url-shortener",
        endpoints: {
          create: "POST /api/v1/urls",
          redirect: "GET /{shortCode}",
          analytics: "GET /api/v1/urls/{shortCode}/analytics"
        }
      });
      return;
    }

    throw new HttpError(404, "Route not found.");
  } catch (error) {
    const statusCode = error instanceof HttpError ? error.statusCode : 500;
    const message = error instanceof Error ? error.message : "Unexpected server error.";
    sendJson(res, statusCode, { error: message });
  }
});

server.listen(PORT, () => {
  console.log(`URL shortener listening on ${BASE_URL}`);
});

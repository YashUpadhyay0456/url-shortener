# URL Shortener

A small dependency-free Node.js implementation of the URL shortener design:

- `POST /api/v1/urls` creates a short URL
- `GET /{shortCode}` redirects to the original URL
- `GET /api/v1/urls/{shortCode}/analytics` returns basic redirect counts

## Run

```bash
npm start
```

Optional environment variables:

- `PORT` defaults to `3000`
- `BASE_URL` defaults to `http://localhost:{PORT}`

## Example

Create a short URL:

```bash
curl -X POST http://localhost:3000/api/v1/urls \
  -H "Content-Type: application/json" \
  -d "{\"longUrl\":\"https://google.com/very-long-url-example\",\"customAlias\":\"google123\",\"expiryTime\":\"2026-05-01T00:00:00Z\"}"
```

Open the returned `shortUrl` in a browser, or call it directly:

```bash
curl -i http://localhost:3000/google123
```

Check analytics:

```bash
curl http://localhost:3000/api/v1/urls/google123/analytics
```

## Design Mapping

- `UrlRepository` stands in for the primary database
- `RedisLikeCache` models the cache-first redirect path
- `AnalyticsQueue` keeps analytics off the redirect critical path
- `SequenceGenerator + Base62Codec` generate deterministic short codes

This is an interview-style MVP, so persistence is in-memory. Restarting the server clears URLs and analytics.

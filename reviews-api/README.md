# StrideAssist reviews API

Small Node.js backend so reviews sent on the website are saved and shown to every visitor.

- `GET /api/reviews`   public list of visible reviews
- `POST /api/reviews`  anyone can send a review (name, role, rating 1-5, text)
- `GET /admin`         owner page: hide, show or delete reviews (needs ADMIN_KEY)
- `GET /health`        for uptime pings

Settings (environment variables on Render):
- DATABASE_URL    Postgres connection string (Neon, free)
- ADMIN_KEY       a long secret you choose, for the admin page
- ALLOWED_ORIGIN  https://strideassist.github.io  (your website address)
- AUTO_APPROVE    true = reviews appear at once, false = you must press Show in /admin first

Protection built in: spam links blocked, 3 reviews per hour per device, hidden bot trap field, 600-character limit, HTML is never executed.

Run locally to test (memory storage, lost on restart):  npm install && npm start

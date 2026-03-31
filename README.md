# Ding Dong HSK Backend

Backend API cho hệ thống học tiếng Trung và luyện thi HSK bằng AI.

## Stack
- Node.js + Express
- Prisma + PostgreSQL
- Groq API
- Deepgram API
- PayOS
- Railway-ready

## Chạy local
```bash
npm install
cp .env.example .env
npm run prisma:generate
npm run dev
```

## API chính
- `GET /api/health`
- `POST /api/roadmap`
- `POST /api/ai/writing`
- `POST /api/ai/speaking`
- `POST /api/billing/checkout`
- `POST /api/payos/webhook`

---
title: 092 UI Core
emoji: ⚡
colorFrom: green
colorTo: green
sdk: docker
pinned: false
---

# VinClassroom API

> NestJS + Supabase + Redis backend cho ứng dụng chat & collaboration.

---

## Yêu cầu

- Node.js 18+
- Redis server (local hoặc cloud)
- Supabase project

---

## Cài đặt

```bash
npm install
```

---

## Cấu hình `.env`

Copy từ file mẫu:

```bash
cp .env.example .env
```

Chỉnh sửa `.env` với các giá trị của bạn:

| Biến | Mô tả | Ví dụ |
|------|-------|-------|
| `PORT` | Port chạy API | `3000` |
| `API_PREFIX` | Prefix cho API routes | `api` |
| `CORS_ORIGIN` | CORS allowed origins | `http://localhost:5173` |
| `SUPABASE_URL` | Supabase project URL | `https://xxx.supabase.co` |
| `SUPABASE_ANON_KEY` | Supabase anon key | `eyJ...` |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase service role key | `eyJ...` |
| `REDIS_URL` | Redis connection URL | `redis://localhost:6379` |
| `JWT_SECRET` | JWT signing secret | (tự tạo) |
| `JWT_REFRESH_SECRET` | JWT refresh secret | (tự tạo) |
| `FRONTEND_URL` | URL frontend | `http://localhost:5173` |

Tạo JWT secrets:

```bash
openssl rand -base64 32
```

---

## Chạy dự án

```bash
# Development (watch mode)
npm run start:dev

# Production build
npm run build
npm run start:prod
```

API chạy tại: `http://localhost:3000/api`  
WebSocket: `ws://localhost:3000/chat`  
Swagger docs: `http://localhost:3000/api/docs`

# Real-time User Status (Online/Offline)

> Hướng dẫn cho Frontend để hiển thị và cập nhật trạng thái online/offline của ngườidùng theo real-time.

---

## Tóm tắt

Hệ thống sử dụng **WebSocket** để cập nhật trạng thái real-time. Khi một user online/offline, server sẽ tự động broadcast event đến các user liên quan (cùng space, DM partner).

---

## Luồng cơ bản

```
1. Client connect WebSocket
   → Server emit `connected` { onlineUsers: [...] }

2. User khác online/offline
   → Server emit `userStatusChanged` { userId, status }

3. Client muốn đổi status (away, busy...)
   → Client emit `setStatus` { status }
   → Server emit `statusSet` { success, status }
```

---

## WebSocket Events

### Server → Client (Listen)

| Event | Payload | Khi nào nhận |
|-------|---------|-------------|
| `connected` | `{ socketId, userId, onlineUsers: string[], timestamp }` | Sau khi connect WS thành công |
| `userStatusChanged` | `{ userId, status, timestamp }` | Khi user khác online/offline/away/busy |
| `statusSet` | `{ success, status }` | Sau khi gọi `setStatus` |
| `onlineUsers` | `{ users: string[] }` | Sau khi gọi `getOnlineUsers` |

### Client → Server (Emit)

| Event | Payload | Mô tả |
|-------|---------|-------|
| `setStatus` | `{ status: 'online' \| 'away' \| 'busy' \| 'offline' }` | Tự đổi status |
| `getOnlineUsers` | `{}` | Lấy danh sách user đang online |

---

## Code mẫu

### 1. Khởi tạo & nhận online users ban đầu

```typescript
import { io } from 'socket.io-client';

const socket = io('wss://api.example.com/chat', {
  transports: ['websocket'],
  auth: { token: localStorage.getItem('accessToken') },
});

// Danh sách user online (Set để check O(1))
const onlineUsers = new Set<string>();

// Khi connect thành công → nhận danh sách online ban đầu
socket.on('connected', (data) => {
  data.onlineUsers.forEach((id) => onlineUsers.add(id));
  console.log('Online users:', onlineUsers);
});
```

### 2. Lắng nghe thay đổi status

```typescript
socket.on('userStatusChanged', (data) => {
  const { userId, status } = data;

  if (status === 'online') {
    onlineUsers.add(userId);
  } else {
    onlineUsers.delete(userId);
  }

  // Cập nhật UI
  updateUserStatus(userId, status);
});

function updateUserStatus(userId: string, status: string) {
  const indicator = document.querySelector(`[data-user-id="${userId}"] .status-dot`);
  if (!indicator) return;

  // Xóa class cũ
  indicator.classList.remove('online', 'offline', 'away', 'busy');
  // Thêm class mới
  indicator.classList.add(status);
}
```

### 3. Hiển thị status dot trong UI

```tsx
function StatusDot({ userId }: { userId: string }) {
  const [status, setStatus] = useState<'online' | 'offline' | 'away' | 'busy'>('offline');

  useEffect(() => {
    // Lắng nghe thay đổi
    const handler = (data: { userId: string; status: string }) => {
      if (data.userId === userId) {
        setStatus(data.status as any);
      }
    };
    socket.on('userStatusChanged', handler);

    // Cleanup
    return () => { socket.off('userStatusChanged', handler); };
  }, [userId]);

  const colors = {
    online: 'bg-green-500',
    away: 'bg-yellow-500',
    busy: 'bg-red-500',
    offline: 'bg-gray-400',
  };

  return <span className={`w-2 h-2 rounded-full ${colors[status]}`} />;
}
```

### 4. Tự đổi status (away, busy...)

```typescript
// User chọn "Away"
socket.emit('setStatus', { status: 'away' });

// Listen confirm
socket.on('statusSet', (data) => {
  if (data.success) {
    console.log('Status updated to', data.status);
  }
});
```

### 5. Lấy danh sách online users

```typescript
// Request
socket.emit('getOnlineUsers');

// Response
socket.on('onlineUsers', (data) => {
  console.log('Currently online:', data.users);
});
```

---

## HTTP API (Fallback)

Khi cần check status mà không có WebSocket:

```typescript
// Check 1 user
const res = await fetch('/users/550e8400-e29b-41d4-a716-446655440000/status', {
  headers: { Authorization: `Bearer ${token}` },
});
const { online, lastSeen } = await res.json();

// Batch check nhiều users
const res = await fetch('/users/status', {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    userIds: ['id-1', 'id-2', 'id-3'],
  }),
});
const { data } = await res.json();
// data = [{ userId, online, lastSeen }, ...]
```

---

## Lưu ý quan trọng

| # | Lưu ý | Giải thích |
|---|-------|-----------|
| 1 | **Chỉ nhận event từ user liên quan** | Bạn không nhận `userStatusChanged` của toàn bộ hệ thống, chỉ nhận từ: cùng space + từng DM với bạn |
| 2 | **Multi-device** | User có thể online trên nhiều thiết bị. Chỉ khi **tất cả** disconnect mới nhận `offline` |
| 3 | **Auto online khi connect** | Bạn không cần gọi `setStatus({ status: 'online' })`. Server tự động set khi WebSocket connect |
| 4 | **Last seen** | Khi user offline, dùng HTTP API để lấy `lastSeen`. Không có real-time event cho last seen |
| 5 | **Reconnect** | Khi mất kết nối và reconnect, gọi `getOnlineUsers` để sync lại danh sách |

---

## Ví dụ đầy đủ: React Hook

```typescript
import { useEffect, useState, useCallback } from 'react';
import { socket } from './socket';

export function useUserStatus(userId: string) {
  const [status, setStatus] = useState<'online' | 'offline' | 'away' | 'busy'>('offline');
  const [lastSeen, setLastSeen] = useState<string | null>(null);

  useEffect(() => {
    // Fetch initial status via HTTP
    fetch(`/users/${userId}/status`, {
      headers: { Authorization: `Bearer ${localStorage.getItem('token')}` },
    })
      .then((r) => r.json())
      .then((data) => {
        setStatus(data.online ? 'online' : 'offline');
        setLastSeen(data.lastSeen || null);
      });

    // Listen real-time updates
    const handler = (data: { userId: string; status: string }) => {
      if (data.userId === userId) {
        setStatus(data.status as any);
        if (data.status === 'offline') {
          setLastSeen(new Date().toISOString());
        }
      }
    };

    socket.on('userStatusChanged', handler);
    return () => { socket.off('userStatusChanged', handler); };
  }, [userId]);

  return { status, lastSeen, isOnline: status === 'online' };
}

// Usage
function UserCard({ userId }: { userId: string }) {
  const { status, isOnline, lastSeen } = useUserStatus(userId);

  return (
    <div>
      <StatusDot status={status} />
      <span>{isOnline ? 'Online' : `Last seen ${formatTime(lastSeen)}`}</span>
    </div>
  );
}
```

---

## Troubleshooting

| Vấn đề | Nguyên nhân | Cách fix |
|--------|-------------|----------|
| Không nhận `userStatusChanged` | User không cùng space / chưa từng DM | Chỉ nhận từ user liên quan, không phải global |
| Status hiển thị sai sau reconnect | `onlineUsers` chưa được sync | Listen `connected` event sau reconnect |
| User vẫn `online` dù đã tắt tab | Multi-device: còn thiết bị khác online | Expected behavior |
| `lastSeen` là `undefined` | User chưa từng online / Redis TTL hết | Dùng HTTP API để lấy từ DB |

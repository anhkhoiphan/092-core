import { Injectable, Logger, NotFoundException, ForbiddenException, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { SupabaseService } from '../../database/supabase.service';
import { MessagesService } from '../messages/messages.service';
import { RoomsService } from '../rooms/rooms.service';
import { RedisService } from '../../redis/redis.service';
import { DMsService } from '../dms/dms.service';
import * as crypto from 'crypto';
import axios from 'axios';
import FormData from 'form-data';

@Injectable()
export class TaService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TaService.name);
  private workerInterval: NodeJS.Timeout;
  private readonly AGENT_API_BASE = 'https://anhkhoiphan-092-agent-api.hf.space/api/v1';

  constructor(
    private readonly supabaseService: SupabaseService,
    private readonly messagesService: MessagesService,
    private readonly roomsService: RoomsService,
    private readonly redisService: RedisService,
    private readonly dmsService: DMsService,
  ) {}

  onModuleInit() {
    this.logger.log('TA Background Worker initialized (v3.2).');
    this.workerInterval = setInterval(() => this.processScheduledTasks(), 60000);
  }

  onModuleDestroy() {
    if (this.workerInterval) clearInterval(this.workerInterval);
  }

  async processScheduledTasks() {
    try {
      const now = new Date().toISOString();
      const { data: pendingTasks } = await this.supabaseService
        .from('ai_summary_drafts')
        .select('*')
        .eq('status', 'scheduled')
        .lte('scheduled_at', now);

      if (pendingTasks && pendingTasks.length > 0) {
        for (const task of pendingTasks) {
          try {
            const creatorId = task.metadata?.created_by;
            if (creatorId) await this.approveSummary(task.id, creatorId);
            else await this.supabaseService.from('ai_summary_drafts').update({ status: 'error' }).eq('id', task.id);
          } catch (e) {
            this.logger.error(`Failed scheduled task ${task.id}: ${e.message}`);
          }
        }
      }
    } catch (e) {}
  }

  async scanAtRiskStudents(spaceId: string) {
    this.logger.log(`Scanning at-risk: ${spaceId}`);
    const { data: members } = await this.supabaseService
      .from('space_members')
      .select(`user_id, profiles (id, display_name, last_seen, avatar_url)`)
      .eq('space_id', spaceId)
      .eq('role', 'member');

    if (!members) return {
      success: true,
      scan_timestamp: new Date().toISOString(),
      space_id: spaceId,
      scanned_count: 0,
      data: [],
      summary: {
        total_students: 0,
        at_risk_count: 0,
        critical_count: 0,
        high_count: 0,
        warning_count: 0
      }
    };

    const now = new Date().toISOString();
    const snapshots: Array<{
      space_id: string;
      user_id: string;
      level: string;
      reason: string;
      hours_since_active: number;
      is_resolved: boolean;
      created_at: string;
      updated_at: string;
      metadata: {
        score: number;
        signals: {
          absence_points: number;
          stuck_points: number;
          unanswered_q_points: number;
          frustration_points: number;
          stuck_phrases: Array<{ text: string; points: number; room_id: string }>;
          unanswered_questions: Array<{ text: string; points: number; room_id: string }>;
          frustration_phrases: Array<{ text: string; points: number; room_id: string }>;
        };
      };
    }> = [];

    let criticalCount = 0, highCount = 0, warningCount = 0;

    for (const m of members) {
      const p = m.profiles as { id: string; display_name: string; last_seen: string | null; avatar_url: string | null } | null;
      if (!p) continue;

      let score = 0;
      const lastSeen = p.last_seen ? new Date(p.last_seen) : new Date(0);
      const hours = (Date.now() - lastSeen.getTime()) / 3600000;

      // Absence points (chưa có agent → chỉ tính vắng mặt)
      if (hours >= 72) score += 5;
      else if (hours >= 48) score += 3;

      // Mock empty signals cho các phần chưa có agent
      const signals = {
        absence_points: score,
        stuck_points: 0,
        unanswered_q_points: 0,
        frustration_points: 0,
        stuck_phrases: [] as Array<{ text: string; points: number; room_id: string }>,
        unanswered_questions: [] as Array<{ text: string; points: number; room_id: string }>,
        frustration_phrases: [] as Array<{ text: string; points: number; room_id: string }>
      };

      // Chỉ tạo snapshot nếu score >= 2
      if (score >= 2) {
        const level = score >= 5 ? 'critical' : 'warning';
        const reason = score >= 5 ? 'Vắng mặt > 72h' : 'Vắng mặt > 48h';

        // Count by level
        if (level === 'critical') criticalCount++;
        else warningCount++;

        snapshots.push({
          space_id: spaceId,
          user_id: p.id,
          level,
          reason,
          hours_since_active: Math.round(hours),
          is_resolved: false,
          created_at: now,
          updated_at: now,
          metadata: {
            score,
            signals
          }
        });
      }
    }

    // Upsert all snapshots
    if (snapshots.length > 0) {
      for (const s of snapshots) {
        await this.supabaseService.from('at_risk_snapshots').upsert(s, {
          onConflict: 'space_id,user_id,is_resolved'
        });
      }
    }

    return {
      success: true,
      scan_timestamp: now,
      space_id: spaceId,
      scanned_count: members.length,
      data: snapshots,
      summary: {
        total_students: members.length,
        at_risk_count: snapshots.length,
        critical_count: criticalCount,
        high_count: highCount,
        warning_count: warningCount
      }
    };
  }

  async ingestSignal(dto: { space_id: string; user_id: string; signal_type: string; weight_delta?: number }) {
    const { space_id, user_id, signal_type, weight_delta } = dto;
    const { data: existing } = await this.supabaseService.from('at_risk_snapshots').select('*').eq('space_id', space_id).eq('user_id', user_id).eq('is_resolved', false).single();
    let score = (existing?.metadata?.score || 0) + (weight_delta || 0);
    score = Math.max(0, score);
    const payload = { space_id, user_id, level: score >= 5 ? 'critical' : 'warning', reason: `Tín hiệu: ${signal_type}`, metadata: { score, last_signal: signal_type }, is_resolved: false, created_at: new Date().toISOString() };
    if (existing) await this.supabaseService.from('at_risk_snapshots').update(payload).eq('id', existing.id);
    else await this.supabaseService.from('at_risk_snapshots').insert(payload);
    return { success: true, newScore: score };
  }

  async getAtRiskList(spaceId: string) {
    const { data } = await this.supabaseService
      .from('at_risk_snapshots')
      .select('*, profiles:user_id (id, display_name, avatar_url)')
      .eq('space_id', spaceId)
      .eq('is_resolved', false)
      .order('created_at', { ascending: false });
    return data || [];
  }

  async resolveAlert(snapshotId: string, taId: string, spaceId: string) {
    const { data: snapshot } = await this.supabaseService.from('at_risk_snapshots').select('user_id').eq('id', snapshotId).single();
    await this.supabaseService.from('at_risk_snapshots').update({ is_resolved: true, resolved_by: taId, resolved_at: new Date().toISOString() }).eq('id', snapshotId);
    
    if (snapshot) {
      await this.supabaseService.from('ta_action_logs').insert({
        space_id: spaceId,
        ta_id: taId,
        student_id: snapshot.user_id,
        action_type: 'dismissed_alert',
        notes: 'Đã giải quyết cảnh báo rủi ro',
        created_at: new Date().toISOString()
      });
    }
    return { success: true };
  }

  async getSummaryQueue(spaceId: string) {
    const { data } = await this.supabaseService
      .from('ai_summary_drafts')
      .select('*')
      .eq('space_id', spaceId)
      .in('status', ['pending', 'scheduled'])
      .order('created_at', { ascending: false });
    return data || [];
  }

  async approveSummary(draftId: string, taId: string) {
    const { data: draft } = await this.supabaseService.from('ai_summary_drafts').select('*').eq('id', draftId).single();
    if (!draft) throw new NotFoundException();

    await this.supabaseService.from('ai_summary_drafts').update({ status: 'sent', approved_by: taId, approved_at: new Date().toISOString() }).eq('id', draftId);
    
    const { data: rooms } = await this.supabaseService.from('rooms').select('id, name').eq('space_id', draft.space_id);
    if (rooms && rooms.length > 0) {
      let targetRoom;
      if (draft.draft_type === 'lesson_recap') {
        targetRoom = rooms.find(r => r.name.toLowerCase().includes('bài giảng') || r.name.toLowerCase().includes('bai giang'));
      } else if (draft.draft_type === 'announcement') {
        targetRoom = rooms.find(r => r.name.toLowerCase().includes('thông báo') || r.name.toLowerCase().includes('thong bao'));
      }
      
      targetRoom = targetRoom || rooms.find(r => r.name.toLowerCase().includes('chung')) || rooms[0];

      await this.ensureRoomMembership(targetRoom.id, taId);
      await this.messagesService.createMessage(targetRoom.id, taId, { content: draft.content });
    }
    return { success: true };
  }

  async scheduleSummary(draftId: string, scheduledAt: string, taId: string) {
    await this.supabaseService.from('ai_summary_drafts').update({
      status: 'scheduled', scheduled_at: scheduledAt, metadata: { created_by: taId, scheduled_by: taId }
    }).eq('id', draftId);
    return { success: true };
  }

  async cancelSchedule(draftId: string) {
    await this.supabaseService.from('ai_summary_drafts').update({ status: 'pending', scheduled_at: null }).eq('id', draftId);
    return { success: true };
  }

  async updateSummaryDraft(draftId: string, updates: Record<string, unknown>) {
    const { data } = await this.supabaseService.from('ai_summary_drafts').update(updates).eq('id', draftId).select().single();
    return data;
  }

  async sendSmartMessage(dto: { taId: string; spaceId: string; studentId: string; content: string; snapshotId?: string }) {
    const result = await this.dmsService.sendDMMessage(dto.taId, { recipientId: dto.studentId, content: dto.content });
    
    await this.supabaseService.from('ta_action_logs').insert({
      space_id: dto.spaceId,
      ta_id: dto.taId,
      student_id: dto.studentId,
      action_type: 'sent_dm',
      notes: 'Đã gửi tin nhắn hỗ trợ (Smart DM)',
      created_at: new Date().toISOString()
    });

    if (dto.snapshotId) await this.resolveAlert(dto.snapshotId, dto.taId, dto.spaceId);
    return { success: true, conversationId: result.conversationId };
  }

  async createSummaryDraft(dto: { spaceId: string; content: string; draft_type?: string; metadata?: Record<string, unknown> }) {
    const { data } = await this.supabaseService.from('ai_summary_drafts').insert({
      space_id: dto.spaceId, content: dto.content, draft_type: dto.draft_type || 'lesson_recap', status: 'pending', metadata: dto.metadata || {}
    }).select().single();
    return data;
  }

  async getActionLogs(spaceId: string) {
    const { data } = await this.supabaseService.from('ta_action_logs').select(`*, ta:ta_id (display_name, avatar_url), student:student_id (display_name)`).eq('space_id', spaceId).order('created_at', { ascending: false }).limit(50);
    return data || [];
  }

  async getAtRiskContext(snapshotId: string) {
    const { data: s } = await this.supabaseService.from('at_risk_snapshots').select(`*, profiles:user_id(display_name, last_seen)`).eq('id', snapshotId).single();
    if (!s) return null;
    const profile = s.profiles as { display_name: string; last_seen: string | null } | null;
    return {
      student_info: { id: s.user_id, name: profile?.display_name, last_seen: profile?.last_seen },
      at_risk_data: { space_id: s.space_id, level: s.level, score: s.metadata?.score, reason: s.reason }
    };
  }

  async saveLectureSlide(spaceId: string, file: Express.Multer.File, userId: string) {
    try {
      // Gọi FastAPI endpoint để upload và index PDF vào vector database
      const form = new FormData();
      form.append('query', ''); // Để trống query - chỉ index vào KB
      form.append('sender_id', userId);
      form.append('conversation_id', `space-${spaceId}`); // Dùng space ID làm conversation ID
      form.append('file', file.buffer, { filename: file.originalname, contentType: file.mimetype });

      const response = await axios.post(`${this.AGENT_API_BASE}/chat_with_pdf`, form, {
        headers: form.getHeaders(),
        timeout: 120000
      });

      // Lưu metadata vào database để tracking
      const { data: existingSlides } = await this.supabaseService
        .from('spaces')
        .select('metadata')
        .eq('id', spaceId)
        .single();

      const slides = existingSlides?.metadata?.slides || [];
      slides.push({
        id: crypto.randomUUID(),
        filename: file.originalname,
        uploaded_by: userId,
        uploaded_at: new Date().toISOString(),
        file_size: file.size,
        conversation_id: response.data?.conversation_id
      });

      await this.supabaseService
        .from('spaces')
        .update({ metadata: { ...existingSlides?.metadata || {}, slides } })
        .eq('id', spaceId);

      return {
        success: true,
        filename: file.originalname,
        uploaded_at: new Date().toISOString(),
        conversation_id: response.data?.conversation_id
      };
    } catch (e) {
      this.logger.error(`Failed to upload slide: ${e.message}`);
      return { success: false, error: e.message };
    }
  }

  async callAgentChat(spaceId: string, query: string, senderId: string) {
    try {
      const response = await axios.post(`${this.AGENT_API_BASE}/chat`, {
        query, sender_id: senderId, conversation_id: crypto.randomUUID()
      }, { timeout: 30000 });
      return { success: true, ...response.data };
    } catch (e) {
      return { success: false, error: e.message };
    }
  }

  async callAgentWithFile(spaceId: string, query: string, senderId: string, file: Express.Multer.File) {
    try {
      const form = new FormData();
      form.append('query', query); form.append('sender_id', senderId);
      form.append('conversation_id', crypto.randomUUID());
      form.append('file', file.buffer, file.originalname);
      const response = await axios.post(`${this.AGENT_API_BASE}/chat_with_pdf`, form, {
        headers: form.getHeaders(), timeout: 60000
      });
      return { success: true, ...response.data };
    } catch (e) {
      return { success: false, error: e.message };
    }
  }

  private async ensureRoomMembership(roomId: string, userId: string) {
    try {
      await this.supabaseService.from('room_members').upsert({ room_id: roomId, user_id: userId }, { onConflict: 'room_id,user_id' });
    } catch (e) {}
  }

  async generateSmartMessage(snapshotId: string, tone: string, taId: string, config: { instruction?: string; pronouns?: string; taName?: string }) {
    const context = await this.getAtRiskContext(snapshotId);
    if (!context) throw new NotFoundException();
    
    const prompt = `[ROLE] Bạn là ${config.taName}, một Trợ Giảng (Teaching Assistant) xuất sắc và tận tâm.
[OBJECTIVE] Soạn 1 tin nhắn nhắn tin riêng (DM) khéo léo để hỗ trợ học viên "${context.student_info.name}".
[CONTEXT] Học viên này đang được hệ thống báo cáo rủi ro với lý do: "${context.at_risk_data.reason}".
[RULES]
- Xưng hô bắt buộc: ${config.pronouns}.
- Tone giọng chính: ${tone}.
- Chi tiết chỉ dẫn và luật riêng:
${config.instruction}
[OUTPUT FORMAT] CHỈ trả về trực tiếp nội dung tin nhắn sẽ gửi đi. TUYỆT ĐỐI không thêm lời chào, lời giải thích hay bất kỳ bình luận nào của AI (VD: không dùng "Dưới đây là tin nhắn...").`;

    const aiRes = await this.callAgentChat('', prompt, taId);
    return { success: true, data: { content: aiRes.answer || aiRes.content || aiRes.response, context } };
  }

  async generateStressTestData(spaceId: string) {
    for (let i = 1; i <= 20; i++) {
      const uid = crypto.randomUUID();
      const email = `stress_${i}@test.com`;
      await this.supabaseService.from('profiles').upsert({ id: uid, display_name: `Học viên Stress ${i}`, email, username: `stress_${uid.substring(0,5)}` });
      await this.supabaseService.from('space_members').upsert({ space_id: spaceId, user_id: uid, role: 'member' });
      await this.supabaseService.from('at_risk_snapshots').insert({ space_id: spaceId, user_id: uid, level: 'warning', reason: 'Stress Test Data' });
    }
    return { success: true };
  }
}

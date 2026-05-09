import { Injectable, Logger, NotFoundException, ForbiddenException, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { SupabaseService } from '../../database/supabase.service';
import { MessagesService } from '../messages/messages.service';
import { RoomsService } from '../rooms/rooms.service';
import { RedisService } from '../../redis/redis.service';
import { RedisKeys } from '../../redis/keys';
import { DMsService } from '../dms/dms.service';
import * as crypto from 'crypto';

@Injectable()
export class TaService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TaService.name);
  private workerInterval: NodeJS.Timeout;

  constructor(
    private readonly supabaseService: SupabaseService,
    private readonly messagesService: MessagesService,
    private readonly roomsService: RoomsService,
    private readonly redisService: RedisService,
    private readonly dmsService: DMsService,
  ) {}

  /**
   * Khởi chạy Worker quét hàng đợi khi Module được khởi tạo
   */
  onModuleInit() {
    this.logger.log('TA Background Worker initialized. Scanning for scheduled tasks every 60s...');
    this.workerInterval = setInterval(() => this.processScheduledTasks(), 60000);
  }

  onModuleDestroy() {
    if (this.workerInterval) clearInterval(this.workerInterval);
  }

  /**
   * Quét và xử lý các bản thảo đã đến giờ gửi
   */
  async processScheduledTasks() {
    try {
      const now = new Date().toISOString();
      this.logger.debug(`[Worker] Checking for tasks scheduled before ${now}...`);
      
      const { data: pendingTasks, error } = await this.supabaseService
        .from('ai_summary_drafts')
        .select('*')
        .eq('status', 'scheduled')
        .lte('scheduled_at', now);

      if (error) {
        this.logger.error(`[Worker] Error fetching tasks: ${error.message}`);
        return;
      }

      if (pendingTasks && pendingTasks.length > 0) {
        this.logger.log(`[Worker] Found ${pendingTasks.length} tasks to process.`);
        for (const task of pendingTasks) {
          try {
            this.logger.log(`[Worker] Executing task ${task.id} (${task.draft_type})...`);
            
            // Lấy ID người tạo từ metadata
            const creatorId = task.metadata?.created_by;
            
            // Nếu không có ID người tạo, chúng ta cần một ID hợp lệ từ hệ thống hoặc bỏ qua việc đăng tin
            if (!creatorId) {
              this.logger.warn(`[Worker] Task ${task.id} has no creator ID in metadata. Skipping auto-post.`);
              // Vẫn đánh dấu là đã xử lý nhưng báo lỗi
              await this.supabaseService.from('ai_summary_drafts').update({ status: 'error', metadata: { ...task.metadata, error: 'No creator ID' } }).eq('id', task.id);
              continue;
            }

            await this.approveSummary(task.id, creatorId);
            this.logger.log(`[Worker] Task ${task.id} processed successfully.`);
          } catch (taskError) {
            this.logger.error(`[Worker] Failed to process task ${task.id}: ${taskError.message}`);
          }
        }
      }
    } catch (e) {
      this.logger.error(`[Worker] Critical error: ${e.message}`);
    }
  }

  /**
   * Quét rủi ro học viên (Nâng cấp với Academic Signals & Baseline)
   */
  async scanAtRiskStudents(spaceId: string) {
    this.logger.log(`Scanning at-risk students (Ready for Academic Integration) for space: ${spaceId}`);

    const { data: members, error: membersError } = await this.supabaseService
      .from('space_members')
      .select(`user_id, role, profiles (id, display_name, last_seen)`)
      .eq('space_id', spaceId)
      .eq('role', 'member'); // Chỉ quét những người là học viên (member)

    if (membersError) throw membersError;

    const yesterday = new Date();
    yesterday.setHours(yesterday.getHours() - 24);

    const { data: recentMessages } = await this.supabaseService
      .from('messages')
      .select('user_id, content, created_at')
      .eq('space_id', spaceId)
      .gt('created_at', yesterday.toISOString());

    const now = new Date();
    const snapshots: any[] = [];
    const confusionKeywords = ['không hiểu', 'khó quá', 'giúp với', 'lỗi rồi', 'bế tắc', 'chưa xong', 'sao lại'];

    for (const member of members) {
      const profile = member.profiles as any;
      if (!profile) continue;

      let riskScore = 0;
      let signals: string[] = [];
      let type = 'absence';
      
      // Placeholder cho dữ liệu từ các team khác
      let academicScore = 0; 
      let homeworkStatus = 'none';

      const userMessages = recentMessages?.filter(m => m.user_id === profile.id) || [];
      
      // Đảm bảo parse ngày tháng chuẩn ISO
      const lastSeenStr = profile.last_seen;
      const lastSeen = lastSeenStr ? new Date(lastSeenStr) : null;
      
      let hoursSinceSeen = 999;
      if (lastSeen && !isNaN(lastSeen.getTime())) {
        // Sử dụng UTC để tính toán chính xác tuyệt đối
        const diffMs = Date.now() - lastSeen.getTime();
        hoursSinceSeen = diffMs / (1000 * 60 * 60); // Trả về số thực để chính xác đến từng giây
      }

      this.logger.log(`[DEBUG] Student ${profile.display_name}: LastSeen UTC = ${lastSeen?.toISOString()}, Hours Offline = ${hoursSinceSeen}`);

      // 1. Phân tích tín hiệu Vắng mặt (Absence)
      if (hoursSinceSeen >= 72) {
        riskScore += 5;
        signals.push('Vắng mặt > 72h');
      } else if (hoursSinceSeen >= 48) {
        riskScore += 3;
        signals.push('Vắng mặt > 48h');
      }

      // --- LOGIC: STUCK ---
      const confusingMsg = userMessages.find(m => confusionKeywords.some(key => m.content.toLowerCase().includes(key)));
      if (confusingMsg) {
        riskScore += 3; // Giảm xuống +3 để tránh single-signal Critical
        signals.push('Bế tắc/Cầu cứu');
        type = 'stuck';
      }

      // --- LOGIC: LURKING (BỎ THEO ĐỀ XUẤT) ---
      // Không còn tự động tính điểm im lặng để tránh false positive

      // --- LOGIC: ACADEMIC (Sẵn sàng để Platform Team đẩy vào) ---
      // Ví dụ: Nếu homework_status là 'late' -> +3 điểm
      // Logic này sẽ được kích hoạt khi team Platform bắt đầu gửi dữ liệu homework

      let level: 'critical' | 'warning' | null = null;
      if (riskScore >= 5) level = 'critical';
      else if (riskScore >= 2) level = 'warning';

      if (level) {
        snapshots.push({
          space_id: spaceId,
          user_id: profile.id,
          level,
          reason: signals.join(' + '),
          hours_since_active: hoursSinceSeen,
          academic_score: academicScore,
          homework_status: homeworkStatus,
          metadata: { 
            type, 
            score: riskScore, 
            signals, 
            last_msg: confusingMsg?.content,
            last_seen: lastSeen?.toISOString() 
          }
        });
      }
    }

    // Sync to DB (Safe Sync)
    if (snapshots.length > 0) {
      for (const snapshot of snapshots) {
        try {
          // 1. Tìm tất cả snapshot hiện có của user trong space này
          const { data: allExisting, error: fetchError } = await this.supabaseService
            .from('at_risk_snapshots')
            .select('id, level, is_resolved, metadata') // Tạm thời bỏ resolved_at nếu chưa chắc chắn có
            .eq('space_id', spaceId)
            .eq('user_id', snapshot.user_id)
            .order('created_at', { ascending: false });

          if (fetchError) throw fetchError;

          if (allExisting && allExisting.length > 0) {
            const [existing, ...duplicates] = allExisting;
            
            // Xóa các bản ghi trùng lặp
            if (duplicates.length > 0) {
              await this.supabaseService.from('at_risk_snapshots').delete().in('id', duplicates.map(d => d.id));
            }

            // Nếu snapshot hiện tại chưa được giải quyết, ta cập nhật nó
            if (!existing.is_resolved) {
              const updatePayload: any = {
                level: snapshot.level,
                reason: snapshot.reason,
                hours_since_active: snapshot.hours_since_active,
                created_at: new Date().toISOString()
              };
              if (snapshot.metadata) updatePayload.metadata = snapshot.metadata;
              if (snapshot.academic_score) updatePayload.academic_score = snapshot.academic_score;

              await this.supabaseService.from('at_risk_snapshots').update(updatePayload).eq('id', existing.id);
            } 
            // Nếu đã giải quyết, ta kiểm tra xem có nên kích hoạt lại không
            else {
              // Lấy resolved_at từ các nguồn (DB mới, metadata hoặc fallback là created_at của log)
              const resolvedAtStr = (existing as any).resolved_at || existing.metadata?.resolved_at;
              
              const isLevelEscalated = (existing.level === 'warning' || existing.level === 'high') && snapshot.level === 'critical';
              
              const twelveHoursAgo = new Date();
              twelveHoursAgo.setHours(twelveHoursAgo.getHours() - 12);

              if (resolvedAtStr) {
                const resolvedAt = new Date(resolvedAtStr);
                const isCoolDownOver = resolvedAt < twelveHoursAgo;

                if (isLevelEscalated || isCoolDownOver) {
                  this.logger.log(`[Scan] Reactivating alert for user ${snapshot.user_id} (Escalated: ${isLevelEscalated}, CoolDown: ${isCoolDownOver})`);
                  await this.supabaseService.from('at_risk_snapshots').insert(snapshot);
                } else {
                  this.logger.debug(`[Scan] Still in cooldown for user ${snapshot.user_id}. Resolved at: ${resolvedAtStr}`);
                }
              } else {
                // Fallback: Nếu không có resolved_at, ta dựa vào metadata.updated_at hoặc chính created_at của record
                // Nhưng an toàn nhất là chỉ kích hoạt lại nếu thực sự leo thang rủi ro (Warning -> Critical)
                if (isLevelEscalated) {
                  this.logger.log(`[Scan] Reactivating alert for user ${snapshot.user_id} due to Escalation (No resolved_at found)`);
                  await this.supabaseService.from('at_risk_snapshots').insert(snapshot);
                } else {
                  this.logger.debug(`[Scan] Alert for ${snapshot.user_id} is already resolved. Skipping reactivation without escalation.`);
                }
              }
            }
          } else {
            await this.supabaseService.from('at_risk_snapshots').insert(snapshot);
          }
        } catch (saveError) {
          this.logger.error(`Failed to sync snapshot for user ${snapshot.user_id}: ${saveError.message}`);
        }
      }
    }
    return { scanned: members.length, atRiskCount: snapshots.length };
  }

  /**
   * STUB: Xử lý kết quả Quiz (Dành cho Chat UI Team)
   */
  async handleQuizResponse(userId: string, spaceId: string, score: number) {
    this.logger.log(`Quiz response received for user ${userId}: Score ${score}`);
    // Logic: Cập nhật academic_score và re-evaluate At-Risk
    return { status: 'success' };
  }

  /**
   * STUB: Xác nhận điểm danh (Dành cho Chat UI Team)
   */
  async handleAttendanceConfirm(userId: string, spaceId: string) {
    this.logger.log(`Attendance confirmed for user ${userId}`);
    // Logic: Giảm điểm vắng mặt
    return { status: 'success' };
  }

  async getAtRiskList(spaceId: string) {
    const { data, error } = await this.supabaseService
      .from('at_risk_snapshots')
      .select(`
        id, level, reason, hours_since_active, created_at, metadata, 
        academic_score, homework_status, 
        profiles:user_id (id, display_name, avatar_url)
      `)
      .eq('space_id', spaceId)
      .eq('is_resolved', false)
      .order('created_at', { ascending: false });

    if (error) {
      this.logger.error(`Error fetching at-risk list: ${error.message}`);
      // Fallback: Nếu lỗi do thiếu cột mới, hãy thử query lại với các cột cũ
      const { data: oldData } = await this.supabaseService
        .from('at_risk_snapshots')
        .select(`id, level, reason, hours_since_active, created_at, metadata, profiles:user_id (id, display_name, avatar_url)`)
        .eq('space_id', spaceId).eq('is_resolved', false).order('created_at', { ascending: false });
      return oldData || [];
    }
    return data || [];
  }

  async getSummaryQueue(spaceId: string) {
    return (await this.supabaseService
      .from('ai_summary_drafts')
      .select('*')
      .eq('space_id', spaceId)
      .in('status', ['pending', 'scheduled'])
      .order('created_at', { ascending: false })
    ).data || [];
  }

  async approveSummary(draftId: string, taId: string) {
    this.logger.log(`[Approve] 🚀 START: Approval for draft ${draftId} by user ${taId}`);
    
    // 1. Lấy thông tin bản thảo
    const { data: draft, error: fetchError } = await this.supabaseService
      .from('ai_summary_drafts')
      .select('*')
      .eq('id', draftId)
      .single();

    if (fetchError || !draft) {
      this.logger.error(`[Approve] ❌ Draft not found: ${fetchError?.message}`);
      throw new NotFoundException('Không tìm thấy bản thảo AI');
    }

    // 2. Cập nhật trạng thái thành 'sent' (đã gửi)
    await this.supabaseService
      .from('ai_summary_drafts')
      .update({ 
        status: 'sent', 
        approved_by: taId, 
        approved_at: new Date().toISOString() 
      })
      .eq('id', draftId);

    // Xác định ID người gửi thực tế (ưu tiên ID người tạo nếu là Worker)
    const taIdToUse = taId === 'SYSTEM_WORKER' ? draft.metadata?.created_by : taId;

    // 3. Tìm phòng chat mục tiêu
    const { data: rooms } = await this.supabaseService
      .from('rooms')
      .select('id, name')
      .eq('space_id', draft.space_id);
    
    if (rooms && rooms.length > 0) {
        this.logger.log(`[Approve] 🔎 Space ${draft.space_id} has ${rooms.length} rooms:`);
        rooms.forEach(r => this.logger.log(`   - [${r.id}] "${r.name}"`));

        // Ưu tiên tìm phòng theo từ khóa
        const priorityKeywords = draft.draft_type === 'announcement' 
          ? ['Thông Báo', 'Announcements', 'News', 'Chung'] 
          : ['Bài Giảng', 'Lớp Học', 'General', 'Chat', 'Thảo Luận'];

        let targetRoom: any = null;
        for (const kw of priorityKeywords) {
          targetRoom = rooms.find(r => r.name.toLowerCase().includes(kw.toLowerCase()));
          if (targetRoom) {
            this.logger.log(`[Approve] ✅ Match found! Using keyword "${kw}" -> Room: "${targetRoom.name}" (${targetRoom.id})`);
            break;
          }
        }

        if (!targetRoom) {
          targetRoom = rooms[0];
          this.logger.warn(`[Approve] ⚠️ No keyword match. Falling back to first room: "${targetRoom.name}" (${targetRoom.id})`);
        }

        try {
          this.logger.log(`[Approve] 📤 Sending message to room "${targetRoom.name}" as user ${taIdToUse}...`);
          
          // Đảm bảo TA là thành viên của phòng (DB & Redis)
          await this.ensureRoomMembership(targetRoom.id, taIdToUse);

          // Sử dụng MessagesService để gửi tin nhắn (kích hoạt WebSocket & Redis)
          const result = await this.messagesService.createMessage(targetRoom.id, taIdToUse, {
            content: draft.content
          });
          
          this.logger.log(`[Approve] ✨ SUCCESS! Message ID: ${result.id} is now in room "${targetRoom.name}"`);
        } catch (msgError) {
          this.logger.error(`[Approve] ❌ ERROR during message creation: ${msgError.message}`);
          throw msgError; // Ném lỗi ra để Controller và UI biết
        }
    } else {
      this.logger.error(`[Approve] 🛑 Absolutely no rooms found in space ${draft.space_id}. Cannot post.`);
    }

    // 4. Nhật ký hành động
    try {
      const isAnnouncement = draft.draft_type === 'announcement';
      await this.supabaseService.from('ta_action_logs').insert({ 
        ta_id: taId, 
        action_type: isAnnouncement ? 'sent_announcement' : 'approved_summary', 
        space_id: draft.space_id,
        notes: isAnnouncement 
          ? `Đã gửi thông báo AI: ${draft.metadata?.title || 'Không tiêu đề'}`
          : `Duyệt & Đăng tóm tắt bài giảng (${draft.draft_type})`
      });
    } catch (e) {
      this.logger.error(`[Approve] Error logging action: ${e.message}`);
    }
    return { success: true };
  }

  async scheduleSummary(draftId: string, scheduledAt: string, taId: string) {
    // 1. Lấy metadata hiện tại
    const { data: draft } = await this.supabaseService
      .from('ai_summary_drafts')
      .select('metadata')
      .eq('id', draftId)
      .single();

    const newMetadata = {
      ...(draft?.metadata || {}),
      created_by: taId,
      scheduled_by: taId,
    };

    // 2. Cập nhật trạng thái và metadata
    await this.supabaseService.from('ai_summary_drafts').update({
      status: 'scheduled',
      scheduled_at: scheduledAt,
      metadata: newMetadata
    }).eq('id', draftId);

    return { success: true };
  }
  async cancelSchedule(draftId: string) {
    await this.supabaseService.from('ai_summary_drafts').update({ 
      status: 'pending', 
      scheduled_at: null 
    }).eq('id', draftId);
    return { success: true };
  }

  async getActionLogs(spaceId: string) {
    // 1. Thử lấy log theo space_id (ưu tiên dữ liệu mới)
    const { data, error } = await this.supabaseService
      .from('ta_action_logs')
      .select(`*, ta:ta_id (display_name, avatar_url), student:student_id (display_name)`)
      .eq('space_id', spaceId)
      .order('created_at', { ascending: false })
      .limit(50);
    
    if (error) {
      this.logger.warn(`[Logs] Failed to filter by space_id: ${error.message}. Returning all logs as fallback.`);
      // 2. Fallback: Lấy toàn bộ log (cho tới khi migration được thực thi)
      const { data: fallbackData } = await this.supabaseService
        .from('ta_action_logs')
        .select(`*, ta:ta_id (display_name, avatar_url), student:student_id (display_name)`)
        .order('created_at', { ascending: false })
        .limit(50);
      return fallbackData || [];
    }

    return data || [];
  }

  async getAtRiskContext(snapshotId: string) {
    const { data: snapshot } = await this.supabaseService.from('at_risk_snapshots').select(`*, profiles:user_id(display_name, last_seen)`).eq('id', snapshotId).single();
    if (!snapshot) throw new NotFoundException('Snapshot not found');
    const profile = snapshot.profiles as any;
    const context = {
      student_info: { 
        id: snapshot.user_id,
        name: profile?.display_name, 
        last_seen: profile?.last_seen 
      },
      at_risk_data: { 
        space_id: snapshot.space_id,
        level: snapshot.level, score: snapshot.metadata?.score,
        academic: { score: snapshot.academic_score, homework: snapshot.homework_status },
        signals: snapshot.metadata?.signals, last_msg: snapshot.metadata?.last_msg 
      },
      agent_instruction: { tone: snapshot.level === 'critical' ? 'Urgent' : 'Helpful', objective: 'Re-engage: ' + snapshot.reason }
    };

    this.logger.log(`[AtRiskContext] Returning context for snapshot ${snapshotId}: ${JSON.stringify(context)}`);
    return context;
  }

  async saveLectureSlide(spaceId: string, file: any, userId: string) {
    try {
      await this.supabaseService.from('ta_action_logs').insert({ 
        ta_id: userId, 
        action_type: 'upload_document', 
        notes: `Tài liệu: ${file.originalname}`,
        space_id: spaceId 
      });
    } catch (e) {
      this.logger.error(`Could not log upload action: ${e.message}`);
      try {
        await this.supabaseService.from('ta_action_logs').insert({ 
          ta_id: userId, 
          action_type: 'upload_document', 
          notes: `Tài liệu: ${file.originalname} - Fallback` 
        });
      } catch (f) { /* Ignore final logging error */ }
    }
    
    return { 
      filename: file.originalname, 
      size: file.size, 
      uploaded_at: new Date().toISOString(),
      url: 'https://example.com/mock-storage/' + file.originalname 
    };
  }

  /**
   * Thu nạp tín hiệu rủi ro từ các nguồn bên ngoài (LMS, Chat, Agent)
   * Hỗ trợ cơ chế Hoàn phục (Recovery) khi weight_delta âm.
   */
  async ingestSignal(dto: any) {
    const { space_id, user_id, source, signal_type, weight_delta, metadata: signalMetadata } = dto;

    // 1. Tìm snapshot chưa resolved hiện tại
    const { data: existing } = await this.supabaseService
      .from('at_risk_snapshots')
      .select('*')
      .eq('space_id', space_id)
      .eq('user_id', user_id)
      .eq('is_resolved', false)
      .single();

    let currentScore = 0;
    let currentSignals: string[] = [];
    let currentMetadata = {};

    if (existing) {
      currentMetadata = existing.metadata || {};
      currentScore = currentMetadata['score'] || 0;
      currentSignals = currentMetadata['signals'] || [];
    }

    // 2. Tính toán điểm mới (Cơ chế Cộng dồn & Khấu trừ)
    const newScore = Math.max(0, currentScore + weight_delta);
    
    // 3. Cập nhật danh sách tín hiệu
    // Nếu là điểm trừ (Recovery), ta thêm tiền tố để UI nhận diện
    const finalSignalType = weight_delta < 0 ? `recovered:${signal_type}` : signal_type;
    
    if (!currentSignals.includes(finalSignalType)) {
      currentSignals.push(finalSignalType);
    }

    const updatedMetadata = {
      ...currentMetadata,
      score: newScore,
      signals: currentSignals,
      last_signal: {
        source,
        type: signal_type,
        delta: weight_delta,
        timestamp: new Date().toISOString(),
        ...signalMetadata
      }
    };

    // 4. Phân loại lại cấp độ dựa trên điểm số mới
    const level = newScore >= 5 ? 'critical' : newScore >= 2 ? 'warning' : 'normal';

    const payload = {
      space_id,
      user_id,
      level,
      reason: `Tín hiệu mới: ${signal_type} (${weight_delta > 0 ? '+' : ''}${weight_delta}đ)`,
      metadata: updatedMetadata,
      is_resolved: false,
      created_at: new Date().toISOString()
    };

    if (existing) {
      await this.supabaseService.from('at_risk_snapshots').update(payload).eq('id', existing.id);
    } else {
      await this.supabaseService.from('at_risk_snapshots').insert(payload);
    }

    this.logger.log(`[TA-HUB] Ingested signal for user ${user_id}: ${signal_type} (Delta: ${weight_delta}). New Score: ${newScore}, Level: ${level}`);

    return { success: true, newScore, level };
  }

  /**
   * Tạo bản thảo tóm tắt buổi học (Dùng cho AI Summary Flow)
   */
  async createSummaryDraft(dto: any) {
    const { spaceId, roomId, content, draft_type, metadata } = dto;
    const { data, error } = await this.supabaseService
      .from('ai_summary_drafts')
      .insert({
        space_id: spaceId,
        room_id: roomId,
        content: content,
        draft_type: draft_type || 'lesson_recap',
        status: 'pending',
        metadata: metadata || {}
      })
      .select()
      .single();

  if (error) throw error;
    return data;
  }

  /**
   * Cập nhật bản thảo tóm tắt (Cho phép sửa trước khi gửi)
   */
  async updateSummaryDraft(draftId: string, updates: any) {
    const { data, error } = await this.supabaseService
      .from('ai_summary_drafts')
      .update(updates)
      .eq('id', draftId)
      .select()
      .single();

    if (error) throw error;
    return data;
  }

  /**
   * Gọi Agent API để tóm tắt hoặc trả lời câu hỏi (Dùng cho Recap thực tế)
   */
  async callAgentChat(spaceId: string, query: string, senderId: string) {
    try {
      const sessionId = crypto.randomUUID();
      this.logger.log(`Calling Agent Chat [Session: ${sessionId}] for space: ${spaceId}`);
      
      const response = await fetch('https://anhkhoiphan-092-agent-api.hf.space/api/v1/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversation_id: sessionId,
          query: query,
          sender_id: senderId
        })
      });
      
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.detail || errorData.message || `Agent API error: ${response.status}`);
      }
      
      const data = await response.json();
      this.logger.log(`Agent Chat Response [Status: ${response.status}]: ${JSON.stringify(data)}`);
      return { success: true, ...data };
    } catch (error) {
      this.logger.error(`Agent Chat API failed: ${error.message}`);
      return { success: false, message: error.message };
    }
  }

  /**
   * Gọi Agent API với File (PDF hoặc Ảnh)
   */
  async callAgentWithFile(spaceId: string, query: string, senderId: string, file: any) {
    try {
      const sessionId = crypto.randomUUID();
      this.logger.log(`Calling Agent File API [Session: ${sessionId}] for space: ${spaceId} with file: ${file.originalname || 'unknown'}`);
      
      const formData = new FormData();
      formData.append('conversation_id', sessionId);
      formData.append('sender_id', senderId);
      formData.append('query', query);
      
      // Chuyển đổi Multer file sang Blob/File để fetch gửi đi
      const fileBlob = new Blob([file.buffer], { type: file.mimetype });
      formData.append('file', fileBlob, file.originalname);

      const endpoint = file.mimetype === 'application/pdf' 
        ? 'https://anhkhoiphan-092-agent-api.hf.space/api/v1/chat_with_pdf'
        : 'https://anhkhoiphan-092-agent-api.hf.space/api/v1/chat_with_image';

      const response = await fetch(endpoint, {
        method: 'POST',
        body: formData
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.detail || errorData.message || `Agent File API error: ${response.status}`);
      }
      
      const data = await response.json();
      this.logger.log(`Agent File Response [Status: ${response.status}]: ${JSON.stringify(data)}`);
      return { success: true, ...data };
    } catch (error) {
      this.logger.error(`Agent File API failed: ${error.message}`);
      return { success: false, message: error.message };
    }
  }

  /**
   * Đảm bảo người dùng là thành viên của phòng chat (Cập nhật cả Database & Redis Cache)
   */
  private async ensureRoomMembership(roomId: string, userId: string) {
    try {
      // 1. Luôn cập nhật Redis Cache để chắc chắn MessagesService không chặn tin
      const memberKey = RedisKeys.room.members(roomId);
      await this.redisService.sadd(memberKey, userId);
      await this.redisService.expire(memberKey, 86400); // 1 ngày

      // 2. Kiểm tra và cập nhật Database
      const { data: membership } = await this.supabaseService
        .from('room_members')
        .select('id')
        .eq('room_id', roomId)
        .eq('user_id', userId)
        .maybeSingle();

      if (!membership) {
        this.logger.log(`[Membership] User ${userId} not in DB for room ${roomId}. Adding...`);
        await this.supabaseService.from('room_members').insert({
          room_id: roomId,
          user_id: userId
        });
      }
      
      this.logger.log(`[Membership] Confirmed membership for ${userId} in room ${roomId} (Redis & DB)`);
    } catch (error) {
      this.logger.error(`[Membership] Failed to ensure membership: ${error.message}`);
    }
  }

  async resolveAlert(snapshotId: string, taId: string, spaceId?: string) {
    this.logger.log(`[Resolve] Resolving alert ${snapshotId} by TA ${taId}`);
    
    const now = new Date().toISOString();

    // 1. Thử cập nhật với các cột mới
    const { error: primaryError } = await this.supabaseService
      .from('at_risk_snapshots')
      .update({ 
        is_resolved: true,
        resolved_by: taId,
        resolved_at: now
      })
      .eq('id', snapshotId);

    // 2. Nếu lỗi (có thể do thiếu cột resolved_at), hãy fallback sang cập nhật metadata
    if (primaryError) {
      this.logger.warn(`[Resolve] Primary update failed (likely missing columns), falling back to metadata storage.`);
      const { data: current } = await this.supabaseService.from('at_risk_snapshots').select('metadata').eq('id', snapshotId).single();
      await this.supabaseService
        .from('at_risk_snapshots')
        .update({ 
          is_resolved: true,
          resolved_by: taId,
          metadata: { ...(current?.metadata || {}), resolved_at: now }
        })
        .eq('id', snapshotId);
    }

    // Ghi log hành động (có try-catch để tránh crash cả luồng nếu thiếu cột space_id)
    try {
      await this.supabaseService.from('ta_action_logs').insert({ 
        ta_id: taId, 
        action_type: 'dismissed_alert', 
        snapshot_id: snapshotId,
        space_id: spaceId,
        notes: 'Đã xử lý cảnh báo (Agent)'
      });
    } catch (logError) {
      this.logger.error(`[Resolve] Could not log action to DB: ${logError.message}`);
      // Fallback insert không có space_id
      try {
        await this.supabaseService.from('ta_action_logs').insert({ 
          ta_id: taId, 
          action_type: 'dismissed_alert', 
          snapshot_id: snapshotId,
          notes: 'Đã xử lý cảnh báo (Agent) - Fallback No SpaceID'
        });
      } catch (f) { /* Ignore */ }
    }

    return { success: true };
  }

  async sendSmartMessage(dto: {
    taId: string;
    studentId: string;
    content: string;
    spaceId?: string;
    snapshotId?: string;
  }) {
    const { taId, studentId, content, spaceId, snapshotId } = dto;
    this.logger.log(`[SmartMessage] TA ${taId} sending DM to student ${studentId}`);

    try {
      // 1. Gửi tin nhắn thông qua DMsService (tự động tạo conversation nếu chưa có)
      const result = await this.dmsService.sendDMMessage(taId, {
        recipientId: studentId,
        content: content
      });

      // 2. Nếu có snapshotId đi kèm, tự động resolve alert đó
      if (snapshotId) {
        await this.resolveAlert(snapshotId, taId, spaceId);
      }

      // 3. Ghi log hành động gửi tin nhắn
      try {
        await this.supabaseService.from('ta_action_logs').insert({ 
          ta_id: taId, 
          student_id: studentId,
          action_type: 'sent_dm', 
          snapshot_id: snapshotId || null,
          space_id: spaceId,
          notes: 'Đã gửi tin nhắn riêng qua Agent'
        });
      } catch (logErr) {
        try {
          await this.supabaseService.from('ta_action_logs').insert({ 
            ta_id: taId, 
            student_id: studentId,
            action_type: 'sent_dm', 
            snapshot_id: snapshotId || null,
            notes: 'Đã gửi tin nhắn riêng qua Agent - Fallback'
          });
        } catch (f) { /* Ignore */ }
      }

      return { 
        success: true, 
        conversationId: result.conversationId,
        messageId: result.message.id 
      };
    } catch (error) {
      this.logger.error(`[SmartMessage] Failed to send DM: ${error.message}`);
      throw error;
    }
  }
  /**
   * AI: Tạo bản thảo tin nhắn thông minh dựa trên context rủi ro (v2.0)
   */
  async generateSmartMessage(snapshotId: string, tone: string, taId: string, config: { instruction?: string, pronouns?: string, taName?: string }) {
    const context = await this.getAtRiskContext(snapshotId);
    const { student_info, at_risk_data } = context;
    const { instruction, pronouns, taName } = config;

    const toneMap = {
      helpful: 'Thân thiện, hỗ trợ, sẵn sàng lắng nghe',
      urgent: 'Nghiêm túc, trực diện, nhấn mạnh vào sự quan trọng của việc học tập',
      inspire: 'Khích lệ, truyền động lực, khơi gợi niềm đam mê lập trình',
      casual: 'Gần gũi, như một người bạn/người anh đi trước'
    };

    const hours = Math.floor(at_risk_data.hours_since_active || 0);
    const timeInfo = hours === 0 ? 'vừa mới đây' : hours < 24 ? `${hours} giờ qua` : `${Math.floor(hours/24)} ngày nay`;

    const prompt = `Bạn là ${taName || 'một Trợ giảng'}, đang trực tiếp quản lý lớp học tại VinClassroom.
Nhiệm vụ: Soạn tin nhắn DM riêng cho học viên ${student_info.name} đang gặp rủi ro mức độ ${at_risk_data.level.toUpperCase()}.

DỮ LIỆU NGỮ CẢNH:
- Người gửi (Bạn): ${taName || 'Trợ giảng'}
- Học viên: ${student_info.name}
- Tình trạng: ${at_risk_data.signals}
- Thời gian im lặng: Đã khoảng ${timeInfo} bạn ấy chưa hoạt động tích cực.
- Xưng hô bắt buộc: ${pronouns || 'mình - bạn'}
- Giọng văn: ${toneMap[tone] || toneMap.helpful}
- Hướng dẫn bổ sung từ bạn: ${instruction || 'Không có'}

CẤU TRÚC TIN NHẮN MONG MUỐN:
1. Mở đầu: Chào hỏi bằng tên học viên. Hãy giới thiệu tự nhiên bạn là ${taName || 'TA của lớp'}.
2. Thân bài: Hỏi thăm xem họ có gặp khó khăn gì không. Đề cập đến việc bạn nhận thấy "${at_risk_data.signals}".
3. Đề xuất: Đưa ra lời đề nghị giúp đỡ cụ thể từ phía bạn.
4. Kết thúc: Một câu chúc hoặc lời kêu gọi phản hồi nhẹ nhàng.

YÊU CẦU QUAN TRỌNG:
- Bạn đang viết tin nhắn này với tư cách CÁ NHÂN bạn (${taName}), không phải là một hệ thống AI trả lời hộ.
- Tuyệt đối tuân thủ xưng hô "${pronouns || 'mình - bạn'}".
- Tin nhắn phải tự nhiên, ấm áp, giống người thật viết.
- Độ dài: Ngắn gọn, súc tích (dưới 150 từ).`;

    this.logger.log(`[SmartMessage v2] Generating for ${student_info.name} with tone ${tone}`);
    
    const aiResponse = await this.callAgentChat(at_risk_data.space_id || 'global', prompt, taId);
    const aiContent = aiResponse.answer || aiResponse.response || aiResponse.content || 
                     (typeof aiResponse === 'string' ? aiResponse : JSON.stringify(aiResponse));

    return {
      success: true,
      data: {
        content: aiContent,
        context: context
      }
    };
  }
}

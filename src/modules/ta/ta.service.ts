import { Injectable, Logger, NotFoundException, ForbiddenException } from '@nestjs/common';
import { SupabaseService } from '../../database/supabase.service';

@Injectable()
export class TaService {
  private readonly logger = new Logger(TaService.name);

  constructor(private readonly supabaseService: SupabaseService) {}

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
 riskScore += 3; signals.push('Vắng mặt > 48h'); }

      // --- LOGIC: LURKING ---
      if (hoursSinceSeen < 24 && userMessages.length === 0) {
        riskScore += 2;
        signals.push('Im lặng (Lurker)');
        type = 'lurking';
      }

      // --- LOGIC: STUCK ---
      const confusingMsg = userMessages.find(m => confusionKeywords.some(key => m.content.toLowerCase().includes(key)));
      if (confusingMsg) {
        riskScore += 5;
        signals.push('Bế tắc/Cầu cứu');
        type = 'stuck';
      }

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
          const { data: existing } = await this.supabaseService
            .from('at_risk_snapshots')
            .select('id')
            .eq('space_id', spaceId)
            .eq('user_id', snapshot.user_id)
            .eq('is_resolved', false);

          if (existing && existing.length > 0) {
            const [main, ...extra] = existing;
            if (extra.length > 0) await this.supabaseService.from('at_risk_snapshots').delete().in('id', extra.map(e => e.id));
            
            const updatePayload: any = {
              level: snapshot.level,
              reason: snapshot.reason,
              hours_since_active: snapshot.hours_since_active,
              is_resolved: false, // Tái kích hoạt nếu vẫn còn rủi ro
              created_at: new Date().toISOString()
            };
            // Chỉ thêm các cột mới nếu cần (Sẽ tự catch nếu thiếu cột)
            if (snapshot.metadata) updatePayload.metadata = snapshot.metadata;
            if (snapshot.academic_score) updatePayload.academic_score = snapshot.academic_score;

            await this.supabaseService.from('at_risk_snapshots').update(updatePayload).eq('id', main.id);
          } else {
            await this.supabaseService.from('at_risk_snapshots').insert(snapshot);
          }
        } catch (saveError) {
          this.logger.error(`Failed to save metadata for user ${snapshot.user_id}, falling back to basic fields.`);
          
          // Thử tìm lại record cũ để update thay vì insert mới
          const { data: existing } = await this.supabaseService
            .from('at_risk_snapshots')
            .select('id')
            .eq('space_id', spaceId)
            .eq('user_id', snapshot.user_id)
            .eq('is_resolved', false);

          const fallbackPayload = {
            level: snapshot.level,
            reason: snapshot.reason,
            hours_since_active: snapshot.hours_since_active,
            created_at: new Date().toISOString()
          };

          if (existing && existing.length > 0) {
            await this.supabaseService.from('at_risk_snapshots').update(fallbackPayload).eq('id', existing[0].id);
          } else {
            await this.supabaseService.from('at_risk_snapshots').insert({
              ...fallbackPayload,
              space_id: spaceId,
              user_id: snapshot.user_id
            });
          }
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

  async resolveAlert(snapshotId: string, taId: string) {
    const { data } = await this.supabaseService.from('at_risk_snapshots').update({ is_resolved: true, resolved_by: taId }).eq('id', snapshotId).select().single();
    await this.supabaseService.from('ta_action_logs').insert({
      ta_id: taId, student_id: data.user_id, action_type: 'dismissed_alert', snapshot_id: snapshotId,
      notes: `Xử lý rủi ro [Score: ${data.metadata?.score}] - ${data.reason}`
    });
    return data;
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
    const { data: draft } = await this.supabaseService.from('ai_summary_drafts').select('*').eq('id', draftId).single();
    if (!draft) throw new NotFoundException('Draft not found');

    // 1. Cập nhật trạng thái
    await this.supabaseService.from('ai_summary_drafts').update({ 
      status: 'approved', 
      approved_by: taId, 
      approved_at: new Date().toISOString() 
    }).eq('id', draftId);

    // 2. Xác định tên phòng dựa trên loại bản thảo
    const targetRoomName = draft.draft_type === 'announcement' ? 'Thông Báo' : 'Bài Giảng';
    
    this.logger.log(`Searching for '${targetRoomName}' room in space: ${draft.space_id}`);
    const { data: room, error: roomError } = await this.supabaseService
      .from('rooms')
      .select('id')
      .eq('space_id', draft.space_id)
      .ilike('name', targetRoomName)
      .maybeSingle();

    if (roomError) {
      this.logger.error(`Error finding room: ${roomError.message}`);
    }

    // 3. Nếu tìm thấy phòng, tự động đăng nội dung
    if (room) {
       this.logger.log(`Posting ${draft.draft_type} to room: ${room.id}`);
       const { error: msgError } = await this.supabaseService.from('messages').insert({
         room_id: room.id,
         user_id: taId,
         content: draft.content
       });
       if (msgError) {
         this.logger.error(`Error inserting message: ${msgError.message}`);
       }
    } else {
      this.logger.warn(`Room '${targetRoomName}' not found in space ${draft.space_id}. Message not posted.`);
    }

    // 4. Nhật ký hành động
    await this.supabaseService.from('ta_action_logs').insert({ 
      ta_id: taId, 
      action_type: 'approved_summary', 
      notes: `Duyệt & Đăng tóm tắt bài giảng (${draft.draft_type})` 
    });

    return { success: true };
  }

  async scheduleSummary(draftId: string, scheduledAt: string) {
    await this.supabaseService.from('ai_summary_drafts').update({ 
      status: 'scheduled', 
      scheduled_at: scheduledAt 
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
    return (await this.supabaseService.from('ta_action_logs').select(`*, ta:ta_id (display_name, avatar_url), student:student_id (display_name)`).order('created_at', { ascending: false }).limit(50)).data || [];
  }

  async getAtRiskContext(snapshotId: string) {
    const { data: snapshot } = await this.supabaseService.from('at_risk_snapshots').select(`*, profiles:user_id(display_name, last_seen)`).eq('id', snapshotId).single();
    if (!snapshot) throw new NotFoundException('Snapshot not found');
    const profile = snapshot.profiles as any;
    return {
      student_info: { name: profile?.display_name, last_seen: profile?.last_seen },
      at_risk_data: { 
        level: snapshot.level, score: snapshot.metadata?.score,
        academic: { score: snapshot.academic_score, homework: snapshot.homework_status },
        signals: snapshot.metadata?.signals, last_msg: snapshot.metadata?.last_msg 
      },
      agent_instruction: { tone: snapshot.level === 'critical' ? 'Urgent' : 'Helpful', objective: 'Re-engage: ' + snapshot.reason }
    };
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
}

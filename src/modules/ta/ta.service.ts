import { Injectable, Logger, NotFoundException, ForbiddenException, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { SupabaseService } from '../../database/supabase.service';
import { MessagesService } from '../messages/messages.service';
import { RoomsService } from '../rooms/rooms.service';
import { RedisService } from '../../redis/redis.service';
import { DMsService } from '../dms/dms.service';
import { FastApiClient } from '../../common/clients/fastapi.client';
import * as crypto from 'crypto';
import axios from 'axios';
import FormData from 'form-data';
import { Readable } from 'stream';
import { GenerateQuizDto, UpdateQuizDto, SendQuizDto, SubmitAttemptDto, QuizQuestionDto } from './dto/quiz.dto';
import { QuizData, FastApiQuizResponse } from './dto/fastapi-quiz.dto';

type FastApiRiskSignalItem = {
  text?: string;
  points?: number;
  room_id?: string;
  suggested_points?: number;
};

type FastApiRiskSignals = {
  stuck_phrases?: FastApiRiskSignalItem[];
  unanswered_questions?: FastApiRiskSignalItem[];
  frustration_phrases?: FastApiRiskSignalItem[];
};

@Injectable()
export class TaService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TaService.name);
  private workerInterval: NodeJS.Timeout;
  private readonly AGENT_API_BASE = TaService.normalizeAgentApiBase(process.env.AGENT_API_URL || process.env.FASTAPI_URL);
  private readonly fastApiClient: FastApiClient;
  private readonly RESOLVED_SNAPSHOT_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

  private static normalizeAgentApiBase(rawUrl?: string): string {
    const baseUrl = (rawUrl || 'https://anhkhoiphan-092-agent-api.hf.space/api/v1').replace(/\/$/, '');
    return /\/api\/v\d+$/i.test(baseUrl) ? baseUrl : `${baseUrl}/api/v1`;
  }

  constructor(
    private readonly supabaseService: SupabaseService,
    private readonly messagesService: MessagesService,
    private readonly roomsService: RoomsService,
    private readonly redisService: RedisService,
    private readonly dmsService: DMsService,
  ) {
    this.fastApiClient = new FastApiClient(this.logger, this.AGENT_API_BASE, 180000);
  }

  onModuleInit() {
    this.logger.log('TA Background Worker initialized (v3.2).');
    this.workerInterval = setInterval(() => {
      this.processScheduledTasks();
      this.generateDailyQuizSummaries().catch(err =>
        this.logger.error(`Daily quiz summary generation failed: ${err.message}`));
    }, 60000);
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
            if (creatorId) await this.approveSummary(task.id, creatorId, task.space_id);
            else await this.supabaseService.from('ai_summary_drafts').update({ status: 'error' }).eq('id', task.id);
          } catch (e) {
            this.logger.error(`Failed scheduled task ${task.id}: ${e.message}`);
          }
        }
      }
    } catch (e) {
      this.logger.error(`Error in processScheduledTasks: ${e.message}`, e.stack);
    }
  }

  async scanAtRiskStudents(spaceId: string) {
    this.logger.log(`Scanning at-risk: ${spaceId}`);
    const { data: members, error: membersError } = await this.supabaseService
      .from('space_members')
      .select(`user_id, profiles (id, display_name, last_seen, avatar_url)`)
      .eq('space_id', spaceId)
      .eq('role', 'member');

    if (membersError) {
      this.logger.error(`Failed to load space members for at-risk scan: ${membersError.message}`);
      throw new Error(`Failed to load space members: ${membersError.message}`);
    }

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

    const nowDate = new Date();
    const now = nowDate.toISOString();
    const { data: resolvedSnapshots, error: resolvedSnapshotsError } = await this.supabaseService
      .from('at_risk_snapshots')
      .select('id, user_id, resolved_at, updated_at')
      .eq('space_id', spaceId)
      .eq('is_resolved', true);

    const { data: activeSnapshots, error: activeSnapshotsError } = await this.supabaseService
      .from('at_risk_snapshots')
      .select('id, user_id')
      .eq('space_id', spaceId)
      .eq('is_resolved', false);

    if (resolvedSnapshotsError) {
      this.logger.error(`Failed to load resolved at-risk snapshots: ${resolvedSnapshotsError.message}`);
      throw new Error(`Failed to load resolved at-risk snapshots: ${resolvedSnapshotsError.message}`);
    }

    if (activeSnapshotsError) {
      this.logger.error(`Failed to load active at-risk snapshots: ${activeSnapshotsError.message}`);
      throw new Error(`Failed to load active at-risk snapshots: ${activeSnapshotsError.message}`);
    }

    const activeSnapshotIdByUser = new Map<string, string>();
    for (const snapshot of activeSnapshots || []) {
      activeSnapshotIdByUser.set(snapshot.user_id, snapshot.id);
    }

    const latestResolvedByUser = new Map<string, { id: string; resolved_at?: string | null; updated_at?: string | null }>();
    for (const snapshot of resolvedSnapshots || []) {
      const current = latestResolvedByUser.get(snapshot.user_id);
      const currentTime = this.getResolvedSnapshotTime(current)?.getTime() || 0;
      const candidateTime = this.getResolvedSnapshotTime(snapshot)?.getTime() || 0;
      if (!current || candidateTime > currentTime) {
        latestResolvedByUser.set(snapshot.user_id, snapshot);
      }
    }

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
          quiz_avg_score?: number;
          quiz_normalized?: number;
        };
      };
      score_breakdown?: {
        last_seen_normalized: number;
        fastapi_normalized: number;
        quiz_normalized: number;
      };
      weights_applied?: {
        last_seen: number;
        fastapi_signals: number;
        quiz_avg_score: number;
      };
    }> = [];

    let criticalCount = 0, warningCount = 0, cooldownSkippedCount = 0;

    // Get at-risk settings for this space
    const settings = await this.getAtRiskSettings(spaceId);
    const { weights, thresholds } = settings;

    this.logger.log(`[AtRisk] Using weights: ${JSON.stringify(weights)}, thresholds: warning=${thresholds.warning}, critical=${thresholds.critical}`);

    // STEP 0: Fetch FastAPI signals for all students (call once, not per-student)
    let fastApiSignalsMap = new Map<string, FastApiRiskSignals>();
    let fastApiAvailable = false;
    try {
      const fastApiResult = await this.analyzeAtRiskSignals(spaceId, 168);
      if (fastApiResult.success && fastApiResult.students && fastApiResult.students.length > 0) {
        fastApiAvailable = true;
        for (const student of fastApiResult.students) {
          if (student && student.sender_id) {
            fastApiSignalsMap.set(student.sender_id, student.signals || {});
          }
        }
        this.logger.log(`[AtRisk] FastAPI signals loaded for ${fastApiSignalsMap.size} students`);
      }
    } catch (err) {
      const error = err as { message?: string };
      this.logger.warn(`[AtRisk] FastAPI signals unavailable: ${error.message || 'unknown error'} - will use 0 for fastapiNorm`);
    }

    for (const m of members) {
      const p = m.profiles as unknown as { id: string; display_name: string; last_seen: string | null; avatar_url: string | null } | null | undefined;
      if (!p?.id) continue;

      const lastSeen = p.last_seen ? new Date(p.last_seen) : new Date(0);
      const hours = (Date.now() - lastSeen.getTime()) / 3600000;

      // STEP 1: Normalize last seen (0-10 scale)
      const lastNorm = this.normalizeLastSeen(hours);

      // STEP 2: Get FastAPI signals from pre-fetched map
      const fastApiSignals = fastApiSignalsMap.get(p.id) || {
        stuck_phrases: [],
        unanswered_questions: [],
        frustration_phrases: []
      };

      // Calculate signal points from FastAPI result
      const stuckPhrases = this.normalizeRiskSignalItems(fastApiSignals.stuck_phrases);
      const unansweredQuestions = this.normalizeRiskSignalItems(fastApiSignals.unanswered_questions);
      const frustrationPhrases = this.normalizeRiskSignalItems(fastApiSignals.frustration_phrases);
      const stuckPoints = stuckPhrases.reduce((sum, s) => sum + s.points, 0);
      const unansweredPoints = unansweredQuestions.reduce((sum, q) => sum + q.points, 0);
      const frustrationPoints = frustrationPhrases.reduce((sum, f) => sum + f.points, 0);

      const signals = {
        absence_points: 0, // absence handled separately via last_seen
        stuck_points: stuckPoints,
        unanswered_q_points: unansweredPoints,
        frustration_points: frustrationPoints,
        stuck_phrases: stuckPhrases,
        unanswered_questions: unansweredQuestions,
        frustration_phrases: frustrationPhrases
      };
      const fastapiNorm = this.normalizeFastApiSignals(signals);

      // STEP 3: Get quiz average score (last 30 days)
      let quizAvg: number | null = null;
      try {
        quizAvg = await this.getStudentQuizAvg(spaceId, p.id);
      } catch (err) {
        const error = err as { message?: string };
        this.logger.warn(`[AtRisk] Quiz avg failed for user ${p.id}: ${error.message || 'unknown error'}`);
        // quizAvg stays null, which normalizes to 0 (neutral - no quiz data)
      }
      const quizNorm = this.normalizeQuizAvg(quizAvg);
      if (quizAvg !== null) {
        (signals as typeof signals & { quiz_avg_score: number; quiz_normalized: number }).quiz_avg_score = quizAvg;
        (signals as typeof signals & { quiz_normalized: number }).quiz_normalized = quizNorm;
      }

      // STEP 4: Calculate weighted total score
      const totalScore = this.calculateWeightedScore(lastNorm, fastapiNorm, quizNorm, weights);

      // STEP 5: Classify risk level
      const riskLevel = this.classifyRiskLevel(totalScore, thresholds);

      // Auto-resolve: If student is now safe, resolve existing active snapshot
      if (riskLevel === 'safe') {
        const activeSnapshotId = activeSnapshotIdByUser.get(p.id);
        if (activeSnapshotId) {
          // Auto-resolve the snapshot - student has recovered
          await this.supabaseService
            .from('at_risk_snapshots')
            .update({
              is_resolved: true,
              resolved_at: now,
              resolved_by: null, // Auto-resolve, not by TA
              reason: `Đã phục hồi: Risk score ${totalScore.toFixed(1)} về mức an toàn`,
              updated_at: now
            })
            .eq('id', activeSnapshotId);
          this.logger.log(`[AtRisk] Auto-resolved snapshot ${activeSnapshotId} for user ${p.id} (score: ${totalScore.toFixed(1)})`);
        }
        continue; // Skip to next student
      }

      // Student is at-risk (warning or critical)
      if (this.isResolvedSnapshotInCooldown(latestResolvedByUser.get(p.id), nowDate)) {
        cooldownSkippedCount++;
        continue;
      }

      // Build reason string with all risk factors
      const reasons: string[] = [];

      // Absence reason
      if (hours >= 72) reasons.push(`Vắng mặt > 72h (${Math.round(hours)}h)`);
      else if (hours >= 48) reasons.push(`Vắng mặt > 48h (${Math.round(hours)}h)`);
      else if (hours >= 24) reasons.push(`Vắng mặt > 24h (${Math.round(hours)}h)`);

      // Chat signal reasons
      if (signals.stuck_phrases?.length > 0) {
        reasons.push(`Stuck: ${signals.stuck_phrases[0].text}`);
      }
      if (signals.unanswered_questions?.length > 0) {
        reasons.push(`Chưa trả lời: ${signals.unanswered_questions[0].text}`);
      }
      if (signals.frustration_phrases?.length > 0) {
        reasons.push(`Frustration: ${signals.frustration_phrases[0].text}`);
      }

      // Quiz reason
      if (quizAvg !== null && quizNorm >= 7) {
        if (quizAvg < 50) reasons.push(`Điểm quiz rất thấp (${quizAvg.toFixed(1)}%)`);
        else if (quizAvg < 70) reasons.push(`Điểm quiz dưới kỳ vọng (${quizAvg.toFixed(1)}%)`);
      }

      const reason = reasons.join(', ') || `Risk score: ${totalScore.toFixed(1)}`;

      // Count by level
      if (riskLevel === 'critical') criticalCount++;
      else if (riskLevel === 'warning') warningCount++;

      snapshots.push({
        space_id: spaceId,
        user_id: p.id,
        level: riskLevel,
        reason,
        hours_since_active: Math.round(hours),
        is_resolved: false,
        created_at: now,
        updated_at: now,
        metadata: {
          score: totalScore,
          signals
        },
        score_breakdown: {
          last_seen_normalized: lastNorm,
          fastapi_normalized: fastapiNorm,
          quiz_normalized: quizNorm
        },
        weights_applied: weights
      });
    }

    // Upsert all snapshots
    if (snapshots.length > 0) {
      for (const s of snapshots) {
        const activeSnapshotId = activeSnapshotIdByUser.get(s.user_id);
        const resolvedSnapshot = latestResolvedByUser.get(s.user_id);
        const payload = { ...s, resolved_at: null, resolved_by: null };
        const query = activeSnapshotId
          ? this.supabaseService.from('at_risk_snapshots').update(payload).eq('id', activeSnapshotId)
          : resolvedSnapshot
            ? this.supabaseService.from('at_risk_snapshots').update(payload).eq('id', resolvedSnapshot.id)
            : this.supabaseService.from('at_risk_snapshots').insert(payload);

        const { error } = await query;
        if (error) {
          this.logger.error(`Failed to save at-risk snapshot for user ${s.user_id}: ${error.message}`);
          throw new Error(`Failed to save at-risk snapshot: ${error.message}`);
        }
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
        warning_count: warningCount,
        cooldown_skipped_count: cooldownSkippedCount
      }
    };
  }

  private isResolvedSnapshotInCooldown(
    snapshot: { resolved_at?: string | null; updated_at?: string | null } | undefined,
    now: Date,
  ): boolean {
    const resolvedTime = this.getResolvedSnapshotTime(snapshot);
    if (!resolvedTime) return false;
    return now.getTime() - resolvedTime.getTime() < this.RESOLVED_SNAPSHOT_COOLDOWN_MS;
  }

  private getResolvedSnapshotTime(
    snapshot: { resolved_at?: string | null; updated_at?: string | null } | undefined,
  ): Date | null {
    const rawTime = snapshot?.resolved_at || snapshot?.updated_at;
    if (!rawTime) return null;

    const parsed = new Date(rawTime);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  private normalizeRiskSignalItems(items?: FastApiRiskSignalItem[]) {
    return (items || []).map((item) => {
      const points = Number(item.points ?? item.suggested_points ?? 0);
      return {
        text: item.text || '',
        points: Number.isFinite(points) ? points : 0,
        room_id: item.room_id || '',
        suggested_points: Number.isFinite(points) ? points : 0
      };
    });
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
    return (data || []).map((snapshot) => this.normalizeAtRiskSnapshotForUi(snapshot));
  }

  private normalizeAtRiskSnapshotForUi(snapshot: Record<string, unknown>) {
    const metadata = (snapshot.metadata || {}) as Record<string, unknown>;
    const rawSignals = metadata.signals;

    if (Array.isArray(rawSignals)) {
      return snapshot;
    }

    // Preserve score_breakdown and weights_applied for UI display
    return {
      ...snapshot,
      metadata: {
        ...metadata,
        signal_details: rawSignals,
        signals: this.buildRiskSignalLabels(metadata, String(snapshot.reason || ''))
      },
      // Keep these fields for RiskCard breakdown display
      score_breakdown: snapshot.score_breakdown,
      weights_applied: snapshot.weights_applied
    };
  }

  private buildRiskSignalLabels(metadata: Record<string, unknown>, reason: string): string[] {
    const signals = metadata.signals as Record<string, unknown> | undefined;
    const labels: string[] = [];

    if (signals && typeof signals === 'object') {
      if (Number(signals.absence_points || 0) > 0) labels.push('ABSENCE');
      if (Number(signals.stuck_points || 0) > 0) labels.push('STUCK');
      if (Number(signals.unanswered_q_points || 0) > 0) labels.push('QUESTION');
      if (Number(signals.frustration_points || 0) > 0) labels.push('FRUSTRATION');
    }

    if (labels.length === 0 && reason) {
      labels.push(reason);
    }

    return labels;
  }

  async analyzeAtRiskSignals(spaceId: string, hours: number = 168) {
    // Input validation
    if (!spaceId) {
      throw new NotFoundException('spaceId is required');
    }
    if (!Number.isInteger(hours) || hours < 1 || hours > 720) {
      throw new NotFoundException('hours must be an integer between 1 and 720');
    }

    this.logger.log(`Analyzing at-risk signals via FastAPI for space: ${spaceId} (${hours}h window)`);

    const { data: members } = await this.supabaseService
      .from('space_members')
      .select(`user_id, profiles (id, display_name, last_seen, avatar_url)`)
      .eq('space_id', spaceId)
      .eq('role', 'member');

    if (!members || members.length === 0) {
      return {
        success: true,
        analyzed_at: new Date().toISOString(),
        space_id: spaceId,
        students: []
      };
    }

    const { data: rooms } = await this.supabaseService
      .from('rooms')
      .select('id')
      .eq('space_id', spaceId);

    if (!rooms || rooms.length === 0) {
      return {
        success: true,
        analyzed_at: new Date().toISOString(),
        space_id: spaceId,
        students: []
      };
    }

    // Normalize room IDs: Add "room-" prefix if missing
    // This is required because the FastAPI endpoint expects room IDs with "room-" prefix
    const roomIds = rooms.map(r => r.id.startsWith('room-') ? r.id : `room-${r.id}`);

    try {
      // Call FastAPI endpoint for LLM-based signal analysis
      const fastApiResult = await this.fastApiClient.analyzeAtRisk(roomIds, hours);

      // Merge absence_points from Supabase profiles
      const students = fastApiResult.students.map(student => {
        // Validate student object structure
        if (!student || typeof student !== 'object' || !student.sender_id) {
          this.logger.warn(`Invalid student object in FastAPI response`);
          return null;
        }

        const member = members.find(m => m.user_id === student.sender_id);
        const profile = member?.profiles as {
          id: string;
          display_name: string;
          last_seen: string | null;
          avatar_url: string
        } | undefined;

        let absence_points = 0;
        if (profile?.last_seen) {
          const lastSeen = new Date(profile.last_seen);
          const hoursSinceActive = (Date.now() - lastSeen.getTime()) / 3600000;
          if (hoursSinceActive >= 72) absence_points = 5;
          else if (hoursSinceActive >= 48) absence_points = 3;
        }

        const total_score = absence_points +
          (student.signals?.stuck_phrases?.reduce((sum, s) => sum + (s.suggested_points || 0), 0) || 0) +
          (student.signals?.frustration_phrases?.reduce((sum, s) => sum + (s.suggested_points || 0), 0) || 0) +
          (student.signals?.unanswered_questions?.reduce((sum, q) => sum + (q.suggested_points || 0), 0) || 0);

        return {
          sender_id: student.sender_id,
          sender_name: student.sender_name || profile?.display_name || 'Unknown',
          total_score,
          absence_points,
          signals: {
            stuck_phrases: Array.isArray(student.signals?.stuck_phrases) ? student.signals.stuck_phrases : [],
            unanswered_questions: Array.isArray(student.signals?.unanswered_questions) ? student.signals.unanswered_questions : [],
            frustration_phrases: Array.isArray(student.signals?.frustration_phrases) ? student.signals.frustration_phrases : []
          }
        };
      }).filter(Boolean); // Remove null entries

      return {
        success: true,
        analyzed_at: new Date().toISOString(),
        space_id: spaceId,
        students
      };
    } catch (error) {
      this.logger.error(`FastAPI analysis failed for space ${spaceId}: ${error.message}`);

      // Return failure response so frontend can detect it programmatically
      return {
        success: false,
        analyzed_at: new Date().toISOString(),
        space_id: spaceId,
        students: [],
        error: error.message || 'FastAPI analysis failed'
      };
    }
  }

  async resolveAlert(snapshotId: string, taId: string, spaceId: string) {
    const snapshot = await this.markAlertResolved(snapshotId, taId);
    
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

  private async markAlertResolved(snapshotId: string, taId: string): Promise<{ user_id: string } | null> {
    const { data: snapshot } = await this.supabaseService
      .from('at_risk_snapshots')
      .select('user_id, is_resolved')
      .eq('id', snapshotId)
      .single();

    if (!snapshot || snapshot.is_resolved) {
      return null;
    }

    await this.supabaseService
      .from('at_risk_snapshots')
      .update({ is_resolved: true, resolved_by: taId, resolved_at: new Date().toISOString() })
      .eq('id', snapshotId);

    return { user_id: snapshot.user_id };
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

  async approveSummary(draftId: string, taId: string, spaceId: string) {
    this.logger.log(`Approving draft ${draftId} by TA ${taId} for space ${spaceId}`);
    const { data: draft } = await this.supabaseService.from('ai_summary_drafts').select('*').eq('id', draftId).single();
    if (!draft) {
      this.logger.error(`Draft ${draftId} not found`);
      throw new NotFoundException();
    }

    // Validate draft belongs to the requested space
    if (draft.space_id !== spaceId) {
      this.logger.error(`Space mismatch: draft.space_id=${draft.space_id}, requested spaceId=${spaceId}`);
      throw new ForbiddenException('Draft does not belong to the specified space');
    }

    this.logger.log(`Draft found: space_id=${draft.space_id}, type=${draft.draft_type}`);
    await this.supabaseService.from('ai_summary_drafts').update({ status: 'sent', approved_by: taId, approved_at: new Date().toISOString() }).eq('id', draftId);

    const { data: rooms } = await this.supabaseService.from('rooms').select('id, name').eq('space_id', draft.space_id);
    this.logger.log(`Found ${rooms?.length || 0} rooms for space ${draft.space_id}`);

    if (rooms && rooms.length > 0) {
      let targetRoom;
      if (draft.draft_type === 'lesson_recap') {
        targetRoom = rooms.find(r => r.name.toLowerCase().includes('bài giảng') || r.name.toLowerCase().includes('bai giang'));
        this.logger.log(`Looking for lesson_recap room, found: ${targetRoom?.name || 'none'}`);
      } else if (draft.draft_type === 'announcement') {
        targetRoom = rooms.find(r => r.name.toLowerCase().includes('thông báo') || r.name.toLowerCase().includes('thong bao'));
        this.logger.log(`Looking for announcement room, found: ${targetRoom?.name || 'none'}`);
      }

      targetRoom = targetRoom || rooms.find(r => r.name.toLowerCase().includes('chung')) || rooms[0];
      this.logger.log(`Final target room: ${targetRoom?.name || 'none'}`);

      if (!targetRoom) {
        this.logger.error(`No target room found for space ${draft.space_id}, draft ${draftId}`);
        return { success: true, message: 'No room to send to' };
      }

      await this.ensureRoomMembership(targetRoom.id, taId);
      await this.messagesService.createMessage(targetRoom.id, taId, { content: draft.content });

      const deadlines = draft.metadata?.deadlines || [];
      if (Array.isArray(deadlines) && deadlines.length > 0) {
        this.logger.log(`Sending ${deadlines.length} deadlines as second message`);
        const deadlinesText = this.formatDeadlinesMessage(deadlines);
        await this.messagesService.createMessage(targetRoom.id, taId, { content: deadlinesText });
      }
    } else {
      this.logger.warn(`No rooms found for space ${draft.space_id}`);
    }
    return { success: true };
  }

  private formatDeadlinesMessage(deadlines: Array<{title: string; due_date: string; description?: string}>): string {
    if (!deadlines || deadlines.length === 0) return '';

    const lines = [
      '📌 **Deadlines cần lưu ý:**',
      ''
    ];

    for (const d of deadlines) {
      const deadlineLine = d.due_date ? `• *${d.title}* - Hạn: ${d.due_date}` : `• *${d.title}*`;
      lines.push(deadlineLine);
      if (d.description) {
        lines.push(`  → ${d.description}`);
      }
    }

    return lines.join('\n');
  }

  async scheduleSummary(draftId: string, scheduledAt: string, taId: string) {
    // Get existing metadata to preserve deadlines and other fields
    const { data: existing } = await this.supabaseService.from('ai_summary_drafts').select('metadata').eq('id', draftId).single();
    const existingMetadata = existing?.metadata || {};

    await this.supabaseService.from('ai_summary_drafts').update({
      status: 'scheduled',
      scheduled_at: scheduledAt,
      metadata: {
        ...existingMetadata,
        created_by: existingMetadata.created_by || taId,
        scheduled_by: taId
      }
    }).eq('id', draftId);
    return { success: true };
  }

  async cancelSchedule(draftId: string) {
    await this.supabaseService.from('ai_summary_drafts').update({ status: 'pending', scheduled_at: null }).eq('id', draftId);
    return { success: true };
  }

  async updateSummaryDraft(draftId: string, updates: Record<string, unknown>) {
    const { data, error } = await this.supabaseService.from('ai_summary_drafts').update(updates).eq('id', draftId).select().single();

    if (error || !data) {
      this.logger.error(`Failed to update summary draft ${draftId}: ${error?.message}`);
      throw new Error(`Failed to update summary draft: ${error?.message || 'No data returned'}`);
    }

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

    if (dto.snapshotId) await this.markAlertResolved(dto.snapshotId, dto.taId);
    return { success: true, conversationId: result.conversationId };
  }

  async createSummaryDraft(dto: { spaceId: string; content: string; draft_type?: string; metadata?: Record<string, unknown> }) {
    const payload = {
      space_id: dto.spaceId,
      content: dto.content,
      draft_type: dto.draft_type || 'lesson_recap',
      status: 'pending',
      metadata: dto.metadata || {}
    };

    const { data, error } = await this.supabaseService.from('ai_summary_drafts').insert(payload).select().single();

    if (error || !data) {
      this.logger.error(`Failed to create summary draft: ${error?.message}`);
      throw new Error(`Failed to create summary draft: ${error?.message || 'No data returned'}`);
    }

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
      // Chỉ lưu metadata vào database, không cần gọi FastAPI (tiết kiệm thời gian)
      // File sẽ được sử dụng khi gọi AI với file (callAgentWithFile)
      const slide = {
        id: crypto.randomUUID(),
        filename: file.originalname,
        uploaded_by: userId,
        uploaded_at: new Date().toISOString(),
        file_size: file.size,
        content_type: file.mimetype
      };

      const { data: existingSpaces } = await this.supabaseService
        .from('spaces')
        .select('metadata')
        .eq('id', spaceId)
        .single();

      const slides = existingSpaces?.metadata?.slides || [];
      slides.push(slide);

      await this.supabaseService
        .from('spaces')
        .update({ metadata: { ...existingSpaces?.metadata || {}, slides } })
        .eq('id', spaceId);

      return {
        success: true,
        filename: file.originalname,
        uploaded_at: slide.uploaded_at,
        conversation_id: `space-${spaceId}`
      };
    } catch (e) {
      this.logger.error(`Failed to upload slide: ${e.message}`);
      return { success: false, error: e.message };
    }
  }

  async callAgentChat(spaceId: string, query: string, senderId: string) {
    this.logger.log(`[AgentChat] Calling agent for space ${spaceId}, sender ${senderId}, query length: ${query.length}`);
    try {
      const response = await axios.post(`${this.AGENT_API_BASE}/chat`, {
        query, sender_id: senderId, conversation_id: crypto.randomUUID()
      }, { timeout: 90000 });
      this.logger.log(`[AgentChat] Success: ${response.data.answer?.substring(0, 100) || 'N/A'}...`);
      return { success: true, ...response.data };
    } catch (e: unknown) {
      const error = e as { message?: string; stack?: string; response?: { data?: unknown } };
      this.logger.error(`[AgentChat] Error: ${error.message}`, error.stack);
      const responseData = error.response?.data ? ` | response: ${JSON.stringify(error.response.data)}` : '';
      return { success: false, error: `${error.message}${responseData}` };
    }
  }

  async callAgentWithFile(
    spaceId: string,
    query: string,
    senderId: string,
    file: Express.Multer.File,
    conversationId?: string
  ) {
    const startTime = Date.now();
    const safeQuery = query || '';
    const finalConversationId = conversationId || `room-${spaceId}`;
    this.logger.log(`[AgentWithFile] Start: ${file.originalname}, size: ${file.size}, sender: ${senderId}, conversation: ${finalConversationId}, query length: ${safeQuery.length}`);
    try {
      const form = new FormData();
      form.append('conversation_id', finalConversationId);
      form.append('sender_id', senderId);
      form.append('query', safeQuery);
      form.append('file', Readable.from(file.buffer), {
        filename: file.originalname,
        contentType: file.mimetype || 'application/pdf'
      });

      const prepTime = Date.now() - startTime;
      this.logger.log(`[AgentWithFile] Prepared in ${prepTime}ms, calling FastAPI...`);

      const uploadStart = Date.now();
      let response;
      try {
        response = await axios.post(`${this.AGENT_API_BASE}/chat_with_pdf`, form, {
          headers: form.getHeaders(),
          timeout: 180000
        });
      } catch (uploadError: unknown) {
        if (safeQuery && this.shouldFallbackToIndexedPdfChat(uploadError)) {
          const fallbackTime = Date.now() - startTime;
          this.logger.warn(`[AgentWithFile] Direct PDF chat reset after ${fallbackTime}ms. Retrying with index-then-chat strategy...`);
          return await this.callAgentWithIndexedPdfFallback(finalConversationId, senderId, safeQuery, file, startTime);
        }
        throw uploadError;
      }
      const uploadTime = Date.now() - uploadStart;

      const totalTime = Date.now() - startTime;
      this.logger.log(`[AgentWithFile] Success: upload=${uploadTime}ms, total=${totalTime}ms - ${response.data.answer?.substring(0, 100) || 'N/A'}...`);
      return { success: true, ...response.data };
    } catch (e: unknown) {
      const error = e as { message?: string; stack?: string; response?: { data?: unknown } };
      const totalTime = Date.now() - startTime;
      this.logger.error(`[AgentWithFile] Error after ${totalTime}ms: ${error.message}`, error.stack);
      const responseData = error.response?.data ? ` | response: ${JSON.stringify(error.response.data)}` : '';
      return { success: false, error: `${error.message}${responseData}` };
    }
  }

  /**
   * Index PDF vào Qdrant knowledge base
   */
  private shouldFallbackToIndexedPdfChat(error: unknown): boolean {
    const axiosError = error as {
      code?: string;
      message?: string;
      response?: { status?: number };
    };
    if (axiosError.response?.status) return false;

    const message = axiosError.message || '';
    return axiosError.code === 'ECONNRESET' ||
      axiosError.code === 'ETIMEDOUT' ||
      message.includes('ECONNRESET') ||
      message.includes('socket hang up');
  }

  private async callAgentWithIndexedPdfFallback(
    conversationId: string,
    senderId: string,
    query: string,
    file: Express.Multer.File,
    startTime: number
  ) {
    const indexForm = new FormData();
    indexForm.append('conversation_id', conversationId);
    indexForm.append('sender_id', senderId);
    indexForm.append('query', '');
    indexForm.append('file', Readable.from(file.buffer), {
      filename: file.originalname,
      contentType: file.mimetype || 'application/pdf'
    });

    const indexStart = Date.now();
    const indexResponse = await axios.post(`${this.AGENT_API_BASE}/chat_with_pdf`, indexForm, {
      headers: indexForm.getHeaders(),
      timeout: 180000
    });
    const indexTime = Date.now() - indexStart;
    this.logger.log(`[AgentWithFile] Fallback index complete in ${indexTime}ms - ${indexResponse.data.answer?.substring(0, 100) || 'N/A'}...`);

    const chatStart = Date.now();
    const chatResponse = await axios.post(`${this.AGENT_API_BASE}/chat`, {
      conversation_id: conversationId,
      sender_id: senderId,
      query
    }, { timeout: 180000 });
    const chatTime = Date.now() - chatStart;
    const totalTime = Date.now() - startTime;

    this.logger.log(`[AgentWithFile] Fallback success: index=${indexTime}ms, chat=${chatTime}ms, total=${totalTime}ms - ${chatResponse.data.answer?.substring(0, 100) || 'N/A'}...`);
    return {
      success: true,
      strategy: 'indexed_pdf_chat',
      ...chatResponse.data
    };
  }

  async indexPdfToQdrant(spaceId: string, file: Express.Multer.File, conversationId: string) {
    this.logger.log(`[IndexPdf] Indexing file: ${file.originalname}, size: ${file.size}, space: ${spaceId}`);
    try {
      const result = await this.fastApiClient.indexPdf(conversationId, file.buffer, file.originalname);
      this.logger.log(`[IndexPdf] Indexed ${result.chunks_indexed} chunks from ${result.pdf_name}`);
      return {
        success: true,
        pdfName: result.pdf_name,
        chunksIndexed: result.chunks_indexed,
        conversationId
      };
    } catch (e: unknown) {
      const error = e as { message?: string; stack?: string; response?: { data?: unknown } };
      this.logger.error(`[IndexPdf] Error: ${error.message}`, error.stack);
      const responseData = error.response?.data ? ` | response: ${JSON.stringify(error.response.data)}` : '';
      return { success: false, error: `${error.message}${responseData}` };
    }
  }

  private async ensureRoomMembership(roomId: string, userId: string) {
    try {
      await this.supabaseService.from('room_members').upsert({ room_id: roomId, user_id: userId }, { onConflict: 'room_id,user_id' });
    } catch (e) {
      this.logger.warn(`Failed to ensure membership for room ${roomId}, user ${userId}: ${e.message}`);
    }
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

  // ==========================================
  // QUIZ FEATURE METHODS
  // ==========================================

  /**
   * Validates FastAPI quiz generation response structure
   * Ensures all required fields are present and correctly typed
   */
  private validateFastApiQuizResponse(result: unknown): result is FastApiQuizResponse {
    if (!result || typeof result !== 'object') {
      return false;
    }

    const obj = result as Record<string, unknown>;
    const questions = obj.questions;

    if (!Array.isArray(questions)) {
      return false;
    }

    // Validate each question has required fields
    return questions.every((q: unknown) => {
      if (typeof q !== 'object' || q === null) {
        return false;
      }

      const question = q as Record<string, unknown>;

      const hasRequiredFields =
        typeof question.order === 'number' &&
        typeof question.topic === 'string' &&
        ['easy', 'medium', 'hard'].includes(question.difficulty as string) &&
        typeof question.question_text === 'string' &&
        Array.isArray(question.options) &&
        typeof question.correct_answer === 'string';

      if (!hasRequiredFields) {
        this.logger.warn(`[FastAPI] Question missing required fields: ${JSON.stringify(q).substring(0, 100)}`);
        return false;
      }

      // Validate options array (at least 2 options, each with id and text)
      const options = question.options as unknown[];
      const hasValidOptions = options.length >= 2 && options.every((opt: unknown) => {
        if (typeof opt !== 'object' || opt === null) return false;
        const option = opt as Record<string, unknown>;
        return typeof option.id === 'string' && typeof option.text === 'string';
      });

      if (!hasValidOptions) {
        this.logger.warn(`[FastAPI] Question has invalid options: ${JSON.stringify(question.options).substring(0, 100)}`);
        return false;
      }

      return true;
    });
  }

  /**
   * Generate quiz from recap content using AI
   * Priority: FastAPI → Orchestrator Agent → Fallback Rule-Based
   */
  async generateQuiz(dto: GenerateQuizDto, userId: string) {
    let quizId: string | null = null;
    try {
      // Get recap content if provided
      let recapContent = '';
      if (dto.recap_id) {
        const { data: draft } = await this.supabaseService
          .from('ai_summary_drafts')
          .select('content, metadata')
          .eq('id', dto.recap_id)
          .single();
        recapContent = draft?.content || '';
        // Truncate to avoid token limit issues (Fix #7)
        if (recapContent.length > 4000) {
          recapContent = recapContent.substring(0, 4000) + '\n[... nội dung đã được cắt ngắn ...]';
        }
      }

      // Determine content source for FastAPI
      const contentForFastApi = recapContent || dto.topic || '';
      const questionCount = dto.k_question || 10;

      let quizData: QuizData | null = null;
      let generationSource: 'fastapi' | 'orchestrator' | 'fallback' = 'fallback';

      // ==========================================
      // ATTEMPT 1: FastAPI (Primary - High Priority)
      // ==========================================
      if (contentForFastApi) {
        try {
          this.logger.log(`[FastAPI] Attempting quiz generation for space ${dto.space_id} (${questionCount} questions)`);
          const fastApiResult = await this.fastApiClient.genQuiz(contentForFastApi, questionCount);

          // Validate response structure using type guard
          if (this.validateFastApiQuizResponse(fastApiResult)) {
            quizData = fastApiResult as QuizData;
            generationSource = 'fastapi';
            this.logger.log(`[FastAPI] Successfully generated ${fastApiResult.questions.length} questions`);
          } else {
            this.logger.warn(`[FastAPI] Invalid response structure`);
          }
        } catch (error) {
          const axiosError = error as { response?: { status?: number; data?: unknown } };
          const statusCode = axiosError.response?.status;
          const responseBody = axiosError.response?.data;
          this.logger.warn(
            `[FastAPI] Quiz generation failed: ${error.message} | ` +
            `status: ${statusCode || 'N/A'} | ` +
            `response: ${JSON.stringify(responseBody || {}).substring(0, 200)}`
          );
        }
      }

      // ==========================================
      // ATTEMPT 2: Orchestrator Agent (Fallback)
      // ==========================================
      if (!quizData) {
        this.logger.log('[Orchestrator] Falling back to agent-based quiz generation');
        const questionCount = dto.k_question || 10;

        const prompt = this.buildQuizGenerationPrompt(recapContent, dto.topic, questionCount);
        const aiResponse = await this.callAgentChat(dto.space_id, prompt, userId);
        const aiContent = this.extractAiContent(aiResponse);

        if (aiResponse.success && aiContent) {
          quizData = this.parseQuizResponse(aiContent);
          const questions = quizData?.questions;
          if (quizData && Array.isArray(questions) && questions.length > 0) {
            generationSource = 'orchestrator';
            this.logger.log(`[Orchestrator] Successfully generated ${questions.length} questions (requested: ${questionCount})`);
          } else {
            this.logger.warn('[Orchestrator] Invalid quiz structure from agent response');
            quizData = null;
          }
        } else {
          this.logger.warn(`[Orchestrator] Agent failed: success=${aiResponse.success}, hasContent=${!!aiContent}, error=${aiResponse.error || 'none'}`);
        }
      }

      // ==========================================
      // ATTEMPT 3: Rule-Based Fallback (Last Resort)
      // ==========================================
      if (!quizData) {
        this.logger.warn('[Fallback] All AI methods failed, using rule-based fallback quiz generator');
        const questionCount = dto.k_question || 10;
        quizData = this.buildFallbackQuizData(recapContent, dto.topic, questionCount);
        generationSource = 'fallback';
        this.logger.log(`[Fallback] Generated ${questionCount} questions (fallback mode)`);
      }

      // Ensure we have valid quizData at this point
      if (!quizData || !Array.isArray(quizData.questions) || quizData.questions.length === 0) {
        throw new Error('Quiz generation failed: no valid questions produced');
      }

      const quizQuestions = quizData.questions;

      // Create quiz record
      quizId = crypto.randomUUID();
      const now = new Date().toISOString();

      const insertPayload = {
        id: quizId,
        space_id: dto.space_id,
        lesson_id: dto.recap_id,
        title: String(quizData.title || 'Quiz'),
        description: String(quizData.description || ''),
        total_questions: quizQuestions.length,
        passing_score: Number(quizData.passing_score) || 60,
        status: 'draft',
        generated_from: dto.recap_id ? `recap_session_${dto.recap_id}` : 'manual',
        generated_at: now
      };

      const { data: createdQuiz, error: insertError } = await this.supabaseService
        .from('quizzes')
        .insert(insertPayload)
        .select('*')
        .single();

      if (insertError || !createdQuiz) {
        this.logger.error(`[QuizGen] Insert failed: ${insertError?.message}, data: ${JSON.stringify(insertPayload)}`);
        throw new Error(`Failed to create quiz: ${insertError?.message || 'No data returned'}`);
      }

      this.logger.log(`[QuizGen] Quiz inserted successfully: ${quizId}`);

      // Insert questions (bulk insert - Fix #10)
      const questionRows = quizQuestions.map((q: Record<string, unknown>) => ({
        quiz_id: quizId,
        order: Number(q.order) || 0,
        topic: String(q.topic || ''),
        difficulty: String(q.difficulty || 'medium'),
        question_text: String(q.question_text || ''),
        options: this.normalizeQuestionOptions(q.options),
        correct_answer: String(q.correct_answer || 'a'),
        explanation: String(q.explanation || '')
      }));
      await this.supabaseService.from('questions').insert(questionRows);

      this.logger.log(`[QuizGen] Quiz inserted successfully: ${quizId}`);
      return { success: true, data: createdQuiz };
    } catch (error) {
      // Cleanup: delete quiz if questions insertion failed
      if (quizId) {
        try {
          await this.supabaseService.from('quizzes').delete().eq('id', quizId);
        } catch (cleanupError) {
          this.logger.error(`Failed to cleanup orphaned quiz ${quizId}: ${cleanupError.message}`);
        }
      }
      this.logger.error(`[QuizGen] Failed to generate quiz: ${error.message}`, (error as Error).stack);
      return { success: false, error: error.message };
    }
  }

  /**
   * Get quiz by ID with questions
   */
  async getQuiz(quizId: string, userId: string) {
    const { data: quiz } = await this.supabaseService
      .from('quizzes')
      .select('*')
      .eq('id', quizId)
      .single();

    if (!quiz) throw new NotFoundException('Quiz not found');

    const { data: questions } = await this.supabaseService
      .from('questions')
      .select('*')
      .eq('quiz_id', quizId)
      .order('order', { ascending: true });

    return { success: true, data: { quiz, questions: questions || [] } };
  }

  /**
   * List quizzes by space so TA can reopen drafts and result boards later
   */
  async listQuizzes(spaceId: string) {
    const { data: quizzes, error } = await this.supabaseService
      .from('quizzes')
      .select('id, space_id, title, description, total_questions, passing_score, status, generated_at, sent_to_chat_at')
      .eq('space_id', spaceId)
      .order('generated_at', { ascending: false });

    if (error) {
      this.logger.error(`Failed to list quizzes for space ${spaceId}: ${error.message}`);
      return { success: false, error: error.message };
    }

    const quizIds = (quizzes || []).map((quiz) => quiz.id);
    let attempts: Array<{ quiz_id: string; total_score: number; passed: boolean }> = [];

    if (quizIds.length > 0) {
      const { data: attemptRows, error: attemptsError } = await this.supabaseService
        .from('quiz_attempts')
        .select('quiz_id, total_score, passed')
        .in('quiz_id', quizIds)
        .not('submitted_at', 'is', null);

      if (attemptsError) {
        this.logger.warn(`Failed to load quiz attempt counts: ${attemptsError.message}`);
      } else {
        attempts = attemptRows || [];
      }
    }

    const statsByQuiz = attempts.reduce((acc, attempt) => {
      if (!acc[attempt.quiz_id]) {
        acc[attempt.quiz_id] = { total_attempts: 0, score_sum: 0, passed_count: 0 };
      }
      acc[attempt.quiz_id].total_attempts += 1;
      acc[attempt.quiz_id].score_sum += Number(attempt.total_score || 0);
      if (attempt.passed) acc[attempt.quiz_id].passed_count += 1;
      return acc;
    }, {} as Record<string, { total_attempts: number; score_sum: number; passed_count: number }>);

    const data = (quizzes || []).map((quiz) => {
      const stats = statsByQuiz[quiz.id] || { total_attempts: 0, score_sum: 0, passed_count: 0 };
      return {
        ...quiz,
        total_attempts: stats.total_attempts,
        average_score: stats.total_attempts > 0 ? Math.round(stats.score_sum / stats.total_attempts) : 0,
        passed_count: stats.passed_count
      };
    });

    return { success: true, data };
  }

  /**
   * Update quiz (TA edit mode)
   */
  async updateQuiz(quizId: string, dto: UpdateQuizDto, userId: string) {
    const { data: existing } = await this.supabaseService
      .from('quizzes')
      .select('*')
      .eq('id', quizId)
      .single();

    if (!existing) throw new NotFoundException('Quiz not found');

    // Fix #3: Check for existing attempts before allowing updates
    const { count: attemptCount } = await this.supabaseService
      .from('quiz_attempts')
      .select('*', { count: 'exact', head: true })
      .eq('quiz_id', quizId);

    if (attemptCount && attemptCount > 0) {
      throw new ForbiddenException('Không thể chỉnh sửa quiz đã có học viên làm. Hãy tạo quiz mới.');
    }

    // Update quiz
    const { data: updatedQuiz } = await this.supabaseService
      .from('quizzes')
      .update({
        title: dto.title || existing.title,
        description: dto.description || existing.description,
        status: dto.status || existing.status,
        passing_score: dto.passing_score ?? existing.passing_score,
        due_at: dto.due_at ?? existing.due_at,
        total_questions: dto.questions?.length ?? existing.total_questions
      })
      .eq('id', quizId)
      .select()
      .single();

    // Update questions if provided (bulk operations - Fix #10)
    if (dto.questions && dto.questions.length > 0) {
      // Delete existing questions
      await this.supabaseService.from('questions').delete().eq('quiz_id', quizId);

      // Bulk insert updated questions
      const questionRows = (dto.questions as QuizQuestionDto[]).map((q) => ({
        quiz_id: quizId,
        order: q.order,
        topic: q.topic,
        difficulty: q.difficulty,
        question_text: q.question_text,
        options: this.normalizeQuestionOptions(q.options),
        correct_answer: q.correct_answer,
        explanation: q.explanation || null
      }));
      await this.supabaseService.from('questions').insert(questionRows);
    }

    return { success: true, data: { quiz: updatedQuiz } };
  }

  /**
   * Send quiz to chat room
   */
  async sendQuizToChat(quizId: string, dto: SendQuizDto, userId: string) {
    const { data: quiz } = await this.supabaseService
      .from('quizzes')
      .select('*, questions(*)')
      .eq('id', quizId)
      .single();

    if (!quiz) throw new NotFoundException('Quiz not found');

    // Get target room
    const { data: rooms } = await this.supabaseService
      .from('rooms')
      .select('id, name')
      .eq('space_id', dto.space_id);

    const targetRoom = this.pickQuizTargetRoom(rooms || [], dto.chat_channel_id);

    if (!targetRoom) {
      throw new NotFoundException('No target room found for quiz');
    }

    // Send quiz message to chat
    const quizCard = this.formatQuizCardMessage(quiz);
    // Note: metadata not supported by createMessage, embed in content as reference
    await this.messagesService.createMessage(targetRoom.id, userId, {
      content: quizCard
    });
    this.logger.log(`Sent quiz ${quizId} to room ${targetRoom.id} (${targetRoom.name})`);

    // Get space name for response
    const { data: space } = await this.supabaseService
      .from('spaces')
      .select('name')
      .eq('id', dto.space_id)
      .single();

    // Update quiz status
    const { data: updatedQuiz } = await this.supabaseService
      .from('quizzes')
      .update({
        status: 'published',
        sent_to_chat_at: new Date().toISOString()
      })
      .eq('id', quizId)
      .select()
      .single();

    return {
      success: true,
      data: {
        quiz: updatedQuiz,
        room_id: targetRoom.id,
        room_name: targetRoom.name,
        space_name: space?.name || dto.space_id
      }
    };
  }

  /**
   * Get quiz for student to attempt
   */
  async getQuizForStudent(quizId: string, userId: string) {
    const { data: quiz } = await this.supabaseService
      .from('quizzes')
      .select('*')
      .eq('id', quizId)
      .single();

    if (!quiz || quiz.status !== 'published') {
      throw new NotFoundException('Quiz hiện không khả dụng. Có thể đã được thu hồi hoặc lưu trữ.');
    }

    // Check if quiz has deadline and if it's expired
    // Use timestamp comparison to handle timezone correctly
    if (quiz.due_at) {
      const now = new Date();
      const deadline = new Date(quiz.due_at);
      if (now.getTime() > deadline.getTime()) {
        throw new ForbiddenException('Đã quá hạn nộp bài (' + new Date(quiz.due_at).toLocaleString('vi-VN') + ').');
      }
    }

    // Check if already attempted
    const { data: existingAttempt } = await this.supabaseService
      .from('quiz_attempts')
      .select('*')
      .eq('quiz_id', quizId)
      .eq('user_id', userId)
      .single();

    const { data: questions } = await this.supabaseService
      .from('questions')
      .select('id, order, topic, difficulty, question_text, options')
      .eq('quiz_id', quizId)
      .order('order', { ascending: true });

    return {
      success: true,
      data: {
        quiz,
        questions: questions || [],
        can_attempt: !existingAttempt,
        already_attempted: !!existingAttempt
      }
    };
  }

  /**
   * Submit quiz attempt
   */
  async submitQuizAttempt(quizId: string, userId: string, dto: SubmitAttemptDto) {
    // Verify quiz exists and is published
    const { data: quiz } = await this.supabaseService
      .from('quizzes')
      .select('*')
      .eq('id', quizId)
      .single();

    if (!quiz || quiz.status !== 'published') {
      throw new NotFoundException('Quiz hiện không khả dụng. Có thể đã được thu hồi hoặc lưu trữ.');
    }

    // Check if quiz has deadline and if it's expired
    // Use timestamp comparison to handle timezone correctly
    if (quiz.due_at) {
      const now = new Date();
      const deadline = new Date(quiz.due_at);
      if (now.getTime() > deadline.getTime()) {
        throw new ForbiddenException('Đã quá hạn nộp bài (' + new Date(quiz.due_at).toLocaleString('vi-VN') + ').');
      }
    }

    // Check if already attempted
    const { data: existingAttempt } = await this.supabaseService
      .from('quiz_attempts')
      .select('*')
      .eq('quiz_id', quizId)
      .eq('user_id', userId)
      .single();

    if (existingAttempt) {
      throw new ForbiddenException('Bạn đã làm quiz này rồi, không được làm lại');
    }

    // Get all questions
    const { data: questions } = await this.supabaseService
      .from('questions')
      .select('*')
      .eq('quiz_id', quizId);

    // Calculate score
    let correctCount = 0;
    const answersWithCorrect = dto.answers.map(answer => {
      const question = questions?.find(q => q.id === answer.question_id);
      const isCorrect = question && answer.selected_option === question.correct_answer;
      if (isCorrect) correctCount++;
      return {
        ...answer,
        is_correct: isCorrect
      };
    });

    const totalQuestions = questions?.length || 1;
    const totalScore = Math.round((correctCount / totalQuestions) * 100);
    const passed = totalScore >= (quiz.passing_score || 60);

    // Save attempt
    const { data: attempt } = await this.supabaseService
      .from('quiz_attempts')
      .insert({
        quiz_id: quizId,
        user_id: userId,
        answers: JSON.stringify(answersWithCorrect),
        total_score: totalScore,
        passed,
        started_at: new Date().toISOString(),
        submitted_at: new Date().toISOString()
      })
      .select()
      .single();

    return {
      success: true,
      score: totalScore,
      passed,
      correct_count: correctCount,
      total_questions: totalQuestions
    };
  }

  /**
   * Get quiz summary (for TA)
   */
  async getQuizSummary(quizId: string, userId: string) {
    const { data: attempts } = await this.supabaseService
      .from('quiz_attempts')
      .select('*, profiles:user_id (id, display_name, avatar_url)')
      .eq('quiz_id', quizId)
      .not('submitted_at', 'is', null);

    const totalAttempts = attempts?.length || 0;
    const passedCount = attempts?.filter(a => a.passed).length || 0;
    const failedCount = totalAttempts - passedCount;
    const passRate = totalAttempts > 0 ? Math.round((passedCount / totalAttempts) * 100) : 0;
    const averageScore = totalAttempts > 0
      ? Math.round((attempts || []).reduce((sum, a) => sum + (a.total_score || 0), 0) / totalAttempts)
      : 0;

    // Calculate topic performance
    const topicStats: Record<string, { correct: number; total: number }> = {};
    const questionStats: Record<string, { wrong: number; total: number }> = {};

    const { data: questions } = await this.supabaseService
      .from('questions')
      .select('*')
      .eq('quiz_id', quizId);

    for (const attempt of attempts || []) {
      let answers: Array<{ question_id: string; selected_option: string; is_correct: boolean }> = [];
      try {
        const raw = attempt.answers;
        if (typeof raw === 'string') {
          answers = JSON.parse(raw || '[]');
        } else if (Array.isArray(raw)) {
          answers = raw;
        } else {
          answers = [];
        }
        if (!Array.isArray(answers)) answers = [];
      } catch (e) {
        this.logger.warn(`Invalid answers JSON for attempt ${attempt.id}: ${e.message}. Skipping.`);
        continue; // Skip this attempt
      }

      for (const answer of answers) {
        const question = questions?.find(q => q.id === answer.question_id);
        if (question) {
          // Topic stats
          if (!topicStats[question.topic]) {
            topicStats[question.topic] = { correct: 0, total: 0 };
          }
          topicStats[question.topic].total++;
          if (answer.is_correct) topicStats[question.topic].correct++;

          // Question stats
          if (!questionStats[question.id]) {
            questionStats[question.id] = { wrong: 0, total: 0 };
          }
          questionStats[question.id].total++;
          if (!answer.is_correct) questionStats[question.id].wrong++;
        }
      }
    }

    const topicPerformance = Object.entries(topicStats).map(([topic, stats]) => ({
      topic,
      correct_count: stats.correct,
      total_questions: stats.total,
      accuracy_rate: Math.round((stats.correct / stats.total) * 100)
    }));

    const questionDifficulty = Object.entries(questionStats)
      .map(([qid, stats]) => ({
        question_id: qid,
        wrong_count: stats.wrong,
        total_attempts: stats.total,
        difficulty_rank: stats.total > 0 ? Math.round((stats.wrong / stats.total) * 100) : 0
      }))
      .sort((a, b) => b.difficulty_rank - a.difficulty_rank);

    return {
      success: true,
      data: {
        total_attempts: totalAttempts,
        passed_count: passedCount,
        failed_count: failedCount,
        pass_rate: passRate,
        average_score: averageScore,
        topic_performance: topicPerformance,
        question_difficulty: questionDifficulty,
        attempts: attempts || []
      }
    };
  }

  /**
   * Generate daily quiz summaries (cron job)
   */
  async generateDailyQuizSummaries() {
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

    const { data: quizzes } = await this.supabaseService
      .from('quizzes')
      .select('id')
      .is('summary_generated_at', null)
      .gte('sent_to_chat_at', oneDayAgo);

    for (const quiz of quizzes || []) {
      try {
        const summary = await this.getQuizSummary(quiz.id, '');
        const summaryData = (summary as { success: boolean, data?: Record<string, unknown> }).data || {};

        await this.supabaseService.from('quiz_summaries').insert({
          quiz_id: quiz.id,
          total_attempts: Number(summaryData.total_attempts) || 0,
          passed_count: Number(summaryData.passed_count) || 0,
          failed_count: Number(summaryData.failed_count) || 0,
          pass_rate: Number(summaryData.pass_rate) || 0,
          average_score: Number(summaryData.average_score) || 0,
          topic_performance: JSON.stringify(summaryData.topic_performance || []),
          question_difficulty: JSON.stringify(summaryData.question_difficulty || []),
          period_start: oneDayAgo,
          period_end: new Date().toISOString()
        });

        await this.supabaseService
          .from('quizzes')
          .update({ summary_generated_at: new Date().toISOString() })
          .eq('id', quiz.id);

        this.logger.log(`Generated summary for quiz ${quiz.id}`);
      } catch (error) {
        this.logger.error(`Failed to generate summary for quiz ${quiz.id}: ${error.message}`);
      }
    }
  }

  // ==========================================
  // HELPER METHODS
  // ==========================================

  private buildQuizGenerationPrompt(recapContent: string, topic?: string, questionCount = 10): string {
    const topicText = topic || (recapContent ? 'Bài giảng hôm nay' : 'Kiến thức chung');
    const contentContext = recapContent ? `
Dựa trên nội dung bài giảng sau:
${recapContent}
` : '';

    return `[TASK] Tạo ${questionCount} câu hỏi trắc nghiệm ôn tập cho ${topicText}.

${contentContext}

YÊU CẦU:
1. Tạo ${questionCount} câu hỏi trắc nghiệm, mỗi câu 4 đáp án (A, B, C, D)
2. Phân bổ độ khó: khoảng 30% easy, 50% medium, 20% hard
3. Bao gồm giải thích ngắn cho đáp án đúng
4. Phân loại theo chủ đề

[OUTPUT FORMAT] BẮT BUỘC - Chỉ trả về JSON:
{
  "title": "Quiz - ${topicText}",
  "description": "Ôn tập kiến thức",
  "passing_score": 60,
  "questions": [
    {
      "order": 1,
      "topic": "Chủ đề",
      "difficulty": "easy",
      "question_text": "Nội dung câu hỏi?",
      "options": [
        {"id": "a", "text": "Đáp án A"},
        {"id": "b", "text": "Đáp án B"},
        {"id": "c", "text": "Đáp án C"},
        {"id": "d", "text": "Đáp án D"}
      ],
      "correct_answer": "b",
      "explanation": "Giải thích ngắn"
    }
  ]
}

TUYỆT ĐỐI KHÔNG thêm nội dung nào khác ngoài JSON.`;
  }

  private extractAiContent(aiResponse: Record<string, unknown> | null | undefined): string {
    if (!aiResponse) return '';

    const direct =
      aiResponse.answer ||
      aiResponse.content ||
      aiResponse.response ||
      aiResponse.message ||
      aiResponse.text;

    if (typeof direct === 'string') return direct;

    const nestedData = aiResponse.data as Record<string, unknown> | undefined;
    const nested =
      nestedData?.answer ||
      nestedData?.content ||
      nestedData?.response ||
      nestedData?.message ||
      nestedData?.text;

    if (typeof nested === 'string') return nested;
    if (direct && typeof direct === 'object') return JSON.stringify(direct);
    if (nested && typeof nested === 'object') return JSON.stringify(nested);

    return '';
  }

  private normalizeQuestionOptions(options: unknown): Array<{ id: string; text: string }> {
    let parsed = options;

    if (typeof parsed === 'string') {
      try {
        parsed = JSON.parse(parsed);
      } catch {
        parsed = [];
      }
    }

    if (!Array.isArray(parsed)) return [];

    return parsed.map((option, index) => {
      const item = option as Record<string, unknown>;
      return {
        id: String(item.id || ['a', 'b', 'c', 'd'][index] || index + 1),
        text: String(item.text || '')
      };
    });
  }

  private pickQuizTargetRoom(
    rooms: Array<{ id: string; name: string }>,
    preferredRoomId?: string,
  ): { id: string; name: string } | undefined {
    if (preferredRoomId) {
      const preferred = rooms.find((room) => room.id === preferredRoomId);
      if (preferred) return preferred;
    }

    const normalize = (value: string) =>
      value
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd');

    return rooms.find((room) => {
      const name = normalize(room.name || '');
      return (
        name.includes('bai giang') ||
        name.includes('baigiang') ||
        name.includes('lecture') ||
        name.includes('lesson') ||
        name.includes('chung') ||
        name.includes('general')
      );
    }) || rooms[0];
  }

  private parseQuizResponse(aiContent: string): Record<string, unknown> | null {
    try {
      // Try to extract JSON from code blocks
      const jsonMatch = aiContent.match(/```json\s*([\s\S]*?)\s*```/) ||
                       aiContent.match(/```\s*([\s\S]*?)\s*```/) ||
                       aiContent.match(/\{[\s\S]*\}/);

      const jsonStr = jsonMatch?.[1] || jsonMatch?.[0] || aiContent;
      return JSON.parse(this.sanitizeJsonLikeText(jsonStr));
    } catch (error) {
      this.logger.error(`Failed to parse quiz response: ${error.message}`);
      return null;
    }
  }

  private sanitizeJsonLikeText(input: string): string {
    return input
      .replace(/^\uFEFF/, '')
      .trim()
      .replace(/,\s*([}\]])/g, '$1')
      .replace(/[\u201C\u201D]/g, '"')
      .replace(/[\u2018\u2019]/g, "'");
  }

  private buildFallbackQuizData(recapContent: string, topic?: string, questionCount = 10): Record<string, unknown> {
    const source = (recapContent || topic || 'Nội dung bài học').replace(/\s+/g, ' ').trim();
    const titleTopic = topic || 'bản recap';
    const snippets = source
      .split(/(?<=[.!?])\s+|\n+/)
      .map((item) => item.trim())
      .filter((item) => item.length > 24)
      .slice(0, questionCount);

    const seeds = snippets.length ? snippets : [
      'Nội dung chính của bài học',
      'Các khái niệm quan trọng trong bài',
      'Mục tiêu học tập cần nắm',
      'Ví dụ hoặc tình huống minh họa',
      'Điểm cần ghi nhớ sau bài học'
    ];

    const actualCount = Math.min(questionCount, Math.max(5, seeds.length));
    const questions = Array.from({ length: actualCount }, (_, index) => {
      const seed = seeds[index % seeds.length];
      return {
        order: index + 1,
        topic: 'Recap',
        difficulty: index < actualCount * 0.3 ? 'easy' : index < actualCount * 0.8 ? 'medium' : 'hard',
        question_text: `Ý nào sau đây phù hợp nhất với nội dung: "${seed.substring(0, 140)}"?`,
        options: [
          { id: 'a', text: seed.substring(0, 180) || 'Ý chính trong bài học' },
          { id: 'b', text: 'Một nhận định không liên quan đến nội dung recap' },
          { id: 'c', text: 'Một ví dụ ngoài phạm vi bài học' },
          { id: 'd', text: 'Một kết luận trái với nội dung đã học' }
        ],
        correct_answer: 'a',
        explanation: 'Đáp án A bám sát nội dung trong bản recap. TA nên chỉnh lại câu hỏi này nếu cần chính xác hơn.'
      };
    });

    return {
      title: `Quiz - ${titleTopic}`,
      description: 'Quiz được tạo từ bản recap. Một số câu hỏi có thể cần TA rà soát lại.',
      passing_score: 60,
      questions
    };
  }

  private formatQuizCardMessage(quiz: Record<string, unknown>): string {
    const quizId = String(quiz.id || '');
    const dueAt = quiz.due_at ? new Date(quiz.due_at as string).toLocaleString('vi-VN') : null;

    return `📝 **QUIZ CHALLENGE**

**${quiz.title || 'Quiz'}**
${quiz.description || ''}

🔢 ${quiz.total_questions || 0} câu hỏi
✅ Cần ${quiz.passing_score || 60} điểm để đậu
${dueAt ? `📅 Hạn nộp: ${dueAt}` : '⏱️ Không giới hạn thời gian'}

⚠️ *Lưu: Chỉ được làm 1 lần duy nhất*

🆔 Quiz ID: \`${quizId}\`

Hãy trả lời câu hỏi để bắt đầu bài quiz!`;
  }

  // ============================================
  // AT-RISK 3-SOURCE SCORING - Normalization Functions
  // ============================================

  /**
   * Normalize last seen hours to 0-10 scale
   * < 24h  → 0
   * 24-48h → 0-5 (linear)
   * 48-72h → 5-8 (linear)
   * >= 72h → 10
   */
  private normalizeLastSeen(hours: number): number {
    if (hours < 24) return 0;
    if (hours < 48) return (hours - 24) / 24 * 5;
    if (hours < 72) return 5 + (hours - 48) / 24 * 3;
    return 10;
  }

  /**
   * Normalize FastAPI signals to 0-10 scale
   * 0 signals    → 0
   * 1-2 signals  → 3-6 (based on signal weight)
   * 3-5 signals  → 6-9
   * 6+ signals   → 10
   */
  private normalizeFastApiSignals(signals: {
    stuck_points?: number;
    unanswered_q_points?: number;
    frustration_points?: number;
    stuck_phrases?: unknown[];
    unanswered_questions?: unknown[];
    frustration_phrases?: unknown[];
  }): number {
    const totalSignalWeight =
      (signals.stuck_points || 0) +
      (signals.unanswered_q_points || 0) +
      (signals.frustration_points || 0);
    const signalCount =
      (signals.stuck_phrases?.length || 0) +
      (signals.unanswered_questions?.length || 0) +
      (signals.frustration_phrases?.length || 0);

    if (signalCount === 0) return 0;
    if (signalCount <= 2) return 3 + Math.min(3, (totalSignalWeight / 2) * 3);
    if (signalCount <= 5) return 6 + Math.min(3, (totalSignalWeight / 3) * 3);
    return 10;
  }

  /**
   * Normalize quiz average score to 0-10 scale (INVERTED - low score = high risk)
   * 90-100% → 0
   * 70-89%  → 3-7
   * 50-69%  → 7-9
   * < 50%   → 10
   * No quiz → 0 (no quiz data = neutral, không tính rủi ro)
   */
  private normalizeQuizAvg(avgScore: number | null): number {
    if (avgScore === null) return 0; // No quiz data = neutral (không tính vào rủi ro)
    if (avgScore >= 90) return 0;
    if (avgScore >= 70) return 3 + ((90 - avgScore) / 20) * 4;  // 90→3, 70→7
    if (avgScore >= 50) return 7 + ((70 - avgScore) / 20) * 2;  // 70→7, 50→9
    return 10;
  }

  /**
   * Calculate weighted total score from 3 normalized sources
   */
  private calculateWeightedScore(
    lastNorm: number,
    fastapiNorm: number,
    quizNorm: number,
    weights: { last_seen: number; fastapi_signals: number; quiz_avg_score: number }
  ): number {
    return (lastNorm * weights.last_seen) +
           (fastapiNorm * weights.fastapi_signals) +
           (quizNorm * weights.quiz_avg_score);
  }

  /**
   * Classify risk level based on total score and thresholds
   */
  private classifyRiskLevel(score: number, thresholds: { warning: number; critical: number }): 'safe' | 'warning' | 'critical' {
    if (score < thresholds.warning) return 'safe';
    if (score < thresholds.critical) return 'warning';
    return 'critical';
  }

  /**
   * Get at-risk settings for a space (with defaults)
   */
  private async getAtRiskSettings(spaceId: string): Promise<{
    weights: { last_seen: number; fastapi_signals: number; quiz_avg_score: number };
    thresholds: { warning: number; critical: number };
  }> {
    const { data } = await this.supabaseService
      .from('at_risk_settings')
      .select('weights, thresholds')
      .eq('space_id', spaceId)
      .single();

    return {
      weights: (data?.weights as { last_seen: number; fastapi_signals: number; quiz_avg_score: number }) || {
        last_seen: 0.3,
        fastapi_signals: 0.4,
        quiz_avg_score: 0.3
      },
      thresholds: (data?.thresholds as { warning: number; critical: number }) || {
        warning: 4.0,
        critical: 7.5
      }
    };
  }

  /**
   * Calculate average quiz score for a student over last 30 days
   * Business logic:
   * - Quiz chưa qua deadline: chưa tính (chờ học viên làm)
   * - Quiz đã qua deadline:
   *   + Học viên làm TRƯỚC/HĐ deadline → dùng điểm đó
   *   + Học viên làm SAU deadline → không tính (bỏ qua)
   *   + Học viên KHÔNG làm → tính 0 điểm
   * - Nếu không có quiz nào đã qua deadline → return null
   */
  private async getStudentQuizAvg(spaceId: string, userId: string): Promise<number | null> {
    const now = new Date();
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

    // Step 1: Get all quizzes in the space with their due_at deadlines
    const { data: quizzes } = await this.supabaseService
      .from('quizzes')
      .select('id, due_at')
      .eq('space_id', spaceId);

    if (!quizzes || quizzes.length === 0) return null;

    // Step 2: Build a map of quiz_id -> due_at for quick lookup
    // Also track which quizzes have passed their deadline
    const quizDeadlines = new Map<string, string | null>();
    const passedQuizIds = new Set<string>();
    const futureQuizIds = new Set<string>();

    for (const quiz of quizzes) {
      quizDeadlines.set(quiz.id, quiz.due_at || null);
      if (quiz.due_at) {
        const deadline = new Date(quiz.due_at);
        if (deadline < now) {
          passedQuizIds.add(quiz.id); // Đã qua deadline
        } else {
          futureQuizIds.add(quiz.id); // Chưa đến deadline
        }
      }
    }

    // Nếu không có quiz nào đã qua deadline → không tính
    if (passedQuizIds.size === 0) return null;

    // Step 3: Get all quiz attempts for this user in the last 30 days
    const { data: attempts } = await this.supabaseService
      .from('quiz_attempts')
      .select('total_score, quiz_id, submitted_at')
      .eq('user_id', userId)
      .gte('submitted_at', thirtyDaysAgo);

    // Build a map of quiz_id -> score for valid attempts (submitted on or before deadline)
    const validScores = new Map<string, number>();
    if (attempts && attempts.length > 0) {
      for (const attempt of attempts) {
        const dueAt = quizDeadlines.get(attempt.quiz_id);
        // Only consider attempts for quizzes that have passed deadline
        if (!passedQuizIds.has(attempt.quiz_id)) continue;

        // Skip attempts after deadline (late submission - don't count)
        if (dueAt && attempt.submitted_at && attempt.submitted_at > dueAt) {
          continue;
        }

        // Valid attempt: store the score
        validScores.set(attempt.quiz_id, attempt.total_score || 0);
      }
    }

    // Step 4: Calculate score - quizzes not attempted count as 0
    // Score for each passed quiz: valid score if attempted, 0 if not
    const allScores: number[] = [];
    for (const quizId of passedQuizIds) {
      if (validScores.has(quizId)) {
        allScores.push(validScores.get(quizId)!);
      } else {
        allScores.push(0); // Quiz not attempted = 0 points
      }
    }

    if (allScores.length === 0) return null;

    // Step 5: Calculate average
    const totalPercentage = allScores.reduce((sum, s) => sum + s, 0);
    return totalPercentage / allScores.length;
  }

  /**
   * Get at-risk settings for UI (public method)
   */
  async getAtRiskSettingsForUi(spaceId: string) {
    const settings = await this.getAtRiskSettings(spaceId);
    return {
      success: true,
      data: settings
    };
  }

  /**
   * Update at-risk settings (public method)
   */
  async updateAtRiskSettings(
    spaceId: string,
    weights?: { last_seen: number; fastapi_signals: number; quiz_avg_score: number },
    thresholds?: { warning: number; critical: number },
    updatedBy?: string
  ) {
    const existing = await this.getAtRiskSettings(spaceId);

    const newWeights = weights || existing.weights;
    const newThresholds = thresholds || existing.thresholds;

    // Validate weights sum to 1
    const weightSum = newWeights.last_seen + newWeights.fastapi_signals + newWeights.quiz_avg_score;
    if (Math.abs(weightSum - 1.0) > 0.01) {
      throw new Error('Weights must sum to 1.0');
    }

    const { data, error } = await this.supabaseService
      .from('at_risk_settings')
      .upsert({
        space_id: spaceId,
        weights: newWeights,
        thresholds: newThresholds,
        updated_by: updatedBy,
        updated_at: new Date().toISOString()
      })
      .select()
      .single();

    if (error || !data) {
      throw new Error(`Failed to update settings: ${error?.message}`);
    }

    return {
      success: true,
      data: {
        weights: newWeights,
        thresholds: newThresholds
      }
    };
  }
}

import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Query,
  Body,
  Req,
  UseGuards,
  ParseUUIDPipe,
  ForbiddenException,
  Logger,
  UseInterceptors,
  UploadedFile,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { TaService } from './ta.service';
import { SupabaseService } from '../../database/supabase.service';
import { IngestSignalDto } from './dto/ingest-signal.dto';

interface RequestWithUser extends Request {
  user: { id: string };
}

@ApiTags('TA Dashboard')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
@Controller('ta')
export class TaController {
  private readonly logger = new Logger(TaController.name);

  constructor(
    private readonly taService: TaService,
    private readonly supabaseService: SupabaseService,
  ) {}

  /**
   * Helper để kiểm tra quyền TA (Owner hoặc Admin) trong Space
   */
  private async checkTaPermission(spaceId: string, userId: string) {
    // 1. Kiểm tra trong bảng space_members
    const { data: member, error } = await this.supabaseService
      .from('space_members')
      .select('role')
      .eq('space_id', spaceId)
      .eq('user_id', userId)
      .single();
    
    this.logger.log(`Checking permission for user ${userId} in space ${spaceId}`);

    // 2. Nếu không tìm thấy member hoặc không phải admin/owner, kiểm tra xem có phải là Owner gốc của Space không
    if (error || !member || (member.role !== 'owner' && member.role !== 'admin')) {
      const { data: space } = await this.supabaseService
        .from('spaces')
        .select('owner_id')
        .eq('id', spaceId)
        .single();
      
      if (space?.owner_id === userId) {
        this.logger.log(`User is the original space owner. Access granted.`);
        return;
      }

      this.logger.error(`Permission denied for role: ${member?.role || 'none'}`);
      throw new ForbiddenException('Chỉ Owner hoặc Admin mới có quyền truy cập Dashboard');
    }

    this.logger.log(`Access granted for role: ${member.role}`);
  }

  @ApiOperation({ summary: 'Quét học viên có nguy cơ (At-Risk)' })
  @Post('scan-at-risk')
  async scanAtRisk(
    @Req() req: RequestWithUser,
    @Query('spaceId', ParseUUIDPipe) spaceId: string,
  ) {
    await this.checkTaPermission(spaceId, req.user.id);
    return await this.taService.scanAtRiskStudents(spaceId);
  }

  @ApiOperation({ summary: 'Thu nạp tín hiệu rủi ro từ nguồn ngoài' })
  @Post('ingest-signal')
  async ingestSignal(
    @Req() req: RequestWithUser,
    @Body() dto: IngestSignalDto,
  ) {
    // Kiểm tra quyền của TA trong space
    await this.checkTaPermission(dto.space_id, req.user.id);
    return await this.taService.ingestSignal(dto);
  }

  @ApiOperation({ summary: 'Lấy danh sách học viên có nguy cơ' })
  @Get('at-risk')
  async getAtRisk(
    @Req() req: RequestWithUser,
    @Query('spaceId', ParseUUIDPipe) spaceId: string,
  ) {
    await this.checkTaPermission(spaceId, req.user.id);
    const data = await this.taService.getAtRiskList(spaceId);
    return { success: true, data };
  }

  @ApiOperation({ summary: 'Đánh dấu đã xử lý cảnh báo' })
  @Post('at-risk/:id/resolve')
  async resolveAlert(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) snapshotId: string,
    @Query('spaceId', ParseUUIDPipe) spaceId: string,
  ) {
    await this.checkTaPermission(spaceId, req.user.id);
    const data = await this.taService.resolveAlert(snapshotId, req.user.id, spaceId);
    return { success: true, data };
  }

  @ApiOperation({ summary: 'Lấy hàng chờ duyệt tóm tắt AI' })
  @Get('summary-queue')
  async getSummaryQueue(
    @Req() req: RequestWithUser,
    @Query('spaceId', ParseUUIDPipe) spaceId: string,
  ) {
    await this.checkTaPermission(spaceId, req.user.id);
    const data = await this.taService.getSummaryQueue(spaceId);
    return { success: true, data };
  }

  @ApiOperation({ summary: 'Duyệt bản tóm tắt AI' })
  @Post('summary-queue/:id/approve')
  async approveSummary(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) draftId: string,
    @Query('spaceId', ParseUUIDPipe) spaceId: string,
  ) {
    await this.checkTaPermission(spaceId, req.user.id);
    const data = await this.taService.approveSummary(draftId, req.user.id);
    return { success: true, data };
  }

  @ApiOperation({ summary: 'Đặt lịch gửi bản tóm tắt AI' })
  @Post('summary-queue/:id/schedule')
  async scheduleSummary(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) draftId: string,
    @Query('spaceId', ParseUUIDPipe) spaceId: string,
    @Body('scheduled_at') scheduledAt: string,
  ) {
    await this.checkTaPermission(spaceId, req.user.id);
    const data = await this.taService.scheduleSummary(draftId, scheduledAt, req.user.id);
    return { success: true, data };
  }

  @ApiOperation({ summary: 'Hủy đặt lịch gửi bản tóm tắt' })
  @Post('summary-queue/:id/cancel-schedule')
  async cancelSchedule(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) draftId: string,
    @Query('spaceId', ParseUUIDPipe) spaceId: string,
  ) {
    await this.checkTaPermission(spaceId, req.user.id);
    const data = await this.taService.cancelSchedule(draftId);
    return { success: true, data };
  }

  @ApiOperation({ summary: 'Cập nhật bản thảo tóm tắt' })
  @Patch('summary-queue/:id')
  async updateSummaryDraft(
    @Req() req: RequestWithUser,
    @Param('id', ParseUUIDPipe) draftId: string,
    @Query('spaceId', ParseUUIDPipe) spaceId: string,
    @Body() updates: any,
  ) {
    await this.checkTaPermission(spaceId, req.user.id);
    const data = await this.taService.updateSummaryDraft(draftId, updates);
    return { success: true, data };
  }

  @ApiOperation({ summary: 'Gửi tin nhắn riêng thông minh (Agent)' })
  @Post('send-smart-message')
  async sendSmartMessage(
    @Req() req: RequestWithUser,
    @Query('spaceId', ParseUUIDPipe) spaceId: string,
    @Body() dto: { studentId: string, content: string, snapshotId?: string }
  ) {
    await this.checkTaPermission(spaceId, req.user.id);
    return this.taService.sendSmartMessage({
      taId: req.user.id,
      spaceId: spaceId,
      ...dto
    });
  }

  @ApiOperation({ summary: 'AI: Tạo bản thảo tóm tắt' })
  @Post('summary-queue/draft')
  async createSummaryDraft(
    @Req() req: RequestWithUser,
    @Body() dto: any,
  ) {
    // Lưu ý: Agent gọi endpoint này nên cần check quyền space admin
    // Nếu agent gọi từ server-to-server có thể dùng API Key riêng, 
    // ở đây tạm thời dùng checkTaPermission theo JWT của TA đang login hoặc service account.
    if (dto.spaceId) {
      await this.checkTaPermission(dto.spaceId, req.user.id);
    }
    const data = await this.taService.createSummaryDraft(dto);
    return { success: true, data };
  }

  @ApiOperation({ summary: 'Lấy nhật ký hành động' })
  @Get('action-logs')
  async getActionLogs(
    @Req() req: RequestWithUser,
    @Query('spaceId', ParseUUIDPipe) spaceId: string,
  ) {
    await this.checkTaPermission(spaceId, req.user.id);
    const data = await this.taService.getActionLogs(spaceId);
    return { success: true, data };
  }

  @ApiOperation({ summary: 'Lấy bộ Context cho Agent (AI Prompt)' })
  @Get('at-risk-context/:snapshotId')
  async getAtRiskContext(
    @Req() req: RequestWithUser,
    @Param('snapshotId', ParseUUIDPipe) snapshotId: string,
    @Query('spaceId', ParseUUIDPipe) spaceId: string,
  ) {
    await this.checkTaPermission(spaceId, req.user.id);
    const data = await this.taService.getAtRiskContext(snapshotId);
    return { success: true, data };
  }

  @ApiOperation({ summary: 'Tải lên slide bài giảng' })
  @Post('upload-slide')
  @UseInterceptors(FileInterceptor('file'))
  async uploadSlide(
    @Req() req: RequestWithUser,
    @UploadedFile() file: Express.Multer.File,
    @Query('spaceId', ParseUUIDPipe) spaceId: string,
  ) {
    await this.checkTaPermission(spaceId, req.user.id);
    const data = await this.taService.saveLectureSlide(spaceId, file, req.user.id);
    return { success: true, data };
  }

  @ApiOperation({ summary: 'AI: Gọi Agent Chat (Tóm tắt hội thoại thực tế)' })
  @Post('agent/chat')
  async callAgentChat(
    @Req() req: RequestWithUser,
    @Body() body: { spaceId: string; query: string; senderId: string },
  ) {
    await this.checkTaPermission(body.spaceId, req.user.id);
    return await this.taService.callAgentChat(body.spaceId, body.query, body.senderId);
  }

  @ApiOperation({ summary: 'AI: Gọi Agent với File (PDF/Ảnh)' })
  @Post('agent/chat-with-file')
  @UseInterceptors(FileInterceptor('file'))
  async callAgentWithFile(
    @Req() req: RequestWithUser,
    @UploadedFile() file: Express.Multer.File,
    @Query('spaceId', ParseUUIDPipe) spaceId: string,
    @Query('query') query: string,
    @Query('senderId') senderId: string,
  ) {
    await this.checkTaPermission(spaceId, req.user.id);
    return await this.taService.callAgentWithFile(spaceId, query, senderId, file);
  }
  @ApiOperation({ summary: 'AI: Tạo bản thảo tin nhắn thông minh' })
  @Get('agent/smart-message/:snapshotId')
  async generateSmartMessage(
    @Req() req: RequestWithUser,
    @Param('snapshotId', ParseUUIDPipe) snapshotId: string,
    @Query('tone') tone: string,
    @Query('instruction') instruction?: string,
    @Query('pronouns') pronouns?: string,
    @Query('taName') taName?: string,
  ) {
    return this.taService.generateSmartMessage(snapshotId, tone, req.user.id, { instruction, pronouns, taName });
  }
}

import { IsOptional, IsInt, Min, Max, IsUUID, IsString } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class AnalyzeAtRiskQueryDto {
  @ApiProperty({ example: 'uuid', description: 'Space ID' })
  @IsUUID()
  spaceId: string;

  @ApiPropertyOptional({
    type: Number,
    required: false,
    description: 'Time window in hours (default: 168 = 7 days)',
    minimum: 1,
    maximum: 720,
    default: 168
  })
  @IsOptional()
  @IsInt({ message: 'hours phải là số nguyên' })
  @Min(1, { message: 'hours phải lớn hơn 0' })
  @Max(720, { message: 'hours không được vượt quá 720 giờ (30 ngày)' })
  hours?: number;
}

export class IngestSignalDto {
  @ApiProperty({ description: 'Space ID' })
  @IsUUID()
  space_id: string;

  @ApiProperty({ description: 'Signal type' })
  @IsString()
  signal_type: string;

  @ApiProperty({ description: 'Signal data' })
  data: Record<string, unknown>;
}
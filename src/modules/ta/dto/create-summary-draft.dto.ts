import { IsString, IsUUID, IsOptional, IsEnum } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export enum SummaryDraftType {
  MORNING_DIGEST = 'morning_digest',
  EVENING_RECAP = 'evening_recap',
}

export class CreateSummaryDraftDto {
  @ApiProperty({ example: 'space-uuid' })
  @IsUUID()
  spaceId: string;

  @ApiProperty({ example: 'room-uuid' })
  @IsUUID()
  roomId: string;

  @ApiProperty({ example: '{"summary": "..."}' })
  @IsString()
  content: string;

  @ApiProperty({ enum: SummaryDraftType, default: SummaryDraftType.EVENING_RECAP })
  @IsEnum(SummaryDraftType)
  @IsOptional()
  draftType?: SummaryDraftType;
}

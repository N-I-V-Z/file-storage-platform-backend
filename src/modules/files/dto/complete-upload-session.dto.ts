import { IsOptional, Matches } from 'class-validator';

export class CompleteUploadSessionDto {
  @IsOptional()
  @Matches(/^[0-9a-f]{64}$/)
  sha256?: string;
}
